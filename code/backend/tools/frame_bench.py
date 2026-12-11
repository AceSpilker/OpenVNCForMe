"""帧处理基准：量「远程 → 本机」链路里后端各阶段的耗时。改画面链路前后各跑一次，数字进文档。

    cd backend && .venv/bin/python -m tools.frame_bench [--size 1920x1080] [--frames 180] [--encoding zrle|tight] [--full]

只量后端，不经过浏览器：演示服务端出帧 → RfbClient 解码进帧缓冲 → 整理脏矩形 → 压缩成要发给渲染进程的帧。
每帧依次请求更新、等它到达，和解码器同步工作时的节奏一致（解码在事件循环里，压缩另外算）。
"""
from __future__ import annotations

import argparse
import asyncio
import statistics
import time
import zlib

from app.rfb.auth import AuthOptions
from app.rfb.client import RfbClient
from app.rfb.decoders import decode_rect
from app.rfb.transport import open_tcp
from app.services.session import merge_rects
from tools.demo_server import ENCODING_BY_NAME, DemoVncServer


class Meter:
    """给 decode_rect 计时：解码器同步读矩形数据并画进帧缓冲，这段耗时全算「接收 + 解码」。"""

    def __init__(self) -> None:
        self.total = 0.0

    def wrap(self, original):  # noqa: ANN001
        async def timed(*args, **kwargs):  # noqa: ANN001, ANN002, ANN003
            start = time.perf_counter()
            try:
                return await original(*args, **kwargs)
            finally:
                self.total += time.perf_counter() - start

        return timed


async def run(size: tuple[int, int], frames: int, encoding: str, full: bool) -> None:
    # 编码由服务端强制指定（客户端声明它支持的全部编码）：演示服务端默认总挑 ZRLE
    server = DemoVncServer(width=size[0], height=size[1], fps=120, encoding=ENCODING_BY_NAME[encoding])
    port = await server.start("127.0.0.1", 0)
    client = RfbClient(await open_tcp("127.0.0.1", port, 5), auth=AuthOptions(mode="auto"), quality="auto")
    meter = Meter()
    import app.rfb.client as client_module

    original = client_module.decode_rect
    client_module.decode_rect = meter.wrap(original)
    events: asyncio.Queue = asyncio.Queue()

    async def on_event(event) -> None:  # noqa: ANN001
        await events.put(event)

    await client.connect()  # 先握手，再开始读消息（顺序反了会把握手字节当成消息读走）
    # connect() 自己已经发了一次全量请求：先等它的答复，之后的节奏才是「一问一答」
    loop_task = asyncio.create_task(client.run(on_event))
    try:
        decode_ms: list[float] = []
        pack_ms: list[float] = []
        compress_ms: list[float] = []
        loop_ms: list[float] = []
        raw_bytes = 0
        wire_bytes = 0
        tile_counts: dict[str, int] = {}
        previous = 0.0
        for index in range(frames + 5):  # 前 5 帧是预热（字体、内存），不计入
            meter.total = 0.0
            start = time.perf_counter()
            # --full：每帧都要整屏（拖窗口、播视频时的情形），解码压力最大
            await client.request_update(incremental=index > 0 and not full)
            while True:
                event = await events.get()
                if hasattr(event, "rects"):
                    break
            decode_ms.append(meter.total * 1000)
            fb = client.fb
            height, width = fb.shape[:2]
            rects = merge_rects(event.rects, width, height)
            pack_start = time.perf_counter()
            parts = [fb[y : y + h, x : x + w].tobytes() for x, y, w, h in rects]
            raw = b"".join(parts)
            pack_ms.append((time.perf_counter() - pack_start) * 1000)
            compress_start = time.perf_counter()
            wire = zlib.compress(raw, 1)
            compress_ms.append((time.perf_counter() - compress_start) * 1000)
            if index >= 5:
                raw_bytes += len(raw)
                wire_bytes += len(wire)
                loop_ms.append((time.perf_counter() - previous) * 1000 if previous else 0.0)
                previous = time.perf_counter()
                for name, count in event.encodings.items():
                    tile_counts[name] = tile_counts.get(name, 0) + count
        loop_ms = loop_ms[1:]
        decode_ms, pack_ms, compress_ms = decode_ms[5:], pack_ms[5:], compress_ms[5:]
        count = len(decode_ms)
        print(f"分辨率 {width}×{height} · 编码 {encoding} · {'整屏更新' if full else '只更新变化区域'} · {count} 帧")
        print(f"  接收 + 解码   平均 {statistics.mean(decode_ms):6.2f} ms   p95 {pct(decode_ms, 95):6.2f} ms")
        print(f"  整理脏矩形    平均 {statistics.mean(pack_ms):6.2f} ms   p95 {pct(pack_ms, 95):6.2f} ms")
        print(f"  zlib 压缩     平均 {statistics.mean(compress_ms):6.2f} ms   p95 {pct(compress_ms, 95):6.2f} ms")
        if loop_ms:
            print(f"  请求到下一帧  平均 {statistics.mean(loop_ms):6.2f} ms   p95 {pct(loop_ms, 95):6.2f} ms")
        per_frame_raw = raw_bytes / count
        per_frame_wire = wire_bytes / count
        print(f"  每帧原始 {per_frame_raw / 1024:.0f} KB → 压缩后 {per_frame_wire / 1024:.0f} KB（{per_frame_wire / per_frame_raw:.2f}）")
        print(f"  矩形编码统计：{tile_counts}")
    finally:
        client_module.decode_rect = original
        loop_task.cancel()
        await asyncio.gather(loop_task, return_exceptions=True)
        await client.close()
        await server.stop()


def pct(values: list[float], percent: float) -> float:
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(len(ordered) * percent / 100))]


def main() -> None:
    parser = argparse.ArgumentParser(description="OpenVNCForMe 后端帧处理基准")
    parser.add_argument("--size", default="1920x1080")
    parser.add_argument("--frames", type=int, default=180)
    parser.add_argument("--encoding", choices=["zrle", "tight", "zlib", "hextile", "raw"], default="zrle")
    parser.add_argument("--full", action="store_true", help="每帧都请求整屏更新")
    args = parser.parse_args()
    width, height = (int(part) for part in args.size.lower().split("x"))
    asyncio.run(run((width, height), args.frames, args.encoding, args.full))


if __name__ == "__main__":
    main()
