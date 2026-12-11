"""备份：导出连接与分组（JSON / CSV / 加密的 .ovnc），导入本程序及常见 VNC 客户端的格式。

任何格式都不包含密码：密码只存在 Electron 的安全存储里，不进备份文件。
能导入的格式：本程序的 JSON 与 .ovnc（scrypt + AES-256-GCM）、CSV、TigerVNC / RealVNC 的 .vnc、Remmina。
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import secrets
from datetime import datetime
from typing import Any

from app.errors import ApiError
from app.storage.repo import CONNECTION_DEFAULTS, Repositories, normalize_connection

MAGIC = b"OVNC1"
FORMAT_VERSION = 1
MIN_PASSWORD_LENGTH = 6
MAX_BACKUP_BYTES = 16 * 1024 * 1024
MAX_RECORDS = 5000
IMPORT_POLICIES = ("skip", "overwrite")
EXPORT_FORMATS = ("ovnc", "json", "csv")
IMPORT_FORMATS = ("ovnc", "json", "csv", "vnc", "remmina")
_SCRYPT_N, _SCRYPT_R, _SCRYPT_P = 16384, 8, 1

# 导出时写入备份的字段。不含证书指纹：信任状态不应随备份迁移到别的电脑。
EXPORT_FIELDS = (
    "name",
    "host",
    "port",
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
    "keymap",
    # 助手端口跟着连接走；助手的配对（指纹、令牌）不迁移：那是在别的电脑上重新配对的事
    "helperPort",
)

CSV_COLUMNS = (
    ("name", "名称"),
    ("host", "主机"),
    ("port", "端口"),
    ("group", "分组"),
    ("os", "系统"),
    ("env", "环境"),
    ("auth", "认证"),
    ("username", "用户名"),
    ("tags", "标签"),
    ("mac", "MAC地址"),
    ("note", "备注"),
    ("sshTunnel", "SSH隧道"),
    ("sshHost", "跳板机"),
    ("sshPort", "SSH端口"),
    ("sshUser", "SSH用户"),
    ("encoding", "首选编码"),
    ("favorite", "收藏"),
    ("helperPort", "助手端口"),
)

# 导入时各字段接受的列名（统一转成小写、去掉空白与下划线后比较），兼容本程序的中文表头与常见英文表头
CSV_ALIASES = {
    "name": ("name", "名称"),
    "host": ("host", "主机", "主机地址", "地址", "ip", "ipaddress", "server", "address"),
    "port": ("port", "端口"),
    "group": ("group", "groupname", "分组"),
    "os": ("os", "系统", "操作系统"),
    "env": ("env", "环境"),
    "auth": ("auth", "认证", "认证方式"),
    "username": ("username", "user", "用户名"),
    "tags": ("tags", "标签"),
    "mac": ("mac", "mac地址", "macaddress"),
    "note": ("note", "notes", "comment", "备注"),
    "sshTunnel": ("sshtunnel", "ssh隧道"),
    "sshHost": ("sshhost", "jump", "跳板机", "跳板机地址"),
    "sshPort": ("sshport", "ssh端口"),
    "sshUser": ("sshuser", "ssh用户"),
    "encoding": ("encoding", "首选编码"),
    "favorite": ("favorite", "favourite", "收藏"),
    "helperPort": ("helperport", "助手端口"),
}

_TRUE = {"1", "true", "yes", "y", "是", "on"}
# 导入时的同义词：键是规范值，值是能识别的其他写法
_OS_SYNONYMS = {
    "win": ("windows", "微软", "pc"),
    "mac": ("macos", "darwin", "苹果", "osx"),
    "lin": ("linux", "ubuntu", "centos", "debian", "rhel"),
    "pi": ("raspberry", "raspberrypi", "树莓派"),
}
_ENV_SYNONYMS = {
    "prod": ("production", "生产", "生产环境"),
    "pre": ("pre-prod", "预发", "预发布"),
    "home": ("家庭", "家庭设备"),
    "office": ("办公", "办公工位"),
}
_AUTH_SYNONYMS = {
    "auto": ("自动", "automatic"),
    "none": ("无", "无认证", "noauth"),
    "x509": ("x.509", "tls/x509", "证书"),
}


# ---------------- 导出 ----------------


def export_backup(
    fmt: str, scope: str, connections: list[dict], groups: list[dict], password: str | None = None
) -> tuple[bytes, str, str]:
    """返回 (文件内容, MIME 类型, 建议文件名)。scope = all | favorites。"""
    if fmt not in EXPORT_FORMATS:
        raise ApiError(422, "validation", "不支持的导出格式")
    selected = [c for c in connections if scope != "favorites" or c.get("favorite")]
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    if fmt == "csv":
        return _to_csv(selected, groups), "text/csv; charset=utf-8", f"OpenVNCForMe-{stamp}.csv"
    payload = {
        "app": "OpenVNCForMe",
        "version": FORMAT_VERSION,
        "exportedAt": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "groups": [{"id": g["id"], "name": g["name"], "color": g["color"]} for g in groups],
        "connections": [
            {**{field: c.get(field) for field in EXPORT_FIELDS}, "groupId": c.get("groupId")} for c in selected
        ],
    }
    data = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
    if fmt == "json":
        return data, "application/json; charset=utf-8", f"OpenVNCForMe-{stamp}.json"
    return encrypt_backup(data, password), "application/octet-stream", f"OpenVNCForMe-{stamp}.ovnc"


def _to_csv(connections: list[dict], groups: list[dict]) -> bytes:
    """带 BOM 的 UTF-8 CSV，Excel 直接打开不乱码。"""
    names = {g["id"]: g["name"] for g in groups}
    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow([title for _, title in CSV_COLUMNS])
    for c in connections:
        row: dict[str, Any] = {field: c.get(field) for field, _ in CSV_COLUMNS if field in c}
        row["group"] = names.get(c.get("groupId"), "")
        row["tags"] = ",".join(c.get("tags") or [])
        row["sshTunnel"] = "是" if c.get("sshTunnel") else "否"
        row["favorite"] = "是" if c.get("favorite") else "否"
        writer.writerow([row.get(field, "") for field, _ in CSV_COLUMNS])
    return ("\ufeff" + buffer.getvalue()).encode("utf-8")


def encrypt_backup(data: bytes, password: str | None) -> bytes:
    """scrypt 派生密钥 + AES-256-GCM。文件布局：魔数 5、版本 1、盐 16、随机数 12、密文（含校验标签）。"""
    if not password or len(password) < MIN_PASSWORD_LENGTH:
        raise ApiError(422, "validation", f"加密备份的口令至少需要 {MIN_PASSWORD_LENGTH} 个字符")
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    salt, nonce = secrets.token_bytes(16), secrets.token_bytes(12)
    return MAGIC + bytes([FORMAT_VERSION]) + salt + nonce + AESGCM(_derive_key(password, salt)).encrypt(nonce, data, MAGIC)


def decrypt_backup(data: bytes, password: str | None) -> bytes:
    from cryptography.exceptions import InvalidTag
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    if len(data) < 5 + 1 + 16 + 12 + 16:
        raise ApiError(422, "validation", "备份文件已损坏")
    if data[:5] != MAGIC or data[5] != FORMAT_VERSION:
        raise ApiError(422, "validation", "这不是受支持的 .ovnc 备份文件")
    if not password:
        raise ApiError(422, "validation", "导入加密备份需要口令")
    salt, nonce, ciphertext = data[6:22], data[22:34], data[34:]
    try:
        return AESGCM(_derive_key(password, salt)).decrypt(nonce, ciphertext, MAGIC)
    except InvalidTag as exc:
        raise ApiError(422, "validation", "口令不正确，或备份文件已损坏") from exc


def _derive_key(password: str, salt: bytes) -> bytes:
    return hashlib.scrypt(
        password.encode("utf-8"), salt=salt, n=_SCRYPT_N, r=_SCRYPT_R, p=_SCRYPT_P, dklen=32, maxmem=256 * 1024 * 1024
    )


# ---------------- 导入 ----------------


def decode_text(data: bytes) -> str:
    """识别文本编码。

    国内 Excel「另存为 CSV」默认写出 GBK，也有带 BOM 的 UTF-16：先看 BOM，
    再依次尝试 UTF-8、GB18030（兼容 GBK / GB2312），都失败了才按 UTF-8 容错解码。
    """
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16")
    for encoding in ("utf-8-sig", "gb18030"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", "replace")


def detect_format(filename: str, data: bytes) -> str:
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    if ext in IMPORT_FORMATS:
        return ext
    head = data[:4096]
    if head.startswith(MAGIC):
        return "ovnc"
    text = decode_text(head).lstrip("\ufeff \t\r\n")
    if text[:1] in ("{", "["):
        return "json"
    if "\x00" in text[:200]:
        raise ApiError(422, "validation", "无法识别的文件格式（看起来是二进制文件）")
    first_line = text.splitlines()[0] if text else ""
    if "=" in first_line:
        return "vnc"
    if "," in first_line:
        return "csv"
    raise ApiError(422, "validation", "无法识别的文件格式")


def import_backup(
    data: bytes, filename: str, *, group_id: int | None, policy: str, password: str | None, repos: Repositories
) -> dict:
    """导入备份。policy: skip = 跳过已存在的主机；overwrite = 覆盖同主机的记录。"""
    if len(data) > MAX_BACKUP_BYTES:
        raise ApiError(422, "validation", "文件过大（上限 16 MB）")
    if policy not in IMPORT_POLICIES:
        raise ApiError(422, "validation", "重复策略必须是 skip 或 overwrite")
    if group_id is not None and repos.get_group(group_id) is None:
        raise ApiError(422, "validation", "目标分组不存在")
    kind = detect_format(filename, data)
    if kind == "ovnc":
        data = decrypt_backup(data, password)
        kind = "json"
    records, groups = _PARSERS[kind](data)
    if len(records) > MAX_RECORDS:
        raise ApiError(422, "validation", f"连接数量过多（上限 {MAX_RECORDS} 条）")
    if not records:
        return {"imported": 0, "skipped": 0, "failed": 0, "details": ["文件里没有可导入的连接"]}
    return _apply(records, groups, repos, group_id, policy)


def _parse_json(data: bytes) -> tuple[list[dict], list[dict]]:
    try:
        payload = json.loads(data.decode("utf-8-sig"))
    except (ValueError, UnicodeDecodeError) as exc:
        raise ApiError(422, "validation", f"JSON 解析失败：{exc}") from exc
    if isinstance(payload, list):
        return [r for r in payload if isinstance(r, dict)], []
    if isinstance(payload, dict) and isinstance(payload.get("connections"), list):
        groups = [g for g in payload.get("groups") or [] if isinstance(g, dict)]
        return [r for r in payload["connections"] if isinstance(r, dict)], groups
    raise ApiError(422, "validation", "JSON 里没有 connections 列表")


def _parse_csv(data: bytes) -> tuple[list[dict], list[dict]]:
    reader = csv.DictReader(io.StringIO(decode_text(data)))
    if not reader.fieldnames:
        raise ApiError(422, "validation", "CSV 文件没有表头")
    columns: dict[str, str] = {}
    for column in reader.fieldnames:
        key = _normalize_key(column)
        for field, aliases in CSV_ALIASES.items():
            if key in aliases and field not in columns:
                columns[field] = column
    if "host" not in columns:
        raise ApiError(422, "validation", "CSV 里没有「主机」列")
    records = []
    for row in reader:
        record = {field: (row.get(column) or "").strip() for field, column in columns.items()}
        if record.get("host"):
            records.append(record)
    return records, []


def _normalize_key(column: str) -> str:
    return column.strip().lower().replace(" ", "").replace("_", "").replace("（", "").replace("）", "")


def _read_sections(text: str) -> list[tuple[str, dict[str, str]]]:
    """按出现顺序读出各个分节；同名分节重复出现时各算一条。

    TigerVNC 的书签文件就是靠连续多个 [Bookmarks] 分节来存多条主机的，
    标准的 INI 解析器会把它们合并成一条，只能读到最后一台。
    分节之前的 key=value 归到一个隐含的 DEFAULT 节。
    """
    sections: list[tuple[str, dict[str, str]]] = []
    current: dict[str, str] | None = None
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line[0] in "#;":
            continue
        if line.startswith("[") and line.endswith("]"):
            current = {}
            sections.append((line[1:-1].strip(), current))
            continue
        if "=" not in line:
            continue  # TigerVNC 参数文件里的「-选项 值」之类不是连接信息
        key, _, value = line.partition("=")
        if current is None:
            current = {}
            sections.append(("DEFAULT", current))
        current[key.strip().lower()] = value.strip()
    return sections


def _parse_ini(data: bytes) -> tuple[list[dict], list[dict]]:
    """.vnc：key=value，或按连接分节（TigerVNC 的书签）；.remmina：单个 [remmina] 节。"""
    text = decode_text(data).lstrip("\ufeff \t\r\n")
    sections = _read_sections(text)
    if not sections:
        raise ApiError(422, "validation", "配置文件里没有连接")
    records = []
    for section, items in sections:
        record = _record_from_ini(items)
        if record is None:
            continue
        if items.get("name"):
            record["name"] = items["name"]
        elif section != "DEFAULT":
            record["name"] = section
        records.append(record)
    return records, []


def _record_from_ini(items: dict[str, str]) -> dict | None:
    """server 字段可能是 host、host:port 或 vnc://user@host:port。"""
    server = (items.get("server") or items.get("host") or "").strip()
    for prefix in ("vnc://", "rfb://", "ssh://"):
        server = server.replace(prefix, "")
    if "@" in server:
        server = server.rsplit("@", 1)[1]
    host, port = _split_host_port(server, items.get("port"))
    if not host:
        return None
    record: dict[str, Any] = {"host": host}
    if port:
        record["port"] = port
    if items.get("username"):
        record["username"] = items["username"]
    return record


def _split_host_port(server: str, port: str | None) -> tuple[str, str | None]:
    """拆出主机与端口。IPv6 字面量写成 [地址]:端口。"""
    if server.startswith("["):
        host, _, rest = server[1:].partition("]")
        return host, rest.lstrip(":") or _clean(port)
    if server.count(":") == 1:
        host, _, port_part = server.partition(":")
        return host, port_part or _clean(port)
    return server, _clean(port)


def _clean(value: Any) -> str | None:
    text = str(value or "").strip()
    return text or None


def _apply(records: list[dict], groups: list[dict], repos: Repositories, group_id: int | None, policy: str) -> dict:
    """逐条写入。同一台主机（地址 + 端口）已存在时按策略跳过或覆盖。"""
    existing = {(c["host"].lower(), c["port"]): c for c in repos.list_connections()}
    group_map = _map_groups(groups, repos, group_id)
    imported = skipped = failed = 0
    details: list[str] = []
    for record in records:
        label = record.get("name") or record.get("host") or "?"
        try:
            values = _to_connection(record, repos, group_map, group_id)
        except ValueError as exc:
            failed += 1
            details.append(f"无法导入「{label}」：{exc}")
            continue
        key = (values["host"].lower(), values["port"])
        title = f"{values['name']}（{values['host']}:{values['port']}）"
        if key in existing:
            if policy == "skip":
                skipped += 1
                details.append(f"已存在，跳过：{title}")
                continue
            repos.update_connection(existing[key]["id"], values)
            details.append(f"已覆盖：{title}")
        else:
            existing[key] = repos.create_connection(values)
            details.append(f"已导入：{title}")
        imported += 1
    return {"imported": imported, "skipped": skipped, "failed": failed, "details": details}


def _map_groups(groups: list[dict], repos: Repositories, group_id: int | None) -> dict[str, int]:
    """为备份里的每个分组找到或创建本机的对应分组（按名称）。导入了目标分组时不需要映射。"""
    if group_id is not None:
        return {}
    by_name = {g["name"]: g["id"] for g in repos.list_groups()}
    mapping: dict[str, int] = {}
    for group in groups:
        name = str(group.get("name") or "").strip()[:40]
        exported_id = group.get("id")
        if not name or exported_id is None:
            continue
        if name not in by_name:
            try:
                by_name[name] = repos.create_group({"name": name, "color": group.get("color") or "#0284c7"})["id"]
            except ValueError:
                continue
        mapping[str(exported_id)] = by_name[name]
    return mapping


def _to_connection(record: dict, repos: Repositories, group_map: dict[str, int], group_id: int | None) -> dict:
    """把一条导入记录变成可入库的字段。"""
    clean: dict[str, Any] = {}
    for field in ("name", "host", *CONNECTION_DEFAULTS):
        if field != "groupId" and field in record and not isinstance(record[field], dict):
            clean[field] = record[field]
    clean["host"] = _clean(clean.get("host")) or ""
    host, port = _split_host_port(clean["host"], clean.get("port"))
    clean["host"] = host
    if port is not None:
        clean["port"] = _to_int(port)
    else:
        clean.pop("port", None)
    for key in ("sshPort", "helperPort"):
        if key in clean:
            clean[key] = _to_int(clean[key])
    # 助手的配对（证书指纹）是信任状态：不跟着备份迁移到别的电脑，到了那边重新配对
    clean.pop("helperFingerprint", None)
    for key in ("sshTunnel", "favorite"):
        if key in clean:
            clean[key] = _to_bool(clean[key])
    for key, synonyms, default in (
        ("os", _OS_SYNONYMS, "other"),
        ("env", _ENV_SYNONYMS, "test"),
        ("auth", _AUTH_SYNONYMS, "auto"),
    ):
        if key in clean:
            clean[key] = _map_value(clean[key], synonyms, default)
    if not _clean(clean.get("name")):
        clean["name"] = host
    values = normalize_connection({**CONNECTION_DEFAULTS, **clean})

    # 分组：优先用导入时指定的目标分组，其次按备份里的分组编号，最后按分组名称
    target = group_id
    if target is None:
        exported = record.get("groupId")
        if exported is not None and str(exported) in group_map:
            target = group_map[str(exported)]
        elif _clean(record.get("group")):
            target = _group_by_name(str(record["group"]), repos)
    if target is not None and repos.get_group(target) is None:
        target = None
    values["groupId"] = target
    return values


def _group_by_name(name: str, repos: Repositories) -> int | None:
    name = name.strip()[:40]
    if not name:
        return None
    for group in repos.list_groups():
        if group["name"] == name:
            return group["id"]
    try:
        return repos.create_group({"name": name})["id"]
    except ValueError:
        return None


def _to_int(value: Any) -> Any:
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return value  # 保留原值，交给 normalize_connection 报出清晰的错误


def _to_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in _TRUE


def _map_value(value: Any, synonyms: dict[str, tuple[str, ...]], default: str) -> str:
    """规范值原样保留；认识的同义词换成规范值；都不认识用默认值。"""
    text = str(value).strip().lower().replace(" ", "")
    for canonical, aliases in synonyms.items():
        if text == canonical or text in aliases:
            return canonical
    return default


_PARSERS = {"json": _parse_json, "csv": _parse_csv, "vnc": _parse_ini, "remmina": _parse_ini}


__all__ = [
    "decrypt_backup",
    "detect_format",
    "export_backup",
    "import_backup",
]
