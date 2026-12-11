"""解码器单元测试：Raw / CopyRect / RRE / CoRRE / Hextile / Zlib。

Tight 与 ZRLE 分别在 test_tight.py、test_zrle.py。线格式数据由 tests/helpers.py 里的
朴素编码器构造，期望图像独立给出。
"""
from __future__ import annotations

import struct
import zlib

import numpy as np
import pytest

import helpers as H
from app.rfb import const as C
from app.rfb.decoders import DecoderState, decode_rect
from app.rfb.errors import ProtocolError
from app.rfb.pixelformat import BGRX_32, RGB565

# 故意不取 16 的整数倍，覆盖 Hextile 的边缘小瓦片
W, HT = 70, 50


def blank(w: int = W, h: int = HT) -> np.ndarray:
    return np.zeros((h, w, 4), dtype=np.uint8)


def solid(color, w: int, h: int) -> np.ndarray:
    img = np.empty((h, w, 4), dtype=np.uint8)
    img[..., :3] = color
    img[..., 3] = 255
    return img


# ---------------- Raw ----------------


async def test_raw_bgrx():
    rng = np.random.default_rng(1)
    img = H.random_image(rng, 20, 12)
    fb = blank()
    name, _ = await H.decode(C.ENCODING_RAW, H.bgrx(img), fb=fb, rect=(5, 3, 20, 12))
    assert name == "raw"
    assert np.array_equal(fb[3:15, 5:25], img)
    assert not fb[:3].any() and not fb[15:].any()


async def test_raw_rgb565():
    rng = np.random.default_rng(2)
    values = rng.integers(0, 2**16, (10, 30)).astype("<u2")
    fb = blank()
    name, _ = await H.decode(C.ENCODING_RAW, values.tobytes(), fb=fb, rect=(0, 0, 30, 10), pf=RGB565)
    assert name == "raw"
    assert np.array_equal(fb[:10, :30], RGB565.to_rgba(values.tobytes(), 30, 10))
    # 565 的最大值必须映射到 255、0 映射到 0
    white = RGB565.to_rgba(np.array([[0xFFFF, 0]], dtype="<u2").tobytes(), 2, 1)
    assert white[0, 0].tolist() == [255, 255, 255, 255]


async def test_raw_truncated_raises():
    with pytest.raises(Exception):
        await H.decode(C.ENCODING_RAW, b"\x01\x02\x03", fb=blank(), rect=(0, 0, 10, 10))


# ---------------- CopyRect ----------------


async def test_copyrect():
    rng = np.random.default_rng(3)
    img = H.random_image(rng, W, HT)
    fb = img.copy()
    payload = struct.pack(">HH", 5, 6)
    name, _ = await H.decode(C.ENCODING_COPYRECT, payload, fb=fb, rect=(40, 30, 12, 8))
    expected = img.copy()
    expected[30:38, 40:52] = img[6:14, 5:17]
    assert name == "copyrect"
    assert np.array_equal(fb, expected)


async def test_copyrect_overlapping_uses_snapshot():
    """源区域与目标区域重叠时，必须按移动前的快照拷贝。"""
    img = np.arange(W * HT, dtype=np.uint32).reshape(HT, W, 1).repeat(4, axis=2).astype(np.uint8)
    fb = img.copy()
    await H.decode(C.ENCODING_COPYRECT, struct.pack(">HH", 0, 0), fb=fb, rect=(3, 0, 20, 1))
    assert np.array_equal(fb[0, 3:23], img[0, 0:20])


async def test_copyrect_out_of_bounds_raises():
    with pytest.raises(ProtocolError):
        await H.decode(C.ENCODING_COPYRECT, struct.pack(">HH", 60, 0), fb=blank(), rect=(0, 0, 12, 8))


# ---------------- RRE / CoRRE ----------------


@pytest.mark.parametrize("encoding", [C.ENCODING_RRE, C.ENCODING_CORRE], ids=["rre", "corre"])
async def test_rre_and_corre(encoding: int):
    subrects = [(2, 3, 8, 5, (10, 20, 30)), (20, 12, 15, 7, (200, 100, 50))]
    bg = (7, 8, 9)
    expected = solid(bg, 40, 20)
    for sx, sy, sw, sh, color in subrects:
        expected[sy : sy + sh, sx : sx + sw] = np.append(np.array(color, dtype=np.uint8), 255)
    pack = struct.Struct(">HHHH") if encoding == C.ENCODING_RRE else struct.Struct("BBBB")
    payload = struct.pack(">I", len(subrects)) + H.bgrx(solid(bg, 1, 1))
    for sx, sy, sw, sh, color in subrects:
        payload += H.bgrx(solid(color, 1, 1)) + pack.pack(sx, sy, sw, sh)
    fb = blank()
    name, _ = await H.decode(encoding, payload, fb=fb, rect=(0, 0, 40, 20))
    assert name == ("rre" if encoding == C.ENCODING_RRE else "corre")
    assert np.array_equal(fb[:20, :40], expected)


async def test_rre_subrect_out_of_bounds_raises():
    payload = struct.pack(">I", 1) + b"\x00\x00\x00\x00" + b"\x01\x02\x03\x00" + struct.pack(">HHHH", 30, 0, 20, 5)
    with pytest.raises(ProtocolError):
        await H.decode(C.ENCODING_RRE, payload, fb=blank(), rect=(0, 0, 40, 20))


# ---------------- Hextile ----------------


def hextile_raw(img: np.ndarray) -> bytes:
    h, w = img.shape[:2]
    payload = bytearray()
    for ty in range(0, h, 16):
        th = min(16, h - ty)
        for tx in range(0, w, 16):
            tw = min(16, w - tx)
            payload += b"\x01" + H.bgrx(img[ty : ty + th, tx : tx + tw])
    return bytes(payload)


def wire(p: np.ndarray) -> bytes:
    """RGBA 像素 → 线上的 BGRX 字节。"""
    return bytes([p[2], p[1], p[0], 0])


def hextile_fg_boxes(img: np.ndarray, coloured: bool) -> bytes:
    """每个瓦片：背景 + 若干 1 像素高的同色横条；未着色模式用前景色，着色模式每条带自己的颜色。"""
    h, w = img.shape[:2]
    payload = bytearray()
    for ty in range(0, h, 16):
        th = min(16, h - ty)
        for tx in range(0, w, 16):
            tw = min(16, w - tx)
            bg = img[ty, tx]
            # 找出瓦片内与背景不同的像素，按行合并成若干 1 像素高的矩形
            box = (img[ty : ty + th, tx : tx + tw] != bg).any(axis=2)
            rects = []
            for yy in range(th):
                xx = 0
                while xx < tw:
                    if box[yy, xx]:
                        x2 = xx
                        run_color = img[ty + yy, tx + xx]
                        while x2 < tw and box[yy, x2] and np.array_equal(img[ty + yy, tx + x2], run_color):
                            x2 += 1
                        rects.append((xx, yy, x2 - xx, 1, img[ty + yy, tx + xx]))
                        xx = x2
                    else:
                        xx += 1
            if not rects:
                payload += b"\x02" + wire(bg)
                continue
            flags = 0x02 | 0x08 | (0x10 if coloured else 0x04)
            payload += bytes([flags]) + wire(bg)
            if not coloured:
                payload += wire(rects[0][4])  # 前景色
                rects = [(x, y, bw, bh, rects[0][4]) for x, y, bw, bh, _ in rects]
            payload += bytes([len(rects)])
            for sx, sy, sw, sh, color in rects:
                if coloured:
                    payload += wire(color)
                payload += bytes([(sx << 4) | sy, ((sw - 1) << 4) | (sh - 1)])
    return bytes(payload)


async def test_hextile_raw_and_offsets():
    rng = np.random.default_rng(4)
    img = H.random_image(rng, W, HT)
    fb = blank()
    name, _ = await H.decode(C.ENCODING_HEXTILE, hextile_raw(img), fb=fb, rect=(0, 0, W, HT))
    assert name == "hextile"
    assert np.array_equal(fb, img)


async def test_hextile_subrects_uncoloured():
    bg, fg = (12, 34, 56), (210, 200, 190)
    img = solid(bg, W, HT)
    img[7:20, 9:30] = np.append(np.array(fg, dtype=np.uint8), 255)  # 横跨多个瓦片的一块区域
    fb = blank()
    await H.decode(C.ENCODING_HEXTILE, hextile_fg_boxes(img, coloured=False), fb=fb, rect=(0, 0, W, HT))
    assert np.array_equal(fb, img)


async def test_hextile_subrects_coloured():
    rng = np.random.default_rng(5)
    # 每个瓦片只有 4 种颜色的棋盘图案，着色子矩形可以完整表达
    colors = np.array([[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]], dtype=np.uint8)
    img = solid((0, 0, 0), W, HT)
    for y in range(0, HT, 2):
        for x in range(0, W, 2):
            img[y : y + 2, x : x + 2] = np.append(colors[(x // 2 + y // 2) % 4], 255)
    fb = blank()
    await H.decode(C.ENCODING_HEXTILE, hextile_fg_boxes(img, coloured=True), fb=fb, rect=(0, 0, W, HT))
    assert np.array_equal(fb, img)


async def test_hextile_blank_tile_reuses_background():
    """未指定背景的空白瓦片沿用上一个瓦片的背景色。"""
    bg = (9, 200, 100)
    payload = b"\x02" + bytes([100, 200, 9, 0])  # 第一个瓦片：纯背景
    payload += b"\x00"  # 第二个瓦片：空白，沿用背景
    fb = blank()
    await H.decode(C.ENCODING_HEXTILE, payload, fb=fb, rect=(0, 0, 32, 16))
    assert np.array_equal(fb[:16, :32], solid(bg, 32, 16))


async def test_hextile_blank_after_raw_is_ignored():
    """紧跟 Raw 瓦片的空白瓦片没有背景色可用（noVNC 的做法是忽略）。"""
    raw_tile = H.random_image(np.random.default_rng(6), 16, 16)
    fb = blank()
    await H.decode(C.ENCODING_HEXTILE, b"\x01" + H.bgrx(raw_tile) + b"\x00", fb=fb, rect=(0, 0, 32, 16))
    assert np.array_equal(fb[:16, :16], raw_tile)
    assert not fb[:16, 16:].any()


async def test_hextile_missing_background_raises():
    # 只有「有子矩形」标志、却从未定义过背景色
    payload = b"\x08\x00"
    with pytest.raises(ProtocolError):
        await H.decode(C.ENCODING_HEXTILE, payload, fb=blank(), rect=(0, 0, 16, 16))


# ---------------- Zlib ----------------


async def test_zlib_single_and_persistent_stream():
    rng = np.random.default_rng(7)
    first = H.random_image(rng, W, HT)
    second = H.random_image(rng, 20, 10)
    comp = zlib.compressobj()
    z1 = comp.compress(H.bgrx(first)) + comp.flush(zlib.Z_SYNC_FLUSH)
    z2 = comp.compress(H.bgrx(second)) + comp.flush(zlib.Z_SYNC_FLUSH)
    fb = blank()
    state = DecoderState(pf=BGRX_32)
    name, state = await H.decode(C.ENCODING_ZLIB, struct.pack(">I", len(z1)) + z1, fb=fb, rect=(0, 0, W, HT), state=state)
    assert name == "zlib" and np.array_equal(fb, first)
    # 第二个矩形继续用同一条流，解码器必须带着上一个矩形没消费完的尾部字节
    await H.decode(C.ENCODING_ZLIB, struct.pack(">I", len(z2)) + z2, fb=fb, rect=(5, 5, 20, 10), state=state)
    expected = first.copy()
    expected[5:15, 5:25] = second
    assert np.array_equal(fb, expected)


# ---------------- 公共行为 ----------------


async def test_rect_bounds_and_empty():
    fb = blank()
    # 全部落在帧缓冲内、面积为 0 的矩形直接忽略
    assert await decode_rect(H.Pipe(b""), C.ENCODING_RAW, 10, 10, 0, 5, fb, DecoderState(pf=BGRX_32)) is None
    for rect in ((60, 0, 20, 10), (0, 45, 10, 10), (-1, 0, 10, 10), (0, 0, W + 1, 1)):
        with pytest.raises(ProtocolError):
            await decode_rect(H.Pipe(b""), C.ENCODING_RAW, *rect, fb, DecoderState(pf=BGRX_32))


async def test_unrequested_encoding_raises():
    with pytest.raises(ProtocolError):
        await decode_rect(H.Pipe(b""), 17, 0, 0, 1, 1, blank(), DecoderState(pf=BGRX_32))


async def test_corrupt_zlib_raises_protocol_error():
    bad = struct.pack(">I", 4) + b"\xff\xff\xff\xff"
    with pytest.raises(ProtocolError):
        await H.decode(C.ENCODING_ZLIB, bad, fb=blank(), rect=(0, 0, 10, 10))
