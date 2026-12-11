"""版本号只有一个来源：code/release.config.jsonc。这里核对它同步到的各处确实一致。

不同步的后果不只是显示错：后端的版本号是 PyInstaller 打包时冻结进引擎的，引擎打完再改就没有用了；
界面上显示的版本、健康检查报的版本、自动更新按 package.json 判断新旧，几处不一致会让「检查更新」得出错误结论。
"""
from __future__ import annotations

import json
import re
from pathlib import Path

from app.config import VERSION

CODE_ROOT = Path(__file__).resolve().parents[2]


def _strip_jsonc_comments(text: str) -> str:
    """去掉行注释和块注释（字符串里的不动）。和 scripts/release-config.mjs 里的 parseJsonc 同一套规则。"""
    out: list[str] = []
    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if ch == '"':
            j = i + 1
            while j < n:
                if text[j] == "\\":
                    j += 2
                elif text[j] == '"':
                    j += 1
                    break
                else:
                    j += 1
            out.append(text[i:j])
            i = j
        elif text.startswith("//", i):
            end = text.find("\n", i)
            i = n if end < 0 else end
        elif text.startswith("/*", i):
            end = text.find("*/", i + 2)
            assert end >= 0, "release.config.jsonc 里有一段块注释没有闭合"
            i = end + 2
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def test_version_is_the_same_everywhere():
    config = json.loads(_strip_jsonc_comments((CODE_ROOT / "release.config.jsonc").read_text(encoding="utf-8")))
    package = json.loads((CODE_ROOT / "package.json").read_text(encoding="utf-8"))
    lock = json.loads((CODE_ROOT / "package-lock.json").read_text(encoding="utf-8"))
    ts = (CODE_ROOT / "shared" / "version.ts").read_text(encoding="utf-8")
    ts_match = re.search(r"APP_VERSION = '([^']+)'", ts)

    assert re.fullmatch(r"\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?", config["version"]), "版本号应是「主.次.修订」"
    assert VERSION == config["version"], "后端的版本（app/_version.py）和 release.config.jsonc 不一致：运行 npm run version:sync"
    assert package["version"] == config["version"], "package.json 的版本不一致：运行 npm run version:sync"
    assert lock["version"] == config["version"] and lock["packages"][""]["version"] == config["version"], "package-lock.json 的版本不一致"
    assert ts_match and ts_match.group(1) == config["version"], "shared/version.ts 的版本不一致"


def test_version_file_says_it_is_generated():
    """生成的文件要带着「不要手改」的说明，不然下一个人会直接在里面改版本号。"""
    py = (CODE_ROOT / "backend" / "app" / "_version.py").read_text(encoding="utf-8")
    ts = (CODE_ROOT / "shared" / "version.ts").read_text(encoding="utf-8")
    assert "不要手改" in py and "release.config.jsonc" in py
    assert "不要手改" in ts and "release.config.jsonc" in ts
