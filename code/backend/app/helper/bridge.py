"""本机的助手桥接进程（openvnc-helper bridge）。

后端把它当子进程启动，用它的标准输入输出说话，每行一条 JSON：

    后端 → 助手   {"id": 1, "op": "clip.get"}
                 {"id": 2, "op": "clip.set", "paths": ["…", "…"]}
                 {"id": 3, "op": "ping"}
    助手 → 后端   {"event": "ready", "version": "…", "platform": "…", "seq": 12, "files": […], "supported": true}
                 {"event": "clip.changed", "seq": 13, "self": false, "files": […]}
                 {"id": 1, "ok": true, "files": […]}   /   {"id": 2, "ok": false, "error": "…"}

整个后端只有这一个桥接进程（本机的系统剪贴板只有一份），所有会话共用：它报「本机剪贴板里的文件变了」，
每个配对过的会话各自把文件传给对方的助手。

file 描述里只有 name / ref / size / mtime / dir，path 是本机的绝对路径（不出本机）。
"""

from __future__ import annotations

import asyncio
import json
import logging
import subprocess
import sys
from collections import deque
from typing import Any, Callable

from app.helper.client import HelperError

CALL_TIMEOUT = 15.0
START_TIMEOUT = 10.0

log = logging.getLogger("openvnc.helper")


class LocalBridge:
    def __init__(self, binary: str) -> None:
        self.binary = binary
        self.supported = False  # 这个系统读得到剪贴板里的文件吗
        self.version = ""
        self.seq = 0  # 剪贴板的版本号，每变一次换一个（给界面和日志看）
        self.files: list[dict[str, Any]] = []
        self.on_change: Callable[[list[dict[str, Any]]], None] | None = None  # 本机剪贴板里的文件变了（不是自己放上去的）
        self.stderr_tail: deque[str] = deque(maxlen=20)  # 诊断用：桥接进程最后的几行报错
        self._process: asyncio.subprocess.Process | None = None
        self._waiters: dict[int, asyncio.Future] = {}
        self._next_id = 0
        self._ready = asyncio.Event()
        self._lock = asyncio.Lock()

    @property
    def available(self) -> bool:
        """这个安装包里带没带助手（没带的话文件剪贴板在本机用不了）"""
        return bool(self.binary)

    @property
    def running(self) -> bool:
        return self._process is not None and self._process.returncode is None

    async def start(self) -> bool:
        """启动桥接进程（已经起着就不重复起）。没有可执行文件、起不来、或者起来后不说话，都返回 False。"""
        async with self._lock:
            if self.running:
                return True
            if not self.binary:
                return False
            self._ready.clear()
            for waiter in self._waiters.values():
                if not waiter.done():
                    waiter.set_exception(HelperError("local", "本机的助手重新启动了，请再试一次"))
            self._waiters.clear()
            try:
                self._process = await asyncio.create_subprocess_exec(
                    *self._command(),
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    limit=16 << 20,  # 一次粘贴可能有很多文件，一行得放得下
                    # Windows 上打包后的后端没有控制台，启动一个控制台程序（助手是）系统会给它单开一个
                    # 黑色的命令行窗口弹在桌面上。不让它开：标准输入输出都走管道，用不着窗口
                    **({"creationflags": subprocess.CREATE_NO_WINDOW} if sys.platform == "win32" else {}),
                )
            except (OSError, ValueError) as exc:
                log.warning("本机的助手启动失败：%s", exc)
                self._process = None
                return False
            asyncio.create_task(self._read_stdout(), name="helper-bridge-out")
            asyncio.create_task(self._read_stderr(), name="helper-bridge-err")
            try:
                await asyncio.wait_for(self._ready.wait(), START_TIMEOUT)
            except asyncio.TimeoutError:
                log.warning("本机的助手启动后没有回应（%s）", "".join(self.stderr_tail)[-300:])
                await self._terminate()
                return False
            return True

    def _command(self) -> list[str]:
        # OPENVNC_HELPER 指向 .py 时用当前的 Python 跑它（端到端和后端测试用假的桥接，不碰真实的系统剪贴板）
        if self.binary.endswith(".py"):
            return [sys.executable, self.binary, "bridge"]
        return [self.binary, "bridge"]

    async def _read_stdout(self) -> None:
        process = self._process
        assert process is not None and process.stdout is not None
        try:
            while line := await process.stdout.readline():
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(msg, dict):
                    continue
                if "id" in msg:
                    waiter = self._waiters.pop(msg["id"], None)
                    if waiter is not None and not waiter.done():
                        waiter.set_result(msg)
                elif msg.get("event") == "ready":
                    self.version = str(msg.get("version") or "")
                    self.supported = bool(msg.get("supported"))
                    self.seq = int(msg.get("seq") or 0)
                    self.files = list(msg.get("files") or [])
                    self._ready.set()
                elif msg.get("event") == "clip.changed":
                    self.seq = int(msg.get("seq") or self.seq)
                    self.files = list(msg.get("files") or [])
                    if not msg.get("self") and self.on_change is not None:
                        self.on_change(self.files)
        except Exception as exc:  # noqa: BLE001 - 管道断了之类的
            log.debug("读本机助手的输出结束：%s", exc)
        finally:
            if self._process is process:
                self._process = None  # 下次 call() 会重新启动它
                self._ready.clear()
            for waiter in self._waiters.values():
                if not waiter.done():
                    waiter.set_exception(HelperError("local", "本机的助手退出了"))
            self._waiters.clear()

    async def _read_stderr(self) -> None:
        process = self._process
        assert process is not None and process.stderr is not None
        try:
            while line := await process.stderr.readline():
                self.stderr_tail.append(line.decode("utf-8", "replace").rstrip())
        except Exception:  # noqa: BLE001
            pass

    async def _terminate(self) -> None:
        process, self._process = self._process, None
        self._ready.clear()
        if process is None or process.returncode is not None:
            return
        try:
            process.terminate()
        except ProcessLookupError:
            return
        try:
            await asyncio.wait_for(process.wait(), 3)
        except asyncio.TimeoutError:
            process.kill()
            await process.wait()

    async def call(self, op: str, *, timeout: float = CALL_TIMEOUT, **fields: Any) -> dict[str, Any]:
        """请本机的助手做一件事，等它的答复。ok 为 false 时抛 HelperError。"""
        if not await self.start():
            raise HelperError("local", "这个安装包里没有远程助手，文件剪贴板在本机用不了")
        self._next_id += 1
        request_id = self._next_id
        loop = asyncio.get_running_loop()
        waiter: asyncio.Future = loop.create_future()
        self._waiters[request_id] = waiter
        try:
            line = (json.dumps({"id": request_id, "op": op, **fields}, ensure_ascii=False) + "\n").encode("utf-8")
            self._process.stdin.write(line)  # type: ignore[union-attr]
            await self._process.stdin.drain()  # type: ignore[union-attr]
            msg = await asyncio.wait_for(waiter, timeout)
        except asyncio.TimeoutError as exc:
            self._waiters.pop(request_id, None)
            raise HelperError("local", "本机的助手没有回应") from exc
        except HelperError:
            raise
        except Exception as exc:  # noqa: BLE001 - 管道断了：助手没了
            self._waiters.pop(request_id, None)
            raise HelperError("local", f"本机的助手没有回应（{exc}）") from exc
        if not msg.get("ok"):
            raise HelperError("local", str(msg.get("error") or "本机的助手报错"))
        return msg

    async def get_files(self) -> list[dict[str, Any]]:
        """本机剪贴板里现在的文件（带本机路径）"""
        msg = await self.call("clip.get")
        return list(msg.get("files") or [])

    async def set_files(self, paths: list[str]) -> None:
        await self.call("clip.set", paths=paths)

    async def stop(self) -> None:
        async with self._lock:
            await self._terminate()
