"""文件剪贴板（后端）。

对着假的被控机助手（fake_helper.py）和假的桥接进程（fake_bridge.py），把配对、推送、拉取、防回传、出错各走一遍。
这两份是和真的 Go 助手互相独立的实现，所以测的不只是「自己和自己说话」。
最后一项对着真的 Go 助手做对接，会改写这台机器真实的系统剪贴板，只在明确要求时跑（OPENVNC_REAL_CLIPBOARD=1）。
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import ssl
import subprocess
from pathlib import Path

import httpx
import pytest
from websockets.asyncio.client import connect as ws_connect

import helpers as H
from fake_bridge import describe
from fake_bridge import load as bridge_load
from fake_bridge import save as bridge_save
from fake_helper import FakeHelper
from fake_vnc import FakeVnc
from test_api import TOKEN, LiveServer, create, free_port
from test_decoders import solid
from app.helper.client import HelperError, explain, fingerprint_part, parse_pairing_code
from app.rfb import const as C
from app.services.clipshare import RECEIVE_SUBDIR, safe_relpath

FAKE_BRIDGE = str(Path(__file__).with_name("fake_bridge.py"))
REAL_HELPER = Path(__file__).resolve().parents[2] / "dist" / "helper" / "mac-arm64" / "openvnc-helper"


# ---------------- 工具 ----------------


class Bridge:
    """假桥接进程的状态文件：往里写就是「用户在本机复制了这些文件」"""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.reset()

    def reset(self) -> None:
        bridge_save(str(self.path), {"files": [], "seq": 0})

    def copy(self, *paths: Path | str) -> None:
        state = bridge_load(str(self.path))
        state["files"] = [describe(str(path)) for path in paths]
        state["seq"] = int(state.get("seq") or 0) + 1
        state.pop("self", None)
        bridge_save(str(self.path), state)

    def clipboard(self) -> list[str]:
        return [item["path"] for item in bridge_load(str(self.path))["files"]]

    def seq(self) -> int:
        """剪贴板的版本号：每被放上一次文件加一（「取到本机」真的取完了看它）"""
        return int(bridge_load(str(self.path)).get("seq") or 0)


@pytest.fixture()
def bridge(tmp_path, monkeypatch):
    control = Bridge(tmp_path / "bridge-state.json")
    monkeypatch.setenv("OPENVNC_FAKE_BRIDGE_STATE", str(control.path))
    monkeypatch.setenv("OPENVNC_HELPER", FAKE_BRIDGE)
    return control


async def start_server(tmp_path: Path, monkeypatch) -> LiveServer:
    monkeypatch.setenv("OPENVNC_TOKEN", TOKEN)
    monkeypatch.setenv("OPENVNC_DATA_DIR", str(tmp_path))
    from app.main import create_app

    live = await LiveServer(create_app(tmp_path / "test.db")).start()
    live.app.state.clipshare._downloads = lambda: str(tmp_path / "downloads")
    return live


@pytest.fixture()
async def server(tmp_path, monkeypatch, bridge):
    live = await start_server(tmp_path, monkeypatch)
    yield live
    await live.stop()


@pytest.fixture()
async def client(server):
    async with httpx.AsyncClient(base_url=server.base_url, headers={"X-App-Token": TOKEN}, timeout=20) as http:
        yield http


@pytest.fixture()
async def helper():
    fake = FakeHelper()
    await fake.start()
    yield fake
    await fake.stop()


def write(path: Path, data: bytes) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


async def open_clip(
    client: httpx.AsyncClient, server: LiveServer, vnc: FakeVnc, helper_port: int, fingerprint: str = ""
) -> tuple[dict, dict, object]:
    """建连接（助手端口指向假助手；fingerprint 给了就是「以前配对过」）、开会话、接上它的 WebSocket"""
    host = await create(client, host="127.0.0.1", port=vnc.port, helperPort=helper_port, helperFingerprint=fingerprint)
    response = await client.post("/api/sessions", json={"connectionId": host["id"]})
    assert response.status_code == 201, response.text
    info = response.json()
    ws = await ws_connect(server.ws(f"/ws/session/{info['sessionId']}?token={TOKEN}"), max_size=None)
    return host, info, ws


async def send(ws, **message) -> None:  # noqa: ANN001
    await ws.send(json.dumps(message, ensure_ascii=False))


async def helper_messages(ws, seconds: float) -> list[dict]:  # noqa: ANN001
    """收这段时间里的文件剪贴板消息（状态和进度）"""
    seen: list[dict] = []
    try:
        async with asyncio.timeout(seconds):
            while True:
                data = await ws.recv()
                if isinstance(data, str):
                    message = json.loads(data)
                    if str(message.get("type", "")).startswith("helper"):
                        seen.append(message)
    except TimeoutError:
        pass
    return seen


async def wait_state(ws, state: str, timeout: float = 10.0) -> dict:  # noqa: ANN001
    """一直读到文件剪贴板进入某个状态为止，返回那条消息"""
    async with asyncio.timeout(timeout):
        while True:
            data = await ws.recv()
            if isinstance(data, str):
                message = json.loads(data)
                if message.get("type") == "helper" and message.get("state") == state:
                    return message


async def wait_notice(ws, text: str, timeout: float = 10.0) -> dict:  # noqa: ANN001
    """等到状态消息的说明里出现这段文字（连接没断、只是某一次没传成）"""
    async with asyncio.timeout(timeout):
        while True:
            data = await ws.recv()
            if isinstance(data, str):
                message = json.loads(data)
                if message.get("type") == "helper" and text in str(message.get("notice") or ""):
                    return message


async def wait_until(predicate, timeout: float = 10.0) -> None:  # noqa: ANN001
    async with asyncio.timeout(timeout):
        while not predicate():
            await asyncio.sleep(0.05)


async def pair(ws, code: str) -> dict:  # noqa: ANN001
    await wait_state(ws, "unpaired")
    await send(ws, type="helper.pair", code=code)
    return await wait_state(ws, "paired")


def received_files(root: Path) -> dict[str, bytes]:
    return {str(path.relative_to(root)): path.read_bytes() for path in sorted(root.rglob("*")) if path.is_file()}


async def audit(client: httpx.AsyncClient, kind: str) -> list[dict]:
    return [entry for entry in (await client.get("/api/audit", params={"type": kind})).json()]


# ---------------- 纯函数 ----------------


def test_pairing_code_matches_helper_implementation():
    # 和 helper/pairing.go 对拍过的值：同一份证书两边算出的指纹必须一样，否则配对码对不上
    assert fingerprint_part(b"certificate") == "APLG3UEIGXA4UPYS"
    assert len(fingerprint_part(os.urandom(300))) == 16
    # 大小写、分隔符不敏感；0/O、1/I 按所在位置纠正
    assert parse_pairing_code("7q3k-012m-4x6b-7t3p 482913") == ("7Q3KOI2M4X6B7T3P", "482913")
    assert parse_pairing_code("7Q3K：OI2M_4X6B-7T3P-O829I3") == ("7Q3KOI2M4X6B7T3P", "082913")
    for bad in ("", "482913", "7Q3KOI2M4X6B7T3P48291", "7Q3KOI2M4X6B7T3P4829133", "7Q3KOI2M4X6B7T3PABCDEF", "7Q#KOI2M4X6B7T3P482913", "7Q3K9D2M4X6B7T3P482913"):
        with pytest.raises(ValueError):
            parse_pairing_code(bad)


def test_safe_relpath_and_errors():
    assert safe_relpath("相册/2024/IMG_1.jpg") == "相册/2024/IMG_1.jpg"
    assert safe_relpath("../../etc/passwd") == "etc/passwd"
    assert safe_relpath("a/../../b.txt") == "a/b.txt"
    assert safe_relpath("..\\..\\win\\..\\x") == "win/x"
    assert safe_relpath("/etc/passwd") == "etc/passwd"
    assert safe_relpath("CON") == "_CON"
    assert safe_relpath("a<b>:c.txt") == "abc.txt"
    assert safe_relpath("./.") == "file"
    assert explain(HelperError("bad_pin", "")) == "配对码不对。注意后 6 位每 10 分钟会换一次，请照被控机窗口里现在显示的输"
    assert explain(HelperError("io_error", "读不了")).startswith("那台电脑读写文件出错：读不了")
    assert explain(HelperError("什么玩意", "自定义说明")) == "自定义说明"


# ---------------- 整条链路 ----------------


async def test_clipshare_pair_push_pull(tmp_path, server, client, helper, bridge):
    local, remote = tmp_path / "local", tmp_path / "remote"
    doc = write(local / "a.txt", "本机文件".encode())
    note = write(local / "资料" / "说明.txt", "说明".encode())
    photo = write(local / "照片.jpg", os.urandom(700_000))  # 比一个数据帧大：分几块发
    async with FakeVnc() as vnc:
        vnc.queue([(C.ENCODING_RAW, (0, 0, 64, 48), H.bgrx(solid((1, 2, 3), 64, 48)))])
        host, info, ws = await open_clip(client, server, vnc, helper.port)
        try:
            first = await wait_state(ws, "unpaired")  # 没配对过
            assert first["canSend"] and first["canRecv"] and first["bridgeReady"] and first["files"] == []
            assert host["helperPort"] == helper.port and host["helperFingerprint"] == ""

            # 配对码不对：指纹不是那台电脑的、PIN 不对的，都连不上，被控机那边一台设备都没登记
            await send(ws, type="helper.pair", code="AAAA-AAAA-AAAA-AAAA-123456")
            assert "不是同一个" in (await wait_state(ws, "error"))["reason"]
            await send(ws, type="helper.pair", code=helper.code()[:-6] + "000000")
            assert "配对码不对" in (await wait_state(ws, "error"))["reason"]
            assert helper.tokens == {}

            # 配对成功（小写照样认）
            await send(ws, type="helper.pair", code=helper.code().lower())
            paired = await wait_state(ws, "paired")
            assert paired["token"] and paired["device"] == "被控机"
            assert paired["limits"] == {"maxFile": 1 << 20, "maxBatch": 2 << 20}
            saved = (await client.get(f"/api/connections/{host['id']}")).json()
            assert saved["helperFingerprint"] == helper.fingerprint
            assert paired["token"] not in json.dumps(saved), "令牌不能落到数据库里"
            assert list(helper.tokens) == [paired["token"]]
            assert any("配对" in entry["detail"] for entry in await audit(client, "security"))

            # 在本机复制了三个文件（一个在文件夹里）→ 传到被控机、放上它的剪贴板
            bridge.copy(doc, note.parent, photo)
            await wait_until(lambda: len(helper.clipboard) == 3)
            on_remote = [item["path"] for item in helper.clipboard]
            assert [Path(path).name for path in on_remote] == ["a.txt", "资料", "照片.jpg"]
            assert Path(on_remote[0]).read_bytes() == doc.read_bytes()
            assert (Path(on_remote[1]) / "说明.txt").read_bytes() == note.read_bytes()
            assert Path(on_remote[2]).read_bytes() == photo.read_bytes()
            assert all(str(helper.inbox) in path for path in on_remote), "被控机上收到的文件应该在它的收件目录里"
            progress = [message for message in await helper_messages(ws, 1.0) if message.get("type") == "helperProgress"]
            assert progress and progress[-1].get("done") is True
            assert any(message.get("transferred", 0) > 256 * 1024 for message in progress), "大文件应该分块报进度"

            # 同一批文件再复制一次：对方剪贴板上已经是它们了，不再重传
            begins = helper.requests.count("xfer.begin")
            bridge.copy(doc, note.parent, photo)
            await helper_messages(ws, 1.0)
            assert helper.requests.count("xfer.begin") == begins

            # 被控机上复制了文件 → 取回本机，写进下载目录，放上本机的剪贴板
            contract = write(remote / "合同.pdf", b"%PDF-1.4 pdf")
            sheet = write(remote / "报表" / "一月.xlsx", b"xlsx bytes")
            helper.simulate([str(contract), str(sheet.parent)])
            await wait_until(lambda: len(bridge.clipboard()) == 2)
            local_clipboard = bridge.clipboard()
            root = Path(local_clipboard[0]).parent
            assert root.parent.name == RECEIVE_SUBDIR and root.parent.parent.name == "downloads"
            assert received_files(root) == {"合同.pdf": contract.read_bytes(), str(Path("报表") / "一月.xlsx"): sheet.read_bytes()}
            assert Path(local_clipboard[1]).name == "报表"
            # 取回来放上本机剪贴板，不会又被当成「本机复制了文件」传回去
            await helper_messages(ws, 1.0)
            assert helper.requests.count("xfer.begin") == begins

            files = await audit(client, "file")
            assert any("→" in entry["detail"] and "3 个文件" in entry["detail"] for entry in files)
            assert any("←" in entry["detail"] and "合同.pdf" in entry["detail"] for entry in files)

            # 主动刷新：拿到的就是被控机剪贴板里现在的文件
            await send(ws, type="helper.refresh")
            assert [item["name"] for item in (await wait_state(ws, "paired"))["files"]] == ["合同.pdf", "报表"]
        finally:
            await ws.close()


async def test_clipshare_reconnect_and_rejects_changed_cert(tmp_path, server, client, helper):
    async with FakeVnc() as vnc:
        vnc.queue([(C.ENCODING_RAW, (0, 0, 64, 48), H.bgrx(solid((1, 2, 3), 64, 48)))])
        host, info, ws = await open_clip(client, server, vnc, helper.port)
        token = (await pair(ws, helper.code()))["token"]
        await ws.close()
        await client.delete(f"/api/sessions/{info['sessionId']}")

        async def reopen() -> tuple[str, object]:
            response = await client.post("/api/sessions", json={"connectionId": host["id"]})
            session_id = response.json()["sessionId"]
            socket = await ws_connect(server.ws(f"/ws/session/{session_id}?token={TOKEN}"), max_size=None)
            return session_id, socket

        # 重新开会话：后端不存令牌，等界面把它交上来
        session_id, again = await reopen()
        try:
            await wait_state(again, "needToken")
            await send(again, type="helper.attach", token="编的令牌")
            assert "不记得" in (await wait_state(again, "error"))["reason"]
            await send(again, type="helper.attach", token=token)
            state = await wait_state(again, "paired")
            assert "token" not in state, "令牌只在配对成功那一次发给界面"
        finally:
            await again.close()
        await client.delete(f"/api/sessions/{session_id}")

        # 被控机上重装过助手（证书变了）。哪怕令牌泄露了，后端也在发出它之前就发现连上的不是原来那个
        impostor = FakeHelper(name="冒充的助手")
        impostor.tokens[token] = "偷到令牌的人"
        await helper.stop()
        await impostor.start(port=helper.port)
        try:
            session_id, third = await reopen()
            try:
                await wait_state(third, "needToken")
                await send(third, type="helper.attach", token=token)
                assert "不是同一个" in (await wait_state(third, "error"))["reason"]
                assert "hello" not in impostor.requests, "指纹对不上时不能把令牌发出去"
            finally:
                await third.close()
        finally:
            await impostor.stop()


async def test_clipshare_forget(tmp_path, server, client, helper, bridge):
    doc = write(tmp_path / "a.txt", b"local")
    async with FakeVnc() as vnc:
        vnc.queue([(C.ENCODING_RAW, (0, 0, 64, 48), H.bgrx(solid((1, 2, 3), 64, 48)))])
        host, info, ws = await open_clip(client, server, vnc, helper.port)
        try:
            await pair(ws, helper.code())
            await send(ws, type="helper.forget")
            await wait_state(ws, "unpaired")
            assert (await client.get(f"/api/connections/{host['id']}")).json()["helperFingerprint"] == ""
            assert any("忘记" in entry["detail"] for entry in await audit(client, "security"))
            # 忘记之后，本机再复制文件也不会传到那台电脑
            begins = helper.requests.count("xfer.begin")
            bridge.copy(doc)
            await helper_messages(ws, 1.0)
            assert helper.requests.count("xfer.begin") == begins
        finally:
            await ws.close()


async def test_clipshare_push_refreshes_remote_list(tmp_path, server, client, helper, bridge):
    """本机的文件传过去之后，那台电脑的剪贴板里就是这些文件：清单要跟着换，「取到本机」才不会去要已经不在那边的旧文件"""
    far = write(tmp_path / "远端.txt", b"far")
    mine = write(tmp_path / "本机.txt", b"mine")

    async def wait_files(ws, names):  # noqa: ANN001
        async with asyncio.timeout(10):
            while True:
                data = await ws.recv()
                if isinstance(data, str):
                    message = json.loads(data)
                    if message.get("type") == "helper" and message.get("state") == "paired" and [item["name"] for item in message.get("files") or []] == names:
                        return message

    async with FakeVnc() as vnc:
        vnc.queue([(C.ENCODING_RAW, (0, 0, 64, 48), H.bgrx(solid((1, 2, 3), 64, 48)))])
        host, info, ws = await open_clip(client, server, vnc, helper.port)
        try:
            await pair(ws, helper.code())
            helper.simulate([str(far)])
            assert [item["name"] for item in (await wait_files(ws, ["远端.txt"]))["files"]] == ["远端.txt"]
            await wait_until(lambda: [Path(path).name for path in bridge.clipboard()] == ["远端.txt"])

            bridge.copy(mine)
            pushed = await wait_files(ws, ["本机.txt"])
            assert pushed["notice"] == "" and pushed["files"][0]["ref"], "清单换成那台电脑剪贴板里现在的文件（带着取文件用的编号）"
            await helper_messages(ws, 0.5)

            # 「取到本机」：要的是现在的文件，不再是已经不在那边的「远端.txt」
            await send(ws, type="helper.pull")
            await wait_until(lambda: [Path(path).name for path in bridge.clipboard()] == ["本机.txt"])
            assert Path(bridge.clipboard()[0]).read_bytes() == b"mine"
            final = [message for message in await helper_messages(ws, 0.5) if message.get("type") == "helper"]
            assert all(message["state"] == "paired" and message["notice"] == "" for message in final), final
        finally:
            await ws.close()


async def test_clipshare_forget_revokes_token_on_helper(tmp_path, server, client, helper, bridge):
    """忘记配对在两头都生效：助手那边作废令牌，本机这边清掉指纹，旧令牌从此连不上"""
    async with FakeVnc() as vnc:
        vnc.queue([(C.ENCODING_RAW, (0, 0, 64, 48), H.bgrx(solid((1, 2, 3), 64, 48)))])
        host, info, ws = await open_clip(client, server, vnc, helper.port)
        try:
            token = (await pair(ws, helper.code()))["token"]
            assert list(helper.tokens) == [token]
            await send(ws, type="helper.forget")
            forgot = await wait_state(ws, "unpaired")
            assert helper.tokens == {}, "忘记配对之后，那台电脑不该再认这个令牌"
            assert "unpair" in helper.requests
            assert forgot["notice"] == "", "通知到了那台电脑，不该留下「那边还记着」的提醒"
            assert "那台电脑上也已作废" in [entry["detail"] for entry in await audit(client, "security") if "忘记" in entry["detail"]][-1]
            assert (await client.get(f"/api/connections/{host['id']}")).json()["helperFingerprint"] == ""
            # 旧令牌从此连不上
            await send(ws, type="helper.attach", token=token)
            rejected = await wait_state(ws, "error")
            assert "不记得这台设备" in rejected["reason"]
        finally:
            await ws.close()


async def test_clipshare_forget_during_transfer(tmp_path, server, client, helper, bridge):
    """取文件取到一半时忘记配对：那一轮传送就此作废，但迟到的「连接断了」不能把「已忘记」又改回「连不上」"""
    folder = write(tmp_path / "文件夹" / "里面.txt", b"inside")
    files = [write(tmp_path / "甲.txt", b"a" * 200_000), write(tmp_path / "乙.txt", b"b" * 200_000), folder.parent]
    async with FakeVnc() as vnc:
        vnc.queue([(C.ENCODING_RAW, (0, 0, 64, 48), H.bgrx(solid((1, 2, 3), 64, 48)))])
        host, info, ws = await open_clip(client, server, vnc, helper.port)
        try:
            await pair(ws, helper.code())
            helper.simulate([str(item) for item in files])
            # 那台电脑的清单刚到、这边刚开始取，就忘记配对
            async with asyncio.timeout(10):
                while True:
                    message = json.loads(await ws.recv())
                    if message.get("type") == "helper" and message.get("state") == "paired" and message.get("files"):
                        break
            await send(ws, type="helper.forget")
            settled = [message for message in await helper_messages(ws, 2.0) if message.get("type") == "helper"]
            assert settled, "忘记配对之后应该有状态消息"
            assert settled[-1]["state"] == "unpaired", [(_m["state"], _m["notice"]) for _m in settled]
            assert settled[-1]["notice"] == "", "通知到了那台电脑，不该留下提醒"
            assert not any("连接断了" in str(message.get("notice") or "") for message in settled[settled.index(settled[-1]):]), settled
            assert helper.tokens == {}, "那台电脑上的令牌作废了"
        finally:
            await ws.close()


async def test_clipshare_forget_while_helper_is_unreachable(tmp_path, server, client, bridge):
    """助手连不上时忘记配对：本机这边照样清掉，并说明那台电脑还记着这台设备、怎么办"""
    idle = FakeHelper()
    await idle.start()
    port = idle.port
    await idle.stop()  # 拿一个现在没人监听的端口
    async with FakeVnc() as vnc:
        vnc.queue([(C.ENCODING_RAW, (0, 0, 64, 48), H.bgrx(solid((1, 2, 3), 64, 48)))])
        host, info, ws = await open_clip(client, server, vnc, port, fingerprint="AAAAAAAAAAAAAAAA")
        try:
            await wait_state(ws, "needToken")
            await send(ws, type="helper.attach", token="配对时存下的令牌")
            failed = await wait_state(ws, "error")
            assert "连不上那台电脑上的助手" in failed["reason"]
            await send(ws, type="helper.forget")
            forgot = await wait_state(ws, "unpaired")
            assert "它那边还记着这台设备" in forgot["notice"] and "devices.json" in forgot["notice"]
            assert "那台电脑上也已作废" not in [entry["detail"] for entry in await audit(client, "security") if "忘记" in entry["detail"]][-1]
            assert (await client.get(f"/api/connections/{host['id']}")).json()["helperFingerprint"] == ""
        finally:
            await ws.close()


async def test_clipshare_reports_what_it_could_not_transfer(tmp_path, server, client, helper, bridge):
    local, remote = tmp_path / "local", tmp_path / "remote"
    big = write(local / "大文件.bin", os.urandom(2_000_000))  # 超过被控机的单文件上限（1 MB）
    async with FakeVnc() as vnc:
        vnc.queue([(C.ENCODING_RAW, (0, 0, 64, 48), H.bgrx(solid((1, 2, 3), 64, 48)))])
        host, info, ws = await open_clip(client, server, vnc, helper.port)
        try:
            await pair(ws, helper.code())

            # 太大的文件：不传，说明原因，连接照旧
            bridge.copy(big)
            assert "超过" in (await wait_notice(ws, "超过"))["notice"]
            assert "xfer.begin" not in helper.requests

            # 传回来的文件校验不对：本机的剪贴板保持原样，不留半截文件
            before = bridge.clipboard()
            broken = write(remote / "坏的.bin", b"will be corrupted")
            helper.wrong_hash = True
            helper.simulate([str(broken)])
            assert "校验不对" in (await wait_notice(ws, "校验不对"))["notice"]
            assert bridge.clipboard() == before and "坏的.bin" not in "".join(before)
            leftovers = [path for path in (tmp_path / "downloads").rglob("*")] if (tmp_path / "downloads").exists() else []
            assert not [path for path in leftovers if path.is_file()], leftovers

            # 对方恢复正常之后，同一个文件能取回来
            helper.wrong_hash = False
            helper.simulate([str(broken)])
            await wait_until(lambda: [Path(path).name for path in bridge.clipboard()] == ["坏的.bin"])
            assert Path(bridge.clipboard()[0]).read_bytes() == broken.read_bytes()
            assert received_files(Path(bridge.clipboard()[0]).parent) == {"坏的.bin": broken.read_bytes()}, "换掉之前留下的半截文件"
        finally:
            await ws.close()


async def test_clipshare_follows_clip_mode(tmp_path, server, client, helper, bridge):
    local, remote = tmp_path / "local", tmp_path / "remote"
    doc = write(local / "a.txt", b"local")
    far = write(remote / "far.txt", b"remote")
    async with FakeVnc() as vnc:
        vnc.queue([(C.ENCODING_RAW, (0, 0, 64, 48), H.bgrx(solid((1, 2, 3), 64, 48)))])
        host, info, ws = await open_clip(client, server, vnc, helper.port)
        token = (await pair(ws, helper.code()))["token"]
        await ws.close()
        await client.delete(f"/api/sessions/{info['sessionId']}")

        async def reopen(mode: str) -> tuple[str, object, dict]:
            await client.put("/api/settings", json={"clipMode": mode})
            response = await client.post("/api/sessions", json={"connectionId": host["id"]})
            session_id = response.json()["sessionId"]
            socket = await ws_connect(server.ws(f"/ws/session/{session_id}?token={TOKEN}"), max_size=None)
            await wait_state(socket, "needToken")
            await send(socket, type="helper.attach", token=token)
            return session_id, socket, await wait_state(socket, "paired")

        # 只发：本机复制的会传过去，那边的不会取回来
        session_id, ws, state = await reopen("send")
        try:
            assert state["canSend"] and not state["canRecv"]
            helper.simulate([str(far)])
            await helper_messages(ws, 1.0)
            assert not (tmp_path / "downloads").exists()
            bridge.copy(doc)
            await wait_until(lambda: [Path(item["path"]).name for item in helper.clipboard] == ["a.txt"])
        finally:
            await ws.close()
        await client.delete(f"/api/sessions/{session_id}")

        # 只收：那边复制的会取回来，本机的不会传过去
        session_id, ws, state = await reopen("recv")
        try:
            assert state["canRecv"] and not state["canSend"]
            begins = helper.requests.count("xfer.begin")
            bridge.copy(write(local / "另一份.txt", b"no"))
            await helper_messages(ws, 1.0)
            assert helper.requests.count("xfer.begin") == begins
            helper.simulate([str(far)])
            await wait_until(lambda: [Path(path).name for path in bridge.clipboard()] == ["far.txt"])  # 放上剪贴板会换掉原来的内容
            assert Path(bridge.clipboard()[0]).read_bytes() == far.read_bytes()
        finally:
            await ws.close()


async def test_clipshare_unavailable_without_bridge(tmp_path, monkeypatch):
    monkeypatch.setenv("OPENVNC_HELPER", str(tmp_path / "没有这个程序"))
    live = await start_server(tmp_path, monkeypatch)
    try:
        async with FakeVnc() as vnc, httpx.AsyncClient(base_url=live.base_url, headers={"X-App-Token": TOKEN}, timeout=20) as http:
            vnc.queue([(C.ENCODING_RAW, (0, 0, 64, 48), H.bgrx(solid((1, 2, 3), 64, 48)))])
            host, info, ws = await open_clip(http, live, vnc, 15900)
            try:
                state = await wait_state(ws, "unavailable")
                assert not state["bridgeReady"] and state["files"] == []
                await send(ws, type="helper.pair", code="AAAA-AAAA-AAAA-AAAA-123456")
                later = [message for message in await helper_messages(ws, 1.0) if message.get("type") == "helper"]
                assert all(message.get("state") == "unavailable" for message in later), "本机没有助手时配对不了"
            finally:
                await ws.close()
    finally:
        await live.stop()


# ---------------- 对着真的 Go 助手 ----------------


@pytest.mark.skipif(not REAL_HELPER.exists(), reason="需要先 npm run helper:build")
async def test_real_helper_unpair(tmp_path):
    """对着真的 Go 助手走一遍配对 → 忘记配对（不经过文件剪贴板服务，只读剪贴板、不改写）：
    令牌当场作废，助手重启之后也还是作废"""
    from app.helper.client import HelperClient

    state = tmp_path / "helper-state"
    port = free_port()
    codes: list[str] = []

    async def launch() -> subprocess.Popen:
        process = subprocess.Popen(
            [str(REAL_HELPER), "serve", "--port", str(port), "--state", str(state), "--name", "真助手"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",  # 助手按 UTF-8 输出；西文 Windows 的默认编码不是 UTF-8
        )
        try:
            async with asyncio.timeout(15):
                while True:
                    line = await asyncio.to_thread(process.stdout.readline)
                    assert line, f"助手提前退出了：{await asyncio.to_thread(process.stderr.read)}"
                    found = re.search(r"配对码\s+([A-Z2-7]{4}(?:-[A-Z2-7]{4}){3}-\d{6})", line)
                    if found:
                        codes.append(found.group(1))
                        return process
        except BaseException:
            process.terminate()
            raise

    async def connect(token: str = "", fingerprint: str = "") -> HelperClient:
        client = HelperClient(fingerprint=fingerprint, token=token)
        await client.connect(lambda: asyncio.open_connection("127.0.0.1", port))
        return client

    process = await launch()
    try:
        part, pin = parse_pairing_code(codes[0])
        client = await connect(fingerprint=part)
        try:
            token = await client.pair(pin, "测试")
            assert token
            again = await connect(token=token, fingerprint=part)
            await again.hello()
            await again.close()
            await client.unpair()
        finally:
            await client.close()

        rejected = await connect(token=token, fingerprint=part)
        try:
            with pytest.raises(HelperError) as caught:
                await rejected.hello()
            assert caught.value.code == "unauthorized"
        finally:
            await rejected.close()
        assert not json.loads((state / "devices.json").read_text())["devices"]  # 一台都不剩（Go 存成 null）
    finally:
        process.terminate()
        await asyncio.to_thread(process.wait, 5)

    # 重启之后：证书不变，作废过的令牌还是不认
    process = await launch()
    try:
        assert parse_pairing_code(codes[1])[0] == part, "重启之后证书（指纹）不变"
        rejected = await connect(token=token, fingerprint=part)
        try:
            with pytest.raises(HelperError) as caught:
                await rejected.hello()
            assert caught.value.code == "unauthorized"
        finally:
            await rejected.close()
    finally:
        process.terminate()
        await asyncio.to_thread(process.wait, 5)


@pytest.mark.skipif(
    os.environ.get("OPENVNC_REAL_CLIPBOARD") != "1" or not REAL_HELPER.exists(),
    reason="会改写这台机器真实的系统剪贴板，而且需要先 npm run helper:build；设置 OPENVNC_REAL_CLIPBOARD=1 才跑",
)
async def test_clipshare_with_real_helper(tmp_path, server, client, bridge):
    """真的助手 + 假的桥接：后端的协议实现和 Go 的那一半对得上（配对码的指纹、帧格式、摘要、文件夹的相对路径）。
    助手会把收到的文件放上这台机器真实的剪贴板，所以默认不跑。"""
    state = tmp_path / "helper-state"
    port = free_port()
    process = subprocess.Popen(
        [str(REAL_HELPER), "serve", "--port", str(port), "--state", str(state), "--name", "真助手"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",  # 同上
    )
    try:
        code = None
        async with asyncio.timeout(15):
            while code is None:
                line = await asyncio.to_thread(process.stdout.readline)
                assert line, "助手提前退出了"
                found = re.search(r"配对码\s+([A-Z2-7]{4}(?:-[A-Z2-7]{4}){3}-\d{6})", line)
                if found:
                    code = found.group(1)
        part, _ = parse_pairing_code(code)
        assert fingerprint_part(ssl.PEM_cert_to_DER_cert((state / "cert.pem").read_text())) == part, "配对码的前 16 位就是证书指纹"

        local = tmp_path / "local"
        doc = write(local / "合同.txt", "真助手对接".encode())
        nested = write(local / "资料" / "说明.txt", b"nested file")
        blob = write(local / "大文件.bin", os.urandom(900_000))
        async with FakeVnc() as vnc:
            vnc.queue([(C.ENCODING_RAW, (0, 0, 64, 48), H.bgrx(solid((1, 2, 3), 64, 48)))])
            host, info, ws = await open_clip(client, server, vnc, port)
            try:
                await wait_state(ws, "unpaired")
                await send(ws, type="helper.pair", code=code)
                paired = await wait_state(ws, "paired")
                assert paired["device"] == "真助手"
                assert paired["limits"] == {"maxFile": 512 << 20, "maxBatch": 2048 << 20}

                bridge.copy(doc, nested.parent, blob)
                inbox = state / "inbox"
                # 收件目录下一次粘贴一个「时间戳」批次目录
                await wait_until(lambda: len([path for path in inbox.rglob("*") if path.is_file()]) == 3)
                batches = [path for path in inbox.iterdir() if path.is_dir()]
                assert len(batches) == 1 and not [path for path in inbox.rglob("*.part")]
                assert received_files(batches[0]) == {"合同.txt": doc.read_bytes(), "资料/说明.txt": nested.read_bytes(), "大文件.bin": blob.read_bytes()}

                await send(ws, type="helper.refresh")
                assert [item["name"] for item in (await wait_state(ws, "paired"))["files"]] == ["合同.txt", "资料", "大文件.bin"]

                # 再取回来：对方的剪贴板上现在就是我们刚传过去的那三个（助手不把自己刚放上去的当成新变化，
                # 所以这里由界面主动要一次）
                seq = bridge.seq()  # 假剪贴板里本来就有这 3 个名字（刚「复制」的），只能等它被重新放上去
                await send(ws, type="helper.pull")
                await wait_until(lambda: bridge.seq() > seq)
                await helper_messages(ws, 0.5)  # 等这一轮传送收尾
                assert received_files(Path(bridge.clipboard()[0]).parent) == {"合同.txt": doc.read_bytes(), "资料/说明.txt": nested.read_bytes(), "大文件.bin": blob.read_bytes()}

                # 忘记配对：真助手把这台设备从 devices.json 里去掉
                await send(ws, type="helper.forget")
                assert (await wait_state(ws, "unpaired"))["notice"] == ""
                assert not json.loads((state / "devices.json").read_text())["devices"]
            finally:
                await ws.close()
    finally:
        process.terminate()
        await asyncio.to_thread(process.wait, 5)
