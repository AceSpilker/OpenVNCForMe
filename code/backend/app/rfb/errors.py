"""RFB 层的异常。service 层把它们映射成契约里的错误码。"""
from __future__ import annotations

from typing import Sequence


class RfbError(Exception):
    """所有 RFB / 网络错误的基类。"""


class ConnectionClosed(RfbError):
    """连接被对端关闭（握手阶段或会话中途）。"""


class HostUnreachable(RfbError):
    """主机不可达。reason: timeout | refused | dns | network。"""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason


class ProtocolError(RfbError):
    """对端发来的数据不符合 RFB 协议。"""


class UnsupportedVersion(RfbError):
    """服务器只支持 3.3 以下的协议版本。"""

    def __init__(self, version: tuple[int, int]) -> None:
        super().__init__(f"服务器使用了不受支持的 RFB 协议版本 {version[0]}.{version[1]}")
        self.version = version


class PasswordRequired(RfbError):
    """所选认证方式需要密码，但调用方没有提供。"""


class AuthFailed(RfbError):
    """服务器拒绝了认证。"""

    def __init__(self, message: str = "认证失败：用户名或密码不正确", reason: str = "") -> None:
        super().__init__(message)
        self.reason = reason


class UnsupportedSecurity(RfbError):
    """服务器提供的安全类型里没有本客户端能用的。"""

    def __init__(self, types: Sequence[int], message: str | None = None) -> None:
        super().__init__(message or "远程主机要求的认证方式不受支持")
        self.types = [int(t) for t in types]


class UntrustedCertificate(RfbError):
    """服务端证书未经用户确认。strict 模式下 strict=True，表示不允许放行。"""

    def __init__(
        self,
        fingerprint: str,
        subject: str,
        first_time: bool,
        *,
        strict: bool = False,
        detail: str = "",
    ) -> None:
        super().__init__("服务端证书未经确认")
        self.fingerprint = fingerprint
        self.subject = subject
        self.first_time = first_time
        self.strict = strict
        self.detail = detail


class CertificateChanged(RfbError):
    """服务端证书与已记录的指纹不一致（可能是在被冒充，必须让用户确认）。"""

    def __init__(self, fingerprint: str, previous: str, subject: str) -> None:
        super().__init__("服务端证书已变更")
        self.fingerprint = fingerprint
        self.previous = previous
        self.subject = subject
