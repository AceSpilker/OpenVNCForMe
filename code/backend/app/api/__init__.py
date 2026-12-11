"""REST 与 WebSocket 接口，与 shared/protocol.ts 的「路径一览」一一对应。

  /api/*   需要请求头 X-App-Token
  /ws/*    会话与文件传输通道，令牌放在请求头或 ?token=
"""
from __future__ import annotations

import asyncio
import hmac
import platform
import posixpath
from typing import Any
from urllib.parse import quote

from fastapi import APIRouter, Body, Depends, File, Form, Request, UploadFile, WebSocket
from fastapi.responses import Response, StreamingResponse

from app.config import TOKEN_HEADER, VERSION, get_token
from app.errors import ApiError
from app.services import backup as backup_service
from app.services import diagnostics as diagnostics_service
from app.services.network import connect_test, lan_scan, mdns_available, probe_hosts, wake_on_lan
from app.services.sftp import SftpManager
from app.services.session import SessionManager
from app.storage.repo import AUDIT_TYPES, Repositories

MAX_PROBE_IDS = 500
MAX_IMPORT_BYTES = 16 * 1024 * 1024

ws_router = APIRouter(prefix="/ws")


# ---------------- 鉴权 ----------------


async def require_token(request: Request) -> None:
    expected = get_token()
    if not expected:
        return
    supplied = request.headers.get(TOKEN_HEADER) or request.query_params.get("token") or ""
    if not hmac.compare_digest(supplied.encode(), expected.encode()):
        raise ApiError(401, "unauthorized", "访问令牌缺失或不正确")


async def check_ws_token(websocket: WebSocket) -> None:
    expected = get_token()
    if not expected:
        return
    supplied = websocket.headers.get(TOKEN_HEADER) or websocket.query_params.get("token") or ""
    if not hmac.compare_digest(supplied.encode(), expected.encode()):
        await websocket.close(code=4401, reason="unauthorized")
        raise ApiError(401, "unauthorized", "访问令牌缺失或不正确")


router = APIRouter(prefix="/api", dependencies=[Depends(require_token)])




# ---------------- 小工具 ----------------


def _repos(request: Request) -> Repositories:
    return request.app.state.repos


def _object(payload: Any) -> dict:
    if not isinstance(payload, dict):
        raise ApiError(422, "validation", "请求体必须是 JSON 对象")
    return payload


def _call(fn, *args: Any) -> Any:  # noqa: ANN001
    """同步的仓库调用：把校验失败的 ValueError 转成 422。"""
    try:
        return fn(*args)
    except ValueError as exc:
        raise ApiError(422, "validation", str(exc)) from exc


def _ssh_available() -> bool:
    try:
        import asyncssh  # noqa: F401

        return True
    except Exception:  # noqa: BLE001
        return False


# ---------------- 健康检查 ----------------


@router.get("/health")
async def health() -> dict:
    return {
        "ok": True,
        "version": VERSION,
        "python": platform.python_version(),
        "platform": f"{platform.system()} {platform.release()} {platform.machine()}",
        "mdns": mdns_available(),
        "ssh": _ssh_available(),
    }


# ---------------- 连接 ----------------


@router.get("/connections")
def list_connections(request: Request) -> list[dict]:
    return _repos(request).list_connections()


@router.post("/connections", status_code=201)
def create_connection(request: Request, payload: Any = Body(...)) -> dict:
    repos = _repos(request)
    connection = _call(repos.create_connection, _object(payload))
    repos.add_audit("system", connection["name"], f"新建连接 {connection['host']}:{connection['port']}")
    return connection


@router.get("/connections/{conn_id}")
def get_connection(request: Request, conn_id: int) -> dict:
    connection = _repos(request).get_connection(conn_id)
    if connection is None:
        raise ApiError(404, "not_found", "连接不存在")
    return connection


@router.put("/connections/{conn_id}")
def update_connection(request: Request, conn_id: int, payload: Any = Body(...)) -> dict:
    repos = _repos(request)
    connection = _call(repos.update_connection, conn_id, _object(payload))
    if connection is None:
        raise ApiError(404, "not_found", "连接不存在")
    return connection


@router.delete("/connections/{conn_id}")
def delete_connection(request: Request, conn_id: int) -> dict:
    repos = _repos(request)
    connection = repos.get_connection(conn_id)
    if connection is None or not _call(repos.delete_connection, conn_id):
        raise ApiError(404, "not_found", "连接不存在")
    repos.add_audit("system", connection["name"], "删除连接")
    return {"ok": True}


@router.post("/probe")
async def probe_hosts_endpoint(request: Request, payload: Any = Body(...)) -> list[dict]:
    ids = _object(payload).get("ids")
    if not isinstance(ids, list) or len(ids) > MAX_PROBE_IDS or not all(isinstance(i, int) and not isinstance(i, bool) for i in ids):
        raise ApiError(422, "validation", f"ids 必须是最多 {MAX_PROBE_IDS} 个整数的数组")
    repos = _repos(request)
    connections = await asyncio.to_thread(lambda: [c for i in ids if (c := repos.get_connection(i)) is not None])
    if not connections:
        return []
    return await probe_hosts(connections)


@router.post("/connect/test")
async def connect_test_endpoint(request: Request, payload: Any = Body(...)) -> dict:
    repos = _repos(request)
    settings = await asyncio.to_thread(repos.get_settings)
    try:
        timeout = float(settings.get("sshTimeout") or 10)
    except (TypeError, ValueError):
        timeout = 10.0
    return await connect_test(_object(payload), ssh_timeout=timeout, known_hosts=repos.db.path.parent / "known_hosts")


# ---------------- 分组 / 模板 ----------------


@router.get("/groups")
def list_groups(request: Request) -> list[dict]:
    return _repos(request).list_groups()


@router.post("/groups", status_code=201)
def create_group(request: Request, payload: Any = Body(...)) -> dict:
    return _call(_repos(request).create_group, _object(payload))


@router.get("/groups/{group_id}")
def get_group(request: Request, group_id: int) -> dict:
    group = _repos(request).get_group(group_id)
    if group is None:
        raise ApiError(404, "not_found", "分组不存在")
    return group


@router.put("/groups/{group_id}")
def update_group(request: Request, group_id: int, payload: Any = Body(...)) -> dict:
    group = _call(_repos(request).update_group, group_id, _object(payload))
    if group is None:
        raise ApiError(404, "not_found", "分组不存在")
    return group


@router.delete("/groups/{group_id}")
def delete_group(request: Request, group_id: int) -> dict:
    if not _call(_repos(request).delete_group, group_id):
        raise ApiError(404, "not_found", "分组不存在")
    return {"ok": True}


@router.get("/templates")
def list_templates(request: Request) -> list[dict]:
    return _repos(request).list_templates()


@router.post("/templates", status_code=201)
def create_template(request: Request, payload: Any = Body(...)) -> dict:
    return _call(_repos(request).create_template, _object(payload))


@router.get("/templates/{template_id}")
def get_template(request: Request, template_id: int) -> dict:
    template = _repos(request).get_template(template_id)
    if template is None:
        raise ApiError(404, "not_found", "模板不存在")
    return template


@router.put("/templates/{template_id}")
def update_template(request: Request, template_id: int, payload: Any = Body(...)) -> dict:
    template = _call(_repos(request).update_template, template_id, _object(payload))
    if template is None:
        raise ApiError(404, "not_found", "模板不存在")
    return template


@router.delete("/templates/{template_id}")
def delete_template(request: Request, template_id: int) -> dict:
    if not _call(_repos(request).delete_template, template_id):
        raise ApiError(404, "not_found", "模板不存在")
    return {"ok": True}


# ---------------- 设置 ----------------


@router.get("/settings")
def get_settings(request: Request) -> dict:
    return _repos(request).get_settings()


@router.put("/settings")
def update_settings(request: Request, payload: Any = Body(...)) -> dict:
    return _call(_repos(request).update_settings, _object(payload))


# ---------------- 安全 ----------------


@router.get("/security")
def security_state(request: Request) -> dict:
    return {"masterPasswordSet": _repos(request).has_master_password()}


def _password_of(payload: dict) -> str:
    password = payload.get("password")
    if not isinstance(password, str):
        raise ApiError(422, "validation", "password 必须是字符串")
    return password


@router.post("/security/master-password")
def set_master_password(request: Request, payload: Any = Body(...)) -> dict:
    repos = _repos(request)
    _call(repos.set_master_password, _password_of(_object(payload)))
    repos.add_audit("security", "主密码", "已设置主密码")
    return {"ok": True}


@router.post("/security/verify")
def verify_master_password(request: Request, payload: Any = Body(...)) -> dict:
    password = _password_of(_object(payload))
    repos = _repos(request)
    ok = repos.verify_master_password(password)
    if not ok:
        repos.add_audit("warn", "主密码", "解锁失败：主密码不正确")
    return {"ok": ok}


@router.delete("/security/master-password")
def clear_master_password(request: Request) -> dict:
    repos = _repos(request)
    repos.clear_master_password()
    repos.add_audit("security", "主密码", "已关闭主密码")
    return {"ok": True}


# ---------------- 审计 ----------------


@router.get("/audit")
def list_audit(request: Request, limit: int = 200, type: str | None = None) -> list[dict]:
    if type is not None and type not in AUDIT_TYPES:
        raise ApiError(422, "validation", f"审计类型必须是 {' / '.join(AUDIT_TYPES)} 之一")
    return _repos(request).list_audit(limit, type)


@router.delete("/audit")
def clear_audit(request: Request) -> dict:
    _repos(request).clear_audit()
    return {"ok": True}


@router.get("/diagnostics")
def diagnostics_report(request: Request) -> dict:
    """诊断包的内容（不含任何密码）；审计里记一笔，方便知道什么时候导出过。"""
    repos = _repos(request)
    # 先记审计再生成：报告里也能看到「这一次导出」本身
    repos.add_audit("system", "诊断包", "导出诊断报告")
    return diagnostics_service.build_report(repos)


# ---------------- 局域网 ----------------


@router.post("/lan/scan")
async def scan_lan(payload: Any = Body(...)) -> list[dict]:
    return await lan_scan(_object(payload))


@router.post("/wol")
async def send_wol(payload: Any = Body(...)) -> dict:
    result = await wake_on_lan(_object(payload))
    return {"ok": result["ok"]}


# ---------------- 会话 ----------------


@router.post("/sessions", status_code=201)
async def open_session(request: Request, payload: Any = Body(...)) -> dict:
    return await request.app.state.sessions.open(_object(payload))


@router.get("/sessions")
def list_sessions(request: Request) -> list[dict]:
    return request.app.state.sessions.list()


@router.delete("/sessions/{session_id}")
async def close_session(request: Request, session_id: str) -> dict:
    sessions: SessionManager = request.app.state.sessions
    sessions.get(session_id)
    await sessions.close(session_id, "用户断开")
    return {"ok": True}


# ---------------- SFTP ----------------


@router.post("/sftp/connect", status_code=201)
async def connect_sftp(request: Request, payload: Any = Body(...)) -> dict:
    repos = _repos(request)
    settings = await asyncio.to_thread(repos.get_settings)
    try:
        timeout = float(settings.get("sshTimeout") or 10)
    except (TypeError, ValueError):
        timeout = 10.0
    sftp: SftpManager = request.app.state.sftp
    return {"handle": await sftp.connect(_object(payload), timeout=timeout)}


@router.delete("/sftp/{handle}")
def disconnect_sftp(request: Request, handle: str) -> dict:
    request.app.state.sftp.disconnect(handle)
    return {"ok": True}


def _attachment_filename(name: str) -> str:
    """Content-Disposition：ASCII 兜底名 + RFC 5987 的 filename*，中文名也能正确保存。"""
    safe = "".join(ch if ch.isascii() and (ch.isalnum() or ch in "._-") else "_" for ch in name).strip("._") or "download"
    return f"attachment; filename=\"{safe}\"; filename*=UTF-8''{quote(name)}"


@router.get("/sftp/{handle}/download")
async def download_sftp(request: Request, handle: str, path: str = "") -> Response:
    """远端文件以 HTTP 流返回：浏览器 / Electron 主进程直接落盘，不占渲染进程内存。"""
    sftp: SftpManager = request.app.state.sftp
    name, size, body = await sftp.download_stream(handle, path)
    repos = _repos(request)
    await asyncio.to_thread(repos.add_audit, "file", name, f"开始下载（{size} 字节）")
    return StreamingResponse(
        body,
        media_type="application/octet-stream",
        headers={"Content-Disposition": _attachment_filename(name), "Content-Length": str(size)},
    )


@router.put("/sftp/{handle}/upload")
async def upload_sftp(request: Request, handle: str, path: str = "") -> dict:
    """HTTP 请求流原样写到远端文件（请求体就是文件内容，不做 multipart）。"""
    sftp: SftpManager = request.app.state.sftp
    sent = await sftp.stream_upload(handle, path, request.stream())
    repos = _repos(request)
    await asyncio.to_thread(repos.add_audit, "file", posixpath.basename(path), f"上传完成（{sent} 字节）")
    return {"ok": True, "bytes": sent}


# ---------------- 备份 ----------------


@router.post("/backup/export")
def export_connections(request: Request, payload: Any = Body(...)) -> Response:
    body = _object(payload)
    fmt = body.get("format") or "json"
    scope = body.get("scope") or "all"
    repos = _repos(request)
    data, media_type, filename = backup_service.export_backup(
        fmt, scope, repos.list_connections(), repos.list_groups(), body.get("password")
    )
    repos.add_audit("system", "备份", f"导出连接（{fmt}，范围 {scope}）")
    # filename* 让中文与特殊字符也能正确显示
    return Response(
        content=data,
        media_type=media_type,
        headers={"Content-Disposition": f"attachment; filename=\"{filename}\"; filename*=UTF-8''{quote(filename)}"},
    )


@router.post("/backup/import")
async def import_connections(
    request: Request,
    file: UploadFile = File(...),
    groupId: int | None = Form(default=None),
    policy: str = Form(default="skip"),
    password: str | None = Form(default=None),
) -> dict:
    data = await file.read()
    if len(data) > MAX_IMPORT_BYTES:
        raise ApiError(422, "validation", "文件过大（上限 16 MB）")
    repos = _repos(request)
    result = await asyncio.to_thread(
        backup_service.import_backup,
        data,
        file.filename or "backup",
        group_id=groupId,
        policy=policy or "skip",
        password=password,
        repos=repos,
    )
    repos.add_audit(
        "system",
        "备份",
        f"导入 {file.filename or '文件'}：成功 {result['imported']}，跳过 {result['skipped']}，失败 {result['failed']}",
    )
    return result


# ---------------- WebSocket ----------------


@ws_router.websocket("/session/{session_id}")
async def session_socket(websocket: WebSocket, session_id: str) -> None:
    await check_ws_token(websocket)
    await websocket.app.state.sessions.attach(websocket, session_id)


@ws_router.websocket("/sftp/{handle}")
async def sftp_socket(websocket: WebSocket, handle: str) -> None:
    await check_ws_token(websocket)
    await websocket.app.state.sftp.serve(websocket, handle)
