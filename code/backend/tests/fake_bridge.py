"""测试用的假桥接进程：按 app/helper/bridge.py 里的行协议实现本机那一半，剪贴板放在状态文件里。

不碰真实的系统剪贴板。状态文件由 OPENVNC_FAKE_BRIDGE_STATE 指定，内容是：

    {"files": [{"name", "path", "size", "dir"}], "seq": 整数, "self": [路径]}

测试往状态文件里写一批 files、把 seq 加一，就是「用户在本机复制了这些文件」；self 里是它自己刚放上去的路径。
用法：由 LocalBridge 当成助手启动（OPENVNC_HELPER 指向这个文件）。
"""

from __future__ import annotations

import json
import os
import selectors
import sys


def load(path: str) -> dict:
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except (FileNotFoundError, ValueError):
        return {"files": [], "seq": 0}


def save(path: str, state: dict) -> None:
    with open(path + ".tmp", "w", encoding="utf-8") as handle:
        json.dump(state, handle, ensure_ascii=False)
    os.replace(path + ".tmp", path)


def describe(path: str) -> dict:
    name = os.path.basename(path.rstrip("/\\"))
    if os.path.isdir(path):
        return {"name": name, "path": path, "size": 0, "dir": True}
    return {"name": name, "path": path, "size": os.path.getsize(path), "dir": False}


def emit(message: dict) -> None:
    sys.stdout.write(json.dumps(message, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main() -> None:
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
    selector = selectors.DefaultSelector()
    selector.register(sys.stdin, selectors.EVENT_READ)
    buffered = b""
    while True:
        for _, _ in selector.select(timeout=0.05):
            chunk = os.read(sys.stdin.fileno(), 1 << 20)
            if not chunk:
                return  # 后端走了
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
