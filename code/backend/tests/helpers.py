"""测试辅助：把现成字节当成只读流，以及各编码的线格式构造器。

构造器都按 RFC 6143 / Tight / ZRLE 规范独立写成「逐像素」的朴素实现，
和被测的向量化解码器互为印证。
"""
from __future__ import annotations

import io
import struct
import zlib

import numpy as np
from PIL import Image

from app.rfb.decoders import DecoderState, decode_rect
from app.rfb.pixelformat import BGRX_32, RGB565, PixelFormat


class Pipe:
    """只读的字节流传输层。"""

    def __init__(self, data: bytes) -> None:
        self.data = data
        self.pos = 0
        self.read_timeout = None

    async def read(self, n: int, timeout: float | None = None) -> bytes:
        chunk = self.data[self.pos : self.pos + n]
        self.pos += len(chunk)
        return chunk

    async def write(self, data: bytes) -> None:  # pragma: no cover - 解码器不应写数据
        raise AssertionError("decoder must not write")

    async def close(self) -> None:
        pass


def bgrx(rgba: np.ndarray) -> bytes:
    """RGBA 图像 → 小端 BGRX 原始像素。"""
    px = np.asarray(rgba, dtype=np.uint8).reshape(-1, 4)
    return px[:, [2, 1, 0, 3]].tobytes()


def rgb(img: np.ndarray) -> bytes:
    return np.ascontiguousarray(np.asarray(img, dtype=np.uint8)[..., :3]).tobytes()


def random_image(rng: np.random.Generator, w: int, h: int) -> np.ndarray:
    img = rng.integers(0, 256, (h, w, 4), dtype=np.uint8)
    img[..., 3] = 255
    return img


async def decode(encoding: int, payload: bytes, *, fb: np.ndarray, rect, pf: PixelFormat = BGRX_32, state=None):
    """把 payload 解码进 fb 的 rect 区域，返回 (编码名, 状态)。rect = (x, y, w, h)。"""
    st = state or DecoderState(pf=pf)
    name = await decode_rect(Pipe(payload), encoding, *rect, fb, st)
    return name, st


def pack_rows(indexes: np.ndarray, bits: int) -> bytes:
    """按位打包索引：高位在前，每行从新字节开始。"""
    packed = bytearray()
    for row in indexes:
        acc, nbits = 0, 0
        for idx in row:
            acc = (acc << bits) | int(idx)
            nbits += bits
            if nbits == 8:
                packed.append(acc)
                acc, nbits = 0, 0
        if nbits:
            packed.append(acc << (8 - nbits))
    return bytes(packed)


# ---------------- Tight ----------------


def compact_length(n: int) -> bytes:
    """Tight 的紧凑长度：低 7 位一组，高位表示后面还有字节，最多 3 字节。"""
    if n < (1 << 7):
        return bytes([n])
    if n < (1 << 14):
        return bytes([(n & 0x7F) | 0x80, n >> 7])
    return bytes([(n & 0x7F) | 0x80, ((n >> 7) & 0x7F) | 0x80, n >> 14])


def deflate(data: bytes) -> bytes:
    comp = zlib.compressobj()
    z = comp.compress(data) + comp.flush(zlib.Z_SYNC_FLUSH)
    return compact_length(len(z)) + z


def tight_fill(color: tuple[int, int, int], reset: int = 0xF) -> bytes:
    return bytes([0x80 | reset, *color])


def tight_copy(data: bytes, *, reset: int = 0xF, stream: int = 0, explicit: bool = False) -> bytes:
    """拷贝滤镜：数据不足 12 字节时明文，否则 zlib（带紧凑长度）。"""
    ctl = (0x40 if explicit else 0x00) | ((stream & 0x03) << 4) | (reset & 0x0F)
    head = bytes([ctl]) + (b"\x00" if explicit else b"")
    return head + (data if len(data) < 12 else deflate(data))


def tight_palette_rect(palette_rgb: list[tuple[int, int, int]], indexes: np.ndarray, reset: int = 0xF) -> bytes:
    """调色板滤镜矩形：≤2 色用 1 位索引，否则 8 位；调色板本身明文，索引数据按大小决定是否压缩。"""
    bits = 1 if len(palette_rgb) <= 2 else 8
    packed = pack_rows(indexes, bits)
    body = bytes([len(palette_rgb) - 1]) + b"".join(bytes(c) for c in palette_rgb)
    # 控制字节：高半字节 0x4 = 显式滤镜，随后是滤镜号 1（调色板）
    return bytes([0x40 | (reset & 0x0F), 0x01]) + body + (packed if len(packed) < 12 else deflate(packed))


def gradient_encode(img_rgb: np.ndarray) -> bytes:
    """渐变滤镜的编码端（解码的逆过程）：数据 = 真实值 - 预测值，预测值由已解码的邻居算出。"""
    h, w = img_rgb.shape[:2]
    out = bytearray()
    prev_row = np.zeros((w, 3), dtype=np.int32)
    for y in range(h):
        left = np.zeros(3, dtype=np.int32)
        upperleft = np.zeros(3, dtype=np.int32)
        for x in range(w):
            upper = prev_row[x]
            est = np.clip(left + upper - upperleft, 0, 255)
            value = img_rgb[y, x].astype(np.int32)
            out.extend(((value - est) & 0xFF).tolist())
            left = value
            upperleft = upper
        prev_row = img_rgb[y].astype(np.int32)
    return bytes(out)


def jpeg_bytes(img: np.ndarray, quality: int = 90) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(np.asarray(img[..., :3], dtype=np.uint8)).save(buf, format="JPEG", quality=quality)
    return buf.getvalue()


# ---------------- ZRLE ----------------


class ZrleStream:
    """ZRLE 在连接期间是一条持续的 zlib 流，矩形之间不能重置。"""

    def __init__(self) -> None:
        self._comp = zlib.compressobj()

    def rect(self, tiles: list[bytes]) -> bytes:
        payload = b"".join(tiles)
        z = self._comp.compress(payload) + self._comp.flush(zlib.Z_SYNC_FLUSH)
        return struct.pack(">I", len(z)) + z


def cpixel(value: int, pf: PixelFormat = BGRX_32) -> bytes:
    """像素值 → CPIXEL（BGRX 下是低 3 字节），其他格式是完整像素。"""
    if pf.uses_cpixel:
        return bytes([value & 0xFF, (value >> 8) & 0xFF, (value >> 16) & 0xFF])
    return value.to_bytes(pf.bytes_per_pixel, "big" if pf.big_endian else "little")


def bgrx_value(r: int, g: int, b: int) -> int:
    return (r << 16) | (g << 8) | b


def rle_length(run: int) -> bytes:
    """游程长度 = 各字节之和 + 1：先用 255 填满，最后一个字节是余数。"""
    out = bytearray()
    rest = run - 1
    while rest >= 255:
        out.append(255)
        rest -= 255
    out.append(rest)
    return bytes(out)


def zrle_raw(values: np.ndarray, pf: PixelFormat = BGRX_32) -> bytes:
    return b"\x00" + b"".join(cpixel(int(v), pf) for v in values.reshape(-1))


def zrle_solid(value: int, pf: PixelFormat = BGRX_32) -> bytes:
    return b"\x01" + cpixel(value, pf)


def zrle_packed(palette: list[int], indexes: np.ndarray, pf: PixelFormat = BGRX_32) -> bytes:
    bits = 1 if len(palette) <= 2 else 2 if len(palette) <= 4 else 4 if len(palette) <= 16 else 8
    return (
        bytes([len(palette)])
        + b"".join(cpixel(v, pf) for v in palette)
        + pack_rows(indexes, bits)
    )


def zrle_rle(runs: list[tuple[int, int]], pf: PixelFormat = BGRX_32) -> bytes:
    return b"\x80" + b"".join(cpixel(v, pf) + rle_length(n) for v, n in runs)


def zrle_palette_rle(palette: list[int], runs: list[tuple[int, int]], pf: PixelFormat = BGRX_32) -> bytes:
    """调色板游程瓦片：模式 128 | 调色板大小。长度为 1 的游程只发索引。"""
    out = bytearray([128 | len(palette)])
    out += b"".join(cpixel(v, pf) for v in palette)
    for idx, run in runs:
        out.append(idx | 0x80 if run > 1 else idx)
        if run > 1:
            out += rle_length(run)
    return bytes(out)


def rgb565_value(r: int, g: int, b: int) -> int:
    return ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3)
