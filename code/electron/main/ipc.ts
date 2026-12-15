import { app, ClipboardItem, clipboard, dialog, ipcMain, nativeImage, shell } from 'electron';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { CloseBehavior, DownloadResult, UpdateOptions, UpdateStatus } from '../../shared/electron';
import { f11Release, f11Restore, f11State, type F11State } from './f11';
import { errText, log, readLogTail } from './logger';
import { isDev } from './paths';
import {
  deleteSecret,
  deleteSecretsByPrefix,
  getSecret,
  isEncryptionAvailable,
  setSecret,
} from './secure-store';
import { getBackendConfig, onBackendFailed, onBackendReady, stopSidecar } from './sidecar';
import { setTrayEntries } from './tray';
import {
  checkForUpdates,
  downloadUpdate,
  getUpdateStatus,
  installUpdate,
  setUpdaterBroadcast,
  updateOptions,
} from './updater';
import {
  closeMainWindow,
  ensureMainWindow,
  getCloseBehavior,
  getMainWindow,
  onFullscreenChange,
  sendToRenderer,
  setCloseBehavior,
} from './window';

/**
 * IPC 注册：与 shared/electron.ts 中 window.ovnc 契约一一对应。
 * 频道命名成组：backend:* / secure-store:* / app:* / clipboard:* / tray:* / updater:*。
 * 主进程 → 渲染进程事件：backend:ready / backend:failed / app:fullscreen-changed /
 * app:close-requested / app:download-progress / updater:status / tray:connect / tray:lock。
 */

type ReadFileResult =
  | { canceled: true }
  | { canceled: false; name: string; bytes: Uint8Array };

interface SaveFileOptions {
  defaultName: string;
  content?: unknown;
  bytes?: unknown;
}

let nextDownloadId = 1;

/**
 * 把本地后端的文件流式写到磁盘（SFTP 下载等大文件），不经过渲染进程的内存。
 * 只允许下载当前后端的地址；令牌由主进程附加，渲染进程无需经手。
 */
async function downloadToLocal(opts: unknown): Promise<DownloadResult> {
  const o = (opts ?? {}) as { url?: unknown; defaultName?: unknown; directory?: unknown };
  if (typeof o.defaultName !== 'string' || !o.defaultName) {
    return { ok: false, id: 0, error: 'download：defaultName 必须是非空字符串' };
  }
  const cfg = getBackendConfig();
  if (!cfg || typeof o.url !== 'string' || !o.url.startsWith(`${cfg.baseUrl}/`)) {
    return { ok: false, id: 0, error: '后端尚未就绪，或下载地址不是本地后端' };
  }
  const id = nextDownloadId++;
  const name = path.basename(o.defaultName);
  let target: string;
  if (typeof o.directory === 'string' && o.directory) {
    // 设置了「下载目录」：不弹对话框，直接存进去
    fs.mkdirSync(o.directory, { recursive: true });
    target = path.join(o.directory, name);
  } else {
    const win = getMainWindow();
    const options: Electron.SaveDialogOptions = { defaultPath: path.join(app.getPath('downloads'), name) };
    const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return { ok: true, id, canceled: true };
    target = result.filePath;
  }
  return new Promise<DownloadResult>((resolve) => {
    const request = http.request(o.url as string, { headers: { 'X-App-Token': cfg.token } }, (response) => {
      response.on('error', (err) => resolve({ ok: false, id, error: errText(err) }));
      if (response.statusCode !== 200) {
        // 后端出错时会在响应体里写明原因（比如「有文件传输正在进行」）：读出来带给你，只报状态码没法排查
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          let reason = `HTTP ${response.statusCode ?? '未知'}`;
          try {
            const detail = JSON.parse(Buffer.concat(chunks).toString('utf8')).detail;
            if (detail && typeof detail.message === 'string' && detail.message) reason = detail.message;
          } catch {
            /* 响应体不是 JSON：只报状态码 */
          }
          resolve({ ok: false, id, error: `下载失败：${reason}` });
        });
        return;
      }
      const total = Number(response.headers['content-length'] ?? -1);
      let done = 0;
      const out = fs.createWriteStream(target);
      out.on('error', (err) => {
        request.destroy();
        resolve({ ok: false, id, error: errText(err) });
      });
      out.on('finish', () => resolve({ ok: true, id, path: target }));
      response.on('data', (chunk: Buffer) => {
        done += chunk.length;
        sendToRenderer('app:download-progress', { id, url: o.url as string, received: done, total });
      });
      response.pipe(out);
    });
    request.on('error', (err) => resolve({ ok: false, id, error: errText(err) }));
    request.end();
  });
}

export function registerIpc(): void {
  /* ---------- app 基本信息（preload 同步取用） ---------- */
  ipcMain.on('app:info', (event) => {
    event.returnValue = { version: app.getVersion(), isPackaged: app.isPackaged };
  });

  /* ---------- backend ---------- */
  ipcMain.handle('backend:get', () => getBackendConfig());

  const broadcastBackendReady = (cfg: { baseUrl: string; token: string }): void => {
    sendToRenderer('backend:ready', cfg);
  };
  const broadcastBackendFailed = (message: string): void => {
    sendToRenderer('backend:failed', message);
  };
  onBackendReady(broadcastBackendReady);
  onBackendFailed(broadcastBackendFailed);

  /* ---------- secure-store ---------- */
  ipcMain.handle('secure-store:is-available', () => isEncryptionAvailable());
  ipcMain.handle('secure-store:get', (_e, key: unknown) => {
    if (typeof key !== 'string' || !key) throw new Error('secure-store.get：key 必须是非空字符串');
    return getSecret(key);
  });
  ipcMain.handle('secure-store:set', (_e, key: unknown, value: unknown) => {
    if (typeof key !== 'string' || !key) throw new Error('secure-store.set：key 必须是非空字符串');
    if (typeof value !== 'string') throw new Error('secure-store.set：value 必须是字符串');
    setSecret(key, value);
  });
  ipcMain.handle('secure-store:delete', (_e, key: unknown) => {
    if (typeof key !== 'string' || !key) throw new Error('secure-store.delete：key 必须是非空字符串');
    deleteSecret(key);
  });
  ipcMain.handle('secure-store:delete-prefix', (_e, prefix: unknown) => {
    if (typeof prefix !== 'string') throw new Error('secure-store.deletePrefix：prefix 必须是字符串');
    deleteSecretsByPrefix(prefix);
  });

  /* ---------- app 窗口动作 ---------- */
  ipcMain.handle('app:minimize', () => {
    getMainWindow()?.minimize();
  });
  ipcMain.handle('app:toggle-maximize', () => {
    const win = getMainWindow();
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.handle('app:close', (_e, mode: unknown) => {
    // 走窗口 close 事件，由 closeBehavior（或这一次的 mode）决定隐藏 / 询问 / 退出
    closeMainWindow(mode === 'tray' || mode === 'quit' ? mode : undefined);
  });
  ipcMain.handle('app:quit', () => {
    void stopSidecar().finally(() => app.quit());
  });
  ipcMain.handle('app:set-fullscreen', (_e, on: unknown) => {
    getMainWindow()?.setFullScreen(on === true);
  });
  ipcMain.handle('app:is-fullscreen', () => getMainWindow()?.isFullScreen() ?? false);
  /* macOS 上 F11 被系统的「显示桌面」占着时的查看 / 让出 / 恢复（见 f11.ts）。只在用户点了才改系统设置 */
  ipcMain.handle('app:f11-state', (): Promise<F11State> => f11State());
  ipcMain.handle('app:f11-release', (): Promise<F11State> => f11Release());
  ipcMain.handle('app:f11-restore', (): Promise<F11State> => f11Restore());
  ipcMain.handle('app:open-external', (_e, url: unknown) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      throw new Error('openExternal：仅允许 http(s) 链接');
    }
    return shell.openExternal(url);
  });

  /* ---------- 开机自启 ---------- */
  ipcMain.handle('app:get-launch-at-login', () => {
    try {
      return app.getLoginItemSettings().openAtLogin === true;
    } catch (err) {
      log('ipc', `getLaunchAtLogin 失败：${errText(err)}`);
      return false;
    }
  });
  ipcMain.handle('app:set-launch-at-login', (_e, on: unknown) => {
    app.setLoginItemSettings({ openAtLogin: on === true });
    // macOS 上不在「应用程序」里的包或未签名的应用，系统会拒绝写入，而且只打一条日志、不抛错。
    // 所以写完读回来核对，免得界面上的开关显示「已开启」而实际没有生效。
    const actual = app.getLoginItemSettings().openAtLogin === true;
    if (actual !== on) {
      throw new Error(
        process.platform === 'darwin'
          ? '系统没有接受开机自启设置：请把应用放进「应用程序」文件夹后再试'
          : '系统没有接受开机自启设置',
      );
    }
  });

  /* ---------- 文件对话框 ---------- */
  // 按原始字节读：加密备份是二进制，CSV 可能是 GBK，交给后端自己识别
  ipcMain.handle('app:read-file', async (_e, filters: unknown): Promise<ReadFileResult> => {
    const safeFilters = Array.isArray(filters)
      ? (filters as { name?: unknown; extensions?: unknown }[])
          .filter((f) => f && typeof f.name === 'string' && Array.isArray(f.extensions))
          .map((f) => ({
            name: f.name as string,
            extensions: (f.extensions as unknown[]).filter((x): x is string => typeof x === 'string'),
          }))
      : undefined;
    const win = getMainWindow();
    const options = { properties: ['openFile' as const], filters: safeFilters };
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return { canceled: true };
    const filePath = result.filePaths[0];
    const bytes = await fs.promises.readFile(filePath);
    return { canceled: false, name: path.basename(filePath), bytes };
  });

  ipcMain.handle('app:save-file', async (_e, opts: unknown) => {
    const o = (opts ?? {}) as Partial<SaveFileOptions>;
    if (typeof o.defaultName !== 'string' || !o.defaultName) {
      return { ok: false, error: 'saveFile：defaultName 必须是非空字符串' };
    }
    const hasBytes = o.bytes !== undefined;
    if (hasBytes ? !(o.bytes instanceof Uint8Array) : typeof o.content !== 'string') {
      return { ok: false, error: hasBytes ? 'saveFile：bytes 必须是字节数组' : 'saveFile：content 必须是字符串' };
    }
    const win = getMainWindow();
    const saveOptions = { defaultPath: o.defaultName };
    const result = win
      ? await dialog.showSaveDialog(win, saveOptions)
      : await dialog.showSaveDialog(saveOptions);
    if (result.canceled || !result.filePath) {
      return { ok: true, canceled: true };
    }
    try {
      const data = hasBytes
        ? Buffer.from((o.bytes as Uint8Array).buffer, (o.bytes as Uint8Array).byteOffset, (o.bytes as Uint8Array).byteLength)
        : Buffer.from(o.content as string, 'utf8');
      await fs.promises.writeFile(result.filePath, data);
      log('ipc', `已保存文件：${result.filePath}`);
      return { ok: true, path: result.filePath };
    } catch (err) {
      log('ipc', `保存文件失败：${errText(err)}`);
      return { ok: false, error: errText(err) };
    }
  });

  // 诊断包用：主进程日志的末尾
  ipcMain.handle('app:read-log', (_e, maxBytes: unknown) =>
    readLogTail(typeof maxBytes === 'number' && maxBytes > 0 ? Math.min(maxBytes, 1_048_576) : 65_536),
  );

  ipcMain.handle('app:show-item-in-folder', (_e, itemPath: unknown) => {
    if (typeof itemPath !== 'string' || !itemPath) throw new Error('showItemInFolder：path 必须是非空字符串');
    shell.showItemInFolder(itemPath);
  });

  /* ---------- 文件下载（流式落盘） ---------- */
  ipcMain.handle('app:download', (_e, opts: unknown) => downloadToLocal(opts));

  /* ---------- 关闭行为 ---------- */
  ipcMain.handle('app:set-close-behavior', (_e, behavior: unknown) => {
    if (behavior === 'tray' || behavior === 'quit' || behavior === 'ask') {
      setCloseBehavior(behavior satisfies CloseBehavior);
      return;
    }
    throw new Error(`closeBehavior 必须是 tray | quit | ask，收到：${String(behavior)}`);
  });
  ipcMain.handle('app:get-close-behavior', () => getCloseBehavior());

  /* ---------- clipboard ---------- */
  ipcMain.handle('clipboard:read-text', () => clipboard.readText());
  // Electron 45 起剪贴板接口是异步的：把 Promise 交回去，写入出错时渲染进程才能收到
  ipcMain.handle('clipboard:write-text', (_e, text: unknown) => clipboard.writeText(typeof text === 'string' ? text : ''));
  ipcMain.handle('clipboard:write-image', async (_e, bytes: unknown) => {
    if (!(bytes instanceof Uint8Array)) throw new Error('writeImage：bytes 必须是字节数组');
    const image = nativeImage.createFromBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    if (image.isEmpty()) throw new Error('writeImage：图片数据无法识别');
    // 写入用 W3C 风格的 ClipboardItem（由 electron 模块导出，不是全局变量）；旧的 writeImage 已被移除
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([image.toPNG()]) })]);
  });

  /* ---------- tray ---------- */
  ipcMain.handle('tray:set-entries', (_e, entries: unknown) => {
    setTrayEntries(entries);
  });

  /* ---------- updater ---------- */
  setUpdaterBroadcast((s: UpdateStatus) => sendToRenderer('updater:status', s));
  ipcMain.handle('updater:check', () => checkForUpdates());
  ipcMain.handle('updater:download', () => downloadUpdate());
  ipcMain.handle('updater:install', () => installUpdate());
  ipcMain.handle('updater:get-status', (): UpdateStatus => getUpdateStatus());
  ipcMain.handle('updater:set-options', (_e, opts: unknown) => {
    const o = (opts ?? {}) as { channel?: unknown; autoDownload?: unknown };
    updateOptions({ channel: o.channel === 'beta' ? 'beta' : 'stable', autoDownload: o.autoDownload === true });
  });

  /* ---------- 全屏变化 → 渲染进程事件已由 window.ts 广播 ---------- */
  onFullscreenChange((on) => {
    log('ipc', `全屏状态：${on ? '进入' : '退出'}`);
  });

  log('ipc', `IPC 注册完成（dev=${isDev()}）`);
}
