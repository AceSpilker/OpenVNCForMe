"""后端作为独立进程运行的检查：启动时报告就绪，桌面壳主进程消失后跟着退出。"""
from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parents[1]


def _start_backend(data_dir: Path, watch_parent: bool) -> subprocess.Popen:
    env = {**os.environ, "PYTHONPATH": str(BACKEND_ROOT), "OPENVNC_DATA_DIR": str(data_dir)}
    env.pop("OPENVNC_PORT", None)
    env.pop("OPENVNC_READY_FILE", None)
    if watch_parent:
        env["OPENVNC_WATCH_PARENT"] = "1"
    else:
        env.pop("OPENVNC_WATCH_PARENT", None)
    return subprocess.Popen(
        [sys.executable, "-m", "app.main"],
        cwd=BACKEND_ROOT,
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        encoding="utf-8",  # 后端按 UTF-8 输出就绪行；西文 Windows 的默认编码不是 UTF-8
    )


def _wait_ready(proc: subprocess.Popen, timeout: float = 20.0) -> dict:
    """等 stdout 上的就绪行。用线程读，后端一直不吭声时这里不会卡死。"""
    lines: queue.Queue = queue.Queue()
    threading.Thread(target=lambda: [lines.put(line) for line in proc.stdout], daemon=True).start()
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            line = lines.get(timeout=0.2)
        except queue.Empty:
            continue
        message = json.loads(line)
        if message.get("type") == "ready":
            assert isinstance(message["port"], int) and message["port"] > 0
            return message
    raise AssertionError("后端没有在 stdout 报告就绪")


def _wait_exit(proc: subprocess.Popen, timeout: float) -> int | None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            return proc.returncode
        time.sleep(0.05)
    return None


def test_backend_exits_when_the_desktop_shell_goes_away(tmp_path: Path):
    """桌面壳把 stdin 接成管道：管道断了（主进程崩溃或被强杀）后端要自己退出，不留孤儿进程。"""
    proc = _start_backend(tmp_path, watch_parent=True)
    try:
        _wait_ready(proc)
        proc.stdin.close()  # 相当于主进程没了
        code = _wait_exit(proc, 10)
        assert code == 0, "stdin 断开后后端应当自行退出"
    finally:
        if proc.poll() is None:
            proc.kill()
        proc.wait(timeout=5)


def test_backend_ignores_stdin_unless_asked(tmp_path: Path):
    """没有要求盯 stdin 时（手工调试等场景），stdin 关闭不能影响后端运行。"""
    proc = _start_backend(tmp_path, watch_parent=False)
    try:
        _wait_ready(proc)
        proc.stdin.close()
        time.sleep(1.0)
        assert proc.poll() is None, "没有设置 OPENVNC_WATCH_PARENT 时不应因为 stdin 关闭而退出"
    finally:
        proc.kill()
        proc.wait(timeout=5)


def test_stdio_is_switched_to_utf8(monkeypatch):
    """桌面壳按 UTF-8 读后端的输出，后端就得按 UTF-8 写。
    模拟中文 Windows：输出流一开始用的是 GBK，切换后写出去的中文是 UTF-8 字节。
    newline 写死成 "\n"：真实输出在 Windows 上会把 \n 翻成 \r\n，那跟编码无关（桌面壳按行读，
    两种都认），这条只验编码切换。"""
    import io

    from app import main as backend_main

    raw = io.BytesIO()
    stream = io.TextIOWrapper(raw, encoding="gbk", newline="\n", write_through=True)
    monkeypatch.setattr(sys, "stdout", stream)
    monkeypatch.setattr(sys, "stderr", stream)

    backend_main._use_utf8_stdio()
    assert stream.encoding.lower() == "utf-8"
    stream.write("后端已启动\n")
    assert raw.getvalue() == "后端已启动\n".encode("utf-8")


def test_stdio_without_streams_is_fine(monkeypatch):
    """Windows 下的引擎是窗口程序：没人给它接管道时 stdout / stderr 是空的，不能因此启动失败。"""
    from app import main as backend_main

    monkeypatch.setattr(sys, "stdout", None)
    monkeypatch.setattr(sys, "stderr", None)
    backend_main._use_utf8_stdio()
