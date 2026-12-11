"""和远程助手之间的连接，以及两段通信共用的东西。

被控机上运行的是 code/helper（Go）编出来的 openvnc-helper。两段通信：

    后端 ←→ 被控机上的助手（serve）    TLS 1.3 + 帧协议。证书是助手自签的，不按证书链验证，
                                      而是核对指纹：配对码的前 16 位就是助手证书的指纹，对不上就不发任何东西
    后端 ←→ 本机的桥接进程（bridge）    标准输入输出上的行协议 JSON（见 bridge.py）

帧格式（和 helper/proto.go 一致）：1 字节类型 + 4 字节长度（大端）+ 内容。类型 0 是 JSON 控制消息，类型 1 是文件数据。
一次传输的数据帧之间可能夹着别的消息，接收方按「当前这次传输」把数据帧串起来。
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import ssl
import time
from typing import Any, AsyncIterator, Awaitable, Callable

FRAME_JSON = 0
FRAME_DATA = 1
DATA_CHUNK = 256 * 1024  # 每个数据帧最多这么大，和助手一致
MAX_JSON_FRAME = 1 << 20
MAX_DATA_FRAME = 2 << 20
HANDSHAKE_TIMEOUT = 10.0
CALL_TIMEOUT = 30.0
HELPER_DEFAULT_PORT = 15900

# 错误码 → 给用户看的解释。前 10 个是助手可能回的（helper/proto.go），后面几个是本机这边的
MEANINGS: dict[str, str] = {
    "bad_pin": "配对码不对。注意后 6 位每 10 分钟会换一次，请照被控机窗口里现在显示的输",
    "bad_code": "这个配对码不是那台电脑的：请核对被控机窗口里显示的配对码",
    "unauthorized": "那台电脑已经不记得这台设备了（助手的数据目录被清过），请忘记配对后重新配对",
    "too_large": "文件超过了那台电脑允许的大小",
    "not_found": "要的文件已经不在那台电脑的剪贴板里了",
    "bad_name": "文件名那台电脑不认",
    "bad_hash": "文件传过去之后校验不对，可能是线路出了错，请再试一次",
    "io_error": "那台电脑读写文件出错",
    "protocol": "和助手的通信出了错",
    "busy": "那台电脑上的助手正忙",
    "fingerprint": "连上的助手和之前配对的不是同一个。如果那台电脑上重装过助手，请忘记配对后重新配对",
    "connect": "连不上那台电脑上的助手（助手没在运行，或者端口不对）",
    "closed": "和那台电脑上助手的连接断了",
    "timeout": "等助手回应超时",
    "local": "本机的助手出错",
}


class HelperError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def explain(exc: HelperError) -> str:
    """错误码换成给用户看的解释；助手给了更具体的说明时接在后面。不认识的错误码直接用助手给的说明。"""
    if exc.code in ("connect", "fingerprint", "local", "closed", "timeout") or exc.code not in MEANINGS:
        return exc.message or MEANINGS.get(exc.code) or "未知错误"
    if not exc.message:
        return MEANINGS[exc.code]
    return f"{MEANINGS[exc.code]}：{exc.message}"


# ---------------- 配对码 ----------------


def fingerprint_part(cert_der: bytes) -> str:
    """证书 DER 的 SHA-256 前 10 个字节，编成 16 个 base32 字符：和助手窗口里配对码的前 16 位是同一个东西。"""
    return base64.b32encode(hashlib.sha256(cert_der).digest()[:10]).decode("ascii").rstrip("=")


def parse_pairing_code(text: str) -> tuple[str, str]:
    """用户输入的配对码 →（指纹部分, 6 位 PIN）。写法和 helper/pairing.go 的 ParseCode 一致：
    大小写、空格、横线都不敏感；按位置分，不按「字母还是数字」分（指纹的字母表里本来就有数字 2–7）；
    隔着远程桌面看错 0/O、1/I 很常见，按所在位置自动纠正。"""
    cleaned = "".join(ch for ch in text.strip().upper() if ch not in " \t\r\n-_:：·")
    if len(cleaned) != 22:
        raise ValueError("配对码应该是 22 个字符（16 个加 6 位数字，不算横线）")
    part, pin = cleaned[:16], cleaned[16:]
    part = part.replace("0", "O").replace("1", "I")
    pin = pin.replace("O", "0").replace("I", "1")
    if any(ch not in "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567" for ch in part):
        raise ValueError("配对码里有认不出的字符")
    if not pin.isdigit():
        raise ValueError("配对码末尾应该是 6 位数字")
    return part, pin


# ---------------- 帧 ----------------


def encode_frame(kind: int, payload: bytes) -> bytes:
    return bytes([kind]) + len(payload).to_bytes(4, "big") + payload


async def read_frame(reader: asyncio.StreamReader) -> tuple[int, bytes]:
    head = await reader.readexactly(5)
    kind, length = head[0], int.from_bytes(head[1:], "big")
    limit = MAX_JSON_FRAME if kind == FRAME_JSON else MAX_DATA_FRAME if kind == FRAME_DATA else 0
    if limit == 0:
        raise HelperError("protocol", f"助手发来不认识的帧类型 {kind}")
    if length > limit:
        raise HelperError("protocol", "助手发来的帧过长")
    return kind, await reader.readexactly(length)


Stream = tuple["asyncio.StreamReader", "asyncio.StreamWriter"]
OpenStream = Callable[[], Awaitable[Stream]]


class HelperClient:
    """一条到被控机助手的连接。一次只做一件事（请求和答复按顺序对得上），剪贴板变化的通知随时可能插进来。"""

    def __init__(self, *, fingerprint: str = "", token: str = "") -> None:
        self.fingerprint = fingerprint.upper()
        self.token = token
        self.peer_fingerprint = ""
        self.device = ""
        self.limits: dict[str, int] = {}
        self.files: list[dict[str, Any]] = []
        self.on_clip_changed: Callable[[list[dict[str, Any]]], None] | None = None
        self._reader: asyncio.StreamReader | None = None
        self._writer: asyncio.StreamWriter | None = None
        self._task: asyncio.Task | None = None
        self._messages: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self._data: asyncio.Queue[bytes] = asyncio.Queue(maxsize=8)  # 有上限：对方猛发时别把内存吃光
        self._op_lock = asyncio.Lock()
        self._next_id = 0
        self._failure: HelperError | None = None
        self.closed = asyncio.Event()

    @property
    def connected(self) -> bool:
        return not self.closed.is_set() and self._writer is not None

    async def connect(self, open_stream: OpenStream) -> None:
        """连上助手：先建 TCP（或经 SSH 隧道），再在上面起 TLS，然后核对证书指纹。

        指纹对不上就断开，一个字节都不发（配对码的前半段由用户看着被控机的窗口输入，
        指纹一致就说明连上的确实是那台电脑，而不是中间的什么人）。"""
        try:
            reader, writer = await asyncio.wait_for(open_stream(), HANDSHAKE_TIMEOUT)
        except asyncio.TimeoutError as exc:
            raise HelperError("connect", MEANINGS["connect"]) from exc
        except Exception as exc:  # noqa: BLE001 - 连接被拒、超时、隧道断……一律按「连不上」说
            raise HelperError("connect", f"{MEANINGS['connect']}（{_short(exc)}）") from exc
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.check_hostname = False  # 证书是自签的：不按证书链验证，核对指纹
        context.verify_mode = ssl.CERT_NONE
        context.minimum_version = ssl.TLSVersion.TLSv1_3
        try:
            await asyncio.wait_for(
                writer.start_tls(context, ssl_handshake_timeout=HANDSHAKE_TIMEOUT), HANDSHAKE_TIMEOUT + 5
            )
            tls = writer.get_extra_info("ssl_object")
            cert_der = tls.getpeercert(True) if tls is not None else None
            if not cert_der:
                raise HelperError("connect", "助手没有出示证书")
        except asyncio.TimeoutError as exc:
            _close_quietly(writer)
            raise HelperError("connect", MEANINGS["connect"]) from exc
        except Exception as exc:  # noqa: BLE001
            _close_quietly(writer)
            if isinstance(exc, HelperError):
                raise
            raise HelperError("connect", f"和助手建立加密连接失败（{_short(exc)}）。那台电脑上的助手没在运行，或者端口不对？") from exc
        self.peer_fingerprint = fingerprint_part(cert_der)
        if self.fingerprint and self.peer_fingerprint != self.fingerprint:
            _close_quietly(writer)
            raise HelperError("fingerprint", MEANINGS["fingerprint"])
        self._reader, self._writer = reader, writer
        self._task = asyncio.create_task(self._read_loop(), name=f"helper-reader-{id(self):x}")

    async def _read_loop(self) -> None:
        try:
            while True:
                kind, payload = await read_frame(self._reader)  # type: ignore[arg-type]
                if kind == FRAME_DATA:
                    await self._data.put(payload)
                    continue
                try:
                    msg = json.loads(payload.decode("utf-8"))
                except (UnicodeDecodeError, ValueError) as exc:
                    raise HelperError("protocol", "助手发来的控制消息不是合法的 JSON") from exc
                if not isinstance(msg, dict) or not isinstance(msg.get("type"), str):
                    raise HelperError("protocol", "助手发来的控制消息没有 type")
                if msg["type"] == "clip.changed":
                    # 剪贴板变化的通知随时可能来：在读到的地方就交出去，不等谁来「等答复」
                    self.files = list(msg.get("files") or [])
                    if self.on_clip_changed is not None:
                        self.on_clip_changed(self.files)
                    continue
                await self._messages.put(msg)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - 读到一半断了、对方发了不认识的东西
            self._failure = exc if isinstance(exc, HelperError) else HelperError("closed", f"{MEANINGS['closed']}（{_short(exc)}）")
        finally:
            self.closed.set()
            self._messages.put_nowait({"type": "__closed__"})

    async def _wait(self, *types: str, id: int | None = None, timeout: float = CALL_TIMEOUT) -> dict[str, Any]:
        """等一条指定的控制消息。中间插进来的剪贴板变化交给回调，和这次请求对应的错误直接抛出。"""
        deadline = time.monotonic() + timeout
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                raise HelperError("timeout", MEANINGS["timeout"])
            try:
                msg = await asyncio.wait_for(self._messages.get(), left)
            except asyncio.TimeoutError as exc:
                raise HelperError("timeout", MEANINGS["timeout"]) from exc
            kind = msg["type"]
            if kind == "__closed__":
                raise self._failure or HelperError("closed", MEANINGS["closed"])
            if kind == "error" and (id is None or msg.get("id") == id):
                raise HelperError(str(msg.get("code") or "protocol"), str(msg.get("message") or ""))
            if kind in types and (id is None or msg.get("id") == id):
                return msg
            # 别的类型的消息（比如迟到的 pong）：和这次等的东西无关，略过

    def _send(self, msg: dict[str, Any]) -> None:
        if not self.connected:
            raise HelperError("closed", MEANINGS["closed"])
        self._writer.write(encode_frame(FRAME_JSON, json.dumps(msg, ensure_ascii=False).encode("utf-8")))  # type: ignore[union-attr]

    async def _flush(self) -> None:
        try:
            await self._writer.drain()  # type: ignore[union-attr]
        except Exception as exc:  # noqa: BLE001
            raise HelperError("closed", MEANINGS["closed"]) from exc

    async def _call(self, op: str, reply: str, *, timeout: float = CALL_TIMEOUT, **fields: Any) -> dict[str, Any]:
        async with self._op_lock:
            self._next_id += 1
            request_id = self._next_id
            self._send({"type": op, "id": request_id, **fields})
            await self._flush()
            return await self._wait(reply, id=request_id, timeout=timeout)

    async def pair(self, pin: str, device: str) -> str:
        """第一次配对：发 PIN（指纹已经在 connect() 里核对过了），换回设备令牌。"""
        async with self._op_lock:
            self._send({"type": "pair", "pin": pin, "name": device})
            await self._flush()
            msg = await self._wait("paired")
            self.token = str(msg.get("token") or "")
            if not self.token:
                raise HelperError("protocol", "助手没有发来配对令牌")
            await self._take_welcome()
            return self.token

    async def hello(self) -> None:
        """已经配对过：凭令牌连接。令牌不被认出来时助手回 unauthorized。"""
        async with self._op_lock:
            if not self.token:
                raise HelperError("unauthorized", MEANINGS["unauthorized"])
            self._send({"type": "hello", "token": self.token})
            await self._flush()
            await self._take_welcome()

    async def _take_welcome(self) -> None:
        welcome = await self._wait("welcome")
        self.device = str(welcome.get("name") or "")
        limits = welcome.get("limits") or {}
        self.limits = {"maxFile": int(limits.get("maxFile") or 0), "maxBatch": int(limits.get("maxBatch") or 0)}
        self.files = list(welcome.get("files") or [])

    async def unpair(self) -> None:
        """告诉助手「忘记这台设备」：这个令牌从此作废。助手回完就断开连接。"""
        await self._call("unpair", "done", timeout=10.0)

    async def clip_get(self) -> list[dict[str, Any]]:
        """被控机剪贴板里现在的文件"""
        return list((await self._call("clip.get", "clip")).get("files") or [])

    async def clip_set(self, names: list[str]) -> None:
        """把这次传过去的文件放到被控机的剪贴板上。"""
        await self._call("clip.set", "done", names=names)

    async def ping(self) -> None:
        async with self._op_lock:
            self._send({"type": "ping", "t": int(time.time() * 1000)})
            await self._flush()
            await self._wait("pong", timeout=CALL_TIMEOUT)

    async def push(self, name: str, size: int, chunks: AsyncIterator[bytes], on_progress: Callable[[int], None] | None = None) -> None:
        """传一个文件过去：先说名字和大小，对方同意（xfer.ready）之后发数据，最后报摘要、等对方确认收好。"""
        async with self._op_lock:
            self._next_id += 1
            transfer_id = self._next_id
            self._send({"type": "xfer.begin", "id": transfer_id, "name": name, "size": size})
            await self._flush()
            await self._wait("xfer.ready", id=transfer_id)
            digest = hashlib.sha256()
            sent = 0
            async for chunk in chunks:
                sent += len(chunk)
                if sent > size:
                    raise HelperError("local", f"{name} 在传送的过程中变了大小，没有传完")
                digest.update(chunk)
                self._writer.write(encode_frame(FRAME_DATA, chunk))  # type: ignore[union-attr]
                await self._flush()
                if on_progress is not None:
                    on_progress(sent)
            if sent != size:
                raise HelperError("local", f"{name} 在传送的过程中变了大小，没有传完")
            self._send({"type": "xfer.end", "id": transfer_id, "sha256": digest.hexdigest()})
            await self._flush()
            await self._wait("xfer.ok", id=transfer_id)

    async def pull(self, ref: str, sink: Callable[..., Awaitable[None]], timeout: float = 300.0) -> str:
        """要被控机剪贴板里的一个文件或文件夹。每传回一个文件，依次调用 sink：
        sink("begin", name=…, size=…) → 若干次 sink("data", data=…) → sink("done", name=…)。
        返回结束时助手的附带说明（比如有几项读不了），没有就是空字符串。"""
        async with self._op_lock:
            self._next_id += 1
            transfer_id = self._next_id
            self._send({"type": "xfer.pull", "id": transfer_id, "ref": ref})
            await self._flush()
            while True:
                msg = await self._wait("xfer.begin", "xfer.done", id=transfer_id, timeout=timeout)
                if msg["type"] == "xfer.done":
                    return str(msg.get("message") or "")
                name, size = str(msg.get("name") or ""), int(msg.get("size") or 0)
                if size < 0:
                    raise HelperError("protocol", "助手报的文件大小不对")
                await sink("begin", name=name, size=size)
                digest = hashlib.sha256()
                got = 0
                while got < size:
                    try:
                        chunk = await asyncio.wait_for(self._data.get(), timeout)
                    except asyncio.TimeoutError as exc:
                        raise HelperError("timeout", f"{name} 传到一半停住了") from exc
                    if len(chunk) > size - got:
                        raise HelperError("protocol", "助手发来的数据比声明的文件大小还多")
                    digest.update(chunk)
                    got += len(chunk)
                    await sink("data", data=chunk)
                end = await self._wait("xfer.end", id=transfer_id, timeout=timeout)
                if (end.get("sha256") or "").lower() != digest.hexdigest():
                    raise HelperError("bad_hash", f"{name} 收到之后校验不对，请再试一次")
                await sink("done", name=name)

    async def close(self) -> None:
        self.closed.set()
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        writer, self._writer = self._writer, None
        if writer is not None:
            _close_quietly(writer)


def _close_quietly(writer: asyncio.StreamWriter) -> None:
    writer.close()
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    loop.create_task(_wait_closed(writer))


async def _wait_closed(writer: asyncio.StreamWriter) -> None:
    try:
        await asyncio.wait_for(writer.wait_closed(), 3)
    except Exception:  # noqa: BLE001 - 关闭阶段的异常无需上报
        pass


def _short(exc: BaseException) -> str:
    text = str(exc) or exc.__class__.__name__
    return text if len(text) <= 120 else text[:117] + "…"
