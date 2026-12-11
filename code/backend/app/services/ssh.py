"""SSH 跳板：建立连接（支持多跳）、给 VNC 开转发通道、给 SFTP 提供客户端。

跳板机的主机密钥采用「首次信任并记住」（TOFU）：记录在数据目录的 known_hosts 里，
之后密钥若发生变化则拒绝连接。
"""
from __future__ import annotations

import asyncio
import base64
import os
import re
from pathlib import Path

from app.rfb.errors import RfbError


class SshError(RfbError):
    """SSH 跳板连接或认证失败。"""


class SshAuthError(SshError):
    """跳板机拒绝了登录（用户名、密码或私钥不对）：这种情况应当请用户补一个密码，而不是直接报错。"""


def parse_hops(spec: str, username: str = "", port: int = 22) -> list[dict]:
    """跳板机字段可以是 host、host:port、user@host:port，多跳用逗号分隔。"""
    pattern = re.compile(r"^(?:(?P<user>[^@:/\s]+)@)?(?P<host>\[[^\]]+\]|[^:/\s]+)(?::(?P<port>\d{1,5}))?$")
    hops: list[dict] = []
    for part in (piece.strip() for piece in (spec or "").split(",")):
        if not part:
            continue
        match = pattern.match(part)
        if not match:
            raise SshError(f"跳板机地址格式不正确：{part}")
        host = match["host"].strip("[]")
        hop_port = int(match["port"] or port)
        if not host or not 1 <= hop_port <= 65535:
            raise SshError(f"跳板机地址格式不正确：{part}")
        hops.append({"host": host, "port": hop_port, "username": match["user"] or username})
    if not hops:
        raise SshError("没有配置跳板机地址")
    return hops


async def connect_ssh(
    hops: list[dict],
    *,
    password: str | None,
    key_path: str = "",
    passphrase: str | None = None,
    timeout: float = 10.0,
    known_hosts: Path | None = None,
    label: str = "跳板机",
):  # noqa: ANN201 - 返回 asyncssh.SSHClientConnection
    """逐跳建立 SSH 连接，返回最后一跳的连接对象。失败时抛 SshError。

    label 用在报错文字里指代这台机器：给 VNC 开隧道时是「跳板机」，做文件传输时是「SSH 主机」。
    passphrase 是私钥的口令；没有单独给时拿 password 去解私钥（界面上它们是同一格）。
    """
    client_keys = None
    if key_path:
        # 「SSH 密码」那一格既能填登录密码，也能填私钥口令：调用方没有单独给口令时，拿它去解私钥
        client_keys = [await asyncio.to_thread(_load_private_key, key_path, passphrase if passphrase is not None else password, label)]

    conn = None
    opened: list = []  # 已经连上的各跳
    try:
        for hop in hops:
            conn = await _connect_hop(conn, hop, password, client_keys, timeout, known_hosts, label)
            opened.append(conn)
    except BaseException:
        for item in opened:
            item.close()
        raise
    return conn


def _connect_hop_factory(known_hosts: Path | None, marker: str, outer):  # noqa: ANN001 - 返回 asyncssh.SSHClient 子类
    """构造 SSH 客户端工厂。

    known_hosts 不为空时带「首次信任」逻辑：asyncssh 先按 known_hosts 校验主机密钥；对不上时调用
    validate_host_public_key：这台主机还没有记录就记下并信任，已经有不同记录则拒绝（可能遭到中间人攻击）。
    outer 不为空表示这一跳是从上一跳里连出去的：它断开后要顺手关掉上一跳，否则前面的连接会一直挂着。
    """
    import asyncssh

    class JumpClient(asyncssh.SSHClient):
        def connection_lost(self, exc: Exception | None) -> None:
            getattr(super(), "connection_lost", lambda _exc: None)(exc)
            if outer is not None and not outer.is_closed():
                outer.close()

    if known_hosts is None:
        return JumpClient

    class TrustOnFirstUse(JumpClient):
        def validate_host_public_key(self, host: str, addr: str, port: int, key) -> bool:  # noqa: ANN001, ARG002
            if _host_has_record(known_hosts, marker):
                return False
            public_line = key.export_public_key("openssh").decode("utf-8", "replace").strip()
            with known_hosts.open("a", encoding="utf-8") as handle:
                handle.write(f"{marker} {public_line}\n")
            return True

    return TrustOnFirstUse


async def _connect_hop(tunnel, hop: dict, password, client_keys, timeout: float, known_hosts: Path | None, label: str):  # noqa: ANN001, ANN001
    import asyncssh

    kwargs: dict = {
        "host": hop["host"],
        "port": hop["port"],
        "connect_timeout": timeout,
        "client_keys": client_keys,  # None = 默认私钥 + ssh-agent
        "tunnel": tunnel,
    }
    if hop["username"]:
        kwargs["username"] = hop["username"]
    if password is not None:
        kwargs["password"] = password
    if known_hosts is not None:
        await asyncio.to_thread(_ensure_file, known_hosts)
        kwargs["known_hosts"] = str(known_hosts)
    else:  # 没有数据目录可用时不校验主机密钥
        kwargs["known_hosts"] = None
    kwargs["client_factory"] = _connect_hop_factory(known_hosts, _marker(hop), tunnel)
    target = f"{hop['host']}:{hop['port']}"
    try:
        return await asyncssh.connect(**kwargs)
    except asyncssh.HostKeyNotVerifiable as exc:
        raise SshError(
            f"{label} {target} 的主机密钥与之前记录的不一致，已中止连接（可能遭到中间人攻击；"
            f"确认{label}确实重装过系统后，可删除数据目录 known_hosts 里的旧记录）"
        ) from exc
    except asyncssh.PermissionDenied as exc:
        raise SshAuthError(f"{label} {target} 认证失败：用户名、密码或私钥不正确") from exc
    except asyncio.TimeoutError as exc:
        raise SshError(f"连接{label} {target} 超时") from exc
    except (OSError, asyncssh.Error) as exc:
        raise SshError(f"无法连接{label} {target}：{exc}") from exc


def _ensure_file(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.touch(exist_ok=True)
    try:
        path.chmod(0o600)
    except OSError:
        pass


def _marker(hop: dict) -> str:
    """known_hosts 里的主机标记：非 22 端口写成 [host]:port。"""
    return hop["host"] if hop["port"] == 22 else f"[{hop['host']}]:{hop['port']}"


def _host_has_record(path: Path, marker: str) -> bool:
    """known_hosts 里是否已经有这台主机的记录。"""
    lines = path.read_text(encoding="utf-8", errors="replace").splitlines() if path.exists() else []
    return any(line.split() and not line.startswith("@") and marker in line.split()[0].split(",") for line in lines)


def _load_private_key(key_path: str, passphrase: str | None, label: str):  # noqa: ANN001 - 返回 asyncssh.SSHKey
    """读出私钥。带口令的私钥没给口令、或口令不对时抛 SshAuthError：界面据此请用户补口令，而不是直接报失败。"""
    import asyncssh

    path = os.path.expanduser(key_path)
    try:
        data = Path(path).read_bytes()
    except OSError as exc:
        raise SshError(f"找不到 SSH 私钥文件，或没有读取权限：{key_path}") from exc
    try:
        return asyncssh.import_private_key(data, passphrase=passphrase)
    except (asyncssh.KeyImportError, asyncssh.KeyEncryptionError) as exc:
        if _key_file_is_encrypted(data):
            raise SshAuthError(f"{label}的私钥带口令，但没有填写口令或口令不正确") from exc
        raise SshError(f"SSH 私钥文件无法识别，请确认它是 PEM 或 OpenSSH 格式的私钥：{key_path}") from exc


def _key_file_is_encrypted(data: bytes) -> bool:
    """私钥文件是不是带口令的。只看文件结构：带口令时各种格式的报错文字并不一样，不能靠报错文字判断。"""
    if b"Proc-Type: 4,ENCRYPTED" in data or b"BEGIN ENCRYPTED PRIVATE KEY" in data:
        return True  # 传统 PEM（PKCS#1）与 PKCS#8
    if b"BEGIN OPENSSH PRIVATE KEY" not in data:
        return False
    try:
        # OpenSSH 格式：去掉首尾标记行后是 base64；解码出来是 15 字节的魔数，紧跟一个「长度 + 加密算法名」，none 表示没有口令
        body = base64.b64decode(b"".join(line for line in data.splitlines() if not line.startswith(b"-"))[:64])
        cipher_len = int.from_bytes(body[15:19], "big")
        return len(body) >= 19 + cipher_len and body[19 : 19 + cipher_len] != b"none"
    except (ValueError, IndexError):
        return False


async def open_forward(conn, host: str, port: int, timeout: float = 10.0):  # noqa: ANN201
    """通过 SSH 连接把 TCP 流转发到 host:port，返回 (reader, writer)。"""
    import asyncssh

    try:
        return await asyncio.wait_for(conn.open_connection(host, port), timeout)
    except asyncio.TimeoutError as exc:
        raise SshError(f"通过跳板机转发到 {host}:{port} 超时") from exc
    except asyncssh.ChannelOpenError as exc:
        raise SshError(f"跳板机不允许转发到 {host}:{port}（{exc.reason or exc.code}）") from exc
    except (OSError, asyncssh.Error) as exc:
        raise SshError(f"通过跳板机连接 {host}:{port} 失败：{exc}") from exc
