"""ZRLE 编码解码。

整个矩形是一段带 4 字节长度前缀的 zlib 数据（连接期间是一条持续的流），
解压后按 64×64 分块，每块一个字节模式：最高位是 RLE 标志，低 7 位是调色板大小。

像素使用 CPIXEL：规范的小端 32bpp/24 位色深格式下只占低 3 个字节（B、G、R）。

解码在一帧里跑几十上百次，是后端最热的一段（整屏 1080p 的更新每帧 500 多个块），
所以这里按「少调函数、少拷贝」来写：矩形一次解压完，之后全靠下标读取；
日常用的 BGRX 格式直接按字节换通道写进帧缓冲；游程块只有几十段游程，按段取颜色再整段复制，
不对每个像素查一次调色板。
"""
from __future__ import annotations

import struct
import zlib

import numpy as np

from .decoders import MAX_COMPRESSED, DecoderState
from .errors import ProtocolError
from .pixelformat import PixelFormat
from .transport import Transport, readexactly

TILE = 64


class _ZrleReader:
    """在整个矩形一次解压出来的字节上按偏移读取。"""

    __slots__ = ("data", "pos")

    def __init__(self, data: bytes) -> None:
        self.data = data
        self.pos = 0

    def next(self) -> int:
        pos = self.pos
        try:
            value = self.data[pos]
        except IndexError:
            raise ProtocolError("ZRLE 数据不完整") from None
        self.pos = pos + 1
        return value

    def read(self, n: int) -> bytes:
        end = self.pos + n
        chunk = self.data[self.pos : end]
        if len(chunk) < n:
            raise ProtocolError("ZRLE 数据不完整")
        self.pos = end
        return chunk

    def window(self, n: int) -> bytes:
        """从当前位置起最多 n 个字节的窗口，不移动位置。后面可能带着下一块的数据，由调用方只用到本块结束为止"""
        return self.data[self.pos : self.pos + n]


def _read_length(window: bytes, pos: int) -> tuple[int, int]:
    """读游程长度（紧跟在索引 / 像素后面）：若干个 255 加一个小于 255 的数，实际长度是它们的和再 +1。返回 (长度, 新位置)"""
    total = 1
    while True:
        try:
            value = window[pos]
        except IndexError:
            raise ProtocolError("ZRLE 数据不完整") from None
        pos += 1
        total += value
        if value != 255:
            return total, pos


def _scan_palette_runs(window: bytes, count: int) -> tuple[list[int], list[int], int]:
    """调色板游程流 → 每段的调色板下标、每段的长度、一共占用的字节数。

    每段是一个下标字节：最高位是 0 表示游程长 1，是 1 表示后面跟着游程长度。
    window 可能带着后面块的数据，凑满 count 个像素就停。
    """
    indexes: list[int] = []
    runs: list[int] = []
    total = 0
    pos = 0
    try:
        while total < count:
            head = window[pos]
            pos += 1
            if head < 0x80:
                run = 1
            else:
                run, pos = _read_length(window, pos)
            indexes.append(head & 0x7F)
            runs.append(run)
            total += run
    except IndexError:
        raise ProtocolError("ZRLE 数据不完整") from None
    if total != count:
        raise ProtocolError("ZRLE 游程长度越界")  # 最后一段超出了这一块
    return indexes, runs, pos


def _scan_plain_runs(window: bytes, cp: int, count: int) -> tuple[list[bytes], list[int], int]:
    """无调色板的游程流 → 每段游程的像素（cp 个字节）、每段的长度、一共占用的字节数"""
    pixels: list[bytes] = []
    runs: list[int] = []
    total = 0
    pos = 0
    try:
        while total < count:
            end = pos + cp
            if end > len(window):
                raise IndexError
            pixels.append(window[pos:end])
            run, pos = _read_length(window, end)
            runs.append(run)
            total += run
    except IndexError:
        raise ProtocolError("ZRLE 数据不完整") from None
    if total != count:
        raise ProtocolError("ZRLE 游程长度越界")
    return pixels, runs, pos


def _rgba_lut(pal_raw: bytes, size: int) -> np.ndarray:
    """调色板（每项 B、G、R 三个字节）→ 每项一行 RGBA 的查找表，形状 (size, 4)"""
    bgr = np.frombuffer(pal_raw, dtype=np.uint8).reshape(size, 3)
    lut = np.empty((size, 4), dtype=np.uint8)
    lut[:, 0] = bgr[:, 2]
    lut[:, 1] = bgr[:, 1]
    lut[:, 2] = bgr[:, 0]
    lut[:, 3] = 255
    return lut


def _palette(pf: PixelFormat, raw: bytes, size: int) -> np.ndarray:
    cp = pf.cpixel_bytes
    return np.array([pf.cpixel_value(raw[i * cp : (i + 1) * cp]) for i in range(size)], dtype=np.uint32)


def _raw_values(pf: PixelFormat, raw: bytes, count: int) -> np.ndarray:
    if not pf.uses_cpixel:
        dtype = (">" if pf.big_endian else "<") + {1: "u1", 2: "u2", 4: "u4"}[pf.bytes_per_pixel]
        return np.frombuffer(raw, dtype=dtype, count=count).astype(np.uint32)
    bytes_ = np.frombuffer(raw, dtype=np.uint8).reshape(count, 3).astype(np.uint32)
    if pf.big_endian:  # 有效位在高 3 字节
        return bytes_[:, 0] << 24 | bytes_[:, 1] << 16 | bytes_[:, 2] << 8
    return bytes_[:, 0] | bytes_[:, 1] << 8 | bytes_[:, 2] << 16


def _packed_indexes(data: bytes, tw: int, th: int, bits: int) -> np.ndarray:
    """调色板模式的打包索引：高位在前，每行从新的字节开始。"""
    if bits == 8:
        return np.frombuffer(data, dtype=np.uint8).reshape(th, tw)
    row_bytes = (tw * bits + 7) // 8
    raw = np.frombuffer(data, dtype=np.uint8).reshape(th, row_bytes)
    bits_arr = np.unpackbits(raw, axis=1)[:, : tw * bits].reshape(th, tw, bits)
    weights = (1 << np.arange(bits - 1, -1, -1)).astype(np.uint8)
    return bits_arr.dot(weights.astype(np.uint16)).astype(np.uint8)


def _write_bgrx(tile: np.ndarray, bgr: np.ndarray) -> None:
    """BGRX 格式的快路径：bgr 是形状 (th, tw, 3) 的 B、G、R 字节，直接换通道写进这一块的 RGBA 帧缓冲。"""
    dst = tile
    dst[..., 0] = bgr[..., 2]
    dst[..., 1] = bgr[..., 1]
    dst[..., 2] = bgr[..., 0]
    dst[..., 3] = 255


async def decode_zrle(t: Transport, x: int, y: int, w: int, h: int, st: DecoderState, fb: np.ndarray) -> str:
    pf = st.pf
    (length,) = struct.unpack(">I", await readexactly(t, 4))
    if length > MAX_COMPRESSED:
        raise ProtocolError("ZRLE 矩形过大")
    comp = await readexactly(t, length)
    if st.zrle is None:
        st.zrle = zlib.decompressobj()
        st.zrle_tail = b""
    # 整个矩形一次解压完，之后全靠下标读取。按需一点一点解压时，每个块、每段游程都要调一次解压器、
    # 切一次缓冲，一帧下来是十几万次小操作
    reader = _ZrleReader(st.zrle.decompress(st.zrle_tail + comp))
    st.zrle_tail = st.zrle.unconsumed_tail
    cp = pf.cpixel_bytes
    # 日常用的格式：CPIXEL 就是 B、G、R 三个字节，不必先拼成 32 位像素值再逐通道移位
    fast = pf.is_bgrx and cp == 3
    solids: dict[bytes, np.ndarray] = {}

    for ty in range(y, y + h, TILE):
        th = min(TILE, y + h - ty)
        for tx in range(x, x + w, TILE):
            tw = min(TILE, x + w - tx)
            count = tw * th
            mode = reader.next()
            pal_size = mode & 127
            tile = fb[ty : ty + th, tx : tx + tw]

            if pal_size == 1:  # 纯色块
                raw = reader.read(cp)
                color = solids.get(raw)
                if color is None:
                    color = np.array([raw[2], raw[1], raw[0], 255], dtype=np.uint8) if fast else pf.cpixel_bytes_to_rgba(raw)
                    solids[raw] = color
                tile[...] = color
                continue

            if pal_size == 0 and not mode & 128:  # 原始像素
                data = reader.read(cp * count)
                if fast:
                    _write_bgrx(tile, np.frombuffer(data, dtype=np.uint8).reshape(th, tw, 3))
                else:
                    tile[...] = pf.values_to_rgba(_raw_values(pf, data, count).reshape(th, tw))
                continue

            if not mode & 128:  # 打包的调色板索引：每个像素一个下标
                pal_raw = reader.read(cp * pal_size)
                bits = 1 if pal_size <= 2 else 2 if pal_size <= 4 else 4 if pal_size <= 16 else 8
                indexes = _packed_indexes(reader.read(((tw * bits + 7) // 8) * th), tw, th, bits)
                if indexes.size and int(indexes.max()) >= pal_size:
                    raise ProtocolError("ZRLE 调色板索引越界")
                if fast:
                    # 查找表当成一列 32 位整数来查：一次 gather 取到整个 RGBA，比按字节取快
                    tile[...] = _rgba_lut(pal_raw, pal_size).view("<u4")[indexes].view(np.uint8).reshape(th, tw, 4)
                else:
                    tile[...] = pf.values_to_rgba(_palette(pf, pal_raw, pal_size)[indexes])
                continue

            # 游程块：只按段取颜色，再整段复制
            pal_raw = reader.read(cp * pal_size)
            if pal_size:
                indexes, runs, used = _scan_palette_runs(reader.window(count), count)
                if max(indexes) >= pal_size:
                    raise ProtocolError("ZRLE 调色板索引越界")
                reader.pos += used
                if fast:
                    colors = _rgba_lut(pal_raw, pal_size).view("<u4")[np.array(indexes, dtype=np.intp)]
                else:
                    colors = _palette(pf, pal_raw, pal_size)[np.array(indexes, dtype=np.intp)]
            else:
                pixels, runs, used = _scan_plain_runs(reader.window((cp + 1) * count), cp, count)
                reader.pos += used
                if fast:
                    raw = np.frombuffer(b"".join(pixels), dtype=np.uint8).reshape(-1, 3)
                    colors = np.empty((len(pixels), 4), dtype=np.uint8)
                    colors[:, 0] = raw[:, 2]
                    colors[:, 1] = raw[:, 1]
                    colors[:, 2] = raw[:, 0]
                    colors[:, 3] = 255
                    colors = colors.view("<u4")
                else:
                    colors = _raw_values(pf, b"".join(pixels), len(pixels))
            expanded = np.repeat(colors, runs, axis=0)
            if fast:
                tile[...] = expanded.view(np.uint8).reshape(th, tw, 4)
            else:
                tile[...] = pf.values_to_rgba(expanded.reshape(th, tw))

    return "zrle"
