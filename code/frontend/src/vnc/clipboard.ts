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

export class ClipboardSync {
  private lastLocal = '';
  private lastRemote = '';
  private lastSent = { text: '', at: 0 };
  private pollTimer: number | null = null;
  private pollingAvailable = true;

  constructor(private readonly opts: ClipboardSyncOptions) {}

  /** 处理来自会话 WS 的文本帧；返回 true 表示已消费 */
  handleServerMessage(msg: ServerMessage): boolean {
    if (msg.type !== 'clipboard') return false;
    const mode = this.opts.clipMode();
    if (mode === 'off' || mode === 'send') return true;
    this.lastRemote = msg.text;
    const sent = this.lastSent;
    if (sent.text && Date.now() - sent.at < ECHO_WINDOW_MS && msg.text.includes(sent.text)) {
      // 远程回告的是我们刚发过去的内容（有的服务端会原样回告，有的会加前缀、改换行）：
      // 这是回声，不能再写回系统剪贴板，否则几个会话之间会来回放大
      return true;
    }
    void this.writeSystem(msg.text);
    this.opts.onRemoteClipboard?.(msg.text);
    return true;
  }

  private async writeSystem(text: string): Promise<void> {
    const bridge = typeof window !== 'undefined' ? window.ovnc : undefined;
    try {
      if (bridge) {
        await bridge.clipboard.writeText(text);
      } else if (navigator.clipboard) {
        await navigator.clipboard.writeText(text);
      }
      lastAppWrite = text;
    } catch {
      // 剪贴板写入失败不阻断会话
    }
  }

  /** 发送文本到远程剪贴板（0x05 帧） */
  send(text: string): void {
    const mode = this.opts.clipMode();
    if (mode === 'off' || mode === 'recv') return;
    if (!text) return;
    this.lastLocal = text;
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

  /** 启动系统剪贴板轮询（本地 → 远程自动同步） */
  startPolling(intervalMs = 2000): void {
    this.stopPolling();
    if (!this.pollingAvailable) return;
    this.pollTimer = window.setInterval(() => {
      void this.pollOnce();
    }, intervalMs);
  }

  stopPolling(): void {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async pollOnce(): Promise<void> {
    const mode = this.opts.clipMode();
    if (mode === 'off' || mode === 'recv') return;
    const text = await readClipboardText();
    if (text === null) {
      // Web 模式无读取权限：停止轮询避免反复报错
      this.pollingAvailable = false;
      this.stopPolling();
      return;
    }
    // 本应用自己刚写进系统剪贴板的内容（来自另一个会话的远程剪贴板）不再发回远程
    if (text && text !== this.lastLocal && text !== this.lastRemote && text !== lastAppWrite) {
      this.lastLocal = text;
      this.lastSent = { text, at: Date.now() };
      this.opts.ws.sendClipboard(text);
    }
  }

  destroy(): void {
    this.stopPolling();
  }
}
