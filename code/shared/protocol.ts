/**
 * OpenVNCForMe 三端共享契约：Vue 渲染进程 ↔ Python 后端 ↔ Electron 桌面壳。
 *
 * 规则：
 *  - 后端 REST 统一前缀 /api，必须携带请求头 `X-App-Token: <token>`（Electron 启动时注入）；
 *    Web 开发模式下由 Vite 代理在服务端注入，渲染进程无需感知 token。
 *  - REST 出错统一返回 `{"detail": {"code": "...", "message": "...", ...扩展字段}}`，
 *    HTTP 状态码仅表示类别：401 未授权/需密码、404 不存在、409 安全确认、422 参数或协议不支持、
 *    502 网络不可达、500 内部错误。
 *  - WebSocket 是二进制流 + 少量 JSON 文本帧，格式见文件末尾「WebSocket 协议」。
 */

/**
 * 应用版本号。唯一来源是 code/release.config.jsonc，由 scripts/release-config.mjs 同步到 shared/version.ts
 * （npm run version:sync）；这里转出去，原来按本文件导入的地方不用改。
 */
export { APP_VERSION } from './version';

/* ============================ 数据模型 ============================ */

export type OsType = 'win' | 'mac' | 'lin' | 'pi' | 'other';
/** 环境标签：生产 / 预发 / 研发测试 / 家庭设备 / 办公工位 */
export type EnvType = 'prod' | 'pre' | 'test' | 'home' | 'office';
/**
 * 认证方式：
 *  none = 无认证；vnc = 标准 VNC 密码（DES 挑战）；
 *  tls  = VeNCrypt 匿名 TLS；x509 = VeNCrypt X509 证书；ard = Apple Remote Desktop（用户名 + 密码）
 */
/** 认证方式：auto 按服务端给出的顺序选第一个双方都支持的；其余为明确指定的策略 */
export type AuthType = 'auto' | 'none' | 'vnc' | 'tls' | 'x509' | 'ard';
/** 首选编码：auto 由后端按网络自适应 */
export type EncodingPref = 'auto' | 'zrle' | 'tight' | 'hextile' | 'raw';
/** 画质档位：智能自适应 / 原画无损 / 高清流畅 / 极速省流 */
export type QualityLevel = 'auto' | 'lossless' | 'smooth' | 'low';

export interface Connection {
  id: number;
  name: string;
  host: string;
  port: number;
  groupId: number | null;
  os: OsType;
  env: EnvType;
  auth: AuthType;
  /** ARD / VeNCrypt Plain 认证使用的用户名 */
  username: string;
  encoding: EncodingPref;
  sshTunnel: boolean;
  sshHost: string;
  sshPort: number;
  sshUser: string;
  /** SSH 私钥文件路径（私钥本身不进数据库） */
  sshKeyPath: string;
  favorite: boolean;
  tags: string[];
  /** Wake-on-LAN 网卡 MAC 地址 */
  mac: string;
  /** 已信任的服务端 TLS 证书 SHA-256 指纹（TOFU），空表示尚未信任 */
  trustedFingerprint: string;
  note: string;
  /**
   * 这台主机的键位映射：
   * global 跟随「设置 → 键位映射」；custom 用下面的 keymap；native 原样发送、不做任何映射
   */
  keymapMode: 'global' | 'custom' | 'native';
  /** keymapMode 为 custom 时使用的映射表 */
  keymap: KeymapRow[];
  /**
   * 远程助手（文件剪贴板）在那台电脑上的端口，默认 15900。
   * 助手运行在被控机上（code/helper，Go），让文件能像文字一样跨系统复制粘贴。
   */
  helperPort?: number;
  /**
   * 配对之后记下的助手证书指纹（配对码的前 16 位），每次连接都核对它；空表示还没配对。
   * 配对令牌不在数据库里，存在 SecureStore（键名见 secretKeys）。
   */
  helperFingerprint?: string;
  lastConnected: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ConnectionInput = Omit<Connection, 'id' | 'lastConnected' | 'createdAt' | 'updatedAt'>;

/** 助手的默认端口（和 code/release.config.jsonc 里 helper.defaultPort 一致） */
export const HELPER_DEFAULT_PORT = 15900;

/**
 * 密钥永不进入 Connection 与数据库。渲染进程通过 SecureStore（Electron safeStorage，
 * Web 模式为内存）存取，键名约定：
 *   conn:<id>:password      VNC / ARD 密码
 *   conn:<id>:ssh           SSH 密码或私钥口令
 *   conn:<id>:helper        和那台电脑上的远程助手配对之后拿到的设备令牌
 */
export function secretKeys(connectionId: number) {
  return {
    password: `conn:${connectionId}:password`,
    ssh: `conn:${connectionId}:ssh`,
    helper: `conn:${connectionId}:helper`,
  };
}

export interface Group {
  id: number;
  name: string;
  color: string;
  parentId: number | null;
  sortOrder: number;
  /** 是否探测组内主机的在线状态（上级分组关掉时，子分组也不再探测） */
  probe: boolean;
}
export type GroupInput = Omit<Group, 'id'>;

export interface Template {
  id: number;
  name: string;
  description: string;
  config: Partial<ConnectionInput>;
}
export type TemplateInput = Omit<Template, 'id'>;

/** 一条键位映射：本地修饰键 → 发送给远程主机的修饰键 */
export interface KeymapRow {
  /** Meta | Alt | Control | Shift | CapsLock */
  local: string;
  /** Control | Alt | Super | Shift | CapsLock | Meta */
  remote: string;
}

export interface Shortcut {
  id: string;
  name: string;
  /** 展示用组合键，例如 "Mod+K" */
  keys: string;
}

/** 自定义宏：依次发送的一组组合键，例如 ["ctrl+alt+del"] */
export interface Macro {
  name: string;
  keys: string[];
}

export interface Settings {
  language: 'zh-CN';
  accent: 'sky' | 'emerald' | 'violet' | 'rose' | 'amber';
  launchAtLogin: boolean;
  closeBehavior: 'tray' | 'quit' | 'ask';
  /** 连接生产环境主机前二次确认 */
  confirmConnect: boolean;
  defaultQuality: QualityLevel;
  defaultScale: 'auto' | '100%' | 'fill';
  fpsCap: number;
  /** 滚轮速度倍数（1–100）：远程每格滚动的倍数；1 是一格对一格 */
  scrollSpeed: number;
  /** 全屏时工具条出现后停留几秒（1–30）；0 不是合法值，最小 1 */
  toolbarLinger: number;
  adaptive: boolean;
  reconnect: boolean;
  retryTimes: number;
  retryInterval: number;
  wallFps: number;
  keymapPreset: 'office' | 'native' | 'custom';
  keymap: KeymapRow[];
  cursorMode: 'remote' | 'local' | 'hide';
  showHud: boolean;
  clipMode: 'both' | 'send' | 'recv' | 'off';
  clipEncode: 'auto' | 'utf8' | 'gbk';
  downloadDir: string;
  confirmTransfer: boolean;
  /** 空闲自动锁屏分钟数，0 表示不锁 */
  autoLock: number;
  auditDays: number;
  certPolicy: 'strict' | 'warn';
  scanRange: string;
  scanPorts: string;
  mdns: boolean;
  probeInterval: number;
  sshTimeout: number;
  channel: 'stable' | 'beta';
  autoUpdate: boolean;
  onboarded: boolean;
  shortcuts: Shortcut[];
  macros: Macro[];
}

/** 锁屏相关的只读状态（主密码哈希由后端保存，不随 Settings 下发） */
export interface SecurityState {
  masterPasswordSet: boolean;
}

export type AuditType = 'connect' | 'disconnect' | 'file' | 'security' | 'warn' | 'error' | 'system';

export interface AuditEntry {
  id: number;
  time: string;
  type: AuditType;
  target: string;
  detail: string;
}

export interface LanDevice {
  host: string;
  port: number;
  /** mDNS 发现时为主机名，TCP 扫描时为空串 */
  name: string;
  source: 'mdns' | 'tcp';
}

export interface HostStatus {
  id: number;
  online: boolean;
  rttMs: number | null;
}

export interface Health {
  ok: boolean;
  version: string;
  python: string;
  platform: string;
  /** 可选能力是否可用 */
  mdns: boolean;
  ssh: boolean;
}

export interface ApiErrorBody {
  code: string;
  message: string;
  [extra: string]: unknown;
}

/* ============================ REST 接口 ============================ */

export interface ConnectTestRequest {
  host: string;
  port: number;
  /** 给出则经 SSH 跳板测试 */
  sshTunnel: boolean;
  sshHost: string;
  sshPort: number;
  sshUser: string;
  sshKeyPath: string;
  sshPassword?: string;
}

export interface ConnectTestResult {
  ok: boolean;
  rttMs: number | null;
  /** 失败原因：timeout | refused | dns | ssh | protocol */
  reason: string | null;
  message: string;
  /** 服务端 RFB 版本号，例如 "RFB 003.008" */
  banner: string | null;
}

export interface SessionOpenRequest {
  connectionId?: number;
  /** 不入库的临时连接（快速直连 / 局域网发现直连） */
  adhoc?: ConnectionInput;
  /** 由 SecureStore 取出后临时传入，后端不落盘 */
  password?: string;
  username?: string;
  sshPassword?: string;
  sshKeyPassphrase?: string;
  /** 用户在证书弹窗确认后置 true，表示本次信任并把指纹写回连接 */
  trustFingerprint?: boolean;
  quality?: QualityLevel;
  fpsCap?: number;
}

export interface SessionOpenResponse {
  sessionId: string;
  connectionId: number | null;
  width: number;
  height: number;
  desktopName: string;
  /** 远程系统（连接库里记的；临时直连按认证方式判断）。决定剪贴板文字的编码和快捷键的换算 */
  remoteOs: OsType;
}

export interface SessionInfo {
  sessionId: string;
  connectionId: number | null;
  name: string;
  width: number;
  height: number;
  quality: QualityLevel;
  startedAt: string;
}

export interface SftpConnectRequest {
  host: string;
  port: number;
  username: string;
  password?: string;
  keyPath?: string;
  keyPassphrase?: string;
}

export interface SftpEntry {
  name: string;
  size: number;
  mtime: number;
  isDir: boolean;
}

export interface ExportRequest {
  format: 'ovnc' | 'json' | 'csv';
  /** all | favorites | ids */
  scope: 'all' | 'favorites';
  /** ovnc 加密口令 */
  password?: string;
}

export interface ImportResult {
  imported: number;
  skipped: number;
  failed: number;
  details: string[];
}

/* ============================ REST 路径一览 ============================ */
/*
  GET    /api/health                                 → Health
  GET    /api/connections                            → Connection[]
  POST   /api/connections      (ConnectionInput)     → Connection
  GET    /api/connections/{id}                       → Connection
  PUT    /api/connections/{id} (ConnectionInput)     → Connection
  DELETE /api/connections/{id}                       → {ok: true}
  POST   /api/probe            {ids: number[]}       → HostStatus[]
  POST   /api/connect/test     (ConnectTestRequest)  → ConnectTestResult
  GET    /api/groups                                 → Group[]
  GET    /api/groups/{id}                          → Group
  POST   /api/groups           (GroupInput)          → Group
  PUT    /api/groups/{id}      (GroupInput)          → Group
  DELETE /api/groups/{id}                           → {ok: true}
  GET    /api/templates                              → Template[]
  GET    /api/templates/{id}                       → Template
  POST   /api/templates        (TemplateInput)       → Template
  PUT    /api/templates/{id}   (TemplateInput)       → Template
  DELETE /api/templates/{id}                        → {ok: true}
  GET    /api/settings                               → Settings
  PUT    /api/settings         (Partial<Settings>)   → Settings
  GET    /api/security                               → SecurityState
  POST   /api/security/master-password {password}    → {ok: true}
  POST   /api/security/verify    {password}          → {ok: boolean}
  DELETE /api/security/master-password               → {ok: true}
  GET    /api/audit?limit=200&type=                  → AuditEntry[]
  DELETE /api/audit                                 → {ok: true}
  GET   /api/diagnostics                            → 诊断报告（不含密码）
  POST   /api/lan/scan         {cidr, ports, mdns}   → LanDevice[]
  POST   /api/wol              {mac, broadcast?, port?} → {ok: true}
  POST   /api/sessions         (SessionOpenRequest)  → SessionOpenResponse
  GET    /api/sessions                              → SessionInfo[]
  DELETE /api/sessions/{id}                         → {ok: true}
  POST   /api/sftp/connect     (SftpConnectRequest)  → {handle: string}
  DELETE /api/sftp/{handle}                         → {ok: true}
  GET    /api/sftp/{handle}/download?path=<远端路径>  → 文件流（Content-Disposition 带文件名）
  PUT    /api/sftp/{handle}/upload?path=<远端路径>    (请求体 = 文件内容) → {ok, bytes}
  POST   /api/backup/export     (ExportRequest)      → 文件流（Content-Disposition）
  POST   /api/backup/import     (multipart: file, groupId, policy=skip|overwrite, password?) → ImportResult
*/

/* ============================ WebSocket 协议 ============================ */

/*
 * 会话通道  GET /ws/session/{sessionId}   （请求头 X-App-Token 或查询参数 ?token=）
 *
 * 渲染进程 → 后端，二进制帧（小端）：
 *   0x01 键盘事件   [u8 0x01][u8 down 0/1][u32 keysym]
 *   0x02 指针事件   [u8 0x02][u8 buttonMask][u16 x][u16 y]      x/y 为远程帧缓冲坐标
 *   0x03 帧确认     [u8 0x03][u16 frameId]                        渲染完成后回执，用于流控与帧率统计
 *   0x05 剪贴板     [u8 0x05][u32 byteLen][UTF-8 bytes]
 *
 * 渲染进程 → 后端，文本帧（JSON）：
 *   {type:'quality', level: QualityLevel}
 *   {type:'fps', value: number}              帧率上限（分屏墙降低帧率）
 *   {type:'resize', width, height}           请求远程改分辨率（ExtendedDesktopSize）
 *   {type:'ping', t: number}
 *
 * 后端 → 渲染进程，文本帧（JSON）：
 *   {type:'ready', width, height, desktopName, encodings: string[]}
 *   {type:'frameinfo', width, height}        远程分辨率变化（之后会送来全量帧）
 *   {type:'resized', width, height, status}  改分辨率请求的回执（status 0 = 成功；被拒绝时发 error）
 *   {type:'stats', fps, rttMs, frameMs, kbps, encoding}
 *   {type:'clipboard', text}                 ServerCutText
 *   {type:'bell'}
 *   {type:'pong', t}                         原样带回 ping 的 t，用于测量往返延迟
 *   {type:'error', message}
 *   {type:'closed', reason}
 *
 * 后端 → 渲染进程，二进制帧 = 画面帧。先看消息开头：
 *   以 'OVF2' 开头：没有压缩，消息本身就是帧（大帧、压缩了也小不了多少的画面直接发原始数据，
 *                   两头都省一次压缩 / 解压）；
 *   否则：zlib 压缩的帧，解压后以 'OVF2' 开头（旧版后端是 'OVF1'，布局相同，照常接受）。
 * 帧的布局（小端）：
 *   'OVF2' | u16 frameId | u16 rectCount | u16 fbWidth | u16 fbHeight
 *   | rectCount × (u16 x, u16 y, u16 w, u16 h)
 *   | 依次为每个矩形的像素：RGBA8888、行主序、无行对齐
 *
 * 节奏：后端同一时刻只有一帧在等回执。发出一帧后等到它的帧确认（或超时）才发下一帧，
 * 期间远程来的新画面合并成待发的一帧（只发最新画面，不堆积过期帧）。所以帧确认不只是统计用，
 * 渲染进程画完每一帧都要回执，否则后端会按超时的节奏降下来。
 */

export interface WsReady {
  type: 'ready';
  width: number;
  height: number;
  desktopName: string;
  encodings: string[];
}
export interface WsFrameInfo {
  type: 'frameinfo';
  width: number;
  height: number;
}
export interface WsStats {
  type: 'stats';
  /** 后端每秒送出的帧数 */
  fps: number;
  /** 渲染回执往返（毫秒）：后端发出一帧到收到渲染进程的帧确认 */
  rttMs: number;
  /** 远程延迟估计（毫秒）：最近几秒内「请求更新 → 收到画面」的最小耗时，只统计画面连续变化时的帧；0 表示还没有样本 */
  frameMs: number;
  /** 下行速率，kbit/s */
  kbps: number;
  encoding: string;
}
export interface WsClipboard {
  type: 'clipboard';
  text: string;
}
export interface WsResized {
  type: 'resized';
  width: number;
  height: number;
  status: number;
}
export interface WsBell {
  type: 'bell';
}
export interface WsPong {
  type: 'pong';
  /** 原样带回 ping 的 t */
  t: number;
}
export interface WsError {
  type: 'error';
  message: string;
}
export interface WsClosed {
  type: 'closed';
  reason: string;
}

/** 剪贴板里的一个文件或文件夹（对方的本机路径不出对方的电脑，所以这里没有路径） */
export interface ClipFile {
  name: string;
  /** 对方指代它的标识；要这个文件时带上 */
  ref?: string;
  /** 字节数；-1 表示文件已经不在那台电脑的磁盘上了 */
  size: number;
  dir?: boolean;
  mtime?: number;
}
/** 文件剪贴板的状态：
 *  unavailable 这个安装包里没有助手 / unpaired 还没配对 / needToken 配对过、等界面把令牌交上来 /
 *  connecting 连接中 / paired 已连接 / error 连不上（reason 里是原因） */
export type ClipState = 'idle' | 'unavailable' | 'unpaired' | 'needToken' | 'connecting' | 'paired' | 'error';
export interface WsHelper {
  type: 'helper';
  state: ClipState;
  /** state 为 error 时给用户看的原因 */
  reason: string;
  /** 最近一次传送没传成的原因（连接没断）；空表示没问题 */
  notice: string;
  /** 对方那台电脑的名字 */
  device: string;
  limits: { maxFile: number; maxBatch: number };
  /** 对方剪贴板里现在的文件 */
  files: ClipFile[];
  canSend: boolean;
  canRecv: boolean;
  /** 本机的桥接进程起来了吗（没起来的话本机的剪贴板读写不了） */
  bridgeReady: boolean;
  /** 只在配对成功的那一条消息里出现：设备令牌，界面把它存进 SecureStore，之后每次开会话再交给后端 */
  token?: string;
}
export interface WsHelperProgress {
  type: 'helperProgress';
  /** true 表示这一轮传送结束了（不管成没成） */
  done: boolean;
  direction?: 'send' | 'recv';
  name?: string;
  transferred?: number;
  total?: number;
  index?: number;
  count?: number;
}
export type ServerMessage =
  | WsReady
  | WsFrameInfo
  | WsResized
  | WsStats
  | WsClipboard
  | WsBell
  | WsPong
  | WsError
  | WsClosed
  | WsHelper
  | WsHelperProgress;

export const FRAME_MAGIC = 'OVF2';
/** 旧版帧的魔数（0.1.x 的后端），布局和现在一样 */
export const FRAME_MAGIC_V1 = 'OVF1';
/** 二进制帧头长度：魔数 4 字节 + 4 个 u16（frameId、rectCount、fbWidth、fbHeight） */
export const FRAME_HEADER_SIZE = 12;
/** 单个矩形头长度：4 个 u16 */
export const FRAME_RECT_HEADER_SIZE = 8;

/*
 * 文件传输通道  GET /ws/sftp/{handle}   —— 只走控制消息，大文件一律走上面的两个 HTTP 接口
 *   渲染进程 → 后端 文本：{type:'list', path} | {type:'mkdir', path} | {type:'delete', path}
 *                       | {type:'rename', from, to}
 *                       | {type:'download', path} | {type:'upload', path, size}   （兼容小文件，一般不用）
 *   后端 → 渲染进程 文本：{type:'entries', path, entries: SftpEntry[]} | {type:'error', message}
 *                       | {type:'done', transfer, bytes}   （transfer: mkdir | delete | rename | download | upload）
 *   download / upload 兼容路径里，二进制帧为原始文件字节。
 */

/* ============================ 错误码 ============================ */
/*
  unauthorized          token 缺失或不匹配（401）
  not_found             资源不存在（404）
  validation            参数校验失败（422）
  password_required     需要密码（401）
  auth_failed           认证被远程主机拒绝（401）
  untrusted_cert        首次连接，证书指纹待确认（409）附 fingerprint / subject / firstTime:true
  cert_changed          证书指纹与已记录不一致（409）附 fingerprint / previous
  unsupported_security  远程主机的认证方式均不支持（422）附 types: number[]
  host_unreachable      网络不可达（502）附 reason: timeout | refused | dns
  ssh_failed            SSH 跳板连接失败（502）
  sftp_failed           远端文件操作失败（502）
  protocol_error        RFB 协议异常（502）
*/
