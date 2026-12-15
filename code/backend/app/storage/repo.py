"""数据访问层：连接、分组、模板、设置、审计、主密码。

对外统一使用契约（shared/protocol.ts）里的 camelCase 字段名，
数据库列名的转换只发生在这里。所有校验失败都抛 ValueError（消息可直接展示给用户）。
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import secrets
import sqlite3
from datetime import datetime, timedelta
from typing import Any

from .db import Database

OS_TYPES = ("win", "mac", "lin", "pi", "other")
ENV_TYPES = ("prod", "pre", "test", "home", "office")
AUTH_TYPES = ("auto", "none", "vnc", "tls", "x509", "ard")
ENCODING_PREFS = ("auto", "zrle", "tight", "hextile", "raw")

CONNECTION_DEFAULTS: dict[str, Any] = {
    "port": 5900,
    "groupId": None,
    "os": "other",
    "env": "test",
    "auth": "auto",
    "username": "",
    "encoding": "auto",
    "sshTunnel": False,
    "sshHost": "",
    "sshPort": 22,
    "sshUser": "",
    "sshKeyPath": "",
    "favorite": False,
    "tags": [],
    "mac": "",
    "trustedFingerprint": "",
    "note": "",
    # 这台主机的键位映射：global 跟随全局设置；custom 用 keymap 这张表；native 原样发送
    "keymapMode": "global",
    "keymap": [],
    # 远程助手（文件剪贴板）：被控机上助手的端口；配对之后记下的助手证书指纹（配对码的前 16 位）
    "helperPort": 15900,
    "helperFingerprint": "",
}

# 契约字段 → 数据库列
CONNECTION_COLUMNS = {
    "name": "name",
    "host": "host",
    "port": "port",
    "groupId": "group_id",
    "os": "os",
    "env": "env",
    "auth": "auth",
    "username": "username",
    "encoding": "encoding",
    "sshTunnel": "ssh_tunnel",
    "sshHost": "ssh_host",
    "sshPort": "ssh_port",
    "sshUser": "ssh_user",
    "sshKeyPath": "ssh_key_path",
    "favorite": "favorite",
    "tags": "tags",
    "mac": "mac",
    "trustedFingerprint": "trusted_fingerprint",
    "note": "note",
    "keymapMode": "keymap_mode",
    "keymap": "keymap",
    "helperPort": "helper_port",
    "helperFingerprint": "helper_fingerprint",
}

DEFAULT_SHORTCUTS = [
    {"id": "cad", "name": "Ctrl+Alt+Del", "keys": "Ctrl+Alt+Del"},
    {"id": "ctrl-shift-esc", "name": "Ctrl+Shift+Esc 任务管理器", "keys": "Ctrl+Shift+Esc"},
    {"id": "alt-tab", "name": "Alt+Tab 切换窗口", "keys": "Alt+Tab"},
    {"id": "alt-f4", "name": "Alt+F4 关闭窗口", "keys": "Alt+F4"},
    {"id": "win-r", "name": "Win+R 运行", "keys": "Win+R"},
    {"id": "win-d", "name": "Win+D 显示桌面", "keys": "Win+D"},
    {"id": "win-l", "name": "Win+L 锁屏", "keys": "Win+L"},
    {"id": "cmd-space", "name": "Cmd+Space 聚焦搜索（macOS）", "keys": "Meta+Space"},
    {"id": "cmd-q", "name": "Cmd+Q 退出应用（macOS）", "keys": "Meta+Q"},
]

DEFAULT_SETTINGS: dict[str, Any] = {
    "language": "zh-CN",
    "accent": "sky",
    "launchAtLogin": False,
    "closeBehavior": "tray",
    "confirmConnect": True,
    "defaultQuality": "auto",
    "defaultScale": "auto",
    "fpsCap": 30,
    "adaptive": True,
    "reconnect": True,
    "retryTimes": 3,
    "retryInterval": 2,
    "wallFps": 8,
    # 滚轮速度倍数（1–100）：远程一格滚动的倍数，只在前端生效
    "scrollSpeed": 1,
    # 全屏时工具条出现后停留几秒（1–30）：鼠标离开它、或者一直停在别处不动，到点就收起
    "toolbarLinger": 2,
    "keymapPreset": "office",
    "keymap": [],
    "cursorMode": "local",
    "showHud": True,
    "clipMode": "both",
    "clipEncode": "auto",
    "downloadDir": "",
    "confirmTransfer": True,
    "autoLock": 0,
    "auditDays": 90,
    "certPolicy": "warn",
    "scanRange": "192.168.1.0/24",
    "scanPorts": "5900-5910",
    "mdns": True,
    "probeInterval": 30,
    "sshTimeout": 10,
    "channel": "stable",
    "autoUpdate": True,
    "onboarded": False,
    "shortcuts": DEFAULT_SHORTCUTS,
    "macros": [],
}

# 设置项的取值约束：枚举 或 数值区间
SETTINGS_ENUMS = {
    "language": ("zh-CN",),
    "accent": ("sky", "emerald", "violet", "rose", "amber"),
    "closeBehavior": ("tray", "quit", "ask"),
    "defaultQuality": ("auto", "lossless", "smooth", "low"),
    "defaultScale": ("auto", "100%", "fill"),
    "keymapPreset": ("office", "native", "custom"),
    "cursorMode": ("remote", "local", "hide"),
    "clipMode": ("both", "send", "recv", "off"),
    "clipEncode": ("auto", "utf8", "gbk"),
    "certPolicy": ("strict", "warn"),
    "channel": ("stable", "beta"),
}
SETTINGS_RANGES = {
    "fpsCap": (1, 60),
    "retryTimes": (0, 10),
    "retryInterval": (1, 60),
    "wallFps": (1, 30),
    "scrollSpeed": (1, 100),
    "toolbarLinger": (1, 30),
    "autoLock": (0, 240),
    "auditDays": (0, 3650),
    "probeInterval": (5, 600),
    "sshTimeout": (3, 120),
}
# 这些设置只在渲染进程生效，后端不校验含义，只要求类型一致
SETTINGS_FREE_FORM = {"downloadDir", "scanRange", "scanPorts", "keymap", "shortcuts", "macros"}

AUDIT_TYPES = ("connect", "disconnect", "file", "security", "warn", "error", "system")

_SCRYPT_N, _SCRYPT_R, _SCRYPT_P = 16384, 8, 1
_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_MAC_RE = re.compile(r"^[0-9a-fA-F]{2}([:\- ]?[0-9a-fA-F]{2}){5}$")
# 键位映射两端允许的修饰键（与界面上的下拉选项一致）
KEYMAP_MODES = ("global", "custom", "native")
KEYMAP_LOCALS = ("Meta", "Alt", "Control", "Shift", "CapsLock")
KEYMAP_REMOTES = ("Control", "Alt", "Super", "Shift", "CapsLock", "Meta")


def now_str() -> str:
    """本地时间字符串，与界面展示保持一致。"""
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _int_in(value: Any, low: int, high: int, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{label}必须是整数")
    if not low <= value <= high:
        raise ValueError(f"{label}必须在 {low} 到 {high} 之间")
    return value


def _enum(value: Any, allowed: tuple[str, ...], label: str) -> str:
    if value not in allowed:
        raise ValueError(f"{label}必须是 {' / '.join(allowed)} 之一")
    return str(value)


def _text(value: Any, label: str, limit: int, *, required: bool = False) -> str:
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise ValueError(f"{label}必须是字符串")
    value = value.strip()
    if required and not value:
        raise ValueError(f"{label}不能为空")
    if len(value) > limit:
        raise ValueError(f"{label}不能超过 {limit} 个字符")
    return value


def _bool(value: Any, label: str) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, int) and value in (0, 1):
        return bool(value)
    raise ValueError(f"{label}必须是布尔值")


def normalize_connection(data: dict[str, Any], base: dict[str, Any] | None = None) -> dict[str, Any]:
    """把输入（可为部分字段）合并到默认值 / 现有记录上，并做完整校验。"""
    fields = ("name", "host", *CONNECTION_DEFAULTS)
    merged: dict[str, Any] = {"name": "", "host": "", **CONNECTION_DEFAULTS}
    if base:
        merged.update({k: base[k] for k in fields if k in base})
    for key in fields:
        if key in data:
            merged[key] = data[key]

    out = dict(merged)
    out["name"] = _text(merged["name"], "名称", 80, required=True)
    out["host"] = _text(merged["host"], "主机地址", 255, required=True)
    # 去掉用户可能粘贴进来的协议前缀与路径；写在地址里的端口（host:5901）优先于端口字段
    host = out["host"]
    for prefix in ("vnc://", "rfb://"):
        if host.lower().startswith(prefix):
            host = host[len(prefix):].strip()
    host = re.split(r"[/?#]", host, 1)[0]
    if host.startswith("["):
        bracketed = re.fullmatch(r"\[([^\]]+)](?::(\d{1,5}))?", host)
        if not bracketed:
            raise ValueError("IPv6 地址请写成 [地址] 或 [地址]:端口")
        host, embedded_port = bracketed[1], bracketed[2]
    elif host.count(":") == 1:
        host, _, embedded_port = host.partition(":")
        if not embedded_port.isdigit():
            raise ValueError("主机地址格式不正确")
    else:
        embedded_port = ""
    if not host:
        raise ValueError("主机地址不能为空")
    out["host"] = host
    out["port"] = _int_in(int(embedded_port) if embedded_port else merged["port"], 1, 65535, "VNC 端口")
    out["sshPort"] = _int_in(merged["sshPort"], 1, 65535, "SSH 端口")
    out["groupId"] = None if merged["groupId"] is None else _int_in(merged["groupId"], 1, 2**31, "分组")
    out["os"] = _enum(merged["os"], OS_TYPES, "操作系统")
    out["env"] = _enum(merged["env"], ENV_TYPES, "环境标签")
    out["auth"] = _enum(merged["auth"], AUTH_TYPES, "认证方式")
    out["encoding"] = _enum(merged["encoding"], ENCODING_PREFS, "首选编码")
    out["username"] = _text(merged["username"], "用户名", 63)
    out["sshHost"] = _text(merged["sshHost"], "跳板机地址", 255)
    out["sshUser"] = _text(merged["sshUser"], "SSH 用户名", 63)
    out["sshKeyPath"] = _text(merged["sshKeyPath"], "私钥路径", 1024)
    out["note"] = _text(merged["note"], "备注", 2000)
    out["sshTunnel"] = _bool(merged["sshTunnel"], "SSH 隧道开关")
    out["favorite"] = _bool(merged["favorite"], "收藏")
    if out["sshTunnel"] and not out["sshHost"]:
        raise ValueError("启用 SSH 隧道时必须填写跳板机地址")

    tags = merged["tags"]
    if isinstance(tags, str):
        tags = [t for t in re.split(r"[,，\s]+", tags) if t]
    if not isinstance(tags, list) or len(tags) > 20:
        raise ValueError("标签最多 20 个")
    clean_tags: list[str] = []
    for tag in tags:
        tag = _text(tag, "标签", 24, required=True)
        if tag not in clean_tags:
            clean_tags.append(tag)
    out["tags"] = clean_tags

    mac = _text(merged["mac"], "MAC 地址", 32).replace("-", ":").replace(" ", ":")
    if mac and not _MAC_RE.match(mac):
        raise ValueError("MAC 地址格式不正确，例如 AA:BB:CC:DD:EE:FF")
    out["mac"] = mac.upper()

    out["keymapMode"] = _enum(merged["keymapMode"], KEYMAP_MODES, "键位映射模式")
    keymap = merged["keymap"]
    if not isinstance(keymap, list) or len(keymap) > 32:
        raise ValueError("键位映射最多 32 条")
    clean_keymap: list[dict[str, str]] = []
    for row in keymap:
        if not isinstance(row, dict):
            raise ValueError("键位映射格式不正确")
        clean_keymap.append(
            {
                "local": _enum(row.get("local"), KEYMAP_LOCALS, "本地修饰键"),
                "remote": _enum(row.get("remote"), KEYMAP_REMOTES, "发送到远程的修饰键"),
            }
        )
    out["keymap"] = clean_keymap

    out["helperPort"] = _int_in(merged["helperPort"], 1, 65535, "助手端口")
    helper_fingerprint = _text(merged["helperFingerprint"], "助手指纹", 32).upper()
    if helper_fingerprint and not re.match(r"^[A-Z2-7]{16}$", helper_fingerprint):
        raise ValueError("助手指纹格式不正确（应该是配对码的前 16 位）")
    out["helperFingerprint"] = helper_fingerprint

    fingerprint = _text(merged["trustedFingerprint"], "证书指纹", 128)
    if fingerprint and not re.match(r"^[0-9A-F]{2}(:[0-9A-F]{2}){31}$", fingerprint.upper()):
        raise ValueError("证书指纹格式不正确")
    out["trustedFingerprint"] = fingerprint.upper()
    return out


def _row_to_connection(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "host": row["host"],
        "port": row["port"],
        "groupId": row["group_id"],
        "os": row["os"],
        "env": row["env"],
        "auth": row["auth"],
        "username": row["username"],
        "encoding": row["encoding"],
        "sshTunnel": bool(row["ssh_tunnel"]),
        "sshHost": row["ssh_host"],
        "sshPort": row["ssh_port"],
        "sshUser": row["ssh_user"],
        "sshKeyPath": row["ssh_key_path"],
        "favorite": bool(row["favorite"]),
        "tags": json.loads(row["tags"] or "[]"),
        "mac": row["mac"],
        "trustedFingerprint": row["trusted_fingerprint"],
        "note": row["note"],
        "keymapMode": row["keymap_mode"],
        "keymap": json.loads(row["keymap"] or "[]"),
        "helperPort": row["helper_port"],
        "helperFingerprint": row["helper_fingerprint"],
        "lastConnected": row["last_connected"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def _row_to_group(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "color": row["color"],
        "parentId": row["parent_id"],
        "sortOrder": row["sort_order"],
        "probe": bool(row["probe"]),
    }


def _row_to_template(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "description": row["description"],
        "config": json.loads(row["config"] or "{}"),
    }


class Repositories:
    """所有业务数据的读写入口。"""

    def __init__(self, db: Database) -> None:
        self.db = db

    # ---------------- 连接 ----------------

    def list_connections(self) -> list[dict[str, Any]]:
        rows = self.db.query(
            "SELECT * FROM connections ORDER BY favorite DESC, group_id IS NULL, group_id, name COLLATE NOCASE"
        )
        return [_row_to_connection(r) for r in rows]

    def get_connection(self, conn_id: int) -> dict[str, Any] | None:
        rows = self.db.query("SELECT * FROM connections WHERE id = ?", (conn_id,))
        return _row_to_connection(rows[0]) if rows else None

    def create_connection(self, data: dict[str, Any]) -> dict[str, Any]:
        values = normalize_connection(data)
        if values["groupId"] is not None and not self.get_group(values["groupId"]):
            raise ValueError("所属分组不存在")
        stamp = now_str()
        columns = list(CONNECTION_COLUMNS) + ["last_connected", "created_at", "updated_at"]
        params = [self._encode(k, values[k]) for k in CONNECTION_COLUMNS]
        params += [None, stamp, stamp]
        placeholders = ", ".join("?" for _ in columns)
        cur = self.db.execute(
            f"INSERT INTO connections ({', '.join(CONNECTION_COLUMNS[k] for k in CONNECTION_COLUMNS)},"
            f" last_connected, created_at, updated_at) VALUES ({placeholders})",
            params,
        )
        return self.get_connection(int(cur.lastrowid))  # type: ignore[arg-type]

    def update_connection(self, conn_id: int, data: dict[str, Any]) -> dict[str, Any] | None:
        current = self.get_connection(conn_id)
        if current is None:
            return None
        values = normalize_connection(data, base=current)
        if values["groupId"] is not None and not self.get_group(values["groupId"]):
            raise ValueError("所属分组不存在")
        assignments = ", ".join(f"{CONNECTION_COLUMNS[k]} = ?" for k in CONNECTION_COLUMNS)
        params = [self._encode(k, values[k]) for k in CONNECTION_COLUMNS]
        params.append(now_str())
        params.append(conn_id)
        self.db.execute(f"UPDATE connections SET {assignments}, updated_at = ? WHERE id = ?", params)
        return self.get_connection(conn_id)

    def delete_connection(self, conn_id: int) -> bool:
        cur = self.db.execute("DELETE FROM connections WHERE id = ?", (conn_id,))
        return cur.rowcount > 0

    def touch_connection(self, conn_id: int) -> None:
        self.db.execute(
            "UPDATE connections SET last_connected = ?, updated_at = ? WHERE id = ?",
            (now_str(), now_str(), conn_id),
        )

    def set_trusted_fingerprint(self, conn_id: int, fingerprint: str) -> None:
        self.db.execute(
            "UPDATE connections SET trusted_fingerprint = ?, updated_at = ? WHERE id = ?",
            (fingerprint, now_str(), conn_id),
        )

    def set_helper_fingerprint(self, conn_id: int, fingerprint: str) -> None:
        """和被控机的助手配对之后记下它证书的指纹；传空字符串等于忘记这个助手。"""
        self.db.execute(
            "UPDATE connections SET helper_fingerprint = ?, updated_at = ? WHERE id = ?",
            (fingerprint, now_str(), conn_id),
        )

    @staticmethod
    def _encode(key: str, value: Any) -> Any:
        if key in ("tags", "keymap"):
            return json.dumps(value, ensure_ascii=False)
        if key in ("sshTunnel", "favorite"):
            return int(value)
        return value

    # ---------------- 分组 ----------------

    def list_groups(self) -> list[dict[str, Any]]:
        rows = self.db.query("SELECT * FROM groups ORDER BY sort_order, id")
        return [_row_to_group(r) for r in rows]

    def get_group(self, group_id: int) -> dict[str, Any] | None:
        rows = self.db.query("SELECT * FROM groups WHERE id = ?", (group_id,))
        return _row_to_group(rows[0]) if rows else None

    def _check_parent(self, group_id: int | None, parent_id: int | None) -> None:
        """父分组必须存在，且不能形成环。"""
        if parent_id is None:
            return
        cursor: int | None = parent_id
        for _ in range(32):
            if cursor is None:
                return
            if cursor == group_id:
                raise ValueError("父分组不能是自己或自己的子分组")
            parent = self.get_group(cursor)
            cursor = parent["parentId"] if parent else None
        raise ValueError("分组层级过深")

    def create_group(self, data: dict[str, Any]) -> dict[str, Any]:
        name = _text(data.get("name"), "分组名称", 40, required=True)
        color = _text(data.get("color") or "#0284c7", "分组颜色", 9)
        if not _COLOR_RE.match(color):
            raise ValueError("分组颜色必须是 #RRGGBB 格式")
        parent_id = data.get("parentId")
        parent_id = None if parent_id is None else _int_in(parent_id, 1, 2**31, "父分组")
        self._check_parent(-1, parent_id)
        sort_order = _int_in(data.get("sortOrder", 0), 0, 10**6, "排序")
        probe = _bool(data.get("probe", True), "在线探测开关")
        cur = self.db.execute(
            "INSERT INTO groups (name, color, parent_id, sort_order, probe) VALUES (?, ?, ?, ?, ?)",
            (name, color.upper(), parent_id, sort_order, int(probe)),
        )
        return self.get_group(int(cur.lastrowid))  # type: ignore[arg-type]

    def update_group(self, group_id: int, data: dict[str, Any]) -> dict[str, Any] | None:
        current = self.get_group(group_id)
        if current is None:
            return None
        merged = {
            "name": data.get("name", current["name"]),
            "color": data.get("color", current["color"]),
            "parentId": data.get("parentId", current["parentId"]),
            "sortOrder": data.get("sortOrder", current["sortOrder"]),
            "probe": data.get("probe", current["probe"]),
        }
        name = _text(merged["name"], "分组名称", 40, required=True)
        color = _text(merged["color"], "分组颜色", 9)
        if not _COLOR_RE.match(color):
            raise ValueError("分组颜色必须是 #RRGGBB 格式")
        parent_id = merged["parentId"]
        parent_id = None if parent_id is None else _int_in(parent_id, 1, 2**31, "父分组")
        self._check_parent(group_id, parent_id)
        sort_order = _int_in(merged["sortOrder"], 0, 10**6, "排序")
        probe = _bool(merged["probe"], "在线探测开关")
        self.db.execute(
            "UPDATE groups SET name = ?, color = ?, parent_id = ?, sort_order = ?, probe = ? WHERE id = ?",
            (name, color.upper(), parent_id, sort_order, int(probe), group_id),
        )
        return self.get_group(group_id)

    def delete_group(self, group_id: int) -> bool:
        cur = self.db.execute("DELETE FROM groups WHERE id = ?", (group_id,))
        return cur.rowcount > 0

    # ---------------- 模板 ----------------

    def list_templates(self) -> list[dict[str, Any]]:
        rows = self.db.query("SELECT * FROM templates ORDER BY name COLLATE NOCASE, id")
        return [_row_to_template(r) for r in rows]

    def get_template(self, template_id: int) -> dict[str, Any] | None:
        rows = self.db.query("SELECT * FROM templates WHERE id = ?", (template_id,))
        return _row_to_template(rows[0]) if rows else None

    @staticmethod
    def _template_fields(data: dict[str, Any], base: dict[str, Any] | None = None) -> tuple[str, str, dict[str, Any]]:
        name = _text(data.get("name", base["name"] if base else None), "模板名称", 60, required=True)
        description = _text(
            data.get("description", base["description"] if base else ""), "模板说明", 300
        )
        config = data.get("config", base["config"] if base else {})
        if not isinstance(config, dict):
            raise ValueError("模板配置必须是对象")
        unknown = [k for k in config if k not in CONNECTION_DEFAULTS]
        if unknown:
            raise ValueError(f"模板配置包含未知字段：{', '.join(unknown)}")
        # 只校验模板里给出的字段（主机、端口、枚举等），不要求完整
        normalize_connection({**CONNECTION_DEFAULTS, "name": "模板", "host": "0.0.0.0", **config})
        return name, description, config

    def create_template(self, data: dict[str, Any]) -> dict[str, Any]:
        name, description, config = self._template_fields(data)
        cur = self.db.execute(
            "INSERT INTO templates (name, description, config) VALUES (?, ?, ?)",
            (name, description, json.dumps(config, ensure_ascii=False)),
        )
        return self.get_template(int(cur.lastrowid))  # type: ignore[arg-type]

    def update_template(self, template_id: int, data: dict[str, Any]) -> dict[str, Any] | None:
        current = self.get_template(template_id)
        if current is None:
            return None
        name, description, config = self._template_fields(data, base=current)
        self.db.execute(
            "UPDATE templates SET name = ?, description = ?, config = ? WHERE id = ?",
            (name, description, json.dumps(config, ensure_ascii=False), template_id),
        )
        return self.get_template(template_id)

    def delete_template(self, template_id: int) -> bool:
        cur = self.db.execute("DELETE FROM templates WHERE id = ?", (template_id,))
        return cur.rowcount > 0

    # ---------------- 设置 ----------------

    def get_settings(self) -> dict[str, Any]:
        stored = {row["key"]: json.loads(row["value"]) for row in self.db.query("SELECT key, value FROM settings")}
        return {**DEFAULT_SETTINGS, **{k: v for k, v in stored.items() if k in DEFAULT_SETTINGS}}

    def update_settings(self, patch: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(patch, dict):
            raise ValueError("设置必须是对象")
        for key, value in patch.items():
            if key not in DEFAULT_SETTINGS:
                raise ValueError(f"未知设置项：{key}")
            self._check_setting(key, value)
            self.db.execute(
                "INSERT INTO settings (key, value) VALUES (?, ?)"
                " ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (key, json.dumps(value, ensure_ascii=False)),
            )
        return self.get_settings()

    @staticmethod
    def _check_setting(key: str, value: Any) -> None:
        default = DEFAULT_SETTINGS[key]
        if key in SETTINGS_ENUMS:
            _enum(value, SETTINGS_ENUMS[key], f"设置项 {key}")
            return
        if key in SETTINGS_RANGES:
            _int_in(value, *SETTINGS_RANGES[key], f"设置项 {key}")
            return
        if key in SETTINGS_FREE_FORM:
            if not isinstance(value, str if isinstance(default, str) else list):
                raise ValueError(f"设置项 {key} 类型不正确")
            if isinstance(value, list) and len(value) > 200:
                raise ValueError(f"设置项 {key} 条目过多")
            return
        if isinstance(default, bool):
            if not isinstance(value, bool):
                raise ValueError(f"设置项 {key} 必须是布尔值")
            return
        if not isinstance(value, type(default)):
            raise ValueError(f"设置项 {key} 类型不正确")

    # ---------------- 审计 ----------------

    def add_audit(self, audit_type: str, target: str, detail: str = "") -> None:
        if audit_type not in AUDIT_TYPES:
            raise ValueError(f"未知审计类型：{audit_type}")
        self.db.execute(
            "INSERT INTO audit (time, type, target, detail) VALUES (?, ?, ?, ?)",
            (now_str(), audit_type, str(target)[:255], str(detail)[:2000]),
        )

    def list_audit(self, limit: int = 200, audit_type: str | None = None) -> list[dict[str, Any]]:
        limit = max(1, min(int(limit), 1000))
        if audit_type:
            rows = self.db.query(
                "SELECT * FROM audit WHERE type = ? ORDER BY id DESC LIMIT ?", (audit_type, limit)
            )
        else:
            rows = self.db.query("SELECT * FROM audit ORDER BY id DESC LIMIT ?", (limit,))
        return [
            {"id": r["id"], "time": r["time"], "type": r["type"], "target": r["target"], "detail": r["detail"]}
            for r in rows
        ]

    def clear_audit(self) -> None:
        self.db.execute("DELETE FROM audit")

    def purge_audit(self, days: int) -> None:
        if days <= 0:
            return
        cutoff = (datetime.now() - timedelta(days=days)).strftime("%Y-%m-%d %H:%M:%S")
        self.db.execute("DELETE FROM audit WHERE time < ?", (cutoff,))

    # ---------------- 主密码 ----------------
    # 存储格式：scrypt$N$r$p$<salt>$<hash>，全部 base64。口令本身永不落盘。

    def has_master_password(self) -> bool:
        return bool(self.db.query("SELECT 1 FROM master_password WHERE id = 1"))

    def set_master_password(self, password: str) -> None:
        if not isinstance(password, str) or len(password) < 4:
            raise ValueError("主密码至少需要 4 个字符")
        if len(password) > 1024:
            raise ValueError("主密码过长")
        salt = secrets.token_bytes(16)
        digest = self._scrypt(password, salt)
        record = "scrypt$%d$%d$%d$%s$%s" % (
            _SCRYPT_N,
            _SCRYPT_R,
            _SCRYPT_P,
            base64.b64encode(salt).decode(),
            base64.b64encode(digest).decode(),
        )
        self.db.execute(
            "INSERT INTO master_password (id, hash) VALUES (1, ?)"
            " ON CONFLICT(id) DO UPDATE SET hash = excluded.hash",
            (record,),
        )

    def verify_master_password(self, password: str) -> bool:
        rows = self.db.query("SELECT hash FROM master_password WHERE id = 1")
        if not rows:
            return False
        try:
            scheme, n, r, p, salt_b64, hash_b64 = rows[0]["hash"].split("$")
            salt = base64.b64decode(salt_b64)
            expected = base64.b64decode(hash_b64)
        except (ValueError, TypeError):
            return False
        if scheme != "scrypt":
            return False
        actual = self._scrypt(password, salt, n=int(n), r=int(r), p=int(p))
        return hmac.compare_digest(actual, expected)

    def clear_master_password(self) -> None:
        self.db.execute("DELETE FROM master_password")

    @staticmethod
    def _scrypt(password: str, salt: bytes, *, n: int = _SCRYPT_N, r: int = _SCRYPT_R, p: int = _SCRYPT_P) -> bytes:
        # scrypt 是阻塞调用（约几十毫秒），只在同步端点里使用
        return hashlib.scrypt(
            password.encode("utf-8"), salt=salt, n=n, r=r, p=p, dklen=32, maxmem=256 * 1024 * 1024
        )


