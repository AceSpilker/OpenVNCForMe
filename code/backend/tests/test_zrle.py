"""ZRLE 解码测试：原始 / 纯色 / 打包调色板 / 游程 / 调色板游程，以及跨矩形的持续流。"""
from __future__ import annotations

import struct

import numpy as np
import pytest

import helpers as H
from app.rfb import const as C
from app.rfb.decoders import DecoderState
from app.rfb.errors import ConnectionClosed, ProtocolError
from app.rfb.pixelformat import BGRX_32, RGB565


def to_rgba(values: np.ndarray) -> np.ndarray:
    return BGRX_32.values_to_rgba(values.astype(np.uint32))


async def test_raw_tile():
    rng = np.random.default_rng(20)
    values = rng.integers(0, 2**24, (12, 20), dtype=np.uint32)
    fb = np.zeros((12, 20, 4), dtype=np.uint8)
    name, _ = await H.decode(C.ENCODING_ZRLE, H.ZrleStream().rect([H.zrle_raw(values)]), fb=fb, rect=(0, 0, 20, 12))
    assert name == "zrle"
    assert np.array_equal(fb, to_rgba(values))


async def test_solid_tile():
    value = H.bgrx_value(201, 102, 3)
    fb = np.zeros((30, 40, 4), dtype=np.uint8)
    await H.decode(C.ENCODING_ZRLE, H.ZrleStream().rect([H.zrle_solid(value)]), fb=fb, rect=(0, 0, 40, 30))
    assert (fb == to_rgba(np.array([[value]], dtype=np.uint32))[0, 0]).all()


@pytest.mark.parametrize("palette_size, bits", [(2, 1), (3, 2), (4, 2), (5, 4), (16, 4), (17, 8), (127, 8)])
async def test_packed_palette(palette_size: int, bits: int):
    """索引位宽由调色板大小决定：≤2 → 1 位，≤4 → 2 位，≤16 → 4 位，其余 8 位。"""
    rng = np.random.default_rng(palette_size)
    palette = rng.integers(0, 2**24, palette_size).astype(np.uint32).tolist()
    # 宽度取 13：不是 8/bits 的整数倍，验证每行从新字节开始
    indexes = rng.integers(0, palette_size, (7, 13)).astype(np.uint8)
    fb = np.zeros((7, 13, 4), dtype=np.uint8)
    await H.decode(C.ENCODING_ZRLE, H.ZrleStream().rect([H.zrle_packed(palette, indexes)]), fb=fb, rect=(0, 0, 13, 7))
    assert np.array_equal(fb, to_rgba(np.array(palette, dtype=np.uint32)[indexes]))


async def test_plain_rle_long_runs():
    v = [H.bgrx_value(r, g, b) for r, g, b in ((1, 2, 3), (4, 5, 6), (7, 8, 9), (10, 11, 12))]
    runs = [(v[0], 300), (v[1], 1), (v[2], 600), (v[3], 299)]
    assert sum(n for _, n in runs) == 40 * 30
    fb = np.zeros((30, 40, 4), dtype=np.uint8)
    await H.decode(C.ENCODING_ZRLE, H.ZrleStream().rect([H.zrle_rle(runs)]), fb=fb, rect=(0, 0, 40, 30))
    expected = np.empty((30, 40), dtype=np.uint32)
    pos = 0
    for value, run in runs:
        expected.reshape(-1)[pos : pos + run] = value
        pos += run
    assert np.array_equal(fb, to_rgba(expected))


async def test_palette_rle():
    palette = [H.bgrx_value(r, g, b) for r, g, b in ((200, 0, 0), (0, 200, 0), (0, 0, 200))]
    runs = [(0, 1), (1, 300), (2, 599), (0, 300)]
    fb = np.zeros((30, 40, 4), dtype=np.uint8)
    await H.decode(C.ENCODING_ZRLE, H.ZrleStream().rect([H.zrle_palette_rle(palette, runs)]), fb=fb, rect=(0, 0, 40, 30))
    expected = np.empty((30, 40), dtype=np.uint32)
    pos = 0
    for index, run in runs:
        expected.reshape(-1)[pos : pos + run] = palette[index]
        pos += run
    assert np.array_equal(fb, to_rgba(expected))


async def test_multiple_tiles_including_partial_edge_tiles():
    """宽 70 = 64 + 6：右侧是不完整的小瓦片，必须逐瓦片独立解码。"""
    rng = np.random.default_rng(21)
    left = rng.integers(0, 2**24, (50, 64), dtype=np.uint32)
    right_value = H.bgrx_value(9, 250, 60)
    tiles = [H.zrle_raw(left), H.zrle_solid(right_value)]
    fb = np.zeros((50, 70, 4), dtype=np.uint8)
    await H.decode(C.ENCODING_ZRLE, H.ZrleStream().rect(tiles), fb=fb, rect=(0, 0, 70, 50))
    expected = np.empty((50, 70), dtype=np.uint32)
    expected[:, :64] = left
    expected[:, 64:] = right_value
    assert np.array_equal(fb, to_rgba(expected))


async def test_stream_persists_across_rects():
    """两个矩形共用一条 zlib 流：第二个矩形带着第一个矩形没消费完的尾部继续解。"""
    stream = H.ZrleStream()
    rng = np.random.default_rng(22)
    first = rng.integers(0, 2**24, (12, 20), dtype=np.uint32)
    second = rng.integers(0, 2**24, (10, 10), dtype=np.uint32)
    fb = np.zeros((30, 40, 4), dtype=np.uint8)
    state = DecoderState(pf=BGRX_32)
    await H.decode(C.ENCODING_ZRLE, stream.rect([H.zrle_raw(first)]), fb=fb, rect=(0, 0, 20, 12), state=state)
    await H.decode(C.ENCODING_ZRLE, stream.rect([H.zrle_raw(second)]), fb=fb, rect=(20, 10, 10, 10), state=state)
    assert np.array_equal(fb[:12, :20], to_rgba(first))
    assert np.array_equal(fb[10:20, 20:30], to_rgba(second))
    assert not fb[20:].any()


async def test_rgb565_uses_full_pixels():
    rng = np.random.default_rng(23)
    values = rng.integers(0, 2**16, (8, 8)).astype(np.uint32)
    fb = np.zeros((8, 8, 4), dtype=np.uint8)
    payload = H.ZrleStream().rect([H.zrle_raw(values, RGB565)])
    await H.decode(C.ENCODING_ZRLE, payload, fb=fb, rect=(0, 0, 8, 8), pf=RGB565)
    assert np.array_equal(fb, RGB565.values_to_rgba(values))


async def test_truncated_data_raises():
    stream = H.ZrleStream()
    payload = stream.rect([H.zrle_solid(12345) + H.zrle_raw(np.zeros((64, 64), dtype=np.uint32))])
    # 把声明的长度改大：数据不够解
    forged = struct.pack(">I", len(payload) - 4 + 100) + payload[4:]
    fb = np.zeros((128, 64, 4), dtype=np.uint8)
    # 流提前结束（Pipe 返回空）或解压数据不足，都算失败
    with pytest.raises((ProtocolError, ConnectionClosed)):
        await H.decode(C.ENCODING_ZRLE, forged, fb=fb, rect=(0, 0, 64, 128))


async def test_palette_index_out_of_range_raises():
    tile = H.zrle_palette_rle([1, 2], [(5, 10)])
    fb = np.zeros((4, 4, 4), dtype=np.uint8)
    with pytest.raises(ProtocolError):
        await H.decode(C.ENCODING_ZRLE, H.ZrleStream().rect([tile]), fb=fb, rect=(0, 0, 4, 4))


async def test_rle_run_exceeds_tile_raises():
    tile = H.zrle_rle([(7, 100)], )
    fb = np.zeros((4, 4, 4), dtype=np.uint8)
    with pytest.raises(ProtocolError):
        await H.decode(C.ENCODING_ZRLE, H.ZrleStream().rect([tile]), fb=fb, rect=(0, 0, 4, 4))


async def test_packed_palette_index_out_of_range_is_protocol_error():
    """调色板只有 3 色，索引却出现 3：数据流已经错位，按协议错误处理，而不是数组越界的内部错误。"""
    palette = [H.bgrx_value(1, 2, 3), H.bgrx_value(4, 5, 6), H.bgrx_value(7, 8, 9)]
    payload = H.ZrleStream().rect([H.zrle_packed(palette, np.array([[0, 1, 2, 3]], dtype=np.uint8))])
    with pytest.raises(ProtocolError, match="调色板索引越界"):
        await H.decode(C.ENCODING_ZRLE, payload, fb=np.zeros((4, 4, 4), dtype=np.uint8), rect=(0, 0, 4, 1))
