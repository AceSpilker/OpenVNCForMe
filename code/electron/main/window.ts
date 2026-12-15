import { BrowserWindow, app, screen, shell } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { errText, log } from './logger';
import { appIconPath, isDev, preloadPath, rendererIndexHtml } from './paths';

/**
 * 主窗口：开在哪块屏幕上（OPENVNC_DISPLAY）、尺寸、安全 webPreferences、加载 dev/prod 入口、
 * 窗口状态持久化（userData/window-state.json）、关闭行为（托盘/退出/询问）。
 * 冒烟模式（OPENVNC_SMOKE=1）不持久化窗口状态。
 */

export type CloseBehavior = 'tray' | 'quit' | 'ask';

interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
  fullscreen?: boolean;
}

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 820;
const MIN_WIDTH = 960;
const MIN_HEIGHT = 640;
const SAVE_DELAY_MS = 600;

/**
 * 窗口开在哪块屏幕上，由环境变量 OPENVNC_DISPLAY 指定：
 *   - 不设置：日常使用。位置和大小按上次保存的窗口状态恢复。
 *   - secondary：副屏。窗口开在第一块不是主屏的屏幕上（保存的位置还在那块屏上就恢复，否则居中）；
 *     机器上只有一块屏幕时直接报错退出，不退回到主屏幕。
 *     自动化测试和冒烟测试用这个：它们会弹窗口、切全屏、发按键，不能去打扰正在用主屏幕的人。
 *   - primary：强制开在主屏（保存的位置不在主屏上时居中）。
 */
type DisplayChoice = 'saved' | 'primary' | 'secondary';

function requestedDisplay(): DisplayChoice {
  const value = (process.env.OPENVNC_DISPLAY ?? '').trim().toLowerCase();
  if (value === '' || value === 'saved') return 'saved';
  if (value === 'primary' || value === 'secondary') return value;
  throw new Error(`环境变量 OPENVNC_DISPLAY 只认 primary 或 secondary，收到的是「${value}」`);
}

/** 第一块不是主屏的屏幕；没有就抛错（调用方让程序退出，不在主屏上将就着开） */
function secondaryDisplay(): Electron.Display {
  const primaryId = screen.getPrimaryDisplay().id;
  const display = screen.getAllDisplays().find((item) => item.id !== primaryId);
  if (!display) {
    throw new Error('要求把窗口开在副屏上（OPENVNC_DISPLAY=secondary），但这台机器只有一块屏幕。为了不打扰正在用主屏幕的人，程序不启动。');
  }
  return display;
}

/**
 * 窗口最初的位置和大小。
 * 日常使用按保存的状态恢复；指定了屏幕时，窗口必须待在那块屏幕上：
 * 保存的位置还完整落在它的工作区里就照常恢复（要求窗口在这块屏上，不等于不记得用户放的位置），
 * 否则居中开在工作区里。大小都不超过工作区。
 */
function initialBounds(state: WindowState | null): { x?: number; y?: number; width: number; height: number } {
  const choice = requestedDisplay();
  const width = state?.width ?? DEFAULT_WIDTH;
  const height = state?.height ?? DEFAULT_HEIGHT;
  if (choice === 'saved') return { x: state?.x, y: state?.y, width, height };
  const display = choice === 'secondary' ? secondaryDisplay() : screen.getPrimaryDisplay();
  const area = display.workArea;
  const fittedWidth = Math.min(width, area.width);
  const fittedHeight = Math.min(height, area.height);
  const x = state?.x;
  const y = state?.y;
  if (x !== undefined && y !== undefined && x >= area.x && y >= area.y && x + fittedWidth <= area.x + area.width && y + fittedHeight <= area.y + area.height) {
    return { x, y, width: fittedWidth, height: fittedHeight };
  }
  return {
    x: area.x + Math.floor((area.width - fittedWidth) / 2),
    y: area.y + Math.floor((area.height - fittedHeight) / 2),
    width: fittedWidth,
    height: fittedHeight,
  };
}

let mainWindow: BrowserWindow | null = null;
let smokeMode = false;
let quitting = false;
let closeBehavior: CloseBehavior = 'quit';
let saveTimer: NodeJS.Timeout | null = null;
/** 渲染进程在「每次询问」里的选择，只对紧接着的一次关闭生效 */
let closeOnce: 'tray' | 'quit' | null = null;
/** 渲染进程崩溃或还没加载完时没人能回答「询问」，此时关闭请求直接放行 */
let rendererGone = false;

const fullscreenListeners = new Set<(on: boolean) => void>();

export function getMainWindow(): BrowserWindow | null {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  return null;
}

export function onFullscreenChange(cb: (on: boolean) => void): void {
  fullscreenListeners.add(cb);
}

function stateFilePath(): string {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadWindowState(): WindowState | null {
  try {
    const raw = fs.readFileSync(stateFilePath(), 'utf8');
    const st = JSON.parse(raw) as WindowState;
    if (typeof st.width !== 'number' || typeof st.height !== 'number') return null;
    // 校验窗口至少还落在某个显示器范围内，否则放弃恢复
    if (typeof st.x === 'number' && typeof st.y === 'number') {
      const visible = screen.getAllDisplays().some((d) => {
        const b = d.bounds;
        return (
          st.x! + st.width! > b.x + 40 &&
          st.y! > b.y - 20 &&
          st.x! < b.x + b.width - 40 &&
          st.y! < b.y + b.height + 40
        );
      });
      if (!visible) return { width: st.width, height: st.height };
    }
    return st;
  } catch {
    return null;
  }
}

function saveWindowState(): void {
  if (smokeMode) return;
  const win = getMainWindow();
  if (!win) return;
  try {
    const st: WindowState = {
      width: win.getBounds().width,
      height: win.getBounds().height,
      maximized: win.isMaximized(),
      fullscreen: win.isFullScreen(),
    };
    if (!win.isMaximized() && !win.isFullScreen() && !win.isMinimized()) {
      const pos = win.getPosition();
      st.x = pos[0];
      st.y = pos[1];
    }
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(stateFilePath(), JSON.stringify(st), 'utf8');
  } catch (err) {
    log('window', `保存窗口状态失败：${errText(err)}`);
  }
}

function scheduleSaveWindowState(): void {
  if (smokeMode) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(saveWindowState, SAVE_DELAY_MS);
}

export function setCloseBehavior(behavior: CloseBehavior): void {
  closeBehavior = behavior;
  log('window', `关闭行为：${behavior}`);
}

export function getCloseBehavior(): CloseBehavior {
  return closeBehavior;
}

export function setQuitting(v: boolean): void {
  quitting = v;
}

export function isQuitting(): boolean {
  return quitting;
}

/**
 * 请求关闭主窗口；给出 mode 时这一次按该方式处理（「每次询问」的选择结果）。
 * 选了「退出」就记下：窗口关掉之后应用要跟着退出，否则在 macOS 上会只剩一个没有窗口的后台进程。
 */
export function closeMainWindow(mode?: 'tray' | 'quit'): void {
  closeOnce = mode ?? null;
  if (mode === 'quit') quitting = true;
  getMainWindow()?.close();
}

/** 向主窗口渲染进程广播；无窗口时静默忽略 */
export function sendToRenderer(channel: string, payload?: unknown): void {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return;
  if (!win.webContents || win.webContents.isDestroyed()) return;
  win.webContents.send(channel, payload);
}

export function showMainWindow(): void {
  const win = getMainWindow();
  if (!win) {
    void ensureMainWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/**
 * 创建主窗口（已存在则直接返回）。
 * 调用时机要求 app 已 ready（需要 screen / userData）。
 */
export async function ensureMainWindow(): Promise<BrowserWindow> {
  const existing = getMainWindow();
  if (existing) return existing;

  const state = smokeMode ? null : loadWindowState();
  // 指定了屏幕（测试 / 冒烟）时不恢复「最大化 / 全屏」：窗口先按普通大小出现在那块屏幕上
  const pinned = (process.env.OPENVNC_DISPLAY ?? '').trim() !== '';
  const bounds = initialBounds(state);

  const win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    title: 'OpenVNCForMe',
    backgroundColor: '#f5f8fc',
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 12, y: 12 } }
      // Windows / Linux：去掉系统边框，标题栏和最小化 / 最大化 / 关闭按钮由界面自己画（TitleBar.vue）。
      // 不去掉的话，系统标题栏会和自绘按钮叠成两套。开发模式下顺带指定窗口图标（打包后图标在可执行文件里）
      : { frame: false, ...(isDev() ? { icon: appIconPath() } : {}) }),
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  mainWindow = win;
  log('window', `主窗口已创建（smoke=${smokeMode}，位置 ${bounds.x},${bounds.y}，大小 ${bounds.width}×${bounds.height}）`);

  // 关闭行为：tray=隐藏到托盘；ask=交给渲染进程确认；quit=直接退出
  win.on('close', (event) => {
    if (quitting) return;
    const behavior = closeOnce ?? closeBehavior;
    closeOnce = null;
    if (behavior === 'tray') {
      event.preventDefault();
      win.hide();
      log('window', '已隐藏到托盘');
    } else if (behavior === 'ask' && !rendererGone) {
      // 交给渲染进程弹窗确认。用户做出选择之前再点关闭也只是重新通知，绝不会绕过询问
      event.preventDefault();
      win.webContents.send('app:close-requested');
    }
    // quit：放行，窗口真正关闭
  });

  win.on('closed', () => {
    mainWindow = null;
    log('window', '主窗口已关闭');
  });

  win.on('ready-to-show', () => {
    if (!pinned && state?.maximized) win.maximize();
    if (!pinned && state?.fullscreen) win.setFullScreen(true);
    win.show();
    win.focus();
  });

  win.on('resize', scheduleSaveWindowState);
  win.on('move', scheduleSaveWindowState);
  win.on('maximize', scheduleSaveWindowState);
  win.on('unmaximize', scheduleSaveWindowState);
  win.on('close', () => saveWindowState());

  const emitFullscreen = (on: boolean): void => {
    scheduleSaveWindowState();
    sendToRenderer('app:fullscreen-changed', on);
    for (const cb of fullscreenListeners) {
      try {
        cb(on);
      } catch {
        /* 忽略 */
      }
    }
  };
  win.on('enter-full-screen', () => emitFullscreen(true));
  win.on('leave-full-screen', () => emitFullscreen(false));

  /**
   * F11 由主进程接管：切换窗口全屏，不交给页面。
   * 会话页上页面会把按键原样发给远程，F11 也被当成普通按键发了过去——被控的 Mac 收到后显示桌面，
   * 本应用自己的全屏反而不触发（应用菜单里的 F11 加速键也被页面的 preventDefault 拦掉了）。
   * 在页面收到之前截下来：只认不带修饰键的 F11 按下；带修饰键的（要发给远程的组合键）和长按重复照旧交给页面。
   * macOS 上 F11 还可能被系统的「显示桌面」在更早一层吃掉，那种情况见 f11.ts。
   */
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat) return;
    if (input.code !== 'F11' && input.key !== 'F11') return;
    if (input.control || input.meta || input.alt || input.shift) return;
    event.preventDefault();
    win.setFullScreen(!win.isFullScreen());
  });

  // 新窗口安全策略：仅 http(s) 交系统浏览器，其余拒绝
  win.webContents.setWindowOpenHandler((details) => {
    const url = details.url || '';
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url).catch((err) => log('window', `openExternal 失败：${errText(err)}`));
      return { action: 'deny' };
    }
    log('window', `已拒绝打开窗口：${url.slice(0, 200)}`);
    return { action: 'deny' };
  });

  // 把文件拖进窗口时，Chromium 默认会直接导航去打开这个文件，整个界面就没了：
  // 一律拦下，页面里的拖放（比如文件传输抽屉）自己处理
  win.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    log('window', `已拦截页面跳转：${url.slice(0, 200)}`);
  });

  win.webContents.on('render-process-gone', (_e, details) => {
    rendererGone = true;
    log('window', `渲染进程退出：${details.reason}`);
  });
  win.webContents.on('did-start-loading', () => {
    rendererGone = false;
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    log('window', `加载开发服务器：${devUrl}`);
    await win.loadURL(devUrl);
  } else {
    const html = rendererIndexHtml();
    log('window', `加载本地入口：${html}`);
    await win.loadFile(html);
  }
  return win;
}

export function initWindowModule(smoke: boolean): void {
  smokeMode = smoke;
  app.on('before-quit', () => {
    quitting = true;
    if (saveTimer) clearTimeout(saveTimer);
    saveWindowState();
  });
}
