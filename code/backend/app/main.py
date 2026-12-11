"""程序入口：创建 FastAPI 应用，并按 Electron 侧车的约定报告就绪状态。

    python -m app.main

环境变量：
  OPENVNC_TOKEN        访问令牌（Electron 注入；缺省时自动生成）
  OPENVNC_PORT         监听端口（缺省随机）。只监听 127.0.0.1，不对外网开放
  OPENVNC_READY_FILE   就绪后把 {"type":"ready","port":N} 写到这个文件，同时也打印到 stdout
  OPENVNC_DATA_DIR     数据目录
  OPENVNC_WATCH_PARENT 设为 1 时盯着 stdin：读到 EOF（桌面壳主进程没了）就退出

独立调试时把打印出来的 OPENVNC_TOKEN 交给渲染进程（例如 `npm run dev:web` 会自动处理）。
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
import threading
import warnings
from contextlib import asynccontextmanager

# asyncssh 会触发 cryptography 的弃用警告，与功能无关；必须在导入它之前屏蔽
try:
    from cryptography.utils import CryptographyDeprecationWarning

    warnings.filterwarnings("ignore", category=CryptographyDeprecationWarning)
except Exception:  # noqa: BLE001 - 没装 cryptography 时无需处理
    pass
warnings.filterwarnings("ignore", category=DeprecationWarning, module=r"asyncssh\..*")

from fastapi import FastAPI, Request  # noqa: E402
from fastapi.exceptions import RequestValidationError  # noqa: E402
from fastapi.middleware.cors import CORSMiddleware  # noqa: E402
from fastapi.responses import JSONResponse  # noqa: E402
from starlette.exceptions import HTTPException as StarletteHTTPException  # noqa: E402

from app import api  # noqa: E402
from app.config import VERSION, db_path, get_token, helper_path  # noqa: E402
from app.helper.bridge import LocalBridge  # noqa: E402
from app.services.clipshare import ClipShare  # noqa: E402
from app.errors import ApiError  # noqa: E402
from app.services.sftp import SftpManager  # noqa: E402
from app.services.session import SessionManager  # noqa: E402
from app.storage.db import Database  # noqa: E402
from app.storage.repo import Repositories  # noqa: E402

log = logging.getLogger("openvnc")


@asynccontextmanager
async def lifespan(app: FastAPI):
    repos: Repositories = app.state.repos
    await asyncio.to_thread(repos.purge_audit, int(repos.get_settings().get("auditDays") or 0))
    await asyncio.to_thread(repos.add_audit, "system", "OpenVNCForMe", f"后端已启动（版本 {VERSION}）")
    yield
    await app.state.sessions.shutdown()
    await app.state.clipshare.shutdown()
    app.state.sftp.disconnect_all()
    await asyncio.to_thread(repos.db.close)


def create_app(db_file=None) -> FastAPI:  # noqa: ANN001
    db = Database(db_file or db_path())
    app = FastAPI(title="OpenVNCForMe", version=VERSION, lifespan=lifespan, docs_url=None, redoc_url=None)
    app.state.db = db
    app.state.repos = Repositories(db)
    app.state.sessions = SessionManager(app.state.repos)
    # 文件剪贴板：本机只有一个桥接进程，所有会话共用；每个会话各自连到对方电脑上的助手
    app.state.clipshare = ClipShare(app.state.repos, LocalBridge(helper_path()), notify=app.state.sessions.notify_clip)
    app.state.sessions.clipshare = app.state.clipshare
    app.state.sftp = SftpManager(known_hosts=db.path.parent / "known_hosts")

    # 渲染进程在 Electron 里来自 file://，在开发时来自 Vite 的端口，所以要放开跨域
    app.add_middleware(
        CORSMiddleware, allow_origins=["*"], allow_credentials=False, allow_methods=["*"], allow_headers=["*"]
    )

    @app.exception_handler(ApiError)
    async def _api_error(request: Request, exc: ApiError) -> JSONResponse:
        return JSONResponse(status_code=exc.status, content={"detail": exc.to_detail()})

    @app.exception_handler(RequestValidationError)
    async def _validation_error(request: Request, exc: RequestValidationError) -> JSONResponse:
        errors = exc.errors()
        message = "; ".join(f"{'.'.join(str(p) for p in e.get('loc', [])[1:])}: {e.get('msg', '')}" for e in errors[:3])
        return JSONResponse(status_code=422, content={"detail": {"code": "validation", "message": message or "请求参数不正确"}})

    @app.exception_handler(StarletteHTTPException)
    async def _http_error(request: Request, exc: StarletteHTTPException) -> JSONResponse:
        codes = {404: "not_found", 405: "validation", 413: "validation"}
        code = codes.get(exc.status_code, "error")
        return JSONResponse(status_code=exc.status_code, content={"detail": {"code": code, "message": str(exc.detail)}})

    @app.exception_handler(Exception)
    async def _unhandled(request: Request, exc: Exception) -> JSONResponse:
        log.exception("未处理的异常: %s", exc)
        return JSONResponse(status_code=500, content={"detail": {"code": "internal", "message": "服务内部错误"}})

    app.include_router(api.router)
    app.include_router(api.ws_router)
    return app


async def _serve() -> None:
    import uvicorn

    get_token()  # 没有注入时在这里生成，保证后续读取到的始终是同一个
    port = int(os.environ.get("OPENVNC_PORT") or 0)
    config = uvicorn.Config(
        create_app(),
        host="127.0.0.1",
        port=port,
        log_level="warning",
        access_log=False,
        ws_max_size=64 * 1024 * 1024,  # 上传文件时渲染进程按块发送，这里留足余量
        ws_max_queue=64,
        ws_per_message_deflate=False,  # 画面帧已经 zlib 压缩过，再做一层只浪费 CPU
        timeout_graceful_shutdown=3,
    )
    server = uvicorn.Server(config)
    task = asyncio.create_task(server.serve())
    while not server.started:
        if task.done():
            await task
            break
        await asyncio.sleep(0.02)
    actual_port = server.servers[0].sockets[0].getsockname()[1]  # type: ignore[union-attr,index]
    ready = json.dumps({"type": "ready", "port": actual_port, "version": VERSION, "pid": os.getpid()})
    print(ready, flush=True)  # Electron 侧车从 stdout 读这一行
    ready_file = os.environ.get("OPENVNC_READY_FILE")
    if ready_file:
        with open(ready_file, "a", encoding="utf-8") as handle:
            handle.write(ready + "\n")
    await task


def _watch_parent_pipe() -> None:
    """桌面壳把 stdin 接成一根管道并设置 OPENVNC_WATCH_PARENT：主进程没了（崩溃、被强杀）时这里读到 EOF，
    后端跟着退出，不留一个占着端口的孤儿进程。主进程正常退出时会先发结束信号，走不到这里。

    只在桌面壳显式要求时才启用：手工调试时 stdin 可能是终端或空设备，不能据此退出。
    """
    if os.environ.get("OPENVNC_WATCH_PARENT") != "1" or sys.stdin is None:
        return

    def _reader() -> None:
        try:
            while sys.stdin.buffer.read(4096):
                pass
        except Exception:  # noqa: BLE001 - 管道断开的各种形式都按「主进程没了」处理
            pass
        os._exit(0)

    threading.Thread(target=_reader, name="parent-watch", daemon=True).start()


def _use_utf8_stdio() -> None:
    """标准输出和错误输出统一成 UTF-8。

    日志里有中文。Windows 上接到管道的输出流默认用系统代码页（中文系统是 GBK），桌面壳按 UTF-8 读就是乱码；
    macOS / Linux 本来就是 UTF-8，调用它没有影响。没有输出流（窗口程序被直接双击运行）或流改不了时，什么都不做。
    """
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8")
        except (ValueError, OSError):  # noqa: PERF203 - 流已经关掉之类：保持原样，不影响启动
            pass


def main() -> None:
    _use_utf8_stdio()
    logging.basicConfig(level=logging.WARNING, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    _watch_parent_pipe()
    try:
        asyncio.run(_serve())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
