import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  BackendConfig,
  CloseBehavior,
  DownloadProgress,
  DownloadResult,
  F11State,
  OvncBridge,
  SaveFileRequest,
  SaveResult,
  UpdateOptions,
  UpdateStatus,
} from '../../shared/electron';

/**
 * 通过 contextBridge 暴露 window.ovnc，接口与 shared/electron.ts 的 OvncBridge 逐字一致。
 * - 全部方法返回 Promise（on* 返回取消订阅函数）
 * - 只穿过可克隆数据与函数，不传 Node 对象 / EventEmitter / 类实例
 * - shared 契约仅作类型引用（import type），不产生运行时依赖
 */

/** app.platform / app.version / app.isPackaged 是同步属性：platform 取自 process，其余一次性同步获取 */
const appInfo = ipcRenderer.sendSync('app:info') as { version: string; isPackaged: boolean };

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, payload: T): void => {
    cb(payload);
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const ovnc: OvncBridge = {
  backend: {
    get: (): Promise<BackendConfig | null> => ipcRenderer.invoke('backend:get'),
    onReady: (cb: (cfg: BackendConfig) => void) => subscribe<BackendConfig>('backend:ready', cb),
    onFailed: (cb: (message: string) => void) => subscribe<string>('backend:failed', cb),
  },

  secureStore: {
    get: (key: string): Promise<string | null> => ipcRenderer.invoke('secure-store:get', key),
    set: (key: string, value: string): Promise<void> => ipcRenderer.invoke('secure-store:set', key, value),
    delete: (key: string): Promise<void> => ipcRenderer.invoke('secure-store:delete', key),
    deletePrefix: (prefix: string): Promise<void> => ipcRenderer.invoke('secure-store:delete-prefix', prefix),
    isAvailable: (): Promise<boolean> => ipcRenderer.invoke('secure-store:is-available'),
  },

  app: {
    platform: process.platform,
    version: appInfo.version,
    isPackaged: appInfo.isPackaged,
    minimize: (): Promise<void> => ipcRenderer.invoke('app:minimize'),
    toggleMaximize: (): Promise<void> => ipcRenderer.invoke('app:toggle-maximize'),
    close: (mode?: 'tray' | 'quit'): Promise<void> => ipcRenderer.invoke('app:close', mode),
    quit: (): Promise<void> => ipcRenderer.invoke('app:quit'),
    setCloseBehavior: (behavior: CloseBehavior): Promise<void> => ipcRenderer.invoke('app:set-close-behavior', behavior),
    onCloseRequested: (cb: () => void): () => void => subscribe<void>('app:close-requested', cb),
    setFullscreen: (on: boolean): Promise<void> => ipcRenderer.invoke('app:set-fullscreen', on),
    isFullscreen: (): Promise<boolean> => ipcRenderer.invoke('app:is-fullscreen'),
    onFullscreen: (cb: (on: boolean) => void) => subscribe<boolean>('app:fullscreen-changed', cb),
    f11State: (): Promise<F11State> => ipcRenderer.invoke('app:f11-state'),
    f11Release: (): Promise<F11State> => ipcRenderer.invoke('app:f11-release'),
    f11Restore: (): Promise<F11State> => ipcRenderer.invoke('app:f11-restore'),
    openExternal: (url: string): Promise<void> => ipcRenderer.invoke('app:open-external', url),
    getLaunchAtLogin: (): Promise<boolean> => ipcRenderer.invoke('app:get-launch-at-login'),
    setLaunchAtLogin: (on: boolean): Promise<void> => ipcRenderer.invoke('app:set-launch-at-login', on),
    readFile: (filters?: { name: string; extensions: string[] }[]) =>
      ipcRenderer.invoke('app:read-file', filters) as Promise<
        { canceled: true } | { canceled: false; name: string; bytes: Uint8Array }
      >,
    saveFile: (opts: SaveFileRequest): Promise<SaveResult> => ipcRenderer.invoke('app:save-file', opts),
    showItemInFolder: (path: string): Promise<void> => ipcRenderer.invoke('app:show-item-in-folder', path),
    download: (opts: { url: string; defaultName: string; directory?: string }): Promise<DownloadResult> =>
      ipcRenderer.invoke('app:download', opts),
    readLog: (maxBytes?: number): Promise<string> => ipcRenderer.invoke('app:read-log', maxBytes),
    onDownloadProgress: (cb: (progress: DownloadProgress) => void): () => void =>
      subscribe<DownloadProgress>('app:download-progress', cb),
  },

  clipboard: {
    readText: (): Promise<string> => ipcRenderer.invoke('clipboard:read-text'),
    writeText: (text: string): Promise<void> => ipcRenderer.invoke('clipboard:write-text', text),
    writeImage: (bytes: Uint8Array): Promise<void> => ipcRenderer.invoke('clipboard:write-image', bytes),
  },

  tray: {
    setEntries: (entries: { id: number; name: string }[]): Promise<void> =>
      ipcRenderer.invoke('tray:set-entries', entries),
    onConnect: (cb: (connectionId: number) => void): () => void => subscribe<number>('tray:connect', cb),
    onLock: (cb: () => void): () => void => subscribe<void>('tray:lock', cb),
  },

  updater: {
    check: (): Promise<void> => ipcRenderer.invoke('updater:check'),
    download: (): Promise<void> => ipcRenderer.invoke('updater:download'),
    install: (): Promise<void> => ipcRenderer.invoke('updater:install'),
    getStatus: (): Promise<UpdateStatus> => ipcRenderer.invoke('updater:get-status'),
    onStatus: (cb: (s: UpdateStatus) => void) => subscribe<UpdateStatus>('updater:status', cb),
    setOptions: (opts: UpdateOptions): Promise<void> => ipcRenderer.invoke('updater:set-options', opts),
  },
};

contextBridge.exposeInMainWorld('ovnc', ovnc);
