/**
 * Electron 通过 contextBridge 暴露给渲染进程的桥接对象类型（window.ovnc）。
 * Web 开发模式下 window.ovnc 不存在，渲染进程需自行降级（内存密钥库、浏览器剪贴板与下载）。
 */

export type CloseBehavior = 'tray' | 'quit' | 'ask';

export interface BackendConfig {
  /** 例如 http://127.0.0.1:52341 */
  baseUrl: string;
  /** 每次启动随机生成，REST / WS 鉴权用 */
  token: string;
}

export interface SaveFileRequest {
  defaultName: string;
  /** 文本内容（按 UTF-8 写入） */
  content?: string;
  /**
   * 二进制内容：字节原样交给主进程写盘。截图、录屏、备份都走这里——
   * 不转 base64 文本，几百 MB 的录屏不会让内存和耗时翻几倍，也不会因为 MIME 类型带参数而出错
   */
  bytes?: Uint8Array;
}

export interface SaveResult {
  ok: boolean;
  canceled?: boolean;
  path?: string;
  error?: string;
}

/** 下载进度；total 未知时为 -1。url 用来把进度对上具体是哪一次下载 */
export interface DownloadProgress {
  id: number;
  url: string;
  received: number;
  total: number;
}

export interface DownloadResult {
  ok: boolean;
  id: number;
  /** 实际保存位置 */
  path?: string;
  canceled?: boolean;
  error?: string;
}

export interface UpdateStatus {
  state: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'error' | 'not-available';
  version?: string;
  percent?: number;
  message?: string;
}

/** 更新偏好，与设置页的「更新通道 / 自动下载更新」一致 */
export interface UpdateOptions {
  channel: 'stable' | 'beta';
  autoDownload: boolean;
}

/**
 * macOS 上 F11 全屏键的状态。macOS 默认把 F11 给了系统的「显示桌面」，应用收不到这个键；
 * 主进程可以（在用户点了之后）把那个系统快捷键关掉，并且能改回去。
 */
export interface F11State {
  /** 这台机器是不是 macOS */
  supported: boolean;
  /** F11 现在被系统的「显示桌面」占着 */
  occupied: boolean;
  /** 是被本应用关掉的（可以恢复） */
  releasedByApp: boolean;
  error?: string;
  /** 改的是测试用的假域名，不是真的系统设置（端到端测试用） */
  isolatedDomain: boolean;
}

export interface OvncBridge {
  /** 后端连接信息；后端未就绪时为 null */
  backend: {
    get(): Promise<BackendConfig | null>;
    onReady(cb: (cfg: BackendConfig) => void): () => void;
    onFailed(cb: (message: string) => void): () => void;
  };
  /** 系统安全区密钥库（macOS Keychain / Windows DPAPI） */
  secureStore: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
    deletePrefix(prefix: string): Promise<void>;
    isAvailable(): Promise<boolean>;
  };
  app: {
    platform: NodeJS.Platform | 'web';
    version: string;
    isPackaged: boolean;
    minimize(): Promise<void>;
    toggleMaximize(): Promise<void>;
    /**
     * 关闭主窗口。省略 mode 时按当前 closeBehavior 处理；
     * 「每次询问」的弹窗里选了「托盘 / 退出」后带上 mode，这一次按所选方式处理。
     */
    close(mode?: Exclude<CloseBehavior, 'ask'>): Promise<void>;
    quit(): Promise<void>;
    /** 关闭主窗口时的行为，与设置项 closeBehavior 保持同步 */
    setCloseBehavior(behavior: CloseBehavior): Promise<void>;
    /** closeBehavior 为「每次询问」时，主进程把关闭请求交给渲染进程确认 */
    onCloseRequested(cb: () => void): () => void;
    setFullscreen(on: boolean): Promise<void>;
    isFullscreen(): Promise<boolean>;
    onFullscreen(cb: (on: boolean) => void): () => void;
    /** macOS：F11 是不是被系统的「显示桌面」占着 */
    f11State(): Promise<F11State>;
    /** macOS：把系统的「显示桌面」快捷键关掉（会重启程序坞），让 F11 归全屏 */
    f11Release(): Promise<F11State>;
    /** macOS：把系统的「显示桌面」快捷键改回去 */
    f11Restore(): Promise<F11State>;
    openExternal(url: string): Promise<void>;
    /** 开机自启 */
    getLaunchAtLogin(): Promise<boolean>;
    setLaunchAtLogin(on: boolean): Promise<void>;
    /**
     * 读取本地文件的原始字节（导入用）。加密备份是二进制、CSV 可能是 GBK 编码，
     * 不能先当成 UTF-8 文本读一遍再拼回去——文本还是二进制交给后端自己判断。
     */
    readFile(filters?: { name: string; extensions: string[] }[]): Promise<{ canceled: true } | { canceled: false; name: string; bytes: Uint8Array }>;
    /** 保存对话框 + 写入文本或二进制内容 */
    saveFile(opts: SaveFileRequest): Promise<SaveResult>;
    showItemInFolder(path: string): Promise<void>;
    /** 主进程日志的末尾（诊断包用；默认最后 64 KB） */
    readLog(maxBytes?: number): Promise<string>;
    /**
     * 下载后端的文件到本地磁盘（大文件走流，不经过渲染进程的内存）。
     * 给出 directory 时不再弹保存对话框，直接存到该目录（设置里的「下载目录」）。
     */
    download(opts: { url: string; defaultName: string; directory?: string }): Promise<DownloadResult>;
    onDownloadProgress(cb: (progress: DownloadProgress) => void): () => void;
  };
  clipboard: {
    readText(): Promise<string>;
    writeText(text: string): Promise<void>;
    /** 把 PNG 图片写进系统剪贴板（截图的「复制到剪贴板」） */
    writeImage(bytes: Uint8Array): Promise<void>;
  };
  tray: {
    /** 托盘「最近连接 / 收藏」数据由渲染进程推送 */
    setEntries(entries: { id: number; name: string }[]): Promise<void>;
    /** 用户在托盘菜单里点了一台主机 */
    onConnect(cb: (connectionId: number) => void): () => void;
    /** 用户在托盘菜单里点了「锁定」 */
    onLock(cb: () => void): () => void;
  };
  updater: {
    check(): Promise<void>;
    download(): Promise<void>;
    install(): Promise<void>;
    getStatus(): Promise<UpdateStatus>;
    onStatus(cb: (s: UpdateStatus) => void): () => void;
    /** 同步更新偏好；开启自动下载后主进程会定期检查更新 */
    setOptions(opts: UpdateOptions): Promise<void>;
  };
}
