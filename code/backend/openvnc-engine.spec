"""PyInstaller 打包脚本：把 Python 后端打成目录形式（onedir）的可执行程序 openvnc-engine。

    pyinstaller backend/openvnc-engine.spec --distpath dist/engine-<arch> --workpath dist/.pyinstaller --noconfirm

产物：dist/engine-<arch>/openvnc-engine/openvnc-engine[.exe] 以及同目录下的依赖库。
Electron 把整个目录作为 extraResources 带上，通过 OPENVNC_* 环境变量启动并读取就绪状态。
"""

import os
import sys

from PyInstaller.utils.hooks import collect_data_files, collect_submodules

# 这些包在运行时按名字动态导入，静态分析找不到，必须显式列出
hiddenimports = [
    "uvicorn.logging",
    "uvicorn.loops",
    "uvicorn.loops.auto",
    "uvicorn.protocols.http",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.websockets",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.lifespan",
    "uvicorn.lifespan.on",
    "anyio._backends._asyncio",
    "app.main",
    "app.api",
    "app.errors",
    "multipart",
    "python_multipart",
]
for package in (
    "app",
    "asyncssh",
    "zeroconf",
    "uvicorn",
    "websockets",
    "anyio",
    "pydantic",
    "pydantic_core",
    "cryptography",
    "certifi",
    "bcrypt",
    "ifaddr",  # zeroconf 的依赖，枚举本机网卡要直接用它；它是在函数里按需导入的，显式列出来防止漏带
):
    try:
        hiddenimports += collect_submodules(package)
    except Exception:  # noqa: BLE001 - 没装的包直接跳过
        pass
hiddenimports = sorted(set(hiddenimports))

datas = []
for package in ("certifi", "asyncssh", "uvicorn", "websockets"):
    try:
        datas += collect_data_files(package)
    except Exception:  # noqa: BLE001
        pass

a = Analysis(
    ["entry.py"],
    pathex=[os.path.dirname(os.path.abspath(SPEC))],
    binaries=[],
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["tkinter", "_tkinter", "unittest", "pytest", "pip", "setuptools", "IPython", "tcl", "tk", "numpy.tests", "PIL.tests"],
    noarchive=False,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="openvnc-engine",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    # Windows 下不弹控制台窗口：stdout 仍由 Electron 通过管道读取
    console=os.name != "nt",
    disable_windowed_traceback=False,
)
coll = COLLECT(exe, a.binaries, a.datas, strip=False, upx=False, name="openvnc-engine")
