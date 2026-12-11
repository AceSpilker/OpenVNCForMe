"""SQLite 连接与表结构。

FastAPI 的同步端点跑在线程池里，所以这里用一把可重入锁串行化所有访问，
并在同一个连接上打开 WAL，便于备份与崩溃恢复。
"""
from __future__ import annotations

import json
import sqlite3
import threading
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS groups (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT    NOT NULL,
    color       TEXT    NOT NULL DEFAULT '#0284c7',
    parent_id   INTEGER REFERENCES groups(id) ON DELETE SET NULL,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    -- 是否探测组内主机的在线状态（关掉可以少发探测包，或照顾不便被扫描的网段）
    probe       INTEGER NOT NULL DEFAULT 1
);

-- 密码、私钥等机密一律不入库，由 Electron safeStorage 保存
CREATE TABLE IF NOT EXISTS connections (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    name                TEXT    NOT NULL,
    host                TEXT    NOT NULL,
    port                INTEGER NOT NULL DEFAULT 5900,
    group_id            INTEGER REFERENCES groups(id) ON DELETE SET NULL,
    os                  TEXT    NOT NULL DEFAULT 'other',
    env                 TEXT    NOT NULL DEFAULT 'test',
    auth                TEXT    NOT NULL DEFAULT 'vnc',
    username            TEXT    NOT NULL DEFAULT '',
    encoding            TEXT    NOT NULL DEFAULT 'auto',
    ssh_tunnel          INTEGER NOT NULL DEFAULT 0,
    ssh_host            TEXT    NOT NULL DEFAULT '',
    ssh_port            INTEGER NOT NULL DEFAULT 22,
    ssh_user            TEXT    NOT NULL DEFAULT '',
    ssh_key_path        TEXT    NOT NULL DEFAULT '',
    favorite            INTEGER NOT NULL DEFAULT 0,
    tags                TEXT    NOT NULL DEFAULT '[]',
    mac                 TEXT    NOT NULL DEFAULT '',
    trusted_fingerprint TEXT    NOT NULL DEFAULT '',
    note                TEXT    NOT NULL DEFAULT '',
    -- 这台主机的键位映射：global 跟随全局设置；custom 用下面这张表；native 原样发送
    keymap_mode         TEXT    NOT NULL DEFAULT 'global',
    keymap              TEXT    NOT NULL DEFAULT '[]',
    -- 远程助手（文件剪贴板）：端口；配对之后记下助手证书的指纹，之后每次连接都核对它。
    -- 配对令牌不在这里：由 Electron safeStorage 保存，后端只在内存里持有
    helper_port         INTEGER NOT NULL DEFAULT 15900,
    helper_fingerprint  TEXT    NOT NULL DEFAULT '',
    last_connected      TEXT,
    created_at          TEXT    NOT NULL,
    updated_at          TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS templates (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    config      TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit (
    id     INTEGER PRIMARY KEY AUTOINCREMENT,
    time   TEXT NOT NULL,
    type   TEXT NOT NULL,
    target TEXT NOT NULL,
    detail TEXT NOT NULL
);

-- 固定单行（id = 1），存主密码的 scrypt 哈希
CREATE TABLE IF NOT EXISTS master_password (
    id   INTEGER PRIMARY KEY CHECK (id = 1),
    hash TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_connections_group ON connections(group_id);
CREATE INDEX IF NOT EXISTS idx_audit_time       ON audit(time);
"""


# 出厂的连接模板：新建连接时一键套用编码与安全参数（设计文档「连接模板」一节）
PRESET_TEMPLATES: tuple[tuple[str, str, dict[str, object]], ...] = (
    ("内网高清直连", "局域网内直连：Tight 编码，画质优先", {"encoding": "tight"}),
    ("公网低带宽", "跨公网或带宽有限：ZRLE 编码更省流量，建议配合 SSH 隧道", {"encoding": "zrle"}),
    ("macOS 屏幕共享", "直连 macOS 自带的「屏幕共享」：Apple RD 认证（用户名 + 密码）", {"os": "mac", "auth": "ard"}),
    (
        "Linux x11vnc",
        "x11vnc / TightVNC 的常见配置：标准 VNC 密码 + Tight 编码",
        {"os": "lin", "auth": "vnc", "encoding": "tight"},
    ),
)
_PRESET_MARKER = "preset_templates_seeded"


class Database:
    """单连接、线程安全的 SQLite 封装。"""

    def __init__(self, path: Path | str) -> None:
        self.path = Path(path)
        self._conn = sqlite3.connect(str(path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._lock = threading.RLock()
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA foreign_keys=ON")
            self._conn.executescript(SCHEMA)
            self._add_missing_columns()
            self._seed_presets()
            self._conn.commit()

    def _add_missing_columns(self) -> None:
        """老数据库补上后来新加的列（CREATE TABLE IF NOT EXISTS 不会改动已经存在的表）。"""
        additions = {
            "connections": {
                "keymap_mode": "TEXT NOT NULL DEFAULT 'global'",
                "keymap": "TEXT NOT NULL DEFAULT '[]'",
                "helper_port": "INTEGER NOT NULL DEFAULT 15900",
                "helper_fingerprint": "TEXT NOT NULL DEFAULT ''",
            },
            "groups": {"probe": "INTEGER NOT NULL DEFAULT 1"},
        }
        with self._lock:
            for table, columns in additions.items():
                existing = {row["name"] for row in self._conn.execute(f"PRAGMA table_info({table})")}
                for column, definition in columns.items():
                    if column not in existing:
                        self._conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")

    def _seed_presets(self) -> None:
        """写入出厂连接模板。只做一次：用户删掉预置模板后不会再冒出来。"""
        with self._lock:
            if self._conn.execute("SELECT 1 FROM settings WHERE key = ?", (_PRESET_MARKER,)).fetchone():
                return
            self._conn.execute("INSERT INTO settings (key, value) VALUES (?, '1')", (_PRESET_MARKER,))
            if self._conn.execute("SELECT 1 FROM templates LIMIT 1").fetchone() is None:
                self._conn.executemany(
                    "INSERT INTO templates (name, description, config) VALUES (?, ?, ?)",
                    [(name, desc, json.dumps(config, ensure_ascii=False)) for name, desc, config in PRESET_TEMPLATES],
                )

    def execute(self, sql: str, params: tuple | list = ()) -> sqlite3.Cursor:
        """执行写操作并提交。"""
        with self._lock:
            cur = self._conn.execute(sql, params)
            self._conn.commit()
            return cur

    def query(self, sql: str, params: tuple | list = ()) -> list[sqlite3.Row]:
        with self._lock:
            return self._conn.execute(sql, params).fetchall()

    def close(self) -> None:
        with self._lock:
            self._conn.close()
