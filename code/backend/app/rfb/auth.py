"""安全握手：None / VNC 口令 / Tight / VeNCrypt（Plain、匿名 TLS、X509）/ ARD(DH)。

选择规则与 TigerVNC 一致：在服务器给出的安全类型里，按服务器的顺序挑第一个客户端愿意用的。
认证完成后返回继续使用的字节流（启用 TLS 后是 TlsTransport）。
"""
from __future__ import annotations

import hashlib
import ipaddress
import re
import secrets
import ssl
import struct
from collections.abc import Sequence
from dataclasses import dataclass

from .const import (
    AUTH_MODE_LABELS,
    AUTH_MODE_SUBTYPES,
    AUTH_MODE_TYPES,
    SEC_DH,
    SEC_NONE,
    SEC_RESULT_FAILED,
    SEC_RESULT_OK,
    SEC_RESULT_TOO_MANY,
    SECURITY_LABELS,
    SEC_TIGHT,
    SEC_VENCRYPT,
    SEC_VNC_AUTH,
    SUB_TLS_PLAIN,
    SUB_TLS_VNC,
    SUB_X509_PLAIN,
    SUB_X509_VNC,
    TLS_SUBTYPES,
    X509_SUBTYPES,
)
from .des import vnc_response
from .errors import (
    AuthFailed,
    CertificateChanged,
    HostUnreachable,
    PasswordRequired,
    ProtocolError,
    UntrustedCertificate,
    UnsupportedSecurity,
)
from .transport import Transport, TlsTransport, anon_tls_context, cert_tls_context, readexactly

MAX_REASON_LENGTH = 8192
_MAX_CAPS = 256


@dataclass
class AuthOptions:
    """一次连接的认证参数。password / username 为 None 表示调用方没有提供。"""

    mode: str
    password: str | None = None
    username: str | None = None
    # 证书策略：warn = 首次连接询问（信任后记住指纹）；strict = 只接受系统信任的证书链
    cert_policy: str = "warn"
    trusted_fingerprint: str = ""
    # 用户在证书弹窗里点了「信任」
    allow_trust: bool = False
    server_hostname: str = ""


@dataclass
class AuthResult:
    transport: Transport
    security_type: int
    subtype: int = 0
    encrypted: bool = False
    # 本次被用户确认、需要写回连接记录的证书指纹；空串表示不需要
    fingerprint_to_trust: str = ""
    certificate_fingerprint: str = ""


async def negotiate_security(t: Transport, version: tuple[int, int], options: AuthOptions) -> AuthResult:
    """完成 RFB 安全握手（含 SecurityResult）。"""
    wanted = AUTH_MODE_TYPES.get(options.mode)
    if not wanted:
        raise ProtocolError(f"未知认证方式：{options.mode}")

    if version < (3, 7):
        # 3.3：服务器直接指定安全类型，客户端没有选择权
        (sec_type,) = struct.unpack(">I", await readexactly(t, 4))
        if sec_type == 0:
            raise AuthFailed(await _read_reason(t) or "服务器拒绝了连接", reason="server-refused")
        if sec_type not in wanted:
            raise _unsupported([sec_type], options.mode)
    else:
        count = (await readexactly(t, 1))[0]
        if count == 0:
            raise AuthFailed(await _read_reason(t) or "服务器拒绝了连接", reason="server-refused")
        types = list(await readexactly(t, count))
        sec_type = next((s for s in types if s in wanted), None)
        if sec_type is None:
            raise _unsupported(types, options.mode)
        await t.write(bytes([sec_type]))

    result = AuthResult(transport=t, security_type=sec_type)

    if sec_type == SEC_NONE:
        pass
    elif sec_type == SEC_VNC_AUTH:
        await _vnc_auth(t, options.password)
    elif sec_type == SEC_TIGHT:
        await _tight_auth(t, options.password)
    elif sec_type == SEC_VENCRYPT:
        await _vencrypt(t, options, result)
    elif sec_type == SEC_DH:
        await _ard_auth(t, options.username, options.password)
    else:  # pragma: no cover - 前面已按白名单筛选
        raise _unsupported([sec_type], options.mode)

    # 认证过程中传输层可能已被 TLS 替换，后面的读写必须用新的
    t = result.transport
    await _security_result(t, version, sec_type)
    t.read_timeout = None  # 握手完成：空闲的桌面可能长时间没有数据
    return result


def _unsupported(types: Sequence[int], mode: str) -> UnsupportedSecurity:
    """说明服务端提供了什么、连接里设的是什么，用户才知道该改成哪一种。"""
    offered = "、".join(SECURITY_LABELS.get(t, f"编号 {t}") for t in types) or "空"
    return UnsupportedSecurity(types, f"远程主机提供的认证方式：{offered}；连接里设置的是「{AUTH_MODE_LABELS.get(mode, mode)}」，两者对不上")


# -------------------------------- 基础认证 --------------------------------


async def _read_reason(t: Transport) -> str:
    """读取失败原因字符串（长度 u32 + UTF-8 文本）。读不到就返回空串。"""
    try:
        (length,) = struct.unpack(">I", await readexactly(t, 4))
        if length == 0 or length > MAX_REASON_LENGTH:
            return ""
        return (await readexactly(t, length)).decode("utf-8", "replace").strip()
    except Exception:  # noqa: BLE001 - 取原因失败不影响主错误
        return ""


async def _security_result(t: Transport, version: tuple[int, int], sec_type: int) -> None:
    """读取 SecurityResult。

    3.8 一律发送；3.3 / 3.7 只有不带认证（None）时才不发。认证完成后由客户端先发 ClientInit，
    所以这里不能靠「多读几字节看看是不是 ServerInit」来兜底。
    """
    if version < (3, 8) and sec_type == SEC_NONE:
        return
    (value,) = struct.unpack(">I", await readexactly(t, 4))
    if value == SEC_RESULT_OK:
        return
    if value not in (SEC_RESULT_FAILED, SEC_RESULT_TOO_MANY):
        raise ProtocolError(f"未知的认证结果：{value}")
    reason = await _read_reason(t) if version >= (3, 8) else ""
    if value == SEC_RESULT_TOO_MANY:
        raise AuthFailed("认证失败次数过多，服务器暂时拒绝连接", reason="too-many")
    raise AuthFailed(reason or "认证失败：用户名或密码不正确", reason="rejected")


async def _vnc_auth(t: Transport, password: str | None) -> None:
    challenge = await readexactly(t, 16)
    if password is None:
        raise PasswordRequired()
    await t.write(vnc_response(password, challenge))


async def _plain_auth(t: Transport, username: str | None, password: str | None) -> None:
    user = (username or "").encode("utf-8")
    secret = (password or "").encode("utf-8")
    if password is None:
        raise PasswordRequired()
    await t.write(struct.pack(">II", len(user), len(secret)) + user + secret)


async def _tight_auth(t: Transport, password: str | None) -> None:
    """Tight 安全类型（16）：先协商隧道（只支持 NOTUNNEL），再协商子认证。"""
    (tunnels,) = struct.unpack(">I", await readexactly(t, 4))
    if tunnels > _MAX_CAPS:
        raise ProtocolError("Tight 隧道数量异常")
    caps = await readexactly(t, tunnels * 16)
    if tunnels:
        entries = [caps[i * 16 : (i + 1) * 16] for i in range(tunnels)]
        no_tunnel = struct.pack(">I", 0) + b"TGHT" + b"NOTUNNEL"
        supported = no_tunnel in entries
        if not supported:
            # 西门子触摸屏的 VNC 服务端支持 NOTUNNEL 却忘了声明，用它的私有隧道类型识别
            siemens = (struct.pack(">I", 1) + b"SICR" + b"SCHANNEL") in entries
            if not siemens:
                raise ProtocolError("服务器要求的 Tight 隧道类型不受支持")
        await t.write(struct.pack(">I", 0))

    (count,) = struct.unpack(">I", await readexactly(t, 4))
    if count > _MAX_CAPS:
        raise ProtocolError("Tight 子认证数量异常")
    if count == 0:  # 空列表表示「无需认证」，随后直接是 SecurityResult
        return
    caps = await readexactly(t, count * 16)
    offered = {caps[i * 16 + 4 : (i + 1) * 16]: struct.unpack_from(">I", caps, i * 16)[0] for i in range(count)}
    if b"STDVVNCAUTH_" in offered:
        await t.write(struct.pack(">I", offered[b"STDVVNCAUTH_"]))
        await _vnc_auth(t, password)
    elif b"STDVNOAUTH__" in offered:
        await t.write(struct.pack(">I", offered[b"STDVNOAUTH__"]))
    elif b"TGHTULGNAUTH" in offered:
        await t.write(struct.pack(">I", offered[b"TGHTULGNAUTH"]))
    else:
        raise ProtocolError("服务器提供的 Tight 子认证方式不受支持")


# -------------------------------- VeNCrypt --------------------------------


async def _vencrypt(t: Transport, options: AuthOptions, result: AuthResult) -> None:
    major, minor = await readexactly(t, 2)
    if (major, minor) < (0, 2):
        await t.write(b"\x00\x00")  # 告知服务器我们不支持它的版本
        raise ProtocolError(f"服务器的 VeNCrypt 版本 {major}.{minor} 过低")
    await t.write(b"\x00\x02")
    ack = (await readexactly(t, 1))[0]
    if ack != 0:
        raise ProtocolError(f"服务器拒绝了 VeNCrypt 0.2（错误码 {ack}）")
    count = (await readexactly(t, 1))[0]
    if count == 0:
        raise ProtocolError("服务器没有提供任何 VeNCrypt 子类型")
    subtypes = [struct.unpack(">I", await readexactly(t, 4))[0] for _ in range(count)]
    wanted = AUTH_MODE_SUBTYPES.get(options.mode, ())
    subtype = next((s for s in subtypes if s in wanted), None)
    if subtype is None:
        raise _unsupported(subtypes, options.mode)
    await t.write(struct.pack(">I", subtype))
    result.subtype = subtype

    if subtype not in TLS_SUBTYPES:
        # Plain（256）或裸 VNC 认证：不加密，直接做内层认证
        if subtype == SEC_VNC_AUTH:
            await _vnc_auth(t, options.password)
        elif subtype == 256:
            await _plain_auth(t, options.username, options.password)
        return

    # TLS 子类型：服务器先回一字节确认，然后开始 TLS 握手
    ack = (await readexactly(t, 1))[0]
    if ack == 0:
        raise ProtocolError("服务器无法启动 TLS 会话")
    use_cert = subtype in X509_SUBTYPES
    context = cert_tls_context() if use_cert else anon_tls_context()
    hostname = _sni_hostname(options.server_hostname) if use_cert else None
    tls = TlsTransport(t, context, server_hostname=hostname)
    try:
        await tls.handshake()
    except (HostUnreachable, ProtocolError):
        await tls.close()
        raise
    result.transport = tls
    result.encrypted = True

    if use_cert:
        result.certificate_fingerprint, result.fingerprint_to_trust = _check_certificate(tls, options)

    if subtype in (SUB_TLS_VNC, SUB_X509_VNC):
        await _vnc_auth(tls, options.password)
    elif subtype in (SUB_TLS_PLAIN, SUB_X509_PLAIN):
        await _plain_auth(tls, options.username, options.password)


def _sni_hostname(host: str) -> str | None:
    """只有 DNS 主机名才发 SNI；IP 字面量或不规则的名称不发（有些服务器会因此拒绝）。"""
    if host and re.fullmatch(r"[A-Za-z0-9.\-]+", host) and not re.fullmatch(r"[\d.]+", host):
        return host
    return None


# -------------------------------- 证书 --------------------------------


def certificate_fingerprint(der: bytes) -> str:
    """证书的 SHA-256 指纹，形如 AB:CD:...（32 组，大写）。"""
    return ":".join(f"{byte:02X}" for byte in hashlib.sha256(der).digest())


def certificate_subject(der: bytes) -> str:
    try:
        from cryptography import x509

        return x509.load_der_x509_certificate(der).subject.rfc4514_string()
    except Exception:  # noqa: BLE001
        return ""


def _system_roots() -> list[bytes]:
    """系统信任的根证书（DER）；另加载 certifi 自带的根证书，打包后在没有系统证书库的环境也能用。"""
    context = ssl.create_default_context()
    try:
        import certifi

        context.load_verify_locations(cafile=certifi.where())
    except Exception:  # noqa: BLE001 - 没有 certifi 就只用系统证书
        pass
    try:
        return list(context.get_ca_certs(binary_form=True))
    except Exception:  # noqa: BLE001
        return []


def verify_certificate_chain(der: bytes, hostname: str) -> tuple[bool, str]:
    """用根证书校验服务端证书链与主机名。返回 (是否通过, 失败说明)。"""
    try:
        from cryptography import x509
        from cryptography.x509.verification import DNSName, IPAddress, PolicyBuilder, Store

        leaf = x509.load_der_x509_certificate(der)
        store = Store([x509.load_der_x509_certificate(c) for c in _system_roots()])
        try:
            name = IPAddress(ipaddress.ip_address(hostname))
        except ValueError:
            name = DNSName(hostname)
        PolicyBuilder().store(store).build_server_verifier(name).verify(leaf, [])
        return True, ""
    except Exception as exc:  # noqa: BLE001 - 任何校验异常都视为不通过
        return False, str(exc)


def _check_certificate(tls: "Transport", options: AuthOptions) -> tuple[str, str]:
    """按证书策略核对服务端证书，返回 (实际指纹, 需要写回连接的指纹)。不通过时抛异常。"""
    der = getattr(tls, "peer_certificate", None)
    if not der:
        raise ProtocolError("服务器没有提供 X.509 证书")
    fingerprint = certificate_fingerprint(der)
    subject = certificate_subject(der)

    verified, detail = verify_certificate_chain(der, options.server_hostname)
    if verified:
        return fingerprint, ""

    if options.cert_policy == "strict":
        raise UntrustedCertificate(fingerprint, subject, first_time=not options.trusted_fingerprint, strict=True, detail=detail)

    if options.trusted_fingerprint and options.trusted_fingerprint == fingerprint:
        return fingerprint, ""
    if options.allow_trust:
        return fingerprint, fingerprint
    if options.trusted_fingerprint:
        raise CertificateChanged(fingerprint, options.trusted_fingerprint, subject)
    raise UntrustedCertificate(fingerprint, subject, first_time=True, detail=detail)


# -------------------------------- ARD（DH） --------------------------------


async def _ard_auth(t: Transport, username: str | None, password: str | None) -> None:
    """Apple Remote Desktop 的 DH 认证（安全类型 30）。

    服务器给出 DH 的生成元、模数和它的公钥；客户端算出共享密钥后，
    用 MD5(共享密钥) 作为 AES-128 的密钥，加密 128 字节的凭据块
    （用户名在前 64 字节、密码在后 64 字节，各自以 0 结尾，其余位置是随机数）。
    发送顺序是先密文、后客户端公钥。
    """
    if password is None:
        raise PasswordRequired()
    generator, key_length = struct.unpack(">HH", await readexactly(t, 4))
    if not 128 <= key_length <= 1024:
        raise ProtocolError("服务器给出的 Diffie-Hellman 参数长度异常")
    raw = await readexactly(t, key_length * 2)
    modulus = int.from_bytes(raw[:key_length], "big")
    server_public = int.from_bytes(raw[key_length:], "big")
    if modulus <= 2 or generator == 0:
        raise ProtocolError("服务器给出的 Diffie-Hellman 参数无效")

    private = secrets.randbits(key_length * 8)
    shared = pow(server_public, private, modulus)
    client_public = pow(generator, private, modulus)
    key = hashlib.new("md5", shared.to_bytes(key_length, "big"), usedforsecurity=False).digest()

    credentials = bytearray(secrets.token_bytes(128))
    _place(credentials, 0, (username or "").encode("utf-8"))
    _place(credentials, 64, password.encode("utf-8"))
    try:
        from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

        encryptor = Cipher(algorithms.AES(key), modes.ECB()).encryptor()
        ciphertext = encryptor.update(bytes(credentials)) + encryptor.finalize()
    except Exception as exc:  # noqa: BLE001
        raise ProtocolError(f"AES 加密失败：{exc}") from exc
    await t.write(ciphertext + client_public.to_bytes(key_length, "big"))


def _place(buffer: bytearray, offset: int, raw: bytes) -> None:
    """把字符串放进 64 字节的槽位，超长时在 UTF-8 字符边界上截断，并以 0 结尾。"""
    if len(raw) > 63:
        raw = raw[:63]
        while raw and (raw[-1] & 0xC0) == 0x80:  # 回退到 UTF-8 多字节序列的开头
            raw = raw[:-1]
    buffer[offset : offset + len(raw)] = raw
    buffer[offset + len(raw)] = 0

