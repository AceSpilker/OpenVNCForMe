import { app } from 'electron';
import * as path from 'node:path';

/**
 * 项目根目录（package.json 所在目录）。
 * - 开发环境：`npx electron .` 的 cwd，即 code/；
 * - 打包后：app.asar 根（electron-builder 以 projectDir 为打包根）。
 */
export function projectRoot(): string {
  return app.getAppPath();
}

/** 主进程源码目录（编译产物侧），例如 dist-electron/electron/main */
export function mainDir(): string {
  return __dirname;
}

/** preload 编译产物路径（asar 内） */
export function preloadPath(): string {
  return path.join(__dirname, '../preload/index.js');
}

/** 生产环境渲染进程入口（Vite 构建产物） */
export function rendererIndexHtml(): string {
  return path.join(projectRoot(), 'dist', 'renderer', 'index.html');
}

/** 图标文件所在目录。托盘用的几个文件已随 files 打进 asar；开发模式下这里就是源码目录 */
export function iconDir(): string {
  return path.join(projectRoot(), 'electron', 'builder');
}

/** 应用图标母版（1024×1024）。开发模式下给 Dock / 窗口用；打包后系统用的是安装包里的 icon.icns / icon.ico */
export function appIconPath(): string {
  return path.join(iconDir(), 'icon.png');
}

/** 是否为开发模式 */
export function isDev(): boolean {
  return !app.isPackaged;
}
