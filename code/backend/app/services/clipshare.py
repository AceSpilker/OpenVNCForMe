"""文件剪贴板：本机剪贴板里的文件和被控机剪贴板里的文件，配对之后自动互传。

每个会话一条链路：

    本机系统剪贴板 ⇄ 本机桥接进程（openvnc-helper bridge）⇄ 后端 ⇄ 被控机上的助手（serve）⇄ 被控机系统剪贴板

在这边复制了文件：桥接进程报「本机剪贴板里的文件变了」，后端把文件传给那台电脑的助手，助手把它们放到那边的剪贴板上，
在那边直接粘贴就行。反方向一样：那边复制了文件，助手通知过来，后端取回来写进下载目录，再放上本机的剪贴板。
文字不走这条路（文字一直走 VNC 协议自己的剪贴板）。

- 配对只需一次。令牌由渲染进程存在 Electron safeStorage 里，每次开会话时交给后端，后端只在内存里持有；
  连接上只记下助手证书的指纹，之后每次连接都核对。
- 不来回传：自己刚放上剪贴板的变化（桥接报 self、助手那边的 clip.set）不会再传回去。
- 方向跟着「剪贴板同步」设置：both 双向、send 只发、recv 只收、off 关。
- 文件只写进下载目录下的「OpenVNCForMe 剪贴板/<时间>/」，文件名逐段净化，不按对方给的路径落盘。
- 经 SSH 隧道连的主机，到助手的连接也走同一条隧道。

给界面的消息（经会话的 WebSocket 发给所有观看者）：
    {type:'helper', state, reason, notice, device, limits, files, localFiles, canSend, canRecv, token?}
    {type:'helperProgress', direction, name, transferred, total, index, count} / {type:'helperProgress', done:true}
界面发来的请求：helper.attach {token} / helper.pair {code} / helper.forget / helper.refresh / helper.push / helper.pull {refs}
（helper.forget 会先请助手作废这台设备的令牌，再清掉本机的记录）
"""

from __future__ import annotations

import asyncio
import logging
import os
import platform
import re
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

from app.helper.bridge import LocalBridge
from app.helper.client import DATA_CHUNK, HELPER_DEFAULT_PORT, HelperClient, HelperError, explain, parse_pairing_code
from app.services.ssh import open_forward

log = logging.getLogger("openvnc.clipshare")

RECEIVE_SUBDIR = "OpenVNCForMe 剪贴板"
TUNNEL_TIMEOUT = 10.0
KEEPALIVE_SECONDS = 30.0  # 助手那边 3 分钟没有任何消息就断开，这里隔 30 秒 ping 一次
PULL_TIMEOUT = 300.0  # 一个文件这么久还没传完就放弃
MAX_NAME_RUNES = 120
# Windows 当成设备名的名字（和 helper/inbox.go 一致）
RESERVED_NAMES = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}
_BAD_CHARS = set('<>:"/\\|?*')


def safe_relpath(name: str) -> str:
    """对方给的「收件目录里的相对路径」→ 可以放心拼到收件目录下面的路径：逐段净化，去掉空段、「.」和「..」。"""
    segments: list[str] = []
    for part in re.split(r"[/\\]", name):
        if part in ("", ".", ".."):
            continue
        cleaned = "".join(ch for ch in part if ord(ch) >= 0x20 and ch != "\x7f" and ch not in _BAD_CHARS).strip(" .")
        if not cleaned:
            continue
        if len(cleaned) > MAX_NAME_RUNES:
            tail = cleaned[-16:]
            ext = f".{tail.split('.', 1)[1]}" if "." in tail else ""
            cleaned = cleaned[: MAX_NAME_RUNES - len(ext)] + ext
        if cleaned.split(".", 1)[0].upper() in RESERVED_NAMES:
            cleaned = "_" + cleaned
        segments.append(cleaned)
    return "/".join(segments) or "file"


def _top(name: str) -> str:
    return name.split("/", 1)[0]


def _refs(files: list[dict[str, Any]]) -> tuple:
    return tuple(str(f.get("ref") or "") for f in files)


def _public(files: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """给界面的文件列表：不带本机路径"""
    return [{k: v for k, v in f.items() if k != "path"} for f in files]


def _size_text(size: int) -> str:
    if size < 1024:
        return f"{size} B"
    if size < 1024 * 1024:
        return f"{size / 1024:.0f} KB"
    return f"{size / 1024 / 1024:.1f} MB"


@dataclass
class ClipLink:
    """一个会话到它那台电脑上助手的链路"""

    session_id: str
    name: str
    connection_id: int
    host: str
    port: int
    tunnel: Any  # 经 SSH 隧道连的主机：到助手的连接也走它
    clip_mode: str
    state: str = "connecting"  # unavailable / unpaired / needToken / connecting / paired / error
    reason: str = ""  # state 为 error 时给用户看的解释
    notice: str = ""  # 最近一次传输出的问题（连接没断，只是这次没传成）
    device: str = ""
    limits: dict[str, int] = field(default_factory=dict)
    files: list[dict[str, Any]] = field(default_factory=list)  # 被控机剪贴板里的文件
    token: str = ""  # 只在内存里
    fingerprint: str = ""
    client: HelperClient | None = None
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    pushed_refs: tuple = ()  # 本机剪贴板里现在是这些文件，已经传给对方了
    pulled_refs: tuple = ()  # 对方剪贴板里现在是这些文件，已经取回本机了
    progress: dict[str, Any] | None = None
    generation: int = 0  # 每次（重新）连接加一：旧连接迟到的回调据此作废

    def can_send(self) -> bool:
        return self.clip_mode in ("both", "send")

    def can_recv(self) -> bool:
        return self.clip_mode in ("both", "recv")


class ClipShare:
    def __init__(self, repos: Any, bridge: LocalBridge, *, notify: Callable[..., None] | None = None) -> None:
        self.repos = repos
        self.bridge = bridge
        self._notify = notify  # notify(session_id, message, only=None)：把消息发给这个会话的观看者
        self.links: dict[str, ClipLink] = {}
        self.device_name = platform.node() or "OpenVNCForMe"
        self.tasks: set[asyncio.Task] = set()
        self._downloads: Callable[[], str] = self._default_downloads
        bridge.on_change = self._local_changed

    # ---------------- 会话进出 ----------------

    async def attach(self, session: Any, viewer: Any = None) -> None:
        """有人开始看这个会话：给它在需要时建一条到助手的链路，并把现在的状态告诉它。"""
        link = self.links.get(session.id)
        if link is None:
            if session.connection_id is None:
                return  # 没保存的临时连接不提供文件剪贴板：配对结果无处可记
            connection = await asyncio.to_thread(self.repos.get_connection, session.connection_id)
            if connection is None:
                return
            link = ClipLink(
                session_id=session.id,
                name=session.name,
                connection_id=session.connection_id,
                host=str(connection.get("host") or ""),
                port=int(connection.get("helperPort") or HELPER_DEFAULT_PORT),
                tunnel=getattr(session, "tunnel", None),
                clip_mode=session.clip_mode,
                fingerprint=str(connection.get("helperFingerprint") or ""),
            )
            self.links[session.id] = link
            self._spawn(self._begin(link))
        else:
            link.clip_mode = session.clip_mode
        self._state(link, only=viewer)

    async def close(self, session_id: str) -> None:
        link = self.links.pop(session_id, None)
        if link is not None:
            await self._drop(link)

    async def shutdown(self) -> None:
        for link in list(self.links.values()):
            await self._drop(link)
        self.links.clear()
        await self.bridge.stop()

    # ---------------- 界面发来的请求 ----------------

    async def handle(self, session: Any, data: dict[str, Any]) -> None:
        link = self.links.get(session.id)
        if link is None or link.state == "unavailable":
            return  # 本机没有助手：配对了也没用（本机的剪贴板读写都靠它）
        kind = data.get("type")
        if kind == "helper.attach":
            token = str(data.get("token") or "").strip()
            if link.fingerprint and token:
                self._spawn(self._connect(link, token=token))
        elif kind == "helper.pair":
            try:
                part, pin = parse_pairing_code(str(data.get("code") or ""))
            except ValueError as exc:
                link.state, link.reason = "error", str(exc)
                self._state(link)
                return
            self._spawn(self._connect(link, token="", pin=pin, fingerprint=part))
        elif kind == "helper.forget":
            await self._forget(link)
        elif kind == "helper.refresh":
            self._spawn(self._refresh(link))
        elif kind == "helper.push":
            files = await self.bridge.get_files()
            self._spawn(self._push(link, files, force=True))
        elif kind == "helper.pull":
            wanted = {str(ref) for ref in (data.get("refs") if isinstance(data.get("refs"), list) else []) if isinstance(ref, str)}
            files = [f for f in link.files if str(f.get("ref") or "") in wanted] or link.files
            self._spawn(self._pull(link, files, force=True))

    # ---------------- 建立链路 ----------------

    async def _begin(self, link: ClipLink) -> None:
        if not await self.bridge.start():
            link.state = "unavailable"  # 这个安装包里没有助手，或者本机的助手起不来
        elif not link.fingerprint:
            link.state = "unpaired"
        else:
            link.state = "needToken"  # 配对过：等界面把令牌送来（helper.attach）
        self._state(link)

    async def _connect(self, link: ClipLink, *, token: str, pin: str | None = None, fingerprint: str = "") -> None:
        """连上那台电脑的助手。pin 给了就是第一次配对，否则凭令牌。"""
        link.generation += 1
        generation = link.generation
        old, link.client = link.client, None
        if old is not None:
            await old.close()
        link.state, link.reason, link.notice = "connecting", "", ""
        self._state(link)
        client = HelperClient(fingerprint=fingerprint or link.fingerprint, token=token)
        client.on_clip_changed = lambda files: self._remote_changed(link, generation, files)
        try:
            await client.connect(lambda: self._open_stream(link))
            paired = pin is not None
            if paired:
                link.token = await client.pair(pin, self.device_name)
                link.fingerprint = client.peer_fingerprint
            else:
                link.token = token
                await client.hello()
        except HelperError as exc:
            await client.close()
            if generation != link.generation:
                return
            link.state, link.reason = "error", explain(exc)
            self._state(link)
            return
        except Exception:  # noqa: BLE001 - 不该发生的异常也不能把会话拖垮
            await client.close()
            if generation != link.generation:
                return
            link.state, link.reason = "error", "连接助手时出了错"
            self._state(link)
            raise
        if generation != link.generation:
            await client.close()
            return
        link.client = client
        link.state, link.device, link.limits = "paired", client.device, client.limits
        link.files = list(client.files)
        link.pushed_refs, link.pulled_refs = (), ()
        if pin is not None:
            await asyncio.to_thread(self.repos.set_helper_fingerprint, link.connection_id, link.fingerprint)
            await asyncio.to_thread(
                self.repos.add_audit, "security", link.name, f"和「{client.device}」上的远程助手配对（指纹 {link.fingerprint}）"
            )
        self._state(link, token=link.token if pin is not None else None)
        self._spawn(self._keep_alive(link, client, generation))
        await self._initial_sync(link)

    async def _keep_alive(self, link: ClipLink, client: HelperClient, generation: int) -> None:
        """隔一会儿 ping 一次：那边的助手停了、网络断了，要能发现并把状态改过来，不能等到下次传文件才知道。"""
        while link.client is client and generation == link.generation:
            await asyncio.sleep(KEEPALIVE_SECONDS)
            if link.client is not client or generation != link.generation:
                return
            try:
                await client.ping()
            except HelperError as exc:
                await self._failed(link, exc)
                return

    async def _open_stream(self, link: ClipLink) -> Any:
        if link.tunnel is not None:
            return await open_forward(link.tunnel, link.host, link.port, TUNNEL_TIMEOUT)
        return await asyncio.open_connection(link.host, link.port)

    async def _initial_sync(self, link: ClipLink) -> None:
        """连上时对齐一次：本机剪贴板里有文件就传过去（本机的优先）；本机没有、对方有，就取回来。"""
        try:
            local = await self.bridge.get_files()
        except HelperError as exc:
            link.notice = explain(exc)
            self._state(link)
            return
        if local and link.can_send():
            await self._push(link, local)
        elif link.files and not local and link.can_recv():
            await self._pull(link, link.files)

    async def _forget(self, link: ClipLink) -> None:
        # 连得上就先让那台电脑忘掉这台设备（unpair）：旧令牌从此作废。连不上时通知不到——本机这边已经忘了，
        # 那边的令牌没人再用，但也没被吊销，在弹层里说明怎么办
        revoked = False
        client = link.client
        if client is not None and link.state == "paired" and link.token:
            try:
                await asyncio.wait_for(client.unpair(), 10.0)
                revoked = True
            except (HelperError, asyncio.TimeoutError, OSError) as exc:
                log.info("让「%s」忘记配对没有成功：%s", link.name, exc)
        paired_before = bool(link.token or link.fingerprint)
        await self._drop(link)
        link.token, link.notice = "", ""
        await asyncio.to_thread(self.repos.set_helper_fingerprint, link.connection_id, "")
        await asyncio.to_thread(
            self.repos.add_audit, "security", link.name, "忘记了远程助手的配对" + ("（那台电脑上也已作废）" if revoked else "")
        )
        link.state = "unpaired" if self.bridge.available else "unavailable"
        if paired_before and not revoked:
            link.notice = "那台电脑上的助手现在连不上，它那边还记着这台设备。要彻底断开，请在那台电脑上删除助手数据目录（openvnc-helper.state）里的 devices.json"
        self._state(link)

    async def _refresh(self, link: ClipLink) -> None:
        client = link.client
        if client is None or link.state != "paired":
            return
        generation = link.generation
        try:
            files = await client.clip_get()
        except HelperError as exc:
            if link.generation == generation:
                await self._failed(link, exc)
            return
        if link.generation != generation:
            return
        link.files = files
        self._state(link)

    async def _drop(self, link: ClipLink) -> None:
        link.generation += 1  # 迟到的回调一律作废
        client, link.client = link.client, None
        if client is not None:
            await client.close()
        link.progress = None

    # ---------------- 本机 → 被控机 ----------------

    def _local_changed(self, files: list[dict[str, Any]]) -> None:
        """本机剪贴板里的文件变了（不是自己放上去的）：每个配对过的会话各自传给对方的助手。"""
        for link in list(self.links.values()):
            if link.state == "paired" and link.client is not None and link.can_send():
                self._spawn(self._push(link, files))

    async def _push(self, link: ClipLink, files: list[dict[str, Any]], *, force: bool = False) -> None:
        async with link.lock:
            client = link.client
            refs = _refs(files)
            if client is None or link.state != "paired":
                return
            generation = link.generation
            if not link.can_send() and not force:
                return  # 设置成只收 / 关：本机的文件不往外传
            if refs == link.pushed_refs and not force:
                return  # 对方剪贴板上已经是这些文件了
            entries: list[tuple[str, str, int]] = []
            skipped: list[str] = []
            total = 0
            max_file, max_batch = link.limits.get("maxFile") or 0, link.limits.get("maxBatch") or 0
            for f in files:
                path = str(f.get("path") or "")
                try:
                    if f.get("dir"):
                        found = await asyncio.to_thread(_walk_folder, path)
                    else:
                        found = [(str(f.get("name") or "file"), path, int(f.get("size") or 0))]
                except OSError as exc:
                    skipped.append(f"{f.get('name') or path} 读不了（{exc.strerror or exc}）")
                    continue
                for name, file_path, size in found:
                    if max_file and size > max_file:
                        skipped.append(f"{name} 超过那台电脑的单文件上限（{_size_text(max_file)}）")
                        continue
                    if max_batch and total + size > max_batch:
                        skipped.append("这一次复制的文件总大小超过那台电脑的上限，后面的没有传")
                        break
                    total += size
                    entries.append((name, file_path, size))
            if not entries:
                link.notice = "；".join(skipped) or "没有可传送的文件"
                self._state(link)
                return
            tops: list[str] = []
            for name, _, _ in entries:
                top = _top(name)
                if top not in tops:
                    tops.append(top)
            link.notice = ""
            link.progress = {"direction": "send", "name": "", "transferred": 0, "total": total, "index": 0, "count": len(entries)}
            self._progress(link)
            try:
                done_bytes = 0
                for index, (name, file_path, size) in enumerate(entries, start=1):
                    shown = {"base": done_bytes, "name": name, "index": index}

                    def report(sent: int, shown: dict[str, Any] = shown) -> None:
                        if link.progress is None:
                            return
                        link.progress.update(name=shown["name"], transferred=shown["base"] + sent, index=shown["index"])
                        self._progress(link)

                    await client.push(name, size, _file_chunks(file_path), report)
                    done_bytes += size
                await client.clip_set(tops)
                link.pushed_refs = refs
                # 那台电脑的剪贴板现在装的就是刚传过去的文件。助手不会把自己放上去的变化通知回来，
                # 所以这里重新读一遍它的清单（取文件用的编号也换了）：弹层里才是准的，「取到本机」才不会去要旧文件
                link.files = await client.clip_get()
                link.pulled_refs = ()
                self._state(link)
                await asyncio.to_thread(
                    self.repos.add_audit,
                    "file",
                    link.name,
                    f"文件剪贴板 → 「{link.device}」：{'、'.join(tops[:5])}{'…' if len(tops) > 5 else ''}"
                    f"（{len(entries)} 个文件，{_size_text(total)}）",
                )
            except HelperError as exc:
                if link.generation == generation:
                    await self._failed(link, exc)
            except OSError as exc:
                if link.generation == generation:
                    await self._failed(link, HelperError("local", f"读本机的文件出错（{exc.strerror or exc}）"))
            finally:
                link.progress = None
                self._progress(link, done=True)
            if link.generation != generation:
                return  # 传到一半这段连接被放下了（忘记配对、会话关闭）：迟到的结果不再算数
            if skipped:
                link.notice = "有文件没有传送：" + "；".join(skipped[:3]) + ("…" if len(skipped) > 3 else "")
            self._state(link)  # 上一次的说明清掉了（或者换成了这一次的），都要让界面知道

    # ---------------- 被控机 → 本机 ----------------

    def _remote_changed(self, link: ClipLink, generation: int, files: list[dict[str, Any]]) -> None:
        if generation != link.generation:
            return
        link.files = files
        self._state(link)
        if files and link.can_recv():
            self._spawn(self._pull(link, files))

    async def _pull(self, link: ClipLink, files: list[dict[str, Any]], *, force: bool = False) -> None:
        async with link.lock:
            client = link.client
            refs = _refs(files)
            if client is None or link.state != "paired":
                return
            generation = link.generation
            if not link.can_recv() and not force:
                return  # 设置成只发 / 关：那边的文件不往本机取
            if refs == link.pulled_refs and not force:
                return
            try:
                receive = await asyncio.to_thread(_Receive.create, self._receive_root())
            except OSError as exc:
                await self._failed(link, HelperError("local", f"建不了接收目录（{exc.strerror or exc}）"))
                return
            sizes = [int(f.get("size") or 0) for f in files]
            link.notice = ""
            link.progress = {"direction": "recv", "name": "", "transferred": 0, "total": sum(sizes), "index": 0, "count": len(files)}
            self._progress(link)
            try:
                notes: list[str] = []
                for f in files:
                    if link.progress is not None:
                        link.progress["name"] = str(f.get("name") or "")
                    self._progress(link)
                    note = await client.pull(str(f.get("ref") or ""), receive.sink, timeout=PULL_TIMEOUT)
                    if note:
                        notes.append(f"{f.get('name') or ''}：{note}")
                if receive.paths:
                    await self.bridge.set_files([str(path) for path in receive.paths])
                    link.pulled_refs = refs
                    await asyncio.to_thread(
                        self.repos.add_audit,
                        "file",
                        link.name,
                        f"文件剪贴板 ← 「{link.device}」：{'、'.join(_top(p.name) for p in receive.paths[:5])}"
                        f"（{len(receive.files)} 个文件，{_size_text(receive.total)}）→ {receive.dir}",
                    )
            except HelperError as exc:
                await receive.abort()  # 先把没收完的半截文件收掉，再告诉界面
                if link.generation == generation:
                    await self._failed(link, exc)
            except OSError as exc:
                await receive.abort()
                if link.generation == generation:
                    await self._failed(link, HelperError("local", f"写接收目录出错（{exc.strerror or exc}）"))
            finally:
                await receive.abort()  # 成功时没有残留，这一步什么都不做
                link.progress = None
                self._progress(link, done=True)
            if link.generation != generation:
                return  # 取到一半这段连接被放下了（忘记配对、会话关闭）：迟到的结果不再算数
            if notes:
                link.notice = "；".join(notes)
            self._state(link)

    # ---------------- 出错 / 通知 ----------------

    async def _failed(self, link: ClipLink, exc: HelperError) -> None:
        link.notice = explain(exc)
        if exc.code in ("closed", "connect", "timeout", "unauthorized", "fingerprint", "protocol"):
            # 连接本身不行了：断开，让界面显示原因
            link.state, link.reason = "error", link.notice
            client, link.client = link.client, None
            if client is not None:
                await client.close()
        self._state(link)

    def _message(self, link: ClipLink, token: str | None = None) -> dict[str, Any]:
        message: dict[str, Any] = {
            "type": "helper",
            "state": link.state,
            "reason": link.reason,
            "notice": link.notice,
            "device": link.device,
            "limits": dict(link.limits),
            "files": _public(link.files),
            "canSend": link.can_send(),
            "canRecv": link.can_recv(),
            "fingerprint": link.fingerprint,
            "bridgeReady": self.bridge.running and self.bridge.supported,
        }
        if token is not None:
            message["token"] = token  # 刚配对成功的那一次才带：界面把它存进 safeStorage
        return message

    def _state(self, link: ClipLink, *, only: Any = None, token: str | None = None) -> None:
        if self._notify is not None:
            self._notify(link.session_id, self._message(link, token), only)

    def _progress(self, link: ClipLink, *, done: bool = False) -> None:
        if self._notify is None:
            return
        message: dict[str, Any] = {"type": "helperProgress", "done": done}
        if link.progress is not None:
            message.update({k: v for k, v in link.progress.items() if k != "done"})
        self._notify(link.session_id, message)

    def _spawn(self, coro: Any) -> None:
        task = asyncio.create_task(coro)
        self.tasks.add(task)
        task.add_done_callback(self._finished)

    def _finished(self, task: asyncio.Task) -> None:
        self.tasks.discard(task)
        if task.cancelled():
            return
        problem = task.exception()
        if problem is not None:
            log.error("文件剪贴板的后台任务出错：%r", problem, exc_info=problem)

    def _receive_root(self) -> Path:
        return Path(self._downloads()) / RECEIVE_SUBDIR

    def _default_downloads(self) -> str:
        settings = self.repos.get_settings()
        base = str(settings.get("downloadDir") or "").strip()
        if base:
            return base
        return str(Path.home() / "Downloads")


# ---------------- 文件 ----------------


def _walk_folder(root: str) -> list[tuple[str, str, int]]:
    """文件夹里的每个文件 →（带相对路径的名字, 本机路径, 大小）。读不了的项、特殊文件跳过。"""
    entries: list[tuple[str, str, int]] = []
    top = os.path.basename(root.rstrip("/\\")) or "folder"
    for folder, dirs, names in os.walk(root, followlinks=False):
        dirs[:] = sorted(d for d in dirs if not os.path.islink(os.path.join(folder, d)))  # 指向别的文件夹的链接不跟进去
        for name in sorted(names):
            path = os.path.join(folder, name)
            if os.path.islink(path) and not os.path.isfile(path):
                continue
            try:
                if not os.path.isfile(path):
                    continue
                size = os.path.getsize(path)
            except OSError:
                continue
            rel = os.path.relpath(path, root).replace(os.sep, "/")
            entries.append((f"{top}/{rel}", path, size))
    return entries


async def _file_chunks(path: str) -> AsyncIterator[bytes]:
    """按块读本机的文件（读在线程里做，不卡事件循环），每块切成数据帧大小。"""
    with open(path, "rb") as handle:
        while True:
            block = await asyncio.to_thread(handle.read, 1024 * 1024)
            if not block:
                return
            for start in range(0, len(block), DATA_CHUNK):
                yield block[start : start + DATA_CHUNK]


class _Receive:
    """把传回来的文件写进接收目录：先写 .part，一个文件收全了才改成正式名字。"""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.dir = root
        self.paths: list[Path] = []  # 顶层（要放上剪贴板的）
        self.files: list[Path] = []
        self.total = 0
        self._handle: Any = None
        self._part: Path | None = None
        self._final: Path | None = None
        self._expected = 0
        self._got = 0

    @classmethod
    def create(cls, root: Path) -> "_Receive":
        """新建这次的接收目录 <root>/<时间>（同一秒里已有就加序号）。"""
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        for n in range(1, 1000):
            candidate = root / (stamp if n == 1 else f"{stamp}-{n}")
            try:
                candidate.mkdir(parents=True, exist_ok=False)
            except FileExistsError:
                continue
            receive = cls(root)
            receive.dir = candidate
            return receive
        raise OSError("接收目录里同一秒的批次太多了")

    async def sink(self, kind: str, **info: Any) -> None:
        if kind == "begin":
            rel = safe_relpath(str(info["name"]))
            self._final = self.dir / rel
            self._final.parent.mkdir(parents=True, exist_ok=True)
            final = self._free_name(self._final)
            self._part = final.with_name(final.name + ".part")
            self._expected, self._got = int(info["size"]), 0
            self._handle = await asyncio.to_thread(open, self._part, "wb")
            self._final = final
        elif kind == "data":
            if self._handle is None:
                raise HelperError("protocol", "助手没有说明文件就开始发数据")
            data = info["data"]
            if self._got + len(data) > self._expected:
                raise HelperError("protocol", "助手发来的数据比声明的文件大小还多")
            await asyncio.to_thread(self._handle.write, data)
            self._got += len(data)
        elif kind == "done":
            handle, self._handle = self._handle, None
            part, self._part = self._part, None
            if handle is None or part is None or self._final is None:
                raise HelperError("protocol", "助手没有说明文件就开始发数据")
            await asyncio.to_thread(handle.close)
            if self._got != self._expected:
                raise HelperError("protocol", f"{info.get('name') or ''} 没有传完")
            await asyncio.to_thread(part.rename, self._final)
            self.files.append(self._final)
            self.total += self._got
            top = self.dir / _top(safe_relpath(str(info["name"])))
            if top not in self.paths:
                self.paths.append(top)

    def _free_name(self, final: Path) -> Path:
        """同一个名字已经收过一次（两个不同文件夹里同名的文件会落到同一层）：加序号。"""
        if final not in self.files and not final.exists():
            return final
        stem, suffix = final.stem, final.suffix
        for n in range(2, 10000):
            candidate = final.with_name(f"{stem} ({n}){suffix}")
            if candidate not in self.files and not candidate.exists():
                return candidate
        return final

    async def abort(self) -> None:
        """中断时把没收完的 .part 收掉。"""
        handle, self._handle = self._handle, None
        part, self._part = self._part, None
        if handle is not None:
            await asyncio.to_thread(handle.close)
        if part is not None:
            try:
                await asyncio.to_thread(part.unlink)
            except OSError:
                pass

