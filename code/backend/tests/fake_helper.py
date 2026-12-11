"""测试用的假助手：按 code/helper/proto.go 的协议实现被控机那一半（TLS 1.3 + 帧），剪贴板在内存里。

和真的助手（Go）是两份独立实现：后端对着它测，再对着真的助手做一项对接测试（test_clipshare.py 末尾）。

也能当独立进程跑（端到端用例用它演被控机那一半）：

    python -m tests.fake_helper --state-dir <目录>            监听随机端口，就绪后在标准输出打一行 {"type": "ready", "port": …}

目录里有三样东西：cert.pem / key.pem（有了就接着用：「助手重启了」而不是「换了一个」）、
control.json（写 {"simulate": [路径…]} 就是「被控机上有人复制了这些文件」）、report.json（它现在的样子，随用随读）。
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import secrets
import ssl
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from app.helper.client import fingerprint_part

FRAME_JSON, FRAME_DATA = 0, 1
CHUNK = 256 * 1024


def make_cert(folder: Path) -> tuple[Path, Path]:
    """自签的 ECDSA 证书（和助手生成的一样是 P-256），有效期一天。"""
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Fake OpenVNCForMe Helper")])
    now = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(hours=1))
        .not_valid_after(now + timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=False)
        .sign(key, hashes.SHA256())
    )
    cert_path, key_path = folder / "cert.pem", folder / "key.pem"
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    return cert_path, key_path


def describe(path: str) -> dict[str, Any]:
    stat = os.stat(path)
    is_dir = os.path.isdir(path)
    return {
        "name": os.path.basename(path.rstrip("/\\")),
        "path": path,
        "size": 0 if is_dir else stat.st_size,
        "mtime": int(stat.st_mtime),
        "dir": is_dir,
        "ref": hashlib.sha256(path.encode()).hexdigest()[:16],
    }


def public(files: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [{key: value for key, value in item.items() if key != "path"} for item in files]


async def read_frame(reader: asyncio.StreamReader) -> tuple[int, bytes]:
    head = await reader.readexactly(5)
    return head[0], await reader.readexactly(int.from_bytes(head[1:], "big"))


def frame(kind: int, payload: bytes) -> bytes:
    return bytes([kind]) + len(payload).to_bytes(4, "big") + payload


def send(writer: asyncio.StreamWriter, message: dict[str, Any]) -> None:
    writer.write(frame(FRAME_JSON, json.dumps(message, ensure_ascii=False).encode("utf-8")))


class FakeHelper:
    def __init__(
        self,
        *,
        pin: str = "123456",
        name: str = "被控机",
        max_file: int = 1 << 20,
        max_batch: int = 2 << 20,
        cert_dir: Path | None = None,
        inbox_dir: Path | None = None,
    ) -> None:
        self.pin, self.name, self.max_file, self.max_batch = pin, name, max_file, max_batch
        self.clipboard: list[dict[str, Any]] = []  # 被控机剪贴板里现在的文件
        self.self_paths: list[str] = []  # 最近一次由 clip.set 放上去的
        self.tokens: dict[str, str] = {}  # 令牌 → 设备名
        self.requests: list[str] = []  # 收到的请求类型
        self.on_change: Callable[[], None] | None = None  # 每处理完一个请求调一次
        self.inbox = inbox_dir or Path(tempfile.mkdtemp(prefix="fake-helper-")) / "inbox"  # 收到的文件放这里
        self.wrong_hash = False  # 设为 True：发文件时故意报错的摘要
        self.folder = cert_dir or Path(tempfile.mkdtemp(prefix="fake-helper-cert-"))
        self.folder.mkdir(parents=True, exist_ok=True)
        if (self.folder / "cert.pem").exists() and (self.folder / "key.pem").exists():
            self.cert_path, self.key_path = self.folder / "cert.pem", self.folder / "key.pem"  # 还用上次的证书
        else:
            self.cert_path, self.key_path = make_cert(self.folder)
        self.server: asyncio.AbstractServer | None = None
        self.port = 0
        self._writers: set[asyncio.StreamWriter] = set()

    @property
    def fingerprint(self) -> str:
        return fingerprint_part(x509.load_pem_x509_certificate(self.cert_path.read_bytes()).public_bytes(serialization.Encoding.DER))

    def code(self) -> str:
        part = self.fingerprint
        return f"{part[:4]}-{part[4:8]}-{part[8:12]}-{part[12:]}-{self.pin}"

    async def start(self, port: int = 0) -> None:
        """port 给了就监听那个端口（测试里用来「顶替」另一个助手）"""
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_3
        context.load_cert_chain(self.cert_path, self.key_path)
        self.server = await asyncio.start_server(self._handle, "127.0.0.1", port, ssl=context)
        self.port = self.server.sockets[0].getsockname()[1]  # type: ignore[index,union-attr]

    async def stop(self) -> None:
        if self.server is not None:
            self.server.close()
            await self.server.wait_closed()
        for writer in list(self._writers):
            writer.close()

    def simulate(self, paths: list[str] | None) -> None:
        """用户在被控机上复制了这些文件（None 表示复制了别的东西）。"""
        self.clipboard = [describe(path) for path in paths or []]
        self.self_paths = []
        asyncio.create_task(self.broadcast({"type": "clip.changed", "files": public(self.clipboard)}))

    async def broadcast(self, message: dict[str, Any]) -> None:
        for writer in list(self._writers):
            send(writer, message)
        await asyncio.gather(*(writer.drain() for writer in list(self._writers)), return_exceptions=True)

    async def _handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            kind, payload = await read_frame(reader)
            first = json.loads(payload)
            token = ""  # 这条连接用的令牌（配对时是新签发的那个；忘记配对时要作废它）
            if first.get("type") == "pair":
                if str(first.get("pin")) != self.pin:
                    send(writer, {"type": "error", "code": "bad_pin", "message": "配对码不对"})
                    await writer.drain()
                    return
                token = secrets.token_urlsafe(24)
                self.tokens[token] = str(first.get("name") or "")
                send(writer, {"type": "paired", "token": token})
            elif first.get("type") == "hello":
                if first.get("token") not in self.tokens:
                    send(writer, {"type": "error", "code": "unauthorized", "message": "没有配对过"})
                    await writer.drain()
                    return
                token = str(first.get("token"))
            else:
                send(writer, {"type": "error", "code": "bad_request", "message": "先认证"})
                await writer.drain()
                return
            self._writers.add(writer)
            send(
                writer,
                {"type": "welcome", "name": self.name, "limits": {"maxFile": self.max_file, "maxBatch": self.max_batch}, "files": public(self.clipboard)},
            )
            await writer.drain()
            if self.on_change is not None:
                self.on_change()  # 刚配对完 / 刚连上：现状变了
            current: dict[str, Any] | None = None
            received: dict[str, str] = {}  # 这一批收到的：相对名字 → 磁盘路径
            folders: dict[str, str] = {}  # 这一批收到的顶层文件夹：名字 → 磁盘路径
            batch_root = self.inbox / "batch"
            batch_bytes = 0
            while True:
                kind, payload = await read_frame(reader)
                if kind == FRAME_DATA:
                    if current is None:
                        send(writer, {"type": "error", "code": "protocol", "message": "没有正在接收的文件"})
                        break
                    if current["got"] + len(payload) > current["size"]:
                        current["handle"].close()
                        os.unlink(current["part"])
                        send(writer, {"type": "error", "code": "protocol", "message": "发得比声明的多"})
                        break
                    current["handle"].write(payload)
                    current["hash"].update(payload)
                    current["got"] += len(payload)
                    continue
                message = json.loads(payload)
                kind_of = str(message.get("type"))
                self.requests.append(kind_of)
                if kind_of == "ping":
                    send(writer, {"type": "pong", "t": message.get("t")})
                elif kind_of == "clip.get":
                    send(writer, {"type": "clip", "id": message.get("id"), "files": public(self.clipboard)})
                elif kind_of == "clip.set":
                    paths = []
                    for name in message.get("names") or []:
                        hit = received.get(name) or folders.get(name)  # 文件按名字，文件夹按顶层名字
                        if hit is None:
                            paths = []
                            break
                        paths.append(hit)
                    if not paths:
                        send(writer, {"type": "error", "id": message.get("id"), "code": "bad_name", "message": "这一批里没有"})
                    else:
                        self.clipboard = [describe(path) for path in paths]
                        self.self_paths = paths
                        send(writer, {"type": "done", "id": message.get("id")})
                elif kind_of == "xfer.pull":
                    found = next((item for item in self.clipboard if item["ref"] == message.get("ref")), None)
                    if found is None:
                        send(writer, {"type": "error", "id": message.get("id"), "code": "not_found", "message": "剪贴板里已经没有这个文件"})
                    else:
                        await self._send_files(writer, int(message.get("id") or 0), found)
                        send(writer, {"type": "xfer.done", "id": message.get("id")})
                elif kind_of == "xfer.begin":
                    size, name = int(message.get("size") or 0), str(message.get("name") or "")
                    if size < 0:
                        send(writer, {"type": "error", "id": message.get("id"), "code": "bad_request", "message": "大小不对"})
                    elif size > self.max_file or batch_bytes + size > self.max_batch:
                        send(writer, {"type": "error", "id": message.get("id"), "code": "too_large", "message": "超过上限"})
                    else:
                        if current is not None:
                            current["handle"].close()
                            os.unlink(current["part"])
                        final = batch_root / name.replace("\\", "/")
                        final.parent.mkdir(parents=True, exist_ok=True)
                        handle = open(str(final) + ".part", "wb")
                        current = {"handle": handle, "part": str(final) + ".part", "final": final, "size": size, "got": 0, "id": message.get("id"), "hash": hashlib.sha256()}
                        send(writer, {"type": "xfer.ready", "id": message.get("id")})
                elif kind_of == "xfer.end":
                    if current is None or message.get("id") != current["id"]:
                        send(writer, {"type": "error", "id": message.get("id"), "code": "bad_request", "message": "没有正在接收的文件"})
                    else:
                        current["handle"].close()
                        digest = current["hash"].hexdigest()
                        if current["got"] != current["size"]:
                            os.unlink(current["part"])
                            send(writer, {"type": "error", "id": message.get("id"), "code": "io_error", "message": "没收够"})
                        elif str(message.get("sha256") or "").lower() != digest:
                            os.unlink(current["part"])
                            send(writer, {"type": "error", "id": message.get("id"), "code": "bad_hash", "message": "摘要不对"})
                        else:
                            os.rename(current["part"], current["final"])
                            relative = name_of(current["final"], batch_root)
                            received[relative] = str(current["final"])
                            folders.setdefault(relative.split("/", 1)[0], str(batch_root / relative.split("/", 1)[0]))
                            batch_bytes += current["size"]
                            send(writer, {"type": "xfer.ok", "id": message.get("id")})
                        current = None
                elif kind_of == "unpair":
                    self.tokens.pop(token, None)  # 这个令牌从此作废，回完就断开
                    send(writer, {"type": "done", "id": message.get("id")})
                else:
                    send(writer, {"type": "error", "id": message.get("id"), "code": "bad_request", "message": "不认识"})
                await writer.drain()
                if self.on_change is not None:
                    self.on_change()
                if kind_of == "unpair":
                    break
        except (asyncio.IncompleteReadError, ConnectionError, ssl.SSLError, ValueError, KeyError):
            pass
        finally:
            self._writers.discard(writer)
            writer.close()

    async def _send_files(self, writer: asyncio.StreamWriter, transfer_id: int, item: dict[str, Any]) -> None:
        root = item["path"]
        files = sorted(path for path in Path(root).rglob("*") if path.is_file()) if item["dir"] else [Path(root)]
        for path in files:
            rel = path.relative_to(Path(root).parent) if item["dir"] else path.name
            data = path.read_bytes()
            send(writer, {"type": "xfer.begin", "id": transfer_id, "name": str(rel).replace(os.sep, "/"), "size": len(data)})
            for start in range(0, len(data), CHUNK):
                writer.write(frame(FRAME_DATA, data[start : start + CHUNK]))
            digest = hashlib.sha256(data).hexdigest() if not self.wrong_hash else "0" * 64
            send(writer, {"type": "xfer.end", "id": transfer_id, "sha256": digest})
        await writer.drain()


async def standalone(state_dir: str, port: int = 0) -> None:
    """当独立进程跑：证书、令牌、控制文件、现状文件都放在 state_dir 里（真的助手是 openvnc-helper.state 文件夹）。
    令牌和证书落盘，所以进程重启之后还是「同一个助手」；把 cert.pem 删掉再启动就是「换了一个」。"""
    folder = Path(state_dir)
    folder.mkdir(parents=True, exist_ok=True)
    control, report = folder / "control.json", folder / "report.json"
    tokens_file = folder / "tokens.json"
    helper = FakeHelper(cert_dir=folder, inbox_dir=folder / "inbox")
    if tokens_file.exists():
        helper.tokens = json.loads(tokens_file.read_text(encoding="utf-8"))

    def write_report() -> None:
        if helper.tokens:
            tokens_file.write_text(json.dumps(helper.tokens), encoding="utf-8")
        # 收到的文件都在 inbox/batch 下面；键是相对它的路径（文件夹里的带着相对路径）
        batch = helper.inbox / "batch"
        received = sorted(str(item.relative_to(batch)) for item in batch.rglob("*") if item.is_file()) if batch.exists() else []
        data = {
            "code": helper.code(),
            "requests": list(helper.requests),
            "clipboard": public(helper.clipboard),
            "inbox": {name: str(batch / name) for name in received if not name.endswith(".part")},
            "tokens": len(helper.tokens),
        }
        report.with_suffix(".tmp").write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        os.replace(report.with_suffix(".tmp"), report)

    helper.on_change = write_report
    await helper.start(port)
    write_report()
    print(json.dumps({"type": "ready", "port": helper.port}), flush=True)
    seen = None
    while True:
        await asyncio.sleep(0.05)
        try:
            raw = control.read_text(encoding="utf-8")
        except OSError:
            raw = ""  # 还没有控制文件：被控机剪贴板里没有文件
        if raw == seen:
            continue
        seen = raw
        try:
            command = json.loads(raw) if raw.strip() else {}
        except ValueError:
            continue  # 用例正在写这个文件，读到半截：下一轮再读
        paths = command.get("simulate")
        helper.simulate(None if paths is None else [str(item) for item in paths])
        write_report()


def name_of(final: Path, root: Path) -> str:
    return str(final.relative_to(root)).replace(os.sep, "/")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="测试用的假助手（被控机那一半），当独立进程跑")
    parser.add_argument("--state-dir", required=True, help="证书、令牌、control.json、report.json 都放在这里")
    parser.add_argument("--port", type=int, default=0, help="监听的端口，默认随便挑一个")
    options = parser.parse_args()
    asyncio.run(standalone(options.state_dir, options.port))
