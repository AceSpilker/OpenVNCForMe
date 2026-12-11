import { Menu, Tray, app, nativeImage } from 'electron';
import * as path from 'node:path';
import { errText, log } from './logger';
import { iconDir, isDev } from './paths';
import { sendToRenderer, setQuitting, showMainWindow } from './window';

/**
 * 系统托盘：
 * - macOS 菜单栏：纯黑的显示器模板图（16pt，另带 32px 的 @2x），系统随菜单栏深浅色自动配色
 * - Windows / Linux：彩色的应用小图标（32px，另带 64px 的 @2x）
 *   这些文件由 scripts/make-icons.py 生成，随 files 打进 asar
 * - 菜单：收藏/最近主机（渲染进程推送，点击向渲染进程发 tray:connect 并显示主窗口）、
 *   「打开主窗口」「锁定」、分隔线、「退出」
 * - 冒烟模式不创建托盘
 */

let tray: Tray | null = null;
let entries: { id: number; name: string }[] = [];

function quitApp(): void {
  setQuitting(true);
  app.quit();
}

/** 读入 name.png。同目录下的 name@2x.png 会被 Electron 自动当作 2 倍图一并带上，高分屏上不糊 */
function loadIcon(name: string): Electron.NativeImage {
  return nativeImage.createFromPath(path.join(iconDir(), `${name}.png`));
}

function buildTrayImage(): Electron.NativeImage {
  if (process.platform === 'darwin') {
    const image = loadIcon('tray-template');
    image.setTemplateImage(true);
    return image;
  }
  return loadIcon('tray-color');
}

function rebuildMenu(): void {
  if (!tray) return;
  const hostItems: Electron.MenuItemConstructorOptions[] = entries.length
    ? entries.map((e) => ({
        label: e.name,
        click: () => {
          showMainWindow();
          sendToRenderer('tray:connect', e.id);
        },
      }))
    : [{ label: '暂无收藏 / 最近主机', enabled: false }];

  const menu = Menu.buildFromTemplate([
    ...hostItems,
    { type: 'separator' },
    { label: '打开主窗口', click: () => showMainWindow() },
    {
      label: '锁定',
      click: () => sendToRenderer('tray:lock'),
    },
    { type: 'separator' },
    { label: '退出', click: () => quitApp() },
  ]);
  tray.setContextMenu(menu);
}

/** 渲染进程推送托盘条目 */
export function setTrayEntries(list: unknown): void {
  if (!Array.isArray(list)) return;
  entries = list
    .filter((it): it is { id: number; name: string } =>
      it !== null && typeof it === 'object' &&
      typeof (it as { id?: unknown }).id === 'number' &&
      typeof (it as { name?: unknown }).name === 'string')
    .slice(0, 10);
  rebuildMenu();
}

export function initTray(): void {
  if (tray) return;
  if (isDev()) log('tray', '开发模式创建托盘');
  const image = buildTrayImage();
  tray = new Tray(image);
  tray.setToolTip('OpenVNCForMe');
  tray.on('click', () => {
    // macOS 有菜单时 click 不触发；Windows / Linux 点击显示主窗口
    showMainWindow();
  });
  rebuildMenu();
  log('tray', '托盘已创建');
}

export function destroyTray(): void {
  if (!tray) return;
  try {
    tray.destroy();
  } catch (err) {
    log('tray', `托盘销毁异常：${errText(err)}`);
  }
  tray = null;
}
