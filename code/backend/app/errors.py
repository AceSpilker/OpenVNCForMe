"""贯穿各层的接口错误：携带 HTTP 状态码与契约里约定的错误码。"""
from __future__ import annotations

from typing import Any

from .rfb.errors import (
    AuthFailed,
    CertificateChanged,
    ConnectionClosed,
    HostUnreachable,
    PasswordRequired,
    ProtocolError,
    RfbError,
    UntrustedCertificate,
    UnsupportedSecurity,
    UnsupportedVersion,
)


class ApiError(Exception):
    """接口错误。extra 里的字段会原样放进响应的 detail。"""

    def __init__(self, status: int, code: str, message: str, **extra: Any) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.extra = extra

    def to_detail(self) -> dict[str, Any]:
        return {"code": self.code, "message": self.message, **self.extra}


def error_from_rfb(exc: BaseException) -> ApiError | None:
    """把 RFB / 网络 / SSH 异常转换成契约错误码；无法识别的返回 None（调用方继续抛出）。"""
    if isinstance(exc, ApiError):
        return exc
    # 延迟导入：避免 errors ↔ services 循环引用
    from .services.ssh import SshAuthError, SshError

    if isinstance(exc, HostUnreachable):
        return ApiError(502, "host_unreachable", str(exc), reason=exc.reason)
    if isinstance(exc, PasswordRequired):
        return ApiError(401, "password_required", "需要密码才能连接这台主机")
    if isinstance(exc, AuthFailed):
        return ApiError(401, "auth_failed", str(exc))
    if isinstance(exc, UntrustedCertificate):
        return ApiError(
            409,
            "untrusted_cert",
            str(exc),
            fingerprint=exc.fingerprint,
            subject=exc.subject,
            firstTime=exc.first_time,
            strict=exc.strict,
            # 证书校验没通过的原因（自签名、主机名不符等），界面原样展示给用户
            detail=exc.detail,
        )
    if isinstance(exc, CertificateChanged):
        return ApiError(
            409,
            "cert_changed",
            "服务端证书与之前信任的不一致",
            fingerprint=exc.fingerprint,
            previous=exc.previous,
            subject=exc.subject,
        )
    if isinstance(exc, UnsupportedSecurity):
        return ApiError(422, "unsupported_security", str(exc), types=exc.types)
    if isinstance(exc, SshAuthError):
        # 单独一个码：界面据此弹出「输入 SSH 密码」，而不是只给一个失败对话框
        return ApiError(401, "ssh_auth", str(exc))
    if isinstance(exc, SshError):
        return ApiError(502, "ssh_failed", str(exc))
    if isinstance(exc, UnsupportedVersion):
        return ApiError(502, "protocol_error", str(exc))
    if isinstance(exc, ProtocolError):
        return ApiError(502, "protocol_error", str(exc))
    if isinstance(exc, ConnectionClosed):
        return ApiError(502, "protocol_error", "连接被远程主机关闭")
    if isinstance(exc, TimeoutError):
        return ApiError(502, "host_unreachable", "连接超时", reason="timeout")
    if isinstance(exc, RfbError):  # 兜底
        return ApiError(502, "protocol_error", str(exc))
    return None
