"""SFTP 文件传输：每个句柄对应一条 SFTP 连接和一个 WebSocket 通道。

WebSocket 通道负责目录操作，也兼容「整段走 WebSocket」的小文件传输。
大文件走 HTTP 流，数据不经过渲染进程的内存：
  GET /api/sftp/{handle}/download?path=   远端文件 → HTTP 响应流
  PUT /api/sftp/{handle}/upload?path=     HTTP 请求流 → 远端文件
一条连接同一时间只做一个传输；通道关闭时正在进行的 WebSocket 上传会被中止。
"""
from __future__ import annotations

import asyncio
import json
import posixpath
import stat
import time
import uuid
from typing import Any, AsyncIterator

from app.errors import ApiError, error_from_rfb
from app.rfb.errors import RfbError
from .ssh import connect_ssh

CHUNK = 256 * 1024
IDLE_LIMIT = 15 * 60
MAX_DEPTH = 32
TYPE_DIRECTORY = 1  # SFTP 协议里的 FILEXFER_TYPE_DIRECTORY

_background: set[asyncio.Task] = set()


def _close_later(obj: Any, method: str = "close") -> None:  # noqa: ANN001
    """关闭 asyncssh 的对象。它的文件句柄用协程关闭：从同步代码里调用时交给事件循环。"""
    close = getattr(obj, method, None)
    if close is None:
        return
    outcome = close()
    if not asyncio.iscoroutine(outcome):
        return  # SFTPClient.exit() 这类同步方法到此为止
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    task = loop.create_task(outcome)
    _background.add(task)
    task.add_done_callback(_background.discard)


async def _close_quietly(remote_file: Any) -> None:  # noqa: ANN001
    try:
        await remote_file.close()
    except Exception:  # noqa: BLE001 - 关闭失败不影响已经完成的传输
        pass


class SftpFailure(Exception):
    """操作失败，message 可以直接展示给用户。"""


class SftpConnection:
    def __init__(self, conn: Any, sftp: Any) -> None:  # noqa: ANN001 - asyncssh 类型
        self.conn = conn
        self.sftp = sftp
        self.busy = ""  # 正在进行的传输类型：download / upload；空表示空闲
        self.upload_file: Any = None  # noqa: ANN001
        self.upload_remaining = 0
        self.upload_total = 0
        self.last_active = time.monotonic()

    def release(self) -> None:
        """结束当前传输：关掉还没关的文件句柄，连接回到空闲。"""
        if self.upload_file is not None:
            _close_later(self.upload_file)
            self.upload_file = None
        self.busy = ""
        self.last_active = time.monotonic()

    def close(self) -> None:
        self.release()
        _close_later(self.sftp, "exit")
        self.conn.close()


class SftpManager:
    def __init__(self, known_hosts=None) -> None:  # noqa: ANN001
        self.connections: dict[str, SftpConnection] = {}
        self.known_hosts = known_hosts

    async def connect(self, request: dict, *, timeout: float = 10.0) -> str:
        if not isinstance(request, dict):
            raise ApiError(422, "validation", "请求体必须是对象")
        host = str(request.get("host") or "").strip()
        try:
            port = int(request.get("port") or 22)
        except (TypeError, ValueError) as exc:
            raise ApiError(422, "validation", "端口必须是整数") from exc
        if not host:
            raise ApiError(422, "validation", "主机地址不能为空")
        if not 1 <= port <= 65535:
            raise ApiError(422, "validation", "端口必须在 1 到 65535 之间")
        self.sweep()

        try:
            conn = await connect_ssh(
                [{"host": host, "port": port, "username": str(request.get("username") or "")}],
                password=request.get("password"),
                key_path=request.get("keyPath") or "",
                passphrase=request.get("keyPassphrase"),
                timeout=timeout,
                known_hosts=self.known_hosts,
                label="SSH 主机",
            )
        except RfbError as exc:
            raise error_from_rfb(exc) or ApiError(502, "ssh_failed", str(exc)) from exc
        try:
            sftp = await asyncio.wait_for(conn.start_sftp_client(), timeout)
        except BaseException as exc:
            conn.close()
            raise ApiError(502, "sftp_failed", f"无法打开 SFTP 通道：{describe_sftp_error(exc)}") from exc
        handle = uuid.uuid4().hex
        self.connections[handle] = SftpConnection(conn, sftp)
        return handle

    def disconnect(self, handle: str) -> None:
        conn = self.connections.pop(handle, None)
        if conn is not None:
            conn.close()

    def sweep(self) -> None:
        """关闭长时间空闲的连接，避免句柄无限累积。"""
        now = time.monotonic()
        for handle in [h for h, c in self.connections.items() if now - c.last_active > IDLE_LIMIT]:
            self.disconnect(handle)

    def disconnect_all(self) -> None:
        for handle in list(self.connections):
            self.disconnect(handle)

    # ---------------- WebSocket ----------------

    async def serve(self, websocket, handle: str) -> None:  # noqa: ANN001
        conn = self.connections.get(handle)
        if conn is None:
            raise ApiError(404, "not_found", "文件传输连接不存在或已断开")
        await websocket.accept()
        try:
            while True:
                message = await websocket.receive()
                if message["type"] == "websocket.disconnect":
                    break
                conn.last_active = time.monotonic()
                data = message.get("bytes") if message.get("bytes") is not None else message.get("text")
                if isinstance(data, bytes):
                    await self._on_binary(conn, websocket, data)
                elif isinstance(data, str):
                    await self._on_text(conn, websocket, data)
        finally:
            self.disconnect(handle)

    @staticmethod
    async def _send(websocket, data: dict) -> None:  # noqa: ANN001
        await websocket.send_text(json.dumps(data, ensure_ascii=False))

    async def _on_text(self, conn: SftpConnection, websocket, message: str) -> None:  # noqa: ANN001
        try:
            data = json.loads(message)
        except ValueError:
            return
        if not isinstance(data, dict):
            return
        kind = data.get("type")
        path = str(data.get("path") or "")
        try:
            if kind == "list":
                await self._list(conn, websocket, path or ".")
            elif kind == "mkdir":
                self._require(path)
                await conn.sftp.mkdir(path)
                await self._send(websocket, {"type": "done", "transfer": "mkdir", "bytes": 0})
            elif kind == "delete":
                self._require(path)
                await self._delete(conn, path, 0)
                await self._send(websocket, {"type": "done", "transfer": "delete", "bytes": 0})
            elif kind == "rename":
                target = str(data.get("to") or "")
                self._require(path)
                self._require(target)
                await conn.sftp.rename(path, target)
                await self._send(websocket, {"type": "done", "transfer": "rename", "bytes": 0})
            elif kind == "download":
                self._require(path)
                await self._download(conn, websocket, path)
            elif kind == "upload":
                self._require(path)
                size = data.get("size")
                if not isinstance(size, int) or isinstance(size, bool) or size < 0:
                    raise SftpFailure("上传必须声明文件大小")
                await self._begin_upload(conn, path, size)
        except SftpFailure as exc:
            await self._send(websocket, {"type": "error", "message": str(exc)})
        except Exception as exc:  # noqa: BLE001 - 远端返回的错误种类很多，统一转成可读文字
            await self._send(websocket, {"type": "error", "message": describe_sftp_error(exc)})

    async def _on_binary(self, conn: SftpConnection, websocket, data: bytes) -> None:  # noqa: ANN001
        if conn.busy != "upload" or conn.upload_file is None:
            return  # 没有上传任务时的二进制数据直接丢弃
        data = data[: conn.upload_remaining]
        try:
            if data:
                await conn.upload_file.write(data)
            conn.upload_remaining -= len(data)
        except Exception as exc:  # noqa: BLE001
            await self._abort_upload(conn)
            await self._send(websocket, {"type": "error", "message": describe_sftp_error(exc)})
            return
        if conn.upload_remaining <= 0:
            await self._finish_upload(conn, websocket)

    async def _finish_upload(self, conn: SftpConnection, websocket) -> None:  # noqa: ANN001
        remote_file, conn.upload_file = conn.upload_file, None
        total = conn.upload_total
        conn.release()  # 先同步释放连接，再慢慢关远端文件
        await _close_quietly(remote_file)
        await self._send(websocket, {"type": "done", "transfer": "upload", "bytes": total})

    @staticmethod
    async def _abort_upload(conn: SftpConnection) -> None:
        remote_file, conn.upload_file = conn.upload_file, None
        conn.release()
        if remote_file is not None:
            await _close_quietly(remote_file)

    @staticmethod
    def _require(path: str) -> None:
        if not path:
            raise SftpFailure("缺少路径")

    @staticmethod
    def _require_idle(conn: SftpConnection) -> None:
        if conn.busy:
            raise SftpFailure("有文件传输正在进行，请等它结束")

    async def _list(self, conn: SftpConnection, websocket, path: str) -> None:  # noqa: ANN001
        items = []
        for entry in await conn.sftp.readdir(path):
            name = entry.filename if isinstance(entry.filename, str) else entry.filename.decode("utf-8", "replace")
            if name in (".", ".."):
                continue
            items.append({"name": name, **_entry_info(entry.attrs)})
        items.sort(key=lambda item: (not item["isDir"], item["name"].lower()))
        real_path = path
        try:
            real_path = await conn.sftp.realpath(path)  # 从 "." 进入时也能拿到绝对路径
        except Exception:  # noqa: BLE001 - 个别服务端不支持 realpath，退回原样返回
            pass
        await self._send(websocket, {"type": "entries", "path": real_path, "entries": items})

    async def _delete(self, conn: SftpConnection, path: str, depth: int) -> None:
        """删除文件，或递归删除目录。"""
        if depth > MAX_DEPTH:
            raise SftpFailure(f"目录层级过深，无法删除：{path}")
        attrs = await conn.sftp.lstat(path)  # 不跟随符号链接
        if _entry_info(attrs)["isDir"]:
            for entry in await conn.sftp.readdir(path):
                name = entry.filename if isinstance(entry.filename, str) else entry.filename.decode("utf-8", "replace")
                if name not in (".", ".."):
                    await self._delete(conn, posixpath.join(path, name), depth + 1)
            await conn.sftp.rmdir(path)
        else:
            await conn.sftp.remove(path)

    async def _download(self, conn: SftpConnection, websocket, path: str) -> None:  # noqa: ANN001
        self._require_idle(conn)
        attrs = await conn.sftp.stat(path)
        size = int(attrs.size or 0)
        remote_file = await conn.sftp.open(path, "rb")
        conn.busy = "download"
        sent = 0
        try:
            await self._send(websocket, {"type": "download-begin", "path": path, "size": size})
            while True:
                chunk = await remote_file.read(CHUNK)
                if not chunk:
                    break
                await websocket.send_bytes(chunk)
                sent += len(chunk)
            await self._send(websocket, {"type": "done", "transfer": "download", "bytes": sent})
        finally:
            conn.release()  # 先同步释放连接，再慢慢关远端文件
            await _close_quietly(remote_file)

    async def _begin_upload(self, conn: SftpConnection, path: str, size: int) -> None:
        self._require_idle(conn)
        conn.upload_file = await conn.sftp.open(path, "wb")
        conn.upload_remaining = size
        conn.upload_total = size
        conn.busy = "upload"

    # ---------------- HTTP 流式传输 ----------------

    def _connection(self, handle: str) -> SftpConnection:
        conn = self.connections.get(handle)
        if conn is None:
            raise ApiError(404, "not_found", "文件传输连接不存在或已断开")
        return conn

    async def download_stream(self, handle: str, path: str) -> tuple[str, int, AsyncIterator[bytes]]:
        """打开远端文件准备下载。返回 (文件名, 大小, 分块迭代器)；迭代器结束或被关闭时释放连接。"""
        conn = self._connection(handle)
        try:
            self._require(path)
            self._require_idle(conn)
            attrs = await conn.sftp.stat(path)
            if _entry_info(attrs)["isDir"]:
                raise SftpFailure("这是一个目录，请进入目录后下载其中的文件")
            size = int(attrs.size or 0)
            remote_file = await conn.sftp.open(path, "rb")
        except SftpFailure as exc:
            raise ApiError(422, "validation", str(exc))
        except Exception as exc:  # noqa: BLE001
            raise ApiError(502, "sftp_failed", describe_sftp_error(exc))
        conn.busy = "download"

        async def body() -> AsyncIterator[bytes]:
            sent = 0
            try:
                # 按已知大小读够就停：最后一个分块之后不再做网络往返，
                # 否则客户端收完最后一个字节就发起下一次请求时，连接还显示「下载中」
                while sent < size:
                    chunk = await remote_file.read(min(CHUNK, size - sent))
                    if not chunk:
                        break  # 文件在传输过程中变小了
                    sent += len(chunk)
                    yield chunk
            finally:
                conn.release()  # 同步释放；关远端文件是一次网络往返，放在后面
                await _close_quietly(remote_file)

        return posixpath.basename(path) or "download", size, body()

    async def stream_upload(self, handle: str, path: str, stream: AsyncIterator[bytes]) -> int:
        """把 HTTP 请求流写到远端文件。中途失败时尽量删掉传了一半的文件。"""
        conn = self._connection(handle)
        try:
            self._require(path)
            self._require_idle(conn)
        except SftpFailure as exc:
            raise ApiError(422, "validation", str(exc))
        conn.busy = "upload"
        sent = 0
        try:
            remote_file = await conn.sftp.open(path, "wb")
            try:
                async for chunk in stream:
                    if chunk:
                        await remote_file.write(chunk)
                        sent += len(chunk)
            except BaseException as exc:
                await _close_quietly(remote_file)
                if not isinstance(exc, asyncio.CancelledError):
                    await _remove_quietly(conn, path)
                raise
            await _close_quietly(remote_file)
        except SftpFailure as exc:
            raise ApiError(422, "validation", str(exc))
        except Exception as exc:  # noqa: BLE001
            raise ApiError(502, "sftp_failed", describe_sftp_error(exc))
        finally:
            conn.release()
        return sent


async def _remove_quietly(conn: SftpConnection, path: str) -> None:
    try:
        await conn.sftp.remove(path)
    except Exception:  # noqa: BLE001 - 清理失败就留着，别掩盖原始错误
        pass


def _entry_info(attrs: Any) -> dict:  # noqa: ANN001 - asyncssh.SFTPAttrs
    """目录项属性 → 大小、修改时间、是否目录。没有权限位时退回类型字段。"""
    if attrs.permissions is not None:
        is_dir = stat.S_ISDIR(attrs.permissions)
    else:
        is_dir = attrs.type == TYPE_DIRECTORY
    return {"size": int(attrs.size or 0), "mtime": int(attrs.mtime or 0), "isDir": bool(is_dir)}


def describe_sftp_error(exc: BaseException) -> str:
    """把 SFTP / SSH 的异常翻译成一句话。"""
    try:
        import asyncssh

        if isinstance(exc, asyncssh.SFTPNoSuchFile):
            return f"文件或目录不存在：{exc.reason or ''}".strip("： ")
        if isinstance(exc, asyncssh.SFTPPermissionDenied):
            return f"权限不足：{exc.reason or ''}".strip("： ")
        if isinstance(exc, asyncssh.SFTPError):
            return exc.reason or str(exc) or "远程操作失败"
        if isinstance(exc, (asyncssh.Error, OSError)):
            return f"连接中断或远程操作失败：{exc}"
    except Exception:  # noqa: BLE001 - asyncssh 不可用时退回通用描述
        pass
    return str(exc) or "远程操作失败"


__all__ = ["SftpConnection", "SftpFailure", "SftpManager", "describe_sftp_error"]
