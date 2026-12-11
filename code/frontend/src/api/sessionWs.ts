/**
 * 会话 WebSocket 客户端：GET /ws/session/{sessionId}
 * 文本帧 = JSON ServerMessage；二进制帧 = 画面帧：以 'OVF2' 开头的是没压缩的帧，
 * 其余是 zlib 压缩的帧（解压后以 'OVF2' 或旧版 'OVF1' 开头）。
 * 字节布局见 shared/protocol.ts「WebSocket 协议」（小端）。
 */
import {
  FRAME_HEADER_SIZE,
  FRAME_RECT_HEADER_SIZE,
  type QualityLevel,
  type ServerMessage,
} from '@shared/protocol';
import { wsBaseUrl, type BackendEndpoint } from './transport';

export interface FrameRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ParsedFrame {
  frameId: number;
  fbWidth: number;
  fbHeight: number;
  rects: FrameRect[];
  /** 所有矩形像素的 RGBA8888 连续数据（行主序，无行对齐） */
  pixels: Uint8Array;
}

export interface SessionWsHandlers {
  onOpen(): void;
  onServerMessage(msg: ServerMessage): void;
  onFrame(frame: ParsedFrame): void;
  onClose(info: { code: number; reason: string; remote: boolean }): void;
  onTransportError(message: string): void;
}

const MAGIC = 0x32_46_56_4f; // 'OVF2' 小端读取 (O=0x4f,V=0x56,F=0x46,2=0x32)
const MAGIC_V1 = 0x31_46_56_4f; // 旧版后端的 'OVF1'
const MAGIC_OFFSET = 0; // 魔数在帧头的位置

function isMagic(data: Uint8Array, magic: number): boolean {
  if (data.length < 4) return false;
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(MAGIC_OFFSET, true) === magic;
}

/** zlib(deflate 容器) 解压。不经过 Blob：数据直接写进解压流，少拷贝一次 */
async function inflate(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate');
  const writer = ds.writable.getWriter();
  const written = writer.write(data).then(() => writer.close());
  // 数据损坏时读出那一边也会报错，由调用方统一处理；这里只保证不留一个没人处理的拒绝
  written.catch(() => undefined);
  const buf = await new Response(ds.readable).arrayBuffer();
  await written;
  return new Uint8Array(buf);
}

/**
 * 解析画面帧（小端）：
 *   'OVF2' | u16 frameId | u16 rectCount | u16 fbWidth | u16 fbHeight
 *   | rectCount × (u16 x, u16 y, u16 w, u16 h) | 依次为每个矩形的 RGBA8888 像素
 * 任一字段越界、或像素总长与矩形声明不符，都当作坏帧丢弃。
 */
function parseFrame(data: Uint8Array): ParsedFrame | null {
  if (data.length < FRAME_HEADER_SIZE) return null;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== MAGIC && magic !== MAGIC_V1) return null;
  const frameId = dv.getUint16(4, true);
  const rectCount = dv.getUint16(6, true);
  const fbWidth = dv.getUint16(8, true);
  const fbHeight = dv.getUint16(10, true);
  const rects: FrameRect[] = [];
  let pixelBytes = 0;
  let p = FRAME_HEADER_SIZE;
  for (let i = 0; i < rectCount; i++) {
    if (p + FRAME_RECT_HEADER_SIZE > data.length) return null;
    rects.push({
      x: dv.getUint16(p, true),
      y: dv.getUint16(p + 2, true),
      w: dv.getUint16(p + 4, true),
      h: dv.getUint16(p + 6, true),
    });
    pixelBytes += rects[i].w * rects[i].h * 4;
    p += FRAME_RECT_HEADER_SIZE;
  }
  if (p + pixelBytes !== data.length) return null;
  return { frameId, fbWidth, fbHeight, rects, pixels: data.subarray(p) };
}

export class SessionWsClient {
  private ws: WebSocket | null = null;
  private manualClose = false;
  /** 串行化二进制帧处理（解压是异步的，保证绘制顺序 = 接收顺序） */
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly endpoint: BackendEndpoint,
    private readonly sessionId: string,
    private readonly handlers: SessionWsHandlers,
  ) {}

  get isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  connect(): void {
    this.manualClose = false;
    const url = `${wsBaseUrl(this.endpoint)}/ws/session/${encodeURIComponent(this.sessionId)}?token=${encodeURIComponent(this.endpoint.token)}`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      this.handlers.onTransportError(err instanceof Error ? err.message : String(err));
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => this.handlers.onOpen();
    ws.onmessage = (ev: MessageEvent) => {
      if (typeof ev.data === 'string') {
        this.handleText(ev.data);
      } else {
        const buf = ev.data instanceof ArrayBuffer ? ev.data : null;
        if (buf === null) return;
        // 串行化：按接收顺序解压并绘制
        this.chain = this.chain.then(() => this.processBinary(buf)).catch(() => undefined);
      }
    };
    ws.onerror = () => {
      this.handlers.onTransportError('会话通道连接错误');
    };
    ws.onclose = (ev: CloseEvent) => {
      this.ws = null;
      this.handlers.onClose({ code: ev.code, reason: ev.reason, remote: !this.manualClose });
    };
  }

  private handleText(raw: string): void {
    let msg: ServerMessage;
    try {
      // 边界断言：文本帧由后端按契约发出
      msg = JSON.parse(raw) as ServerMessage;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof (msg as { type?: unknown }).type !== 'string') return;
    this.handlers.onServerMessage(msg);
  }

  private async processBinary(buf: ArrayBuffer): Promise<void> {
    try {
      // 消息本身以 'OVF2' 开头：没压缩的帧，直接解析；其余是 zlib 压缩的
      const message = new Uint8Array(buf);
      const data = isMagic(message, MAGIC) ? message : await inflate(message);
      const frame = parseFrame(data);
      if (frame) this.handlers.onFrame(frame);
    } catch {
      this.handlers.onTransportError('画面帧解压失败');
    }
  }

  close(): void {
    this.manualClose = true;
    const ws = this.ws;
    this.ws = null;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      try {
        ws.close(1000, 'client-close');
      } catch {
        // 忽略关闭异常
      }
    }
  }

  private sendBinary(bytes: Uint8Array): void {
    if (!this.isOpen) return;
    this.ws!.send(bytes);
  }

  private sendText(json: Record<string, unknown>): void {
    if (!this.isOpen) return;
    this.ws!.send(JSON.stringify(json));
  }

  /** 0x01 键盘事件 [u8 0x01][u8 down][u32 keysym] */
  sendKey(down: boolean, keysym: number): void {
    const buf = new Uint8Array(6);
    const dv = new DataView(buf.buffer);
    buf[0] = 0x01;
    buf[1] = down ? 1 : 0;
    dv.setUint32(2, keysym >>> 0, true);
    this.sendBinary(buf);
  }

  /** 0x02 指针事件 [u8 0x02][u8 buttonMask][u16 x][u16 y]（远程帧缓冲坐标） */
  sendPointer(buttonMask: number, x: number, y: number): void {
    const buf = new Uint8Array(6);
    const dv = new DataView(buf.buffer);
    buf[0] = 0x02;
    buf[1] = buttonMask & 0xff;
    dv.setUint16(2, Math.max(0, Math.min(0xffff, Math.round(x))), true);
    dv.setUint16(4, Math.max(0, Math.min(0xffff, Math.round(y))), true);
    this.sendBinary(buf);
  }

  /** 文件剪贴板的请求（helper.*，见 shared/protocol.ts 里 ClipShare 一节的注释） */
  sendHelper(message: Record<string, unknown>): void {
    this.sendText(message);
  }

  /** 0x03 帧确认 [u8 0x03][u16 frameId]（渲染完成后回执）。后端等回执到了才发下一帧，必须每帧都回 */
  sendFrameAck(frameId: number): void {
    const buf = new Uint8Array(3);
    const dv = new DataView(buf.buffer);
    buf[0] = 0x03;
    dv.setUint16(1, frameId & 0xffff, true);
    this.sendBinary(buf);
  }

  /** 0x05 剪贴板 [u8 0x05][u32 byteLen][UTF-8 bytes] */
  sendClipboard(text: string): void {
    const payload = new TextEncoder().encode(text);
    const buf = new Uint8Array(5 + payload.length);
    const dv = new DataView(buf.buffer);
    buf[0] = 0x05;
    dv.setUint32(1, payload.length, true);
    buf.set(payload, 5);
    this.sendBinary(buf);
  }

  /** 画质档位 */
  sendQuality(level: QualityLevel): void {
    this.sendText({ type: 'quality', level });
  }

  /** 帧率上限（分屏墙降低帧率） */
  sendFps(value: number): void {
    this.sendText({ type: 'fps', value });
  }

  /** 请求远程改分辨率（ExtendedDesktopSize） */
  sendResize(width: number, height: number): void {
    this.sendText({ type: 'resize', width, height });
  }

  sendPing(t: number): void {
    this.sendText({ type: 'ping', t });
  }
}
