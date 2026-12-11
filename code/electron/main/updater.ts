import { app } from 'electron';
import { autoUpdater } from 'electron-updater';
import type { UpdateOptions, UpdateStatus } from '../../shared/electron';
import { errText, log } from './logger';

/**
 * 自动更新（electron-updater）：
 * - 手动 check / download / install；设置里的「自动下载更新」打开后 autoDownload 生效并定期检查
 * - 「更新通道」beta 对应 allowPrerelease
 * - 全部状态翻译为契约 UpdateStatus 推给渲染进程
 * - 任何异常都被捕获并转为 error 状态，绝不向上抛出导致崩溃
 */

const FIRST_CHECK_DELAY_MS = 30_000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

let status: UpdateStatus = { state: 'idle' };
let broadcasting: ((s: UpdateStatus) => void) | null = null;
let initialized = false;
let options: UpdateOptions = { channel: 'stable', autoDownload: false };
let firstCheckTimer: NodeJS.Timeout | null = null;
let intervalTimer: NodeJS.Timeout | null = null;

/** 渲染进程同步更新偏好；开启自动下载后，启动后不久检查一次，之后每隔几小时再检查 */
export function updateOptions(next: UpdateOptions): void {
  const channel = next.channel === 'beta' ? 'beta' : 'stable';
  options = { channel, autoDownload: next.autoDownload === true };
  autoUpdater.allowPrerelease = channel === 'beta';
  autoUpdater.autoDownload = options.autoDownload;
  clearCheckTimers();
  if (!options.autoDownload || !app.isPackaged) return;
  firstCheckTimer = setTimeout(() => {
    firstCheckTimer = null;
    void checkForUpdates();
    intervalTimer = setInterval(() => void checkForUpdates(), CHECK_INTERVAL_MS);
    intervalTimer.unref();
  }, FIRST_CHECK_DELAY_MS);
  firstCheckTimer.unref();
  log('updater', `自动检查更新已开启（通道 ${channel}）`);
}

function clearCheckTimers(): void {
  if (firstCheckTimer) clearTimeout(firstCheckTimer);
  if (intervalTimer) clearInterval(intervalTimer);
  firstCheckTimer = null;
  intervalTimer = null;
}

function setStatus(next: UpdateStatus): void {
  status = next;
  log('updater', `状态：${next.state}${next.version ? ` version=${next.version}` : ''}${next.percent !== undefined ? ` percent=${next.percent.toFixed(1)}` : ''}${next.message ? ` message=${next.message}` : ''}`);
  try {
    broadcasting?.(next);
  } catch (err) {
    log('updater', `状态广播异常：${errText(err)}`);
  }
}

/** 注册状态广播回调（ipc.ts 传入，转发给渲染进程） */
export function setUpdaterBroadcast(fn: (s: UpdateStatus) => void): void {
  broadcasting = fn;
}

export function getUpdateStatus(): UpdateStatus {
  return status;
}

export function initUpdater(): void {
  if (initialized) return;
  initialized = true;

  autoUpdater.autoDownload = options.autoDownload;
  autoUpdater.allowPrerelease = options.channel === 'beta';
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = {
    info: (m: unknown) => log('updater', typeof m === 'string' ? m : JSON.stringify(m)),
    warn: (m: unknown) => log('updater', typeof m === 'string' ? m : JSON.stringify(m)),
    error: (m: unknown) => log('updater', typeof m === 'string' ? m : JSON.stringify(m)),
  };

  autoUpdater.on('checking-for-update', () => {
    setStatus({ state: 'checking' });
  });
  autoUpdater.on('update-available', (info) => {
    setStatus({ state: 'available', version: info.version });
  });
  autoUpdater.on('update-not-available', (info) => {
    setStatus({ state: 'not-available', version: info.version });
  });
  autoUpdater.on('download-progress', (progress) => {
    setStatus({ state: 'downloading', percent: progress.percent });
  });
  autoUpdater.on('update-downloaded', (event) => {
    setStatus({ state: 'ready', version: event.version });
  });
  autoUpdater.on('error', (err) => {
    setStatus({ state: 'error', message: errText(err) });
  });
}

/** 检查更新；dev（未打包）下直接置为 error 状态 */
export async function checkForUpdates(): Promise<void> {
  if (!app.isPackaged) {
    setStatus({ state: 'error', message: '开发模式下自动更新不可用（应用未打包）' });
    return;
  }
  try {
    await autoUpdater.checkForUpdates();
  } catch (err) {
    setStatus({ state: 'error', message: errText(err) });
  }
}

/** 开始下载更新 */
export async function downloadUpdate(): Promise<void> {
  if (!app.isPackaged) {
    setStatus({ state: 'error', message: '开发模式下自动更新不可用（应用未打包）' });
    return;
  }
  try {
    await autoUpdater.downloadUpdate();
  } catch (err) {
    setStatus({ state: 'error', message: errText(err) });
  }
}

/** 退出并安装（仅在状态 ready 后有意义） */
export function installUpdate(): void {
  try {
    autoUpdater.quitAndInstall(false, true);
  } catch (err) {
    setStatus({ state: 'error', message: `安装更新失败：${errText(err)}` });
  }
}
