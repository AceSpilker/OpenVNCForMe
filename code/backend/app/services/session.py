"""会话管理：建立 VNC 连接，把帧缓冲更新推给渲染进程的 WebSocket，转发键鼠与剪贴板。

画面是一条两段的流水线：

  读帧（RfbClient 的读循环）  收到一次更新就把它画进帧缓冲，按帧率上限节流，然后向远程主机请求下一次更新；
  投递（每个会话一个任务）    把变化区域从帧缓冲里取出来，压缩后发给渲染进程；上一帧等到渲染进程的回执
                              （或超时）才发下一帧。

以前这两段是连在一起做的：收到一帧之后要先压缩、发送，才去请求下一帧。压缩要十来毫秒，发送要等渲染
进程那边的消息循环，全都算进了向远程主机要下一帧的等待里；渲染进程忙不过来时帧还会在通道里越积越多，
看到的是越来越旧的画面。分开之后，压缩和渲染的时间不再拖慢要帧的节奏（压缩放在线程里做），渲染慢的
时候新画面在「待发」位置上合并，永远只发最新的一帧。

所以帧确认不只是统计用：渲染进程画完每一帧都要回执。
"""
from __future__ import annotations

import asyncio
import inspect
import json
import struct
import time
import uuid
import zlib
from collections import Counter, deque
import logging
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from app.errors import ApiError, error_from_rfb
from app.rfb.auth import AuthOptions
from app.rfb.const import SEC_DH
from app.rfb.client import QUALITY_LEVELS, Bell, Clipboard, DesktopName, FormatChanged, ResizeResult, RfbClient, Update
from app.rfb.errors import ConnectionClosed, ProtocolError
from app.rfb.transport import SshChannelTransport, Transport, open_tcp
from app.storage.repo import Repositories, normalize_connection, now_str
from .ssh import connect_ssh, open_forward, parse_hops

FRAME_MAGIC = b"OVF2"
FRAME_HEADER = struct.Struct("<4sHHHH")  # 魔数、帧号、矩形数、帧缓冲宽、高
FRAME_RECT = struct.Struct("<HHHH")
CONNECT_TIMEOUT = 10.0
STATS_INTERVAL = 1.0
# 等渲染进程回执最多等多久。回执准时就越等越短（有下限），迟迟不来就越等越长（有上限）：
# 渲染进程特别慢的时候不会因为它跟不上就往通道里灌帧；回执偶尔丢了也不会把整条流水线卡死
ACK_TIMEOUT_MIN = 0.1
ACK_TIMEOUT_MAX = 1.0
# 发给渲染进程的帧要不要压缩。压缩要占两头各一个线程、解压出来的还是同样多的字节，所以只有
# 压完确实小很多才值得；小帧、照片和视频这类压不小的画面直接发原始数据
FRAME_COMPRESS_LEVEL = 1
FRAME_COMPRESS_MIN_BYTES = 4096
FRAME_COMPRESS_MAX_RATIO = 0.5
GRACE_SECONDS = 30.0  # 最后一个观看者离开后会话保留多久（页面刷新、重连时可以接回）
ADAPTIVE_ACTIVE_WINDOW = 1.0  # 距上一帧在这个秒数内，才算「画面在连续变化」
LATENCY_WINDOW = 3.0  # 延迟取最近这么多个秒里帧响应时间的最小值
MERGE_AREA_RATIO = 0.5  # 变化面积超过画面的一半时，直接发整帧更省事

# 渲染进程 → 后端 的二进制消息类型
OP_KEY = 0x01
OP_POINTER = 0x02
OP_ACK = 0x03
OP_CLIPBOARD = 0x05

SECURITY_NAMES = {1: "无认证", 2: "VNC 密码", 16: "Tight", 19: "VeNCrypt", 30: "ARD"}

log = logging.getLogger("openvnc.session")


@dataclass
class PendingFrame:
    """从帧缓冲里取好、等着发给渲染进程的一帧。像素是取出来那一刻的快照，之后帧缓冲怎么变都不影响它。"""

    width: int
    height: int
    rects: list[tuple[int, int, int, int]]
    pixels: list[bytes]
    encodings: dict[str, int]


def encode_frame(frame_id: int, frame: PendingFrame) -> bytes:
    """一帧 → 要发给渲染进程的字节。以 'OVF2' 开头的是没压缩的帧，其余是 zlib 压缩的（布局见 shared/protocol.ts）。

    这个函数在线程里跑：大帧的压缩要十来毫秒，不能占着事件循环。
    """
    parts = [FRAME_HEADER.pack(FRAME_MAGIC, frame_id, len(frame.rects), frame.width, frame.height)]
    parts.extend(FRAME_RECT.pack(*rect) for rect in frame.rects)
    parts.extend(frame.pixels)
    raw = b"".join(parts)
    if len(raw) < FRAME_COMPRESS_MIN_BYTES:
        return raw
    packed = zlib.compress(raw, FRAME_COMPRESS_LEVEL)
    return packed if len(packed) <= len(raw) * FRAME_COMPRESS_MAX_RATIO else raw


@dataclass
class Session:
    id: str
    name: str
    connection_id: int | None
    client: RfbClient
    quality: str
    fps_cap: int
    clip_mode: str
    clip_encode: str  # 本机 → 远程用哪种单字节编码发（auto 已按远程系统定成 utf8 / gbk）
    clip_decode: str  # 远程 → 本机按什么解码（保持 auto：先按 UTF-8 试，再 GBK，再 Latin-1）
    adaptive: bool
    remote_os: str = "other"  # 远程系统：win / mac / lin / pi / other。决定剪贴板编码和快捷键换算
    started_at: float = field(default_factory=time.time)
    # 文件剪贴板要到同一台主机的助手那里去连：直连用 host，经 SSH 隧道的复用同一条隧道
    host: str = ""
    tunnel: Any = None
    closers: list = field(default_factory=list)  # 关闭会话时要顺带关闭的资源（SSH 连接等）
    listeners: set = field(default_factory=set)
    send_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    stream_task: asyncio.Task | None = None
    deliver_task: asyncio.Task | None = None
    stats_task: asyncio.Task | None = None
    close_timer: asyncio.TimerHandle | None = None
    closing: bool = False
    # 投递流水线
    pending: PendingFrame | None = None  # 取好了、还没发出去的帧（新来的画面合并进来）
    pending_event: asyncio.Event = field(default_factory=asyncio.Event)
    ack_event: asyncio.Event = field(default_factory=asyncio.Event)
    ack_timeout: float = field(default_factory=lambda: ACK_TIMEOUT_MIN)  # 创建时取，测试里可以改模块常量
    # 流控与统计
    frame_id: int = 0
    outstanding: int = 0  # 已向远程主机请求、尚未收到的更新数
    pending_full: bool = False  # 下一次请求要全量更新（切换画质、分辨率变化之后）
    request_sent_at: float = 0.0
    last_frame_at: float = 0.0
    pending_ack: dict[int, float] = field(default_factory=dict)
    render_latency_ms: float = 0.0
    # (时刻, 毫秒)：画面连续变化时「请求更新 → 收到画面」的耗时，用来估计到远程主机的往返延迟
    latencies: deque = field(default_factory=lambda: deque(maxlen=240))
    frames_sent: int = 0
    bytes_sent: int = 0
    encodings: Counter = field(default_factory=Counter)
    # 自适应画质
    adaptive_low: bool = False
    slow_streak: int = 0
    fast_streak: int = 0

    def info(self) -> dict[str, Any]:
        return {
            "sessionId": self.id,
            "connectionId": self.connection_id,
            "name": self.name,
            "width": self.client.width,
            "height": self.client.height,
            "quality": self.quality,
            "startedAt": datetime.fromtimestamp(self.started_at).strftime("%Y-%m-%d %H:%M:%S"),
        }


class SessionManager:
    def __init__(self, repos: Repositories, clipshare: Any = None) -> None:
        self.repos = repos
        self.sessions: dict[str, Session] = {}
        self.clipshare = clipshare  # 文件剪贴板（services/clipshare.py）；不给的话会话里就没有这个功能

    def notify_clip(self, session_id: str, message: dict[str, Any], only: Any = None) -> None:
        """文件剪贴板服务把消息交给某个会话的观看者（后台发送，不等它发完）。"""
        session = self.sessions.get(session_id)
        if session is None or session.closing:
            return
        asyncio.create_task(self._send_text(session, message, only=only))

    # ---------------- 建立 / 查询 / 关闭 ----------------

    async def open(self, request: dict) -> dict:
        connection, connection_id = self._resolve_target(request)
        settings = await asyncio.to_thread(self.repos.get_settings)
        quality = request.get("quality") or settings.get("defaultQuality") or "auto"
        if quality not in QUALITY_LEVELS:
            quality = "auto"
        fps_cap = _clamp_int(request.get("fpsCap"), settings.get("fpsCap"), 30, 1, 60)

        host, port = connection["host"], connection["port"]
        auth = AuthOptions(
            mode=connection["auth"],
            password=request.get("password"),
            username=request.get("username") or connection.get("username") or "",
            cert_policy="strict" if settings.get("certPolicy") == "strict" else "warn",
            trusted_fingerprint=connection.get("trustedFingerprint") or "",
            allow_trust=bool(request.get("trustFingerprint")),
            server_hostname=host,
        )

        tunnel = None
        transport: Transport | None = None
        client: RfbClient | None = None
        try:
            if connection.get("sshTunnel"):
                hops = parse_hops(
                    connection.get("sshHost") or "", connection.get("sshUser") or "", int(connection.get("sshPort") or 22)
                )
                timeout = _clamp_int(settings.get("sshTimeout"), 10, 10, 3, 120)
                tunnel = await connect_ssh(
                    hops,
                    password=request.get("sshPassword"),
                    key_path=connection.get("sshKeyPath") or "",
                    passphrase=request.get("sshKeyPassphrase"),
                    timeout=timeout,
                    known_hosts=self.repos.db.path.parent / "known_hosts",
                )
                reader, writer = await open_forward(tunnel, host, port, timeout)
                transport = SshChannelTransport(reader, writer, tunnel)
            else:
                transport = await open_tcp(host, port, CONNECT_TIMEOUT)
            client = RfbClient(transport, auth=auth, encoding=connection.get("encoding") or "auto", quality=quality)
            await client.connect()
            # 远程是什么系统，决定了剪贴板里的中文按什么编码发、快捷键怎么换算（见 resolve_clip_encode）
            remote_os = resolve_remote_os(connection.get("os"), client.security_type)
        except ValueError as exc:  # 跳板机地址格式等
            raise ApiError(422, "validation", str(exc)) from exc
        except BaseException as exc:
            if tunnel is not None:
                tunnel.close()
            # 握手没走完也要马上断开（密码错、协议不对、证书待确认……）。以前没有这一步，连接要等垃圾回收才释放：
            # 密码连续输错几次就会同时挂着好几条到对方主机的连接；Windows 上事件循环关闭时还会一直等它上面的
            # 读操作，后端可能退不出去
            closing = client.close() if client is not None else (transport.close() if transport is not None else None)
            if closing is not None:
                try:
                    await asyncio.wait_for(closing, 3)
                except Exception:  # noqa: BLE001 - 关不掉也不改变原来报给用户的错误
                    pass
            api_error = error_from_rfb(exc)
            if api_error is None:
                raise
            raise api_error from exc

        session = Session(
            id=uuid.uuid4().hex,
            name=connection["name"],
            connection_id=connection_id,
            client=client,
            quality=quality,
            fps_cap=fps_cap,
            clip_mode=settings.get("clipMode") or "both",
            clip_encode=resolve_clip_encode(settings.get("clipEncode") or "auto", remote_os),
            clip_decode=settings.get("clipEncode") or "auto",
            remote_os=remote_os,
            adaptive=bool(settings.get("adaptive")),
        )
        session.host, session.tunnel = host, tunnel
        if tunnel is not None:
            session.closers.append(tunnel.close)
        self.sessions[session.id] = session

        target = f"{host}:{port}"
        security = SECURITY_NAMES.get(client.security_type, str(client.security_type))
        if client.subtype:
            security = f"{security}（子类型 {client.subtype}，{'TLS' if client.encrypted else '未加密'}）"
        if client.fingerprint_to_trust and connection_id is not None:
            await asyncio.to_thread(self.repos.set_trusted_fingerprint, connection_id, client.fingerprint_to_trust)
            await asyncio.to_thread(
                self.repos.add_audit, "security", connection["name"], f"用户确认信任服务端证书 {client.fingerprint_to_trust}"
            )
        if connection_id is not None:
            await asyncio.to_thread(self.repos.touch_connection, connection_id)
        await asyncio.to_thread(
            self.repos.add_audit,
            "connect",
            connection["name"],
            f"{target} · {security} · {client.width}×{client.height}{' · 经 SSH 跳板' if tunnel is not None else ''}",
        )
        return {
            "sessionId": session.id,
            "connectionId": connection_id,
            "width": client.width,
            "height": client.height,
            "desktopName": client.desktop_name,
            "remoteOs": remote_os,
        }

    def _resolve_target(self, request: dict) -> tuple[dict, int | None]:
        if not isinstance(request, dict):
            raise ApiError(422, "validation", "请求体必须是对象")
        connection_id = request.get("connectionId")
        if connection_id is not None:
            connection = self.repos.get_connection(int(connection_id))
            if connection is None:
                raise ApiError(404, "not_found", "连接不存在或已被删除")
            return connection, connection["id"]
        adhoc = request.get("adhoc")
        if isinstance(adhoc, dict):
            try:
                values = normalize_connection(adhoc)
            except ValueError as exc:
                raise ApiError(422, "validation", str(exc)) from exc
            return {"id": None, "lastConnected": None, "createdAt": now_str(), "updatedAt": now_str(), **values}, None
        raise ApiError(422, "validation", "必须指定 connectionId 或 adhoc")

    def list(self) -> list[dict[str, Any]]:
        return [session.info() for session in self.sessions.values() if not session.closing]

    def get(self, session_id: str) -> Session:
        session = self.sessions.get(session_id)
        if session is None or session.closing:
            raise ApiError(404, "not_found", "会话不存在或已结束")
        return session

    async def close(self, session_id: str, reason: str = "用户断开") -> None:
        session = self.sessions.pop(session_id, None)
        if session is None:
            return
        session.closing = True
        if session.close_timer is not None:
            session.close_timer.cancel()
        if self.clipshare is not None:
            try:
                await self.clipshare.close(session_id)
            except Exception:  # noqa: BLE001 - 关闭阶段的异常无需上报
                pass
        current = asyncio.current_task()
        tasks = [
            t
            for t in (session.stream_task, session.deliver_task, session.stats_task)
            if t is not None and t is not current and not t.done()
        ]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        try:
            await session.client.close()
        finally:
            for closer in session.closers:
                try:
                    result = closer()
                    if inspect.isawaitable(result):
                        await result
                except Exception:  # noqa: BLE001 - 关闭阶段的异常无需上报
                    pass
        await self._send_text(session, {"type": "closed", "reason": reason})
        session.listeners.clear()
        seconds = int(time.time() - session.started_at)
        await asyncio.to_thread(
            self.repos.add_audit,
            "disconnect",
            session.name,
            f"{reason} · 时长 {seconds // 60} 分 {seconds % 60} 秒",
        )

    async def shutdown(self) -> None:
        for session_id in list(self.sessions):
            try:
                await self.close(session_id, "程序退出")
            except Exception:  # noqa: BLE001 - 退出时尽量都关掉
                pass

    # ---------------- WebSocket ----------------

    async def attach(self, websocket, session_id: str) -> None:  # noqa: ANN001
        session = self.get(session_id)
        client = session.client
        await websocket.accept()
        session.listeners.add(websocket)
        self._ensure_running(session)
        await self._send_text(
            session,
            {
                "type": "ready",
                "width": client.width,
                "height": client.height,
                "desktopName": client.desktop_name,
                "encodings": list(client.advertised_encodings),
            },
            only=websocket,
        )
        if client.update_pending:
            # connect() 发出的全量请求还在路上：等它的答复，不再追加（有的服务端会把两个请求合并成一次更新）
            session.outstanding = 1
        else:
            await self._request_update(session, incremental=False)
        if self.clipshare is not None:
            # 文件剪贴板：有人看了才去连那台电脑上的助手。放在 ready 之后，界面先知道会话已经接上
            await self.clipshare.attach(session, viewer=websocket)
        try:
            while True:
                message = await websocket.receive()
                if message["type"] == "websocket.disconnect":
                    break
                data = message.get("bytes") if message.get("bytes") is not None else message.get("text")
                if data is not None:
                    await self._on_client_message(session, data)
        except Exception:  # noqa: BLE001 - 观看者断开的异常类型因后端而异
            log.debug("会话 %s 的观看者断开", session.id, exc_info=True)
        finally:
            session.listeners.discard(websocket)
            if not session.listeners and self.sessions.get(session.id) is session:
                loop = asyncio.get_running_loop()
                session.close_timer = loop.call_later(
                    GRACE_SECONDS, lambda sid=session.id: asyncio.ensure_future(self.close(sid, "观看者已离开"))
                )

    def _ensure_running(self, session: Session) -> None:
        if session.close_timer is not None:
            session.close_timer.cancel()
            session.close_timer = None
        if session.stream_task is None or session.stream_task.done():
            session.stream_task = asyncio.create_task(self._stream_loop(session))
        if session.deliver_task is None or session.deliver_task.done():
            session.deliver_task = asyncio.create_task(self._deliver_loop(session))
        if session.stats_task is None or session.stats_task.done():
            session.stats_task = asyncio.create_task(self._stats_loop(session))

    async def _on_client_message(self, session: Session, message) -> None:  # noqa: ANN001
        client = session.client
        if isinstance(message, (bytes, bytearray)):
            if len(message) < 2:
                return
            op = message[0]
            try:
                if op == OP_KEY and len(message) >= 6:
                    keysym = struct.unpack_from("<I", message, 2)[0]
                    await client.key_event(keysym, message[1] != 0)
                elif op == OP_POINTER and len(message) >= 6:  # 类型、掩码、x、y
                    mask, x, y = struct.unpack_from("<BHH", message, 1)
                    await client.pointer_event(mask, x, y)
                elif op == OP_ACK and len(message) >= 3:
                    self._on_frame_ack(session, struct.unpack_from("<H", message, 1)[0])
                elif op == OP_CLIPBOARD and len(message) >= 5:
                    length = struct.unpack_from("<I", message, 1)[0]
                    text = bytes(message[5 : 5 + length]).decode("utf-8", "replace")
                    if session.clip_mode in ("both", "send") and text:
                        await client.send_clipboard(encode_clipboard(text, session.clip_encode))
            except (ConnectionClosed, ProtocolError):
                pass  # 远程连接已断，流循环会结束会话
            return
        if not isinstance(message, str):
            return
        try:
            data = json.loads(message)
        except ValueError:
            return
        if not isinstance(data, dict):
            return
        kind = data.get("type")
        if isinstance(kind, str) and kind.startswith("helper.") and self.clipshare is not None:
            await self.clipshare.handle(session, data)
            return
        if kind == "ping":
            await self._send_text(session, {"type": "pong", "t": data.get("t")})
        elif kind == "quality":
            level = data.get("level")
            if level in QUALITY_LEVELS:
                session.quality = level
                session.adaptive_low = False
                session.slow_streak = session.fast_streak = 0
                # 客户端会在两条消息之间应用新格式，然后发来 FormatChanged 事件
                client.request_format(quality=level)
        elif kind == "fps":
            session.fps_cap = _clamp_int(data.get("value"), session.fps_cap, session.fps_cap, 1, 60)
        elif kind == "resize":
            width, height = data.get("width"), data.get("height")
            if not all(isinstance(v, int) and not isinstance(v, bool) for v in (width, height)):
                await self._send_text(session, {"type": "error", "message": "分辨率必须是整数"})
                return
            try:
                await client.resize_desktop(width, height)
            except ProtocolError as exc:
                await self._send_text(session, {"type": "error", "message": str(exc)})

    # ---------------- 流循环 ----------------

    async def _stream_loop(self, session: Session) -> None:
        client = session.client
        try:
            await client.run(lambda event: self._on_event(session, event))
            reason = "远程主机关闭了连接"
        except asyncio.CancelledError:
            return
        except ConnectionClosed:
            reason = "连接已断开：远程主机关闭了连接或网络中断"
        except ProtocolError as exc:
            reason = f"协议错误：{exc}"
            await asyncio.to_thread(self.repos.add_audit, "error", session.name, reason)
        except (OSError, TimeoutError) as exc:
            reason = f"网络错误：{exc}"
        except Exception as exc:  # noqa: BLE001 - 任何内部异常都要让用户看到原因
            reason = f"内部错误：{type(exc).__name__}: {exc}"
            log.exception("会话 %s（%s）内部错误", session.id, session.name)
            await asyncio.to_thread(self.repos.add_audit, "error", session.name, reason)
        await self.close(session.id, reason)

    async def _on_event(self, session: Session, event) -> None:  # noqa: ANN001
        client = session.client
        if isinstance(event, Update):
            session.outstanding = max(session.outstanding - 1, 0)
            now = time.monotonic()
            if now - session.last_frame_at <= ADAPTIVE_ACTIVE_WINDOW:
                # 画面在连续变化：这一帧等了多久才反映链路快慢。
                # 空闲之后的第一帧等的是「桌面有变化」，等得再久也不算慢。
                session.latencies.append((now, (now - session.request_sent_at) * 1000))
            if not session.listeners:
                session.pending = None
                return  # 没有观看者时不再请求更新，等有人接回来再要最新画面
            if event.resized:
                await self._send_text(session, {"type": "frameinfo", "width": client.width, "height": client.height})
                session.pending = None  # 还没发出去的那一帧是旧分辨率的，作废：接下来会有一帧整屏
            if event.rects:
                self._stage_frame(session, event)
            await self._after_frame(session, event)
        elif isinstance(event, FormatChanged):
            session.pending_full = True
            await self._request_update(session, incremental=False)
        elif isinstance(event, Bell):
            await self._send_text(session, {"type": "bell"})
        elif isinstance(event, Clipboard):
            if session.clip_mode in ("both", "recv") and event.data:
                await self._send_text(session, {"type": "clipboard", "text": decode_clipboard(event.data, session.clip_decode)})
        elif isinstance(event, ResizeResult):
            if event.status == 0:
                await self._send_text(session, {"type": "resized", "width": event.width, "height": event.height, "status": 0})
            else:
                await self._send_text(
                    session, {"type": "error", "message": f"远程主机拒绝了分辨率调整（状态码 {event.status}）"}
                )
        elif isinstance(event, DesktopName):
            pass

    async def _after_frame(self, session: Session, update: Update) -> None:
        """收到一帧之后：按帧率上限节流，必要时切换画质，然后请求下一次更新。

        画面已经交给投递任务了（_stage_frame），这里不等压缩和发送。"""
        interval = 1.0 / session.fps_cap
        wait = interval - (time.monotonic() - session.last_frame_at)
        if wait > 0:
            await asyncio.sleep(wait)
        now = time.monotonic()
        self._adapt(session, now)
        session.last_frame_at = now

        incremental = not (update.resized or session.pending_full)
        session.pending_full = False
        await self._request_update(session, incremental)

    def _adapt(self, session: Session, now: float) -> None:
        """自适应画质：画面连续变化（拖窗口、播视频）而远程主机持续跟不上时降到「极速省流」，持续很快时再升回来。

        只看画面正在连续变化时的帧：空闲之后隔了很久才来的那一帧，等得久是因为桌面没变化，
        不代表网络慢，不参与判断。
        """
        if not session.adaptive or session.quality != "auto" or session.outstanding:
            return
        if now - session.last_frame_at > ADAPTIVE_ACTIVE_WINDOW:
            session.slow_streak = 0
            return
        latency = now - session.request_sent_at
        if latency > 0.3:
            session.slow_streak += 1
            session.fast_streak = 0
        elif latency < 0.08:
            session.fast_streak += 1
            session.slow_streak = 0
        if session.slow_streak >= 5 and not session.adaptive_low:
            session.adaptive_low = True
            session.client.request_format(quality="low")
        elif session.fast_streak >= 120 and session.adaptive_low:
            session.adaptive_low = False
            session.client.request_format(quality="auto")

    async def _request_update(self, session: Session, incremental: bool) -> None:
        if session.closing or not session.listeners:
            return
        if session.outstanding:
            # 已经有更新在路上：只记下是否需要全量
            session.pending_full = session.pending_full or not incremental
            return
        session.outstanding = 1
        session.request_sent_at = time.monotonic()
        try:
            await session.client.request_update(incremental=not session.pending_full)
        except (ConnectionClosed, ProtocolError):
            pass
        session.pending_full = False

    def _stage_frame(self, session: Session, update: Update) -> None:
        """把这次更新的变化区域从帧缓冲里取出来，交给投递任务。上一帧还没发出去时，两帧的变化区域合成一帧。"""
        fb = session.client.fb
        if fb is None:
            return
        height, width = fb.shape[:2]
        rects = merge_rects(update.rects, width, height)
        pending = session.pending
        if pending is not None and (pending.width, pending.height) == (width, height):
            # 合并后的区域现在在帧缓冲里都是最新画面（后来的更新已经盖在上面了），直接重新取。
            # 两帧里一模一样的矩形只留一个
            rects = merge_rects(list(dict.fromkeys(rects + pending.rects)), width, height)
        session.pending = PendingFrame(
            width, height, rects, [fb[y : y + h, x : x + w].tobytes() for x, y, w, h in rects], dict(update.encodings)
        )
        session.pending_event.set()

    async def _deliver_loop(self, session: Session) -> None:
        """把待发的帧送给渲染进程，上一帧等到回执（或超时）再发下一帧。"""
        while True:
            await session.pending_event.wait()
            session.pending_event.clear()
            frame, session.pending = session.pending, None
            if frame is None or not session.listeners:
                continue  # 没人看：这一帧不要了，有人接回来时会重新要一帧整屏
            await self._send_frame(session, frame)
            try:
                await asyncio.wait_for(session.ack_event.wait(), session.ack_timeout)
                session.ack_timeout = max(ACK_TIMEOUT_MIN, session.ack_timeout * 0.5)
            except TimeoutError:
                session.ack_timeout = min(ACK_TIMEOUT_MAX, session.ack_timeout * 2)

    async def _send_frame(self, session: Session, frame: PendingFrame) -> None:
        session.frame_id = (session.frame_id % 0xFFFF) + 1
        frame_id = session.frame_id
        payload = await asyncio.to_thread(encode_frame, frame_id, frame)
        for name, count in frame.encodings.items():
            session.encodings[name] += count
        sent_at = time.monotonic()
        session.pending_ack[frame_id] = sent_at
        if len(session.pending_ack) > 256:  # 渲染进程一直不回执时别让字典无限增长
            cutoff = sent_at - 10
            session.pending_ack = {k: v for k, v in session.pending_ack.items() if v >= cutoff}
        session.frames_sent += 1
        session.bytes_sent += len(payload)
        session.ack_event.clear()  # 先清再发：回执可能马上就到
        await self._send_bytes(session, payload)

    def _on_frame_ack(self, session: Session, frame_id: int) -> None:
        sent_at = session.pending_ack.pop(frame_id, None)
        if sent_at is None:
            return
        latency = (time.monotonic() - sent_at) * 1000
        session.render_latency_ms = latency if session.render_latency_ms == 0 else session.render_latency_ms * 0.8 + latency * 0.2
        session.ack_event.set()

    async def _stats_loop(self, session: Session) -> None:
        last = time.monotonic()
        while True:
            await asyncio.sleep(STATS_INTERVAL)
            now = time.monotonic()
            elapsed, last = now - last, now
            if not session.listeners:
                session.frames_sent = session.bytes_sent = 0
                session.encodings.clear()
                continue
            fps = session.frames_sent / elapsed if elapsed > 0 else 0
            kbps = session.bytes_sent * 8 / elapsed / 1000 if elapsed > 0 else 0
            # 延迟取最近几秒里的最小值：帧有大有小，大帧的耗时里混着传输时间，
            # 最小的那次最接近纯粹的往返；服务端按固定节奏出帧时也不会把节奏间隔算成延迟
            while session.latencies and now - session.latencies[0][0] > LATENCY_WINDOW:
                session.latencies.popleft()
            frame_ms = min((ms for _, ms in session.latencies), default=0.0)
            encoding = session.encodings.most_common(1)[0][0] if session.encodings else ""
            session.frames_sent = session.bytes_sent = 0
            session.encodings.clear()
            try:
                await self._send_text(
                    session,
                    {
                        "type": "stats",
                        "fps": round(fps, 1),
                        "rttMs": round(session.render_latency_ms, 1),
                        "frameMs": round(frame_ms),
                        "kbps": round(kbps, 1),
                        "encoding": encoding,
                    },
                )
            except Exception:  # noqa: BLE001 - 统计发不出去不影响会话
                pass

    # ---------------- 发送 ----------------

    async def _send_text(self, session: Session, data: dict, *, only=None) -> None:  # noqa: ANN001
        await self._send(session, json.dumps(data, ensure_ascii=False), text=True, only=only)

    async def _send_bytes(self, session: Session, data: bytes) -> None:
        await self._send(session, data, text=False)

    async def _send(self, session: Session, data, *, text: bool, only=None) -> None:  # noqa: ANN001
        targets = [only] if only is not None else list(session.listeners)
        payload = json.dumps(data, ensure_ascii=False) if text and not isinstance(data, str) else data
        async with session.send_lock:
            for ws in targets:
                try:
                    if text:
                        await ws.send_text(payload)
                    else:
                        await ws.send_bytes(payload)
                except Exception:  # noqa: BLE001 - 观看者已断开
                    session.listeners.discard(ws)


def merge_rects(rects: list[tuple[int, int, int, int]], width: int, height: int) -> list[tuple[int, int, int, int]]:
    """变化面积过半或矩形太碎时合并成整帧。"""
    area = sum(max(0, w) * max(0, h) for _, _, w, h in rects)
    if len(rects) > 16 or area * 2 >= width * height:
        return [(0, 0, width, height)]
    return [(x, y, w, h) for x, y, w, h in rects if w > 0 and h > 0]


def _clamp_int(value: Any, default: int, fallback: int, low: int, high: int) -> int:
    base = default if isinstance(default, int) and not isinstance(default, bool) else fallback
    result = value if isinstance(value, int) and not isinstance(value, bool) else base
    return max(low, min(high, result))


def resolve_remote_os(connection_os: str | None, security_type: int) -> str:
    """远程是什么系统：连接库里记的为准；没记（或者只记了「其他」）的看认证方式——
    Apple 的「屏幕共享」只用 ARD（30）这一种认证，用它连上的就是 Mac。"""
    if connection_os and connection_os != "other":
        return connection_os
    return "mac" if security_type == SEC_DH else (connection_os or "other")


def resolve_clip_encode(mode: str, remote_os: str) -> str:
    """剪贴板「编码 = 自动」时，本机 → 远程的文字按哪种单字节编码发。

    标准 VNC 的 ClientCutText 只能传单字节字符，中文发过去是什么样全看服务端怎么解释这些字节：
      - Mac（屏幕共享）、Linux：按 UTF-8 解释。以前一律按 GBK 发，中文到了 Mac 上是一串解不开的字节，
        整段被丢掉，表现为「复制了中文，远程粘贴不出来」；
      - Windows：服务端按系统代码页解释，中文 Windows 就是 GBK。
    用户在设置里明确选了 UTF-8 / GBK 的，照选的来。
    """
    if mode in ("utf8", "gbk"):
        return mode
    return "utf8" if remote_os in ("mac", "lin") else "gbk"


def encode_clipboard(text: str, mode: str) -> bytes:
    """ClientCutText 只能传单字节字符：ASCII 原样，其余按编码设置转成 GBK 或 UTF-8（mode 已是定下来的那一种）。"""
    if mode == "utf8":
        return text.encode("utf-8")
    try:
        return text.encode("ascii")
    except UnicodeEncodeError:
        return text.encode("gbk", "replace")


def decode_clipboard(data: bytes, mode: str) -> str:
    order = ("gbk", "latin-1") if mode == "gbk" else ("utf-8", "latin-1") if mode == "utf8" else ("utf-8", "gbk", "latin-1")
    for encoding in order:
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    return data.decode("latin-1")


__all__ = [
    "PendingFrame",
    "Session",
    "SessionManager",
    "decode_clipboard",
    "encode_clipboard",
    "encode_frame",
    "merge_rects",
    "resolve_clip_encode",
    "resolve_remote_os",
]
