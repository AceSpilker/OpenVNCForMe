"""SFTP 文件传输与 SSH 跳板测试：进程内起真实的 asyncssh SSH / SFTP 服务端，走完整链路。"""
from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote

import asyncssh
import httpx
import pytest
from websockets.asyncio.client import connect as ws_connect

import helpers as H
from app.errors import ApiError
from app.rfb import const as C
from app.services.sftp import SftpManager
from fake_vnc import FakeVnc
from test_decoders import solid
from test_api import TOKEN, LiveServer, create, parse_frame, recv_json

PASSWORD = "sftp-pass"
BIG = bytes(range(256)) * 4096  # 1 MiB


class PasswordServer(asyncssh.SSHServer):
    """只接受固定密码的测试用 SSH 服务端，并允许 TCP 端口转发（asyncssh 默认拒绝转发）。"""

    def password_auth_supported(self) -> bool:
        return True

    def validate_password(self, username: str, password: str) -> bool:
        return password == PASSWORD

    def connection_requested(self, dest_host: str, dest_port: int, orig_host: str, orig_port: int) -> bool:
        return True


def start_ssh(root: Path, port: int = 0):  # noqa: ANN201 - 返回协程，由调用方 await
    return asyncssh.create_server(
        PasswordServer,
        "127.0.0.1",
        port,
        server_host_keys=[asyncssh.generate_private_key("ssh-ed25519")],
        sftp_factory=lambda chan: asyncssh.SFTPServer(chan, chroot=str(root)),
    )


@dataclass
class Lab:
    http: httpx.AsyncClient
    live: LiveServer
    handle: str
    root: Path
    sshd: object
    port: int

    async def restart_with_new_host_key(self) -> None:
        """模拟跳板机重装：同一端口、不同的主机密钥。"""
        # 先断开后端还持有的 SFTP 连接：wait_closed() 要等所有连接都结束才返回
        await self.http.delete(f"/api/sftp/{self.handle}")
        self.sshd.close()  # type: ignore[attr-defined]
        await self.sshd.wait_closed()  # type: ignore[attr-defined]
        self.sshd = await start_ssh(self.root, self.port)


@pytest.fixture()
async def lab(tmp_path, monkeypatch):
    monkeypatch.setenv("OPENVNC_TOKEN", TOKEN)
    monkeypatch.setenv("OPENVNC_DATA_DIR", str(tmp_path))
    from app.main import create_app

    root = tmp_path / "remote"
    root.mkdir()
    (root / "hello.txt").write_bytes(b"hello sftp\n")
    (root / "中文 文件.bin").write_bytes(BIG)
    (root / "sub").mkdir()
    sshd = await start_ssh(root)
    live = await LiveServer(create_app(tmp_path / "test.db")).start()
    async with httpx.AsyncClient(base_url=live.base_url, headers={"X-App-Token": TOKEN}, timeout=20) as http:
        port = sshd.get_port()
        response = await connect(http, port)
        assert response.status_code == 201, response.text
        current = Lab(http, live, response.json()["handle"], root, sshd, port)
        yield current
    await live.stop()
    # 关「当前的」服务端：测试可能中途换过主机密钥重启（restart_with_new_host_key），最初的那个已经关掉了
    current.sshd.close()
    await current.sshd.wait_closed()


async def connect(http: httpx.AsyncClient, port: int, **overrides) -> httpx.Response:
    body = {"host": "127.0.0.1", "port": port, "username": "tester", "password": PASSWORD, **overrides}
    return await http.post("/api/sftp/connect", json=body)


def ws_url(live: LiveServer, handle: str) -> str:
    return f"{live.ws(f'/ws/sftp/{handle}')}?token={TOKEN}"


async def ws_send(ws, message: dict) -> dict:  # noqa: ANN001 - 发一条控制消息，读回一条应答
    await ws.send(json.dumps(message))
    return await recv_json(ws)


# ---------------- 建立连接 ----------------


async def test_connect_validation_and_host_key_trust(lab: Lab):
    http, handle, port = lab.http, lab.handle, lab.port
    # 密码不对：单独用一个错误码报回来，界面据此弹出「输入 SSH 密码」；
    # 这回连的是主机本身而不是跳板机，文字里不能说「跳板机」
    wrong = await connect(http, port, password="wrong")
    detail = wrong.json()["detail"]
    assert wrong.status_code == 401 and detail["code"] == "ssh_auth"
    assert "认证失败" in detail["message"] and "跳板机" not in detail["message"]
    bad = await http.post("/api/sftp/connect", json={"host": "127.0.0.1", "port": "abc"})
    assert bad.status_code == 422 and bad.json()["detail"]["code"] == "validation"
    assert (await http.post("/api/sftp/connect", json={"port": 22})).status_code == 422
    assert (await http.post("/api/sftp/connect", json={"host": "x", "port": 70000})).status_code == 422

    # 令牌：缺失或不匹配都是 401；不存在的句柄是 404
    async with httpx.AsyncClient(base_url=lab.live.base_url, timeout=10) as anon:
        assert (await anon.get(f"/api/sftp/{handle}/download", params={"path": "/hello.txt"})).status_code == 401
    assert (await http.get("/api/sftp/nope/download", params={"path": "/hello.txt"})).status_code == 404

    # 首次连接时记下了主机密钥；之后再连同一台不需要重新信任
    known_hosts = lab.live.app.state.sftp.known_hosts
    known = known_hosts.read_text()
    assert f"[127.0.0.1]:{port}" in known and "ssh-ed25519" in known
    second = await connect(http, port)
    assert second.status_code == 201 and known_hosts.read_text() == known
    assert (await http.delete(f"/api/sftp/{second.json()['handle']}")).json() == {"ok": True}

    # 断开后句柄失效
    assert (await http.delete(f"/api/sftp/{handle}")).json() == {"ok": True}
    assert (await http.get(f"/api/sftp/{handle}/download", params={"path": "/hello.txt"})).status_code == 404


async def test_changed_host_key_is_rejected(lab: Lab):
    """跳板机主机密钥变了（可能遭到中间人攻击）：拒绝连接，并说明怎么处理。"""
    await lab.restart_with_new_host_key()
    response = await connect(lab.http, lab.port)
    assert response.status_code == 502
    assert response.json()["detail"]["code"] == "ssh_failed"
    assert "不一致" in response.json()["detail"]["message"]
    # 旧记录还在，没有被新密钥覆盖
    known = lab.live.app.state.sftp.known_hosts.read_text()
    assert known.count(f"[127.0.0.1]:{lab.port}") == 1 and "ssh-ed25519" in known


# ---------------- HTTP 流式传输 ----------------


async def test_http_download_streams_exact_bytes(lab: Lab):
    http, handle = lab.http, lab.handle
    response = await http.get(f"/api/sftp/{handle}/download", params={"path": "/中文 文件.bin"})
    assert response.status_code == 200
    assert response.content == BIG
    assert response.headers["content-length"] == str(len(BIG))
    disposition = response.headers["content-disposition"]
    assert disposition.startswith("attachment;") and "filename*=UTF-8''" in disposition
    assert unquote(disposition.split("filename*=UTF-8''")[1]) == "中文 文件.bin"  # 中文名按 RFC 5987 还原
    audit = (await http.get("/api/audit")).json()
    assert any(entry["type"] == "file" and "下载" in entry["detail"] for entry in audit)
    # 传完后连接空闲，可以继续下载
    again = await http.get(f"/api/sftp/{handle}/download", params={"path": "/hello.txt"})
    assert again.content == b"hello sftp\n"


async def test_http_upload_writes_request_stream_to_remote(lab: Lab):
    http, handle, root = lab.http, lab.handle, lab.root
    payload = bytes((i * 7 + 3) % 256 for i in range(3 * 1024 * 1024 + 17))
    response = await http.put(f"/api/sftp/{handle}/upload", params={"path": "/sub/uploaded.bin"}, content=payload)
    assert response.status_code == 200 and response.json() == {"ok": True, "bytes": len(payload)}
    assert (root / "sub" / "uploaded.bin").read_bytes() == payload
    # 覆盖写
    response = await http.put(f"/api/sftp/{handle}/upload", params={"path": "/sub/uploaded.bin"}, content=b"short")
    assert response.json()["bytes"] == 5 and (root / "sub" / "uploaded.bin").read_bytes() == b"short"


async def test_transfer_errors(lab: Lab):
    http, handle = lab.http, lab.handle
    directory = await http.get(f"/api/sftp/{handle}/download", params={"path": "/sub"})
    assert directory.status_code == 422 and "目录" in directory.json()["detail"]["message"]
    missing = await http.get(f"/api/sftp/{handle}/download", params={"path": "/no-such-file"})
    assert missing.status_code == 502 and missing.json()["detail"]["code"] == "sftp_failed"
    assert "不存在" in missing.json()["detail"]["message"]
    assert (await http.get(f"/api/sftp/{handle}/download")).status_code == 422  # 缺少路径
    assert (await http.put(f"/api/sftp/{handle}/upload", content=b"x")).status_code == 422
    # 往不存在的目录里上传
    orphan = await http.put(f"/api/sftp/{handle}/upload", params={"path": "/nope/x.txt"}, content=b"x")
    assert orphan.status_code == 502 and orphan.json()["detail"]["code"] == "sftp_failed"
    # 出错之后连接照常可用
    assert (await http.get(f"/api/sftp/{handle}/download", params={"path": "/hello.txt"})).content == b"hello sftp\n"


async def test_only_one_transfer_at_a_time_and_aborted_upload(lab: Lab):
    http, handle = lab.http, lab.handle
    manager: SftpManager = lab.live.app.state.sftp
    _, _, body = await manager.download_stream(handle, "/hello.txt")
    assert await body.__anext__() == b"hello sftp\n"  # 流还开着：连接处于「下载中」
    busy = await http.get(f"/api/sftp/{handle}/download", params={"path": "/hello.txt"})
    assert busy.status_code == 422 and "正在进行" in busy.json()["detail"]["message"]
    assert (await http.put(f"/api/sftp/{handle}/upload", params={"path": "/x"}, content=b"x")).status_code == 422
    with pytest.raises(StopAsyncIteration):
        await body.__anext__()
    # 流结束后连接恢复空闲
    assert (await http.get(f"/api/sftp/{handle}/download", params={"path": "/hello.txt"})).content == b"hello sftp\n"

    # 上传中途断开：删掉传了一半的文件，连接恢复空闲
    async def broken_stream():
        yield b"first chunk"
        raise ConnectionError("client went away")

    with pytest.raises(ApiError) as info:
        await manager.stream_upload(handle, "/sub/partial.bin", broken_stream())
    assert info.value.status == 502 and info.value.code == "sftp_failed"
    assert not (lab.root / "sub" / "partial.bin").exists()
    assert (await http.get(f"/api/sftp/{handle}/download", params={"path": "/hello.txt"})).content == b"hello sftp\n"


# ---------------- WebSocket 控制通道与小文件传输 ----------------


async def test_websocket_listing_and_operations(lab: Lab):
    root = lab.root
    async with ws_connect(ws_url(lab.live, lab.handle)) as ws:
        await ws.send(json.dumps({"type": "list", "path": "/"}))
        listing = await recv_json(ws, "entries")
        assert listing["path"] == "/"
        names = {entry["name"]: entry for entry in listing["entries"]}
        assert set(names) == {"hello.txt", "中文 文件.bin", "sub"}
        assert names["sub"]["isDir"] is True and names["hello.txt"]["size"] == len(b"hello sftp\n")
        assert names["hello.txt"]["mtime"] > 0

        await ws.send(json.dumps({"type": "mkdir", "path": "/new-dir"}))
        assert (await recv_json(ws, "done"))["transfer"] == "mkdir"
        assert (root / "new-dir").is_dir()

        await ws.send(json.dumps({"type": "rename", "path": "/new-dir", "to": "/renamed"}))
        await recv_json(ws, "done")
        assert (root / "renamed").is_dir()

        (root / "renamed" / "deep").mkdir()
        (root / "renamed" / "deep" / "file").write_bytes(b"1")
        await ws.send(json.dumps({"type": "delete", "path": "/renamed"}))
        await recv_json(ws, "done")
        assert not (root / "renamed").exists()

        failure = await ws_send(ws, {"type": "delete", "path": "/no-such"})
        assert failure["type"] == "error" and "不存在" in failure["message"]
        await ws.send("not json at all")  # 垃圾消息直接忽略
        listing = await ws_send(ws, {"type": "list", "path": "/sub"})
        assert listing["type"] == "entries" and listing["entries"] == []


async def test_websocket_small_file_transfers(lab: Lab):
    root = lab.root
    async with ws_connect(ws_url(lab.live, lab.handle), max_size=8 * 1024 * 1024) as ws:
        await ws.send(json.dumps({"type": "download", "path": "/中文 文件.bin"}))
        begin = await recv_json(ws, "download-begin")
        assert begin["size"] == len(BIG)
        received = b""
        while True:
            message = await ws.recv()
            if isinstance(message, bytes):
                received += message
            else:
                assert json.loads(message) == {"type": "done", "transfer": "download", "bytes": len(BIG)}
                break
        assert received == BIG

        await ws.send(json.dumps({"type": "upload", "path": "/sub/from-ws.bin", "size": 11}))
        await ws.send(BIG[:5])
        await ws.send(BIG[5:11])
        await ws.send(b"ignored")  # 传完之后的多余数据直接丢弃
        assert (await recv_json(ws, "done"))["transfer"] == "upload"
        assert (root / "sub" / "from-ws.bin").read_bytes() == BIG[:11]

        assert (await ws_send(ws, {"type": "upload", "path": "/x", "size": -1}))["type"] == "error"
        assert (await ws_send(ws, {"type": "download"}))["message"] == "缺少路径"


# ---------------- 经 SSH 跳板连接 VNC ----------------


async def test_vnc_session_through_ssh_tunnel(lab: Lab):
    async with FakeVnc() as vnc:
        vnc.queue([(C.ENCODING_RAW, (0, 0, 320, 200), H.bgrx(solid((10, 20, 30), 320, 200)))])
        host = await create(
            lab.http,
            name="经跳板",
            host="127.0.0.1",
            port=vnc.port,
            sshTunnel=True,
            sshHost="127.0.0.1",
            sshPort=lab.port,
            sshUser="tester",
        )
        response = await lab.http.post("/api/sessions", json={"connectionId": host["id"], "sshPassword": PASSWORD})
        assert response.status_code == 201, response.text
        info = response.json()
        url = lab.live.ws(f"/ws/session/{info['sessionId']}?token={TOKEN}")
        async with ws_connect(url, max_size=None) as ws:
            ready = await recv_json(ws)
            assert ready["type"] == "ready" and (ready["width"], ready["height"]) == (320, 200)
            _, rects, _, _, pixels = parse_frame(await asyncio.wait_for(ws.recv(), 5))
            assert rects == [(0, 0, 320, 200)] and pixels[0][:4] == bytes([10, 20, 30, 255])
        assert (await lab.http.delete(f"/api/sessions/{info['sessionId']}")).json() == {"ok": True}

        # 连通性测试经同一个跳板：连接配置里的跳板端口生效，测完 SSH 连接会关掉
        test = await lab.http.post(
            "/api/connect/test",
            json={
                "host": "127.0.0.1",
                "port": vnc.port,
                "sshTunnel": True,
                "sshHost": "127.0.0.1",
                "sshPort": lab.port,
                "sshUser": "tester",
                "sshPassword": PASSWORD,
            },
        )
        assert test.status_code == 200 and test.json()["ok"] is True and test.json()["banner"] == "RFB 003.008"

        # 跳板机密码错误：用 ssh_auth 报回来，界面据此让用户现场补密码
        response = await lab.http.post("/api/sessions", json={"connectionId": host["id"], "sshPassword": "wrong"})
        assert response.status_code == 401 and response.json()["detail"]["code"] == "ssh_auth"
        # 主机密钥变化后同样拒绝
        await lab.restart_with_new_host_key()
        response = await lab.http.post("/api/sessions", json={"connectionId": host["id"], "sshPassword": PASSWORD})
        assert response.status_code == 502 and "不一致" in response.json()["detail"]["message"]
