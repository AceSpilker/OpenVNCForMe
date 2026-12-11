"""出厂连接模板，以及导入时识别中文编码（GBK / UTF-16）。"""
from __future__ import annotations

import pytest

from app.services.backup import _parse_csv, decode_text
from app.storage.db import PRESET_TEMPLATES, Database
from app.storage.repo import Repositories


def test_fresh_database_comes_with_preset_templates(tmp_path):
    repos = Repositories(Database(tmp_path / "a.db"))
    # 模板库按名称排序展示，这里不关心先后
    names = {t["name"] for t in repos.list_templates()}
    assert names == {name for name, _, _ in PRESET_TEMPLATES}


def test_presets_are_valid_connection_settings(tmp_path):
    """预置模板必须能当成连接参数套用：拿后端的校验过一遍。"""
    repos = Repositories(Database(tmp_path / "a.db"))
    for template in repos.list_templates():
        created = repos.create_template({"name": "副本", "description": "", "config": template["config"]})
        assert created["config"] == template["config"]


def test_presets_are_seeded_only_once(tmp_path):
    """用户删掉预置模板后，重启不能再冒出来。"""
    path = tmp_path / "a.db"
    database = Database(path)
    database.execute("DELETE FROM templates")
    database.close()
    assert Database(path).query("SELECT * FROM templates") == []


def test_existing_database_without_templates_gets_presets(tmp_path):
    """升级上来的老数据库（已经有连接、还没有模板）第一次打开时补上预置模板。"""
    path = tmp_path / "a.db"
    database = Database(path)
    database.execute("DELETE FROM templates")
    database.execute("DELETE FROM settings WHERE key = 'preset_templates_seeded'")
    database.close()
    assert len(Database(path).query("SELECT * FROM templates")) == len(PRESET_TEMPLATES)


@pytest.mark.parametrize("encoding", ["utf-8", "utf-8-sig", "gbk", "gb2312", "utf-16"])
def test_csv_import_reads_chinese_encodings(encoding):
    """国内 Excel 另存为 CSV 默认是 GBK，名称不能读成乱码。"""
    text = "名称,主机,端口,备注\r\n华东机房-01,192.168.1.10,5901,夜班巡检\r\n"
    records, _ = _parse_csv(text.encode(encoding))
    assert records == [{"name": "华东机房-01", "host": "192.168.1.10", "port": "5901", "note": "夜班巡检"}]


def test_tigervnc_bookmarks_with_repeated_sections():
    """TigerVNC 的书签文件靠多个同名 [Bookmarks] 分节存多条主机，每一条都要导入。"""
    from app.services.backup import _parse_ini

    text = "[Bookmarks]\nName=机房跳板\nServer=10.2.2.2:5905\n\n[Bookmarks]\nName=机房备份\nServer=10.2.2.3\n"
    records, _ = _parse_ini(text.encode("utf-8"))
    assert [(r["name"], r["host"], r.get("port", 5900)) for r in records] == [
        ("机房跳板", "10.2.2.2", "5905"),
        ("机房备份", "10.2.2.3", 5900),
    ]


def test_ini_without_sections_and_with_option_lines():
    from app.services.backup import _parse_ini

    # TigerVNC 的参数文件里混着「-选项 值」，它们不是连接信息
    records, _ = _parse_ini(b"-localhost yes\nhost=10.2.2.9\nport=5901\nname=Lab\n")
    assert [(r["name"], r["host"], r["port"]) for r in records] == [("Lab", "10.2.2.9", "5901")]


def test_decode_text_falls_back_to_utf8_for_broken_bytes():
    assert decode_text(b"host,name\xff\xfe") == "host,name\ufffd\ufffd"
