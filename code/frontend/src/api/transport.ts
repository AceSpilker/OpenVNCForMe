/**
 * 后端地址与令牌解析。
 *  - Electron：window.ovnc.backend 提供 baseUrl 与随机 token，需等待就绪事件；
 *  - Web 开发模式：使用相对路径（由 Vite 代理转发并注入 X-App-Token）。
 */
import { reactive } from 'vue';

export interface BackendEndpoint {
  baseUrl: string;
  token: string;
}

export type TransportStatus = 'connecting' | 'ready' | 'failed';

interface TransportState {
  status: TransportStatus;
  error: string;
  endpoint: BackendEndpoint;
  /** 是否运行在 Electron（window.ovnc 存在） */
  desktop: boolean;
}

export const transport = reactive<TransportState>({
  status: 'connecting',
  error: '',
  endpoint: { baseUrl: '', token: '' },
  desktop: typeof window !== 'undefined' && !!window.ovnc,
});

let readyPromise: Promise<BackendEndpoint> | null = null;

/** 幂等地等待后端就绪；失败时把 transport 置为 failed 并抛出 */
export function ensureBackend(): Promise<BackendEndpoint> {
  if (transport.status === 'ready') return Promise.resolve(transport.endpoint);
  if (!readyPromise) {
    readyPromise = resolveEndpoint()
      .then((endpoint) => {
        transport.endpoint = endpoint;
        transport.status = 'ready';
        transport.error = '';
        return endpoint;
      })
      .catch((err: unknown) => {
        readyPromise = null;
        transport.status = 'failed';
        transport.error = err instanceof Error ? err.message : String(err);
        throw err;
      });
  }
  return readyPromise;
}

/** 用户点击「重试」 */
export function retryBackend(): Promise<BackendEndpoint> {
  transport.status = 'connecting';
  transport.error = '';
  return ensureBackend();
}

function resolveEndpoint(): Promise<BackendEndpoint> {
  const bridge = typeof window !== 'undefined' ? window.ovnc : undefined;
  if (!bridge) {
    // Web 开发模式：相对路径 + Vite 代理注入 token
    return Promise.resolve({ baseUrl: '', token: '' });
  }
  return bridge.backend.get().then((cfg) => {
    if (cfg) return cfg;
    // 后端尚未就绪：等待 onReady / onFailed
    return new Promise<BackendConfigLike>((res, rej) => {
      const offReady = bridge.backend.onReady((c) => {
        offReady();
        offFailed();
        res(c);
      });
      const offFailed = bridge.backend.onFailed((message) => {
        offReady();
        offFailed();
        rej(new Error(message || '本地服务启动失败'));
      });
    });
  });
}

interface BackendConfigLike {
  baseUrl: string;
  token: string;
}

/** 由 http baseUrl 推导 WebSocket baseUrl（file:// 之外均为 http://127.0.0.1:port） */
export function wsBaseUrl(endpoint: BackendEndpoint): string {
  const base = endpoint.baseUrl;
  if (!base) {
    // Web 开发模式：跟随页面 origin
    const proto = typeof location !== 'undefined' && location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}`;
  }
  return base.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
}

/** 发起一次 REST 请求前确保后端就绪（供 rest.ts 使用） */
export async function requireEndpoint(): Promise<BackendEndpoint> {
  await ensureBackend();
  return transport.endpoint;
}
