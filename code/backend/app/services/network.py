"""网络探测：主机在线检测、连通性测试、局域网扫描（TCP + mDNS）、Wake-on-LAN。"""
from __future__ import annotations

import asyncio
import ipaddress
import re
import socket
import time
from typing import Any

from app.errors import ApiError
from app.rfb.errors import ConnectionClosed, HostUnreachable, ProtocolError
from app.rfb.transport import SshChannelTransport, open_tcp, readexactly
from .ssh import SshError, connect_ssh, open_forward, parse_hops

PROBE_TIMEOUT = 1.5
TEST_CONNECT_TIMEOUT = 8.0
TEST_BANNER_TIMEOUT = 4.0
SCAN_CONNECT_TIMEOUT = 0.8
SCAN_BANNER_TIMEOUT = 0.5
SCAN_CONCURRENCY = 256
SCAN_MAX_HOSTS = 1024
SCAN_MAX_PORTS = 32
SCAN_MAX_PROBES = 8192
MDNS_DURATION = 2.5
# 解析一台主机的地址和端口：第一次要等对方应答，实测有的机器要 3 秒多才回
MDNS_RESOLVE_TIMEOUT = 4000

BANNER = re.compile(rb"RFB (\d{3}).(\d{3})\n")
_PORT_RANGE = re.compile(r"(\d{1,5})(?:\s*-\s*(\d{1,5}))?")


# ---------------- 在线探测 ----------------


async def probe_hosts(connections: list[dict]) -> list[dict]:
    """并发 TCP 探测一批主机，返回在线状态与往返时间。"""
    semaphore = asyncio.Semaphore(64)

    async def one(connection: dict) -> dict:
        async with semaphore:
            rtt = await tcp_ping(connection["host"], connection["port"])
        return {"id": connection["id"], "online": rtt is not None, "rttMs": round(rtt, 1) if rtt is not None else None}

    return list(await asyncio.gather(*(one(c) for c in connections)))


async def tcp_ping(host: str, port: int, timeout: float = PROBE_TIMEOUT) -> float | None:
    """能建立 TCP 连接就返回往返毫秒数，失败返回 None。"""
    start = time.perf_counter()
    writer = None
    try:
        _, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout)
    except Exception:  # noqa: BLE001 - 任何失败都只意味着「不在线」
        return None
    finally:
        if writer is not None:
            _close_quietly(writer)
    return (time.perf_counter() - start) * 1000


def _close_quietly(writer: asyncio.StreamWriter) -> None:
    writer.close()


# ---------------- 连通性测试 ----------------


async def connect_test(request: dict, *, ssh_timeout: float = 10.0, known_hosts=None) -> dict[str, Any]:  # noqa: ANN001
    """测试能否连上 VNC 服务并读到协议头。给出 sshTunnel 时经跳板机测试。"""
    if not isinstance(request, dict):
        raise ApiError(422, "validation", "请求体必须是对象")
    host = str(request.get("host") or "").strip()
    try:
        port = int(request.get("port") or 5900)
    except (TypeError, ValueError) as exc:
        raise ApiError(422, "validation", "端口必须是整数") from exc
    if not host:
        raise ApiError(422, "validation", "主机地址不能为空")
    if not 1 <= port <= 65535:
        raise ApiError(422, "validation", "端口必须在 1 到 65535 之间")

    tunnel = None
    transport = None
    start = time.perf_counter()
    try:
        if request.get("sshTunnel"):
            hops = parse_hops(request.get("sshHost") or "", request.get("sshUser") or "", int(request.get("sshPort") or 22))
            tunnel = await connect_ssh(
                hops,
                password=request.get("sshPassword"),
                key_path=request.get("sshKeyPath") or "",
                timeout=ssh_timeout,
                known_hosts=known_hosts,
            )
            reader, writer = await open_forward(tunnel, host, port, ssh_timeout)
            transport = SshChannelTransport(reader, writer, tunnel)
        else:
            transport = await open_tcp(host, port, TEST_CONNECT_TIMEOUT)
        banner = await readexactly(transport, 12, timeout=TEST_BANNER_TIMEOUT)
        rtt = (time.perf_counter() - start) * 1000
        match = BANNER.match(banner)
        if not match:
            return {
                "ok": False,
                "rttMs": round(rtt),
                "reason": "protocol",
                "message": "端口可以连通，但对端不是 VNC 服务",
                "banner": None,
            }
        return {
            "ok": True,
            "rttMs": round(rtt),
            "reason": None,
            "message": "连接正常",
            "banner": f"RFB {int(match[1]):03d}.{int(match[2]):03d}",
        }
    except SshError as exc:
        return {"ok": False, "rttMs": None, "reason": "ssh", "message": str(exc), "banner": None}
    except HostUnreachable as exc:
        reason = exc.reason if exc.reason in ("timeout", "refused", "dns") else "refused"
        return {"ok": False, "rttMs": None, "reason": reason, "message": str(exc), "banner": None}
    except (TimeoutError, ConnectionClosed) as exc:
        return {
            "ok": False,
            "rttMs": None,
            "reason": "protocol",
            "message": "端口可以连通，但对方没有返回 VNC 协议头",
            "banner": None,
        }
    except (ProtocolError, OSError) as exc:
        return {"ok": False, "rttMs": None, "reason": "protocol", "message": str(exc), "banner": None}
    finally:
        if transport is not None:
            try:
                await transport.close()
            except Exception:  # noqa: BLE001
                pass
        if tunnel is not None:
            tunnel.close()


# ---------------- 局域网扫描 ----------------


def parse_ports(spec: str | None) -> list[int]:
    """端口列表："5900-5910, 5905" → [5900, ..., 5910, 5905]。"""
    ports: list[int] = []
    for part in re.split(r"[,\s，、]+", str(spec or "")):
        if not part:
            continue
        match = _PORT_RANGE.fullmatch(part)
        if not match:
            raise ApiError(422, "validation", f"端口格式不正确：{part}")
        low, high = int(match[1]), int(match[2] or match[1])
        if high < low:
            low, high = high, low
        if not 1 <= low <= 65535 or not 1 <= high <= 65535:
            raise ApiError(422, "validation", "端口必须在 1 到 65535 之间")
        ports.extend(range(low, high + 1))
    ports = sorted(set(ports))
    if len(ports) > SCAN_MAX_PORTS:
        raise ApiError(422, "validation", f"端口数量过多（最多 {SCAN_MAX_PORTS} 个）")
    return ports or [5900]


_RFC1918 = tuple(ipaddress.ip_network(cidr) for cidr in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
_NOT_LAN = tuple(ipaddress.ip_network(cidr) for cidr in ("198.18.0.0/15", "100.64.0.0/10", "169.254.0.0/16"))


def _outbound_ip(target: str) -> str | None:
    """默认路由去往 target 时的出口地址（UDP socket 的 connect 不发包）。"""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect((target, 53))
        return sock.getsockname()[0]
    except OSError:
        return None
    finally:
        sock.close()


def local_cidr() -> str:
    """本机所在的 /24 网段。

    优先取 RFC 1918 私有地址；装了代理软件（TUN 虚拟网卡，常用 198.18.0.0/15 假地址）时，
    默认路由的出口不是真正的局域网，所以要多看几个来源。
    """
    candidates: list[str] = []
    for target in ("223.5.5.5", "114.114.114.114", "8.8.8.8"):
        ip = _outbound_ip(target)
        if ip:
            candidates.append(ip)
    candidates += local_ipv4_addresses()
    usable = [ip for ip in candidates if not any(ipaddress.ip_address(ip) in net for net in _NOT_LAN)]
    for ip in usable:
        address = ipaddress.ip_address(ip)
        if any(address in net for net in _RFC1918):
            return f"{ip.rsplit('.', 1)[0]}.0/24"
    if usable:
        return f"{usable[0].rsplit('.', 1)[0]}.0/24"
    return "127.0.0.0/24"


def local_ipv4_addresses() -> list[str]:
    """本机所有非回环的 IPv4 地址。

    直接枚举网卡，不按主机名做域名解析：解析在 DNS 不响应的网络里要等好几秒（云主机、公司内网、连着 VPN 时都可能），
    而后端是单线程的，等的时候所有远程画面都会冻住。枚举不到时还有「默认路由的出口地址」兜底。
    """
    ips: set[str] = set()
    try:
        import ifaddr  # zeroconf 的依赖，随它一起装；只是读系统里的网卡列表，不发任何包

        for adapter in ifaddr.get_adapters(include_unconfigured=True):
            for item in adapter.ips:
                address = getattr(item, "ip", item)  # 没配地址的网卡给的是空字符串
                if getattr(item, "is_IPv4", False) and isinstance(address, str):
                    ips.add(address)
    except Exception:  # noqa: BLE001 - 个别环境枚举不了，下面还有出口地址
        pass
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("223.5.5.5", 53))
        ips.add(sock.getsockname()[0])
    except OSError:
        pass
    finally:
        sock.close()
    valid = []
    for ip in ips:
        try:
            address = ipaddress.ip_address(ip)
        except ValueError:
            continue
        if address.version == 4 and not address.is_loopback:
            valid.append(ip)
    return sorted(valid)


async def lan_scan(request: dict) -> list[dict]:
    """扫描网段里开放 VNC 端口的主机：TCP 连接后读协议头确认，避免把别的服务算进来。"""
    if not isinstance(request, dict):
        raise ApiError(422, "validation", "请求体必须是对象")
    cidr = str(request.get("cidr") or "auto").strip()
    try:
        # 枚举网卡交给线程去做：这是读系统信息的调用，不该占着事件循环（一占，正在传的远程画面就停了）
        network = ipaddress.ip_network((await asyncio.to_thread(local_cidr)) if cidr in ("", "auto") else cidr, strict=False)
    except ValueError as exc:
        raise ApiError(422, "validation", f"网段格式不正确：{cidr}") from exc
    if network.version != 4:
        raise ApiError(422, "validation", "目前只支持扫描 IPv4 网段")
    if network.num_addresses > SCAN_MAX_HOSTS + 2:
        raise ApiError(422, "validation", f"扫描范围过大，最多支持 /22（{SCAN_MAX_HOSTS} 个地址）")
    hosts = [str(host) for host in network.hosts()][:SCAN_MAX_HOSTS]
    ports = parse_ports(request.get("ports"))
    if len(hosts) * len(ports) > SCAN_MAX_PROBES:
        raise ApiError(422, "validation", "主机与端口的组合过多，请缩小范围")

    semaphore = asyncio.Semaphore(SCAN_CONCURRENCY)
    found: list[dict] = []

    async def probe(host: str, port: int) -> None:
        async with semaphore:
            writer = None
            try:
                reader, writer = await asyncio.wait_for(
                    asyncio.open_connection(host, port), SCAN_CONNECT_TIMEOUT
                )
                banner = await asyncio.wait_for(reader.readexactly(12), SCAN_BANNER_TIMEOUT)
            except Exception:  # noqa: BLE001 - 连不上或读不到协议头都说明不是目标
                return
            finally:
                if writer is not None:
                    _close_quietly(writer)
            if BANNER.match(banner):
                found.append({"host": host, "port": port, "name": "", "source": "tcp"})

    mdns_task = asyncio.create_task(mdns_scan(MDNS_DURATION)) if request.get("mdns") else None
    await asyncio.gather(*(probe(host, port) for host in hosts for port in ports))
    discovered = await mdns_task if mdns_task is not None else []

    by_address = {(entry["host"], entry["port"]): entry for entry in found}
    for entry in discovered:  # mDNS 的结果带主机名，合并时优先采用
        by_address[(entry["host"], entry["port"])] = entry
    results = list(by_address.values())
    return sorted(results, key=lambda e: (tuple(int(part) for part in e["host"].split(".")), e["port"]))


def mdns_available() -> bool:
    try:
        import zeroconf.asyncio  # noqa: F401

        return True
    except Exception:  # noqa: BLE001
        return False


def _mdns_service_handler(queue: asyncio.Queue):  # noqa: ANN001 - 返回给 zeroconf 的回调
    """mDNS 服务事件的回调：把广播了服务的主机名放进队列，等调用方逐个解析。

    zeroconf 调用这个回调时一律用关键字参数，参数名必须是 zeroconf / service_type / name / state_change；
    名字对不上它会直接抛 TypeError，而异常被事件循环吞掉，看起来就像「局域网里没有设备」。
    """

    def on_service(zeroconf, service_type: str, name: str, state_change=None) -> None:  # noqa: ANN001, ARG001
        from zeroconf import ServiceStateChange

        if state_change is ServiceStateChange.Removed:
            return  # 服务下线了，不用再去解析
        queue.put_nowait(name)

    return on_service


async def mdns_scan(duration: float = MDNS_DURATION) -> list[dict]:
    """用 mDNS 找出局域网里广播了 _rfb._tcp 的主机。失败只返回空列表（组播在不少网络里不可用）。

    duration 是浏览服务广播的时间；浏览完再并发解析每台主机的地址和端口，解析各有自己的超时
    （第一次解析要等对方应答，常常比浏览本身还慢）。
    """
    if not mdns_available():
        return []
    from zeroconf.asyncio import AsyncServiceBrowser, AsyncServiceInfo, AsyncZeroconf

    found: dict[tuple[str, int], dict] = {}
    queue: asyncio.Queue = asyncio.Queue()
    service_type = "_rfb._tcp.local."

    async def resolve(zeroconf, name: str) -> None:
        service = AsyncServiceInfo(service_type, name)
        try:
            # async_request 只返回「解析成功没有」；地址、端口、文本记录要从 service 对象上取
            resolved = await service.async_request(zeroconf, timeout=MDNS_RESOLVE_TIMEOUT)
        except Exception:  # noqa: BLE001 - 这一台解析不了不影响别的
            return
        if not resolved:
            return
        label = _decode_name(service, name)
        port = int(service.port or 5900)
        for raw in service.addresses or []:
            if len(raw) != 4:
                continue  # 只保留 IPv4
            host = socket.inet_ntoa(raw)
            found.setdefault((host, port), {"host": host, "port": port, "name": label, "source": "mdns"})

    try:
        async with AsyncZeroconf() as zc:
            browser = AsyncServiceBrowser(zc.zeroconf, service_type, handlers=[_mdns_service_handler(queue)])
            loop = asyncio.get_running_loop()
            deadline = loop.time() + duration
            names: list[str] = []
            while True:
                remaining = deadline - loop.time()
                if remaining <= 0:
                    break
                try:
                    names.append(await asyncio.wait_for(queue.get(), timeout=remaining))
                except asyncio.TimeoutError:
                    break
            await asyncio.gather(*(resolve(zc.zeroconf, name) for name in dict.fromkeys(names)))
            await browser.async_cancel()
    except Exception:  # noqa: BLE001 - mDNS 不可用时静默降级
        return []
    return list(found.values())


def _decode_name(info: Any, service_name: str) -> str:
    """mDNS 服务名形如「客厅的 Mac._rfb._tcp.local.」，取前面的可读部分。"""
    try:
        properties = info.properties or {}
        host_name = properties.get("name")
        if isinstance(host_name, bytes) and host_name:
            return host_name.decode("utf-8", "replace")
        return service_name.split("._rfb")[0] or service_name
    except Exception:  # noqa: BLE001
        return service_name


# ---------------- Wake-on-LAN ----------------

_MAC = re.compile(r"^[0-9A-F]{2}([:\- ]?[0-9A-F]{2}){5}$")


def build_magic_packet(mac: str) -> bytes:
    hardware = bytes.fromhex(mac.replace(":", "").replace("-", "").replace(" ", ""))
    return b"\xff" * 6 + hardware * 16


async def wake_on_lan(request: dict) -> dict[str, Any]:
    """发送 Wake-on-LAN 魔术包。向广播地址和本机每块网卡的定向广播地址各发几次。"""
    if not isinstance(request, dict):
        raise ApiError(422, "validation", "请求体必须是对象")
    mac = str(request.get("mac") or "").strip().replace("-", ":").replace(" ", ":").upper()
    if not _MAC.match(mac):
        raise ApiError(422, "validation", "MAC 地址格式不正确，例如 AA:BB:CC:DD:EE:FF")
    try:
        port = int(request.get("port") or 9)
    except (TypeError, ValueError) as exc:
        raise ApiError(422, "validation", "端口必须是整数") from exc
    if not 1 <= port <= 65535:
        raise ApiError(422, "validation", "端口必须在 1 到 65535 之间")
    broadcast = request.get("broadcast")
    if broadcast:
        try:
            # 指定了地址就只发往这一个地址（例如跨网段唤醒时由路由器转发），不再向整个网段广播
            targets = {str(ipaddress.ip_address(str(broadcast)))}
        except ValueError as exc:
            raise ApiError(422, "validation", "广播地址格式不正确") from exc
    else:
        targets = {"255.255.255.255"}
        # 和上面一样：枚举网卡放到线程里，不占事件循环
        for ip in await asyncio.to_thread(local_ipv4_addresses):
            targets.add(f"{ip.rsplit('.', 1)[0]}.255")

    packet = build_magic_packet(mac)
    sent = await asyncio.to_thread(_send_magic, packet, sorted(targets), port)
    return {"ok": True, "sent": sent}


def _send_magic(packet: bytes, targets: list[str], port: int) -> int:
    sent = 0
    for target in targets:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        sock.settimeout(0.5)
        try:
            for _ in range(3):
                sock.sendto(packet, (target, port))
                sent += 1
        except OSError:
            continue
        finally:
            sock.close()
    return sent


__all__ = [
    "build_magic_packet",
    "connect_test",
    "lan_scan",
    "local_cidr",
    "local_ipv4_addresses",
    "mdns_available",
    "parse_ports",
    "probe_hosts",
    "tcp_ping",
    "wake_on_lan",
]
