"""新 ZRLE 解码器（app/rfb/zrle.py）和改动前的实现（zrle_reference.py，原样保留）对拍。

解码器重写成了「整块解压 + 成批展开」，这种改动最容易在边角上出错的不是速度，而是正确性。
所以用随机数据把几种块类型、各种尺寸（含边缘的小块）、三种像素格式、跨矩形的持续流都覆盖到，
两边解出来必须逐像素一致；坏数据两边都必须报协议错误。
"""
from __future__ import annotations

import numpy as np
import pytest

import helpers as H
import zrle_reference
from app.rfb import const as C
from app.rfb import zrle
from app.rfb.decoders import DecoderState
from app.rfb.errors import ProtocolError
from app.rfb.pixelformat import BGRX_32, RGB565, PixelFormat

FORMATS = {
    # 日常用的格式：CPIXEL 就是 B、G、R 三个字节，走按字节换通道的快路径
    "bgrx": BGRX_32,
    # 「极速省流」档位：完整的 2 字节像素
    "rgb565": RGB565,
    # 同一种颜色布局、大端表示：完整 4 字节像素，走通用路径
    "bgrx-big-endian": PixelFormat(32, 24, 1, 1, 255, 255, 255, 16, 8, 0),
}
MODES = ("solid", "raw", "packed", "rle", "palette-rle")


def random_runs(rng: np.random.Generator, count: int) -> list[int]:
    """凑满 count 个像素的一串游程：大多数很短，夹着 255 / 256 附近的长游程（游程长度编码的进位边界）"""
    choices = [1, 1, 1, 1, 2, 3, 7, 33, 64, 254, 255, 256, 257, 510, 511, 512]
    runs = []
    left = count
    while left:
        run = min(int(rng.choice(choices)), left)
        runs.append(run)
        left -= run
    return runs


def random_tile(rng: np.random.Generator, pf: PixelFormat, tw: int, th: int, mode: str) -> tuple[bytes, np.ndarray]:
    """生成一个块的编码数据和它应该解出来的像素值（形状 th × tw 的 32 位像素值，按这种格式的位宽取值）"""
    count = tw * th
    if mode == "solid":
        value = int(rng.integers(0, 1 << pf.bits_per_pixel))
        return H.zrle_solid(value, pf), np.full((th, tw), value, dtype=np.uint32)
    if mode == "raw":
        values = rng.integers(0, 1 << pf.bits_per_pixel, (th, tw), dtype=np.uint32)
        return H.zrle_raw(values, pf), values
    if mode == "packed":
        size = int(rng.choice([2, 3, 4, 5, 16, 17, 127]))
        palette = [int(v) for v in rng.choice(1 << pf.bits_per_pixel, size, replace=False)]
        indexes = rng.integers(0, size, (th, tw))
        return H.zrle_packed(palette, indexes, pf), np.array(palette, dtype=np.uint32)[indexes]
    runs = random_runs(rng, count)
    if mode == "rle":
        values = [int(v) for v in rng.integers(0, 1 << pf.bits_per_pixel, len(runs))]
        flat = np.repeat(np.array(values, dtype=np.uint32), runs)
        return H.zrle_rle(list(zip(values, runs)), pf), flat.reshape(th, tw)
    size = int(rng.choice([2, 3, 17, 127]))
    palette = [int(v) for v in rng.choice(1 << pf.bits_per_pixel, size, replace=False)]
    indexes = [int(v) for v in rng.integers(0, size, len(runs))]
    flat = np.repeat(np.array(indexes, dtype=np.uint32), runs)
    return H.zrle_palette_rle(palette, list(zip(indexes, runs)), pf), np.array(palette, dtype=np.uint32)[flat].reshape(th, tw)


def random_rect(rng: np.random.Generator, pf: PixelFormat, w: int, h: int) -> tuple[list[bytes], np.ndarray]:
    """一个 w × h 的矩形：按 64×64 分块，每块随机挑一种编码；返回各块的数据和解码后的像素值"""
    tiles: list[bytes] = []
    values = np.zeros((h, w), dtype=np.uint32)
    for ty in range(0, h, 64):
        th = min(64, h - ty)
        for tx in range(0, w, 64):
            tw = min(64, w - tx)
            data, expected = random_tile(rng, pf, tw, th, str(rng.choice(MODES)))
            tiles.append(data)
            values[ty : ty + th, tx : tx + tw] = expected
    return tiles, values


async def decode_both(tiles: list[bytes], x: int, y: int, w: int, h: int, pf: PixelFormat, states=None):
    """同一段数据分别交给新旧解码器，画进放在 (x, y) 处的帧缓冲。返回两份帧缓冲"""
    payload = H.ZrleStream().rect(tiles)
    size = (y + h + 3, x + w + 5, 4)
    old_fb, new_fb = np.zeros(size, dtype=np.uint8), np.zeros(size, dtype=np.uint8)
    old_state, new_state = states or (DecoderState(pf=pf), DecoderState(pf=pf))
    await zrle_reference.decode_zrle(H.Pipe(payload), x, y, w, h, old_state, old_fb)
    await zrle.decode_zrle(H.Pipe(payload), x, y, w, h, new_state, new_fb)
    return old_fb, new_fb


@pytest.mark.parametrize("format_name", sorted(FORMATS))
async def test_random_rects_match_reference(format_name: str):
    """随机矩形：每块随机选编码方式，新旧解码器的结果逐字节一致"""
    pf = FORMATS[format_name]
    rng = np.random.default_rng(hash(format_name) % 1000)
    for _ in range(40):
        w, h = int(rng.integers(1, 150)), int(rng.integers(1, 150))
        tiles, expected = random_rect(rng, pf, w, h)
        x, y = int(rng.integers(0, 4)), int(rng.integers(0, 3))
        old_fb, new_fb = await decode_both(tiles, x, y, w, h, pf)
        assert np.array_equal(new_fb, old_fb), f"{format_name} {w}×{h}: 新旧解码器结果不一致"
        # 解出来的确实是要画的像素（不只是一个解码器抄了另一个的错）
        assert np.array_equal(new_fb[y : y + h, x : x + w], pf.values_to_rgba(expected))


@pytest.mark.parametrize("mode", MODES)
async def test_every_mode_at_tile_edges(mode: str):
    """每个块类型单独过一遍，尺寸覆盖 1×1 到 64×64 以及刚好跨过 64 的边角"""
    rng = np.random.default_rng(7)
    for w, h in ((1, 1), (1, 64), (64, 1), (63, 63), (64, 64), (65, 65), (129, 3), (3, 129), (70, 70)):
        values = np.zeros((h, w), dtype=np.uint32)
        tiles = []
        for ty in range(0, h, 64):
            th = min(64, h - ty)
            for tx in range(0, w, 64):
                tw = min(64, w - tx)
                data, expected = random_tile(rng, BGRX_32, tw, th, mode)
                tiles.append(data)
                values[ty : ty + th, tx : tx + tw] = expected
        old_fb, new_fb = await decode_both(tiles, 0, 0, w, h, BGRX_32)
        assert np.array_equal(new_fb, old_fb), f"{mode} {w}×{h}"
        assert np.array_equal(new_fb[:h, :w], BGRX_32.values_to_rgba(values))


async def test_long_runs_at_encoding_boundaries():
    """游程长度是「若干个 255 加一个余数」：255、256、257、510、511、512 这些进位边界两边的长度都要对"""
    for first in (254, 255, 256, 257, 509, 510, 511, 512):
        total = 64 * 64
        values = [0x112233, 0x445566, 0x778899]
        plain = [(values[0], first), (values[1], total - first - 1), (values[2], 1)]
        palette = [(0, first), (1, total - first - 1), (2, 1)]
        tiles = [H.zrle_rle(plain), H.zrle_palette_rle(values, palette)]
        old_fb, new_fb = await decode_both(tiles, 0, 0, 64, 128, BGRX_32)
        assert np.array_equal(new_fb, old_fb), f"游程 {first}"
        flat_plain = np.repeat(np.array(values, dtype=np.uint32), [first, total - first - 1, 1]).reshape(64, 64)
        flat_palette = np.array(values, dtype=np.uint32)[np.repeat([0, 1, 2], [first, total - first - 1, 1])].reshape(64, 64)
        expected = np.concatenate([BGRX_32.values_to_rgba(flat_plain), BGRX_32.values_to_rgba(flat_palette)], axis=0)
        assert np.array_equal(new_fb[:128, :64], expected)


async def test_stream_continues_across_rects():
    """ZRLE 在连接期间是一条持续的 zlib 流：多个矩形共用解压状态，新旧解码器各自跟到底，结果一致"""
    rng = np.random.default_rng(11)
    old_state, new_state = DecoderState(pf=BGRX_32), DecoderState(pf=BGRX_32)
    stream = H.ZrleStream()
    old_fb = np.full((200, 260, 4), 9, dtype=np.uint8)
    new_fb = old_fb.copy()
    for _ in range(12):
        w, h = int(rng.integers(1, 130)), int(rng.integers(1, 90))
        tiles, _ = random_rect(rng, BGRX_32, w, h)
        x, y = int(rng.integers(0, 260 - w)), int(rng.integers(0, 200 - h))
        payload = stream.rect(tiles)
        await zrle_reference.decode_zrle(H.Pipe(payload), x, y, w, h, old_state, old_fb)
        await zrle.decode_zrle(H.Pipe(payload), x, y, w, h, new_state, new_fb)
        assert np.array_equal(new_fb, old_fb)


def bad_payloads() -> dict[str, list[bytes]]:
    total = 8 * 8
    values = [0x010203, 0x040506]
    return {
        # 游程加起来超出了这一块
        "游程超出": [H.zrle_palette_rle(values, [(0, total - 1), (1, 3)])],
        # 游程没凑满这一块，数据就没了
        "游程没凑满": [H.zrle_palette_rle(values, [(0, total - 5), (1, 2)])],
        "无调色板游程超出": [H.zrle_rle([(values[0], total - 1), (values[1], 3)])],
        "调色板下标越界": [H.zrle_palette_rle(values, [(5, total)])],
        # 调色板 5 种颜色时索引是 4 位：下标 7 放得下，但超出了调色板
        "打包下标越界": [H.zrle_packed(values + [0x070809, 0x0A0B0C, 0x0D0E0F], np.full((8, 8), 7, dtype=np.uint8))],
        # 原始像素的数据不够
        "原始像素被截断": [b"\x00" + b"\x01\x02\x03" * (total - 1)],
        # 块头之后什么都没有
        "只有块头": [b"\x82\x01\x02\x03\x04\x05\x06"],
    }


@pytest.mark.parametrize("name", sorted(bad_payloads()))
async def test_broken_streams_are_rejected(name: str):
    """坏数据：新旧解码器都报协议错误（绝不带着错位的数据继续解下去）"""
    tiles = bad_payloads()[name]
    payload = H.ZrleStream().rect(tiles)
    fb = np.zeros((8, 8, 4), dtype=np.uint8)
    with pytest.raises(ProtocolError):
        await zrle_reference.decode_zrle(H.Pipe(payload), 0, 0, 8, 8, DecoderState(pf=BGRX_32), fb)
    with pytest.raises(ProtocolError):
        await zrle.decode_zrle(H.Pipe(payload), 0, 0, 8, 8, DecoderState(pf=BGRX_32), fb)


async def test_solid_color_is_written_to_whole_tile_only():
    """纯色块只改自己这一块：旁边的像素不能被带掉（快路径直接往帧缓冲的切片里写，要确认切片范围）"""
    payload = H.ZrleStream().rect([H.zrle_solid(0xA1B2C3)])
    fb = np.zeros((70, 70, 4), dtype=np.uint8)
    fb[:] = 7
    await zrle.decode_zrle(H.Pipe(payload), 3, 5, 64, 64, DecoderState(pf=BGRX_32), fb)
    # BGRX 里 0xA1B2C3 是 R=A1、G=B2、B=C3
    assert (fb[5:69, 3:67] == np.array([0xA1, 0xB2, 0xC3, 255], dtype=np.uint8)).all()
    outside = fb.copy()
    outside[5:69, 3:67] = 7
    assert (outside == 7).all()
