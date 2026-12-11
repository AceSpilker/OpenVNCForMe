"""RfbClient 端到端集成测试：真实 TCP + tests/fake_vnc.py 的假 VNC 服务端。

覆盖：协议版本 3.3 / 3.7 / 3.8、全部认证方式、证书信任流程、各编码经网络传输后的解码、
输入事件、剪贴板、分辨率变化、画质切换，以及网络层错误。
"""
from __future__ import annotations

import asyncio
import struct

import numpy as np
import pytest

import helpers as H
from fake_vnc import FakeVnc
from test_decoders import hextile_raw, solid
from app.rfb import const as C
from app.rfb.auth import AuthOptions, certificate_fingerprint
from app.rfb.client import Bell, Clipboard, DesktopName, FormatChanged, ResizeResult, RfbClient, Update
from app.rfb.errors import (
    AuthFailed,
    CertificateChanged,
    HostUnreachable,
    PasswordRequired,
    ProtocolError,
    UntrustedCertificate,
    UnsupportedSecurity,
)
from app.rfb.pixelformat import BGRX_32, RGB565
from app.rfb.transport import open_tcp

W, HT = 320, 200


class Runner:
    """在后台跑 client.run()，收集事件。"""

    def __init__(self, client: RfbClient) -> None:
        self.client = client
        self.events: list = []
        self.error: BaseException | None = None
        self._task: asyncio.Task | None = None

    def start(self) -> "Runner":
        self._task = asyncio.create_task(self._run())
        return self

    async def _run(self) -> None:
        async def emit(event) -> None:
            self.events.append(event)

        try:
            await self.client.run(emit)
        except BaseException as exc:  # noqa: BLE001 - 记录后由测试判断
            self.error = exc

    def of_type(self, cls):
        return [e for e in self.events if isinstance(e, cls)]

    async def wait_for(self, cls, count: int = 1, timeout: float = 5.0) -> list:
        async with asyncio.timeout(timeout):
            while len(self.of_type(cls)) < count:
                if self.error:
                    raise self.error
                await asyncio.sleep(0.01)
        return self.of_type(cls)[:count]

    async def stop(self) -> None:
        await self.client.close()
        if self._task:
            await asyncio.gather(self._task, return_exceptions=True)


async def connect(server: FakeVnc, _client: dict | None = None, **auth) -> RfbClient:
    host, port = server.url
    client = RfbClient(
        await open_tcp(host, port), auth=AuthOptions(server_hostname="127.0.0.1", **auth), **(_client or {})
    )
    try:
        await client.connect()
    except BaseException:
        await client.close()
        raise
    return client


def raw_items(img: np.ndarray, x: int = 0, y: int = 0) -> list[tuple]:
    return [(C.ENCODING_RAW, (x, y, img.shape[1], img.shape[0]), H.bgrx(img))]


# ---------------- 握手与基础流程 ----------------


@pytest.mark.parametrize("version", [(3, 3), (3, 7), (3, 8)])
async def test_none_auth_all_versions(version: tuple[int, int]):
    rng = np.random.default_rng(30)
    img = H.random_image(rng, W, HT)
    async with FakeVnc(version=version) as server:
        server.queue(raw_items(img))
        client = await connect(server, mode="none")
        try:
            assert (client.width, client.height, client.desktop_name) == (W, HT, "Fake VNC")
            assert client.version == version and client.banner == f"RFB 00{version[0]}.00{version[1]}"
            runner = Runner(client).start()
            await runner.wait_for(Update)
            assert np.array_equal(client.fb, img)  # type: ignore[arg-type]
            assert runner.of_type(Update)[0].rects == [(0, 0, W, HT)]
            await runner.stop()
        finally:
            await client.close()


async def test_input_events_and_clipboard_reach_server():
    async with FakeVnc() as server:
        server.queue(raw_items(solid((1, 2, 3), W, HT)))
        client = await connect(server, mode="none")
        runner = Runner(client).start()
        await runner.wait_for(Update)

        await client.key_event(0x61, True)
        await client.key_event(0x61, False)
        await client.pointer_event(1, 10, 20)
        await client.pointer_event(0, 10, 20)
        await client.pointer_event(8, 10, 20)  # 滚轮上
        await client.send_clipboard(b"hello")

        keys = await server.wait_for("key", 2)
        pointers = await server.wait_for("pointer", 3)
        (cut,) = await server.wait_for("cut_text", 1)
        assert keys == [("key", 0x61, True), ("key", 0x61, False)]
        assert [p[1:] for p in pointers] == [(1, 10, 20), (0, 10, 20), (8, 10, 20)]
        assert cut[1] == b"hello"
        # 连接时客户端请求了一次全量更新
        requests = await server.wait_for("update_request", 1)
        assert requests[0][1:] == (False, W, HT)
        await client.request_update()
        assert (await server.wait_for("update_request", 2))[1][1:] == (True, W, HT)
        await runner.stop()
        await client.close()


async def test_server_events_bell_clipboard_and_name():
    async with FakeVnc() as server:
        server.queue(raw_items(solid((0, 0, 0), W, HT)))
        client = await connect(server, mode="none")
        runner = Runner(client).start()
        await runner.wait_for(Update)
        await server.send_bell()
        await server.send_cut_text("中文剪贴板".encode("gbk"))
        (name_len,) = (len("新桌面".encode()),)
        await server._client_t.write(
            struct.pack(">BxH", 0, 2)
            + struct.pack(">HHHHi", 0, 0, 0, 0, C.PSEUDO_DESKTOP_NAME)
            + struct.pack(">I", name_len)
            + "新桌面".encode()
            + struct.pack(">HHHHi", 0, 0, 0, 0, C.PSEUDO_LAST_RECT)
        )
        await runner.wait_for(Bell)
        await runner.wait_for(Clipboard)
        await runner.wait_for(DesktopName)
        await runner.wait_for(Update, 2)
        assert runner.of_type(Clipboard)[0].data == "中文剪贴板".encode("gbk")
        assert runner.of_type(DesktopName)[0].name == "新桌面"
        assert client.desktop_name == "新桌面"
        await runner.stop()
        await client.close()


async def test_exact_rect_count_without_last_rect():
    """数量写准确值、不带 LastRect 的服务器也要能正确收尾。"""
    server = FakeVnc()
    server.count_style = "exact"
    server.queue(raw_items(solid((9, 8, 7), W, HT)))
    async with server:
        client = await connect(server, mode="none")
        runner = Runner(client).start()
        await runner.wait_for(Update)
        assert np.array_equal(client.fb, solid((9, 8, 7), W, HT))
        # 再发一帧，确认主循环没有把上一帧的尾巴当成新消息
        server.queue(raw_items(solid((1, 1, 1), W, HT)))
        await client.request_update()
        await runner.wait_for(Update, 2)
        assert np.array_equal(client.fb, solid((1, 1, 1), W, HT))
        await runner.stop()
        await client.close()


# ---------------- 各编码经网络传输 ----------------


def zrle_solid_tiles() -> tuple[bytes, np.ndarray]:
    """320×200 的矩形切成 64×64 的纯色瓦片（最后一行只有 8 像素高）。"""
    img = np.empty((HT, W, 4), dtype=np.uint8)
    tiles = []
    for ty in range(0, HT, 64):
        th = min(64, HT - ty)
        for tx in range(0, W, 64):
            tw = min(64, W - tx)
            color = ((tx * 7) % 256, (ty * 5) % 256, (tx + ty) % 256)
            tiles.append(H.zrle_solid(H.bgrx_value(*color)))
            img[ty : ty + th, tx : tx + tw, :3] = color
    img[..., 3] = 255
    return H.ZrleStream().rect(tiles), img


def build_case(name: str) -> tuple[int, bytes, np.ndarray]:
    """返回 (编码号, 负载, 期望图像)。期望图像都是 320×200。"""
    rng = np.random.default_rng(40)
    img = H.random_image(rng, W, HT)
    if name == "raw":
        return C.ENCODING_RAW, H.bgrx(img), img
    if name == "hextile":
        return C.ENCODING_HEXTILE, hextile_raw(img), img
    if name == "zlib":  # Zlib 编码：u32 长度 + zlib 数据
        import zlib

        comp = zlib.compress(H.bgrx(img))
        return C.ENCODING_ZLIB, struct.pack(">I", len(comp)) + comp, img
    if name == "tight-copy":
        return C.ENCODING_TIGHT, H.tight_copy(H.rgb(img)), img
    if name == "tight-gradient":
        return C.ENCODING_TIGHT, b"\x4f\x02" + H.deflate(H.gradient_encode(img[..., :3])), img
    if name == "tight-fill":
        return C.ENCODING_TIGHT, H.tight_fill((12, 200, 90)), solid((12, 200, 90), W, HT)
    if name == "zrle":
        payload, expected = zrle_solid_tiles()
        return C.ENCODING_ZRLE, payload, expected
    if name == "rre":
        expected = solid((30, 40, 50), W, HT)
        expected[10:60, 20:120] = solid((200, 10, 10), 100, 50)
        payload = struct.pack(">I", 1) + H.bgrx(solid((30, 40, 50), 1, 1))
        payload += H.bgrx(solid((200, 10, 10), 1, 1)) + struct.pack(">HHHH", 20, 10, 100, 50)
        return C.ENCODING_RRE, payload, expected
    if name == "corre":
        expected = solid((30, 40, 50), W, HT)
        expected[10:60, 20:120] = solid((200, 10, 10), 100, 50)
        payload = struct.pack(">I", 1) + H.bgrx(solid((30, 40, 50), 1, 1))
        payload += H.bgrx(solid((200, 10, 10), 1, 1)) + struct.pack("BBBB", 20, 10, 100, 50)
        return C.ENCODING_CORRE, payload, expected
    raise AssertionError(name)


@pytest.mark.parametrize("name", ["raw", "hextile", "zlib", "tight-copy", "tight-gradient", "tight-fill", "zrle", "rre", "corre"])
async def test_encoding_over_the_wire(name: str):
    encoding, payload, expected = build_case(name)
    async with FakeVnc() as server:
        server.queue([(encoding, (0, 0, W, HT), payload)])
        client = await connect(server, mode="none")
        runner = Runner(client).start()
        (update,) = await runner.wait_for(Update)
        assert update.rects == [(0, 0, W, HT)]
        assert np.array_equal(client.fb, expected), f"{name} 解码结果与原图不一致"
        await runner.stop()
        await client.close()


async def test_partial_rects_and_copyrect_over_the_wire():
    rng = np.random.default_rng(41)
    base = H.random_image(rng, W, HT)
    patch = H.random_image(rng, 40, 30)
    async with FakeVnc() as server:
        server.queue(raw_items(base))
        client = await connect(server, mode="none")
        runner = Runner(client).start()
        await runner.wait_for(Update)
        expected = base.copy()
        expected[50:80, 100:140] = patch
        expected[100:130, 200:240] = patch  # CopyRect 把 (100,50) 的 40×30 搬到 (200,100)
        server.queue(
            [
                (C.ENCODING_RAW, (100, 50, 40, 30), H.bgrx(patch)),
                (C.ENCODING_COPYRECT, (200, 100, 40, 30), struct.pack(">HH", 100, 50)),
            ]
        )
        await client.request_update()
        update = (await runner.wait_for(Update, 2))[-1]
        assert update.rects == [(100, 50, 40, 30), (200, 100, 40, 30)]
        assert np.array_equal(client.fb, expected)
        await runner.stop()
        await client.close()


async def test_unrequested_encoding_is_a_protocol_error():
    async with FakeVnc() as server:
        server.queue([(17, (0, 0, 10, 10), b"")])  # 17 = Ultra，客户端没有请求
        client = await connect(server, mode="none")
        runner = Runner(client).start()
        with pytest.raises(ProtocolError):
            await runner.wait_for(Update)
        await runner.stop()
        await client.close()


async def test_jpeg_rect_decodes():
    from PIL import Image

    img = H.random_image(np.random.default_rng(42), 200, 150)
    data = H.jpeg_bytes(img, quality=75)
    async with FakeVnc() as server:
        server.queue([(C.ENCODING_TIGHT, (20, 10, 200, 150), b"\x9f" + H.compact_length(len(data)) + data)])
        client = await connect(server, mode="none")
        runner = Runner(client).start()
        (update,) = await runner.wait_for(Update)
        assert update.encodings == {"tight-jpeg": 1}
        expected = np.asarray(Image.open(__import__("io").BytesIO(data)).convert("RGB"))
        assert np.array_equal(client.fb[10:160, 20:220, :3], expected)  # type: ignore[index]
        await runner.stop()
        await client.close()


# ---------------- 认证 ----------------


async def test_vnc_auth_outcomes():
    async with FakeVnc(securities=(C.SEC_VNC_AUTH,)) as server:
        with pytest.raises(PasswordRequired):
            await connect(server, mode="vnc")
        with pytest.raises(AuthFailed):
            await connect(server, mode="vnc", password="wrong")
        assert server.auth_failures == 1
        client = await connect(server, mode="vnc", password="secret")
        assert client.security_type == C.SEC_VNC_AUTH and not client.encrypted
        await client.close()


async def test_vnc_auth_failure_reason_from_38_server():
    async with FakeVnc(securities=(C.SEC_VNC_AUTH,), password="right") as server:
        with pytest.raises(AuthFailed) as info:
            await connect(server, mode="vnc", password="wrong")
        assert "Authentication failed" in str(info.value)


@pytest.mark.parametrize("version", [(3, 3), (3, 7)])
async def test_vnc_auth_on_legacy_versions(version: tuple[int, int]):
    """3.3 的服务器自行指定安全类型；旧版本认证失败时不带原因字符串。"""
    async with FakeVnc(version=version, securities=(C.SEC_VNC_AUTH,)) as server:
        client = await connect(server, mode="vnc", password="secret")
        assert client.security_type == C.SEC_VNC_AUTH
        await client.close()
        with pytest.raises(AuthFailed):
            await connect(server, mode="vnc", password="wrong")


async def test_tight_security_type():
    async with FakeVnc(securities=(C.SEC_TIGHT,)) as server:
        client = await connect(server, mode="vnc", password="secret")
        assert client.security_type == C.SEC_TIGHT
        await client.close()
        with pytest.raises(AuthFailed):
            await connect(server, mode="vnc", password="nope")


async def test_unsupported_security_reports_offered_types():
    async with FakeVnc(securities=(5, 6)) as server:  # 5 / 6 = RealVNC 的 RSA-AES，不支持
        with pytest.raises(UnsupportedSecurity) as info:
            await connect(server, mode="vnc")
        assert info.value.types == [5, 6]
        with pytest.raises(UnsupportedSecurity):
            await connect(server, mode="none")


async def test_server_refuses_with_reason():
    async with FakeVnc(securities=()) as server:
        with pytest.raises(AuthFailed) as info:
            await connect(server, mode="vnc")
        assert "refused" in str(info.value).lower() or info.value.reason


async def test_auto_auth_follows_server_order():
    """自动认证（默认值）：按服务端的顺序用第一种双方都支持的方式，不会悄悄退到更弱的方式。"""
    async with FakeVnc(securities=(C.SEC_NONE,)) as server:
        client = await connect(server, mode="auto")
        assert client.security_type == C.SEC_NONE
        await client.close()
    async with FakeVnc(securities=(C.SEC_VNC_AUTH, C.SEC_NONE), password="secret") as server:
        with pytest.raises(PasswordRequired):
            await connect(server, mode="auto")
        client = await connect(server, mode="auto", password="secret")
        assert client.security_type == C.SEC_VNC_AUTH
        await client.close()
    async with FakeVnc(securities=(C.SEC_TIGHT,), password="secret") as server:
        client = await connect(server, mode="auto", password="secret")
        assert client.security_type == C.SEC_TIGHT
        await client.close()
    async with FakeVnc(securities=(C.SEC_DH,), password="ard-pass", username="alice") as server:
        client = await connect(server, mode="auto", username="alice", password="ard-pass")
        assert client.security_type == C.SEC_DH
        await client.close()


async def test_auto_auth_never_accepts_plaintext_plain():
    """自动认证也不接受 VeNCrypt 明文账号密码（256）。"""
    async with FakeVnc(securities=(C.SEC_VENCRYPT,), vencrypt_subtypes=(256,)) as server:
        with pytest.raises(UnsupportedSecurity) as info:
            await connect(server, mode="auto")
        assert info.value.types == [256]
        assert "明文账号密码" in str(info.value)


async def test_auto_auth_still_checks_x509_certificate(cert_files):
    cert, key, der = cert_files["fake-vnc.local"]
    async with FakeVnc(securities=(C.SEC_VENCRYPT,), vencrypt_subtypes=(C.SUB_X509_VNC,), password="pw", tls_cert=cert, tls_key=key) as server:
        # 证书没被确认过：照样拦下来，不会因为「自动」就放过
        with pytest.raises(UntrustedCertificate):
            await connect(server, mode="auto", password="pw")
        fingerprint = certificate_fingerprint(der)
        client = await connect(server, mode="auto", password="pw", trusted_fingerprint=fingerprint)
        assert client.encrypted and client.subtype == C.SUB_X509_VNC
        await client.close()


async def test_unsupported_security_explains_both_sides():
    """报错里写明服务端提供了什么、连接里设的是什么。"""
    async with FakeVnc(securities=(C.SEC_NONE,)) as server:
        with pytest.raises(UnsupportedSecurity) as info:
            await connect(server, mode="vnc")
        assert info.value.types == [C.SEC_NONE]
        assert "无认证" in str(info.value) and "标准 VNC 密码" in str(info.value)
    async with FakeVnc(version=(3, 3), securities=(6,)) as server:
        with pytest.raises(UnsupportedSecurity) as info:
            await connect(server, mode="auto")
        assert "RSA-AES" in str(info.value) and "自动" in str(info.value)


async def test_ard_dh_auth():
    async with FakeVnc(securities=(C.SEC_DH,), password="ard-pass", username="alice") as server:
        with pytest.raises(PasswordRequired):
            await connect(server, mode="ard", username="alice")
        with pytest.raises(AuthFailed):
            await connect(server, mode="ard", username="alice", password="wrong")
        with pytest.raises(AuthFailed):
            await connect(server, mode="ard", username="bob", password="ard-pass")
        client = await connect(server, mode="ard", username="alice", password="ard-pass")
        assert client.security_type == C.SEC_DH
        await client.close()


async def test_vencrypt_anon_tls_vnc_auth():
    async with FakeVnc(securities=(C.SEC_VENCRYPT,), vencrypt_subtypes=(C.SUB_TLS_VNC,), password="pw") as server:
        with pytest.raises(AuthFailed):
            await connect(server, mode="vnc", password="bad")
        client = await connect(server, mode="vnc", password="pw")
        assert client.encrypted and client.subtype == C.SUB_TLS_VNC and client.security_type == C.SEC_VENCRYPT
        assert client.certificate_fingerprint == ""  # 匿名 TLS 没有证书
        runner = Runner(client).start()
        await client.request_update(incremental=False)
        await runner.stop()
        await client.close()


async def test_vencrypt_anon_tls_plain():
    async with FakeVnc(securities=(C.SEC_VENCRYPT,), vencrypt_subtypes=(C.SUB_TLS_PLAIN,), password="pw") as server:
        with pytest.raises(PasswordRequired):
            await connect(server, mode="tls", username="user")
        client = await connect(server, mode="tls", username="user", password="pw")
        assert client.encrypted and client.subtype == C.SUB_TLS_PLAIN
        await client.close()


async def test_vencrypt_x509_trust_flow(cert_files):
    cert, key, der = cert_files["fake-vnc.local"]
    async with FakeVnc(securities=(C.SEC_VENCRYPT,), vencrypt_subtypes=(C.SUB_X509_VNC,), password="pw", tls_cert=cert, tls_key=key) as server:
        fingerprint = certificate_fingerprint(der)

        # 首次连接：证书未经确认，带上指纹和主题供界面展示
        with pytest.raises(UntrustedCertificate) as first:
            await connect(server, mode="x509", password="pw")
        assert first.value.fingerprint == fingerprint and first.value.first_time is True
        assert "fake-vnc.local" in first.value.subject

        # 用户点了「信任」：连接成功，并给出要写回连接记录的指纹
        client = await connect(server, mode="x509", password="pw", allow_trust=True)
        assert client.encrypted and client.subtype == C.SUB_X509_VNC
        assert client.certificate_fingerprint == fingerprint and client.fingerprint_to_trust == fingerprint
        await client.close()

        # 已记住指纹：不再询问
        client = await connect(server, mode="x509", password="pw", trusted_fingerprint=fingerprint)
        assert client.fingerprint_to_trust == ""
        await client.close()

        # TLS 之上的密码仍然要正确
        with pytest.raises(AuthFailed):
            await connect(server, mode="x509", password="bad", trusted_fingerprint=fingerprint)

        # 证书被换掉：必须报告「证书已变更」而不是悄悄连上
        cert2, key2, der2 = cert_files["fake-vnc-2.local"]
        server.tls_cert, server.tls_key = cert2, key2
        with pytest.raises(CertificateChanged) as changed:
            await connect(server, mode="x509", password="pw", trusted_fingerprint=fingerprint)
        assert changed.value.fingerprint == certificate_fingerprint(der2)
        assert changed.value.previous == fingerprint
        client = await connect(server, mode="x509", password="pw", trusted_fingerprint=fingerprint, allow_trust=True)
        assert client.fingerprint_to_trust == certificate_fingerprint(der2)
        await client.close()

        # strict：自签名证书一律拒绝，用户确认也不能放行
        with pytest.raises(UntrustedCertificate) as strict:
            await connect(server, mode="x509", password="pw", cert_policy="strict", allow_trust=True)
        assert strict.value.strict is True


async def test_vencrypt_unsupported_subtype():
    async with FakeVnc(securities=(C.SEC_VENCRYPT,), vencrypt_subtypes=(256,)) as server:
        with pytest.raises(UnsupportedSecurity) as info:
            await connect(server, mode="x509")
        assert info.value.types == [256]


# ---------------- 分辨率变化 ----------------


def ext_desktop_rect(reason: int, status: int, w: int, h: int, screen_id: int = 7) -> tuple:
    layout = struct.pack(">Bxxx", 1) + struct.pack(">IHHHHI", screen_id, 0, 0, w, h, 0)
    return (C.PSEUDO_EXTENDED_DESKTOP_SIZE, (reason, status, w, h), layout)


async def test_extended_desktop_size_and_client_resize():
    async with FakeVnc() as server:
        server.queue(raw_items(solid((0, 0, 0), W, HT)))
        client = await connect(server, mode="none")
        runner = Runner(client).start()
        await runner.wait_for(Update)
        assert client.extended_desktop_size is False
        with pytest.raises(ProtocolError):
            await client.resize_desktop(640, 400)

        # 服务器声明支持 ExtendedDesktopSize（屏幕 id = 7），并顺便改了分辨率
        server.queue([ext_desktop_rect(0, 0, 640, 400)])
        await client.request_update()
        update = (await runner.wait_for(Update, 2))[-1]
        assert update.resized and (client.width, client.height) == (640, 400)
        assert client.fb.shape == (400, 640, 4)  # type: ignore[union-attr]
        assert client.extended_desktop_size is True

        # 客户端请求改分辨率：服务器答复成功
        server.resize_status = 0
        await client.resize_desktop(800, 600)
        (request,) = await server.wait_for("set_desktop_size", 1)
        assert request[1:] == (800, 600, 7)
        (done,) = await runner.wait_for(ResizeResult, 1)
        assert (done.width, done.height, done.status) == (800, 600, 0)
        await runner.wait_for(Update, 3)
        assert (client.width, client.height) == (800, 600)

        # 服务器拒绝（状态码 3 = 无效的屏幕布局）
        server.resize_status = 3
        await client.resize_desktop(1024, 768)
        (result,) = (await runner.wait_for(ResizeResult, 2))[-1:]
        assert (result.width, result.height, result.status) == (1024, 768, 3)
        assert (client.width, client.height) == (800, 600)
        await runner.stop()
        await client.close()


async def test_legacy_desktop_size_pseudo_rect():
    async with FakeVnc() as server:
        server.queue(raw_items(solid((0, 0, 0), W, HT)))
        client = await connect(server, mode="none")
        runner = Runner(client).start()
        await runner.wait_for(Update)
        server.queue([(C.PSEUDO_DESKTOP_SIZE, (0, 0, 480, 320), b""), (C.ENCODING_RAW, (0, 0, 480, 320), H.bgrx(solid((5, 6, 7), 480, 320)))])
        await client.request_update(incremental=False)
        update = (await runner.wait_for(Update, 2))[-1]
        assert update.resized and np.array_equal(client.fb, solid((5, 6, 7), 480, 320))
        await runner.stop()
        await client.close()


# ---------------- 画质与编码协商 ----------------


async def test_format_change_waits_for_update_in_flight():
    """有更新请求还没得到答复时不能下发 SetPixelFormat。

    在途的那一帧可能已经是新格式（服务端先处理了 SetPixelFormat 再生成画面），提前切换会让解码错位。
    RFB 规范也要求：只能在「不期待帧更新」的时候改像素格式。
    """
    async with FakeVnc() as server:
        client = await connect(server, mode="none")  # connect() 已发出全量请求，服务端先不回应
        runner = Runner(client).start()
        try:
            await server.wait_for("pixel_format", 1)
            client.request_format(quality="low")
            await asyncio.sleep(0.2)
            assert len([r for r in server.records if r[0] == "pixel_format"]) == 1, "请求还在途就换了像素格式"

            # 服务端这才回答最初的请求：仍是旧的 32 位格式
            await server.send_frame(server._client_t, raw_items(solid((10, 20, 30), 320, 200)))
            await runner.wait_for(Update, 1)
            formats = await server.wait_for("pixel_format", 2)
            assert formats[-1][1] == RGB565.pack()
            # 先通知「格式已切换」（调用方据此请求全量更新），再交付这一帧
            assert [type(e).__name__ for e in runner.events][:2] == ["FormatChanged", "Update"]
            assert runner.events[0].quality == "low"
            assert np.array_equal(client.fb, solid((10, 20, 30), 320, 200)), "在途的那一帧要按旧格式解码"
            await server.wait_for("encodings", 2)
        finally:
            await runner.stop()
            await client.close()


async def test_format_change_applies_immediately_when_idle():
    """没有在途的更新请求时，格式切换立刻下发。"""
    async with FakeVnc() as server:
        client = await connect(server, mode="none")
        runner = Runner(client).start()
        try:
            await server.wait_for("pixel_format", 1)
            await server.send_frame(server._client_t, raw_items(solid((1, 2, 3), 320, 200)))
            await runner.wait_for(Update, 1)
            assert not client.update_pending
            client.request_format(quality="low")
            formats = await server.wait_for("pixel_format", 2)
            assert formats[-1][1] == RGB565.pack()
            assert isinstance(runner.of_type(FormatChanged)[0], FormatChanged)
        finally:
            await runner.stop()
            await client.close()


async def test_quality_switch_renegotiates_format():
    async with FakeVnc() as server:
        client = await connect(server, mode="none", _client={"quality": "auto"})
        try:
            await server.wait_for("pixel_format", 1)
            await server.wait_for("encodings", 1)
            assert server.client_pixel_format == BGRX_32.pack()
            auto = [r for r in server.records if r[0] == "encodings"][-1][1]
            assert C.ENCODING_ZRLE in auto and C.ENCODING_TIGHT in auto and C.ENCODING_RAW in auto
            assert C.PSEUDO_QUALITY_LEVEL_0 + 6 in auto

            await client.apply_format("lossless")
            await server.wait_for("encodings", 2)
            lossless = [r for r in server.records if r[0] == "encodings"][-1][1]
            assert not any(-32 <= e <= -23 for e in lossless)  # 不声明画质等级 = 不用 JPEG
            assert not any(-256 <= e <= -247 for e in lossless) or C.PSEUDO_COMPRESS_LEVEL_0 + 1 in lossless

            await client.apply_format("low")
            await server.wait_for("pixel_format", 2)
            await server.wait_for("encodings", 3)
            assert server.client_pixel_format == RGB565.pack()
            low = [r for r in server.records if r[0] == "encodings"][-1][1]
            assert C.PSEUDO_QUALITY_LEVEL_0 + 3 in low and C.PSEUDO_COMPRESS_LEVEL_0 + 9 in low
            assert client.advertised_encodings[0] == "zrle"
        finally:
            await client.close()


async def test_raw_only_preference():
    async with FakeVnc() as server:
        client = await connect(server, mode="none", _client={"encoding": "raw"})
        try:
            await server.wait_for("encodings", 1)
            real = [e for e in server.client_encodings if e >= 0]
            assert C.ENCODING_RAW in real and C.ENCODING_ZRLE not in real and C.ENCODING_TIGHT not in real
        finally:
            await client.close()


# ---------------- 网络层错误 ----------------


async def test_not_an_rfb_server():
    async def bogus(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            writer.write(b"SSH-2.0-OpenSSH_9.6\r\n")
            await writer.drain()
        finally:
            writer.close()  # 处理协程必须关闭 writer，否则 wait_closed() 永远不返回

    server = await asyncio.start_server(bogus, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]  # type: ignore[union-attr]
    try:
        client = RfbClient(await open_tcp("127.0.0.1", port), auth=AuthOptions(mode="none"))
        try:
            with pytest.raises(ProtocolError):
                await client.connect()
        finally:
            # 必须关掉客户端连接，否则 server.wait_closed() 会一直等
            await client.close()
    finally:
        server.close()
        await server.wait_closed()


async def test_connection_refused():
    import socket

    probe = socket.socket()
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()
    with pytest.raises(HostUnreachable) as info:
        await open_tcp("127.0.0.1", port, timeout=3)
    assert info.value.reason == "refused"


async def test_dns_failure(monkeypatch: pytest.MonkeyPatch):
    # 直接模拟解析失败：真实网络里「不存在的域名」未必解析失败（代理的 fake-IP DNS 会解析出地址）
    import socket

    def fail(*args, **kwargs):
        raise socket.gaierror(8, "nodename nor servname provided, or not known")

    monkeypatch.setattr(socket, "getaddrinfo", fail)
    with pytest.raises(HostUnreachable) as info:
        await open_tcp("vnc.example.test", 5900, timeout=5)
    assert info.value.reason == "dns"

