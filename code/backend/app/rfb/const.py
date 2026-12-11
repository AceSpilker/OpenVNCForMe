"""RFB 协议常量。编号取自 RFC 6143 与 noVNC / TigerVNC 的公开实现。"""

# ---- 服务端 → 客户端 消息类型 ----
MSG_FRAMEBUFFER_UPDATE = 0
MSG_SET_COLOUR_MAP_ENTRIES = 1
MSG_BELL = 2
MSG_SERVER_CUT_TEXT = 3
MSG_FENCE = 248  # 未启用，仅用于识别后报出清晰错误

# ---- 客户端 → 服务端 消息类型 ----
CMSG_SET_PIXEL_FORMAT = 0
CMSG_SET_ENCODINGS = 2
CMSG_FRAMEBUFFER_UPDATE_REQUEST = 3
CMSG_KEY_EVENT = 4
CMSG_POINTER_EVENT = 5
CMSG_CLIENT_CUT_TEXT = 6
CMSG_SET_DESKTOP_SIZE = 251

# ---- 正式编码 ----
ENCODING_RAW = 0
ENCODING_COPYRECT = 1
ENCODING_RRE = 2
ENCODING_CORRE = 4
ENCODING_HEXTILE = 5
ENCODING_ZLIB = 6
ENCODING_TIGHT = 7
ENCODING_ZRLE = 16

# ---- 伪编码 ----
PSEUDO_COMPRESS_LEVEL_0 = -256  # 压缩级别 L 的编号 = -256 + L
PSEUDO_QUALITY_LEVEL_0 = -32  # JPEG 画质 Q 的编号 = -32 + Q
PSEUDO_DESKTOP_SIZE = -223
PSEUDO_LAST_RECT = -224
PSEUDO_DESKTOP_NAME = -307
PSEUDO_EXTENDED_DESKTOP_SIZE = -308

# ---- 安全类型 ----
SEC_NONE = 1
SEC_VNC_AUTH = 2
SEC_TIGHT = 16
SEC_VENCRYPT = 19
SEC_DH = 30  # Apple Remote Desktop 的 DH 认证

# ---- VeNCrypt 子类型 ----
SUB_PLAIN = 256
SUB_TLS_NONE = 257
SUB_TLS_VNC = 258
SUB_TLS_PLAIN = 259
SUB_X509_NONE = 260
SUB_X509_VNC = 261
SUB_X509_PLAIN = 262

TLS_SUBTYPES = frozenset(
    (SUB_TLS_NONE, SUB_TLS_VNC, SUB_TLS_PLAIN, SUB_X509_NONE, SUB_X509_VNC, SUB_X509_PLAIN)
)
X509_SUBTYPES = frozenset((SUB_X509_NONE, SUB_X509_VNC, SUB_X509_PLAIN))

# 认证方式 → 顶层安全类型。auto 是默认值：客户端支持的都接受，由服务器的顺序决定用哪种；
# 其余方式用于用户明确指定策略。明文传输账号密码的 VeNCrypt Plain（256）任何方式都不接受。
AUTH_MODE_TYPES: dict[str, tuple[int, ...]] = {
    "auto": (SEC_NONE, SEC_VNC_AUTH, SEC_TIGHT, SEC_VENCRYPT, SEC_DH),
    "none": (SEC_NONE,),
    "vnc": (SEC_VNC_AUTH, SEC_TIGHT, SEC_VENCRYPT),
    "tls": (SEC_VENCRYPT,),
    "x509": (SEC_VENCRYPT,),
    "ard": (SEC_DH,),
}
AUTH_MODE_LABELS: dict[str, str] = {
    "auto": "自动",
    "none": "无认证",
    "vnc": "标准 VNC 密码",
    "tls": "VeNCrypt 匿名 TLS",
    "x509": "VeNCrypt X509 证书",
    "ard": "Apple RD",
}
# 认证方式 → 可接受的 VeNCrypt 子类型
AUTH_MODE_SUBTYPES: dict[str, tuple[int, ...]] = {
    "auto": (SUB_X509_VNC, SUB_TLS_VNC, SUB_X509_NONE, SUB_TLS_NONE, SUB_X509_PLAIN, SUB_TLS_PLAIN),
    "vnc": (SUB_X509_VNC, SUB_TLS_VNC),
    "tls": (SUB_TLS_VNC, SUB_TLS_NONE, SUB_TLS_PLAIN),
    "x509": (SUB_X509_VNC, SUB_X509_NONE, SUB_X509_PLAIN),
}
# 安全类型 / VeNCrypt 子类型的中文名称（报错时告诉用户服务端提供的是什么）
SECURITY_LABELS: dict[int, str] = {
    SEC_NONE: "无认证",
    SEC_VNC_AUTH: "VNC 密码",
    5: "RSA-AES（RealVNC 专有）",
    6: "RSA-AES（RealVNC 专有）",
    SEC_TIGHT: "Tight",
    SEC_VENCRYPT: "VeNCrypt",
    SEC_DH: "ARD（Apple 远程桌面）",
    SUB_PLAIN: "VeNCrypt 明文账号密码",
    SUB_TLS_NONE: "TLS 无认证",
    SUB_TLS_VNC: "TLS + VNC 密码",
    SUB_TLS_PLAIN: "TLS + 账号密码",
    SUB_X509_NONE: "X509 证书无认证",
    SUB_X509_VNC: "X509 证书 + VNC 密码",
    SUB_X509_PLAIN: "X509 证书 + 账号密码",
}

SEC_RESULT_OK = 0
SEC_RESULT_FAILED = 1
SEC_RESULT_TOO_MANY = 2

# 帧缓冲更新矩形里可接受的最大尺寸（防止畸形数据撑爆内存）
MAX_FRAMEBUFFER_PIXELS = 8192 * 8192
