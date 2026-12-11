"""测试夹具：自签名证书、隔离的数据目录、用例收尾时检查有没有漏关的网络连接。"""
from __future__ import annotations

import asyncio
import gc
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest

# 每条用例结束后要不要扫一遍「还没关闭的网络传输」。Windows 上必须做（见下面的夹具）；
# 其它平台默认不做（扫描要遍历所有对象，整套测试会慢十几秒），排查时用 OPENVNC_TEST_LEAKS=1 打开
_CHECK_LEAKS = sys.platform == "win32" or os.environ.get("OPENVNC_TEST_LEAKS") == "1"


def open_transports() -> list[Any]:
    """事件循环里还没开始关闭的网络传输（socket、管道、子进程的都算）。"""
    from asyncio import transports

    found: list[Any] = []
    for obj in gc.get_objects():
        try:
            if isinstance(obj, (transports.ReadTransport, transports.WriteTransport)) and hasattr(obj, "abort"):
                if not obj.is_closing():
                    found.append(obj)
        except Exception:  # noqa: BLE001 - 对象处在半析构状态时读属性可能出错
            pass
    return found


def describe_transport(obj: Any) -> str:
    protocol = getattr(obj, "_protocol", None)
    owner = f"{type(protocol).__module__}.{type(protocol).__name__}" if protocol is not None else "-"
    return f"{type(obj).__name__} 本端={obj.get_extra_info('sockname')} 对端={obj.get_extra_info('peername')} 协议={owner}"


def _socket_still_open(obj: Any) -> bool:
    """传输还没开始关闭，或者已经开始关闭但底下的 socket 还没真正关掉。"""
    sock = getattr(obj, "_sock", None)
    if sock is None:
        return not obj.is_closing()  # 管道、子进程的传输没有 _sock
    return sock.fileno() != -1


def pending_reads(loop: asyncio.AbstractEventLoop) -> list[str]:
    """Windows 事件循环里还没完成的底层读写（自用的唤醒管道不算，它本来就一直挂着）。"""
    proactor = getattr(loop, "_proactor", None)
    cache = getattr(proactor, "_cache", None)
    if not cache:
        return []
    found = []
    for future, _overlapped, obj, callback in list(cache.values()):
        if obj is getattr(proactor, "_loop_ssock", object()):
            continue
        try:
            endpoint = obj.getpeername()
        except OSError:
            endpoint = "?"
        found.append(f"{getattr(callback, '__name__', callback)} 对象={type(obj).__name__} 对端={endpoint} 已取消={future.cancelled()}")
    return found


@pytest.fixture(autouse=True)
async def close_leaked_transports(request: pytest.FixtureRequest):
    """用例结束后不能留下没关闭的网络连接。

    Windows 的事件循环在关闭时会等所有没完成的网络读写结束（防止带着进行中的操作退出导致崩溃）。
    用例要是漏关了一条连接、而且两端都还开着，这个等待就没有尽头——云端 Windows 上 SFTP 那组测试
    就是这样卡死的。macOS / Linux 的实现是直接丢弃，本机发现不了。所以在关事件循环之前把漏掉的
    连接报出来并强制关掉：既卡不死，也看得出是谁漏的。
    """
    yield
    if not _CHECK_LEAKS:
        return
    loop = asyncio.get_running_loop()
    for _ in range(20):  # 已经排队的关闭动作要先跑几轮事件循环
        await asyncio.sleep(0)
    pending = pending_reads(loop)
    leaked = [t for t in open_transports() if _socket_still_open(t)] if (pending or sys.platform != "win32") else []
    if not pending and not leaked:
        return
    lines = [f"没完成的读写：{item}" for item in pending] + [f"没关闭的传输：{describe_transport(t)}" for t in leaked]
    for transport in leaked:
        transport.abort()
    for _ in range(200):  # 强制关闭也要走几轮事件循环才真正完成
        await asyncio.sleep(0.01)
        if not pending_reads(loop):
            break
    left = pending_reads(loop)
    print(
        f"\n[用例结束后没关干净] {request.node.nodeid}\n  " + "\n  ".join(lines)
        + (f"\n  强制关闭后仍有 {len(left)} 个读写没完成" if left else "\n  已全部关掉"),
        file=sys.stderr,
    )


def make_self_signed(cn: str) -> tuple[bytes, bytes, bytes]:
    """生成自签名证书，返回 (证书 PEM, 私钥 PEM, 证书 DER)。"""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, cn)])
    now = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1))
        .not_valid_after(now + timedelta(days=365))
        .add_extension(x509.SubjectAlternativeName([x509.DNSName(cn)]), critical=False)
        .sign(key, hashes.SHA256())
    )
    cert_pem = cert.public_bytes(serialization.Encoding.PEM)
    key_pem = key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    )
    return cert_pem, key_pem, cert.public_bytes(serialization.Encoding.DER)


@pytest.fixture(scope="session")
def cert_files(tmp_path_factory: pytest.TempPathFactory) -> dict[str, tuple[str, str, bytes]]:
    """两套自签名证书：cn 分别为 fake-vnc.local 与 fake-vnc-2.local，用来模拟证书变更。"""
    out = {}
    for cn in ("fake-vnc.local", "fake-vnc-2.local"):
        cert_pem, key_pem, der = make_self_signed(cn)
        base = tmp_path_factory.mktemp("certs")
        (cert_path := base / f"{cn}.crt").write_bytes(cert_pem)
        (key_path := base / f"{cn}.key").write_bytes(key_pem)
        out[cn] = (str(cert_path), str(key_path), der)
    return out
