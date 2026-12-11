"""可脚本化的 RFB 服务端（仅测试用）。

走真实 TCP、真实线格式，内容由测试脚本指定：端到端验证握手、认证、输入事件和各编码。
支持的认证：None、VNC 口令（DES）、Tight（NOTUNNEL）、VeNCrypt（Plain / 匿名 TLS / X509）、ARD(DH)。
"""
from __future__ import annotations

import asyncio
import hashlib
import secrets
import ssl
import struct
from app.rfb.const import (
    PSEUDO_EXTENDED_DESKTOP_SIZE,
    PSEUDO_LAST_RECT,
    SEC_DH,
    SEC_NONE,
    SEC_TIGHT,
    SEC_VENCRYPT,
    SEC_VNC_AUTH,
    SUB_TLS_PLAIN,
    SUB_TLS_VNC,
    SUB_X509_PLAIN,
    SUB_X509_VNC,
    TLS_SUBTYPES,
    X509_SUBTYPES,
)
from app.rfb.des import vnc_response
from app.rfb.errors import ConnectionClosed
from app.rfb.pixelformat import BGRX_32
from app.rfb.transport import TcpTransport, TlsTransport, readexactly

# Item = (编码号, (x, y, w, h), 线上负载数据)
Item = tuple[int, tuple[int, int, int, int], bytes]


class FakeVnc:
    def __init__(
        self,
        *,
        version: tuple[int, int] = (3, 8),
        securities: tuple[int, ...] = (SEC_NONE,),
        password: str = "secret",
        username: str = "user",
        width: int = 320,
        height: int = 200,
        name: str = "Fake VNC",
        vencrypt_subtypes: tuple[int, ...] = (),
        tls_cert: str | None = None,
        tls_key: str | None = None,
    ) -> None:
        self.version = version
        self.securities = tuple(securities)
        self.password = password
        self.username = username
        self.width = width
        self.height = height
        self.name = name
        self.vencrypt_subtypes = tuple(vencrypt_subtypes)
        self.tls_cert = tls_cert
        self.tls_key = tls_key
        self.records: list[tuple] = []
        self.client_encodings: list[int] = []
        self.client_pixel_format: bytes | None = None
        self.resize_status = 0
        self.count_style: str | None = None  # None = 跟随客户端是否声明 LastRect；last / exact
        self.connections = 0
        self.auth_failures = 0
        self.errors: list[BaseException] = []
        self._queue: list[list[Item]] = []
        self._unanswered = 0  # 到来时没有画面可发的更新请求
        self._client_t: object | None = None
        self._server: asyncio.AbstractServer | None = None
        self._tasks: set[asyncio.Task] = set()

    # ---------------- 生命周期 ----------------

    async def start(self) -> int:
        self._server = await asyncio.start_server(self._handle, "127.0.0.1", 0)
        return self._server.sockets[0].getsockname()[1]  # type: ignore[union-attr]

    async def stop(self) -> None:
        # 先结束连接处理任务，再等待服务器关闭：Python 3.12 的 wait_closed() 会等所有处理任务退出
        for task in list(self._tasks):
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        if self._server:
            self._server.close()
            await self._server.wait_closed()

    async def __aenter__(self) -> "FakeVnc":
        self.port = await self.start()
        self._tasks.clear()
        return self

    async def __aexit__(self, *exc) -> None:
        await self.stop()

    @property
    def url(self) -> tuple[str, int]:
        return "127.0.0.1", self.port

    # ---------------- 脚本接口 ----------------

    def queue(self, items: list[Item]) -> None:
        """排队一帧，等客户端下一次请求更新时发送。

        已经有请求在等回应时（请求到来时队列是空的）立刻发送，和真实服务端一样：
        画面一有变化就回应挂起的请求，不等客户端再发新的。
        """
        if self._unanswered and self._client_t is not None:
            self._unanswered -= 1
            task = asyncio.ensure_future(self.send_frame(self._client_t, items, count_style=self.count_style))
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)
            return
        self._queue.append(items)

    async def send_frame(self, t, items: list[Item], *, count_style: str | None = None) -> None:  # noqa: ANN001
        """发送 FramebufferUpdate。count_style: last = 数量写 0 并以 LastRect 结尾；exact = 写准确数量；
        默认跟随客户端是否声明了 LastRect。"""
        use_last = (PSEUDO_LAST_RECT in self.client_encodings) if count_style is None else count_style == "last"
        parts = [struct.pack(">BxH", 0, 0 if use_last else len(items))]
        for encoding, (x, y, w, h), payload in items:
            parts.append(struct.pack(">HHHHi", x, y, w, h, encoding))
            parts.append(payload)
        if use_last:
            parts.append(struct.pack(">HHHHi", 0, 0, 0, 0, PSEUDO_LAST_RECT))
        await t.write(b"".join(parts))

    async def send_bell(self) -> None:
        await self._client_t.write(b"\x02")

    async def send_cut_text(self, text: bytes) -> None:
        await self._client_t.write(struct.pack(">BxxxI", 3, len(text)) + text)

    async def wait_for(self, kind: str, count: int = 1, timeout: float = 5.0) -> list[tuple]:
        """等到收齐 count 条指定类型的客户端消息。"""
        async with asyncio.timeout(timeout):
            while True:
                found = [r for r in self.records if r[0] == kind]
                if len(found) >= count:
                    return found
                await asyncio.sleep(0.01)

    # ---------------- 协议实现 ----------------

    async def _handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        task = asyncio.current_task()
        if task is not None:
            self._tasks.add(task)
        self.connections += 1
        t: object = TcpTransport(reader, writer)
        t.read_timeout = None  # type: ignore[attr-defined]
        try:
            await t.write(b"RFB %03d.%03d\n" % self.version)  # type: ignore[attr-defined]
            reply = (await readexactly(t, 12))[4:11].decode()  # type: ignore[arg-type]
            client_version = tuple(int(part) for part in reply.split("."))
            t = await self._security(t, client_version)  # type: ignore[arg-type]
            await readexactly(t, 1)  # ClientInit  # type: ignore[arg-type]
            name = self.name.encode()
            await t.write(  # type: ignore[attr-defined]
                struct.pack(">HH", self.width, self.height) + BGRX_32.pack() + struct.pack(">I", len(name)) + name
            )
            self._client_t = t
            await self._serve(t)
        except (ConnectionClosed, ConnectionError, TimeoutError, ssl.SSLError, asyncio.CancelledError, struct.error) as exc:
            # 客户端断开属于正常情况；其余异常记下来便于排查
            if not isinstance(exc, (ConnectionClosed, ConnectionError, asyncio.CancelledError)):
                self.errors.append(exc)
        finally:
            self._tasks.discard(task)
            await t.close()  # type: ignore[attr-defined]

    async def _security(self, t, client_version: tuple[int, int]):  # noqa: ANN001
        if client_version == (3, 3):
            chosen = self.securities[0]
            await t.write(struct.pack(">I", chosen))
        else:
            await t.write(bytes([len(self.securities)]) + bytes(self.securities))
            if not self.securities:
                # 按协议，空列表表示服务器拒绝连接，后面要跟一段说明文字（长度 + 内容），然后断开。
                # 少了这段文字，客户端会一直等它，直到握手超时（15 秒）才能报「被拒绝」，测试白等这么久
                await t.write(struct.pack(">I", 0))
                raise ConnectionClosed("server refused")
            chosen = (await readexactly(t, 1))[0]

        ok = True
        if chosen == SEC_NONE:
            pass
        elif chosen == SEC_VNC_AUTH:
            ok = await self._vnc_auth(t)
        elif chosen == SEC_TIGHT:
            await t.write(struct.pack(">I", 0))  # 没有隧道
            # 能力 = 编号 u32 + 厂商 4 字节 + 名称 8 字节
            await t.write(struct.pack(">I", 1) + struct.pack(">I", 2) + b"STDVVNCAUTH_")
            picked = struct.unpack(">I", await readexactly(t, 4))[0]
            assert picked == 2
            ok = await self._vnc_auth(t)
        elif chosen == SEC_VENCRYPT:
            ok, t = await self._vencrypt(t)
        elif chosen == SEC_DH:
            ok = await self._ard_auth(t)
        else:  # pragma: no cover
            raise AssertionError(f"unexpected security type {chosen}")

        # SecurityResult：3.8 一律发送；3.3 / 3.7 做了认证才发，None 不发（RFC 6143 7.2.1）
        needs_result = client_version >= (3, 8) or chosen != SEC_NONE
        if needs_result:
            await t.write(struct.pack(">I", 0 if ok else 1))
            if not ok and client_version >= (3, 8):
                reason = "Authentication failed".encode()
                await t.write(struct.pack(">I", len(reason)) + reason)
        if not ok:
            raise ConnectionClosed("auth failed")
        return t

    async def _vnc_auth(self, t) -> bool:  # noqa: ANN001
        challenge = secrets.token_bytes(16)
        await t.write(challenge)
        response = await readexactly(t, 16)
        ok = response == vnc_response(self.password, challenge)
        if not ok:
            self.auth_failures += 1
        return ok

    async def _read_plain(self, t) -> bool:  # noqa: ANN001
        user_len, pass_len = struct.unpack(">II", await readexactly(t, 8))
        user = await readexactly(t, user_len)
        secret = await readexactly(t, pass_len)
        ok = user.decode() == self.username and secret.decode() == self.password
        if not ok:
            self.auth_failures += 1
        return ok

    async def _vencrypt(self, t):  # noqa: ANN001
        await t.write(b"\x00\x02")
        assert await readexactly(t, 2) == b"\x00\x02"
        await t.write(b"\x00")  # 版本确认
        subs = self.vencrypt_subtypes
        await t.write(bytes([len(subs)]) + b"".join(struct.pack(">I", s) for s in subs))
        chosen = struct.unpack(">I", await readexactly(t, 4))[0]

        if chosen in TLS_SUBTYPES:
            await t.write(b"\x01")  # 同意开始 TLS
            tls = TlsTransport(t, self._server_tls_context(x509=chosen in X509_SUBTYPES), server_side=True)
            await tls.handshake()
            t = tls
        if chosen in (SUB_TLS_VNC, SUB_X509_VNC):
            return await self._vnc_auth(t), t
        if chosen in (SUB_TLS_PLAIN, SUB_X509_PLAIN):
            return await self._read_plain(t), t
        assert chosen == 256, f"unexpected VeNCrypt subtype {chosen}"
        return await self._read_plain(t), t

    def _server_tls_context(self, *, x509: bool) -> ssl.SSLContext:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        if x509:
            context.load_cert_chain(self.tls_cert, self.tls_key)  # type: ignore[arg-type]
            return context
        # 匿名 TLS：只用椭圆曲线的匿名套件（不需要 DH 参数）
        context.set_ciphers("aNULL:@SECLEVEL=0")
        context.maximum_version = ssl.TLSVersion.TLSv1_2
        return context

    async def _ard_auth(self, t) -> bool:  # noqa: ANN001
        """服务端的 DH：模数取一个固定的 1024 位奇数（测试不需要它是素数，pow 的结果两端一致即可）。"""
        key_length = 128
        generator = 2
        modulus = int.from_bytes(hashlib.sha512(b"openvnc-test-modulus-a").digest() + hashlib.sha512(b"b").digest(), "big") | 1
        private = secrets.randbits(key_length * 8)
        public = pow(generator, private, modulus)
        await t.write(struct.pack(">HH", generator, key_length))
        await t.write(modulus.to_bytes(key_length, "big") + public.to_bytes(key_length, "big"))
        ciphertext = await readexactly(t, key_length)
        client_public = int.from_bytes(await readexactly(t, key_length), "big")
        shared = pow(client_public, private, modulus)
        key = hashlib.md5(shared.to_bytes(key_length, "big"), usedforsecurity=False).digest()
        try:
            from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

            decryptor = Cipher(algorithms.AES(key), modes.ECB()).decryptor()
            plain = decryptor.update(ciphertext) + decryptor.finalize()
        except Exception:  # noqa: BLE001
            return False
        user = plain[:64].split(b"\0", 1)[0].decode("utf-8", "replace")
        secret = plain[64:].split(b"\0", 1)[0].decode("utf-8", "replace")
        ok = user == self.username and secret == self.password
        if not ok:
            self.auth_failures += 1
        return ok

    async def _serve(self, t) -> None:  # noqa: ANN001
        while True:
            kind = (await readexactly(t, 1))[0]
            if kind == 0:  # SetPixelFormat
                await readexactly(t, 3)  # 填充
                self.client_pixel_format = await readexactly(t, 16)
                self.records.append(("pixel_format", self.client_pixel_format))
            elif kind == 2:  # SetEncodings
                await readexactly(t, 1)
                (count,) = struct.unpack(">H", await readexactly(t, 2))
                self.client_encodings = list(struct.unpack(f">{count}i", await readexactly(t, count * 4)))
                self.records.append(("encodings", tuple(self.client_encodings)))
            elif kind == 3:  # FramebufferUpdateRequest
                incremental, x, y, w, h = struct.unpack(">BHHHH", await readexactly(t, 9))
                self.records.append(("update_request", bool(incremental), w, h))
                if self._queue:
                    await self.send_frame(t, self._queue.pop(0), count_style=self.count_style)
                else:
                    self._unanswered += 1
            elif kind == 4:  # KeyEvent
                down, keysym = struct.unpack(">BxxI", await readexactly(t, 7))
                self.records.append(("key", keysym, bool(down)))
            elif kind == 5:  # PointerEvent
                mask, x, y = struct.unpack(">BHH", await readexactly(t, 5))
                self.records.append(("pointer", mask, x, y))
            elif kind == 6:  # ClientCutText
                await readexactly(t, 3)  # 填充
                (length,) = struct.unpack(">I", await readexactly(t, 4))
                self.records.append(("cut_text", await readexactly(t, length)))
            elif kind == 251:  # SetDesktopSize：屏幕数 u8、填充 u8、宽 u16、高 u16，然后每块屏幕 16 字节
                screens, _, width, height = struct.unpack(">BBHH", await readexactly(t, 6))
                layout = await readexactly(t, screens * 16)
                screen_id = struct.unpack_from(">I", layout, 0)[0] if screens else 0
                self.records.append(("set_desktop_size", width, height, screen_id))
                status = self.resize_status
                self.width, self.height = width, height
                # 矩形头：原因码 1 = 客户端发起，状态码；负载：屏幕数 + 3 字节填充 + 屏幕布局
                reply = struct.pack(">Bxxx", 1) + struct.pack(">IHHHHI", screen_id, 0, 0, width, height, 0)
                await self.send_frame(t, [(PSEUDO_EXTENDED_DESKTOP_SIZE, (1, status, width, height), reply)], count_style="exact")
            else:
                self.records.append(("unknown", kind))
                return
