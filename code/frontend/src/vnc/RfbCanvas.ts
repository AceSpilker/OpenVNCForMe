/**
 * 远程帧缓冲画布。
 * 内部 canvas 像素尺寸 = 远程分辨率；显示尺寸（CSS）由缩放模式决定：
 *  - auto：自适应容器并保持宽高比；
 *  - 100%：1:1 原始像素；
 *  - fill：铺满容器（可能变形）。
 * 鼠标坐标按 canvas 实际渲染尺寸反算为远程坐标。
 */
import type { ParsedFrame } from '@/api/sessionWs';

export type ScaleMode = 'auto' | '100%' | 'fill';

export interface RfbCanvasHandlers {
  /** 远程分辨率变化（frameinfo / ready），已重建画布 */
  onRemoteResize?(width: number, height: number): void;
  /** 帧全部矩形绘制完成（供发送 0x03 帧确认） */
  onFrameRendered?(frameId: number): void;
}

export class RfbCanvas {
  readonly el: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private fbWidth = 0;
  private fbHeight = 0;
  private scaleMode: ScaleMode = 'auto';

  constructor(handlers: RfbCanvasHandlers = {}) {
    this.el = document.createElement('canvas');
    this.el.className = 'remote-canvas';
    this.el.tabIndex = 0;
    const ctx = this.el.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('无法创建 2D 画布上下文');
    this.ctx = ctx;
    this.handlers = handlers;
    this.ctx.imageSmoothingEnabled = true;
  }

  private handlers: RfbCanvasHandlers;

  get width(): number {
    return this.fbWidth;
  }

  get height(): number {
    return this.fbHeight;
  }

  /** 建立或重建画布（远程分辨率变化） */
  resize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    this.fbWidth = width;
    this.fbHeight = height;
    this.el.width = width;
    this.el.height = height;
    this.ctx.fillStyle = '#0f172a';
    this.ctx.fillRect(0, 0, width, height);
    this.handlers.onRemoteResize?.(width, height);
  }

  setScaleMode(mode: ScaleMode): void {
    this.scaleMode = mode;
  }

  /** 按缩放模式计算 CSS 显示尺寸 */
  computeDisplaySize(containerW: number, containerH: number): { cssW: number; cssH: number } {
    if (this.fbWidth <= 0 || this.fbHeight <= 0) return { cssW: 0, cssH: 0 };
    if (this.scaleMode === '100%') return { cssW: this.fbWidth, cssH: this.fbHeight };
    if (this.scaleMode === 'fill') return { cssW: containerW, cssH: containerH };
    const scale = Math.min(containerW / this.fbWidth, containerH / this.fbHeight, 4);
    return { cssW: Math.max(1, Math.round(this.fbWidth * scale)), cssH: Math.max(1, Math.round(this.fbHeight * scale)) };
  }

  /** 应用 CSS 显示尺寸（容器变化时由视图调用） */
  applyDisplaySize(containerW: number, containerH: number): void {
    const { cssW, cssH } = this.computeDisplaySize(containerW, containerH);
    this.el.style.width = `${cssW}px`;
    this.el.style.height = `${cssH}px`;
  }

  /** 绘制一帧的所有矩形；完成后回调 onFrameRendered */
  drawFrame(frame: ParsedFrame): void {
    if (frame.fbWidth > 0 && (frame.fbWidth !== this.fbWidth || frame.fbHeight !== this.fbHeight)) {
      this.resize(frame.fbWidth, frame.fbHeight);
    }
    if (this.fbWidth <= 0) this.resize(frame.fbWidth || 1, frame.fbHeight || 1);
    const dv = frame.pixels.byteOffset;
    let offset = 0;
    for (const rect of frame.rects) {
      const len = rect.w * rect.h * 4;
      if (offset + len > frame.pixels.length) break;
      if (rect.w > 0 && rect.h > 0) {
        // 边界断言：pixels 来自 DecompressionStream 输出的独立 ArrayBuffer（非 SharedArrayBuffer）
        const data = new Uint8ClampedArray(frame.pixels.buffer as ArrayBuffer, dv + offset, len);
        try {
          const img = new ImageData(data, rect.w, rect.h);
          this.ctx.putImageData(img, rect.x, rect.y);
        } catch {
          // 坏矩形直接跳过
        }
      }
      offset += len;
    }
    this.handlers.onFrameRendered?.(frame.frameId);
  }

  /** 客户端事件坐标 → 远程帧缓冲坐标（已按渲染尺寸换算并 clamp） */
  clientToRemote(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    const x = ((clientX - rect.left) / rect.width) * this.fbWidth;
    const y = ((clientY - rect.top) / rect.height) * this.fbHeight;
    return {
      x: Math.max(0, Math.min(this.fbWidth - 1, Math.round(x))),
      y: Math.max(0, Math.min(this.fbHeight - 1, Math.round(y))),
    };
  }

  toDataUrl(): string {
    return this.el.toDataURL('image/png');
  }

  toBlob(): Promise<Blob> {
    return new Promise((resolve, reject) => {
      this.el.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('画布导出失败'))),
        'image/png',
      );
    });
  }

  /** 录屏用：捕获画布视频流 */
  captureStream(fps?: number): MediaStream {
    return this.el.captureStream(fps);
  }

  destroy(): void {
    this.el.width = 0;
    this.el.height = 0;
    this.el.remove();
  }
}
