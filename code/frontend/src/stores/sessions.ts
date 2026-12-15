/**
 * 会话存储：打开会话的完整流程（含错误码交互）、标签页管理、
 * WS 客户端与画布运行时、自动重连、会话小结。
 *
 * 运行时对象（WS 客户端 / 画布 / 剪贴板同步）不进入响应式状态，
 * 存放在模块级 Map（runtimes）中，通过 sessionId 关联。
 */
import { defineStore } from 'pinia';
import { reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import type {
  ClipFile,
  ClipState,
  Connection,
  ConnectionInput,
  EnvType,
  KeymapRow,
  OsType,
  QualityLevel,
  ServerMessage,
  SessionOpenRequest,
  WsHelper,
} from '@shared/protocol';
import { secretKeys } from '@shared/protocol';
import { ApiError, closeSession, openSession } from '@/api/rest';
import { ensureBackend, transport } from '@/api/transport';
import { SessionWsClient, type ParsedFrame } from '@/api/sessionWs';
import { RfbCanvas, type ScaleMode } from '@/vnc/RfbCanvas';
import { ClipboardSync } from '@/vnc/clipboard';
import { createKeymapConfig, type KeymapConfig } from '@/vnc/keymap';
import { secureDelete, secureGet, secureSet } from '@/services/secureStore';
import { useConnectionsStore } from './connections';
import { useSettingsStore } from './settings';
import { useUiStore } from './ui';

export interface SessionStats {
  /** 后端报告帧率 */
  fps: number;
  /** 前端渲染帧率 */
  frontFps: number;
  /** 渲染回执往返时间（毫秒），界面到本机后端 */
  rttMs: number;
  /** 远程延迟估计（毫秒）：最近几秒内「请求更新 → 收到画面」的最小耗时；0 表示还没有样本 */
  frameMs: number;
  /** 下行速率，kbit/s */
  kbps: number;
  encoding: string;
}

/** 给用户看的延迟：优先用远程帧响应时间，还没有样本时退回渲染回执往返时间 */
export function latencyMs(stats: SessionStats): number {
  return stats.frameMs > 0 ? stats.frameMs : stats.rttMs;
}

/** 下行速率换算成习惯的写法：不到 1 MB/s 用 KB/s，否则用 MB/s（入参是 kbit/s） */
export function formatRate(kbps: number): string {
  const kbPerSec = kbps / 8;
  return kbPerSec >= 1024 ? `${(kbPerSec / 1024).toFixed(2)} MB/s` : `${kbPerSec.toFixed(1)} KB/s`;
}

export interface SessionSummary {
  name: string;
  durationMs: number;
  avgRttMs: number;
  bytesIn: number;
  endedAt: number;
}

export type SessionStatus = 'connecting' | 'connected' | 'reconnecting' | 'error' | 'closed';

/** 一轮文件传送的进度（方向：send 本机 → 对方，recv 对方 → 本机） */
export interface ClipProgress {
  direction: 'send' | 'recv';
  name: string;
  transferred: number;
  total: number;
  index: number;
  count: number;
}

/** 这个会话的文件剪贴板（到对方电脑上远程助手的链路）。后端在会话接上后告诉界面状态，之后有变化再告诉 */
export interface ClipTabState {
  state: ClipState;
  /** state 为 error 时给用户看的原因 */
  reason: string;
  /** 最近一次传送没传成的原因；空表示没问题 */
  notice: string;
  device: string;
  limits: { maxFile: number; maxBatch: number };
  /** 对方剪贴板里现在的文件 */
  files: ClipFile[];
  canSend: boolean;
  canRecv: boolean;
  bridgeReady: boolean;
  progress: ClipProgress | null;
}

function emptyClip(): ClipTabState {
  return {
    state: 'idle',
    reason: '',
    notice: '',
    device: '',
    limits: { maxFile: 0, maxBatch: 0 },
    files: [],
    canSend: true,
    canRecv: true,
    bridgeReady: false,
    progress: null,
  };
}

export interface SessionTab {
  sessionId: string;
  connectionId: number | null;
  name: string;
  host: string;
  env: EnvType;
  status: SessionStatus;
  statusText: string;
  width: number;
  height: number;
  desktopName: string;
  quality: QualityLevel;
  scale: ScaleMode;
  readOnly: boolean;
  /** 分屏墙会话（不进标签栏） */
  wall: boolean;
  recording: boolean;
  /** 这台主机的键位映射：global 跟随全局设置；custom 用 keymap；native 原样发送 */
  keymapMode: Connection['keymapMode'];
  keymap: KeymapRow[];
  /** 远程系统（后端按连接库里记的、或者认证方式判断）。远程是 Mac 时办公预设把 Ctrl 换成 Cmd */
  remoteOs: OsType;
  /** 本次连接第一帧到达的时刻；0 表示还没出画面 */
  firstFrameAt: number;
  /** 跟随窗口大小自动调整远程分辨率（开着时后端调整成功不再逐次弹提示） */
  followResize: boolean;
  /** 这台主机的 SSH 登录信息（文件传输用）：走隧道时是跳板机，否则是主机本身 */
  ssh: SshTarget | null;
  /** 文件剪贴板的状态（没保存的临时连接没有这个功能，一直是 idle） */
  clip: ClipTabState;
  stats: SessionStats;
  /** 前端本秒渲染帧计数（由统计定时器折算进 stats.frontFps） */
  frontFrameCount: number;
  reconnectAttempt: number;
  startedAt: number;
  endedAt: number | null;
  /* 统计累计 */
  rttSum: number;
  rttCount: number;
  bytesIn: number;
}

/** 会话运行时（非响应式）：WS 客户端、画布、剪贴板同步 */
export interface SessionRuntime {
  ws: SessionWsClient;
  canvas: RfbCanvas;
  clipboard: ClipboardSync;
}

/** 文件传输（SFTP）需要的 SSH 登录信息 */
export interface SshTarget {
  host: string;
  port: number;
  user: string;
  keyPath: string;
  /** 这台主机是不是经 SSH 隧道连的：是的话文件传输登录的就是跳板机，登录信息以连接配置为准 */
  tunnel: boolean;
}

function sshTargetOf(connection: Connection | null): SshTarget | null {
  if (!connection) return null;
  return {
    host: connection.sshTunnel ? connection.sshHost || connection.host : connection.host,
    port: connection.sshPort || 22,
    user: connection.sshUser,
    keyPath: connection.sshKeyPath,
    tunnel: connection.sshTunnel,
  };
}

const runtimes = new Map<string, SessionRuntime>();
/**
 * 临时连接（不入库）的参数与本次输入的密码：只放在内存里，重连时还要用。
 * 以标签的 startedAt 为键（每个标签唯一）——标签对象在响应式代理内外不是同一个引用，不能直接当 Map 的键。
 */
const adhocMemory = new Map<number, { input: ConnectionInput; password?: string }>();

export function runtimeOf(sessionId: string): SessionRuntime | undefined {
  return runtimes.get(sessionId);
}

export interface OpenOptions {
  password?: string;
  sshPassword?: string;
  trustFingerprint?: boolean;
  quality?: QualityLevel;
  wall?: boolean;
  /** 交互式弹窗（密码 / 证书 / 错误） */
  interactive?: boolean;
  /**
   * 用户在弹窗里放弃（关掉密码框、不信任证书、错误对话框里点关闭）时回调，带上当时那个错误。
   * 分屏墙用它把「为什么没连上」继续写在格子里，不让这台主机悄无声息地变成「未连接」。
   */
  onDismiss?: (err: ApiError) => void;
}

/** 不入库的临时连接（快速直连 / 局域网发现） */
export function adhocInput(host: string, port: number): ConnectionInput {
  return {
    name: `${host}:${port}`,
    host,
    port,
    groupId: null,
    os: 'other',
    env: 'home',
    auth: 'auto',
    username: '',
    encoding: 'auto',
    sshTunnel: false,
    sshHost: '',
    sshPort: 22,
    sshUser: '',
    sshKeyPath: '',
    favorite: false,
    tags: [],
    mac: '',
    trustedFingerprint: '',
    note: '',
    keymapMode: 'global',
    keymap: [],
  };
}

const ERROR_SUGGESTIONS: Record<string, string[]> = {
  host_unreachable: [
    '确认目标主机已开机且网络可达（可先 ping / 测试连通性）',
    '检查端口是否正确，跨网段请确认 VPN 或路由',
    '目标防火墙可能拦截了 VNC 端口',
  ],
  ssh_failed: [
    '检查 SSH 跳板地址、端口与账号',
    '确认私钥文件路径与口令，或改用密码认证',
    '在终端用 ssh -L 手动验证跳板机是否可用',
  ],
  unsupported_security: [
    '在连接配置里把认证方式改为「自动」，客户端会按服务端提供的顺序协商',
    '服务端只开 RealVNC 的 RSA-AES 等专有认证时，需要在服务端开启 VNC 密码或 VeNCrypt 认证',
  ],
  protocol_error: [
    'RFB 握手异常，确认目标端口确实是 VNC 服务',
    '若服务端是网关或代理，请确认其支持 RFB 3.8 及以上',
  ],
  untrusted_cert: [
    '证书策略是「严格拒绝」：只接受系统信任的证书链签发的证书（设置 → 安全里可以改成「警告并确认」）',
    '服务端用的是自签名证书时，改成「警告并确认」，首次连接核对指纹后再信任',
    '请服务端确认证书没有过期，并且是签给这个主机名的',
  ],
};

/** 连接失败的标题（错误对话框、分屏墙格子共用） */
export function sessionErrorTitle(code: string): string {
  switch (code) {
    case 'password_required':
      return '需要密码';
    case 'auth_failed':
      return '认证失败';
    case 'untrusted_cert':
      return '证书待确认';
    case 'cert_changed':
      return '证书已变更';
    case 'unsupported_security':
      return '认证方式不支持';
    case 'host_unreachable':
      return '主机不可达';
    case 'ssh_failed':
      return 'SSH 跳板失败';
    case 'ssh_auth':
      return 'SSH 跳板需要密码';
    case 'protocol_error':
      return '协议错误';
    case 'prod_confirm':
      return '生产环境待确认';
    default:
      return '连接失败';
  }
}

/** 自动重连的指数退避上限 */
const MAX_BACKOFF_SECONDS = 60;
/** 连上并稳定超过这么久之后再断线，重试次数从头算 */
const STABLE_SESSION_MS = 30_000;

/** ready 帧之前以占位分辨率建画布，避免 0 尺寸 */
const PLACEHOLDER_WIDTH = 1024;
const PLACEHOLDER_HEIGHT = 768;

let statsTimer: number | null = null;

export const useSessionsStore = defineStore('sessions', () => {
  const settingsStore = useSettingsStore();
  const ui = useUiStore();

  const tabs = ref<SessionTab[]>([]);
  const lastSummary = ref<SessionSummary | null>(null);

  function tabBySession(sessionId: string): SessionTab | undefined {
    return tabs.value.find((t) => t.sessionId === sessionId);
  }

  function tabByConnection(connectionId: number): SessionTab | undefined {
    return tabs.value.find((t) => t.connectionId === connectionId && !t.wall);
  }

  /** 这台主机在分屏墙里的会话（同一台主机墙上只开一条） */
  function wallTabByConnection(connectionId: number): SessionTab | undefined {
    return tabs.value.find((t) => t.connectionId === connectionId && t.wall);
  }

  function wallTabs(): SessionTab[] {
    return tabs.value.filter((t) => t.wall);
  }

  /* ---------- 帧率统计（前端渲染帧率 / 流量积分 / 平均响应时间） ---------- */

  function ensureStatsTimer(): void {
    if (statsTimer !== null) return;
    statsTimer = window.setInterval(() => {
      for (const tab of tabs.value) {
        tab.stats.frontFps = tab.frontFrameCount;
        tab.frontFrameCount = 0;
        tab.bytesIn += (tab.stats.kbps * 1000) / 8; // kbit/s → 每秒字节数
        const latency = latencyMs(tab.stats);
        if (latency > 0) {
          tab.rttSum += latency;
          tab.rttCount += 1;
        }
      }
    }, 1000);
  }

  /* ---------- WS 运行时 ---------- */

  function handleServerMessage(tab: SessionTab, msg: ServerMessage): void {
    switch (msg.type) {
      case 'ready': {
        tab.width = msg.width;
        tab.height = msg.height;
        tab.desktopName = msg.desktopName;
        runtimeOf(tab.sessionId)?.canvas.resize(msg.width, msg.height);
        break;
      }
      case 'frameinfo': {
        tab.width = msg.width;
        tab.height = msg.height;
        runtimeOf(tab.sessionId)?.canvas.resize(msg.width, msg.height);
        break;
      }
      case 'stats': {
        tab.stats.fps = msg.fps;
        tab.stats.rttMs = msg.rttMs;
        tab.stats.frameMs = msg.frameMs ?? 0;
        tab.stats.kbps = msg.kbps;
        tab.stats.encoding = msg.encoding;
        break;
      }
      case 'clipboard': {
        runtimeOf(tab.sessionId)?.clipboard.handleServerMessage(msg);
        break;
      }
      case 'pong': {
        if (msg.t > 0) tab.stats.rttMs = Math.max(1, Math.round(Date.now() - msg.t));
        break;
      }
      case 'resized': {
        // 跟随窗口调整时每拖一下都会来一条，不再逐次弹提示
        if (!tab.followResize) ElMessage.success(`远程分辨率已调整为 ${msg.width}×${msg.height}`);
        tab.statusText = '';
        break;
      }
      case 'error': {
        // 一次性操作（比如改分辨率被拒绝）的失败原因：提示并留在状态栏，不算连接中断
        ElMessage.warning(msg.message);
        tab.statusText = msg.message;
        break;
      }
      case 'closed': {
        tab.statusText = msg.reason;
        if (tab.status === 'connected' || tab.status === 'connecting') void handleDisconnect(tab);
        break;
      }
      case 'helper': {
        applyClipState(tab, msg);
        break;
      }
      case 'helperProgress': {
        const current = tab.clip.progress;
        tab.clip.progress = msg.done
          ? null
          : {
              direction: msg.direction ?? current?.direction ?? 'send',
              name: msg.name ?? current?.name ?? '',
              transferred: msg.transferred ?? 0,
              total: msg.total ?? current?.total ?? 0,
              index: msg.index ?? current?.index ?? 0,
              count: msg.count ?? current?.count ?? 0,
            };
        break;
      }
      case 'bell':
        break;
      default:
        break;
    }
  }

  function applyClipState(tab: SessionTab, msg: WsHelper): void {
    const clip = tab.clip;
    clip.state = msg.state;
    clip.reason = msg.reason;
    clip.notice = msg.notice;
    clip.device = msg.device;
    clip.limits = msg.limits;
    clip.files = msg.files;
    clip.canSend = msg.canSend;
    clip.canRecv = msg.canRecv;
    clip.bridgeReady = msg.bridgeReady;
    if (tab.connectionId === null) return;
    const key = secretKeys(tab.connectionId).helper;
    if (msg.token) {
      // 刚配对成功：令牌只在这一条消息里出现一次。存进系统密钥库，之后每次开会话再交给后端
      void secureSet(key, msg.token);
      void useConnectionsStore().refreshAfterConnect(tab.connectionId); // 连接上记下的助手指纹变了
    } else if (msg.state === 'needToken') {
      // 配对过：把存着的令牌交上去。这一步在后台悄悄完成，用户不用管
      void secureGet(key).then((token) => {
        if (token && tab.clip.state === 'needToken') runtimeOf(tab.sessionId)?.ws.sendHelper({ type: 'helper.attach', token });
      });
    }
  }

  /* ---------- 文件剪贴板（远程助手） ---------- */

  /** 第一次配对：code 是被控机窗口里显示的配对码 */
  function clipPair(sessionId: string, code: string): void {
    runtimeOf(sessionId)?.ws.sendHelper({ type: 'helper.pair', code });
  }

  /** 连不上之后再试一次：用存着的令牌重新连 */
  async function clipRetry(sessionId: string): Promise<void> {
    const tab = tabBySession(sessionId);
    if (!tab || tab.connectionId === null) return;
    const token = await secureGet(secretKeys(tab.connectionId).helper);
    if (token) runtimeOf(sessionId)?.ws.sendHelper({ type: 'helper.attach', token });
  }

  /** 忘记配对：那台电脑也不再认这台设备（后端去通知它），之后要重新输入配对码才能再用 */
  async function clipForget(sessionId: string): Promise<void> {
    const tab = tabBySession(sessionId);
    if (!tab || tab.connectionId === null) return;
    await secureDelete(secretKeys(tab.connectionId).helper); // 本机存的令牌一并清掉
    runtimeOf(sessionId)?.ws.sendHelper({ type: 'helper.forget' });
  }

  /** 重新读对方剪贴板里的文件 */
  function clipRefresh(sessionId: string): void {
    runtimeOf(sessionId)?.ws.sendHelper({ type: 'helper.refresh' });
  }

  /** 把本机剪贴板里现在的文件再传一次（不点的话只在内容变了的时候自动传） */
  function clipPush(sessionId: string): void {
    runtimeOf(sessionId)?.ws.sendHelper({ type: 'helper.push' });
  }

  /** 把对方剪贴板里的文件取到本机并放上剪贴板；给了 refs 就只取这几个 */
  function clipPull(sessionId: string, refs?: string[]): void {
    runtimeOf(sessionId)?.ws.sendHelper({ type: 'helper.pull', refs });
  }

  function attachWs(tab: SessionTab, sessionId: string): SessionWsClient {
    return new SessionWsClient(transport.endpoint, sessionId, {
      onOpen: () => {
        tab.status = 'connected';
        tab.statusText = '';
        const rt = runtimeOf(sessionId);
        rt?.ws.sendQuality(tab.quality);
        rt?.ws.sendFps(fpsCapOf(tab));
      },
      onServerMessage: (msg: ServerMessage) => handleServerMessage(tab, msg),
      onFrame: (frame: ParsedFrame) => {
        if (tab.firstFrameAt === 0) tab.firstFrameAt = Date.now();
        tab.frontFrameCount += 1;
        runtimeOf(tab.sessionId)?.canvas.drawFrame(frame);
      },
      onClose: ({ remote }) => {
        if (!remote) return;
        void handleDisconnect(tab);
      },
      onTransportError: (message) => {
        tab.statusText = message;
      },
    });
  }

  function createRuntime(tab: SessionTab, sessionId: string): SessionRuntime {
    const canvas = new RfbCanvas({
      onFrameRendered: (frameId) => runtimeOf(tab.sessionId)?.ws.sendFrameAck(frameId),
      onRemoteResize: (w, h) => {
        tab.width = w;
        tab.height = h;
      },
    });
    canvas.resize(PLACEHOLDER_WIDTH, PLACEHOLDER_HEIGHT);
    applyCursorMode(canvas);
    const ws = attachWs(tab, sessionId);
    const clipboard = new ClipboardSync({
      ws,
      clipMode: () => settingsStore.settings?.clipMode ?? 'off',
    });
    clipboard.startPolling();
    const rt: SessionRuntime = { ws, canvas, clipboard };
    runtimes.set(sessionId, rt);
    return rt;
  }

  /**
   * 光标模式：local = 显示本地光标；remote = 隐藏本地光标，看远程画在画面里的光标；
   * hide = 隐藏光标（分屏墙只看不操作）。
   */
  function applyCursorMode(canvas: RfbCanvas): void {
    const mode = settingsStore.settings?.cursorMode ?? 'local';
    canvas.el.style.cursor = mode === 'local' ? 'default' : 'none';
  }

  watch(
    () => settingsStore.settings?.cursorMode,
    () => {
      for (const rt of runtimes.values()) applyCursorMode(rt.canvas);
    },
  );

  // 帧率上限设置改了以后，已连接的会话也按新值走（墙上的会话用 wallFps，其余用 fpsCap）
  watch(
    () => [settingsStore.settings?.fpsCap, settingsStore.settings?.wallFps],
    () => {
      for (const tab of tabs.value) runtimeOf(tab.sessionId)?.ws.sendFps(fpsCapOf(tab));
    },
  );

  function fpsCapOf(tab: SessionTab): number {
    return tab.wall ? (settingsStore.settings?.wallFps ?? 8) : (settingsStore.settings?.fpsCap ?? 30);
  }

  /**
   * 第 attempt 次重连前要等多久：设置里的间隔作为基准，按 2 的幂往后退（间隔、2 倍、4 倍…），最长 60 秒。
   * 服务端刚重启时头几次多半还连不上，退避能少发很多注定失败的请求。
   */
  function retryDelayMs(attempt: number): number {
    const base = Math.max(1, settingsStore.settings?.retryInterval ?? 2);
    return Math.min(base * 2 ** Math.max(0, attempt - 1), MAX_BACKOFF_SECONDS) * 1000;
  }

  async function handleDisconnect(tab: SessionTab): Promise<void> {
    if (tab.status === 'closed') return;
    tab.endedAt = Date.now();
    const cfg = settingsStore.settings;
    const maxRetry = cfg?.reconnect ? cfg.retryTimes : 0;
    // 上一段连接稳定用了很久：这次断线算一次新故障，重试次数从头算
    if (tab.firstFrameAt > 0 && Date.now() - tab.firstFrameAt >= STABLE_SESSION_MS) tab.reconnectAttempt = 0;
    if (tab.reconnectAttempt < maxRetry) {
      tab.status = 'reconnecting';
      tab.reconnectAttempt += 1;
      tab.statusText = `第 ${tab.reconnectAttempt}/${maxRetry} 次自动重连`;
      window.setTimeout(() => {
        void reconnectTab(tab);
      }, retryDelayMs(tab.reconnectAttempt));
      return;
    }
    tab.status = 'closed';
    // 重试次数用完才算彻底断开；文案要说清楚，不能停在上一次的「第 n/3 次」上。
    // 关着自动重连时也要把状态文字换成「已断开」，免得画面上还留着断线前的旧提示
    tab.statusText = maxRetry > 0 ? `已自动重连 ${maxRetry} 次，仍未连上` : '连接已断开';
    lastSummary.value = buildSummary(tab);
  }

  async function reconnectTab(tab: SessionTab): Promise<void> {
    try {
      await ensureBackend();
      let password: string | undefined;
      if (tab.connectionId !== null) {
        const keys = secretKeys(tab.connectionId);
        password = (await secureGet(keys.password)) ?? undefined;
      } else {
        password = adhocMemory.get(tab.startedAt)?.password;
      }
      const adhoc = adhocMemory.get(tab.startedAt)?.input ?? null;
      const resp = await openSession({
        connectionId: tab.connectionId ?? undefined,
        // 临时连接重连时把参数再交一遍（它不入库）
        ...(adhoc && tab.connectionId === null ? { adhoc } : {}),
        password,
        quality: tab.quality,
        fpsCap: fpsCapOf(tab),
      });
      // 会话被后端重建：替换 sessionId（含 UI 标签引用与运行时键）
      const oldId = tab.sessionId;
      const oldRt = runtimeOf(oldId);
      const idx = ui.sessionTabs.indexOf(oldId);
      if (idx >= 0) ui.sessionTabs.splice(idx, 1, resp.sessionId);
      if (ui.activeSessionId === oldId) ui.activeSessionId = resp.sessionId;
      oldRt?.ws.close();
      oldRt?.clipboard.destroy();
      oldRt?.canvas.destroy();
      if (oldRt) runtimes.delete(oldId);
      tab.sessionId = resp.sessionId;
      tab.status = 'connecting';
      tab.endedAt = null;
      // 等真正出画面（firstFrameAt）且稳定一段时间后，重试次数才会归零：
      // 只要把 WebSocket 连上就归零，遇到「连上即断」的服务端会无限重连下去
      tab.firstFrameAt = 0;
      // 帧率是上一段连接的数字，清掉：新连接出画面之前不该显示旧值
      tab.frontFrameCount = 0;
      tab.stats.frontFps = 0;
      tab.clip = emptyClip(); // 到助手的连接随旧会话一起没了：新会话接上后后端会重新告诉状态
      const rt = createRuntime(tab, resp.sessionId);
      rt.canvas.setScaleMode(tab.scale);
      rt.canvas.resize(tab.width || PLACEHOLDER_WIDTH, tab.height || PLACEHOLDER_HEIGHT);
      rt.ws.connect();
    } catch {
      // 第 reconnectAttempt 次尝试失败了：次数还没用完就等一会儿再试下一次（间隔逐次翻倍）
      const cfg = settingsStore.settings;
      const maxRetry = cfg?.reconnect ? cfg.retryTimes : 0;
      if (tab.reconnectAttempt < maxRetry) {
        tab.reconnectAttempt += 1;
        tab.statusText = `第 ${tab.reconnectAttempt}/${maxRetry} 次自动重连`;
        window.setTimeout(() => {
          void reconnectTab(tab);
        }, retryDelayMs(tab.reconnectAttempt));
      } else {
        tab.status = 'closed';
        tab.statusText = maxRetry > 0 ? `已自动重连 ${maxRetry} 次，仍未连上` : '连接已断开';
        lastSummary.value = buildSummary(tab);
      }
    }
  }

  /**
   * 会话彻底断开后用户点「重新连接」：走和首次连接一样的流程（会要密码、确认证书），
   * 连上后替换原来的标签。用户在弹窗里放弃时保持原样。
   */
  async function retrySession(sessionId: string): Promise<void> {
    const tab = tabBySession(sessionId);
    if (!tab) return;
    const connection = tab.connectionId !== null ? (useConnectionsStore().connectionById(tab.connectionId) ?? null) : null;
    const adhoc = adhocMemory.get(tab.startedAt)?.input ?? null;
    // 临时连接的密码只记在内存里，重连时带上，免得再问一遍
    const password = adhocMemory.get(tab.startedAt)?.password;
    const next = await openWithInteractions(connection, adhoc ? { ...adhoc } : null, { quality: tab.quality, wall: tab.wall, password });
    if (!next) return;
    await closeTab(sessionId, false);
    if (!tab.wall) ui.activateSession(next.sessionId);
  }

  /** 再开一条到同一台主机的会话（标签右键「再开一个会话」）；临时连接同样可以复制 */
  async function duplicateSession(sessionId: string): Promise<SessionTab | null> {
    const tab = tabBySession(sessionId);
    if (!tab) return null;
    const connection = tab.connectionId !== null ? (useConnectionsStore().connectionById(tab.connectionId) ?? null) : null;
    const adhoc = adhocMemory.get(tab.startedAt)?.input ?? null;
    const next = await openWithInteractions(connection, adhoc ? { ...adhoc } : null, {
      quality: tab.quality,
      wall: false,
      password: adhocMemory.get(tab.startedAt)?.password,
    });
    if (next) {
      next.scale = tab.scale;
      next.readOnly = tab.readOnly;
      runtimeOf(next.sessionId)?.canvas.setScaleMode(tab.scale);
    }
    return next;
  }

  /**
   * 把快速直连的临时会话存进连接库（默认设为收藏）。会话本身不断开：
   * 标签改挂到新建的连接上，之后重连就用得上连接里保存的密码。
   */
  async function saveAdhocSession(sessionId: string, favorite = true): Promise<Connection | null> {
    const tab = tabBySession(sessionId);
    if (!tab || tab.connectionId !== null) return null;
    const memory = adhocMemory.get(tab.startedAt);
    if (!memory) return null;
    const connection = await useConnectionsStore().addConnection({ ...memory.input, favorite });
    if (memory.password) await secureSet(secretKeys(connection.id).password, memory.password);
    tab.connectionId = connection.id;
    adhocMemory.delete(tab.startedAt);
    return connection;
  }

  function buildSummary(tab: SessionTab): SessionSummary {
    return {
      name: tab.name,
      durationMs: (tab.endedAt ?? Date.now()) - tab.startedAt,
      avgRttMs: tab.rttCount > 0 ? Math.round(tab.rttSum / tab.rttCount) : 0,
      bytesIn: Math.round(tab.bytesIn),
      endedAt: tab.endedAt ?? Date.now(),
    };
  }

  /* ---------- 打开会话 ---------- */

  /** 单次打开尝试（不做交互），失败抛 ApiError */
  async function openOnce(
    connection: Connection | null,
    adhoc: ConnectionInput | null,
    opts: OpenOptions,
  ): Promise<SessionTab> {
    await ensureBackend();
    const name = connection?.name ?? adhoc?.name ?? '远程桌面';
    const host = connection?.host ?? adhoc?.host ?? '';
    const env = connection?.env ?? adhoc?.env ?? 'home';
    const port = connection?.port ?? adhoc?.port ?? 0;
    const connectionId = connection?.id ?? null;

    let password = opts.password;
    let sshPassword = opts.sshPassword;
    if (connectionId !== null) {
      const keys = secretKeys(connectionId);
      if (password === undefined) password = (await secureGet(keys.password)) ?? '';
      if (sshPassword === undefined) sshPassword = (await secureGet(keys.ssh)) ?? '';
    }

    const quality = opts.quality ?? settingsStore.settings?.defaultQuality ?? 'auto';
    const fpsCap = opts.wall ? settingsStore.settings?.wallFps : settingsStore.settings?.fpsCap;
    const req: SessionOpenRequest = connection
      ? {
          connectionId: connection.id,
          password: password || undefined,
          username: connection.username || undefined,
          sshPassword: connection.sshTunnel && sshPassword ? sshPassword : undefined,
          trustFingerprint: opts.trustFingerprint,
          quality,
          fpsCap,
        }
      : {
          adhoc: adhoc as ConnectionInput,
          password: password || undefined,
          username: adhoc?.username || undefined,
          trustFingerprint: opts.trustFingerprint,
          quality,
          fpsCap,
        };
    const resp = await openSession(req);
    // 连上以后「最近连接」里要马上有这台主机，托盘菜单里的「最近连接」也跟着更新
    if (connection) void useConnectionsStore().refreshAfterConnect(connection.id);
    const wall = opts.wall ?? false;
    // 必须是响应式对象：WS 回调会直接改它的字段（状态、分辨率、统计），普通对象改了界面不会跟着变
    const tab = reactive<SessionTab>({
      sessionId: resp.sessionId,
      connectionId,
      name,
      host: `${host}:${port}`,
      env,
      status: 'connecting',
      statusText: '正在建立会话…',
      width: resp.width,
      height: resp.height,
      desktopName: resp.desktopName,
      remoteOs: resp.remoteOs ?? 'other',
      quality,
      scale: settingsStore.settings?.defaultScale ?? 'auto',
      readOnly: env === 'prod',
      wall,
      recording: false,
      keymapMode: connection?.keymapMode ?? 'global',
      keymap: connection?.keymap?.map((row) => ({ ...row })) ?? [],
      firstFrameAt: 0,
      followResize: false,
      ssh: sshTargetOf(connection),
      clip: emptyClip(),
      stats: { fps: 0, frontFps: 0, rttMs: 0, frameMs: 0, kbps: 0, encoding: '' },
      frontFrameCount: 0,
      reconnectAttempt: 0,
      startedAt: Date.now(),
      endedAt: null,
      rttSum: 0,
      rttCount: 0,
      bytesIn: 0,
    });
    tabs.value.push(tab);
    if (adhoc) adhocMemory.set(tab.startedAt, { input: adhoc, password: password || undefined });
    ensureStatsTimer();
    const rt = createRuntime(tab, resp.sessionId);
    rt.canvas.setScaleMode(tab.scale);
    rt.canvas.resize(resp.width || PLACEHOLDER_WIDTH, resp.height || PLACEHOLDER_HEIGHT);
    if (!wall) ui.activateSession(resp.sessionId);
    rt.ws.connect();
    return tab;
  }

  /** 弹「连接失败」对话框，返回用户选的动作；没选（点了叉）返回 null */
  async function showFailure(
    err: ApiError,
    name: string,
    connection: Connection | null,
    override: { title?: string; message?: string } = {},
  ): Promise<'retry' | 'edit' | 'close' | null> {
    const res = (await ui.openDialog('error', {
      title: override.title ?? sessionErrorTitle(err.code),
      code: err.code,
      message: override.message ?? err.message,
      name,
      suggestions: ERROR_SUGGESTIONS[err.code] ?? [],
      connectionId: connection?.id ?? null,
    })) as { action: 'retry' | 'edit' | 'close' } | null;
    return res?.action ?? null;
  }

  /**
   * 打开会话（含完整错误码交互流程）。
   * 用户在弹窗里放弃（关掉密码框、不信任证书、错误对话框里点「关闭 / 编辑连接」）时返回 null，不再重复报错；
   * 其余失败抛出 ApiError 供调用方提示。
   */
  async function openWithInteractions(
    connection: Connection | null,
    adhoc: ConnectionInput | null,
    opts: OpenOptions = {},
  ): Promise<SessionTab | null> {
    const interactive = opts.interactive ?? true;
    // 生产环境二次确认
    if (interactive && settingsStore.settings?.confirmConnect) {
      const env = connection?.env ?? adhoc?.env ?? 'home';
      const name = connection?.name ?? adhoc?.name ?? '';
      if (env === 'prod') {
        try {
          await ElMessageBox.confirm(
            `「${name}」是生产环境主机，请确认本次操作符合变更管理规范。`,
            '连接生产环境',
            { confirmButtonText: '继续连接', cancelButtonText: '取消', type: 'warning' },
          );
        } catch {
          return null;
        }
      }
    }
    let current = { ...opts };
    for (let round = 0; round < 6; round++) {
      try {
        return await openOnce(connection, adhoc, current);
      } catch (err) {
        if (!interactive || !(err instanceof ApiError)) throw err;
        const name = connection?.name ?? adhoc?.name ?? '远程桌面';
        const canSave = connection !== null;
        switch (err.code) {
          case 'password_required':
          case 'auth_failed':
          case 'ssh_auth': {
            // ssh_auth：跳板机拒绝了登录，这里要的是 SSH 密码（或私钥口令），存进密钥库的另一格
            const viaSsh = err.code === 'ssh_auth';
            const res = (await ui.openDialog('password', {
              name,
              host: connection?.host ?? adhoc?.host ?? '',
              canSave,
              reason: err.code,
            })) as { password: string; saveToStore: boolean } | null;
            if (!res || !res.password) {
              current.onDismiss?.(err);
              return null;
            }
            if (res.saveToStore && connection) {
              await secureSet(viaSsh ? secretKeys(connection.id).ssh : secretKeys(connection.id).password, res.password);
            }
            current = viaSsh
              ? { ...current, sshPassword: res.password }
              : { ...current, password: res.password, trustFingerprint: current.trustFingerprint };
            break;
          }
          case 'untrusted_cert':
          case 'cert_changed': {
            if (err.code === 'untrusted_cert' && err.extra['strict'] === true) {
              // 证书策略是「严格拒绝」：点了「信任」后端也不会放行，所以不弹「信任并继续」，改成说明原因的错误框
              const reason = err.str('detail');
              const action = await showFailure(err, name, connection, {
                title: '证书未被信任',
                message: `证书策略是「严格拒绝」，只接受系统信任的证书链签发的证书。这张证书没有通过校验，已拒绝连接。${reason ? `校验结果：${reason}` : ''}`,
              });
              if (action === 'edit' && connection) {
                ui.connectionDrawer = { mode: 'edit', connectionId: connection.id };
              }
              current.onDismiss?.(err);
              return null;
            }
            const res = (await ui.openDialog('cert', {
              name,
              fingerprint: err.str('fingerprint'),
              subject: err.str('subject'),
              previous: err.str('previous'),
              changed: err.code === 'cert_changed',
            })) as { trusted: boolean } | null;
            if (!res?.trusted) {
              current.onDismiss?.(err);
              return null;
            }
            if (connection) {
              await useConnectionsStore().patchConnection(connection.id, {
                trustedFingerprint: err.str('fingerprint'),
              });
            }
            current = { ...current, trustFingerprint: true };
            break;
          }
          case 'unsupported_security':
          case 'host_unreachable':
          case 'ssh_failed':
          case 'protocol_error': {
            const action = await showFailure(err, name, connection);
            if (action === 'retry') break;
            if (action === 'edit' && connection) {
              ui.connectionDrawer = { mode: 'edit', connectionId: connection.id };
            }
            current.onDismiss?.(err);
            return null;
          }
          default:
            throw err;
        }
      }
    }
    throw new ApiError(0, 'too_many_rounds', '连接流程重试次数过多，已中止');
  }

  /** 从连接中心 / 快捷直连打开（带完整交互） */
  function openConnection(connection: Connection): Promise<SessionTab | null> {
    return openWithInteractions(connection, null, {});
  }

  function openAdhoc(host: string, port: number, password?: string): Promise<SessionTab | null> {
    return openWithInteractions(null, adhocInput(host, port), { password });
  }

  /** 不弹任何窗口地打开临时连接：连不上直接抛出错误（自动化与冒烟用） */
  function openAdhocUnattended(host: string, port: number): Promise<SessionTab | null> {
    return openWithInteractions(null, adhocInput(host, port), { interactive: false });
  }

  /* ---------- 会话操作 ---------- */

  function setQuality(sessionId: string, quality: QualityLevel): void {
    const tab = tabBySession(sessionId);
    if (!tab) return;
    tab.quality = quality;
    runtimeOf(sessionId)?.ws.sendQuality(quality);
  }

  function setScale(sessionId: string, scale: ScaleMode): void {
    const tab = tabBySession(sessionId);
    if (!tab) return;
    tab.scale = scale;
    runtimeOf(sessionId)?.canvas.setScaleMode(scale);
  }

  function toggleReadOnly(sessionId: string): void {
    const tab = tabBySession(sessionId);
    if (tab) tab.readOnly = !tab.readOnly;
  }

  function sendResize(sessionId: string, width: number, height: number): void {
    runtimeOf(sessionId)?.ws.sendResize(width, height);
  }

  function markRecording(sessionId: string, on: boolean): void {
    const tab = tabBySession(sessionId);
    if (tab) tab.recording = on;
  }

  /**
   * 分屏墙格子「放大接管」：会话从墙上取下、变成完整的标签页。
   * 画质和帧率上限从分屏墙的省带宽档恢复成常规值，不然接管后还是低画质 8 帧。
   */
  function promoteFromWall(sessionId: string): void {
    const tab = tabBySession(sessionId);
    if (!tab) return;
    if (tab.wall) {
      tab.wall = false;
      tab.quality = settingsStore.settings?.defaultQuality ?? 'auto';
      const rt = runtimeOf(sessionId);
      rt?.ws.sendQuality(tab.quality);
      rt?.ws.sendFps(fpsCapOf(tab));
    }
    ui.activateSession(sessionId);
  }

  /** 标签栏拖动排序后的新顺序（只包含普通标签）：会话列表排成同样的顺序，分屏墙的会话留在后面 */
  function reorderTabs(order: string[]): void {
    const rank = new Map(order.map((id, index) => [id, index]));
    const key = (tab: SessionTab) => rank.get(tab.sessionId) ?? order.length;
    tabs.value = [...tabs.value].sort((a, b) => key(a) - key(b));
  }

  /** 关闭标签（可选展示会话小结） */
  async function closeTab(sessionId: string, showSummary = true): Promise<void> {
    const tab = tabBySession(sessionId);
    if (!tab) return;
    tab.status = 'closed';
    tab.endedAt = tab.endedAt ?? Date.now();
    const rt = runtimeOf(sessionId);
    rt?.ws.close();
    rt?.clipboard.destroy();
    runtimes.delete(sessionId);
    const summary = buildSummary(tab);
    lastSummary.value = summary;
    void closeSession(sessionId).catch(() => undefined);
    adhocMemory.delete(tab.startedAt);
    ui.closeSessionTab(sessionId);
    tabs.value = tabs.value.filter((t) => t.sessionId !== sessionId);
    if (showSummary && !tab.wall) {
      await ui.openDialog('summary', { ...summary });
    }
  }

  /* ---------- 键位映射配置 ---------- */

  /** 会话自己的映射优先（连接里单独设置过），否则用「设置 → 键位映射」里的全局配置 */
  function keymapConfig(tab?: SessionTab | null): KeymapConfig {
    const localMac = navigator.platform.toLowerCase().includes('mac');
    const remoteMac = tab?.remoteOs === 'mac';
    if (tab && tab.keymapMode === 'native') return createKeymapConfig('native', [], localMac, remoteMac);
    if (tab && tab.keymapMode === 'custom' && tab.keymap.length > 0) return createKeymapConfig('custom', tab.keymap, localMac, remoteMac);
    const s = settingsStore.settings;
    return createKeymapConfig(s?.keymapPreset ?? 'office', s?.keymap ?? [], localMac, remoteMac);
  }

  function stopAll(): void {
    for (const [id, rt] of runtimes) {
      rt.ws.close();
      rt.clipboard.destroy();
      runtimes.delete(id);
    }
    tabs.value = [];
    adhocMemory.clear();
    if (statsTimer !== null) {
      window.clearInterval(statsTimer);
      statsTimer = null;
    }
    // 会话全没了却还停在会话页（会是一片空白）：回到连接中心
    if (ui.view === 'session' && ui.sessionTabs.length === 0) ui.switchView('connections');
  }

  return {
    tabs,
    lastSummary,
    tabBySession,
    tabByConnection,
    reorderTabs,
    wallTabByConnection,
    wallTabs,
    runtimeOf,
    openConnection,
    openAdhoc,
    openAdhocUnattended,
    openWithInteractions,
    setQuality,
    setScale,
    toggleReadOnly,
    sendResize,
    markRecording,
    clipPair,
    clipRetry,
    clipForget,
    clipRefresh,
    clipPush,
    clipPull,
    closeTab,
    reconnectTab,
    retrySession,
    duplicateSession,
    saveAdhocSession,
    promoteFromWall,
    keymapConfig,
    stopAll,
  };
});
