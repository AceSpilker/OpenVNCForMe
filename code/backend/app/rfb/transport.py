"""字节流传输层。

三种实现共用同一个极简接口（read / write / close）：
  TcpTransport         直连 TCP
  SshChannelTransport  SSH 端口转发的通道（由 services.ssh 提供）
  TlsTransport         TLS，叠加在任意传输之上（VeNCrypt 的 anonTLS / X509），因此经 SSH 隧道也能用

握手期间每次读取都有超时，避免对端静默时永远挂起；握手完成后 read_timeout 置为 None，
因为空闲的远程桌面可能几分钟都不发数据。
"""
from __future__ import annotations

import asyncio
import errno
import socket
import ssl
import sys
from typing import Protocol

from .errors import ConnectionClosed, HostUnreachable, ProtocolError

HANDSHAKE_READ_TIMEOUT = 15.0

try:  # asyncssh 是正式依赖，这里只是不让「传输层」的单元测试强依赖它
    import asyncssh

    _SSH_ERRORS: tuple[type[BaseException], ...] = (asyncssh.Error, ConnectionError, OSError)
except ImportError:  # pragma: no cover
    _SSH_ERRORS = (ConnectionError, OSError)


class Transport(Protocol):
    read_timeout: float | None

    async def read(self, n: int, timeout: float | None = None) -> bytes: ...

    async def write(self, data: bytes) -> None: ...

    async def close(self) -> None: ...


async def readexactly(transport: Transport, n: int, timeout: float | None = None) -> bytes:
    """读取恰好 n 字节；对端关闭抛 ConnectionClosed，超时抛 TimeoutError。

    timeout 为 None 时使用传输层当前的 read_timeout（握手期 15 秒，会话期不限）。
    """
    buf = bytearray()
    while len(buf) < n:
        chunk = await transport.read(n - len(buf), timeout)
        if not chunk:
            raise ConnectionClosed("连接已被远程主机关闭")
        buf += chunk
    return bytes(buf)


def enable_keepalive(sock: socket.socket, idle: int = 30, interval: int = 10, count: int = 3) -> None:
    """打开系统 TCP 保活，让「网线被拔」这类静默断链能被检测到。各平台参数不同，失败就算了。"""
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
        if sys.platform == "darwin":
            # macOS：TCP_KEEPALIVE 是空闲秒数，间隔与次数沿用系统默认
            import struct

            sock.setsockopt(socket.IPPROTO_TCP, 0x10, struct.pack("I", idle))  # TCP_KEEPALIVE
        elif sys.platform.startswith("win"):
            # Windows：SIO_KEEPALIVE_VALS，参数为 (空闲毫秒, 间隔毫秒)
            import struct

            sock.ioctl(0x98000004, struct.pack("LLH", idle * 1000, interval * 1000, 16))  # type: ignore[attr-defined]
        else:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPIDLE, idle)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPINTVL, interval)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPCNT, count)
    except OSError:
        pass


class TcpTransport:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self._reader = reader
        self._writer = writer
        self._closed = False
        self.read_timeout: float | None = HANDSHAKE_READ_TIMEOUT

    async def read(self, n: int, timeout: float | None = None) -> bytes:
        effective = self.read_timeout if timeout is None else timeout
        try:
            return await asyncio.wait_for(self._reader.read(max(n, 1)), effective)
        except (ConnectionResetError, BrokenPipeError):
            return b""

    async def write(self, data: bytes) -> None:
        if self._closed:
            raise ConnectionClosed("连接已关闭")
        self._writer.write(data)
        try:
            await self._writer.drain()
        except (ConnectionResetError, BrokenPipeError) as exc:
            raise ConnectionClosed("连接已被远程主机关闭") from exc

    async def close(self) -> None:
        self._closed = True
        try:
            self._writer.close()
            await self._writer.wait_closed()
        except Exception:  # noqa: BLE001 - 关闭阶段的任何异常都无需上报
            pass


async def open_tcp(host: str, port: int, timeout: float = 10.0) -> TcpTransport:
    """建立 TCP 连接，并把常见网络异常翻译成 HostUnreachable(reason)。"""
    try:
        reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout)
    except socket.gaierror as exc:
        raise HostUnreachable("dns", f"无法解析主机名：{host}") from exc
    except asyncio.TimeoutError as exc:
        raise HostUnreachable("timeout", f"连接 {host}:{port} 超时") from exc
    except ConnectionRefusedError as exc:
        raise HostUnreachable("refused", f"连接被拒绝：{host}:{port}") from exc
    except OSError as exc:
        if exc.errno in (errno.ENETUNREACH, errno.EHOSTUNREACH):
            reason = "network"
        else:
            reason = "refused"
        raise HostUnreachable(reason, f"无法连接 {host}:{port}：{exc.strerror or exc}") from exc
    sock = writer.get_extra_info("socket")
    if isinstance(sock, socket.socket):
        enable_keepalive(sock)
    return TcpTransport(reader, writer)


class SshChannelTransport:
    """把 asyncssh 的通道读写对象适配成 Transport。"""

    def __init__(
        self,
        reader: asyncssh.SSHReader,
        writer: asyncssh.SSHWriter,
        connection: asyncssh.SSHClientConnection | None = None,
    ) -> None:
        self._reader = reader
        self._writer = writer
        self._connection = connection  # 给出时，关闭通道的同时关闭整条 SSH 连接
        self.read_timeout: float | None = HANDSHAKE_READ_TIMEOUT

    async def read(self, n: int, timeout: float | None = None) -> bytes:
        effective = self.read_timeout if timeout is None else timeout
        try:
            return await asyncio.wait_for(self._reader.read(max(n, 1)), effective)
        except asyncio.TimeoutError:
            raise
        except _SSH_ERRORS as exc:
            raise ConnectionClosed(f"SSH 通道已断开：{exc}") from exc

    async def write(self, data: bytes) -> None:
        try:
            self._writer.write(data)
            await self._writer.drain()
        except _SSH_ERRORS as exc:
            raise ConnectionClosed(f"SSH 通道写入失败：{exc}") from exc

    async def close(self) -> None:
        try:
            self._writer.close()
            await self._writer.wait_closed()
        except Exception:  # noqa: BLE001
            pass
        if self._connection is not None:
            self._connection.close()  # 只关通道的话 SSH 连接会一直留着


# -------------------------------- TLS --------------------------------


def anon_tls_context() -> ssl.SSLContext:
    """VeNCrypt 的匿名 TLS（TLSNone / TLSVnc / TLSPlain）：DH 密钥交换、没有证书。

    匿名套件不在 OpenSSL 默认列表里，且被安全级别 1 禁用，必须显式降级。
    """
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    ctx.set_ciphers("aNULL:@SECLEVEL=0")
    ctx.maximum_version = ssl.TLSVersion.TLSv1_2  # TLS 1.3 没有匿名套件
    return ctx


def cert_tls_context() -> ssl.SSLContext:
    """VeNCrypt 的 X509 子类型：握手阶段不校验证书，拿到证书后再按证书策略核对。"""
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    # 自签名、小密钥、老算法的服务器证书在 VNC 里很常见，降低安全级别以兼容
    ctx.set_ciphers("DEFAULT:@SECLEVEL=0")
    return ctx


class TlsTransport:
    """基于 ssl.SSLObject + MemoryBIO 的 TLS，不依赖 socket，因此可以跑在 SSH 通道上。"""

    def __init__(
        self,
        base: Transport,
        context: ssl.SSLContext,
        server_hostname: str | None = None,
        *,
        server_side: bool = False,
    ) -> None:
        self._base = base
        self._incoming = ssl.MemoryBIO()
        self._outgoing = ssl.MemoryBIO()
        self._pending = b""  # 已从网络读出、尚未灌入 SSL 层的字节
        self._ssl = context.wrap_bio(
            self._incoming, self._outgoing, server_side=server_side, server_hostname=server_hostname
        )
        self._peer_cert: bytes | None = None
        self.read_timeout: float | None = HANDSHAKE_READ_TIMEOUT

    async def _flush_outgoing(self) -> None:
        data = self._outgoing.read()
        if data:
            await self._base.write(data)

    async def _feed_pending(self) -> bool:
        """把待灌入的字节尽量送进 SSL 层；返回 True 表示已全部灌入（可以继续读网络）。"""
        while self._pending:
            try:
                consumed = self._incoming.write(self._pending)
            except ssl.SSLWantWriteError:
                # SSL 层缓冲已满：等上层调用 read/do_handshake 消费后再试
                return False
            self._pending = self._pending[consumed:]
        return True

    async def _pump(self) -> None:
        """SSL 层需要更多数据：先灌入已读出的字节，不够再读网络。"""
        if not await self._feed_pending():
            return
        await self._flush_outgoing()
        data = await self._base.read(65536, self.read_timeout)
        if not data:
            raise ConnectionClosed("TLS 会话被远程主机关闭")
        self._pending = data
        await self._feed_pending()

    async def handshake(self, timeout: float = HANDSHAKE_READ_TIMEOUT) -> None:
        try:
            async with asyncio.timeout(timeout):
                while True:
                    try:
                        self._ssl.do_handshake()
                        break
                    except ssl.SSLWantReadError:
                        await self._pump()
                    except ssl.SSLWantWriteError:
                        await self._flush_outgoing()
        except TimeoutError as exc:
            raise HostUnreachable("timeout", "TLS 握手超时") from exc
        except ssl.SSLError as exc:
            reason = getattr(exc, "verify_message", None) or exc
            raise ProtocolError(f"TLS 握手失败：{reason}") from exc
        except (ConnectionResetError, BrokenPipeError) as exc:
            raise ConnectionClosed("TLS 握手时连接被关闭") from exc
        self._peer_cert = self._ssl.getpeercert(binary_form=True)
        await self._flush_outgoing()

    @property
    def peer_certificate(self) -> bytes | None:
        """服务端证书的 DER 编码；匿名 TLS 返回 None。"""
        return self._peer_cert

    async def read(self, n: int, timeout: float | None = None) -> bytes:
        effective = self.read_timeout if timeout is None else timeout
        try:
            async with asyncio.timeout(effective):
                while True:
                    try:
                        return self._ssl.read(max(n, 1))
                    except ssl.SSLWantReadError:
                        await self._pump()
                    except ssl.SSLWantWriteError:
                        await self._flush_outgoing()
        except ssl.SSLEOFError as exc:
            raise ConnectionClosed("TLS 会话被远程主机关闭") from exc
        except ssl.SSLError as exc:
            raise ConnectionClosed(f"TLS 会话中断：{exc}") from exc
        except (ConnectionResetError, BrokenPipeError) as exc:
            raise ConnectionClosed("TLS 会话被远程主机关闭") from exc

    async def write(self, data: bytes) -> None:
        try:
            self._ssl.write(data)
        except ssl.SSLWantWriteError:
            # 加密缓冲区已满：先发出去再重试
            await self._flush_outgoing()
            self._ssl.write(data)
        except ssl.SSLError as exc:
            raise ConnectionClosed(f"TLS 写入失败：{exc}") from exc
        await self._flush_outgoing()

    async def close(self) -> None:
        try:
            self._ssl.unwrap()
        except Exception:  # noqa: BLE001 - 关闭通知失败可以忽略
            pass
        try:
            await self._flush_outgoing()
        except Exception:  # noqa: BLE001
            pass
        await self._base.close()
