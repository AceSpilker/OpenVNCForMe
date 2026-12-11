"""Tight 编码解码。

字节布局（对照 TigerVNC TightDecoder 与 noVNC tight.js）：
  控制字节  低 4 位是 4 条 zlib 流各自的复位标志；高半字节 0x08 = 纯色填充，0x09 = JPEG，
            其余为基本压缩：0x04 表示随后跟一字节滤镜号（0 拷贝 / 1 调色板 / 2 渐变），低 2 位是流号
  填充像素与调色板明文传输；像素数据不足 12 字节时明文，否则带「紧凑长度」前缀后走 zlib
  紧凑长度  每字节低 7 位有效、最高位为 1 表示后面还有，最多 3 字节
"""
from __future__ import annotations

import io
import zlib

import numpy as np
from PIL import Image

from .decoders import MAX_COMPRESSED, DecoderState, inflate_exact
from .errors import ProtocolError
from .pixelformat import PixelFormat
from .transport import Transport, readexactly

TIGHT_MIN_TO_COMPRESS = 12
TIGHT_MAX_WIDTH = 2048


async def _read_compact(t: Transport) -> int:
    b = (await readexactly(t, 1))[0]
    value = b & 0x7F
    if b & 0x80:
        b = (await readexactly(t, 1))[0]
        value |= (b & 0x7F) << 7
        if b & 0x80:
            value |= (await readexactly(t, 1))[0] << 14
    return value


def _rgb_to_rgba(raw: bytes) -> np.ndarray:
    """Tight 的 RGB 三字节像素序列 → RGBA，形状 (像素数, 4)。"""
    src = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3)
    out = np.empty((len(src), 4), dtype=np.uint8)
    out[:, :3] = src
    out[:, 3] = 255
    return out


def _to_rgb(data: bytes, w: int, h: int, pf: PixelFormat) -> np.ndarray:
    if pf.is888:
        return np.frombuffer(data, dtype=np.uint8).reshape(h, w, 3)
    return np.ascontiguousarray(pf.to_rgba(data, w, h)[..., :3])


def _gradient(src: np.ndarray) -> np.ndarray:
    """渐变滤镜：真实值 = 数据 + 预测值。

    第一行的预测值是左邻像素（最左为 0）；其余行是 左 + 上 - 左上，截断到 0..255。
    预测同时依赖左边和上一行，是二维因果递推，不能按行或按列整体向量化；
    但同一条反对角线（x+y 相同）上的像素互不依赖，所以按反对角线逐条推进。
    行主序展平后，一条反对角线上的下标是等差的（步长 w-1），可以用切片视图直接读写。
    """
    h, w = src.shape[:2]
    if w == 1:
        # 只有一列：预测值就是正上方像素，累加即可
        return (np.cumsum(src, axis=0, dtype=np.int32) & 0xFF).astype(np.uint8)
    data_flat = np.ascontiguousarray(src).reshape(h * w, 3)
    out = np.empty((h * w, 3), dtype=np.int32)
    step = w - 1
    for k in range(w + h - 1):
        first_row = max(0, k - w + 1)
        last_row = min(h - 1, k)
        start = first_row * step + k
        stop = last_row * step + k + 1
        target = out[start:stop:step]  # 本反对角线，形状 (n, 3) 的可写视图
        n = target.shape[0]
        if k == 0:
            target[...] = data_flat[start : start + 1]
            continue
        # 最右下角的元素若 x == 0 就没有左邻；第一行（first_row == 0）的首元素没有上邻
        has_left = n - (1 if k <= h - 1 else 0)
        has_upper_from = 1 if first_row == 0 else 0
        shift1 = 1 if k >= w else 0
        shift2 = min(first_row, 2)

        est = np.zeros((n, 3), dtype=np.int32)
        p0 = max(0, k - w) * step + (k - 1)
        p1 = min(h - 1, k - 1) * step + (k - 1)
        prev = out[p0 : p1 + 1 : step]  # 上一条反对角线：含左邻和上邻
        if has_left > 0:
            est[:has_left] += prev[shift1 : shift1 + has_left]
        if n > has_upper_from:
            lo = has_upper_from + shift1 - 1
            est[has_upper_from:] += prev[lo : lo + n - has_upper_from]
        if has_left > has_upper_from:
            q0 = max(0, k - w - 1) * step + (k - 2)
            q1 = min(h - 1, k - 2) * step + (k - 2)
            prev2 = out[q0 : q1 + 1 : step]  # 上上条反对角线：含左上邻
            lo = has_upper_from - 1 + shift2
            est[has_upper_from:has_left] -= prev2[lo : lo + has_left - has_upper_from]
        np.clip(est, 0, 255, out=est)
        target[...] = (data_flat[start:stop:step] + est) & 0xFF
    return out.astype(np.uint8).reshape(h, w, 3)


def _unpack_indexes(data: bytes, w: int, h: int, bits: int) -> np.ndarray:
    """调色板索引：高位在前，每行从新的字节开始。"""
    if bits == 8:
        return np.frombuffer(data, dtype=np.uint8).reshape(h, w)
    row_bytes = (w + 7) // 8
    raw = np.frombuffer(data, dtype=np.uint8).reshape(h, row_bytes)
    return np.unpackbits(raw, axis=1)[:, :w]


def _decode_jpeg(data: bytes, w: int, h: int) -> np.ndarray:
    try:
        img = Image.open(io.BytesIO(data))
        img.draft("RGB", (w, h))  # 让解码器直接按目标尺寸降采样
        img = img.convert("RGB")
        if img.size != (w, h):
            img = img.resize((w, h), Image.Resampling.BILINEAR)
        out = np.empty((h, w, 4), dtype=np.uint8)
        out[..., :3] = np.asarray(img, dtype=np.uint8)
        out[..., 3] = 255
        return out
    except Exception as exc:  # noqa: BLE001 - Pillow 的异常类型很多，统一归为协议错误
        raise ProtocolError(f"JPEG 解码失败：{exc}") from exc


async def decode_tight(t: Transport, x: int, y: int, w: int, h: int, st: DecoderState, fb: np.ndarray) -> str:
    pf = st.pf
    ctl = (await readexactly(t, 1))[0]
    for i in range(4):
        if ctl & (1 << i):
            st.tight[i] = None
            st.tight_tail[i] = b""
    kind = ctl >> 4

    if kind == 0x08:  # 纯色填充
        pixel = await readexactly(t, 3 if pf.is888 else pf.bytes_per_pixel)
        rgba = _rgb_to_rgba(pixel)[0] if pf.is888 else pf.pixel_bytes_to_rgba(pixel)
        fb[y : y + h, x : x + w] = rgba
        return "tight"

    if kind == 0x09:  # JPEG
        length = await _read_compact(t)
        if length > MAX_COMPRESSED:
            raise ProtocolError("Tight JPEG 矩形过大")
        data = await readexactly(t, length)
        fb[y : y + h, x : x + w] = _decode_jpeg(data, w, h)
        return "tight-jpeg"

    if kind > 0x09:
        raise ProtocolError(f"非法的 Tight 子编码：0x{kind:02x}")
    if w > TIGHT_MAX_WIDTH:
        raise ProtocolError("Tight 矩形过宽")

    palette: np.ndarray | None = None
    gradient = False
    if kind & 0x04:
        filt = (await readexactly(t, 1))[0]
        if filt == 1:
            pal_size = (await readexactly(t, 1))[0] + 1
            pal_raw = await readexactly(t, pal_size * (3 if pf.is888 else pf.bytes_per_pixel))
            palette = _rgb_to_rgba(pal_raw).reshape(pal_size, 4) if pf.is888 else pf.to_rgba(pal_raw, pal_size, 1)
        elif filt == 2:
            gradient = True
        elif filt != 0:
            raise ProtocolError(f"非法的 Tight 滤镜：{filt}")

    if palette is not None:
        row = (w + 7) // 8 if len(palette) <= 2 else w
    else:
        row = w * (3 if pf.is888 else pf.bytes_per_pixel)
    size = h * row
    if size == 0:
        return "tight"

    if size < TIGHT_MIN_TO_COMPRESS:
        data = await readexactly(t, size)
    else:
        length = await _read_compact(t)
        if length > MAX_COMPRESSED:
            raise ProtocolError("Tight 矩形过大")
        comp = await readexactly(t, length)
        sid = kind & 0x03
        if st.tight[sid] is None:
            st.tight[sid] = zlib.decompressobj()
            st.tight_tail[sid] = b""
        data = inflate_exact(st.tight[sid], st.tight_tail[sid], comp, size, "Tight")
        st.tight_tail[sid] = st.tight[sid].unconsumed_tail  # type: ignore[union-attr]

    if palette is not None:
        indexes = _unpack_indexes(data, w, h, 1 if len(palette) <= 2 else 8)
        if indexes.size and int(indexes.max()) >= len(palette):
            raise ProtocolError("Tight 调色板索引越界")
        tile = palette[indexes]
    else:
        rgb = _to_rgb(data, w, h, pf)
        if gradient:
            rgb = _gradient(rgb)
        tile = np.empty((h, w, 4), dtype=np.uint8)
        tile[..., :3] = rgb
        tile[..., 3] = 255
    fb[y : y + h, x : x + w] = tile
    return "tight"
