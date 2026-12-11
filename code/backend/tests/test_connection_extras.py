"""老数据库补列。其余（连接级键位映射、分组探测开关、诊断包）在 test_api.py 里走接口测。"""
from __future__ import annotations

import sqlite3

from app.storage.db import Database
from app.storage.repo import Repositories


def test_old_database_gets_new_columns(tmp_path):
    """升级上来的老库没有新加的列：打开时自动补上，老数据不受影响。"""
    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        CREATE TABLE groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
            color TEXT NOT NULL DEFAULT '#0284c7', parent_id INTEGER, sort_order INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE connections (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, host TEXT NOT NULL,
            port INTEGER NOT NULL DEFAULT 5900, group_id INTEGER, os TEXT NOT NULL DEFAULT 'other',
            env TEXT NOT NULL DEFAULT 'test', auth TEXT NOT NULL DEFAULT 'vnc', username TEXT NOT NULL DEFAULT '',
            encoding TEXT NOT NULL DEFAULT 'auto', ssh_tunnel INTEGER NOT NULL DEFAULT 0, ssh_host TEXT NOT NULL DEFAULT '',
            ssh_port INTEGER NOT NULL DEFAULT 22, ssh_user TEXT NOT NULL DEFAULT '', ssh_key_path TEXT NOT NULL DEFAULT '',
            favorite INTEGER NOT NULL DEFAULT 0, tags TEXT NOT NULL DEFAULT '[]', mac TEXT NOT NULL DEFAULT '',
            trusted_fingerprint TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', last_connected TEXT,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO groups (name) VALUES ('老分组');
        INSERT INTO connections (name, host, created_at, updated_at) VALUES ('老主机', '10.0.0.9', 'x', 'x');
        """
    )
    conn.commit()
    conn.close()
    repos = Repositories(Database(path))
    assert repos.list_groups()[0]["probe"] is True
    assert repos.list_connections()[0]["keymap"] == []
