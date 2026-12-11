"""独立于应用后端看一眼：当前网络里有没有广播 _rfb._tcp（VNC / 屏幕共享）的设备。

端到端测试在跑「局域网扫描」之前先用它探一下：探得到，就要求应用的扫描结果里必须出现 mDNS 来源的设备；
探不到（这个网络不支持组播），就在用例结果里写明 mDNS 这一项没验证到。
只浏览服务名，不连接任何设备（也不连 5900 端口）。

    python -m tools.mdns_probe [秒数]

在 stdout 打印一行 JSON：{"found": <看到的服务数>}
"""
from __future__ import annotations

import asyncio
import json
import sys
import warnings

# asyncssh / zeroconf 依赖的 cryptography 会打印弃用警告，与功能无关
warnings.filterwarnings("ignore")

SERVICE_TYPE = "_rfb._tcp.local."


async def glance(seconds: float) -> int:
    from zeroconf import ServiceStateChange
    from zeroconf.asyncio import AsyncServiceBrowser, AsyncZeroconf

    seen: set[str] = set()

    # zeroconf 一律用关键字参数调用回调，参数名必须叫 zeroconf / service_type / name / state_change
    def on_service(zeroconf, service_type: str, name: str, state_change=None) -> None:  # noqa: ANN001, ARG001
        if state_change is not ServiceStateChange.Removed:
            seen.add(name)

    async with AsyncZeroconf() as zc:
        browser = AsyncServiceBrowser(zc.zeroconf, SERVICE_TYPE, handlers=[on_service])
        await asyncio.sleep(seconds)
        await browser.async_cancel()
    return len(seen)


def main(argv: list[str] | None = None) -> None:
    args = argv if argv is not None else sys.argv[1:]
    try:
        seconds = float(args[0]) if args else 3.0
    except ValueError:
        seconds = 3.0
    print(json.dumps({"found": asyncio.run(glance(seconds))}))  # noqa: T201 - 给测试读的输出


if __name__ == "__main__":
    main()
