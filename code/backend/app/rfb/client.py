"""RfbClient：一次 VNC 连接的完整生命周期。

    client = RfbClient(transport, auth=AuthOptions(mode="vnc", password=...))
    await client.connect()            # 版本协商、认证、ServerInit、像素格式与编码协商
    await client.run(on_event)        # 主循环：解码更新，把事件交给会话服务

帧缓冲 fb 是形状 (height, width, 4) 的 RGBA 数组，解码器直接往里画。
"""
from __future__ import annotations

import asyncio
import re
import struct
from dataclasses import dataclass, field
from typing import Awaitable, Callable, TypeAlias, Union

import numpy as np

from .auth import AuthOptions, negotiate_security
from .const import (
    CMSG_CLIENT_CUT_TEXT,
    CMSG_FRAMEBUFFER_UPDATE_REQUEST,
    CMSG_KEY_EVENT,
    CMSG_POINTER_EVENT,
    CMSG_SET_DESKTOP_SIZE,
    CMSG_SET_ENCODINGS,
    CMSG_SET_PIXEL_FORMAT,
    ENCODING_COPYRECT,
    ENCODING_HEXTILE,
    ENCODING_RAW,
    ENCODING_TIGHT,
    ENCODING_ZLIB,
    ENCODING_ZRLE,
    MAX_FRAMEBUFFER_PIXELS,
    MSG_BELL,
    MSG_FRAMEBUFFER_UPDATE,
    MSG_SERVER_CUT_TEXT,
    MSG_SET_COLOUR_MAP_ENTRIES,
    PSEUDO_COMPRESS_LEVEL_0,
    PSEUDO_DESKTOP_NAME,
    PSEUDO_DESKTOP_SIZE,
    PSEUDO_EXTENDED_DESKTOP_SIZE,
    PSEUDO_LAST_RECT,
    PSEUDO_QUALITY_LEVEL_0,
)
from .decoders import DecoderState, decode_rect
from .errors import ProtocolError, UnsupportedVersion
from .pixelformat import BGRX_32, RGB565, PixelFormat
from .transport import Transport, readexactly

MAX_NAME_LENGTH = 65536
MAX_SCREENS = 64
MAX_CLIPBOARD_BYTES = 16 * 1024 * 1024

# 画质档位 → (像素格式, Tight-JPEG 画质 0-9（None 表示不启用 JPEG）, 压缩级别 0-9)
QUALITY_PROFILES: dict[str, tuple[PixelFormat, int | None, int]] = {
    "lossless": (BGRX_32, None, 1),
    "auto": (BGRX_32, 6, 3),
    "smooth": (BGRX_32, 8, 2),
    "low": (RGB565, 3, 9),
}
QUALITY_LEVELS = tuple(QUALITY_PROFILES)
ENCODING_PREFS = ("auto", "zrle", "tight", "hextile", "raw")

ENCODING_NAMES = {
    ENCODING_RAW: "raw",
    ENCODING_COPYRECT: "copyrect",
    ENCODING_ZLIB: "zlib",
    ENCODING_HEXTILE: "hextile",
    ENCODING_TIGHT: "tight",
    ENCODING_ZRLE: "zrle",
}

_BANNER = re.compile(rb"RFB (\d{3}).(\d{3})\n")


# -------------------------------- 事件 --------------------------------


@dataclass
class Update:
    """一帧完整的帧缓冲更新。rects 是 (x, y, w, h) 列表；resized 表示期间远程分辨率变了。"""

    rects: list[tuple[int, int, int, int]] = field(default_factory=list)
    encodings: dict[str, int] = field(default_factory=dict)
    resized: bool = False




@dataclass
class Bell:
    pass


@dataclass
class Clipboard:
    """服务器发来的剪贴板内容（ServerCutText 的原始字节）。"""

    data: bytes


@dataclass
class DesktopName:
    name: str


@dataclass
class FormatChanged:
    """像素格式 / 编码列表已按请求重新协商；之后应请求一次全量更新。"""

    quality: str
    encoding: str


@dataclass
class ResizeResult:
    """客户端请求改分辨率后服务器的答复。status 为 0 表示成功，1-8 是 RFC 6143 定义的错误码。"""

    width: int
    height: int
    status: int


Event: TypeAlias = Union[Update, Bell, Clipboard, DesktopName, FormatChanged, ResizeResult]
EventHandler: TypeAlias = Callable[[Event], Awaitable[None]]


# -------------------------------- 客户端 --------------------------------


class RfbClient:
    def __init__(
        self,
        transport: Transport,
        *,
        auth: AuthOptions,
        encoding: str = "auto",
        quality: str = "auto",
    ) -> None:
        self._t = transport
        self._auth = auth
        self.encoding_pref = encoding if encoding in ENCODING_PREFS else "auto"
        self.quality = quality if quality in QUALITY_PROFILES else "auto"
        self.version = (3, 8)
        self.banner = ""
        self.width = 0
        self.height = 0
        self.desktop_name = ""
        self.server_pixel_format = BGRX_32
        self.pf: PixelFormat | None = None  # None 表示还没向服务器下发过像素格式
        self.fb: np.ndarray | None = None
        self.security_type = 0
        self.subtype = 0
        self.encrypted = False
        self.fingerprint_to_trust = ""
        self.certificate_fingerprint = ""
        # 收到过 ExtendedDesktopSize 伪矩形才说明服务器真的支持动态改分辨率
        self.extended_desktop_size = False
        self.advertised_encodings: list[str] = []
        self._dec = DecoderState(pf=BGRX_32)
        self._write_lock = asyncio.Lock()
        self._screen_id = 0
        self.closed = False
        # 运行中切换像素格式。RFB 规定只能在「不期待帧更新」时下发：在途的那一帧可能已经是新格式，
        # 提前切换会让解码错位。所以挂起请求，等在途的更新全部读完、下一个请求还没发出时再应用。
        # _awaiting 是已发出、尚未收到答复的更新请求数。
        self._pending_format: tuple[str | None, str | None] | None = None
        self._wake = asyncio.Event()
        self._awaiting = 0

    # ---------------- 握手 ----------------

    async def connect(self) -> None:
        banner = await readexactly(self._t, 12)
        match = _BANNER.match(banner)
        if not match:
            raise ProtocolError("对端不是 RFB 服务：协议头不正确")
        server = (int(match[1]), int(match[2]))
        if server < (3, 3):
            raise UnsupportedVersion(server)
        # 只支持 3.3 / 3.7 / 3.8：更低的按 3.3，更高的按 3.8
        version = (3, 3) if server < (3, 7) else (3, 8) if server > (3, 8) else server
        self.version = version
        self.banner = f"RFB {server[0]:03d}.{server[1]:03d}"
        await self._t.write(f"RFB 00{version[0]}.00{version[1]}\n".encode())

        result = await negotiate_security(self._t, version, self._auth)
        self._t = result.transport
        self.security_type = result.security_type
        self.subtype = result.subtype
        self.encrypted = result.encrypted
        self.fingerprint_to_trust = result.fingerprint_to_trust
        self.certificate_fingerprint = result.certificate_fingerprint
        await self._read_server_init()
        await self.apply_format()
        await self.request_update(incremental=False)

    async def _read_server_init(self) -> None:
        # 顺序不能反：认证完成后由客户端先发 ClientInit（共享标志），服务器才回 ServerInit
        await self._t.write(b"\x01")
        head = await readexactly(self._t, 24)
        width, height = struct.unpack_from(">HH", head)
        self.server_pixel_format = PixelFormat.unpack(head[4:20])
        (name_length,) = struct.unpack_from(">I", head, 20)
        if name_length > MAX_NAME_LENGTH:
            raise ProtocolError("桌面名称长度异常")
        self.desktop_name = (await readexactly(self._t, name_length)).decode("utf-8", "replace") if name_length else ""
        self._check_size(width, height)
        self._resize(width, height)

    # ---------------- 像素格式与编码 ----------------

    async def apply_format(self, quality: str | None = None, encoding: str | None = None) -> None:
        """按画质档位下发 SetPixelFormat + SetEncodings。

        首次调用总是发送 SetPixelFormat：服务器自己的格式可能是 8 位色深，不能靠「与默认值相同」来省略。
        像素格式变了之后要请求一次全量更新。
        """
        if quality in QUALITY_PROFILES:
            self.quality = quality  # type: ignore[assignment]
        if encoding in ENCODING_PREFS:
            self.encoding_pref = encoding  # type: ignore[assignment]
        pf, jpeg, level = QUALITY_PROFILES[self.quality]
        encodings = self._encoding_list(jpeg, level)
        async with self._write_lock:
            if pf != self.pf:
                self.pf = pf
                self._dec.pf = pf
                await self._send(struct.pack(">Bxxx", CMSG_SET_PIXEL_FORMAT) + pf.pack())
            await self._send(
                struct.pack(">BxH", CMSG_SET_ENCODINGS, len(encodings)) + struct.pack(f">{len(encodings)}i", *encodings)
            )

    def request_format(self, *, quality: str | None = None, encoding: str | None = None) -> None:
        """会话进行中请求切换画质 / 编码。

        由 run() 在安全的时刻应用（见 _try_apply_format）：有更新请求还没得到答复时先挂起，
        等这一帧读完、下一个请求发出之前再下发 SetPixelFormat。
        """
        self._pending_format = (quality, encoding)
        self._wake.set()

    async def _try_apply_format(self, on_event: EventHandler) -> bool:
        """没有在途的更新请求时应用挂起的格式切换；返回是否应用了。

        调用点只有两处：run() 的消息边界（此时没有未完成的请求），以及 _read_update 读完一帧之后、
        把更新交给调用方之前（调用方会在处理更新时发出下一个请求）。
        """
        if self._pending_format is None or self._awaiting:
            return False
        quality, encoding = self._pending_format
        self._pending_format = None
        await self.apply_format(quality, encoding)
        await on_event(FormatChanged(self.quality, self.encoding_pref))
        return True

    def _encoding_list(self, jpeg: int | None, level: int) -> list[int]:
        preferred = {
            "zrle": (ENCODING_ZRLE, ENCODING_TIGHT, ENCODING_RAW),
            "tight": (ENCODING_TIGHT, ENCODING_ZRLE, ENCODING_RAW),
            "hextile": (ENCODING_HEXTILE, ENCODING_ZLIB, ENCODING_RAW),
            "raw": (ENCODING_RAW,),
        }.get(self.encoding_pref, (ENCODING_ZRLE, ENCODING_TIGHT, ENCODING_HEXTILE, ENCODING_ZLIB, ENCODING_RAW))

        encodings: list[int] = []

        def add(*values: int) -> None:
            for value in values:
                if value not in encodings:
                    encodings.append(value)

        add(*preferred)
        add(ENCODING_COPYRECT)
        # 只有声明了画质等级，支持 Tight 的服务器才会发 JPEG；无损档位因此不声明
        if ENCODING_TIGHT in encodings and jpeg is not None:
            add(PSEUDO_QUALITY_LEVEL_0 + jpeg)
        add(PSEUDO_COMPRESS_LEVEL_0 + level)
        add(PSEUDO_EXTENDED_DESKTOP_SIZE, PSEUDO_DESKTOP_SIZE, PSEUDO_LAST_RECT, PSEUDO_DESKTOP_NAME)
        self.advertised_encodings = [ENCODING_NAMES[e] for e in encodings if e in ENCODING_NAMES]
        return encodings

    @property
    def update_pending(self) -> bool:
        """有更新请求还没得到答复。"""
        return self._awaiting > 0

    async def request_update(self, incremental: bool = True) -> None:
        self._awaiting += 1
        async with self._write_lock:
            await self._send(
                struct.pack(
                    ">BBHHHH",
                    CMSG_FRAMEBUFFER_UPDATE_REQUEST,
                    1 if incremental else 0,
                    0,
                    0,
                    self.width,
                    self.height,
                )
            )

    async def resize_desktop(self, width: int, height: int) -> None:
        """请求远程改分辨率（ExtendedDesktopSize）。结果通过 ResizeResult 事件返回。"""
        if not self.extended_desktop_size:
            raise ProtocolError("远程主机不支持动态调整分辨率")
        if not (1 <= width <= 16384 and 1 <= height <= 16384):
            raise ProtocolError("分辨率超出允许范围")
        # SetDesktopSize：屏幕数、填充、宽、高，然后每个屏幕 16 字节
        screen = struct.pack(">IHHHHI", self._screen_id, 0, 0, width, height, 0)
        async with self._write_lock:
            await self._send(bytes([CMSG_SET_DESKTOP_SIZE]) + struct.pack(">BBHH", 1, 0, width, height) + screen)

    # ---------------- 输入 ----------------

    async def key_event(self, keysym: int, down: bool) -> None:
        async with self._write_lock:
            await self._send(struct.pack(">BBxxI", CMSG_KEY_EVENT, 1 if down else 0, keysym & 0xFFFFFFFF))

    async def pointer_event(self, mask: int, x: int, y: int) -> None:
        x = min(max(int(x), 0), max(self.width - 1, 0))
        y = min(max(int(y), 0), max(self.height - 1, 0))
        async with self._write_lock:
            await self._send(struct.pack(">BBHH", CMSG_POINTER_EVENT, mask & 0xFF, x, y))

    async def send_clipboard(self, data: bytes) -> None:
        """ClientCutText。data 必须已经是单字节编码（Latin-1 兼容）的内容。"""
        async with self._write_lock:
            await self._send(struct.pack(">BxxxI", CMSG_CLIENT_CUT_TEXT, len(data)) + data)

    async def _send(self, payload: bytes) -> None:
        await self._t.write(payload)

    async def close(self) -> None:
        self.closed = True
        await self._t.close()

    # ---------------- 主循环 ----------------

    async def run(self, on_event: EventHandler) -> None:
        """持续读取服务器消息，直到连接关闭。出错时抛 ConnectionClosed / ProtocolError。

        每读完一条完整消息，同时等待「有新数据」和「有待应用的像素格式」：
        两者同时发生时先处理已到达的消息；空闲时（没有未完成的更新请求）直接切换格式。
        """
        while True:
            if await self._try_apply_format(on_event):
                continue
            self._wake.clear()
            if await self._try_apply_format(on_event):  # clear 与 set 之间没有 await，这里只是保险
                continue
            reader = asyncio.ensure_future(readexactly(self._t, 1))
            waiter = asyncio.ensure_future(self._wake.wait())
            try:
                await asyncio.wait({reader, waiter}, return_when=asyncio.FIRST_COMPLETED)
            finally:
                waiter.cancel()
                if reader.done():
                    reader.exception()  # 先取回，免得本协程被取消后留下「异常从未被取回」的告警
                else:
                    reader.add_done_callback(lambda task: task.cancelled() or task.exception())
            if not reader.done():
                # 要切格式了：放弃这次读取（取消 StreamReader.read 不会丢数据）
                reader.cancel()
                await asyncio.gather(reader, return_exceptions=True)
                continue
            kind = reader.result()[0]
            if kind == MSG_FRAMEBUFFER_UPDATE:
                await self._read_update(on_event)
            elif kind == MSG_BELL:
                await on_event(Bell())
            elif kind == MSG_SERVER_CUT_TEXT:
                await readexactly(self._t, 3)  # 填充
                (length,) = struct.unpack(">I", await readexactly(self._t, 4))
                if length > MAX_CLIPBOARD_BYTES:
                    raise ProtocolError("服务器发来的剪贴板内容过大")
                await on_event(Clipboard(await readexactly(self._t, length) if length else b""))
            elif kind == MSG_SET_COLOUR_MAP_ENTRIES:
                # 我们从不请求调色色深，收到就直接跳过
                await readexactly(self._t, 1)
                (_, count) = struct.unpack(">HH", await readexactly(self._t, 4))
                await readexactly(self._t, count * 6)
            else:
                raise ProtocolError(f"服务器发来了未知的消息类型 {kind}")

    async def _read_update(self, on_event: EventHandler) -> None:
        await readexactly(self._t, 1)  # 填充
        (count,) = struct.unpack(">H", await readexactly(self._t, 2))
        self._awaiting = max(self._awaiting - 1, 0)
        update = Update()
        consumed = 0
        while True:
            x, y, w, h, enc = struct.unpack(">HHHHi", await readexactly(self._t, 12))
            consumed += 1
            if enc == PSEUDO_LAST_RECT:
                break
            if enc >= 0:
                name = await decode_rect(self._t, enc, x, y, w, h, self.fb, self._dec)  # type: ignore[arg-type]
                if name:
                    update.rects.append((x, y, w, h))
                    update.encodings[name] = update.encodings.get(name, 0) + 1
            elif enc == PSEUDO_DESKTOP_SIZE:
                # 新尺寸就在矩形头的宽、高里，没有附加数据
                self._check_size(w, h)
                self._resize(w, h)
                update.resized = True
            elif enc == PSEUDO_EXTENDED_DESKTOP_SIZE:
                update.resized = (await self._read_extended_desktop_size(x, y, w, h, on_event)) or update.resized
            elif enc == PSEUDO_DESKTOP_NAME:
                (length,) = struct.unpack(">I", await readexactly(self._t, 4))
                if length > MAX_NAME_LENGTH:
                    raise ProtocolError("桌面名称长度异常")
                self.desktop_name = (await readexactly(self._t, length)).decode("utf-8", "replace")
                await on_event(DesktopName(self.desktop_name))
            else:
                raise ProtocolError(f"服务器发来了未请求的伪编码 {enc}")
            # 声明了 LastRect 的服务器可能把数量写成 0，要一直读到 LastRect 为止
            if count and consumed >= count:
                break
        # 这一帧已完整读完，调用方还没发出下一个请求：现在换像素格式是安全的
        await self._try_apply_format(on_event)
        await on_event(update)

    async def _read_extended_desktop_size(self, reason: int, status: int, w: int, h: int, on_event: EventHandler) -> bool:
        """解析 ExtendedDesktopSize 伪矩形。矩形头的 x 是原因码（1 = 客户端发起），y 是结果码。

        客户端发起的请求无论成败都会给出 ResizeResult 事件（status 0 = 成功）。
        """
        (screens,) = struct.unpack(">Bxxx", await readexactly(self._t, 4))  # 屏幕数 + 3 字节填充
        if screens > MAX_SCREENS:
            raise ProtocolError("屏幕数量异常")
        layout = await readexactly(self._t, screens * 16)
        if screens:
            self._screen_id = struct.unpack_from(">I", layout, 0)[0]
        self.extended_desktop_size = True
        if reason == 1:
            await on_event(ResizeResult(w, h, status))
            if status != 0:
                return False  # 我们发起的改分辨率被拒绝，分辨率没变
        self._check_size(w, h)
        if (w, h) != (self.width, self.height):
            self._resize(w, h)
            return True
        return False

    @staticmethod
    def _check_size(width: int, height: int) -> None:
        if width <= 0 or height <= 0 or width * height > MAX_FRAMEBUFFER_PIXELS:
            raise ProtocolError(f"远程桌面尺寸无效：{width}×{height}")

    def _resize(self, width: int, height: int) -> None:
        new = np.zeros((height, width, 4), dtype=np.uint8)
        if self.fb is not None:
            hh, ww = min(height, self.height), min(width, self.width)
            new[:hh, :ww] = self.fb[:hh, :ww]
        self.fb = new
        self.width, self.height = width, height
        # Hextile 的背景/前景色只在同一个矩形内有效，换帧缓冲后作废
        self._dec.invalidate_hextile()


__all__ = [
    "Bell",
    "Clipboard",
    "DesktopName",
    "ENCODING_PREFS",
    "Event",
    "EventHandler",
    "FormatChanged",
    "QUALITY_LEVELS",
    "QUALITY_PROFILES",
    "RfbClient",
    "ResizeResult",
    "Update",
]
