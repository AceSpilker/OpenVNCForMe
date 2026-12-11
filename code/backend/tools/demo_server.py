"""演示用 RFB（VNC）服务端：一块会动的桌面，用来在没有真实 VNC 主机时试用和联调客户端。

    cd backend && .venv/bin/python -m tools.demo_server --port 5999 [--password demo] [--size 1280x720]

功能：
  - RFB 3.3 / 3.7 / 3.8；认证为无密码（默认）或 VNC 密码（--password）
  - 按客户端声明的编码发送：ZRLE / Tight / Zlib / Hextile / Raw（--encoding 可强制指定）
  - 支持客户端切换像素格式（32 位 BGRX、16 位 RGB565）、动态改分辨率、剪贴板
  - 画面里有跟随鼠标的十字线和最近按下的按键，用来验证键鼠输入
"""
from __future__ import annotations

import argparse
import asyncio
import functools
import math
import re
import struct
import sys
import time
import zlib
from dataclasses import dataclass, field

import numpy as np
from PIL import Image, ImageDraw, ImageFont

from app.rfb.const import (
    ENCODING_HEXTILE,
    ENCODING_RAW,
    ENCODING_TIGHT,
    ENCODING_ZLIB,
    ENCODING_ZRLE,
    PSEUDO_EXTENDED_DESKTOP_SIZE,
    PSEUDO_LAST_RECT,
    SEC_NONE,
    SEC_VNC_AUTH,
)
from app.rfb.des import vnc_response
from app.rfb.pixelformat import BGRX_32, RGB565, PixelFormat

RFB_VERSIONS = ((3, 3), (3, 7), (3, 8))
ENCODING_ORDER = (ENCODING_ZRLE, ENCODING_TIGHT, ENCODING_ZLIB, ENCODING_HEXTILE, ENCODING_RAW)
ENCODING_NAMES = {ENCODING_ZRLE: "zrle", ENCODING_TIGHT: "tight", ENCODING_ZLIB: "zlib", ENCODING_HEXTILE: "hextile", ENCODING_RAW: "raw"}
ENCODING_BY_NAME = {name: value for value, name in ENCODING_NAMES.items()}
MAX_RECTS = 64
MIN_SIZE, MAX_SIZE = (320, 240), (3840, 2160)
TILE = 64

_CJK_FONTS = (
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/STHeiti Light.ttc",
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
)
_ANY_FONTS = _CJK_FONTS + (
    "/System/Library/Fonts/Helvetica.ttc",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "C:/Windows/Fonts/arial.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
)


@functools.lru_cache(maxsize=None)
def _load_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for path in _ANY_FONTS:
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    return ImageFont.load_default(size=size)


def _has_cjk_font() -> bool:
    for path in _CJK_FONTS:
        try:
            ImageFont.truetype(path, 12)
            return True
        except OSError:
            continue
    return False


def _decode_clipboard(raw: bytes) -> str:
    """先按 UTF-8 解，不行再按 GBK（中文 Windows 主机的习惯）。"""
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("gbk", "replace")


class FrameDiff:
    """找出相对「这个客户端」上一帧变化的矩形（按行分带，每带取列范围）。

    比较基准必须每个客户端各留一份：多个客户端共用一份的话，后请求的一方会拿别人的上一帧
    当基准，增量更新漏掉一部分变化区域，画面上表现为移动的色块拖着残影。
    """

    def __init__(self) -> None:
        self.previous: np.ndarray | None = None

    def reset(self) -> None:
        """基准作废（分辨率变了），下一帧按全量报告。"""
        self.previous = None

    def dirty(self, frame: np.ndarray) -> list[tuple[int, int, int, int]]:
        previous, self.previous = self.previous, frame.copy()
        if previous is None:
            height, width = frame.shape[:2]
            return [(0, 0, width, height)]
        changed = (frame != previous).any(axis=2)
        if not changed.any():
            return []
        rows = np.flatnonzero(changed.any(axis=1))
        bands: list[list[int]] = [[int(rows[0]), int(rows[0])]]
        for row in rows[1:]:
            if row - bands[-1][1] <= 2:
                bands[-1][1] = int(row)
            else:
                bands.append([int(row), int(row)])
        rects = []
        for top, bottom in bands:
            columns = np.flatnonzero(changed[top : bottom + 1].any(axis=0))
            left, right = int(columns[0]), int(columns[-1])
            rects.append((left, top, right - left + 1, bottom - top + 1))
        if len(rects) > MAX_RECTS:  # 太碎就合成整帧
            height, width = frame.shape[:2]
            return [(0, 0, width, height)]
        return rects


@dataclass
class DemoDesktop:
    """会动的桌面画面。render() 返回 RGBA 数组，FrameDiff 找出相对某个客户端上一帧变化的区域。"""

    width: int
    height: int
    title: str = "OpenVNCForMe 演示桌面"
    started: float = field(default_factory=time.monotonic)
    animate: bool = True  # False = 静态桌面，画面只随键鼠和剪贴板变化
    pointer: tuple[int, int] = (0, 0)
    keys: list[tuple[int, bool]] = field(default_factory=list)
    encoding_label: str = ""
    frame_no: int = 0
    cut_text: str = ""
    generation: int = 0  # 分辨率每变一次加一：各会话据此把自己的比较基准作废
    _previous: np.ndarray | None = None  # 最近渲染出来的一帧（排错、核对用，不作比较基准）
    _diff: FrameDiff = field(default_factory=FrameDiff)
    _background: np.ndarray | None = None
    _cjk: bool | None = None

    def invalidate(self) -> None:
        self._background = None
        self._diff.reset()
        self.generation += 1

    def dirty(self, frame: np.ndarray) -> list[tuple[int, int, int, int]]:
        """单个调用方时的便捷入口；服务端会话各自用一份 FrameDiff，见 send_update。"""
        return self._diff.dirty(frame)

    def _gradient(self) -> np.ndarray:
        if self._background is None:
            top, bottom = np.array([224, 242, 254], dtype=np.float32), np.array([221, 214, 254], dtype=np.float32)
            rows = np.linspace(0, 1, self.height, dtype=np.float32)[:, None, None]
            band = (top + (bottom - top) * rows).astype(np.uint8)  # 每行一种颜色，形状 (height, 1, 3)
            gradient = np.ascontiguousarray(np.broadcast_to(band, (self.height, self.width, 3)))
            image = Image.fromarray(gradient)
            draw = ImageDraw.Draw(image)
            draw.rectangle((0, 0, self.width, 52), fill=(2, 132, 199))
            self._background = np.array(image)  # 复制一份，不和 PIL 图像共用内存
        return self._background

    def press(self, keysym: int, down: bool) -> None:
        self.keys.append((keysym, down))
        self.keys = self.keys[-6:]

    def render(self) -> np.ndarray:
        if self._cjk is None:
            self._cjk = _has_cjk_font()
        image = Image.fromarray(self._gradient().copy())
        draw = ImageDraw.Draw(image)
        now = time.monotonic() - self.started if self.animate else 0.0  # 静态模式连帧号也不变
        self.frame_no += 1 if self.animate else 0
        title_font, big_font, font, small = _load_font(24), _load_font(96), _load_font(20), _load_font(15)

        def text(zh: str, en: str) -> str:  # 没有中文字体时退回英文，避免显示成方块
            return zh if self._cjk else en

        draw.text((20, 12), text("OpenVNCForMe 演示桌面", "OpenVNCForMe demo desktop"), font=title_font, fill=(255, 255, 255))
        draw.text((self.width - 300, 16), f"{self.width}×{self.height} · {self.encoding_label}", font=small, fill=(224, 242, 254))

        # 时钟
        seconds = int(now)
        clock = f"{(seconds // 3600) % 24:02d}:{(seconds // 60) % 60:02d}:{seconds % 60:02d}.{int(now * 10) % 10}"
        draw.text((40, 90), clock, font=big_font, fill=(15, 23, 42))
        draw.text((44, 210), text(f"已运行 {int(now)} 秒 · 第 {self.frame_no} 帧", f"uptime {int(now)}s · frame {self.frame_no}"), font=font, fill=(71, 85, 105))

        # 弹跳的色块
        colors = [(239, 68, 68), (16, 185, 129), (245, 158, 11), (99, 102, 241), (236, 72, 153), (34, 197, 94)]
        for index, color in enumerate(colors):
            phase = now * (0.6 + index * 0.11) + index
            size = 46 + index * 6
            x = int(self.width / 2 + (self.width / 2 - size - 30) * math.sin(phase) * math.cos(phase * 0.37))
            y = int(380 + 150 * math.cos(phase * 1.3 + index))
            draw.rounded_rectangle((x, y, x + size, y + size), radius=14, fill=color)

        # 波形
        points = [
            (x, int(self.height - 90 + 46 * math.sin(x / 38.0 + now * 2.2) * math.sin(x / 210.0 + now * 0.4)))
            for x in range(0, self.width, 4)
        ]
        draw.line(points, fill=(2, 132, 199), width=4)

        # 鼠标十字线与坐标（由客户端的 PointerEvent 驱动）
        px, py = self.pointer
        draw.line((0, py, self.width, py), fill=(220, 38, 38), width=1)
        draw.line((px, 0, px, self.height), fill=(220, 38, 38), width=1)
        draw.ellipse((px - 9, py - 9, px + 9, py + 9), outline=(220, 38, 38), width=3)
        draw.text((min(px + 14, self.width - 150), min(max(py + 10, 56), self.height - 24)), f"({px}, {py})", font=small, fill=(220, 38, 38))

        # 最近按下的按键（由客户端的 KeyEvent 驱动）
        label = "  ".join(("↓" if down else "↑") + (chr(k) if 32 <= k < 127 else f"0x{k:02X}") for k, down in self.keys)
        draw.text((44, 250), text("按键：" + (label or "（无）"), "keys: " + (label or "(none)")), font=font, fill=(30, 41, 59))
        if self.cut_text:
            draw.text((44, 290), text("剪贴板：" + self.cut_text[:60], "clipboard: " + self.cut_text[:60]), font=font, fill=(124, 58, 237))

        rgb = np.asarray(image)
        frame = np.empty((self.height, self.width, 4), dtype=np.uint8)
        frame[..., :3] = rgb
        frame[..., 3] = 255
        self._previous = frame
        return frame


class HandshakeFailed(Exception):
    """握手阶段按协议拒绝客户端（密码错误等），属于正常情况，不记为服务端错误。"""


class DemoVncServer:
    """监听端口，为每个客户端开一个会话。"""

    def __init__(
        self,
        *,
        width: int = 1280,
        height: int = 720,
        password: str | None = None,
        encoding: int | None = None,
        fps: float = 12.0,
        version: tuple[int, int] = (3, 8),
        name: str = "OpenVNCForMe Demo",
        animate: bool = True,
    ) -> None:
        self.desktop = DemoDesktop(width, height, title=name, animate=animate)
        self.password = password
        self.encoding = encoding
        self.fps = fps
        self.version = version
        self.name = name
        self.port = 0
        self.errors: list[str] = []  # 会话里的意外异常，测试和排错时看这里
        self.connections = 0
        self._server: asyncio.AbstractServer | None = None
        self._tasks: set[asyncio.Task] = set()

    async def start(self, host: str = "127.0.0.1", port: int = 0) -> int:
        self._server = await asyncio.start_server(self._handle, host, port)
        self.port = self._server.sockets[0].getsockname()[1]  # type: ignore[union-attr]
        return self.port

    async def stop(self) -> None:
        tasks, self._tasks = list(self._tasks), set()
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if self._server:
            self._server.close()
            await self._server.wait_closed()

    async def _handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        task = asyncio.current_task()
        if task is not None:
            self._tasks.add(task)
        self.connections += 1
        session = DemoSession(self, reader, writer)
        try:
            await session.run()
        except (asyncio.IncompleteReadError, ConnectionError, HandshakeFailed, struct.error):
            pass
        except asyncio.CancelledError:
            pass
        except Exception as exc:  # noqa: BLE001 - 演示工具：把错误记下来，不要静默
            message = f"{type(exc).__name__}: {exc}"
            self.errors.append(message)
            print(f"演示服务端会话出错：{message}", file=sys.stderr)
        finally:
            self._tasks.discard(task)
            # 处理协程必须关闭 writer，否则 server.wait_closed() 永远不返回
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:  # noqa: BLE001
                pass


class DemoSession:
    def __init__(self, server: DemoVncServer, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self.server = server
        self.desktop = server.desktop
        self.reader = reader
        self.writer = writer
        self.pf: PixelFormat = BGRX_32
        self.encodings: list[int] = []
        self.need_update = asyncio.Event()
        self.incremental = False
        self.force_full = True
        self.closed = False
        self.resize_reply: tuple[int, int] | None = None  # 待发送的改分辨率答复 (status, 0)
        self.announce = True  # 首次更新时附带 ExtendedDesktopSize 声明
        self.echo_clipboard = b""
        self.zlib = zlib.compressobj()
        self.zrle = zlib.compressobj()
        self.tight = zlib.compressobj()
        self.tight_fresh = True
        self._diff = FrameDiff()  # 增量更新的比较基准：每个客户端自己一份
        self._diff_generation = server.desktop.generation

    # ---------------- 握手 ----------------

    async def run(self) -> None:
        reader, writer = self.reader, self.writer
        major, minor = self.server.version
        writer.write(f"RFB 00{major}.00{minor}\n".encode())
        await writer.drain()
        match = re.fullmatch(rb"RFB (\d{3}).(\d{3})\n", await reader.readexactly(12))
        if not match:
            raise ConnectionError("not RFB")
        version = (int(match[1]), int(match[2]))
        if version not in RFB_VERSIONS:
            raise ConnectionError("unsupported RFB version")
        version = min(version, self.server.version)  # 客户端回复的版本不能高于服务器声明的

        # 设了密码就只提供 VNC 认证（真实的带密码服务端不会同时开放「无认证」），否则只提供「无认证」
        offered = [SEC_VNC_AUTH] if self.server.password else [SEC_NONE]
        if version == (3, 3):
            chosen = offered[0]  # 3.3 由服务器直接指定认证方式
            writer.write(struct.pack(">I", chosen))
        else:
            writer.write(bytes([len(offered)]) + bytes(offered))
            chosen = (await reader.readexactly(1))[0]
        if chosen not in offered:
            raise ConnectionError("unsupported security type")
        ok = True
        if chosen == SEC_VNC_AUTH:
            challenge = struct.pack(">Q", int(time.time() * 1000)) * 2
            writer.write(challenge)
            await writer.drain()
            ok = (await reader.readexactly(16)) == vnc_response(self.server.password or "", challenge)
        # SecurityResult：3.8 一律发送；3.3 / 3.7 只在不是「无认证」时发送
        if version >= (3, 8) or chosen != SEC_NONE:
            writer.write(struct.pack(">I", 0 if ok else 1))
            if not ok and version >= (3, 8):
                reason = b"Authentication failed"
                writer.write(struct.pack(">I", len(reason)) + reason)
            await writer.drain()
        if not ok:
            raise HandshakeFailed("auth failed")

        await reader.readexactly(1)  # ClientInit（客户端先发，服务器才发 ServerInit）
        name = self.server.name.encode()
        writer.write(struct.pack(">HH", self.desktop.width, self.desktop.height) + BGRX_32.pack())
        writer.write(struct.pack(">I", len(name)) + name)
        await writer.drain()
        await self.serve()

    # ---------------- 主循环 ----------------

    async def serve(self) -> None:
        reader = asyncio.create_task(self.read_loop())
        interval = 1.0 / self.server.fps
        next_tick = 0.0
        try:
            while True:
                await self.need_update.wait()
                self.need_update.clear()
                if self.closed:
                    break
                delay = next_tick - time.monotonic()
                if delay > 0:
                    await asyncio.sleep(delay)
                next_tick = time.monotonic() + interval
                await self.send_update()
        finally:
            reader.cancel()
            await asyncio.gather(reader, return_exceptions=True)

    async def read_loop(self) -> None:
        """只负责读客户端消息；画面由 serve() 统一发送，避免两边同时写。"""
        reader = self.reader
        try:
            while True:
                kind = (await reader.readexactly(1))[0]
                if kind == 0:  # SetPixelFormat
                    await reader.readexactly(3)
                    self.pf = PixelFormat.unpack(await reader.readexactly(16))
                    self.force_full = True
                elif kind == 2:  # SetEncodings
                    await reader.readexactly(1)
                    (count,) = struct.unpack(">H", await reader.readexactly(2))
                    self.encodings = list(struct.unpack(f">{count}i", await reader.readexactly(count * 4)))
                    self.force_full = True
                elif kind == 3:  # FramebufferUpdateRequest
                    incremental, x, y, w, h = struct.unpack(">BHHHH", await reader.readexactly(9))
                    self.incremental = bool(incremental)
                    self.need_update.set()
                elif kind == 4:  # KeyEvent
                    down, keysym = struct.unpack(">BxxI", await reader.readexactly(7))
                    self.desktop.press(keysym, bool(down))
                elif kind == 5:  # PointerEvent
                    mask, x, y = struct.unpack(">BHH", await reader.readexactly(5))
                    self.desktop.pointer = (min(x, self.desktop.width - 1), min(y, self.desktop.height - 1))
                elif kind == 6:  # ClientCutText
                    await reader.readexactly(3)
                    (length,) = struct.unpack(">I", await reader.readexactly(4))
                    raw = await reader.readexactly(length) if length else b""
                    self.desktop.cut_text = _decode_clipboard(raw)
                    self.echo_clipboard = raw  # 回敬一条 ServerCutText，方便观察双向剪贴板
                elif kind == 251:  # SetDesktopSize
                    _, _, width, height = struct.unpack(">BBHH", await reader.readexactly(6))
                    await reader.readexactly(16)
                    if MIN_SIZE[0] <= width <= MAX_SIZE[0] and MIN_SIZE[1] <= height <= MAX_SIZE[1]:
                        self.desktop.width, self.desktop.height = width, height
                        self.desktop.invalidate()
                        self.resize_reply = (0, 0)
                    else:
                        self.resize_reply = (1, 0)  # 1 = 不支持的屏幕布局
                    self.force_full = True
                    self.need_update.set()
                else:
                    raise ConnectionError(f"unknown message {kind}")
        finally:
            # 客户端断开或发来无法识别的消息：唤醒 serve()，让它收尾退出
            self.closed = True
            self.need_update.set()

    def layout(self) -> bytes:
        """ExtendedDesktopSize 的负载：屏幕数、3 字节填充、每块屏幕 16 字节。"""
        return struct.pack(">Bxxx", 1) + struct.pack(">IHHHHI", 0, 0, 0, self.desktop.width, self.desktop.height, 0)

    async def send_update(self) -> None:
        desktop = self.desktop
        encoding = self.choose_encoding()
        desktop.encoding_label = ENCODING_NAMES.get(encoding, str(encoding))
        frame = desktop.render()
        full = self.force_full or not self.incremental
        resized_elsewhere = self._diff_generation != desktop.generation
        if resized_elsewhere:  # 分辨率变过：基准作废，这一帧起重新比
            self._diff.reset()
            self._diff_generation = desktop.generation
        changed = self._diff.dirty(frame)  # 无论是否全量，都要记下这一帧作为下一帧的比较基准
        full = full or resized_elsewhere
        rects = [(0, 0, desktop.width, desktop.height)] if full else changed
        items: list[tuple[int, tuple[int, int, int, int], bytes]] = []
        resize_told = False  # 这一帧里是否已经告知过客户端当前分辨率
        if self.resize_reply is not None:
            status, _ = self.resize_reply
            self.resize_reply = None
            items.append((PSEUDO_EXTENDED_DESKTOP_SIZE, (1, status, desktop.width, desktop.height), self.layout()))
            resize_told = True
        if self.announce:
            # 首次更新时声明支持 ExtendedDesktopSize（原因码 0 = 服务器主动告知，状态码 0）
            self.announce = False
            items.append((PSEUDO_EXTENDED_DESKTOP_SIZE, (0, 0, desktop.width, desktop.height), self.layout()))
            resize_told = True
        if resized_elsewhere and not resize_told:
            # 分辨率是被别的客户端改的：像真实服务端那样主动告知新尺寸，随后跟一帧整屏
            items.append((PSEUDO_EXTENDED_DESKTOP_SIZE, (0, 0, desktop.width, desktop.height), self.layout()))
        if not rects and not items:
            # 画面没变也要回应：客户端在收到一帧之前不会发下一个请求，不回应画面就冻住了
            rects = [(0, 0, 1, 1)]
            encoding = ENCODING_RAW
        for rect in rects:
            x, y, w, h = rect
            items.append((encoding, rect, self.encode(frame[y : y + h, x : x + w], encoding)))
        use_last_rect = PSEUDO_LAST_RECT in self.encodings
        parts = [struct.pack(">BxH", 0, 0 if use_last_rect else len(items))]
        for item_encoding, (x, y, w, h), payload in items:
            parts.append(struct.pack(">HHHHi", x, y, w, h, item_encoding))
            parts.append(payload)
        if use_last_rect:
            parts.append(struct.pack(">HHHHi", 0, 0, 0, 0, PSEUDO_LAST_RECT))
        self.force_full = False
        self.writer.write(b"".join(parts))
        if self.echo_clipboard:
            echo = f"收到：{_decode_clipboard(self.echo_clipboard)}".encode("gbk", "replace")
            self.writer.write(struct.pack(">BxxxI", 3, len(echo)) + echo)  # 3 = ServerCutText
            self.echo_clipboard = b""
        await self.writer.drain()

    # ---------------- 编码 ----------------

    def choose_encoding(self) -> int:
        if self.server.encoding is not None:
            return self.server.encoding
        for encoding in ENCODING_ORDER:
            if encoding in self.encodings:
                return encoding
        return ENCODING_RAW

    def pixels(self, region: np.ndarray) -> bytes:
        """RGBA → 客户端要求的像素格式。"""
        if self.pf == BGRX_32:
            return region[:, :, [2, 1, 0, 3]].tobytes()
        if self.pf == RGB565:
            value = (
                ((region[..., 0].astype(np.uint16) >> 3) << 11)
                | ((region[..., 1].astype(np.uint16) >> 2) << 5)
                | (region[..., 2].astype(np.uint16) >> 3)
            )
            return value.astype("<u2").tobytes()
        raise ConnectionError("unsupported pixel format")

    def cpixel(self, pixel: np.ndarray) -> bytes:
        if self.pf.uses_cpixel:  # 3 字节：B、G、R
            return bytes([pixel[2], pixel[1], pixel[0]])
        return self.pixels(np.asarray(pixel, dtype=np.uint8).reshape(1, 1, 4))

    def encode(self, region: np.ndarray, encoding: int) -> bytes:
        if encoding == ENCODING_ZLIB:
            data = self.zlib.compress(self.pixels(region)) + self.zlib.flush(zlib.Z_SYNC_FLUSH)
            return struct.pack(">I", len(data)) + data
        if encoding == ENCODING_HEXTILE:
            return self.encode_hextile(region)
        if encoding == ENCODING_TIGHT:
            return self.encode_tight(region)
        if encoding == ENCODING_ZRLE:
            return self.encode_zrle(region)
        return self.pixels(region)

    def encode_hextile(self, region: np.ndarray) -> bytes:
        height, width = region.shape[:2]
        out = bytearray()
        for ty in range(0, height, 16):
            th = min(16, height - ty)
            for tx in range(0, width, 16):
                tw = min(16, width - tx)
                tile = region[ty : ty + th, tx : tx + tw]
                if (tile == tile[0, 0]).all():
                    out += b"\x02" + self.pixels(np.asarray(tile[:1, :1]))
                else:
                    out += b"\x01" + self.pixels(tile)
        return bytes(out)

    def encode_tight(self, region: np.ndarray) -> bytes:
        # 32 位真彩色时 Tight 的像素按 RGB 三字节传；RGB565 则是客户端像素格式的原样像素
        rgb = self.pf == BGRX_32
        if (region == region[0, 0]).all():
            return b"\x80" + (region[0, 0, :3].tobytes() if rgb else self.pixels(np.asarray(region[:1, :1])))  # 填充
        data = region[..., :3].tobytes() if rgb else self.pixels(region)
        if len(data) < 12:
            return b"\x00" + data  # 隐式拷贝滤镜、流 0、不复位；数据不压缩
        reset = self.tight_fresh  # 第一次使用压缩流时要告诉客户端复位它的解压流
        self.tight_fresh = False
        if reset:
            self.tight = zlib.compressobj()
        z = self.tight.compress(data) + self.tight.flush(zlib.Z_SYNC_FLUSH)
        return bytes([1 if reset else 0]) + compact_length(len(z)) + z

    def encode_zrle(self, region: np.ndarray) -> bytes:
        """逐块挑一种编码。真实服务端（TigerVNC 等）就是在这几种块类型里选最小的那个，
        所以解码端的快慢主要取决于调色板块和游程块——演示服务端也要发这几种，联调和基准才有代表性。"""
        height, width = region.shape[:2]
        out = bytearray()
        for ty in range(0, height, TILE):
            th = min(TILE, height - ty)
            for tx in range(0, width, TILE):
                tw = min(TILE, width - tx)
                out += self.encode_zrle_tile(region[ty : ty + th, tx : tx + tw])
        z = self.zrle.compress(bytes(out)) + self.zrle.flush(zlib.Z_SYNC_FLUSH)
        return struct.pack(">I", len(z)) + z

    def encode_zrle_tile(self, tile: np.ndarray) -> bytes:
        """一个不超过 64×64 的块：纯色 / 调色板游程 / 打包的调色板索引 / 原始像素。
        块头的最高位是游程标志，低 7 位是调色板大小（0 = 后面直接是原始像素）。"""
        th, tw = tile.shape[:2]
        count = th * tw
        if (tile == tile[0, 0]).all():
            return b"\x01" + self.cpixel(tile[0, 0])  # 纯色，没有后续数据
        # 按整个像素（4 字节当成一个数）数颜色
        packed = np.ascontiguousarray(tile).reshape(-1, 4).view("<u4").reshape(-1)
        colors, indexes = np.unique(packed, return_inverse=True)
        # 颜色数上限取 127：块头里调色板大小只占 7 位，128 写进去就和「不带调色板的游程」撞了。
        # 颜色太多时调色板本身就不划算，直接发原始像素
        if len(colors) > 127 or (len(colors) > 16 and len(colors) * 3 >= count):
            return b"\x00" + self.cpixels(tile)
        palette = b"".join(self.cpixel(color) for color in colors.view(np.uint8).reshape(-1, 4))
        flat = indexes.astype(np.uint8).reshape(-1)
        # 每段游程的起点：开头一个，加上每个「像素值和前一个不一样」的位置（游程可以跨行）
        starts = np.concatenate(([0], np.flatnonzero(flat[1:] != flat[:-1]) + 1))
        if len(starts) <= count // 4:
            lengths = np.diff(np.append(starts, count))
            out = bytearray([0x80 | len(colors)]) + palette
            for start, length in zip(starts.tolist(), lengths.tolist()):
                index = int(flat[start])
                if length == 1:
                    out.append(index)
                else:
                    out.append(0x80 | index)
                    rest = length - 1
                    out += b"\xff" * (rest // 255) + bytes([rest % 255])
            return bytes(out)
        bits = 1 if len(colors) <= 2 else 2 if len(colors) <= 4 else 4 if len(colors) <= 16 else 8
        return bytes([len(colors)]) + palette + pack_indexes(flat.reshape(th, tw), bits)

    def cpixels(self, tile: np.ndarray) -> bytes:
        if self.pf.uses_cpixel:
            return tile[:, :, [2, 1, 0]].tobytes()
        return self.pixels(tile)


def pack_indexes(indexes: np.ndarray, bits: int) -> bytes:
    """ZRLE 打包的调色板索引：高位在前，每行从新的字节开始（和客户端 _packed_indexes 相对）。"""
    if bits == 8:
        return indexes.tobytes()
    weights = (1 << np.arange(bits - 1, -1, -1)).astype(np.uint8)
    expanded = (indexes[:, :, None] & weights) != 0
    return np.packbits(expanded.reshape(indexes.shape[0], -1), axis=1).tobytes()


def compact_length(n: int) -> bytes:
    """Tight 的紧凑长度：每字节低 7 位，高位表示后面还有。"""
    out = bytearray([n & 0x7F])
    n >>= 7
    while n:
        out[-1] |= 0x80
        out.append(n & 0x7F)
        n >>= 7
    return bytes(out)


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="OpenVNCForMe 演示用 VNC 服务端")
    parser.add_argument("--host", default="127.0.0.1", help="监听地址（默认只监听本机）")
    parser.add_argument("--port", type=int, default=5999, help="监听端口")
    parser.add_argument("--password", default=None, help="设置后启用 VNC 密码认证")
    parser.add_argument("--size", default="1280x720", help="桌面尺寸，例如 1024x768")
    parser.add_argument("--rfb-version", choices=["3.3", "3.7", "3.8"], default="3.8", help="协议版本")
    parser.add_argument("--encoding", choices=tuple(ENCODING_BY_NAME), default=None, help="强制使用某种编码")
    parser.add_argument("--fps", type=float, default=12.0, help="最高帧率")
    parser.add_argument("--static", action="store_true", help="静态画面（只有键鼠和剪贴板会改变画面）")
    args = parser.parse_args(argv)

    size = re.fullmatch(r"(\d{3,4})x(\d{3,4})", args.size)
    if not size:
        parser.error("--size 格式应为 宽x高，例如 1280x720")
    version = tuple(int(part) for part in args.rfb_version.split("."))

    async def run() -> None:
        server = DemoVncServer(
            width=int(size[1]), height=int(size[2]), password=args.password, encoding=ENCODING_BY_NAME.get(args.encoding or ""), fps=args.fps, version=version, animate=not args.static
        )
        port = await server.start(args.host, args.port)
        print(f"演示 VNC 服务端已启动：{args.host}:{port}（{'密码 ' + args.password if args.password else '无密码'}）", file=sys.stderr, flush=True)
        try:
            await asyncio.Event().wait()  # 一直运行到被 Ctrl+C 打断
        finally:
            await server.stop()

    try:
        asyncio.run(run())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
