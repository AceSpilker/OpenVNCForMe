# 改动前的 ZRLE 解码器，原样留作对照（只给 test_zrle_differential.py 对拍用，不参与运行）。
# 
# app/rfb/zrle.py 重写成「整块解压 + 成批展开」之后，这份逐字节读取的旧实现不再被应用使用。
# 保留它是因为对拍需要一份和实现思路完全无关的参照：随机数据两边解出来逐像素一致，才敢说新实现没有错。
# 除了把相对导入改成绝对导入，这里不要改任何逻辑。
"""ZRLE 编码解码。

整个矩形是一段带 4 字节长度前缀的 zlib 数据（连接期间是一条持续的流），
解压后按 64×64 分块，每块一个字节模式：最高位是 RLE 标志，低 7 位是调色板大小。

像素使用 CPIXEL：规范的小端 32bpp/24 位色深格式下只占低 3 个字节（B、G、R）。
"""
from __future__ import annotations

import struct
import zlib

import numpy as np

from app.rfb.decoders import MAX_COMPRESSED, DecoderState
from app.rfb.errors import ProtocolError
from app.rfb.pixelformat import PixelFormat
from app.rfb.transport import Transport, readexactly

TILE = 64


class _ZrleReader:
    """在持续的 deflate 流上按需读取解压后的字节。"""

    def __init__(self, decomp: zlib.decompressobj, comp: bytes) -> None:
        self._decomp = decomp
        self._buf = b""
        self._comp = comp

    def read(self, n: int) -> bytes:
        buf = self._buf
        while len(buf) < n:
            if not self._comp:
                raise ProtocolError("ZRLE 数据不完整")
            buf += self._decomp.decompress(self._comp, n - len(buf))
            self._comp = self._decomp.unconsumed_tail
        self._buf = buf[n:]
        return buf[:n]

    def run_length(self) -> int:
        """RLE 长度：逐字节累加，直到读到不等于 255 的字节，再 +1。"""
        total = 1
        while True:
            b = self.read(1)[0]
            total += b
            if b != 255:
                return total
            if total > TILE * TILE:
                raise ProtocolError("ZRLE 游程长度越界")

    @property
    def remaining(self) -> bytes:
        """本矩形没消费完的压缩字节，下一个矩形继续用。"""
        return self._comp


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


async def decode_zrle(t: Transport, x: int, y: int, w: int, h: int, st: DecoderState, fb: np.ndarray) -> str:
    pf = st.pf
    (length,) = struct.unpack(">I", await readexactly(t, 4))
    if length > MAX_COMPRESSED:
        raise ProtocolError("ZRLE 矩形过大")
    comp = await readexactly(t, length)
    if st.zrle is None:
        st.zrle = zlib.decompressobj()
        st.zrle_tail = b""
    reader = _ZrleReader(st.zrle, st.zrle_tail + comp)
    cp = pf.cpixel_bytes

    for ty in range(y, y + h, TILE):
        th = min(TILE, y + h - ty)
        for tx in range(x, x + w, TILE):
            tw = min(TILE, x + w - tx)
            mode = reader.read(1)[0]
            rle = bool(mode & 128)
            pal_size = mode & 127
            pal_raw = reader.read(cp * pal_size)
            if pal_size == 1:  # 纯色瓦片
                fb[ty : ty + th, tx : tx + tw] = pf.cpixel_bytes_to_rgba(pal_raw)
                continue

            count = tw * th
            if not rle and pal_size == 0:  # 原始像素
                tile = pf.values_to_rgba(_raw_values(pf, reader.read(cp * count), count).reshape(th, tw))
            elif not rle:  # 打包的调色板索引
                bits = 1 if pal_size <= 2 else 2 if pal_size <= 4 else 4 if pal_size <= 16 else 8
                row_bytes = (tw * bits + 7) // 8
                indexes = _packed_indexes(reader.read(row_bytes * th), tw, th, bits)
                if indexes.size and int(indexes.max()) >= pal_size:
                    raise ProtocolError("ZRLE 调色板索引越界")
                tile = pf.values_to_rgba(_palette(pf, pal_raw, pal_size)[indexes])
            else:  # 游程
                values = np.empty(count, dtype=np.uint32)
                pos = 0
                palette = _palette(pf, pal_raw, pal_size) if pal_size else None
                while pos < count:
                    if palette is None:
                        value = pf.cpixel_value(reader.read(cp))
                        run = reader.run_length()
                    else:
                        b = reader.read(1)[0]
                        run = reader.run_length() if b & 128 else 1
                        index = b & 127
                        if index >= pal_size:
                            raise ProtocolError("ZRLE 调色板索引越界")
                        value = palette[index]
                    if pos + run > count:
                        raise ProtocolError("ZRLE 游程长度越界")
                    values[pos : pos + run] = value
                    pos += run
                tile = pf.values_to_rgba(values.reshape(th, tw))
            fb[ty : ty + th, tx : tx + tw] = tile

    st.zrle_tail = reader.remaining
    return "zrle"
