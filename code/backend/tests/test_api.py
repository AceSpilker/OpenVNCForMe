"""REST 与 WebSocket 接口测试：起一个真实的 uvicorn 服务，用 HTTP / WebSocket 客户端走完整链路。"""
from __future__ import annotations

import asyncio
import csv
import io
import ipaddress
import json
import os
import socket
import struct
import threading
import zlib

import httpx
import pytest
import uvicorn
from websockets.asyncio.client import connect as ws_connect

import helpers as H
from conftest import connections_to, describe_left
from fake_vnc import FakeVnc
from test_decoders import solid
from app.config import VERSION
from app.rfb import const as C
from app.rfb.auth import certificate_fingerprint
from app.rfb.pixelformat import RGB565
from app.services.session import decode_clipboard, encode_clipboard, resolve_clip_encode, resolve_remote_os

TOKEN = "test-token"


class LiveServer:
    def __init__(self, app) -> None:  # noqa: ANN001
        self.app = app
        self.config = uvicorn.Config(app, host="127.0.0.1", port=0, log_level="critical", lifespan="on")
        self.server = uvicorn.Server(self.config)
        self.task: asyncio.Task | None = None
        self.port = 0

    async def start(self) -> "LiveServer":
        self.task = asyncio.create_task(self.server.serve())
        while not self.server.started:
            if self.task.done():
                await self.task
                raise RuntimeError("uvicorn 未能启动")
            await asyncio.sleep(0.02)
        self.port = self.server.servers[0].sockets[0].getsockname()[1]  # type: ignore[union-attr,index]
        return self

    async def stop(self) -> None:
        self.server.should_exit = True
        if self.task:
            await asyncio.wait_for(self.task, 10)

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def ws(self, path: str) -> str:
        return f"ws://127.0.0.1:{self.port}{path}"


@pytest.fixture()
async def server(tmp_path, monkeypatch):
    monkeypatch.setenv("OPENVNC_TOKEN", TOKEN)
    monkeypatch.setenv("OPENVNC_DATA_DIR", str(tmp_path))
    from app.main import create_app

    live = await LiveServer(create_app(tmp_path / "test.db")).start()
    yield live
    await live.stop()


@pytest.fixture()
async def client(server):
    async with httpx.AsyncClient(base_url=server.base_url, headers={"X-App-Token": TOKEN}, timeout=20) as http:
        yield http


async def create(http: httpx.AsyncClient, **fields) -> dict:
    body = {"name": "测试主机", "host": "10.0.0.1", "auth": "none", **fields}
    response = await http.post("/api/connections", json=body)
    assert response.status_code == 201, response.text
    return response.json()


def parse_frame(blob: bytes):
    # 以 'OVF2' 开头的消息是没压缩的帧，其余是 zlib 压缩的（解压后同样以 'OVF2' 开头）
    raw = blob if blob.startswith(b"OVF2") else zlib.decompress(blob)
    magic, frame_id, count, width, height = struct.unpack_from("<4sHHHH", raw)
    assert magic == b"OVF2"
    rects = [struct.unpack_from("<HHHH", raw, 12 + 8 * i) for i in range(count)]
    offset = 12 + 8 * count
    pixels = []
    for _, _, w, h in rects:
        pixels.append(raw[offset : offset + w * h * 4])
        offset += w * h * 4
    assert offset == len(raw), "帧的像素长度与矩形声明不一致"
    return frame_id, rects, width, height, pixels


async def recv_frame(ws, timeout: float = 5.0) -> tuple:
    """接收下一帧画面（跳过中间的统计等文本消息）并解析。"""
    async with asyncio.timeout(timeout):
        while True:
            message = await ws.recv()
            if isinstance(message, bytes):
                return parse_frame(message)


async def recv_json(ws, kind: str | None = None, timeout: float = 5.0) -> dict:
    """接收下一条文本消息；给了 kind 就一直读到该类型为止。"""
    async with asyncio.timeout(timeout):
        while True:
            message = json.loads(await ws.recv())
            if kind is None or message.get("type") == kind:
                return message


def free_port() -> int:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


# ---------------- 鉴权与健康检查 ----------------


async def test_health_and_token(client: httpx.AsyncClient, server: LiveServer):
    response = await client.get("/api/health")
    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True and body["version"] == VERSION and body["python"].startswith("3.") and body["ssh"] is True

    anonymous = httpx.AsyncClient(base_url=server.base_url)
    refused = await anonymous.get("/api/connections")
    assert refused.status_code == 401
    assert refused.json()["detail"]["code"] == "unauthorized"
    await anonymous.aclose()


async def test_error_shape_is_always_detail_code_message(client: httpx.AsyncClient):
    missing = await client.get("/api/connections/999999")
    assert missing.status_code == 404 and missing.json()["detail"]["code"] == "not_found"
    bad = await client.post("/api/connections", json=[1, 2])
    assert bad.status_code == 422 and bad.json()["detail"]["code"] == "validation"
    unknown_route = await client.get("/api/no-such-endpoint")
    assert unknown_route.status_code == 404 and unknown_route.json()["detail"]["code"] == "not_found"


# ---------------- 连接 ----------------


async def test_connection_crud_and_validation(client: httpx.AsyncClient):
    created = await create(client, tags=["生产", "核心"], mac="aa-bb-cc-dd-ee-ff", favorite=True)
    assert created["id"] > 0 and created["tags"] == ["生产", "核心"] and created["mac"] == "AA:BB:CC:DD:EE:FF"
    assert created["favorite"] is True and created["createdAt"] and created["lastConnected"] is None

    listed = (await client.get("/api/connections")).json()
    assert [c["id"] for c in listed] == [created["id"]]

    updated = await client.put(f"/api/connections/{created['id']}", json={**created, "name": "改名", "port": 5901})
    assert updated.status_code == 200 and updated.json()["name"] == "改名" and updated.json()["port"] == 5901
    assert updated.json()["tags"] == ["生产", "核心"], "PUT 未给出的字段应保留原值"

    for bad in ({"name": "", "host": "1.2.3.4"}, {"name": "x", "host": "1.2.3.4", "port": 70000}, {"name": "x", "host": "1.2.3.4", "os": "solaris"}, {"name": "x", "host": "1.2.3.4", "sshTunnel": True}, {"name": "x", "host": "1.2.3.4", "mac": "zz"}):
        response = await client.post("/api/connections", json={"auth": "none", **bad})
        assert response.status_code == 422, bad
        assert response.json()["detail"]["code"] == "validation"

    # 地址里带了协议前缀、路径和端口：规范化后拆成主机与端口
    stripped = await create(client, host="vnc://192.168.1.9:5902/whatever")
    assert stripped["host"] == "192.168.1.9" and stripped["port"] == 5902

    deleted = await client.delete(f"/api/connections/{created['id']}")
    assert deleted.json() == {"ok": True}
    assert (await client.delete(f"/api/connections/{created['id']}")).status_code == 404


# ---------------- 分组 / 模板 ----------------


async def test_groups_tree_and_cascade(client: httpx.AsyncClient):
    parent = (await client.post("/api/groups", json={"name": "机房", "color": "#112233"})).json()
    child = (await client.post("/api/groups", json={"name": "机柜 A", "parentId": parent["id"]})).json()
    assert child["parentId"] == parent["id"] and parent["color"] == "#112233"
    # 不能把自己挂到自己的子分组下面
    cycle = await client.put(f"/api/groups/{parent['id']}", json={"name": "机房", "parentId": child["id"]})
    assert cycle.status_code == 422
    assert (await client.post("/api/groups", json={"name": "x", "color": "red"})).status_code == 422

    host = await create(client, groupId=child["id"])
    await client.delete(f"/api/groups/{child['id']}")
    assert (await client.get(f"/api/connections/{host['id']}")).json()["groupId"] is None
    assert (await client.get("/api/groups")).json()[0]["id"] == parent["id"]


async def test_templates(client: httpx.AsyncClient):
    template = (await client.post("/api/templates", json={"name": "Windows 运维", "config": {"os": "win", "auth": "vnc", "port": 5900}})).json()
    assert template["config"] == {"os": "win", "auth": "vnc", "port": 5900}
    assert (await client.post("/api/templates", json={"name": "坏", "config": {"password": "x"}})).status_code == 422
    assert (await client.post("/api/templates", json={"name": "坏", "config": {"port": 99999}})).status_code == 422
    renamed = await client.put(f"/api/templates/{template['id']}", json={"description": "说明"})
    assert renamed.json()["name"] == "Windows 运维" and renamed.json()["description"] == "说明"
    assert (await client.delete(f"/api/templates/{template['id']}")).json() == {"ok": True}


# ---------------- 设置 ----------------


async def test_settings_roundtrip(client: httpx.AsyncClient):
    settings = (await client.get("/api/settings")).json()
    assert settings["defaultQuality"] == "auto" and settings["fpsCap"] == 30 and isinstance(settings["shortcuts"], list)
    assert settings["scrollSpeed"] == 1, "滚轮速度默认一格对一格"
    saved = await client.put("/api/settings", json={"accent": "emerald", "fpsCap": 24, "scrollSpeed": 3, "macros": [{"name": "m", "keys": ["ctrl+c"]}]})
    assert saved.status_code == 200 and saved.json()["accent"] == "emerald" and saved.json()["fpsCap"] == 24
    assert saved.json()["scrollSpeed"] == 3
    assert saved.json()["defaultQuality"] == "auto", "部分更新不应清掉其他设置"
    for bad in ({"nope": 1}, {"accent": "neon"}, {"fpsCap": 0}, {"autoUpdate": "yes"}, {"scrollSpeed": 0}, {"scrollSpeed": 101}, {"scrollSpeed": "3"}):
        response = await client.put("/api/settings", json=bad)
        assert response.status_code == 422, bad


# ---------------- 安全 / 审计 ----------------


async def test_master_password_and_audit(client: httpx.AsyncClient):
    assert (await client.get("/api/security")).json() == {"masterPasswordSet": False}
    assert (await client.post("/api/security/master-password", json={"password": "123"})).status_code == 422
    assert (await client.post("/api/security/master-password", json={"password": "open-sesame"})).json() == {"ok": True}
    assert (await client.get("/api/security")).json() == {"masterPasswordSet": True}
    assert (await client.post("/api/security/verify", json={"password": "wrong"})).json() == {"ok": False}
    assert (await client.post("/api/security/verify", json={"password": "open-sesame"})).json() == {"ok": True}

    audit = (await client.get("/api/audit")).json()
    assert any(e["type"] == "security" and "主密码" in e["target"] for e in audit)
    assert any(e["type"] == "warn" for e in audit), "解锁失败应记入审计"
    assert all(e["type"] == "security" for e in (await client.get("/api/audit", params={"type": "security"})).json())
    assert (await client.get("/api/audit", params={"type": "bogus"})).status_code == 422
    assert (await client.delete("/api/audit")).json() == {"ok": True}

    assert (await client.delete("/api/security/master-password")).json() == {"ok": True}
    assert (await client.get("/api/security")).json() == {"masterPasswordSet": False}


# ---------------- 探测 / 连通性 ----------------


async def test_probe_and_connect_test(client: httpx.AsyncClient):
    async with FakeVnc() as vnc:
        online = await create(client, host="127.0.0.1", port=vnc.port)
        offline = await create(client, host="127.0.0.1", port=free_port())
        statuses = (await client.post("/api/probe", json={"ids": [online["id"], offline["id"], 424242]})).json()
        by_id = {s["id"]: s for s in statuses}
        assert by_id[online["id"]]["online"] is True and by_id[online["id"]]["rttMs"] >= 0
        assert by_id[offline["id"]] == {"id": offline["id"], "online": False, "rttMs": None}
        assert 424242 not in by_id

        ok = (await client.post("/api/connect/test", json={"host": "127.0.0.1", "port": vnc.port})).json()
        assert ok == {"ok": True, "rttMs": ok["rttMs"], "reason": None, "message": "连接正常", "banner": "RFB 003.008"}
        refused = (await client.post("/api/connect/test", json={"host": "127.0.0.1", "port": free_port()})).json()
        assert refused["ok"] is False and refused["reason"] == "refused"
        assert (await client.post("/api/connect/test", json={"host": "", "port": 5900})).status_code == 422

    async def bogus(reader, writer):
        try:
            writer.write(b"HTTP/1.1 400 Bad Request\r\n\r\n")
            await writer.drain()
        finally:
            writer.close()

    garbage = await asyncio.start_server(bogus, "127.0.0.1", 0)
    port = garbage.sockets[0].getsockname()[1]  # type: ignore[union-attr]
    try:
        result = (await client.post("/api/connect/test", json={"host": "127.0.0.1", "port": port})).json()
        assert result["ok"] is False and result["reason"] == "protocol"
    finally:
        garbage.close()
        await garbage.wait_closed()


async def test_lan_scan_and_wol(client: httpx.AsyncClient):
    async with FakeVnc() as vnc:
        found = (await client.post("/api/lan/scan", json={"cidr": "127.0.0.0/30", "ports": str(vnc.port), "mdns": False})).json()
        assert found == [{"host": "127.0.0.1", "port": vnc.port, "name": "", "source": "tcp"}]
    too_big = await client.post("/api/lan/scan", json={"cidr": "10.0.0.0/8"})
    assert too_big.status_code == 422
    assert (await client.post("/api/lan/scan", json={"cidr": "not-a-cidr"})).status_code == 422
    assert (await client.post("/api/wol", json={"mac": "nope"})).status_code == 422
    assert (await client.post("/api/wol", json={"mac": "AA:BB:CC:DD:EE:FF"})).json() == {"ok": True}


def test_local_addresses_never_resolve_the_hostname(monkeypatch):
    """枚举本机地址不能按主机名做域名解析。解析在 DNS 不响应的网络里要等好几秒（云主机、公司内网、连着 VPN 时都可能），
    后端又是单线程的，这期间所有远程画面都会冻住——GitHub 的 macOS 机器上实测，唤醒接口直接超时。
    这里把「取主机名」和「域名解析」都换成会报错的，必须照样拿得到地址。"""
    from app.services.network import local_cidr, local_ipv4_addresses

    def forbidden(*_args, **_kwargs):  # noqa: ANN002, ANN003
        raise AssertionError("枚举本机地址时不应该做域名解析")

    monkeypatch.setattr(socket, "getaddrinfo", forbidden)
    monkeypatch.setattr(socket, "gethostname", forbidden)
    addresses = local_ipv4_addresses()
    assert addresses, "网卡和出口地址都没枚举到"
    for ip in addresses:
        parsed = ipaddress.ip_address(ip)
        assert parsed.version == 4 and not parsed.is_loopback
    assert ipaddress.ip_network(local_cidr()).version == 4


async def test_scan_and_wol_enumerate_addresses_off_the_event_loop(client: httpx.AsyncClient, monkeypatch):
    """自动网段扫描和默认地址的唤醒都要先枚举本机地址。枚举是读系统信息的调用，放到线程里做，不占事件循环。
    把两个枚举函数换成会记下自己所在线程的，核对它们都不在事件循环的线程上。"""
    from app.services import network

    loop_thread = threading.get_ident()
    seen: dict[str, int] = {}

    def fake_cidr() -> str:
        seen["cidr"] = threading.get_ident()
        return "127.0.0.0/30"

    def fake_addresses() -> list[str]:
        seen["addresses"] = threading.get_ident()
        return []

    monkeypatch.setattr(network, "local_cidr", fake_cidr)
    monkeypatch.setattr(network, "local_ipv4_addresses", fake_addresses)
    async with FakeVnc() as vnc:
        scan = await client.post("/api/lan/scan", json={"ports": str(vnc.port), "mdns": False})
        assert scan.status_code == 200
        assert scan.json() == [{"host": "127.0.0.1", "port": vnc.port, "name": "", "source": "tcp"}]
    assert (await client.post("/api/wol", json={"mac": "AA:BB:CC:DD:EE:FF"})).json() == {"ok": True}
    assert seen["cidr"] != loop_thread, "自动网段扫描在事件循环的线程上枚举了本机地址"
    assert seen["addresses"] != loop_thread, "唤醒在事件循环的线程上枚举了本机地址"


# ---------------- 会话 ----------------


async def test_session_streams_frames_and_forwards_input(server: LiveServer, client: httpx.AsyncClient):
    async with FakeVnc() as vnc:
        vnc.queue([(C.ENCODING_RAW, (0, 0, 320, 200), H.bgrx(solid((10, 20, 30), 320, 200)))])
        host = await create(client, host="127.0.0.1", port=vnc.port)
        response = await client.post("/api/sessions", json={"connectionId": host["id"]})
        assert response.status_code == 201, response.text
        info = response.json()
        assert info["connectionId"] == host["id"] and (info["width"], info["height"]) == (320, 200)
        assert info["sessionId"] and info["desktopName"] == "Fake VNC"

        sessions = (await client.get("/api/sessions")).json()
        assert sessions[0]["sessionId"] == info["sessionId"] and sessions[0]["quality"] == "auto"

        url = server.ws(f"/ws/session/{info['sessionId']}?token={TOKEN}")
        async with ws_connect(url, max_size=None) as ws:
            ready = await recv_json(ws)
            assert ready["type"] == "ready" and (ready["width"], ready["height"]) == (320, 200)
            assert "raw" in ready["encodings"] and ready["desktopName"] == "Fake VNC"

            frame_id, rects, width, height, pixels = await recv_frame(ws, 5)
            assert (width, height) == (320, 200) and rects == [(0, 0, 320, 200)]
            assert pixels[0][:4] == bytes([10, 20, 30, 255]), "像素应是 RGBA"

            await ws.send(struct.pack("<BBI", 0x01, 1, 0x41))
            await ws.send(struct.pack("<BBHH", 0x02, 1, 5, 6))
            await ws.send(struct.pack("<BI", 0x05, 2) + b"hi")  # 剪贴板：类型、长度、UTF-8 内容
            await ws.send(struct.pack("<BH", 0x03, frame_id))
            await ws.send(json.dumps({"type": "ping", "t": 123}))
            assert await recv_json(ws) == {"type": "pong", "t": 123}

            keys = await vnc.wait_for("key", 1)
            pointers = await vnc.wait_for("pointer", 1)
            cut = await vnc.wait_for("cut_text", 1)
            assert keys[0][1:] == (0x41, True) and pointers[0][1:] == (1, 5, 6) and cut[0][1] == b"hi"

            stats = await recv_json(ws, "stats", timeout=4)
            assert {"fps", "rttMs", "frameMs", "kbps", "encoding"} <= set(stats) and stats["encoding"] in ("raw", "")
            assert isinstance(stats["frameMs"], int) and stats["frameMs"] >= 0  # 远程帧响应时间（毫秒）

            # 切换画质：此刻有更新请求还在途，不能立刻换像素格式（在途的那一帧可能已是新格式）
            await ws.send(json.dumps({"type": "quality", "level": "low"}))
            await asyncio.sleep(0.2)
            assert len([r for r in vnc.records if r[0] == "pixel_format"]) == 1
            # 画面一变，服务端回应挂起的请求：这一帧仍按旧的 32 位格式发送，像素要正确
            vnc.queue([(C.ENCODING_RAW, (100, 50, 40, 30), H.bgrx(solid((200, 100, 50), 40, 30)))])
            await vnc.wait_for("pixel_format", 2)
            assert vnc.client_pixel_format == RGB565.pack()
            _, rects, _, _, pixels = await recv_frame(ws, 5)
            assert rects == [(100, 50, 40, 30)] and pixels[0][:4] == bytes([200, 100, 50, 255])

        # 通道关闭后再显式关闭会话
        assert (await client.delete(f"/api/sessions/{info['sessionId']}")).json() == {"ok": True}
        assert (await client.get("/api/sessions")).json() == []
        assert (await client.delete(f"/api/sessions/{info['sessionId']}")).status_code == 404
        assert (await client.get(f"/api/connections/{host['id']}")).json()["lastConnected"] is not None
        audit = (await client.get("/api/audit")).json()
        assert {e["type"] for e in audit} >= {"connect", "disconnect", "system"}


def test_frame_is_sent_raw_unless_compression_pays_off():
    """发给渲染进程的帧：小帧和压不小的画面直接发原始数据（两头都省一次压缩 / 解压），压完不到一半才压缩。"""
    from app.services.session import FRAME_HEADER, PendingFrame, encode_frame

    def frame(pixels: bytes, size: tuple[int, int]) -> PendingFrame:
        return PendingFrame(size[0], size[1], [(0, 0, size[0], size[1])], [pixels], {})

    def uncompressed(frame_id: int, pixels: bytes, size: tuple[int, int] = (64, 64)) -> bytes:
        return FRAME_HEADER.pack(b"OVF2", frame_id, 1, size[0], size[1]) + struct.pack("<HHHH", 0, 0, *size) + pixels

    pixel = bytes([10, 20, 30, 255])
    assert encode_frame(7, frame(pixel, (1, 1))) == uncompressed(7, pixel, (1, 1)), "很小的帧不压缩"

    noise = os.urandom(64 * 64 * 4)
    assert encode_frame(8, frame(noise, (64, 64))) == uncompressed(8, noise), "没有规律的像素压不小，直接发原始数据"

    flat = pixel * (64 * 64)
    packed = encode_frame(9, frame(flat, (64, 64)))
    assert not packed.startswith(b"OVF2") and zlib.decompress(packed) == uncompressed(9, flat), "纯色画面压缩后小很多，发压缩的"
    assert len(packed) < len(flat) // 100


async def test_next_frame_waits_for_ack_and_merges_newer_picture(server: LiveServer, client: httpx.AsyncClient, monkeypatch):
    """上一帧没等到回执时不发下一帧：期间远程来的新画面合并成一帧，回执一到只发最新的那一份。"""
    import app.services.session as session_module

    monkeypatch.setattr(session_module, "ACK_TIMEOUT_MIN", 2.0)  # 测试期间不会因为超时放行
    async with FakeVnc() as vnc:
        # 假服务端每收到一次更新请求弹出一帧：先排好三帧——整屏，然后两个不同位置的小更新
        vnc.queue([(C.ENCODING_RAW, (0, 0, 320, 200), H.bgrx(solid((1, 2, 3), 320, 200)))])
        vnc.queue([(C.ENCODING_RAW, (10, 10, 20, 20), H.bgrx(solid((200, 0, 0), 20, 20)))])
        vnc.queue([(C.ENCODING_RAW, (200, 150, 40, 30), H.bgrx(solid((0, 200, 0), 40, 30)))])
        host = await create(client, host="127.0.0.1", port=vnc.port)
        info = (await client.post("/api/sessions", json={"connectionId": host["id"]})).json()
        url = server.ws(f"/ws/session/{info['sessionId']}?token={TOKEN}")
        async with ws_connect(url, max_size=None) as ws:
            await recv_json(ws, "ready")
            first_id, rects, _, _, _ = await recv_frame(ws)
            assert rects == [(0, 0, 320, 200)]

            # 一直不回执。第 4 次更新请求发出，说明后两次更新都已经收到并处理过了（连接时 1 次，之后每帧 1 次）
            await vnc.wait_for("update_request", 4)
            with pytest.raises(TimeoutError):
                await recv_frame(ws, 0.5)

            await ws.send(struct.pack("<BH", 0x03, first_id))
            merged_id, rects, _, _, pixels = await recv_frame(ws)
            assert merged_id != first_id and set(rects) == {(10, 10, 20, 20), (200, 150, 40, 30)}
            assert {p[:3] for p in pixels} == {bytes([200, 0, 0]), bytes([0, 200, 0])}
        await client.delete(f"/api/sessions/{info['sessionId']}")


async def test_frames_keep_flowing_when_ack_never_comes(server: LiveServer, client: httpx.AsyncClient, monkeypatch):
    """渲染进程一直不回执（页面被挂起、回执丢了）：等够超时时间就发下一帧，画面不会停住。"""
    import app.services.session as session_module

    monkeypatch.setattr(session_module, "ACK_TIMEOUT_MIN", 0.05)
    monkeypatch.setattr(session_module, "ACK_TIMEOUT_MAX", 0.2)
    async with FakeVnc() as vnc:
        vnc.queue([(C.ENCODING_RAW, (0, 0, 320, 200), H.bgrx(solid((1, 2, 3), 320, 200)))])
        reds = (60, 120, 180)
        colors = {bytes([red, 0, 0]) for red in reds}
        # 三个小更新在不同的位置：等待期间合并成一帧时，先来的不会被后来的盖掉
        for red, left in zip(reds, (0, 16, 32)):
            vnc.queue([(C.ENCODING_RAW, (left, 0, 8, 8), H.bgrx(solid((red, 0, 0), 8, 8)))])
        host = await create(client, host="127.0.0.1", port=vnc.port)
        info = (await client.post("/api/sessions", json={"connectionId": host["id"]})).json()
        url = server.ws(f"/ws/session/{info['sessionId']}?token={TOKEN}")
        async with ws_connect(url, max_size=None) as ws:
            await recv_json(ws, "ready")
            _, rects, _, _, _ = await recv_frame(ws, 3)
            assert rects == [(0, 0, 320, 200)]
            # 全程不发回执。等待期间到的更新会合并，所以不限定分几帧，只要求三次更新的画面最终都到了
            loop = asyncio.get_running_loop()
            deadline = loop.time() + 3
            seen = set()
            while seen != colors:
                assert loop.time() < deadline, "没有回执时画面不应该停住"
                _, _, _, _, pixels = await recv_frame(ws, max(0.1, deadline - loop.time()))
                seen.update(pixel[:3] for pixel in pixels)
        await client.delete(f"/api/sessions/{info['sessionId']}")


def test_adaptive_quality_only_counts_active_frames():
    """自适应画质只看画面连续变化时的帧：空闲后偶尔来的一帧等得久，是因为桌面没变化，不代表网络慢。"""
    from types import SimpleNamespace

    from app.services.session import SessionManager

    class FakeClient:
        def __init__(self) -> None:
            self.requests: list[str | None] = []

        def request_format(self, *, quality=None, encoding=None) -> None:  # noqa: ANN001
            self.requests.append(quality)

    def session() -> SimpleNamespace:
        return SimpleNamespace(
            adaptive=True,
            quality="auto",
            outstanding=0,
            request_sent_at=0.0,
            last_frame_at=0.0,
            slow_streak=0,
            fast_streak=0,
            adaptive_low=False,
            client=FakeClient(),
        )

    manager = SessionManager(None)  # type: ignore[arg-type]

    # 画面在连续变化，但每一帧都要等半秒：连续 5 帧后降到「极速省流」
    active = session()
    for i in range(1, 7):
        now = i * 0.6
        active.request_sent_at = now - 0.5
        manager._adapt(active, now)
        active.last_frame_at = now
    assert active.adaptive_low is True and active.client.requests == ["low"]

    # 降下来之后连续 120 帧都跟得上：升回去
    for _ in range(120):
        now += 0.05
        active.request_sent_at = now - 0.01
        manager._adapt(active, now)
        active.last_frame_at = now
    assert active.adaptive_low is False and active.client.requests == ["low", "auto"]

    # 桌面基本没变化：每 10 秒才来一帧，每帧都「等了很久」，画质不该被降
    idle = session()
    for i in range(1, 12):
        now = i * 10.0
        idle.request_sent_at = now - 9.9
        manager._adapt(idle, now)
        idle.last_frame_at = now
    assert idle.adaptive_low is False and idle.client.requests == []

    # 空闲打断慢的连击：连续 4 帧慢之后空闲一次，要重新数
    mixed = session()
    for i in range(1, 5):
        now = i * 0.6
        mixed.request_sent_at = now - 0.5
        manager._adapt(mixed, now)
        mixed.last_frame_at = now
    now += 30.0  # 用户停手 30 秒
    mixed.request_sent_at = now - 29.0
    manager._adapt(mixed, now)
    mixed.last_frame_at = now
    for i in range(1, 5):
        now += 0.6
        mixed.request_sent_at = now - 0.5
        manager._adapt(mixed, now)
        mixed.last_frame_at = now
    assert mixed.adaptive_low is False and mixed.client.requests == []

    # 用户关掉了自适应，或手动指定了画质：不做任何调整
    for off in ({"adaptive": False}, {"quality": "smooth"}):
        manual = session()
        for key, value in off.items():
            setattr(manual, key, value)
        manual.request_sent_at = 10.0 - 0.5
        manager._adapt(manual, 10.0)
        assert manual.client.requests == [] and manual.slow_streak == 0


async def test_session_requires_token_and_existing_session(server: LiveServer, client: httpx.AsyncClient):
    with pytest.raises(Exception):
        async with ws_connect(server.ws("/ws/session/abc")):
            pass
    with pytest.raises(Exception):
        async with ws_connect(server.ws(f"/ws/session/abc?token={TOKEN}")):
            pass
    assert (await client.post("/api/sessions", json={})).status_code == 422
    assert (await client.post("/api/sessions", json={"connectionId": 424242})).status_code == 404


@pytest.mark.parametrize(
    "securities, extra_request, status, code, extra",
    [
        ((C.SEC_VNC_AUTH,), {}, 401, "password_required", {}),
        ((C.SEC_VNC_AUTH,), {"password": "wrong"}, 401, "auth_failed", {}),
        ((5,), {}, 422, "unsupported_security", {"types": [5]}),
        ((), {}, 401, "auth_failed", {}),
    ],
)
async def test_session_auth_errors(client: httpx.AsyncClient, securities, extra_request, status, code, extra):
    async with FakeVnc(securities=securities) as vnc:
        host = await create(client, host="127.0.0.1", port=vnc.port, auth="vnc" if securities != () else "vnc")
        response = await client.post("/api/sessions", json={"connectionId": host["id"], **extra_request})
        assert response.status_code == status, response.text
        detail = response.json()["detail"]
        assert detail["code"] == code
        for key, value in extra.items():
            assert detail[key] == value
        assert (await client.get("/api/sessions")).json() == [], "失败的会话不应残留"
        left = await connections_to(vnc.port)
        assert left == [], "握手没走完，到对方的连接必须马上断开，不能等垃圾回收：" + describe_left(left)


async def test_auth_defaults_to_auto(client: httpx.AsyncClient):
    """不指定认证方式时默认「自动」：新建与导入的连接，无密码或有密码的服务端都能直接连。"""
    response = await client.post("/api/connections", json={"name": "默认", "host": "10.0.0.1"})
    assert response.status_code == 201 and response.json()["auth"] == "auto"
    assert (await client.post("/api/connections", json={"name": "x", "host": "10.0.0.1", "auth": "whatever"})).status_code == 422
    imported = await client.post("/api/backup/import", files={"file": ("a.vnc", b"host=10.2.2.2\n")})
    assert imported.json()["imported"] == 1, imported.text
    saved = {c["host"]: c["auth"] for c in (await client.get("/api/connections")).json()}
    assert saved == {"10.0.0.1": "auto", "10.2.2.2": "auto"}

    async with FakeVnc(securities=(C.SEC_NONE,)) as vnc:
        host = await create(client, host="127.0.0.1", port=vnc.port, auth="auto")
        response = await client.post("/api/sessions", json={"connectionId": host["id"]})
        assert response.status_code == 201, response.text
        await client.delete(f"/api/sessions/{response.json()['sessionId']}")

    async with FakeVnc(securities=(C.SEC_VNC_AUTH,)) as vnc:
        host = await create(client, host="127.0.0.1", port=vnc.port, auth="auto")
        response = await client.post("/api/sessions", json={"connectionId": host["id"]})
        assert response.status_code == 401 and response.json()["detail"]["code"] == "password_required"
        # 认证方式写死了「无认证」而服务端要密码：报错里把两边都写清楚
        pinned = await create(client, host="127.0.0.1", port=vnc.port, auth="none")
        response = await client.post("/api/sessions", json={"connectionId": pinned["id"]})
        assert response.status_code == 422
        message = response.json()["detail"]["message"]
        assert "VNC 密码" in message and "无认证" in message


async def test_session_network_errors(client: httpx.AsyncClient):
    host = await create(client, host="127.0.0.1", port=free_port())
    response = await client.post("/api/sessions", json={"connectionId": host["id"]})
    assert response.status_code == 502
    assert response.json()["detail"] == {"code": "host_unreachable", "message": response.json()["detail"]["message"], "reason": "refused"}

    async def bogus(reader, writer):
        try:
            writer.write(b"SSH-2.0-OpenSSH\r\n\r\n")
            await writer.drain()
        finally:
            writer.close()

    garbage = await asyncio.start_server(bogus, "127.0.0.1", 0)
    port = garbage.sockets[0].getsockname()[1]  # type: ignore[union-attr]
    try:
        bad = await create(client, host="127.0.0.1", port=port)
        response = await client.post("/api/sessions", json={"connectionId": bad["id"]})
        assert response.status_code == 502 and response.json()["detail"]["code"] == "protocol_error"
    finally:
        garbage.close()
        await garbage.wait_closed()
    left = await connections_to(port)
    assert left == [], "握手没走完，到对方的连接必须马上断开，不能等垃圾回收：" + describe_left(left)


async def test_adhoc_session(client: httpx.AsyncClient):
    async with FakeVnc() as vnc:
        response = await client.post(
            "/api/sessions", json={"adhoc": {"name": "临时", "host": "127.0.0.1", "port": vnc.port, "auth": "none"}}
        )
        assert response.status_code == 201
        assert response.json()["connectionId"] is None
        assert (await client.get("/api/connections")).json() == [], "临时连接不应入库"
        bad = await client.post("/api/sessions", json={"adhoc": {"name": "临时", "host": "x", "port": 0}})
        assert bad.status_code == 422


async def test_certificate_trust_is_persisted(client: httpx.AsyncClient, cert_files):
    cert, key, der = cert_files["fake-vnc.local"]
    fingerprint = certificate_fingerprint(der)
    async with FakeVnc(securities=(C.SEC_VENCRYPT,), vencrypt_subtypes=(C.SUB_X509_VNC,), password="pw", tls_cert=cert, tls_key=key) as vnc:
        host = await create(client, host="127.0.0.1", port=vnc.port, auth="x509")
        first = await client.post("/api/sessions", json={"connectionId": host["id"], "password": "pw"})
        assert first.status_code == 409
        detail = first.json()["detail"]
        assert detail["code"] == "untrusted_cert" and detail["fingerprint"] == fingerprint and detail["firstTime"] is True
        left = await connections_to(vnc.port)
        assert left == [], "等用户确认证书的这一次连接已经断开，不能一直挂着：" + describe_left(left)

        trusted = await client.post("/api/sessions", json={"connectionId": host["id"], "password": "pw", "trustFingerprint": True})
        assert trusted.status_code == 201, trusted.text
        stored = (await client.get(f"/api/connections/{host['id']}")).json()
        assert stored["trustedFingerprint"] == fingerprint

        again = await client.post("/api/sessions", json={"connectionId": host["id"], "password": "pw"})
        assert again.status_code == 201, "记住指纹后不再询问"
        await client.delete(f"/api/sessions/{again.json()['sessionId']}")

        cert2, key2, der2 = cert_files["fake-vnc-2.local"]
        vnc.tls_cert, vnc.tls_key = cert2, key2
        changed = await client.post("/api/sessions", json={"connectionId": host["id"], "password": "pw"})
        assert changed.status_code == 409
        assert changed.json()["detail"] == {
            "code": "cert_changed",
            "message": "服务端证书与之前信任的不一致",
            "fingerprint": certificate_fingerprint(der2),
            "previous": fingerprint,
            "subject": changed.json()["detail"]["subject"],
        }
        audit = (await client.get("/api/audit", params={"type": "security"})).json()
        assert any("信任" in e["detail"] for e in audit)


# ---------------- 备份 ----------------


async def test_backup_json_roundtrip(client: httpx.AsyncClient):
    group = (await client.post("/api/groups", json={"name": "备份组", "color": "#abcdef"})).json()
    await create(client, name="甲", host="10.0.0.1", groupId=group["id"], tags=["a", "b"], note="备注", favorite=True)
    await create(client, name="乙", host="10.0.0.2", sshTunnel=True, sshHost="jump.example.com", sshUser="ops")

    response = await client.post("/api/backup/export", json={"format": "json", "scope": "all"})
    assert response.status_code == 200 and response.headers["content-type"].startswith("application/json")
    assert "attachment" in response.headers["content-disposition"]
    payload = response.json()
    assert len(payload["connections"]) == 2 and payload["groups"][0]["name"] == "备份组"
    text = json.dumps(payload, ensure_ascii=False)
    assert "trustedFingerprint" not in text and "createdAt" not in text and "password" not in text.lower()

    favorites = (await client.post("/api/backup/export", json={"format": "json", "scope": "favorites"})).json()
    assert [c["name"] for c in favorites["connections"]] == ["甲"]

    # 清空后导回去：分组按名称找回，连接字段完整还原
    for c in (await client.get("/api/connections")).json():
        await client.delete(f"/api/connections/{c['id']}")
    imported = await client.post("/api/backup/import", files={"file": ("backup.json", response.content, "application/json")})
    assert imported.status_code == 200, imported.text
    assert imported.json()["imported"] == 2 and imported.json()["failed"] == 0
    restored = sorted((await client.get("/api/connections")).json(), key=lambda c: c["host"])
    assert restored[0]["name"] == "甲" and restored[0]["tags"] == ["a", "b"] and restored[0]["note"] == "备注"
    assert (await client.get(f"/api/groups/{restored[0]['groupId']}")).json()["name"] == "备份组"
    assert restored[1]["sshTunnel"] is True and restored[1]["sshHost"] == "jump.example.com" and restored[1]["sshPort"] == 22

    again = await client.post("/api/backup/import", files={"file": ("backup.json", response.content)}, data={"policy": "skip"})
    assert again.json()["imported"] == 0 and again.json()["skipped"] == 2
    overwrite = await client.post("/api/backup/import", files={"file": ("backup.json", response.content)}, data={"policy": "overwrite"})
    assert overwrite.json()["imported"] == 2


async def test_backup_csv(client: httpx.AsyncClient):
    group = (await client.post("/api/groups", json={"name": "办公室"})).json()
    await create(client, name="中文主机", host="192.168.1.10", port=5901, os="win", env="prod", tags=["x"], groupId=group["id"])
    response = await client.post("/api/backup/export", json={"format": "csv"})
    assert response.content.startswith(b"\xef\xbb\xbf"), "CSV 应带 BOM"
    rows = list(csv.DictReader(io.StringIO(response.content.decode("utf-8-sig"))))
    assert rows[0]["名称"] == "中文主机" and rows[0]["主机"] == "192.168.1.10" and rows[0]["分组"] == "办公室"
    assert "密码" not in response.text and "password" not in response.text.lower()

    for c in (await client.get("/api/connections")).json():
        await client.delete(f"/api/connections/{c['id']}")
    await client.delete(f"/api/groups/{group['id']}")
    result = await client.post("/api/backup/import", files={"file": ("x.csv", response.content, "text/csv")})
    assert result.json()["imported"] == 1
    back = (await client.get("/api/connections")).json()[0]
    assert back["os"] == "win" and back["env"] == "prod" and back["port"] == 5901
    assert (await client.get(f"/api/groups/{back['groupId']}")).json()["name"] == "办公室", "CSV 里的分组名应被重建"

    # 别的软件导出的英文表头 CSV
    foreign = b"name,host,port\nWeb-1,10.1.1.1,5900\n,10.1.1.2,\n"
    other = await client.post("/api/backup/import", files={"file": ("other.csv", foreign)})
    assert other.json()["imported"] == 2
    plain = [c for c in (await client.get("/api/connections")).json() if c["host"] == "10.1.1.2"][0]
    assert plain["port"] == 5900 and plain["name"] == "10.1.1.2"


async def test_backup_encrypted(client: httpx.AsyncClient):
    await create(client, host="10.0.0.9")
    weak = await client.post("/api/backup/export", json={"format": "ovnc", "password": "123"})
    assert weak.status_code == 422
    assert (await client.post("/api/backup/export", json={"format": "ovnc"})).status_code == 422
    blob = await client.post("/api/backup/export", json={"format": "ovnc", "password": "hunter2!"})
    assert blob.content.startswith(b"OVNC1") and b"10.0.0.9" not in blob.content

    for c in (await client.get("/api/connections")).json():
        await client.delete(f"/api/connections/{c['id']}")
    missing = await client.post("/api/backup/import", files={"file": ("x.ovnc", blob.content)})
    assert missing.status_code == 422
    wrong = await client.post("/api/backup/import", files={"file": ("x.ovnc", blob.content)}, data={"password": "nope"})
    assert wrong.status_code == 422 and "口令" in wrong.json()["detail"]["message"]
    ok = await client.post("/api/backup/import", files={"file": ("x.ovnc", blob.content)}, data={"password": "hunter2!"})
    assert ok.json()["imported"] == 1 and (await client.get("/api/connections")).json()[0]["host"] == "10.0.0.9"


@pytest.mark.parametrize(
    "filename, content, hosts",
    [
        ("a.vnc", b"host=10.2.2.2\nport=5901\nname=Lab\npassword=should-not-import\n", [("10.2.2.2", 5901, "Lab")]),
        ("bookmarks.vnc", b"[Web]\nhost=10.2.2.3\n\n[DB]\nhost=10.2.2.4:5950\n", [("10.2.2.3", 5900, "Web"), ("10.2.2.4", 5950, "DB")]),
        ("x.remmina", b"[remmina]\nname=Nas\nserver=10.2.2.5:5902\nusername=admin\npassword=ignored\n", [("10.2.2.5", 5902, "Nas")]),
    ],
)
async def test_import_foreign_formats(client: httpx.AsyncClient, filename, content, hosts):
    result = await client.post("/api/backup/import", files={"file": (filename, content)})
    assert result.json()["imported"] == len(hosts), result.text
    saved = {c["host"]: c for c in (await client.get("/api/connections")).json()}
    for host, port, name in hosts:
        assert (saved[host]["port"], saved[host]["name"]) == (port, name)


async def test_import_bad_files(client: httpx.AsyncClient):
    empty = await client.post("/api/backup/import", files={"file": ("a.json", b"[]")})
    assert empty.json() == {"imported": 0, "skipped": 0, "failed": 0, "details": ["文件里没有可导入的连接"]}
    assert (await client.post("/api/backup/import", files={"file": ("a.json", b"{broken")})).status_code == 422
    assert (await client.post("/api/backup/import", files={"file": ("a.bin", b"\x00\x01\x02")})).status_code == 422
    assert (await client.post("/api/backup/import", files={"file": ("a.csv", b"name,note\nx,y\n")})).status_code == 422
    invalid = await client.post("/api/backup/import", files={"file": ("a.json", json.dumps([{"name": "x", "host": "y", "port": 1}]).encode())}, data={"policy": "merge"})
    assert invalid.status_code == 422
    broken = await client.post("/api/backup/import", files={"file": ("a.csv", "name,host,port\n,10.0.0.1,not_a_port\n".encode())})
    assert broken.json()["failed"] == 1 and "无法导入" in broken.json()["details"][0]


async def test_import_into_target_group(client: httpx.AsyncClient):
    target = (await client.post("/api/groups", json={"name": "导入到这里"})).json()
    content = json.dumps({"groups": [{"id": 7, "name": "别处"}], "connections": [{"name": "x", "host": "10.5.5.5", "groupId": 7}]}).encode()
    result = await client.post("/api/backup/import", files={"file": ("a.json", content)}, data={"groupId": str(target["id"])})
    assert result.json()["imported"] == 1
    assert (await client.get("/api/connections")).json()[0]["groupId"] == target["id"]
    assert (await client.post("/api/backup/import", files={"file": ("a.json", content)}, data={"groupId": "999"})).status_code == 422


# ---------------- 连接级键位映射 / 分组探测开关 / 诊断包 ----------------


async def test_connection_can_override_keymap(client: httpx.AsyncClient):
    """某台主机可以单独指定键位映射；留空表示跟随全局设置。"""
    created = await create(client, keymap=[{"local": "Meta", "remote": "Control"}])
    assert created["keymap"] == [{"local": "Meta", "remote": "Control"}]
    assert (await client.get(f"/api/connections/{created['id']}")).json()["keymap"] == [{"local": "Meta", "remote": "Control"}]
    assert (await create(client, name="默认"))["keymap"] == []
    for bad in ([{"local": "Nope", "remote": "Control"}], [{"local": "Meta", "remote": "Nope"}], "meta", [{"local": "Meta"}]):
        response = await client.post("/api/connections", json={"name": "坏", "host": "10.0.0.1", "auth": "none", "keymap": bad})
        assert response.status_code == 422, bad


async def test_group_probe_switch(client: httpx.AsyncClient):
    group = (await client.post("/api/groups", json={"name": "不便扫描", "probe": False})).json()
    assert group["probe"] is False
    assert (await client.post("/api/groups", json={"name": "默认"})).json()["probe"] is True
    # 不带 probe 字段的更新不应把开关改掉
    renamed = await client.put(f"/api/groups/{group['id']}", json={"name": "不便扫描-改"})
    assert renamed.json()["probe"] is False and renamed.json()["name"] == "不便扫描-改"
    assert (await client.put(f"/api/groups/{group['id']}", json={"probe": True})).json()["probe"] is True


async def test_diagnostics_report_has_no_secrets(client: httpx.AsyncClient):
    await create(client, name="跳板", note="负责人张工")
    report = (await client.get("/api/diagnostics")).json()
    assert report["app"] == "OpenVNCForMe" and report["backend"]["python"]
    assert report["counts"]["connections"] == 1
    entry = report["connections"][0]
    assert entry["host"] == "10.0.0.1" and entry["note"] == "负责人张工"
    for forbidden in ("password", "trustedFingerprint", "sshPassword"):
        assert forbidden not in entry
    assert any(row["target"] == "诊断包" for row in report["audit"])


# ---------------- 剪贴板模式 / 证书策略 ----------------


@pytest.mark.parametrize("mode,sends,receives", [("both", True, True), ("send", True, False), ("recv", False, True), ("off", False, False)])
async def test_clipboard_mode_gates_each_direction(server: LiveServer, client: httpx.AsyncClient, mode, sends, receives):
    """剪贴板同步的四种设置：双向 / 仅发送 / 仅接收 / 关闭，各管各的方向。"""
    assert (await client.put("/api/settings", json={"clipMode": mode, "clipEncode": "utf8"})).status_code == 200
    async with FakeVnc() as vnc:
        vnc.queue([(C.ENCODING_RAW, (0, 0, 320, 200), H.bgrx(solid((10, 20, 30), 320, 200)))])
        host = await create(client, host="127.0.0.1", port=vnc.port)
        info = (await client.post("/api/sessions", json={"connectionId": host["id"]})).json()
        url = server.ws(f"/ws/session/{info['sessionId']}?token={TOKEN}")
        try:
            async with ws_connect(url, max_size=None) as ws:
                await recv_json(ws)
                await recv_frame(ws, 5)
                await ws.send(struct.pack("<BI", 0x05, len("本地内容".encode())) + "本地内容".encode())  # 本地 → 远程
                await vnc.send_cut_text("远程内容".encode())  # 远程 → 本地
                # 收一小段时间，把这期间界面收到的所有消息攒起来
                forwarded = []
                try:
                    while True:
                        raw = await asyncio.wait_for(ws.recv(), 0.4)
                        if isinstance(raw, str):
                            forwarded.append(json.loads(raw))
                except TimeoutError:
                    pass
            cut = [record for record in vnc.records if record[0] == "cut_text"]
            assert bool(cut) is sends, f"clipMode={mode}：本地 → 远程{'应' if sends else '不应'}发送"
            if sends:
                assert cut[0][1] == "本地内容".encode()
            clipboard = [message for message in forwarded if message.get("type") == "clipboard"]
            assert bool(clipboard) is receives, f"clipMode={mode}：远程 → 本地{'应' if receives else '不应'}转发"
            if receives:
                assert clipboard[0]["text"] == "远程内容"
        finally:
            await client.delete(f"/api/sessions/{info['sessionId']}")


@pytest.mark.parametrize(
    "setting,text,expected",
    [
        ("auto", "plain ascii", b"plain ascii"),
        ("gbk", "中文 Windows", "中文 Windows".encode("gbk")),  # 远程是 Windows：中文按 GBK 发（系统代码页）
        ("gbk", "本地内容", "本地内容".encode("gbk")),
        ("utf8", "本地内容", "本地内容".encode()),
    ],
)
def test_clipboard_outgoing_encoding(setting, text, expected):
    """发给远程的剪贴板：协议只能传单字节，中文按设置转成 GBK 或 UTF-8，ASCII 原样。"""
    assert encode_clipboard(text, setting) == expected


@pytest.mark.parametrize(
    "remote_os,setting,expected",
    [
        ("win", "auto", "gbk"),  # Windows 的服务端按系统代码页解释
        ("pi", "auto", "gbk"),
        ("other", "auto", "gbk"),
        ("mac", "auto", "utf8"),  # Mac 的屏幕共享按 UTF-8 解释：按 GBK 发过去，中文会被整段丢掉
        ("lin", "auto", "utf8"),
        ("mac", "gbk", "gbk"),  # 用户明确选了的，照选的来
        ("win", "utf8", "utf8"),
    ],
)
def test_clipboard_auto_encoding_follows_remote_os(remote_os, setting, expected):
    """剪贴板编码「自动」时按远程系统定：Mac / Linux 用 UTF-8，其余用 GBK。"""
    assert resolve_clip_encode(setting, remote_os) == expected


@pytest.mark.parametrize(
    "connection_os,security_type,expected",
    [
        ("mac", C.SEC_VNC_AUTH, "mac"),
        ("win", C.SEC_DH, "win"),  # 连接库里记了系统就以它为准
        ("other", C.SEC_DH, "mac"),  # 只记了「其他」、又 是用 ARD 连上的：Apple 的屏幕共享
        (None, C.SEC_DH, "mac"),
        ("other", C.SEC_VNC_AUTH, "other"),
        (None, C.SEC_NONE, "other"),
    ],
)
def test_remote_os_comes_from_connection_or_ard_auth(connection_os, security_type, expected):
    assert resolve_remote_os(connection_os, security_type) == expected


@pytest.mark.parametrize("remote_os,expected", [("mac", "本地内容".encode()), ("win", "本地内容".encode("gbk"))])
async def test_clipboard_outgoing_encoding_follows_connection_os(server: LiveServer, client: httpx.AsyncClient, remote_os, expected):
    """连起来看一遍：连接库里记着远程是 Mac，编码「自动」时中文按 UTF-8 发给服务端；记着 Windows 按 GBK。"""
    assert (await client.put("/api/settings", json={"clipEncode": "auto"})).status_code == 200
    async with FakeVnc() as vnc:
        vnc.queue([(C.ENCODING_RAW, (0, 0, 320, 200), H.bgrx(solid((10, 20, 30), 320, 200)))])
        host = await create(client, host="127.0.0.1", port=vnc.port, os=remote_os)
        info = (await client.post("/api/sessions", json={"connectionId": host["id"]})).json()
        assert info["remoteOs"] == remote_os, "开会话时告诉界面远程是什么系统（快捷键换算要用）"
        url = server.ws(f"/ws/session/{info['sessionId']}?token={TOKEN}")
        try:
            async with ws_connect(url, max_size=None) as ws:
                await recv_json(ws)
                await recv_frame(ws, 5)
                await ws.send(struct.pack("<BI", 0x05, len("本地内容".encode())) + "本地内容".encode())
                async with asyncio.timeout(3):
                    while not [record for record in vnc.records if record[0] == "cut_text"]:
                        await asyncio.sleep(0.05)
            cut = [record for record in vnc.records if record[0] == "cut_text"]
            assert cut[0][1] == expected
        finally:
            await client.delete(f"/api/sessions/{info['sessionId']}")


@pytest.mark.parametrize(
    "data,expected",
    [("远程内容".encode(), "远程内容"), ("远程内容".encode("gbk"), "远程内容"), (b"caf\xe9", "café"), ("中文 caf\xe9".encode("gbk"), "中文 café")],
)
def test_clipboard_incoming_encoding(data, expected):
    """远程发来的剪贴板：自动依次试 UTF-8、GBK、Latin-1，中文不能乱码。"""
    assert decode_clipboard(data, "auto") == expected
    assert decode_clipboard("中文".encode("gbk"), "gbk") == "中文"


async def test_strict_certificate_policy_rejects_self_signed_certificates(client: httpx.AsyncClient, cert_files):
    """证书策略「严格」：只接受系统信任的证书链。自签名证书一律拒绝，现场确认、已记住的指纹都不管用。"""
    cert, key, der = cert_files["fake-vnc.local"]
    fingerprint = certificate_fingerprint(der)
    assert (await client.put("/api/settings", json={"certPolicy": "strict"})).status_code == 200
    async with FakeVnc(securities=(C.SEC_VENCRYPT,), vencrypt_subtypes=(C.SUB_X509_VNC,), password="pw", tls_cert=cert, tls_key=key) as vnc:
        host = await create(client, host="127.0.0.1", port=vnc.port, auth="x509")
        for extra in ({}, {"trustFingerprint": True}):
            refused = await client.post("/api/sessions", json={"connectionId": host["id"], "password": "pw", **extra})
            assert refused.status_code == 409, refused.text
            detail = refused.json()["detail"]
            assert detail["code"] == "untrusted_cert" and detail["strict"] is True and detail["fingerprint"] == fingerprint
            assert detail["detail"], "应带上证书校验没通过的原因"
        assert (await client.get(f"/api/connections/{host['id']}")).json()["trustedFingerprint"] in ("", None), "严格策略下不能顺手记下指纹"

        # 事先记下指纹也没用：严格策略只认系统信任的证书链
        pinned = await client.put(f"/api/connections/{host['id']}", json={**host, "trustedFingerprint": fingerprint})
        assert pinned.status_code == 200, pinned.text
        still = await client.post("/api/sessions", json={"connectionId": host["id"], "password": "pw"})
        assert still.status_code == 409 and still.json()["detail"]["firstTime"] is False

        # 换回「警告并确认」：记下过的指纹生效，不再询问
        assert (await client.put("/api/settings", json={"certPolicy": "warn"})).status_code == 200
        accepted = await client.post("/api/sessions", json={"connectionId": host["id"], "password": "pw"})
        assert accepted.status_code == 201, accepted.text
        await client.delete(f"/api/sessions/{accepted.json()['sessionId']}")


def test_mdns_handler_matches_zeroconf_call_convention():
    """zeroconf 一律用关键字参数调用 mDNS 回调，参数名必须叫 zeroconf / service_type / name / state_change。

    以前参数名写错，每来一个服务事件就抛 TypeError 并被事件循环吞掉，mDNS 发现看起来像「局域网里没有设备」。
    """
    from zeroconf import ServiceStateChange

    from app.services.network import _mdns_service_handler

    queue: asyncio.Queue = asyncio.Queue()
    handler = _mdns_service_handler(queue)
    for name, change in (
        ("客厅的 Mac._rfb._tcp.local.", ServiceStateChange.Added),
        ("树莓派._rfb._tcp.local.", ServiceStateChange.Updated),
        ("下线的设备._rfb._tcp.local.", ServiceStateChange.Removed),
    ):
        handler(zeroconf=object(), service_type="_rfb._tcp.local.", name=name, state_change=change)
    assert [queue.get_nowait(), queue.get_nowait()] == ["客厅的 Mac._rfb._tcp.local.", "树莓派._rfb._tcp.local."]
    assert queue.empty(), "下线的服务不该再去解析"


async def test_mdns_scan_reports_services_visible_on_this_network():
    """真刀真枪的 mDNS：当前网络里有设备广播 _rfb._tcp 时，mdns_scan 必须把它列出来。

    先用 zeroconf 自己看一眼（不连任何设备）；这个网络里没有这类广播时跳过——组播在不少网络里不可用。
    """
    pytest.importorskip("zeroconf.asyncio")
    from zeroconf import ServiceStateChange
    from zeroconf.asyncio import AsyncServiceBrowser, AsyncZeroconf

    from app.services.network import mdns_scan

    seen: set[str] = set()

    def on_service(zeroconf, service_type, name, state_change=None):  # noqa: ANN001
        if state_change is not ServiceStateChange.Removed:
            seen.add(name)

    async with AsyncZeroconf() as zc:
        browser = AsyncServiceBrowser(zc.zeroconf, "_rfb._tcp.local.", handlers=[on_service])
        await asyncio.sleep(2.5)
        await browser.async_cancel()
    if not seen:
        pytest.skip("当前网络里没有广播 _rfb._tcp 的设备，mDNS 这一项在这里验证不到")

    found = await mdns_scan(4.0)
    assert [entry for entry in found if entry["source"] == "mdns" and entry["host"]], found
    assert all(entry["port"] > 0 for entry in found)
