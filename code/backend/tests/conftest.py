"""测试夹具：自签名证书、隔离的数据目录。"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest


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
