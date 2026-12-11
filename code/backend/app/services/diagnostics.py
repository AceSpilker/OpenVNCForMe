"""诊断包：把排障需要的信息汇总成一份报告。

报告里只有连接的地址与参数、设置、分组、最近的审计记录——密码和私钥内容从来不进数据库，
这里也拿不到，所以导出诊断包不会泄露凭据。桌面壳的主进程日志由渲染进程另外取出来附在后面。
"""
from __future__ import annotations

import platform
import sys
from datetime import datetime
from typing import Any

from app.config import VERSION
from app.storage.repo import Repositories

# 连接里要写进报告的字段。证书指纹、密码之类不在这里
CONNECTION_FIELDS = (
    "name",
    "host",
    "port",
    "groupId",
    "os",
    "env",
    "auth",
    "username",
    "encoding",
    "sshTunnel",
    "sshHost",
    "sshPort",
    "sshUser",
    "sshKeyPath",
    "favorite",
    "tags",
    "mac",
    "note",
    "lastConnected",
)


def build_report(repos: Repositories, *, log_tail: str = "") -> dict[str, Any]:
    """生成诊断报告。log_tail 是调用方附上的主进程日志末尾（可为空）。"""
    return {
        "app": "OpenVNCForMe",
        "version": VERSION,
        "generatedAt": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "backend": {
            "python": sys.version.split()[0],
            "system": platform.system(),
            "release": platform.release(),
            "machine": platform.machine(),
        },
        "counts": {
            "connections": len(repos.list_connections()),
            "groups": len(repos.list_groups()),
            "templates": len(repos.list_templates()),
        },
        "settings": repos.get_settings(),
        "groups": repos.list_groups(),
        "connections": [{field: c.get(field) for field in CONNECTION_FIELDS} for c in repos.list_connections()],
        "audit": repos.list_audit(300),
        "log": log_tail,
    }
