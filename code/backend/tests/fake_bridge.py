"""测试用的假桥接进程：按 app/helper/bridge.py 里的行协议实现本机那一半，剪贴板放在状态文件里。

不碰真实的系统剪贴板。状态文件由 OPENVNC_FAKE_BRIDGE_STATE 指定，内容是：

    {"files": [{"name", "path", "size", "dir"}], "seq": 整数, "self": [路径]}

测试往状态文件里写一批 files、把 seq 加一，就是「用户在本机复制了这些文件」；self 里是它自己刚放上去的路径。
用法：由 LocalBridge 当成助手启动（OPENVNC_HELPER 指向这个文件）。
"""

from __future__ import annotations

import json
import os
import queue
import sys
import threading
import time


def load(path: str) -> dict:
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except (FileNotFoundError, ValueError):
        return {"files": [], "seq": 0}


def save(path: str, state: dict) -> None:
    with open(path + ".tmp", "w", encoding="utf-8") as handle:
        json.dump(state, handle, ensure_ascii=False)
    # Windows 上目标文件正被别的进程读着的时候，os.replace 会报「拒绝访问」（POSIX 上不会有这回事）。
    # 假桥接进程每 50 毫秒读一次这个文件，撞上了就稍等再换
    for attempt in range(50):
        try:
            os.replace(path + ".tmp", path)
            return
        except PermissionError:
            if attempt == 49:
                raise
            time.sleep(0.02)


def describe(path: str) -> dict:
    name = os.path.basename(path.rstrip("/\\"))
    if os.path.isdir(path):
        return {"name": name, "path": path, "size": 0, "dir": True}
    return {"name": name, "path": path, "size": os.path.getsize(path), "dir": False}


def emit(message: dict) -> None:
    sys.stdout.write(json.dumps(message, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main() -> None:
    # 行协议一律 UTF-8，和真的助手（Go 程序）一致。Windows 上管道的默认编码是系统代码页：
    # 文件名里有中文时它会按 GBK 写出去，后端按 UTF-8 解不开，整条消息被当成看不懂的行丢掉——
    # 表现是「复制了文件，被控机什么都收不到」（0.2.0 在 Windows 虚拟机里实测发现）
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    path = os.environ["OPENVNC_FAKE_BRIDGE_STATE"]
    state = load(path)
    seen = state["seq"]
    emit(
        {
            "event": "ready",
            "version": "fake",
            "platform": "test",
            "seq": seen,
            "files": state["files"],
            "supported": True,
        }
    )
    # Windows 的 select 只支持 socket，stdin 的管道注册不进去（0.2.0 在 Windows 虚拟机里实测发现，
    # 假桥接进程一启动就崩，后端拿不到 ready，整组文件剪贴板测试超时）。开一个线程按行读 stdin，
    # 主循环还是 50ms 一拍：处理请求、盯状态文件，两个平台行为一致
    lines: queue.Queue[bytes] = queue.Queue()

    def pump() -> None:
        for line in sys.stdin.buffer:
            lines.put(line)
        lines.put(b"")  # stdin 关闭：后端走了

    threading.Thread(target=pump, daemon=True).start()
    buffered = b""
    while True:
        try:
            chunk = lines.get(timeout=0.05)
        except queue.Empty:
            chunk = None
        if chunk == b"":
            return  # 后端走了
        if chunk:
            buffered += chunk
            while b"\n" in buffered:
                line, buffered = buffered.split(b"\n", 1)
                if not line.strip():
                    continue
                try:
                    request = json.loads(line)
                except ValueError:
                    continue  # 看不懂的行不答复
                if not isinstance(request, dict) or "id" not in request:
                    continue
                state = load(path)
                operation = request.get("op")
                if operation == "clip.get":
                    emit({"id": request["id"], "ok": True, "files": state["files"]})
                elif operation == "clip.set":
                    paths = request.get("paths") or []
                    if not paths:
                        emit({"id": request["id"], "ok": False, "error": "没有要放到剪贴板上的文件"})
                        continue
                    state = {"files": [describe(item) for item in paths], "seq": state["seq"] + 1, "self": paths}
                    save(path, state)
                    emit({"id": request["id"], "ok": True, "files": state["files"]})
                    emit({"event": "clip.changed", "seq": state["seq"], "self": True, "files": state["files"]})  # 自己放上去的
                    seen = state["seq"]
                elif operation == "ping":
                    emit({"id": request["id"], "ok": True, "version": "fake"})
                else:
                    emit({"id": request["id"], "ok": False, "error": f"不认识的请求「{operation}」"})
        state = load(path)
        if state["seq"] != seen:
            seen = state["seq"]
            files = state["files"]
            own = state.get("self") or []
            if not (own and [item["path"] for item in files] == own):  # 不是自己刚放上去的才报
                emit({"event": "clip.changed", "seq": seen, "self": False, "files": files})


if __name__ == "__main__":
    main()
