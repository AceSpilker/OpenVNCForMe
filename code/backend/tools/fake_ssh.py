"""可脚本化的 SSH 跳板机（仅测试用）。

真实监听 TCP，提供：
  - 密码认证与公钥认证（--no-password 关掉密码认证，用来确认私钥真的能登录）
  - direct-tcpip 端口转发（VNC 隧道 / 连接测试用），只允许转发到白名单里的主机
  - SFTP 文件服务（根目录 --root）

用法（端口、账号、目录都可以指定，默认只监听本机）：
    python -m tools.fake_ssh --port 2222 --user tester --password sftp-pass --root <目录> --allow 127.0.0.1

启动时在 --keys-dir 下生成一对测试密钥（id_ed25519 / id_ed25519.pub），公钥自动进入授权列表，
私钥文件可以填到连接的「SSH 私钥」里验证私钥认证。同一把私钥还会另存一份带口令的
（id_ed25519_encrypted，OpenSSH 格式，口令 key-pass），用来验证带口令的私钥。
就绪后在 stdout 打印一行 JSON：
    {"type": "ready", "port": <端口>, "key": "<私钥路径>", "hostKey": "<主机密钥路径>",
     "keyEnc": "<带口令的私钥路径，导不出时为 null>", "keyPassphrase": "key-pass"}
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import warnings
from dataclasses import dataclass, field
from pathlib import Path

# asyncssh 依赖的 cryptography 会打印弃用警告，与功能无关；必须在导入它之前屏蔽
try:
    from cryptography.utils import CryptographyDeprecationWarning

    warnings.filterwarnings("ignore", category=CryptographyDeprecationWarning)
except Exception:  # noqa: BLE001 - 没装 cryptography 时无需处理
    pass

import asyncssh  # noqa: E402

#: 测试用带口令私钥的口令。只给测试用，没有保密意义
ENCRYPTED_KEY_PASSPHRASE = "key-pass"

SEED_FILES = {
    "welcome.txt": "OpenVNCForMe 测试用跳板机\n",
    "资料/运维手册.txt": "这是一份中文文件名的文档，用来验证 SFTP 的 UTF-8 路径。\n",
}


@dataclass
class JumpOptions:
    user: str
    password: str | None  # None = 不开密码认证，只收公钥
    allow: set[str] = field(default_factory=set)
    authorized: set[bytes] = field(default_factory=set)


class JumpServer(asyncssh.SSHServer):
    """只做认证与转发，不开 shell。"""

    def __init__(self, options: JumpOptions) -> None:
        self.options = options

    def begin_auth(self, username: str) -> bool:  # noqa: ARG002
        return True

    def password_auth_supported(self) -> bool:
        return self.options.password is not None

    def validate_password(self, username: str, password: str) -> bool:
        ok = self.options.password is not None and username == self.options.user and password == self.options.password
        _emit("password-auth", user=username, ok=ok)
        return ok

    def public_key_auth_supported(self) -> bool:
        return True

    def validate_public_key(self, username: str, key) -> bool:  # noqa: ANN001 - asyncssh.SSHKey
        ok = username == self.options.user and key.export_public_key("openssh") in self.options.authorized
        _emit("public-key-auth", user=username, ok=ok)
        return ok

    def session_requested(self) -> bool:
        return False

    def connection_requested(self, dest_host, dest_port, orig_host, orig_port) -> bool:  # noqa: ANN001
        # 注意必须是普通方法：asyncssh 把返回值当「会话或会话的协程」用，返回 True 表示按标准端口转发；
        # 写成 async def 它就会去 await 这个协程，拿到 True 之后当成协议对象，转发直接断掉
        if dest_host not in self.options.allow:
            _emit("forward-denied", host=dest_host, port=dest_port)
            raise asyncssh.ChannelOpenError(asyncssh.OPEN_ADMINISTRATIVELY_PROHIBITED, "转发目标不在白名单内")
        _emit("forward", host=dest_host, port=dest_port)
        return True


class SftpServer(asyncssh.SFTPServer):
    """把客户端看到的路径限制在根目录内：对客户端来说根目录就是「/」（和做了 chroot 的跳板机一样）。"""

    def __init__(self, chan, root: Path) -> None:  # noqa: ANN001 - asyncssh.SSHServerChannel
        super().__init__(chan)
        self.root = root

    @staticmethod
    def _virtual(path) -> str:  # noqa: ANN001 - bytes 或 SFTPName
        """客户端给的路径 → 以 / 开头的虚拟绝对路径：.. 会被折掉，逃不出根目录。"""
        raw = path if isinstance(path, bytes) else path.filename
        # normpath 对开头的两个斜杠会原样保留（POSIX 允许 Implementation-defined 的 //），所以先去掉再补一个
        return "/" + os.path.normpath("/" + raw.decode("utf-8", "surrogateescape")).lstrip("/")

    def map_path(self, path) -> bytes:  # noqa: ANN001
        return os.fsencode(str(self.root / self._virtual(path).lstrip("/")))

    def realpath(self, path) -> bytes:  # noqa: ANN001
        # 客户端会拿 realpath 的结果拼后续路径，所以必须回到虚拟路径，不能把本机的真实路径漏出去
        # （否则 /var → /private/var 这类符号链接会让之后的路径全部对不上）
        return os.fsencode(self._virtual(path))


def _emit(kind: str, **data) -> None:
    print(json.dumps({"type": kind, **data}, ensure_ascii=False), flush=True)


def _seed(root: Path) -> None:
    for rel, text in SEED_FILES.items():
        target = root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        if not target.exists():
            target.write_text(text, encoding="utf-8")


async def serve(args: argparse.Namespace) -> None:
    import asyncssh as ssh

    root = Path(args.root).resolve()
    root.mkdir(parents=True, exist_ok=True)
    _seed(root)

    keys_dir = Path(args.keys_dir).resolve() if args.keys_dir else root.parent / f"{root.name}-keys"
    keys_dir.mkdir(parents=True, exist_ok=True)
    key_path = keys_dir / "id_ed25519"
    if key_path.exists():
        client_key = ssh.read_private_key(str(key_path))
    else:
        client_key = ssh.generate_private_key("ssh-ed25519")
        key_path.write_bytes(client_key.export_private_key("openssh"))
        os.chmod(key_path, 0o600)
        (keys_dir / "id_ed25519.pub").write_bytes(client_key.export_public_key("openssh") + b"\n")

    # 同一把私钥的带口令版本：和 ssh-keygen 默认生成的格式一样，公钥不变
    encrypted_key_path = None
    try:
        encrypted_key_path = keys_dir / "id_ed25519_encrypted"
        encrypted_key_path.write_bytes(client_key.export_private_key("openssh", passphrase=ENCRYPTED_KEY_PASSPHRASE))
        os.chmod(encrypted_key_path, 0o600)
    except ssh.KeyExportError:  # 环境里没有 bcrypt 时导不出带口令的 OpenSSH 私钥
        encrypted_key_path = None

    host_key_path = Path(args.host_key).resolve() if args.host_key else keys_dir / "host_key"
    if host_key_path.exists():
        host_key = ssh.read_private_key(str(host_key_path))
    else:
        host_key = ssh.generate_private_key("ssh-ed25519")
        host_key_path.parent.mkdir(parents=True, exist_ok=True)
        host_key_path.write_bytes(host_key.export_private_key("openssh"))
        os.chmod(host_key_path, 0o600)

    options = JumpOptions(
        user=args.user,
        password=None if args.no_password else args.password,
        allow={h.strip() for h in args.allow.split(",") if h.strip()},
        authorized={client_key.export_public_key("openssh")},
    )
    listener = await ssh.listen(
        args.host,
        args.port,
        server_factory=lambda: JumpServer(options),
        server_host_keys=[host_key],
        sftp_factory=lambda chan: SftpServer(chan, root),
    )
    _emit(
        "ready",
        port=listener.get_port(),
        key=str(key_path),
        hostKey=str(host_key_path),
        root=str(root),
        user=args.user,
        keyEnc=str(encrypted_key_path) if encrypted_key_path else None,
        keyPassphrase=ENCRYPTED_KEY_PASSPHRASE,
    )
    await listener.wait_closed()


def main() -> None:
    parser = argparse.ArgumentParser(description="测试用 SSH 跳板机（认证 / 端口转发 / SFTP）")
    parser.add_argument("--host", default="127.0.0.1", help="监听地址（默认只监听本机）")
    parser.add_argument("--port", type=int, default=0, help="监听端口（默认随机）")
    parser.add_argument("--user", default="tester", help="账号")
    parser.add_argument("--password", default="sftp-pass", help="密码")
    parser.add_argument("--root", required=True, help="SFTP 根目录")
    parser.add_argument("--allow", default="127.0.0.1", help="允许转发到的主机，逗号分隔")
    parser.add_argument("--keys-dir", default="", help="测试密钥与主机密钥的存放目录（默认在根目录旁边）")
    parser.add_argument("--no-password", action="store_true", help="关掉密码认证：只收公钥")
    parser.add_argument("--host-key", default="", help="主机密钥文件；换一个文件就能模拟跳板机重装后的密钥变化")
    args = parser.parse_args()
    asyncio.run(serve(args))


if __name__ == "__main__":
    main()
