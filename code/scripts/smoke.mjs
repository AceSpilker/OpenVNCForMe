/**
 * Electron 冒烟测试：真实启动应用，确认能启动、后端就绪、并真实连上一台免密码主机出画面。
 *
 * 用法（在 code/ 下）：
 *   npm run build && npm run engine:build && npm run smoke          # 开发版 Electron + 打包好的引擎
 *   npm run dist && npm run smoke -- --app                          # electron-builder 打出来的真实应用
 *
 * 流程：
 *   1. 起一台演示 VNC 服务端（tools.demo_server，只监听本机，端口由系统随机分配，避开 5900 等常用端口）；
 *   2. 以 OPENVNC_SMOKE=1、OPENVNC_SMOKE_TARGET=127.0.0.1:<端口> 启动应用：
 *      - 默认：node_modules 里的 Electron 加载本项目，OPENVNC_ENGINE 指向 dist/engine-<arch> 的引擎；
 *      - --app：直接运行 dist/stage 里打包好的应用（解包目录，electron-builder 的暂存输出，真正要发布的内容）；
 *   3. 主进程冒烟逻辑通过后退出码 0；任何一步失败退出码非 0，原因以 [smoke] fail 开头打印。
 *      成功时打印 `[smoke] ok port=… display=secondary`：冒烟窗口开在副屏上（主屏幕有人在工作）。
 *      机器上只有一块屏幕时应用会直接报错退出（不会在主屏上将就着开）；CI 这类环境设 OPENVNC_DISPLAY=primary 放开。
 *
 * 端口 5900 在 macOS 上是系统自带的「屏幕共享」，这里绝不使用。
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CODE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** electron-builder 的暂存输出目录（scripts/dist.mjs 把它收进 releases/<版本>/，解包目录留在这里） */
const RELEASE_DIR = path.resolve(CODE_ROOT, 'dist', 'stage');
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const ARCH_DIR = process.arch === 'arm64' ? 'engine-arm64' : 'engine-x64';
const PRODUCT = 'OpenVNCForMe';
const SMOKE_TIMEOUT_MS = 150_000;

const runPackagedApp = process.argv.includes('--app');

function fail(message, code = 2) {
  console.error(`[smoke] fail ${message}`);
  process.exit(code);
}

function engineBinary() {
  const name = IS_WIN ? 'openvnc-engine.exe' : 'openvnc-engine';
  return path.join(CODE_ROOT, 'dist', ARCH_DIR, 'openvnc-engine', name);
}

function devPython() {
  const rel = IS_WIN ? ['Scripts', 'python.exe'] : ['bin', 'python'];
  return path.join(CODE_ROOT, 'backend', '.venv', ...rel);
}

/** electron-builder 的产物里应用可执行文件的位置（x64 的解包目录不带架构后缀，arm64 带 -arm64） */
function packagedAppBinaries() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const unpackedDirs = arch === 'x64' ? ['win-unpacked', 'mac'] : [`win-${arch}-unpacked`, `mac-${arch}`];
  if (IS_MAC) {
    return unpackedDirs.map((dir) => path.join(RELEASE_DIR, dir, `${PRODUCT}.app`, 'Contents', 'MacOS', PRODUCT));
  }
  if (IS_WIN) return unpackedDirs.map((dir) => path.join(RELEASE_DIR, dir, `${PRODUCT}.exe`));
  return unpackedDirs.map((dir) => path.join(RELEASE_DIR, dir, 'openvncforme'));
}

/** 系统分配一个空闲端口：先占住再放出来给演示服务端用 */
function reservePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function waitForPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const sock = net.connect({ host: '127.0.0.1', port });
      sock.unref();
      sock.once('connect', () => {
        sock.destroy();
        resolve();
      });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() > deadline) reject(new Error(`演示服务端 ${timeoutMs}ms 内没有监听 ${port}`));
        else setTimeout(tryOnce, 150);
      });
    };
    tryOnce();
  });
}

async function main() {
  const python = devPython();
  if (!fs.existsSync(python)) fail(`未找到后端 Python 虚拟环境（${python}），请先运行 npm run backend:setup`);

  // 冒烟窗口只开在副屏上（主屏幕有人在工作）；只有一块屏幕的环境（比如 CI）用 OPENVNC_DISPLAY=primary 放开
  const env = { ...process.env, OPENVNC_SMOKE: '1', OPENVNC_DISPLAY: process.env.OPENVNC_DISPLAY ?? 'secondary' };
  let command;
  let args;
  let label;
  if (runPackagedApp) {
    command = packagedAppBinaries().find((p) => fs.existsSync(p));
    args = [];
    label = `打包后的应用 ${command}`;
    if (!fs.existsSync(command)) fail(`找不到打包后的应用（${command}），请先运行 npm run dist`);
  } else {
    const engine = engineBinary();
    if (!fs.existsSync(engine)) fail(`找不到引擎（${engine}），请先运行 npm run engine:build`);
    const renderer = path.join(CODE_ROOT, 'dist', 'renderer', 'index.html');
    const mainJs = path.join(CODE_ROOT, 'dist-electron', 'electron', 'main', 'index.js');
    if (!fs.existsSync(renderer) || !fs.existsSync(mainJs)) fail('找不到构建产物，请先运行 npm run build');
    command = process.execPath;
    args = [path.join(CODE_ROOT, 'node_modules', 'electron', 'cli.js'), '.'];
    env.OPENVNC_ENGINE = engine;
    label = `开发版 Electron + 打包引擎 ${engine}`;
  }

  const port = await reservePort();
  console.log(`[smoke] 启动演示服务端 127.0.0.1:${port}`);
  const demo = spawn(python, ['-W', 'ignore', '-m', 'tools.demo_server', '--host', '127.0.0.1', '--port', String(port), '--fps', '15'], {
    cwd: path.join(CODE_ROOT, 'backend'),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let demoErr = '';
  demo.stderr.on('data', (chunk) => {
    demoErr += chunk.toString();
  });
  demo.on('exit', (code, signal) => {
    if (code !== null && code !== 0) console.error(`[smoke] 演示服务端退出 code=${code} signal=${signal}\n${demoErr.slice(-800)}`);
  });

  let status = 1;
  try {
    await waitForPort(port, 15_000);
    env.OPENVNC_SMOKE_TARGET = `127.0.0.1:${port}`;
    console.log(`[smoke] 启动 ${label}`);
    const started = Date.now();
    const result = spawnSync(command, args, { cwd: CODE_ROOT, env, stdio: 'inherit', timeout: SMOKE_TIMEOUT_MS });
    status = result.status ?? 1;
    if (result.error) {
      console.error(`[smoke] fail 应用没能启动或超时：${result.error.message}`);
      status = 1;
    } else {
      console.log(`[smoke] 用时 ${((Date.now() - started) / 1000).toFixed(1)} 秒，退出码 ${status}`);
    }
  } finally {
    demo.kill();
  }
  process.exit(status);
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
