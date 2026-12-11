"""运行期配置：数据目录、鉴权 token、版本号。

所有可调项都通过环境变量注入，由 Electron 主进程在拉起后端时设置；
单独调试（python -m app.main）时自动生成 token 并打印到 stdout。

版本号不在手写的代码里：唯一来源是 code/release.config.jsonc，由 npm run version:sync 同步到 app/_version.py。
"""

from __future__ import annotations

import os
import secrets
import sys
from pathlib import Path

APP_NAME = "OpenVNCForMe"
TOKEN_HEADER = "X-App-Token"

try:
    from app._version import VERSION
except ImportError as exc:  # pragma: no cover - 只在生成的文件被删掉时才会走到
    raise ImportError("找不到 app/_version.py（版本号由它提供）。请在 code/ 下运行 npm run version:sync 重新生成") from exc


def data_dir() -> Path:
    """数据库所在目录；OPENVNC_DATA_DIR 可覆盖（测试、便携模式）。"""
    env = os.environ.get("OPENVNC_DATA_DIR")
    if env:
        path = Path(env).expanduser()
    elif sys.platform == "darwin":
        path = Path.home() / "Library" / "Application Support" / APP_NAME
    elif sys.platform.startswith("win"):
        base = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
        path = Path(base) / APP_NAME
    else:
        base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
        path = Path(base) / APP_NAME
    path.mkdir(parents=True, exist_ok=True)
    return path


def db_path() -> Path:
    return data_dir() / "openvnc.db"


def get_token() -> str:
    """鉴权 token。Electron 注入 OPENVNC_TOKEN；未注入时自动生成；空字符串表示不校验。"""
    token = os.environ.get("OPENVNC_TOKEN")
    if token is None:
        token = secrets.token_hex(32)
        os.environ["OPENVNC_TOKEN"] = token
    return token
