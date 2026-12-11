"""SSH 跳板的私钥认证：无口令私钥、带口令私钥（OpenSSH / PEM 两种格式）、多跳跳板。

进程内起真实的 asyncssh 服务端，走完整链路：文件传输、经隧道的远程会话、连通性测试三个入口都覆盖。
"""
from __future__ import annotations

import asyncio
import base64
import json
from dataclasses import dataclass, field
from pathlib import Path

import asyncssh
import httpx
import pytest
from websockets.asyncio.client import connect as ws_connect

import helpers as H
from app.errors import error_from_rfb
from app.rfb import const as C
from app.services.ssh import SshAuthError, SshError, connect_ssh, parse_hops
from fake_vnc import FakeVnc
from test_api import TOKEN, LiveServer, create, parse_frame, recv_json
from test_decoders import solid

PASSPHRASE = "key-pass"

# ssh-keygen 生成的测试用带口令私钥（ed25519、OpenSSH 格式、口令 key-pass），只给测试用
ENCRYPTED_OPENSSH_KEY = """-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAACmFlczI1Ni1jdHIAAAAGYmNyeXB0AAAAGAAAABB1c4plFL
eDVRA0FTxRO9YHAAAAGAAAAAEAAAAzAAAAC3NzaC1lZDI1NTE5AAAAIDRCkrRRCaV501Ah
+K1qTELlq6iyHb7gvp0II6saSxplAAAAoDaLzTauY+sin7gkba8JD6CfYqCeCDC8buR2zf
RWSJAdvLMfTC15Q4aNdeUoeEJ6MJM+dokkKwrN5aqNIP3Ysu2sBSrseSfxlM6IekMVHebM
jBLct0+Stk9xWP/0fpR51YcN3DKoSI4RtKZg6BH1GLZ7DzR53bBYD4XThW7SzlhOh5Js5m
zeHDcU7/IuG4zrm7sd5PhMobWJ/0Pc3pjZsLo=
-----END OPENSSH PRIVATE KEY-----
"""


class KeyServer(asyncssh.SSHServer):
    """测试用 SSH 服务端：公钥认证必开，密码认证可选；记下每一跳实际用到的认证方式。"""

    def __init__(self, user: str, authorized: set[bytes], password: str | None) -> None:
        self.user = user
        self.authorized = authorized
        self.password = password
        self.auths: list[str] = []
        self.lost = 0  # 已经断开的连接数

    def connection_lost(self, exc) -> None:  # noqa: ANN001
        self.lost += 1

    def begin_auth(self, username: str) -> bool:  # noqa: ARG002
        return True

    def password_auth_supported(self) -> bool:
        return self.password is not None

    def validate_password(self, username: str, password: str) -> bool:
        ok = username == self.user and password == self.password
        self.auths.append("password" if ok else "password-rejected")
        return ok

    def public_key_auth_supported(self) -> bool:
        return True

    def validate_public_key(self, username: str, key) -> bool:  # noqa: ANN001 - asyncssh.SSHKey
        ok = username == self.user and public_line(key) in self.authorized
        self.auths.append("public-key" if ok else "public-key-rejected")
        return ok

    def session_requested(self) -> bool:
        return False

    def connection_requested(self, dest_host, dest_port, orig_host, orig_port) -> bool:  # noqa: ANN001
        return True


async def start_key_server(user="tester", password=None, sftp_root: Path | None = None, authorized=None):
    """起一台只接受指定公钥的 SSH 服务端；authorized 为空时谁的公钥都不收。"""
    state = KeyServer(user, set(authorized or []), password)
    server = await asyncssh.create_server(
        lambda: state,
        "127.0.0.1",
        0,
        server_host_keys=[asyncssh.generate_private_key("ssh-ed25519")],
        sftp_factory=(lambda chan: asyncssh.SFTPServer(chan, chroot=str(sftp_root))) if sftp_root else None,
    )
    return state, server


def public_line(key) -> bytes:  # noqa: ANN001 - asyncssh.SSHKey
    """授权列表里用的公钥：只取算法和公钥本体。协议里传过来的公钥不带注释（ssh-keygen -C 写的注释只在文件里）。"""
    return b" ".join(key.export_public_key("openssh").split()[:2])


def accepted(state: KeyServer) -> int:
    return state.auths.count("public-key")


async def wait_lost(*servers: KeyServer, minimum: int = 1) -> None:
    """等服务端看到连接断开。连着不断就是泄漏：连接一直挂在跳板机上。"""
    deadline = asyncio.get_running_loop().time() + 5
    while any(state.lost < minimum for state in servers) and asyncio.get_running_loop().time() < deadline:
        await asyncio.sleep(0.05)
    assert all(state.lost >= minimum for state in servers), f"连接没有断开：{[state.lost for state in servers]}"


@dataclass
class Keys:
    plain: Path  # 无口令的 OpenSSH 格式私钥
    enc_openssh: Path  # 带口令的 OpenSSH 格式私钥（ssh-keygen 默认生成的就是这种）
    enc_pem: Path  # 带口令的 PEM（PKCS#8）私钥
    authorized: set[bytes] = field(default_factory=set)


def write_keys(folder: Path) -> Keys:
    generated = asyncssh.generate_private_key("ssh-ed25519")
    encrypted = asyncssh.import_private_key(ENCRYPTED_OPENSSH_KEY.encode(), passphrase=PASSPHRASE)
    pem_key = asyncssh.generate_private_key("ssh-rsa", key_size=2048)
    folder.mkdir(parents=True, exist_ok=True)
    keys = Keys(folder / "id_plain", folder / "id_encrypted", folder / "id_encrypted_pem")
    keys.plain.write_bytes(generated.export_private_key("openssh"))
    keys.enc_openssh.write_bytes(ENCRYPTED_OPENSSH_KEY.encode())
    keys.enc_pem.write_bytes(pem_key.export_private_key("pkcs8-pem", passphrase=PASSPHRASE, cipher_name="aes256-cbc"))
    keys.authorized = {public_line(generated), public_line(encrypted), public_line(pem_key)}
    assert keys.enc_pem.read_bytes().startswith(b"-----BEGIN ENCRYPTED PRIVATE KEY-----")
    return keys


@dataclass
class Lab:
    http: httpx.AsyncClient
    live: LiveServer
    keys: Keys
    servers: list  # asyncssh 监听对象
    key_only: KeyServer
    key_only_port: int


@pytest.fixture()
async def lab(tmp_path, monkeypatch):
    monkeypatch.setenv("OPENVNC_TOKEN", TOKEN)
    monkeypatch.setenv("OPENVNC_DATA_DIR", str(tmp_path))
    from app.main import create_app

    keys = write_keys(tmp_path / "keys")
    root = tmp_path / "remote"
    root.mkdir()
    (root / "hello.txt").write_bytes(b"hello sftp\n")
    key_only, server = await start_key_server(sftp_root=root, authorized=keys.authorized)
    servers = [server]
    live = await LiveServer(create_app(tmp_path / "test.db")).start()
    async with httpx.AsyncClient(base_url=live.base_url, headers={"X-App-Token": TOKEN}, timeout=30) as http:
        yield Lab(http, live, keys, servers, key_only, server.get_port())
    await live.stop()
    for item in servers:
        item.close()
    await asyncio.wait_for(asyncio.gather(*(item.wait_closed() for item in servers), return_exceptions=True), 5)


async def sftp_connect(http: httpx.AsyncClient, port: int, **overrides) -> httpx.Response:
    body = {"host": "127.0.0.1", "port": port, "username": "tester", **overrides}
    return await http.post("/api/sftp/connect", json=body)


def ws_url(live: LiveServer, handle: str) -> str:
    return f"{live.ws(f'/ws/sftp/{handle}')}?token={TOKEN}"


async def listing(lab: Lab, handle: str) -> list[str]:
    async with ws_connect(ws_url(lab.live, handle)) as ws:
        await ws.send(json.dumps({"type": "list", "path": "/"}))
        return sorted(entry["name"] for entry in (await recv_json(ws, "entries"))["entries"])


async def open_session(lab: Lab, **fields) -> httpx.Response:
    connection = await create(lab.http, name="私钥跳板", host="127.0.0.1", port=1, **fields)
    return await lab.http.post("/api/sessions", json={"connectionId": connection["id"]})


# ---------------- 读私钥 ----------------


async def test_private_key_without_passphrase(tmp_path):
    """无口令私钥：直接能连；顺带多给一个口令也不应该出错（用户可能同时填了登录密码）。"""
    server_state, server = await start_key_server(authorized=None)
    authorized = write_keys(tmp_path / "keys")
    server_state.authorized = authorized.authorized
    port = server.get_port()
    hop = {"host": "127.0.0.1", "port": port, "username": "tester"}
    try:
        conn = await connect_ssh([hop], password=None, key_path=str(authorized.plain))
        conn.close()
        conn = await connect_ssh([hop], password="一个不相干的密码", key_path=str(authorized.plain))
        conn.close()
        assert accepted(server_state) >= 2 and "public-key-rejected" not in server_state.auths
        assert "password" not in server_state.auths, "服务端没开密码认证，能连上只能是因为用了私钥"
        await wait_lost(server_state, minimum=2)
    finally:
        server.close()
        await asyncio.wait_for(server.wait_closed(), 5)


async def test_encrypted_private_key_needs_the_right_passphrase(tmp_path):
    """带口令私钥：口令没给、口令不对都报「需要口令」（SshAuthError），口令对了才连得上；两种文件格式都要过。"""
    server_state, server = await start_key_server(authorized=None)
    authorized = write_keys(tmp_path / "keys")
    server_state.authorized = authorized.authorized
    port = server.get_port()
    hop = {"host": "127.0.0.1", "port": port, "username": "tester"}
    try:
        for path in (authorized.enc_openssh, authorized.enc_pem):
            with pytest.raises(SshAuthError, match="口令"):
                await connect_ssh([hop], password=None, key_path=str(path))
            with pytest.raises(SshAuthError, match="口令"):
                await connect_ssh([hop], password="wrong-pass", key_path=str(path))
            conn = await connect_ssh([hop], password=None, key_path=str(path), passphrase=PASSPHRASE)
            conn.close()
        assert accepted(server_state) >= 2 and "public-key-rejected" not in server_state.auths
    finally:
        server.close()
        await asyncio.wait_for(server.wait_closed(), 5)


async def test_unusable_key_files_give_clear_errors(tmp_path):
    """私钥文件不存在、读不懂：给出能看懂的中文原因，不是 500。"""
    hop = {"host": "127.0.0.1", "port": 1, "username": "tester"}
    missing = tmp_path / "nope"
    with pytest.raises(SshError, match="找不到 SSH 私钥文件"):
        await connect_ssh([hop], password=None, key_path=str(missing))
    junk = tmp_path / "junk"
    junk.write_text("这不是私钥，只是一段文字\n")
    with pytest.raises(SshError, match="无法识别") as caught:
        await connect_ssh([hop], password=None, key_path=str(junk))
    assert not isinstance(caught.value, SshAuthError), "文件根本不是私钥时，不该让用户去试口令"
    # 三种入口拿到的都是带原因的契约错误
    assert error_from_rfb(caught.value).code == "ssh_failed"  # type: ignore[union-attr]
    auth = SshAuthError("跳板机的私钥带口令")
    mapped = error_from_rfb(auth)
    assert (mapped.status, mapped.code) == (401, "ssh_auth")  # type: ignore[union-attr]


async def test_multi_hop_chain_uses_each_hop(tmp_path):
    """多跳：先登第一台，再从它里面登第二台（第二台用地址里写的账号）；两台各自校验主机密钥。"""
    keys = write_keys(tmp_path / "keys")
    first_state, first = await start_key_server(authorized=keys.authorized)
    second_state, second = await start_key_server(user="ops", authorized=keys.authorized)
    known_hosts = tmp_path / "known_hosts"
    try:
        spec = f"127.0.0.1:{first.get_port()},ops@127.0.0.1:{second.get_port()}"
        conn = await connect_ssh(parse_hops(spec, "tester", 22), password=None, key_path=str(keys.plain), known_hosts=known_hosts)
        conn.close()
        assert accepted(first_state) >= 1 and accepted(second_state) >= 1
        # 只关了最后一跳：第一跳的连接也要跟着断开，否则会一直挂在第一台跳板机上
        await wait_lost(first_state, second_state)
        known = known_hosts.read_text()
        assert f"[127.0.0.1]:{first.get_port()}" in known and f"[127.0.0.1]:{second.get_port()}" in known
        # 第二台的账号写错：在第二跳被拒，报的是第二台的地址
        second_state.auths.clear()
        with pytest.raises(SshAuthError, match="认证失败"):
            await connect_ssh(
                parse_hops(f"127.0.0.1:{first.get_port()},nobody@127.0.0.1:{second.get_port()}", "tester", 22),
                password=None,
                key_path=str(keys.plain),
                known_hosts=known_hosts,
            )
        assert "public-key-rejected" in second_state.auths
        # 中途失败的链路：已经连上的第一跳同样不能留着
        await wait_lost(first_state, minimum=2)
    finally:
        for item in (first, second):
            item.close()
        await asyncio.wait_for(asyncio.gather(first.wait_closed(), second.wait_closed(), return_exceptions=True), 5)


# ---------------- 三个入口（服务端只收公钥，密码登录一定不通） ----------------


async def test_sftp_login_with_private_keys(lab: Lab):
    http, port, keys = lab.http, lab.key_only_port, lab.keys
    # 无口令私钥
    response = await sftp_connect(http, port, keyPath=str(keys.plain))
    assert response.status_code == 201, response.text
    assert await listing(lab, response.json()["handle"]) == ["hello.txt"]
    assert (await http.delete(f"/api/sftp/{response.json()['handle']}")).json() == {"ok": True}

    # 带口令私钥：口令不对 → 请用户补口令；不填 → 同样；填对 → 能登录
    for key_path in (keys.enc_openssh, keys.enc_pem):
        wrong = await sftp_connect(http, port, keyPath=str(key_path), keyPassphrase="nope")
        detail = wrong.json()["detail"]
        assert wrong.status_code == 401 and detail["code"] == "ssh_auth", wrong.text
        assert "口令" in detail["message"] and "SSH 主机" in detail["message"]
        blank = await sftp_connect(http, port, keyPath=str(key_path))
        assert blank.status_code == 401 and "口令" in blank.json()["detail"]["message"]
        ok = await sftp_connect(http, port, keyPath=str(key_path), keyPassphrase=PASSPHRASE)
        assert ok.status_code == 201, ok.text
        assert await listing(lab, ok.json()["handle"]) == ["hello.txt"]
        assert (await http.delete(f"/api/sftp/{ok.json()['handle']}")).json() == {"ok": True}

    # 口令填在「密码」一格也认：没有单独给口令时拿它去解私钥
    fallback = await sftp_connect(http, port, keyPath=str(keys.enc_openssh), password=PASSPHRASE)
    assert fallback.status_code == 201, fallback.text
    assert (await http.delete(f"/api/sftp/{fallback.json()['handle']}")).json() == {"ok": True}
    assert lab.key_only.auths and set(lab.key_only.auths) == {"public-key"}


async def test_session_tunnel_with_encrypted_key(lab: Lab):
    """经隧道的远程会话：连接里配了带口令私钥时，「SSH 密码」一格填的就是口令。"""
    async with FakeVnc() as vnc:
        vnc.queue([(C.ENCODING_RAW, (0, 0, 320, 200), H.bgrx(solid((10, 20, 30), 320, 200)))])
        tunnel = {"sshTunnel": True, "sshHost": "127.0.0.1", "sshPort": lab.key_only_port, "sshUser": "tester", "sshKeyPath": str(lab.keys.enc_openssh)}
        created = await create(lab.http, name="带口令私钥", host="127.0.0.1", port=vnc.port, **tunnel)

        # 没给口令 / 口令错：ssh_auth，界面据此让用户补
        for body in ({"connectionId": created["id"]}, {"connectionId": created["id"], "sshPassword": "nope"}):
            response = await lab.http.post("/api/sessions", json=body)
            assert response.status_code == 401 and response.json()["detail"]["code"] == "ssh_auth", response.text
            assert "口令" in response.json()["detail"]["message"]

        response = await lab.http.post("/api/sessions", json={"connectionId": created["id"], "sshPassword": PASSPHRASE})
        assert response.status_code == 201, response.text
        info = response.json()
        url = lab.live.ws(f"/ws/session/{info['sessionId']}?token={TOKEN}")
        async with ws_connect(url, max_size=None) as ws:
            ready = await recv_json(ws)
            assert ready["type"] == "ready" and (ready["width"], ready["height"]) == (320, 200)
            _, rects, _, _, pixels = parse_frame(await asyncio.wait_for(ws.recv(), 5))
            assert rects == [(0, 0, 320, 200)] and pixels[0][:4] == bytes([10, 20, 30, 255])
        assert (await lab.http.delete(f"/api/sessions/{info['sessionId']}")).json() == {"ok": True}

        # 连通性测试走同一套读私钥的逻辑
        probe = {"host": "127.0.0.1", "port": vnc.port, "sshTunnel": True, "sshHost": "127.0.0.1", "sshPort": lab.key_only_port, "sshUser": "tester", "sshKeyPath": str(lab.keys.enc_pem)}
        bad = await lab.http.post("/api/connect/test", json={**probe, "sshPassword": "nope"})
        assert bad.status_code == 200 and bad.json()["ok"] is False and bad.json()["reason"] == "ssh"
        assert "口令" in bad.json()["message"]
        good = await lab.http.post("/api/connect/test", json={**probe, "sshPassword": PASSPHRASE})
        assert good.status_code == 200 and good.json()["ok"] is True and good.json()["banner"] == "RFB 003.008"


async def test_session_through_two_hops(lab: Lab):
    """两跳跳板：第二台只收公钥、账号是 ops；画面经两台跳板送到，两台的主机密钥都被记下。"""
    second_state, second = await start_key_server(user="ops", authorized=lab.keys.authorized)
    lab.servers.append(second)
    async with FakeVnc() as vnc:
        vnc.queue([(C.ENCODING_RAW, (0, 0, 320, 200), H.bgrx(solid((40, 50, 60), 320, 200)))])
        created = await create(
            lab.http,
            name="两跳",
            host="127.0.0.1",
            port=vnc.port,
            sshTunnel=True,
            sshHost=f"127.0.0.1:{lab.key_only_port},ops@127.0.0.1:{second.get_port()}",
            sshUser="tester",
            sshKeyPath=str(lab.keys.plain),
        )
        response = await lab.http.post("/api/sessions", json={"connectionId": created["id"]})
        assert response.status_code == 201, response.text
        info = response.json()
        url = lab.live.ws(f"/ws/session/{info['sessionId']}?token={TOKEN}")
        async with ws_connect(url, max_size=None) as ws:
            ready = await recv_json(ws)
            assert ready["type"] == "ready"
            _, rects, _, _, pixels = parse_frame(await asyncio.wait_for(ws.recv(), 5))
            assert rects == [(0, 0, 320, 200)] and pixels[0][:4] == bytes([40, 50, 60, 255])
        assert (await lab.http.delete(f"/api/sessions/{info['sessionId']}")).json() == {"ok": True}
    assert accepted(lab.key_only) >= 1 and accepted(second_state) >= 1
    await wait_lost(lab.key_only, second_state)
    known = lab.live.app.state.sftp.known_hosts.read_text()
    assert f"[127.0.0.1]:{lab.key_only_port}" in known and f"[127.0.0.1]:{second.get_port()}" in known


def test_openssh_key_header_tells_whether_it_is_encrypted():
    """读文件结构判断私钥有没有口令：三种带口令的写法都要认出来，无口令的不能误判。"""
    from app.services.ssh import _key_file_is_encrypted

    assert _key_file_is_encrypted(ENCRYPTED_OPENSSH_KEY.encode())
    plain = asyncssh.generate_private_key("ssh-ed25519").export_private_key("openssh")
    assert not _key_file_is_encrypted(plain)
    assert plain.splitlines()[0] == b"-----BEGIN OPENSSH PRIVATE KEY-----" and base64.b64decode(b"".join(plain.splitlines()[1:-1]))[15:19] == b"\x00\x00\x00\x04"
    pkcs8 = asyncssh.generate_private_key("ssh-rsa", key_size=2048).export_private_key("pkcs8-pem", passphrase=PASSPHRASE, cipher_name="aes256-cbc")
    assert _key_file_is_encrypted(pkcs8)
    assert _key_file_is_encrypted(b"-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n\nfoo\n")
    assert not _key_file_is_encrypted("这不是私钥".encode())
    assert not _key_file_is_encrypted(b"-----BEGIN OPENSSH PRIVATE KEY-----\n!!!!!\n-----END OPENSSH PRIVATE KEY-----\n")
    assert not _key_file_is_encrypted(b"-----BEGIN OPENSSH PRIVATE KEY-----\n" + base64.b64encode(b"openssh-key-v1\x00\xff\xff\xff\xff") + b"\n-----END OPENSSH PRIVATE KEY-----\n")
