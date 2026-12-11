"""像素格式：RFB 的 16 字节 PixelFormat 结构，以及到 RGBA 帧缓冲的转换。

客户端始终要求服务器按本模块定义的规范格式发送，所以解码器只需要处理这两种格式：
  BGRX_32  小端 32bpp、色深 24、R/G/B 位移 16/8/0（PC 上最常见的内存布局，服务器多为 memcpy 快路径）
  RGB565   小端 16bpp，用于「极速省流」档位
"""
from __future__ import annotations

import struct
from dataclasses import dataclass

import numpy as np

_PACKER = struct.Struct(">BBBBHHHBBB3x")


@dataclass(frozen=True)
class PixelFormat:
    bits_per_pixel: int
    depth: int
    big_endian: int
    true_colour: int
    red_max: int
    green_max: int
    blue_max: int
    red_shift: int
    green_shift: int
    blue_shift: int

    @property
    def bytes_per_pixel(self) -> int:
        return self.bits_per_pixel // 8

    @property
    def is888(self) -> bool:
        """32bpp / 色深 24 / 三通道上限都是 255。Tight 把这种格式的像素当成 3 字节 RGB 处理。"""
        return (
            self.bits_per_pixel == 32
            and self.depth == 24
            and self.red_max == 255
            and self.green_max == 255
            and self.blue_max == 255
        )

    @property
    def is_bgrx(self) -> bool:
        """小端 BGRA（内存字节序 B,G,R,X），可以直接换通道得到 RGBA。"""
        return self.is888 and not self.big_endian and (self.red_shift, self.green_shift, self.blue_shift) == (16, 8, 0)

    @property
    def uses_cpixel(self) -> bool:
        """ZRLE 的 CPIXEL：32bpp 且有效位不超过 24 位时，像素只占 3 字节。"""
        if self.bits_per_pixel != 32 or self.depth > 24:
            return False
        max_pixel = (self.red_max << self.red_shift) | (self.green_max << self.green_shift) | (
            self.blue_max << self.blue_shift
        )
        fits_low = max_pixel < (1 << 24)
        fits_high = (max_pixel & 0xFF) == 0
        return (fits_low and not self.big_endian) or (fits_high and bool(self.big_endian))

    @property
    def cpixel_bytes(self) -> int:
        return 3 if self.uses_cpixel else self.bytes_per_pixel

    def pack(self) -> bytes:
        return _PACKER.pack(
            self.bits_per_pixel,
            self.depth,
            self.big_endian,
            self.true_colour,
            self.red_max,
            self.green_max,
            self.blue_max,
            self.red_shift,
            self.green_shift,
            self.blue_shift,
        )

    @classmethod
    def unpack(cls, buf: bytes) -> "PixelFormat":
        if len(buf) != 16:
            raise ValueError("PixelFormat 必须是 16 字节")
        return cls(*_PACKER.unpack(buf))

    def channel(self, values: np.ndarray, shift: int, max_value: int) -> np.ndarray:
        """把一个颜色通道拉伸到 0..255。"""
        c = (values >> np.uint32(shift)) & np.uint32(max_value)
        if max_value == 255:
            return c.astype(np.uint8)
        return ((c * np.uint32(255) + np.uint32(max_value // 2)) // np.uint32(max_value)).astype(np.uint8)

    def values_to_rgba(self, values: np.ndarray) -> np.ndarray:
        """任意形状的 32 位像素值数组 → RGBA，形状 (..., 4)。"""
        values = values.astype(np.uint32, copy=False)
        out = np.empty(values.shape + (4,), dtype=np.uint8)
        out[..., 0] = self.channel(values, self.red_shift, self.red_max)
        out[..., 1] = self.channel(values, self.green_shift, self.green_max)
        out[..., 2] = self.channel(values, self.blue_shift, self.blue_max)
        out[..., 3] = 255
        return out

    def to_rgba(self, data: bytes | bytearray | memoryview, width: int, height: int) -> np.ndarray:
        """行主序的原始像素 → RGBA，形状 (height, width, 4)。"""
        needed = width * height * self.bytes_per_pixel
        if len(data) < needed:
            raise ValueError(f"像素数据不足：需要 {needed} 字节，实际 {len(data)}")
        if width <= 0 or height <= 0:
            return np.empty((max(height, 0), max(width, 0), 4), dtype=np.uint8)
        if self.is_bgrx:
            src = np.frombuffer(data, dtype=np.uint8, count=needed, offset=0).reshape(height, width, 4)
            out = src[:, :, [2, 1, 0, 3]]
            out[..., 3] = 255
            return out
        bpp = self.bits_per_pixel
        dtype = {8: "u1", 16: ">u2" if self.big_endian else "<u2", 32: ">u4" if self.big_endian else "<u4"}.get(bpp)
        if dtype is None:
            raise ValueError(f"不支持的像素位深：{bpp}")
        values = np.frombuffer(data, dtype=dtype, count=width * height, offset=0).reshape(height, width)
        if not self.true_colour:
            # 调色色深模式（我们从不主动请求）：退化为灰度显示
            grey = (values.astype(np.uint32) & 0xFF).astype(np.uint8)
            out = np.empty((height, width, 4), dtype=np.uint8)
            out[..., 0] = grey
            out[..., 1] = grey
            out[..., 2] = grey
            out[..., 3] = 255
            return out
        return self.values_to_rgba(values)

    def pixel_bytes_to_rgba(self, raw: bytes) -> np.ndarray:
        """单个像素（按本格式的字节）→ 长度 4 的 RGBA 数组。"""
        return self.to_rgba(bytes(raw), 1, 1)[0, 0]

    def cpixel_bytes_to_rgba(self, raw: bytes) -> np.ndarray:
        """ZRLE 的 CPIXEL 字节 → RGBA。"""
        if not self.uses_cpixel:
            return self.pixel_bytes_to_rgba(raw)
        # 低 3 字节有效：不足的补在高位；高 3 字节有效：不足的补在低位
        padded = (b"\0" + raw) if self.big_endian else (raw + b"\0")
        return self.pixel_bytes_to_rgba(padded)

    def cpixel_value(self, raw: bytes) -> int:
        """ZRLE 的 CPIXEL 字节 → 32 位像素值。"""
        if not self.uses_cpixel:
            return int.from_bytes(raw, "big" if self.big_endian else "little")
        if self.big_endian:
            return int.from_bytes(b"\0" + raw, "big")
        return int.from_bytes(raw + b"\0", "little")


BGRX_32 = PixelFormat(32, 24, 0, 1, 255, 255, 255, 16, 8, 0)
RGB565 = PixelFormat(16, 16, 0, 1, 31, 63, 31, 11, 5, 0)
