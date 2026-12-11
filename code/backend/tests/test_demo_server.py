"""演示服务端（tools/demo_server.py）自测。

用真实的 RfbClient 通过 TCP 连上演示服务端：每种编码下画面都要逐像素还原，
键鼠、剪贴板、改分辨率、切换画质都要走通。这个服务端同时也是端到端联调用的假主机。
"""
from __future__ import annotations

import asyncio
import struct

import numpy as np
import pytest

from app.rfb import const as C
from app.rfb.auth import AuthOptions
from app.rfb.client import Clipboard, FormatChanged, ResizeResult, RfbClient, Update
from app.rfb.errors import AuthFailed, PasswordRequired
from app.rfb.pixelformat import RGB565
from app.rfb.transport import open_tcp
from test_client import Runner
from tools.demo_server import DemoDesktop, DemoVncServer, main

W, H = 640, 400
BIG = (800, 500)
ENCODINGS = ["zrle", "tight", "zlib", "hextile", "raw"]


def code(encoding: str) -> int:
    return {"zrle": C.ENCODING_ZRLE, "tight": C.ENCODING_TIGHT, "zlib": C.ENCODING_ZLIB, "hextile": C.ENCODING_HEXTILE, "raw": C.ENCODING_RAW}[encoding]


async def connect(server: DemoVncServer, encoding: str = "auto", **auth: str) -> RfbClient:
    auth.setdefault("mode", "none")
    client = RfbClient(
        await open_tcp("127.0.0.1", server.port), auth=AuthOptions(server_hostname="127.0.0.1", **auth), encoding=encoding
    )
    try:
        await client.connect()
    except BaseException:
        await client.close()
        raise
    return client


def assert_same_frame(client: RfbClient, server: DemoVncServer) -> None:
    """客户端帧缓冲要与服务端刚渲染的那一帧逐像素一致。"""
    rendered = server.desktop._previous
    assert rendered is not None and client.fb.shape == rendered.shape
    assert np.array_equal(client.fb, rendered)


@pytest.mark.parametrize("encoding", ENCODINGS)
async def test_demo_server_roundtrip(encoding: str):
    server = DemoVncServer(width=W, height=H, encoding=code(encoding), fps=200)
    await server.start()
    client = await connect(server, encoding)
    try:
        runner = Runner(client).start()

        # 首帧：全量、逐像素一致，并声明了支持动态改分辨率
        (first,) = await runner.wait_for(Update)
        assert first.rects == [(0, 0, W, H)] and first.encodings == {encoding: 1} and first.resized is False
        assert client.extended_desktop_size is True and client.desktop_name == "OpenVNCForMe Demo"
        assert_same_frame(client, server)

        # 键鼠：服务端画面跟着变；动画桌面每帧都在变，矩形可能很大甚至整帧，但帧缓冲必须始终一致
        await client.key_event(0x41, True)
        await client.key_event(0x41, False)
        await client.pointer_event(1, 123, 77)
        await client.request_update()
        second = (await runner.wait_for(Update, 2))[-1]
        assert not second.resized
        assert second.rects and all(0 <= x and x + w <= W and y + h <= H for x, y, w, h in second.rects)
        assert server.desktop.pointer == (123, 77) and server.desktop.keys[-2:] == [(0x41, True), (0x41, False)]
        assert_same_frame(client, server)

        # 每个请求都要有回应（动画桌面每帧都在变）
        await client.request_update()
        await runner.wait_for(Update, 3)
        assert_same_frame(client, server)

        # 剪贴板：服务端把内容画到桌面上，并回敬一条 ServerCutText
        await client.send_clipboard("hello demo".encode())
        await client.request_update()
        await runner.wait_for(Update, 4)
        (echo,) = await runner.wait_for(Clipboard)
        assert echo.data.decode("gbk") == "收到：hello demo"
        assert server.desktop.cut_text == "hello demo"
        assert_same_frame(client, server)

        # 改分辨率：成功有回执，随后是整帧新画面；超出范围被拒绝
        await client.resize_desktop(*BIG)
        (done,) = await runner.wait_for(ResizeResult)
        assert (done.width, done.height, done.status) == (*BIG, 0)
        resized = (await runner.wait_for(Update, 5))[-1]
        assert resized.resized and resized.rects == [(0, 0, *BIG)] and (client.width, client.height) == BIG
        assert_same_frame(client, server)

        await client.resize_desktop(100, 100)
        (rejected,) = (await runner.wait_for(ResizeResult, 2))[-1:]
        # 被拒绝时矩形头里是服务端当前的分辨率（与 TigerVNC 一致），分辨率保持不变
        assert (rejected.width, rejected.height, rejected.status) == (*BIG, 1)
        assert (client.width, client.height) == BIG
        await runner.wait_for(Update, 6)
        assert_same_frame(client, server)

        # 切到「极速省流」：16 位色有量化误差，其余必须一致；再切回无损要完全一致
        client.request_format(quality="low")
        await runner.wait_for(FormatChanged)
        await client.request_update(incremental=False)
        low = (await runner.wait_for(Update, 7))[-1]
        assert client.pf == RGB565 and low.encodings == {encoding: 1}
        assert low.rects == [(0, 0, *BIG)]
        diff = np.abs(client.fb[..., :3].astype(int) - server.desktop._previous[..., :3].astype(int))
        assert diff[..., 1].max() <= 3 and diff[..., [0, 2]].max() <= 7

        client.request_format(quality="lossless")
        await runner.wait_for(FormatChanged, 2)
        await client.request_update(incremental=False)
        await runner.wait_for(Update, 8)
        assert_same_frame(client, server)

        assert runner.error is None  # stop() 关闭连接后 run() 会以 ConnectionClosed 结束，所以要在那之前看
        await runner.stop()
        assert server.errors == []
    finally:
        await client.close()
        await server.stop()


@pytest.mark.parametrize("version", [(3, 3), (3, 7), (3, 8)])
async def test_demo_server_password_and_versions(version: tuple[int, int]):
    """设了密码的演示服务端只提供 VNC 认证：没给密码会提示需要密码，密码错误报认证失败。"""
    server = DemoVncServer(width=320, height=240, password="demo", version=version, fps=200)
    await server.start()
    try:
        with pytest.raises(PasswordRequired):
            await connect(server, mode="vnc")
        with pytest.raises(AuthFailed):
            await connect(server, mode="vnc", password="wrong")
        client = await connect(server, mode="vnc", password="demo")
        try:
            assert client.version == version and client.security_type == C.SEC_VNC_AUTH
            runner = Runner(client).start()
            await runner.wait_for(Update)
            assert client.fb.shape == (240, 320, 4)
            await runner.stop()
        finally:
            await client.close()
        assert server.errors == []
    finally:
        await server.stop()


async def test_demo_server_without_password_offers_only_none():
    """没设密码时只提供「无认证」。"""
    server = DemoVncServer(width=320, height=240, fps=200)
    await server.start()
    try:
        reader, writer = await asyncio.open_connection("127.0.0.1", server.port)
        assert await reader.readexactly(12) == b"RFB 003.008\n"
        writer.write(b"RFB 003.008\n")
        await writer.drain()
        assert await reader.readexactly(2) == bytes([1, C.SEC_NONE])
        writer.close()
    finally:
        await server.stop()


@pytest.mark.parametrize("version", [(3, 3), (3, 7), (3, 8)])
@pytest.mark.parametrize(
    "preference, expected", [("auto", "zrle"), ("tight", "zrle"), ("hextile", "zlib"), ("raw", "raw")]
)
async def test_demo_server_picks_advertised_encoding(version: tuple[int, int], preference: str, expected: str):
    """不强制编码时，服务端按自己的优先级在客户端声明的编码里挑：ZRLE → Tight → Zlib → Hextile → Raw。

    偏好 Tight 的客户端同时声明了 Tight 和 ZRLE，偏好 Hextile 的同时声明了 Zlib，所以服务端选 ZRLE / Zlib
    也是合规的——用哪种编码最终由服务端决定，客户端必须能解自己声明过的每一种。
    """
    server = DemoVncServer(width=320, height=240, version=version, fps=200)
    await server.start()
    client = await connect(server, preference)
    try:
        runner = Runner(client).start()
        (update,) = await runner.wait_for(Update)
        assert update.encodings == {expected: 1} and client.version == version
        await runner.stop()
        assert server.errors == []
    finally:
        await client.close()
        await server.stop()


@pytest.mark.parametrize("encoding", ENCODINGS)
async def test_demo_server_partial_updates(encoding: str):
    """静态桌面上只有键鼠和剪贴板改变画面：此时必须只发变化的小矩形，而不是整帧。"""
    server = DemoVncServer(width=W, height=H, encoding=code(encoding), fps=200, animate=False)
    await server.start()
    client = await connect(server, encoding)
    try:
        runner = Runner(client).start()
        (first,) = await runner.wait_for(Update)
        assert first.rects == [(0, 0, W, H)]
        assert_same_frame(client, server)

        # 十字线从左上角出发的第一次移动会波及整帧，先把鼠标挪到画面中间
        await client.pointer_event(0, 300, 200)
        await client.request_update()
        await runner.wait_for(Update, 2)
        assert_same_frame(client, server)

        for x, y in ((301, 200), (301, 201), (300, 201)):
            await client.pointer_event(0, x, y)
            await client.request_update()
            update = (await runner.wait_for(Update, len(runner.of_type(Update)) + 1))[-1]
            # 十字线贯穿整个高度，所以矩形是一条全高的竖带；但绝不该退化成整帧
            assert update.rects != [(0, 0, W, H)]
            assert sum(w * h for _, _, w, h in update.rects) < W * H * 9 // 10
            assert_same_frame(client, server)

        # 画面没变时也要回应每个请求（否则客户端会一直干等）：一个 1×1 的原始像素矩形
        await client.request_update()
        idle = (await runner.wait_for(Update, 6))[-1]
        assert idle.rects == [(0, 0, 1, 1)] and idle.encodings == {"raw": 1}
        assert_same_frame(client, server)

        await client.key_event(0x0A, True)  # 回车：画面上多一行按键记录
        await client.request_update()
        keyed = (await runner.wait_for(Update, 7))[-1]
        assert keyed.rects != [(0, 0, W, H)]
        assert_same_frame(client, server)
        await runner.stop()
        assert server.errors == []
    finally:
        await client.close()
        await server.stop()


def test_demo_desktop_dirty_regions():
    """变化检测：首帧全量；没变就没有矩形；只报告真正变化的区域。"""
    desktop = DemoDesktop(width=100, height=80, animate=False)
    a = np.zeros((80, 100, 4), dtype=np.uint8)
    a[..., 3] = 255
    assert desktop.dirty(a) == [(0, 0, 100, 80)]
    assert desktop.dirty(a) == []
    b = a.copy()
    b[10:20, 30:40, 0] = 200
    assert desktop.dirty(b) == [(30, 10, 10, 10)]
    c = b.copy()
    c[50:52, 5:8, 1] = 7
    assert desktop.dirty(c) == [(5, 50, 3, 2)]  # 上一帧已经报告过的区域不再重复
    d = c.copy()
    for row in range(0, 80, 10):  # 9 条互不相邻的横线
        d[row, :, 2] = 9
    assert desktop.dirty(d) == [(0, row, 100, 1) for row in range(0, 80, 10)]


async def test_demo_server_each_client_keeps_own_baseline():
    """多个客户端连同一台演示服务端：各自的增量更新都要把自己的画面补齐。

    比较基准曾经是整台服务端共用一份：后请求的一方拿别人的上一帧当基准，
    增量更新漏掉一部分变化区域，画面上就是移动的色块拖着残影。
    """
    server = DemoVncServer(width=W, height=H, encoding=code("zrle"), fps=200, animate=False)
    await server.start()
    first = await connect(server, "zrle")
    second = await connect(server, "zrle")
    try:
        r1, r2 = Runner(first).start(), Runner(second).start()
        for runner in (r1, r2):
            (frame,) = await runner.wait_for(Update)
            assert frame.rects == [(0, 0, W, H)]

        # 桌面变了：第一个客户端先要增量，第二个后要，两边都必须追上
        server.desktop.cut_text = "multi client"
        await first.request_update()
        (late,) = (await r1.wait_for(Update, 2))[1:]
        assert late.rects != [(0, 0, W, H)]  # 是增量，不是整帧
        assert np.array_equal(first.fb, server.desktop._previous)
        await second.request_update()
        (chase,) = (await r2.wait_for(Update, 2))[1:]
        assert chase.rects == late.rects
        assert np.array_equal(second.fb, first.fb)

        # 一个客户端改了分辨率：另一个的下一次更新必须是新尺寸的整帧
        await first.resize_desktop(*BIG)
        (done,) = await r1.wait_for(ResizeResult)
        assert (done.width, done.height, done.status) == (*BIG, 0)
        await second.request_update()
        resized = (await r2.wait_for(Update, 3))[-1]
        assert resized.rects == [(0, 0, *BIG)] and (second.width, second.height) == BIG
        assert np.array_equal(second.fb, server.desktop._previous)

        await r1.stop()
        await r2.stop()
        assert server.errors == []
    finally:
        await first.close()
        await second.close()
        await server.stop()


def test_demo_server_cli_rejects_bad_size(capsys: pytest.CaptureFixture):
    with pytest.raises(SystemExit) as exc:
        main(["--size", "abc"])
    assert exc.value.code == 2
    assert "宽x高" in capsys.readouterr().err
