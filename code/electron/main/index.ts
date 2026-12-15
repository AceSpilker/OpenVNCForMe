import { BrowserWindow, Menu, app, nativeImage, screen, session } from 'electron';
import * as path from 'node:path';
import type { BackendConfig } from '../../shared/electron';
import { initF11 } from './f11';
import { registerIpc } from './ipc';
import { errText, initLogger, log, readLogTail } from './logger';
import { appIconPath, isDev } from './paths';
import { initSecureStore } from './secure-store';
import { onBackendFailed, onBackendReady, startSidecar, stopSidecar } from './sidecar';
import { destroyTray, initTray } from './tray';
import { initUpdater } from './updater';
import {
  ensureMainWindow,
  getCloseBehavior,
  getMainWindow,
  initWindowModule,
  isQuitting,
  sendToRenderer,
  setCloseBehavior,
  showMainWindow,
} from './window';

/**
 * 应用入口：
 * - 单实例锁
 * - 权限白名单（clipboard-read / clipboard-sanitized-write / fullscreen / media）
 * - 应用菜单（Edit 角色保证复制粘贴；视图全屏；dev 才有 reload / devTools）
 * - Python 侧车启动 + backend:ready/failed 推送
 * - 冒烟模式（OPENVNC_SMOKE=1）：等「页面加载完成 + 后端就绪」后轮询
 *   `window.__ovncReady === true`（最多 30 秒）；成功 `console.log('[smoke] ok port=<port>')`。
 *   可选 OPENVNC_SMOKE_TARGET=主机:端口：再真实连一台免密码主机并等第一帧，
 *   成功打印 `[smoke] session ok …`。之后以退出码 0 退出；
 *   任何失败 `console.log('[smoke] fail <原因>')` 并以退出码 1 退出。
 *   配合 OPENVNC_ENGINE=<引擎可执行文件> 可以在打包前就验证 PyInstaller 产物。
 *   冒烟模式不显示托盘、不持久化窗口状态。
 */

const SMOKE = process.env.OPENVNC_SMOKE === '1';
/** 冒烟时可选的真实连接目标（主机:端口，须免密码），设置后会在启动检查之后真实连一次并等第一帧 */
const SMOKE_TARGET = (process.env.OPENVNC_SMOKE_TARGET || '').trim();
const SMOKE_BACKEND_TIMEOUT_MS = 35_000;
const SMOKE_WINDOW_TIMEOUT_MS = 20_000;
const SMOKE_POLL_TIMEOUT_MS = 30_000;
const SMOKE_POLL_INTERVAL_MS = 500;
const QUIT_SIDECAR_GRACE_MS = 3_000;

/** 允许的权限请求白名单 */
const ALLOWED_PERMISSIONS = new Set(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'media']);

/**
 * 冒烟失败：打印原因、把侧车停掉，再以退出码 1 退出。
 * 必须先停侧车：直接退出会在机器上留下孤儿 Python 后端进程，一直占着端口。
 */
async function smokeFail(message: string): Promise<never> {
  console.log(`[smoke] fail ${message}`);
  const backendOutput = backendErrorOutput();
  if (backendOutput) console.log(`[smoke] 本次启动以来后端写到错误输出的最后几行（真正的原因多半在这里）：\n${backendOutput}`);
  await stopSidecar(1_000);
  app.exit(1);
  // app.exit 不返回；这里仅为类型收窄
  return process.exit(1);
}

/**
 * 本次启动以来后端自己的报错。日志是追加写的，上一次运行的报错还留在里面，
 * 所以只取最后一条「启动 OpenVNCForMe」之后的。
 */
function backendErrorOutput(): string {
  const lines = readLogTail(128 * 1024).split('\n');
  let start = -1;
  lines.forEach((line, index) => {
    if (line.includes('] [app] 启动 OpenVNCForMe ')) start = index;
  });
  return lines
    .slice(start + 1)
    .filter((line) => line.includes('[sidecar.err] '))
    .slice(-12)
    .map((line) => line.slice(line.indexOf('[sidecar.err] ') + '[sidecar.err] '.length))
    .join('\n');
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.whenReady().then(bootstrap).catch((err: unknown) => {
    const msg = errText(err);
    if (SMOKE) {
      void smokeFail(`启动失败：${msg}`);
      return;
    }
    console.error('[openvncforme] 启动失败：', msg);
    // 侧车可能已经起来了（比如窗口创建失败）：先停掉再退出
    void stopSidecar(1_000).finally(() => app.exit(1));
  });
}

function buildAppMenu(): void {
  const isMac = process.platform === 'darwin';
  const dev = isDev();
  const viewSubmenu: Electron.MenuItemConstructorOptions[] = [
    ...(dev
      ? ([{ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' }] as Electron.MenuItemConstructorOptions[])
      : []),
    { role: 'resetZoom' },
    { role: 'zoomIn' },
    { role: 'zoomOut' },
    { type: 'separator' },
    // 切换窗口全屏。默认快捷键：Windows / Linux 是 F11，macOS 是 ⌃⌘F。
    // 全屏时界面上只留远程桌面：窗口状态由 window.ts 通过 app:fullscreen-changed 通知渲染进程
    { role: 'togglefullscreen', label: isMac ? '进入 / 退出全屏' : '全屏' },
    // macOS 再给一条 F11：默认被系统的「显示桌面」占用（系统层就吃掉了，应用收不到）。工具条 / 设置页上的
    // 「F11 被系统占用」可以让出来（f11.ts），或者自己在「系统设置 → 键盘 → 键盘快捷键 → 调度中心」里关掉；
    // 标准的 ⌃⌘F 随时可用。带 id，端到端测试按它找到这一项
    ...(isMac
      ? ([
          { type: 'separator' },
          { id: 'fullscreen-f11', label: '全屏（F11）', accelerator: 'F11', click: toggleFullScreenFromMenu },
        ] as Electron.MenuItemConstructorOptions[])
      : []),
  ];
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac ? ([{ role: 'appMenu' }] as Electron.MenuItemConstructorOptions[]) : []),
    {
      label: '文件',
      submenu: [...(isMac ? [] : ([{ role: 'quit', label: '退出' }] as Electron.MenuItemConstructorOptions[]))],
    },
    { role: 'editMenu', label: '编辑' },
    { label: '视图', submenu: viewSubmenu },
    { role: 'windowMenu', label: '窗口' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/**
 * 菜单里的 F11（macOS）：和「进入 / 退出全屏」是同一个动作。
 * 窗口状态的变化由 window.ts 通过 enter-full-screen / leave-full-screen 广播给渲染进程，这里只负责切换。
 */
function toggleFullScreenFromMenu(): void {
  const win = getMainWindow();
  if (win) win.setFullScreen(!win.isFullScreen());
}

function setupPermissionHandlers(): void {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_webContents, permission, callback) => {
    const allowed = ALLOWED_PERMISSIONS.has(permission);
    if (!allowed) log('security', `拒绝权限请求：${permission}`);
    callback(allowed);
  });
  ses.setPermissionCheckHandler(
    (_webContents, permission, _requestingOrigin) => ALLOWED_PERMISSIONS.has(permission),
  );
}

/** 后端最近一次启动失败的原因。冒烟模式用：失败发生在冒烟检查挂上监听之前时，也能马上报出来 */
let lastBackendFailure: string | null = null;

function startSidecarAndNotify(): void {
  void startSidecar().then(
    (cfg) => {
      log('app', `后端就绪：${cfg.baseUrl}`);
      void pullCloseBehavior(cfg);
    },
    (err: unknown) => {
      const msg = errText(err);
      lastBackendFailure = msg;
      log('app', `后端启动失败：${msg}`);
      sendToRenderer('backend:failed', msg);
    },
  );
}

/**
 * 后端就绪后先拉一次窗口关闭行为，保证渲染进程启动前关闭按钮的行为就正确；
 * 之后渲染进程加载设置、修改设置时都会通过 app.setCloseBehavior 主动推送。
 */
async function pullCloseBehavior(cfg: BackendConfig): Promise<void> {
  try {
    const res = await fetch(`${cfg.baseUrl}/api/settings`, {
      headers: { 'X-App-Token': cfg.token },
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return;
    const settings = (await res.json()) as { closeBehavior?: string };
    if (
      settings.closeBehavior === 'tray' ||
      settings.closeBehavior === 'quit' ||
      settings.closeBehavior === 'ask'
    ) {
      setCloseBehavior(settings.closeBehavior);
    }
  } catch (err) {
    log('app', `拉取 closeBehavior 失败（忽略）：${errText(err)}`);
  }
}

async function bootstrap(): Promise<void> {
  initLogger(path.join(app.getPath('userData'), 'logs'));
  initSecureStore(app.getPath('userData'));
  log('app', `启动 OpenVNCForMe version=${app.getVersion()} packaged=${app.isPackaged} smoke=${SMOKE}`);
  app.setAppUserModelId('com.acespilker.openvncforme');
  // 开发模式下 Dock 里显示的是 Electron 自带的图标，换成应用自己的（打包后系统用的是安装包里的 icon.icns）
  if (isDev() && process.platform === 'darwin') void app.dock?.setIcon(nativeImage.createFromPath(appIconPath()));
  initWindowModule(SMOKE);

  buildAppMenu();
  setupPermissionHandlers();
  initF11(app.getPath('userData'));
  registerIpc();
  initUpdater();

  // 窗口先行（渲染进程能立刻收到 backend 事件），侧车并行启动
  startSidecarAndNotify();
  if (SMOKE) tracePageLoads();
  const win = await ensureMainWindow();
  log('app', '窗口已就绪');

  if (SMOKE) {
    void runSmokeTest(win);
  } else {
    initTray();
  }
}

/* ------------------------------ 生命周期 ------------------------------ */

let quitStarted = false;

app.on('before-quit', (event) => {
  if (quitStarted) return;
  quitStarted = true;
  event.preventDefault();
  destroyTray();
  void stopSidecar(QUIT_SIDECAR_GRACE_MS).finally(() => app.exit(0));
});

app.on('window-all-closed', () => {
  if (SMOKE) {
    void smokeFail('窗口在冒烟测试完成前被关闭');
    return;
  }
  // 关闭行为是「直接退出」、或用户刚在「每次询问」里选了退出：各平台都退出；
  // 否则沿用 macOS 惯例（窗口全关后应用保留，可从托盘重新打开）
  if (process.platform !== 'darwin' || getCloseBehavior() === 'quit' || isQuitting()) {
    app.quit();
  }
});

app.on('activate', () => {
  void ensureMainWindow();
});

/* ------------------------------ 冒烟模式 ------------------------------ */

function timeoutReject(ms: number, what: string): Promise<never> {
  return new Promise((_resolve, reject) => {
    setTimeout(() => reject(new Error(`${what}超时（${ms}ms）`)), ms);
  });
}

/** 冒烟期间的页面加载事件：失败时一并打印，方便判断卡在哪一步 */
const loadTrace: string[] = [];
function traceLoad(line: string): void {
  if (loadTrace.length < 60) loadTrace.push(`${new Date().toISOString().slice(11, 23)} ${line}`);
}

/** 在任何窗口创建之前挂上加载事件监听，第一条导航也不会漏 */
function tracePageLoads(): void {
  app.on('web-contents-created', (_e, wc) => {
    wc.on('did-start-navigation', (_ev, url, isInPlace, isMainFrame) => traceLoad(`start-navigation main=${isMainFrame} inPlace=${isInPlace} ${url.slice(0, 90)}`));
    wc.on('did-navigate', (_ev, url) => traceLoad(`navigate ${url.slice(0, 90)}`));
    wc.on('did-finish-load', () => traceLoad(`finish-load ${wc.getURL().slice(0, 90)}`));
    wc.on('did-fail-load', (_ev, code, desc, url, isMainFrame) => traceLoad(`fail-load main=${isMainFrame} ${code} ${desc} ${url.slice(0, 90)}`));
    wc.on('did-stop-loading', () => traceLoad(`stop-loading mainFrameLoading=${wc.isLoadingMainFrame()} loading=${wc.isLoading()}`));
    wc.on('render-process-gone', (_ev, details) => traceLoad(`render-process-gone ${details.reason} (${details.exitCode})`));
  });
}

/**
 * 等主文档加载完成。ensureMainWindow() 返回时 loadFile 已经 resolve（did-finish-load 已触发），
 * 所以正常情况下直接返回。
 *
 * 注意：loadFile 的 Promise 是在 did-finish-load 的回调里 resolve 的，那一刻 loading 标志还没清
 * （要到紧接着的 did-stop-loading 才清）。所以先等几拍让标志落定，再判断主框架是否真的还在加载；
 * 不能一看到 isLoading 为真就等 did-finish-load——它不会再触发第二次，只会白白等到超时。
 */
async function waitForDidFinishLoad(win: BrowserWindow): Promise<void> {
  const wc = win.webContents;
  for (let i = 0; i < 30 && wc.isLoadingMainFrame(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!wc.isLoadingMainFrame()) return;
  traceLoad(`wait: 主框架仍在加载 url=${wc.getURL().slice(0, 90)}`);
  await new Promise<void>((resolve, reject) => {
    wc.once('did-finish-load', () => resolve());
    wc.once('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (isMainFrame) reject(new Error(`主文档加载失败 ${code} ${desc} ${url.slice(0, 90)}`));
    });
  });
}

async function pollRendererReady(win: BrowserWindow): Promise<void> {
  const deadline = Date.now() + SMOKE_POLL_TIMEOUT_MS;
  let lastReason = '尚未执行检查';
  while (Date.now() < deadline) {
    try {
      const ready = (await win.webContents.executeJavaScript('window.__ovncReady === true')) === true;
      if (ready) return;
      lastReason = 'window.__ovncReady !== true';
    } catch (err) {
      lastReason = errText(err);
    }
    await new Promise((resolve) => setTimeout(resolve, SMOKE_POLL_INTERVAL_MS));
  }
  throw new Error(`渲染进程 30 秒内未就绪（${lastReason}）`);
}

async function runSmokeTest(win: BrowserWindow): Promise<void> {
  let rendererReady = false;
  try {
    const backendReady = new Promise<{ baseUrl: string; token: string }>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`后端未在 ${SMOKE_BACKEND_TIMEOUT_MS}ms 内就绪`)),
        SMOKE_BACKEND_TIMEOUT_MS,
      );
      // 后端启动失败（比如引擎缺文件、一起动就退出）就立刻失败，不等超时。
      // 失败可能发生在冒烟检查开始之前，那种情况记在 lastBackendFailure 里
      const failFast = (message: string) => {
        clearTimeout(timer);
        reject(new Error(message));
      };
      if (lastBackendFailure) failFast(lastBackendFailure);
      else onBackendFailed(failFast);
      onBackendReady((cfg) => {
        clearTimeout(timer);
        resolve(cfg);
      });
    });
    const [, cfg] = await Promise.all([
      Promise.race([waitForDidFinishLoad(win), timeoutReject(SMOKE_WINDOW_TIMEOUT_MS, '窗口加载')]),
      Promise.race([backendReady, timeoutReject(SMOKE_BACKEND_TIMEOUT_MS, '后端就绪')]),
    ]);
    await Promise.race([
      pollRendererReady(win),
      timeoutReject(SMOKE_POLL_TIMEOUT_MS + 2_000, '渲染进程就绪'),
    ]);
    rendererReady = true;
    const m = /:([0-9]{2,5})/.exec(cfg.baseUrl);
    // 窗口开在哪块屏幕上也报出来：冒烟窗口按约定只开在副屏上
    const onScreen = screen.getDisplayMatching(win.getBounds()).id === screen.getPrimaryDisplay().id ? 'primary' : 'secondary';
    console.log(`[smoke] ok port=${m ? m[1] : '未知'} display=${onScreen}`);
    if (SMOKE_TARGET) await smokeConnect(win);
    await stopSidecar(1_000);
    app.exit(0);
  } catch (err) {
    // 页面加载事件只在启动阶段失败时才有用：渲染进程都起来了还失败，问题不在加载上
    const events = !rendererReady && loadTrace.length ? `；页面加载事件：${loadTrace.join(' | ')}` : '';
    await smokeFail(`${errText(err)}${events}`);
  }
}

/**
 * 可选的冒烟第二步：真实连一台免密码的主机（OPENVNC_SMOKE_TARGET=主机:端口），
 * 确认在 Electron 里整条链路（预加载桥 → 令牌 → 会话接口 → WebSocket → 解码出帧）都通。
 * 成功打印 `[smoke] session ok …`；失败按冒烟失败处理。
 */
async function smokeConnect(win: BrowserWindow): Promise<void> {
  const [host, portText] = SMOKE_TARGET.split(':');
  const port = Number(portText);
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`OPENVNC_SMOKE_TARGET 格式应为 主机:端口，收到的是「${SMOKE_TARGET}」`);
  }
  console.log(`[smoke] 连接测试目标 ${host}:${port}`);
  const result = (await win.webContents.executeJavaScript(`(async () => {
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
    const sessions = pinia._s.get('sessions');
    let tab;
    try {
      // 不弹窗的打开方式：连不上会直接抛错，而不是停在错误对话框里等人处理
      tab = await sessions.openAdhocUnattended(${JSON.stringify(host)}, ${port});
    } catch (err) {
      return { ok: false, reason: String(err && err.message ? err.message : err) };
    }
    if (!tab) return { ok: false, reason: '未能建立会话（目标可能需要密码）' };
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const t = sessions.tabBySession(tab.sessionId);
      if (!t) return { ok: false, reason: '会话标签消失' };
      if (t.status === 'closed') return { ok: false, reason: t.statusText || '会话已断开' };
      if (t.status === 'connected' && t.stats.frontFps > 0 && t.width > 0) {
        // 第一帧的读数只代表刚连上的那一秒：再等两秒取稳态帧率
        await new Promise((resolve) => setTimeout(resolve, 2000));
        return { ok: true, fps: t.stats.frontFps, width: t.width, height: t.height, encoding: t.stats.encoding };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return { ok: false, reason: '15 秒内没有收到画面' };
  })()`)) as { ok: boolean; reason?: string; fps?: number; width?: number; height?: number; encoding?: string };
  if (!result.ok) throw new Error(`连接测试失败：${result.reason ?? '未知原因'}`);
  console.log(`[smoke] session ok ${result.width}x${result.height} ${result.fps} fps ${result.encoding}`);
}
