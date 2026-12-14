"""测试夹具：自签名证书、隔离的数据目录、用例收尾时检查有没有漏关的网络连接。"""
from __future__ import annotations

import asyncio
import gc
import os
import socket
import sys
import weakref
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest

# 每条用例结束后要不要扫一遍「还没关闭的网络传输」。Windows 上必须做（见下面的夹具）；
# 其它平台默认不做（扫描要遍历所有对象，整套测试会慢十几秒），排查时用 OPENVNC_TEST_LEAKS=1 打开
_CHECK_LEAKS = sys.platform == "win32" or os.environ.get("OPENVNC_TEST_LEAKS") == "1"

if sys.platform == "win32":
    # 兜底：Windows 关事件循环时会无限等所有没完成的底层读写（防崩溃的设计）。上面的夹具收尾时会
    # 清理一遍，但测试库（实测是 asyncssh）的清理回调可能排在夹具检查之后、事件循环真正关闭之前
    # 才执行，那时注册的操作没人来得及清，整套测试就卡死在 SFTP 那组（云端两轮都这样）。
    # 关事件循环是每条用例结束时的最后一步，此时漏关已经被夹具报过并处理过，直接丢弃登记表里的
    # 操作不会掩盖任何问题，只让关闭能进行下去。这个补丁只存在于测试进程。
    # 被丢弃的操作必须一直有人引用：Overlapped 对象带着没完成的内核操作被回收时，Python 会警告
    # 「进程可能崩溃」。放进模块级的列表里，进程退出时自然消亡。
    from asyncio import windows_events

    _original_proactor_close = windows_events.IocpProactor.close
    _abandoned_overlapped: list[Any] = []  # noqa: RUF012 - 见上：故意活到进程退出

    def _proactor_close_without_waiting(self):  # noqa: ANN001 - 与被包装的 close 签名一致
        for entry in self._cache.values():
            _abandoned_overlapped.append(entry[1])
        self._cache.clear()
        _original_proactor_close(self)

    windows_events.IocpProactor.close = _proactor_close_without_waiting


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


def _touches_port(obj: Any, port: int) -> bool:
    for name in ("sockname", "peername"):
        endpoint = obj.get_extra_info(name)
        if isinstance(endpoint, tuple) and len(endpoint) >= 2 and endpoint[1] == port:
            return True
    return False


async def connections_to(port: int, timeout: float = 1.0) -> list[Any]:
    """等事件循环把排队的断开动作处理完，返回「两端任一端是 port」的连接里还没开始关闭的传输。

    只看连到 port 的连接，不看整个进程：测试自己起的 uvicorn 服务和 HTTP 客户端之间的长连接
    平时就是开着的，那边的状态取决于机器快慢，和被测代码有没有关连接无关。
    """
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while True:
        left = [t for t in open_transports() if _touches_port(t, port)]
        if not left or loop.time() >= deadline:
            return left
        await asyncio.sleep(0.01)


def describe_left(left: list[Any]) -> str:
    return "; ".join(describe_transport(t) for t in left)


def _socket_still_open(obj: Any) -> bool:
    """传输还没开始关闭，或者已经开始关闭但底下的 socket 还没真正关掉。"""
    sock = getattr(obj, "_sock", None)
    if sock is None:
        return not obj.is_closing()  # 管道、子进程的传输没有 _sock
    return sock.fileno() != -1


def _pending_ops(loop: asyncio.AbstractEventLoop) -> list[tuple[Any, Any, Any, Any]]:
    """Windows 事件循环里还没完成的底层读写：(future, overlapped, 底下的 socket 或管道, 回调)。

    事件循环自用的唤醒管道不算：它的读操作本来就一直挂着，关事件循环时由事件循环自己收尾。
    """
    proactor = getattr(loop, "_proactor", None)
    cache = getattr(proactor, "_cache", None)
    if not cache:
        return []
    wake_pipe = getattr(loop, "_ssock", None)
    wake_future = getattr(loop, "_self_reading_future", None)
    return [
        (future, overlapped, obj, callback)
        for future, overlapped, obj, callback in list(cache.values())
        if obj is not wake_pipe and future is not wake_future
    ]


def _local_address(obj: Any) -> str:
    try:
        return str(obj.getsockname())
    except (OSError, AttributeError):
        # OSError：没连着对端（UDP、监听中的 socket），或者已经关了；
        # AttributeError：子进程的管道（PipeHandle）根本没有地址这回事（0.2.0 在 Windows 虚拟机里发现，
        # 这里一抛 AttributeError，起桥接的管道连接就整个失败，文件剪贴板测试全组超时）
        return "?"


def _peer_address(obj: Any) -> str:
    try:
        return str(obj.getpeername())
    except (OSError, AttributeError):  # 同上
        return "?"


def pending_reads(loop: asyncio.AbstractEventLoop) -> list[str]:
    """还没完成的底层读写的文字描述（给断言和报告用）。"""
    found = []
    for future, _overlapped, obj, callback in _pending_ops(loop):
        found.append(
            f"{getattr(callback, '__name__', callback)} {type(obj).__name__} 本端={_local_address(obj)} "
            f"对端={_peer_address(obj)} 已取消={future.cancelled()} 持有者={_owner_of(obj, future) or '没有传输对象'}\n"
            f"    发起处：{getattr(future, '_started_from', '（没记录）')}（当时 {_address_at_start(future)}）\n"
            f"    {_owner_state(future)}\n"
            f"    现场：socket 仍打开={isinstance(obj, socket.socket) and obj.fileno() != -1} "
            f"future 状态={getattr(future, '_state', '?')} 回调数={len(getattr(future, '_callbacks', None) or [])} "
            f"引用它的对象={_referrer_shapes(future)} "
            f"引用 socket 的对象={[type(ref).__name__ for ref in gc.get_referrers(obj)][:10]}"
        )
    return found


def _referrer_shapes(obj: Any) -> list[str]:
    """直接引用 obj 的对象长什么样（元组列出各项的类型，列表给出长度）。"""
    shapes = []
    for ref in gc.get_referrers(obj)[:10]:
        if isinstance(ref, tuple):
            shapes.append("(" + ", ".join(type(item).__name__ for item in ref) + ")")
        else:
            shapes.append(f"{type(ref).__name__}[{len(ref) if hasattr(ref, '__len__') else '?'}]")
    return shapes


def _address_at_start(future: Any) -> str:
    return getattr(future, "_started_as", "?")


def _trace_proactor(proactor: Any) -> None:
    """记下每个底层读写是从哪里发起的（调用栈的简写）。没有传输对象的读写，报出来时才知道是谁发的。"""
    for name in ("recv", "recv_into", "send", "sendto"):
        original = getattr(proactor, name, None)
        if original is None or hasattr(original, "_traced_by_conftest"):
            continue

        def traced(*args, _original=original, **kwargs):  # noqa: ANN001, ANN002, ANN003
            future = _original(*args, **kwargs)
            frames = []
            frame = sys._getframe().f_back
            while frame is not None and len(frames) < 10:
                file = os.path.basename(frame.f_code.co_filename)
                frames.append(f"{file}:{frame.f_lineno} {frame.f_code.co_name}")
                owner = frame.f_locals.get("self")
                if frame.f_code.co_name in ("_loop_writing", "_loop_reading") and owner is not None:
                    future._owner_transport = weakref.ref(owner)  # type: ignore[attr-defined]
                frame = frame.f_back
            future._started_from = " ← ".join(frames)  # type: ignore[attr-defined]
            future._started_as = f"{_local_address(args[0])} → {_peer_address(args[0])}"  # type: ignore[attr-defined]
            return future

        traced._traced_by_conftest = True
        setattr(proactor, name, traced)


def _owner_state(future: Any) -> str:
    """发起这个读写的连接对象现在的状态（已经不存在就说不存在）。"""
    owner_ref = getattr(future, "_owner_transport", None)
    owner = owner_ref() if owner_ref is not None else None
    if owner is None:
        return "发起它的连接对象已经被回收"
    protocol = getattr(owner, "_protocol", None)
    return (
        f"发起它的连接对象 {type(owner).__name__}（{type(protocol).__name__}）还在：closing={owner.is_closing()} "
        f"conn_lost={getattr(owner, '_conn_lost', '?')} 已通知断开={getattr(owner, '_called_connection_lost', '?')} "
        f"它的写操作是这个={getattr(owner, '_write_fut', None) is future} 它的 socket 还在={getattr(owner, '_sock', None) is not None} "
        f"谁引用它={[type(ref).__name__ for ref in gc.get_referrers(owner)][:10]}"
    )


async def _finish_pending_ops(loop: asyncio.AbstractEventLoop) -> tuple[int, list[Any]]:
    """等还没完成的底层读写结束，等不完就取消（走内核的 CancelIoEx，这是安全的取消方式）。

    不能对还在飞的 socket 调 shutdown/close：完成通知丢了的那类操作（实测 asyncssh 收尾偶发），
    关掉句柄会让内核往已释放的内存写完成结果，直接访问冲突。取消之后还留在登记表里的，
    由事件循环关闭时的兜底（见文件开头）清掉。socket 本身的归宿归它的传输对象管：还开着的
    会被上面当漏关报出来并 abort。

    返回 (取消后仍留下的个数, 底下 socket 还开着的操作)。
    """
    for _round in (False, True):
        for _ in range(20):  # 最多 200 毫秒
            if not _pending_ops(loop):
                return 0, []
            await asyncio.sleep(0.01)
        if _round:
            for future, _overlapped, _obj, _callback in _pending_ops(loop):
                future.cancel()
    left = _pending_ops(loop)
    open_sockets = [obj for _, _, obj, _ in left if isinstance(obj, socket.socket) and obj.fileno() != -1]
    return len(left), open_sockets


def _owner_of(sock: Any, future: Any) -> str:
    """还持有这个 socket 或这个读写操作的传输对象（已经开始关闭的也列出来，方便看出是谁留下的）。"""
    from asyncio import transports

    for obj in gc.get_objects():
        try:
            if not isinstance(obj, transports.BaseTransport):
                continue
            holds_socket = getattr(obj, "_sock", None) is sock
            holds_read = getattr(obj, "_read_fut", None) is future
            holds_write = getattr(obj, "_write_fut", None) is future
            if not (holds_socket or holds_read or holds_write):
                continue
            protocol = getattr(obj, "_protocol", None)
            role = "读" if holds_read else "写" if holds_write else "?"
            return (
                f"{type(obj).__name__}（协议 {type(protocol).__module__}.{type(protocol).__name__}，这是它的{role}操作）"
                f" closing={obj.is_closing()}"
            )
        except Exception:  # noqa: BLE001 - 对象处在半析构状态时读属性可能出错
            continue
    return ""


@pytest.fixture(autouse=True)
async def close_leaked_transports(request: pytest.FixtureRequest):
    """用例结束后不能留下没关闭的网络连接。

    Windows 的事件循环在关闭时会等所有没完成的网络读写结束（防止带着进行中的操作退出导致崩溃）。
    用例要是留下一个完不成的读写，这个等待就没有尽头——Windows 上 SFTP 那组测试就是这样卡死的。
    macOS / Linux 的实现是直接丢弃，本机发现不了。所以在关事件循环之前把漏掉的连接报出来并处理掉：
    既卡不死，也看得出是谁漏的。socket 还开着的漏关会让用例报错（ERROR）；只有 socket 已经关了、
    事件循环里残留一个取消不掉的底层操作的情况（实测来自 asyncssh 服务端收尾的偶发竞态，不是开着的
    连接）只记录不报错——它已经从登记表里拿掉，不会再卡住进程。
    """
    if _CHECK_LEAKS:
        _trace_proactor(getattr(asyncio.get_running_loop(), "_proactor", None))
    yield
    if not _CHECK_LEAKS:
        return
    loop = asyncio.get_running_loop()
    for _ in range(20):  # 已经排队的关闭动作要先跑几轮事件循环
        await asyncio.sleep(0)
    # 先把用例留下的后台任务取消掉（不管检查时干不干净）：它们在检查之后还会发起底层读写，
    # 关事件循环时 Windows 会无限等，整套测试就卡死。上一轮卡死时检查是干净的，问题就出在这里。
    leftovers = [task for task in asyncio.all_tasks(loop) if task is not asyncio.current_task()]
    for task in leftovers:
        task.cancel()
    if leftovers:
        await asyncio.gather(*leftovers, return_exceptions=True)
        for _ in range(20):
            await asyncio.sleep(0)
    pending = pending_reads(loop)
    leaked = [t for t in open_transports() if _socket_still_open(t)] if (pending or sys.platform != "win32") else []
    for transport in leaked:
        transport.abort()
    stuck, still_open = await _finish_pending_ops(loop)
    if not pending and not leaked and not stuck:
        return  # 干净，不用报
    lines = [f"没完成的读写：{item}" for item in pending] + [f"没关闭的传输：{describe_transport(t)}" for t in leaked]
    if stuck:
        lines.append(f"有 {stuck} 个读写取消后仍留在事件循环的登记表里（完成通知丢了），关事件循环时的兜底会清掉它们，进程不会卡死")
    if leftovers:
        names = sorted({getattr(task.get_coro(), "__qualname__", type(task.get_coro()).__name__) for task in leftovers})
        lines.append(f"取消了 {len(leftovers)} 个用例留下来的后台任务：{names}")
    report(request, f"[用例结束后没关干净] {request.node.nodeid}\n  " + "\n  ".join(lines))
    if leaked or still_open:
        pytest.fail("用例结束后留下了没关闭的网络连接（见上面 [用例结束后没关干净] 的输出）", pytrace=False)


def report(request: pytest.FixtureRequest, text: str) -> None:
    """绕过 pytest 的输出捕获，立刻写到终端。捕获模式下，用例通过时它收尾阶段的输出会被丢掉；
    要是用例留下的连接让进程卡在关闭事件循环那一步，连汇总都打印不出来。"""
    manager = request.config.pluginmanager.getplugin("capturemanager")
    if manager is None:
        sys.stderr.write(text + "\n")
        sys.stderr.flush()
        return
    with manager.global_and_fixture_disabled():
        sys.stderr.write(text + "\n")
        sys.stderr.flush()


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
