"""帧缓冲矩形解码器。

每个解码器把一个矩形写进 RGBA 帧缓冲 fb（形状 height×width×4，numpy uint8），
并返回用于统计的编码名。Tight / ZRLE 的字节布局对照 TigerVNC 与 noVNC 的公开实现。
"""
from __future__ import annotations

import struct
import zlib
from dataclasses import dataclass, field

import numpy as np

from .const import (
    ENCODING_COPYRECT,
    ENCODING_CORRE,
    ENCODING_HEXTILE,
    ENCODING_RAW,
    ENCODING_RRE,
    ENCODING_TIGHT,
    ENCODING_ZLIB,
    ENCODING_ZRLE,
)
from .errors import ProtocolError
from .pixelformat import PixelFormat
from .transport import Transport, readexactly

# 单个压缩矩形允许的最大压缩字节数（防畸形数据撑爆内存）
MAX_COMPRESSED = 64 * 1024 * 1024
MAX_SUBRECTS = 1 << 20


@dataclass
class DecoderState:
    """跨矩形共享的解码状态。

    Zlib / ZRLE 在整条连接上各是一条持续的 deflate 流，Tight 有 4 条，
    因此解压对象要一直复用；unconsumed_tail 里是本矩形没消费完的字节
    （通常是流同步刷新的尾部），必须带到下一个矩形。
    """

    pf: PixelFormat
    zlib: zlib.decompressobj | None = None
    zlib_tail: bytes = b""
    zrle: zlib.decompressobj | None = None
    zrle_tail: bytes = b""
    tight: list[zlib.decompressobj | None] = field(default_factory=lambda: [None] * 4)
    tight_tail: list[bytes] = field(default_factory=lambda: [b""] * 4)
    hextile_bg: bytes | None = None
    hextile_fg: bytes | None = None

    def invalidate_hextile(self) -> None:
        self.hextile_bg = None
        self.hextile_fg = None


def inflate_exact(decomp: zlib.decompressobj, tail: bytes, comp: bytes, size: int, what: str) -> bytes:
    """从持续流里解出恰好 size 字节，并返回解压对象（调用方保存 unconsumed_tail）。"""
    out = decomp.decompress(tail + comp, size)
    if len(out) < size:
        raise ProtocolError(f"{what} 解压后的数据不足")
    return out


def _validate_rect(fb: np.ndarray, x: int, y: int, w: int, h: int) -> bool:
    """矩形必须落在帧缓冲内；面积为 0 的矩形直接忽略（返回 False）。"""
    fh, fw = fb.shape[:2]
    if w == 0 or h == 0:
        return False
    if w < 0 or h < 0 or x < 0 or y < 0 or x + w > fw or y + h > fh:
        raise ProtocolError(f"矩形越界：({x}, {y}, {w}, {h})，帧缓冲为 {fw}×{fh}")
    return True


async def _read_compressed(t: Transport, what: str) -> bytes:
    length_b = await readexactly(t, 4)
    (length,) = struct.unpack(">I", length_b)
    if length > MAX_COMPRESSED:
        raise ProtocolError(f"{what} 矩形过大：{length} 字节")
    return await readexactly(t, length)


async def _raw(t: Transport, x: int, y: int, w: int, h: int, pf: PixelFormat, fb: np.ndarray, st: DecoderState) -> str:
    data = await readexactly(t, w * h * pf.bytes_per_pixel)
    fb[y : y + h, x : x + w] = pf.to_rgba(data, w, h)
    return "raw"


async def _copyrect(t: Transport, x: int, y: int, w: int, h: int, pf: PixelFormat, fb: np.ndarray, st: DecoderState) -> str:
    sx, sy = struct.unpack(">HH", await readexactly(t, 4))
    fh, fw = fb.shape[:2]
    if sx + w > fw or sy + h > fh:
        raise ProtocolError(f"CopyRect 源矩形越界：({sx}, {sy}, {w}, {h})")
    fb[y : y + h, x : x + w] = fb[sy : sy + h, sx : sx + w].copy()
    return "copyrect"


async def _rre(t: Transport, x: int, y: int, w: int, h: int, pf: PixelFormat, fb: np.ndarray, st: DecoderState, *, corre: bool) -> str:
    """RRE 与 CoRRE 只差在子矩形坐标是 u16 还是 u8。"""
    bpp = pf.bytes_per_pixel
    (count,) = struct.unpack(">I", await readexactly(t, 4))
    if count > w * h or count > MAX_SUBRECTS:
        raise ProtocolError("RRE 子矩形数量异常")
    bg = await readexactly(t, bpp)
    fb[y : y + h, x : x + w] = pf.pixel_bytes_to_rgba(bg)
    if count == 0:
        return "corre" if corre else "rre"
    entry = struct.Struct(">HHHH") if not corre else struct.Struct("BBBB")
    step = bpp + entry.size
    data = await readexactly(t, count * step)
    fh, fw = fb.shape[:2]
    for pos in range(0, count * step, step):
        color = pf.pixel_bytes_to_rgba(data[pos : pos + bpp])
        sx, sy, sw, sh = entry.unpack_from(data, pos + bpp)
        if sw == 0 or sh == 0 or sx + sw > w or sy + sh > h or x + sx + sw > fw or y + sy + sh > fh:
            raise ProtocolError("RRE 子矩形越界")
        fb[y + sy : y + sy + sh, x + sx : x + sx + sw] = color
    return "corre" if corre else "rre"


async def _hextile(t: Transport, x: int, y: int, w: int, h: int, pf: PixelFormat, fb: np.ndarray, st: DecoderState) -> str:
    bpp = pf.bytes_per_pixel
    for ty in range(y, y + h, 16):
        th = min(16, y + h - ty)
        for tx in range(x, x + w, 16):
            tw = min(16, x + w - tx)
            sub = (await readexactly(t, 1))[0]
            if sub & 0x01:  # Raw：瓦片内是未压缩像素
                data = await readexactly(t, tw * th * bpp)
                fb[ty : ty + th, tx : tx + tw] = pf.to_rgba(data, tw, th)
                continue
            if sub & 0x02:
                st.hextile_bg = await readexactly(t, bpp)
            if sub & 0x04:
                st.hextile_fg = await readexactly(t, bpp)
            if st.hextile_bg is None:
                # 协议允许「沿用上次背景色」的空白瓦片跟在 Raw 瓦片之后，此时没有背景色可用，只能忽略
                if sub == 0:
                    continue
                raise ProtocolError("Hextile 背景色尚未定义")
            fb[ty : ty + th, tx : tx + tw] = pf.pixel_bytes_to_rgba(st.hextile_bg)
            if not sub & 0x08:
                continue
            count = (await readexactly(t, 1))[0]
            coloured = bool(sub & 0x10)
            entry = bpp + 2 if coloured else 2
            data = await readexactly(t, count * entry)
            if not coloured and st.hextile_fg is None:
                raise ProtocolError("Hextile 前景色尚未定义")
            pos = 0
            for _ in range(count):
                if coloured:
                    color = data[pos : pos + bpp]
                    pos += bpp
                else:
                    color = st.hextile_fg  # type: ignore[assignment]
                xy = data[pos]
                wh = data[pos + 1]
                pos += 2
                sx, sy = xy >> 4, xy & 0x0F
                sw, sh = (wh >> 4) + 1, (wh & 0x0F) + 1
                if sx + sw > tw or sy + sh > th:
                    raise ProtocolError("Hextile 子矩形越界")
                fb[ty + sy : ty + sy + sh, tx + sx : tx + sx + sw] = pf.pixel_bytes_to_rgba(color)
    return "hextile"


async def _zlib(t: Transport, x: int, y: int, w: int, h: int, pf: PixelFormat, fb: np.ndarray, st: DecoderState) -> str:
    comp = await _read_compressed(t, "Zlib")
    if st.zlib is None:
        st.zlib = zlib.decompressobj()
        st.zlib_tail = b""
    data = inflate_exact(st.zlib, st.zlib_tail, comp, w * h * pf.bytes_per_pixel, "Zlib")
    st.zlib_tail = st.zlib.unconsumed_tail
    fb[y : y + h, x : x + w] = pf.to_rgba(data, w, h)
    return "zlib"


async def decode_rect(t: Transport, encoding: int, x: int, y: int, w: int, h: int, fb: np.ndarray, st: DecoderState) -> str | None:
    """解码一个矩形。返回编码名；空矩形返回 None。

    遇到没请求过的编码只能报错：流已经无法重新对齐。
    """
    if not _validate_rect(fb, x, y, w, h):
        return None
    # tight / zrle 要用本模块的 DecoderState，延后导入避免循环依赖
    from .tight import decode_tight
    from .zrle import decode_zrle

    try:
        if encoding == ENCODING_RAW:
            return await _raw(t, x, y, w, h, st.pf, fb, st)
        if encoding == ENCODING_COPYRECT:
            return await _copyrect(t, x, y, w, h, st.pf, fb, st)
        if encoding == ENCODING_RRE:
            return await _rre(t, x, y, w, h, st.pf, fb, st, corre=False)
        if encoding == ENCODING_CORRE:
            return await _rre(t, x, y, w, h, st.pf, fb, st, corre=True)
        if encoding == ENCODING_HEXTILE:
            return await _hextile(t, x, y, w, h, st.pf, fb, st)
        if encoding == ENCODING_ZLIB:
            return await _zlib(t, x, y, w, h, st.pf, fb, st)
        if encoding == ENCODING_TIGHT:
            return await decode_tight(t, x, y, w, h, st, fb)
        if encoding == ENCODING_ZRLE:
            return await decode_zrle(t, x, y, w, h, st, fb)
    except zlib.error as exc:
        raise ProtocolError(f"解压失败：{exc}") from exc
    raise ProtocolError(f"服务器发来了未请求的编码 {encoding}")
