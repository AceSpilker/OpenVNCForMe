"""Tight 解码测试：填充、拷贝、调色板、渐变、JPEG、zlib 流的持续性与复位。"""
from __future__ import annotations

import zlib

import numpy as np
import pytest
from PIL import Image

import helpers as H
from app.rfb import const as C
from app.rfb.decoders import DecoderState
from app.rfb.errors import ProtocolError
from app.rfb.pixelformat import BGRX_32, RGB565

W, HT = 70, 50


def blank(w: int = W, h: int = HT) -> np.ndarray:
    return np.zeros((h, w, 4), dtype=np.uint8)


def solid(color, w: int, h: int) -> np.ndarray:
    img = np.empty((h, w, 4), dtype=np.uint8)
    img[..., :3] = color
    img[..., 3] = 255
    return img


async def test_fill():
    fb = blank()
    name, _ = await H.decode(C.ENCODING_TIGHT, H.tight_fill((10, 200, 30)), fb=fb, rect=(3, 2, 20, 10))
    assert name == "tight"
    assert np.array_equal(fb[2:12, 3:23], solid((10, 200, 30), 20, 10))
    assert not fb[:2].any() and not fb[12:].any()


@pytest.mark.parametrize("w, h", [(2, 2, ), (11, 12), (100, 55)])
async def test_copy_covers_all_compact_length_sizes(w, h):
    """12 字节 → 1 字节长度，132 字节 → 2 字节，16500 字节 → 3 字节。"""
    rng = np.random.default_rng(10 + w)
    img = H.random_image(rng, w, h)
    payload = H.tight_copy(H.rgb(img))
    fb = np.zeros((h, w, 4), dtype=np.uint8)
    name, _ = await H.decode(C.ENCODING_TIGHT, payload, fb=fb, rect=(0, 0, w, h))
    assert name == "tight"
    assert np.array_equal(fb, img)


@pytest.mark.parametrize("w, h", [(1, 1), (1, 5), (5, 1), (2, 3), (3, 2), (17, 9), (9, 17), (64, 3), (3, 64), (65, 65)])
def test_gradient_matches_naive_decoder(w: int, h: int):
    """向量化（按反对角线推进）的渐变解码必须与逐像素的朴素实现一致。"""
    from app.rfb.tight import _gradient

    def naive(data: np.ndarray) -> np.ndarray:
        data = data.astype(np.int32)
        out = np.zeros((h, w, 3), np.int32)
        prev_row = np.zeros((w, 3), np.int32)
        for y in range(h):
            left = np.zeros(3, np.int32)
            upperleft = np.zeros(3, np.int32)
            for x in range(w):
                upper = prev_row[x]
                est = np.clip(left + upper - upperleft, 0, 255)
                value = (data[y, x] + est) & 0xFF
                out[y, x] = value
                left = value
                upperleft = upper
            prev_row = out[y]
        return out

    rng = np.random.default_rng(w * 100 + h)
    # 随机噪声 + 大量 0/255 跳变（让预测值频繁越界，覆盖截断分支）
    samples = [
        rng.integers(0, 256, (h, w, 3)).astype(np.uint8),
        np.where(rng.random((h, w, 1)) < 0.5, 255, 0).repeat(3, axis=2).astype(np.uint8),
        np.zeros((h, w, 3), np.uint8),
    ]
    for data in samples:
        assert np.array_equal(_gradient(data.copy()).astype(np.int32), naive(data))


def test_compact_length_encoding():
    assert H.compact_length(0) == b"\x00"
    assert H.compact_length(127) == b"\x7f"
    assert H.compact_length(128) == b"\x80\x01"
    assert H.compact_length(5000) == b"\x88\x27"
    # 第三个字节贡献全部 8 位：0x12 << 14 | 0x27 << 7 | 0x60 = 300000
    assert H.compact_length(300000) == b"\xe0\xa7\x12"


async def test_small_copy_is_uncompressed():
    """数据不足 12 字节时明文传输（1×2 像素 = 6 字节）。"""
    img = solid((1, 2, 3), 1, 2)
    payload = b"\x0f" + H.rgb(img)
    fb = np.zeros((2, 1, 4), dtype=np.uint8)
    await H.decode(C.ENCODING_TIGHT, payload, fb=fb, rect=(0, 0, 1, 2))
    assert np.array_equal(fb, img)


async def test_explicit_copy_filter():
    rng = np.random.default_rng(11)
    img = H.random_image(rng, 40, 20)
    fb = blank()
    await H.decode(C.ENCODING_TIGHT, H.tight_copy(H.rgb(img), explicit=True), fb=fb, rect=(0, 0, 40, 20))
    assert np.array_equal(fb[:20, :40], img)


@pytest.mark.parametrize("w, h", [(8, 1), (30, 20)])
async def test_palette_two_colors_1bit(w: int, h: int):
    """两种颜色用 1 位索引；8×1 时索引数据只有 1 字节（明文），30×20 时走压缩。"""
    colors = [(255, 0, 0), (0, 0, 255)]
    yy, xx = np.mgrid[0:h, 0:w]
    indexes = ((xx + yy) % 2).astype(np.uint8)
    fb = blank()
    payload = H.tight_palette_rect(colors, indexes)
    name, _ = await H.decode(C.ENCODING_TIGHT, payload, fb=fb, rect=(0, 0, w, h))
    assert name == "tight"
    expected = np.array(colors, dtype=np.uint8)[indexes]
    assert np.array_equal(fb[:h, :w, :3], expected)
    assert (fb[:h, :w, 3] == 255).all()


async def test_palette_eight_bit_and_trailing_bits():
    """5 种颜色用 8 位索引；宽度 30 不是 8 的倍数，验证末尾补位。"""
    rng = np.random.default_rng(12)
    palette = [tuple(int(v) for v in c) for c in rng.integers(0, 256, (5, 3))]
    indexes = rng.integers(0, 5, (12, 30)).astype(np.uint8)
    fb = blank()
    await H.decode(C.ENCODING_TIGHT, H.tight_palette_rect(palette, indexes), fb=fb, rect=(0, 0, 30, 12))
    assert np.array_equal(fb[:12, :30, :3], np.array(palette, dtype=np.uint8)[indexes])


async def test_gradient_roundtrip_random():
    rng = np.random.default_rng(13)
    img = H.random_image(rng, 30, 20)
    payload = b"\x4f\x02" + H.deflate(H.gradient_encode(img[..., :3]))
    fb = blank()
    name, _ = await H.decode(C.ENCODING_TIGHT, payload, fb=fb, rect=(0, 0, 30, 20))
    assert name == "tight"
    assert np.array_equal(fb[:20, :30, :3], img[..., :3])


async def test_gradient_known_vector():
    """手算的小例子，钉死渐变滤镜的语义：首行累加（回绕），其余行 左+上-左上（截断）。"""
    data = bytes(
        [
            10, 200, 0,  # (10,200,0)
            20, 100, 0,  # (20,100,0)
            30, 0, 0,  # (30,0,0)
            5, 100, 0,  # (5,100,0)
            5, 100, 0,
            5, 100, 0,
        ]
    )
    assert len(data) == 18
    payload = b"\x4f\x02" + H.deflate(data)
    fb = np.zeros((2, 3, 4), dtype=np.uint8)
    await H.decode(C.ENCODING_TIGHT, payload, fb=fb, rect=(0, 0, 3, 2))
    red = fb[..., 0].tolist()
    green = fb[..., 1].tolist()
    assert red == [[10, 30, 60], [15, 40, 75]]
    assert green == [[200, 44, 44], [44, 100, 200]]
    assert fb[..., 2].tolist() == [[0, 0, 0], [0, 0, 0]]


async def test_streams_persist_without_reset():
    """第一个矩形复位全部 4 条流，后两个矩形不复位，必须接着同一条流解。"""
    rng = np.random.default_rng(14)
    images = [H.random_image(rng, 30, 20), H.random_image(rng, 30, 20), H.random_image(rng, 30, 20)]
    comp = zlib.compressobj()
    blobs = []
    for i, img in enumerate(images):
        z = comp.compress(H.rgb(img)) + comp.flush(zlib.Z_SYNC_FLUSH)
        ctl = 0x0F if i == 0 else 0x00
        blobs.append(bytes([ctl]) + H.compact_length(len(z)) + z)
    fb = blank()
    state = DecoderState(pf=BGRX_32)
    for i, blob in enumerate(blobs):
        await H.decode(C.ENCODING_TIGHT, blob, fb=fb, rect=(i * 10, 0, 30, 20), state=state)
    expected = blank()
    for i, img in enumerate(images):
        expected[0:20, i * 10 : i * 10 + 30] = img
    assert np.array_equal(fb, expected)


async def test_four_streams_interleaved():
    rng = np.random.default_rng(15)
    comps = [zlib.compressobj() for _ in range(4)]
    fb = blank()
    state = DecoderState(pf=BGRX_32)
    expected = blank()
    for i in range(8):
        sid = i % 4
        img = H.random_image(rng, 12, 10)
        z = comps[sid].compress(H.rgb(img)) + comps[sid].flush(zlib.Z_SYNC_FLUSH)
        # 前 4 个矩形各自第一次使用：低 4 位里只复位自己这条流
        ctl = ((1 << sid) if i < 4 else 0x00) | (sid << 4)
        await H.decode(C.ENCODING_TIGHT, bytes([ctl]) + H.compact_length(len(z)) + z, fb=fb, rect=(i * 2, i * 3, 12, 10), state=state)
        expected[i * 3 : i * 3 + 10, i * 2 : i * 2 + 12] = img
    assert np.array_equal(fb, expected)


async def test_jpeg():
    rng = np.random.default_rng(16)
    img = H.random_image(rng, 40, 30)
    data = H.jpeg_bytes(img, quality=70)
    fb = blank()
    name, _ = await H.decode(C.ENCODING_TIGHT, b"\x9f" + H.compact_length(len(data)) + data, fb=fb, rect=(0, 0, 40, 30))
    assert name == "tight-jpeg"
    expected = np.asarray(Image.open(__import__("io").BytesIO(data)).convert("RGB"))
    assert np.array_equal(fb[:30, :40, :3], expected)
    assert (fb[:30, :40, 3] == 255).all()


async def test_rgb565_copy_and_fill():
    """16 位色深下 Tight 的像素就是原始的 2 字节像素。"""
    rng = np.random.default_rng(17)
    values = rng.integers(0, 2**16, (10, 20)).astype("<u2")
    fb = np.zeros((10, 20, 4), dtype=np.uint8)
    await H.decode(C.ENCODING_TIGHT, H.tight_copy(values.tobytes()), fb=fb, rect=(0, 0, 20, 10), pf=RGB565)
    assert np.array_equal(fb, RGB565.to_rgba(values.tobytes(), 20, 10))

    v565 = H.rgb565_value(255, 128, 10)
    fb2 = np.zeros((4, 4, 4), dtype=np.uint8)
    await H.decode(C.ENCODING_TIGHT, b"\x8f" + v565.to_bytes(2, "little"), fb=fb2, rect=(0, 0, 4, 4), pf=RGB565)
    assert (fb2 == RGB565.to_rgba(np.array([[v565]], dtype="<u2").tobytes(), 1, 1)[0, 0]).all()


async def test_illegal_subencoding_raises():
    with pytest.raises(ProtocolError):
        await H.decode(C.ENCODING_TIGHT, b"\xaf", fb=blank(), rect=(0, 0, 4, 4))


async def test_illegal_filter_raises():
    with pytest.raises(ProtocolError):
        await H.decode(C.ENCODING_TIGHT, b"\x4f\x07", fb=blank(), rect=(0, 0, 4, 4))


async def test_truncated_compressed_data_raises():
    good = H.tight_copy(H.rgb(H.random_image(np.random.default_rng(18), 20, 20)))
    with pytest.raises(Exception):
        await H.decode(C.ENCODING_TIGHT, good[: len(good) // 2], fb=blank(), rect=(0, 0, 20, 20))


async def test_palette_index_out_of_range_is_protocol_error():
    """调色板只有 3 色，索引却出现 3：数据流已经错位，按协议错误处理，而不是数组越界的内部错误。"""
    payload = H.tight_palette_rect([(1, 2, 3), (4, 5, 6), (7, 8, 9)], np.array([[0, 1, 2, 3]], dtype=np.uint8))
    with pytest.raises(ProtocolError, match="调色板索引越界"):
        await H.decode(C.ENCODING_TIGHT, payload, fb=blank(), rect=(0, 0, 4, 1))
