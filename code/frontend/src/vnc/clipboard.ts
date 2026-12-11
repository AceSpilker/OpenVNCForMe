/**
 * 双向剪贴板同步（契约的两条通道）：
 *  1. VNC ServerCutText：会话 WS 文本帧 {type:'clipboard', text} → 写入系统剪贴板（接收）；
 *  2. ClientCutText：会话 WS 二进制帧 0x05 → 发送（本地 → 远程）。
 * 发送侧三个触发源：
 *  - 系统剪贴板轮询（Electron 桥 / Web Clipboard API，权限受限时自动停轮询）；
 *  - 会话画布上的 paste 事件（Ctrl+V 粘贴直接转发）；
 *  - 手动发送（中文输入辅助框「剪贴板粘贴」）。
 * clipMode：both（双向）/ send / recv / off。
 */
import type { ServerMessage } from '@shared/protocol';
import type { SessionWsClient } from '@/api/sessionWs';
import { readClipboardText } from '@/services/saveFile';

export type ClipMode = 'both' | 'send' | 'recv' | 'off';

export interface ClipboardSyncOptions {
  ws: SessionWsClient;
  clipMode(): ClipMode;
  /** 收到远程剪贴板（用于 UI 提示，可选） */
  onRemoteClipboard?(text: string): void;
  /** 发送出错提示（可选） */
  onError?(message: string): void;
}

/** 发出去之后多久以内到达的、包含原文的远程剪贴板算回声 */
const ECHO_WINDOW_MS = 3000;

/** 本应用最近一次写进系统剪贴板的内容：所有会话共用一份 */
let lastAppWrite = '';

/** 多久看一次系统剪贴板。复制完到发往远程的等待时间主要取决于它，所以取得比帧间隔的量级还短 */
const POLL_INTERVAL_MS = 400;

/**
 * 系统剪贴板轮询器，所有会话共用一个：读一次，分发给每个订阅的会话。
 * 每个会话各读一遍的话，开几个会话每秒就多读几次剪贴板，而剪贴板的内容对所有会话是同一份。
 */
interface PollSubscriber {
  /** 现在用不用得上剪贴板里的文字（剪贴板同步关着、或者只收不发时用不着，就不去读了） */
  wants(): boolean;
  onText(text: string): void;
  /** 读不到剪贴板（浏览器里没给权限）：别再指望轮询 */
  onUnavailable(): void;
}

const subscribers = new Set<PollSubscriber>();
let pollTimer: number | null = null;
let reading = false; // 上一次还没读完就不叠加：读是异步的，剪贴板大的时候一次要读一阵

function subscribePolling(sub: PollSubscriber): void {
  subscribers.add(sub);
  if (pollTimer === null) pollTimer = window.setInterval(() => void pollShared(), POLL_INTERVAL_MS);
}

function unsubscribePolling(sub: PollSubscriber): void {
  subscribers.delete(sub);
  if (subscribers.size === 0 && pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function pollShared(): Promise<void> {
  if (reading || ![...subscribers].some((sub) => sub.wants())) return;
  reading = true;
  let text: string | null = await readClipboardText().catch(() => null);
  reading = false;
  if (text === null) {
    for (const sub of subscribers) sub.onUnavailable();
    return;
  }
  for (const sub of [...subscribers]) if (sub.wants()) sub.onText(text);
}

export class ClipboardSync implements PollSubscriber {
  /** 我们认为远程剪贴板现在装着的文字：发过去什么就是什么，它自己报来什么就是什么 */
  private expectedRemote = '';
  private lastSent = { text: '', at: 0 };
  private pollingAvailable = true;

  constructor(private readonly opts: ClipboardSyncOptions) {}

  /** 处理来自会话 WS 的文本帧；返回 true 表示已消费 */
  handleServerMessage(msg: ServerMessage): boolean {
    if (msg.type !== 'clipboard') return false;
    const mode = this.opts.clipMode();
    if (mode === 'off' || mode === 'send') return true;
    const sent = this.lastSent;
    if (sent.text && Date.now() - sent.at < ECHO_WINDOW_MS && msg.text.includes(sent.text)) {
      // 远程回告的是我们刚发过去的内容（有的服务端会原样回告，有的会加前缀、改换行）：
      // 这是回声，不能再写回系统剪贴板，否则几个会话之间会来回放大
      return true;
    }
    this.expectedRemote = msg.text;
    void this.writeSystem(msg.text);
    this.opts.onRemoteClipboard?.(msg.text);
    return true;
  }

  private async writeSystem(text: string): Promise<void> {
    const bridge = typeof window !== 'undefined' ? window.ovnc : undefined;
    // 先记下再写：写是异步的，别的会话的轮询可能赶在写完之前就读到了新内容
    lastAppWrite = text;
    try {
      if (bridge) {
        await bridge.clipboard.writeText(text);
      } else if (navigator.clipboard) {
        await navigator.clipboard.writeText(text);
      }
    } catch {
      // 剪贴板写入失败不阻断会话
    }
  }

  /** 发送文本到远程剪贴板（0x05 帧） */
  send(text: string): void {
    const mode = this.opts.clipMode();
    if (mode === 'off' || mode === 'recv') return;
    if (!text) return;
    this.expectedRemote = text;
    this.lastSent = { text, at: Date.now() };
    this.opts.ws.sendClipboard(text);
  }

  /** 粘贴事件转发：Ctrl+V 时直接把剪贴板文本发往远程 */
  handlePaste(text: string): boolean {
    const mode = this.opts.clipMode();
    if (mode === 'off' || mode === 'recv') return false;
    if (!text) return false;
    this.send(text);
    return true;
  }

  /** 加入共用的剪贴板轮询（本地 → 远程自动同步） */
  startPolling(): void {
    this.stopPolling();
    if (!this.pollingAvailable) return;
    subscribePolling(this);
  }

  stopPolling(): void {
    unsubscribePolling(this);
  }

  wants(): boolean {
    const mode = this.opts.clipMode();
    return mode !== 'off' && mode !== 'recv';
  }

  onUnavailable(): void {
    // 浏览器里没给读取权限：这个会话不再参加轮询，免得每轮都去撞一次
    this.pollingAvailable = false;
    this.stopPolling();
  }

  /** 轮询器读到了系统剪贴板现在的文字 */
  onText(text: string): void {
    if (!text || text === this.expectedRemote || text === lastAppWrite) return;
    // 是在本机新复制的（或者别的本地程序改了剪贴板），远程还没有：发过去。
    // 和「上次发过的」比不行——远程的剪贴板之后可能已经变了，同一段文字再复制一次还得再发
    this.send(text);
  }

  destroy(): void {
    this.stopPolling();
  }
}
