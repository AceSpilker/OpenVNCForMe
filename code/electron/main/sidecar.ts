import { spawn, type ChildProcess } from 'node:child_process';
import { app } from 'electron';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BackendConfig } from '../../shared/electron';
import { errText, log } from './logger';
import { isDev, projectRoot } from './paths';

/**
 * Python 侧车进程管理。
 *
 * - 开发环境：code/backend/.venv 的 python -m app.main（cwd=code/backend）
 *   或 OPENVNC_ENGINE 指定的打包产物（在打包前验证引擎）
 * - 打包环境：${resourcesPath}/engine-<arch>/openvnc-engine/openvnc-engine[.exe]
 *
 * 后端需要的环境变量里，OPENVNC_HELPER（远程助手，文件剪贴板的本机桥接）的位置由 helperBin() 决定。
 *
 * 鉴权令牌 OPENVNC_TOKEN 每次启动随机生成（32 字节 hex）；
 * 就绪判定：ready 文件被写入，或 stdout 出现 {"type":"ready","port":<int>,...}；
 * 就绪后再以 token 调 GET /api/health 确认；30 秒未就绪视为失败。
 */

const READY_TIMEOUT_MS = 30_000;
const READY_POLL_MS = 120;
const HEALTH_CHECK_TIMEOUT_MS = 2_500;

export type SidecarState = 'stopped' | 'starting' | 'ready' | 'failed';

let child: ChildProcess | null = null;
let state: SidecarState = 'stopped';
let config: BackendConfig | null = null;
let token = '';
let readyFilePath = '';
let stopping = false;
let stoppingResolve: (() => void) | null = null;

const readyListeners = new Set<(cfg: BackendConfig) => void>();
const failedListeners = new Set<(message: string) => void>();

export function onBackendReady(cb: (cfg: BackendConfig) => void): void {
  readyListeners.add(cb);
}

export function onBackendFailed(cb: (message: string) => void): void {
  failedListeners.add(cb);
}

export function getBackendConfig(): BackendConfig | null {
  return config;
}

export function getSidecarState(): SidecarState {
  return state;
}

function emitReady(cfg: BackendConfig): void {
  for (const cb of readyListeners) {
    try {
      cb(cfg);
    } catch (err) {
      log('sidecar', `ready 回调异常：${errText(err)}`);
    }
  }
}

function emitFailed(message: string): void {
  log('sidecar', `失败：${message}`);
  for (const cb of failedListeners) {
    try {
      cb(message);
    } catch (err) {
      log('sidecar', `failed 回调异常：${errText(err)}`);
    }
  }
}

function markFailed(message: string): void {
  if (state === 'ready' || state === 'failed') {
    // 就绪后进程退出走另一条路径；避免重复失败广播
    if (state === 'ready') {
      state = 'failed';
      config = null;
      emitFailed(message);
    }
    return;
  }
  state = 'failed';
  config = null;
  emitFailed(message);
}

/** 开发环境后端解释器；不存在返回 null */
function devPython(): string | null {
  const rel = process.platform === 'win32'
    ? path.join('backend', '.venv', 'Scripts', 'python.exe')
    : path.join('backend', '.venv', 'bin', 'python');
  const p = path.join(projectRoot(), rel);
  return fs.existsSync(p) ? p : null;
}

/** 打包环境侧车可执行文件 */
function packagedEngineBin(): string {
  const archDir = `engine-${process.arch}`;
  const name = process.platform === 'win32' ? 'openvnc-engine.exe' : 'openvnc-engine';
  return path.join(process.resourcesPath, archDir, 'openvnc-engine', name);
}

/**
 * 远程助手（文件剪贴板的本机桥接）。打包后在 ${resourcesPath}/helper/ 下；开发环境用 npm run helper:build
 * 的产物。没有就返回空字符串，后端会把文件剪贴板显示成「这个安装包里没有助手」。
 * 打包环境只认应用包里的那一个：不看环境变量，免得被环境里的路径换成别的程序。
 */
function helperBin(): string {
  const name = process.platform === 'win32' ? 'openvnc-helper.exe' : 'openvnc-helper';
  if (isDev()) {
    // 开发 / 测试时可以用 OPENVNC_HELPER 指定别的程序（端到端用例用一个假的桥接）
    const override = (process.env.OPENVNC_HELPER || '').trim();
    if (override) return fs.existsSync(override) ? override : '';
    const built = path.join(projectRoot(), 'dist', 'helper', `${process.platform === 'darwin' ? 'mac' : 'win'}-${process.arch}`, name);
    return fs.existsSync(built) ? built : '';
  }
  const packaged = path.join(process.resourcesPath, 'helper', name);
  return fs.existsSync(packaged) ? packaged : '';
}

function parseReadyPort(raw: string): number | null {
  try {
    const obj = JSON.parse(raw) as { type?: string; port?: unknown };
    if (obj && typeof obj.port === 'number' && Number.isFinite(obj.port) && obj.port > 0) {
      return obj.port;
    }
  } catch {
    /* 非 JSON 行忽略 */
  }
  return null;
}

function readReadyFilePort(): number | null {
  try {
    const raw = fs.readFileSync(readyFilePath, 'utf8');
    return parseReadyPort(raw);
  } catch {
    return null;
  }
}

/** GET /api/health，带 X-App-Token；2xx 且 body.ok===true 视为通过 */
function healthCheck(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/health', method: 'GET', headers: { 'X-App-Token': token }, timeout: HEALTH_CHECK_TIMEOUT_MS },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => {
          if (chunks.length < 64) chunks.push(c);
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            resolve(false);
            return;
          }
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { ok?: boolean };
            resolve(body.ok === true || body.ok === undefined);
          } catch {
            resolve(true); // 200 但非 JSON：仍视为 HTTP 层就绪
          }
        });
        res.on('error', () => resolve(false));
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

function waitForExit(childProcess: ChildProcess, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (childProcess.exitCode !== null || !childProcess.pid) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => resolve(false), ms);
    childProcess.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** 结束子进程：POSIX 先 SIGTERM（graceMs 后 SIGKILL），Windows 用 taskkill /T /F */
async function killProcess(childProcess: ChildProcess, graceMs: number): Promise<void> {
  if (!childProcess.pid || childProcess.exitCode !== null) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(childProcess.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      return;
    } catch (err) {
      log('sidecar', `taskkill 失败，回退 kill：${errText(err)}`);
      try {
        childProcess.kill();
      } catch {
        /* 忽略 */
      }
      return;
    }
  }
  try {
    childProcess.kill('SIGTERM');
  } catch {
    return;
  }
  const exited = await waitForExit(childProcess, graceMs);
  if (!exited) {
    log('sidecar', `SIGTERM 后 ${graceMs}ms 仍存活，发送 SIGKILL`);
    try {
      childProcess.kill('SIGKILL');
    } catch {
      /* 忽略 */
    }
  }
}

/**
 * 启动侧车并等待就绪。成功 resolve BackendConfig；失败 reject 中文错误消息。
 * 重复调用时先返回已有配置或拒绝。
 */
export function startSidecar(): Promise<BackendConfig> {
  if (config) return Promise.resolve(config);
  if (state === 'starting') {
    return new Promise((resolve, reject) => {
      const onReady = (cfg: BackendConfig) => {
        readyListeners.delete(onReady);
        resolve(cfg);
      };
      const onFail = (message: string) => {
        failedListeners.delete(onFail);
        reject(new Error(message));
      };
      readyListeners.add(onReady);
      failedListeners.add(onFail);
    });
  }
  return launch();
}

function launch(): Promise<BackendConfig> {
  state = 'starting';
  config = null;
  stopping = false;
  token = crypto.randomBytes(32).toString('hex');
  readyFilePath = path.join(
    os.tmpdir(),
    `openvnc-ready-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`,
  );
  // 清掉可能残留的旧文件
  try {
    fs.rmSync(readyFilePath, { force: true });
  } catch {
    /* 忽略 */
  }

  let bin: string;
  let args: string[];
  let cwd: string;

  // 开发模式下可以用 OPENVNC_ENGINE 指定打包好的引擎可执行文件：
  // 不用等 electron-builder 出安装包，就能验证 PyInstaller 产物（配合 OPENVNC_SMOKE=1）。
  const engineOverride = isDev() ? (process.env.OPENVNC_ENGINE || '').trim() : '';
  if (engineOverride) {
    bin = engineOverride;
    if (!fs.existsSync(bin)) {
      const msg = `OPENVNC_ENGINE 指定的引擎不存在：${bin}`;
      markFailed(msg);
      return Promise.reject(new Error(msg));
    }
    args = [];
    cwd = path.dirname(bin);
  } else if (isDev()) {
    const python = devPython();
    if (!python) {
      const msg = '未找到后端 Python 虚拟环境，请先运行 npm run backend:setup';
      markFailed(msg);
      return Promise.reject(new Error(msg));
    }
    bin = python;
    args = ['-m', 'app.main'];
    cwd = path.join(projectRoot(), 'backend');
  } else {
    bin = packagedEngineBin();
    if (!fs.existsSync(bin)) {
      const msg = `侧车引擎不存在：${bin}`;
      markFailed(msg);
      return Promise.reject(new Error(msg));
    }
    args = [];
    cwd = path.dirname(bin);
  }

  // 数据目录显式指定：开发环境放在 backend/.data（不碰真实用户数据），打包后放在 userData/data
  const dataDir = isDev() ? path.join(projectRoot(), 'backend', '.data') : path.join(app.getPath('userData'), 'data');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPENVNC_TOKEN: token,
    OPENVNC_READY_FILE: readyFilePath,
    OPENVNC_DATA_DIR: dataDir,
    // 后端盯着 stdin：这根管道断了（主进程崩溃或被强杀）它就自己退出，不留孤儿进程
    OPENVNC_WATCH_PARENT: '1',
    // OPENVNC_PORT 不设置，交由后端绑定随机端口并通过 stdout/ready 文件回报
  };
  delete env.OPENVNC_PORT;
  // 远程助手的本机桥接：有才告诉后端在哪
  const helper = helperBin();
  if (helper) env.OPENVNC_HELPER = helper;
  else delete env.OPENVNC_HELPER;

  log('sidecar', `启动：${bin} ${args.join(' ')}（cwd=${cwd}）`);

  return new Promise<BackendConfig>((resolve, reject) => {
    let settled = false;
    let stdoutPort: number | null = null;
    let lineBuf = '';

    const finish = (fn: typeof resolve | typeof reject, value: BackendConfig | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      clearInterval(poller);
      (fn as (v: BackendConfig | Error) => void)(value);
    };

    let proc: ChildProcess;
    try {
      // stdin 必须是打开着的管道（不能是 ignore）：后端靠「读到 EOF」判断主进程已经不在了
      proc = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      const msg = `侧车进程启动失败：${errText(err)}`;
      markFailed(msg);
      return reject(new Error(msg));
    }
    child = proc;
    log('sidecar', `进程已创建 pid=${proc.pid}`);

    const onLine = (line: string): void => {
      log('sidecar.out', line.length > 4000 ? `${line.slice(0, 4000)}…` : line);
      if (state !== 'starting') return;
      // 就绪行允许 {"type":"ready","port":...} 或任意含 port 的 JSON
      const port = parseReadyPort(line);
      if (port !== null) stdoutPort = port;
    };

    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => {
      // 只处理完整的行：就绪行可能被拆在两个数据块里到达，半行留着等下一段
      lineBuf += chunk;
      let idx: number;
      while ((idx = lineBuf.indexOf('\n')) >= 0) {
        const line = lineBuf.slice(0, idx).replace(/\r$/, '');
        lineBuf = lineBuf.slice(idx + 1);
        if (line) onLine(line);
      }
    });
    proc.stdout?.on('end', () => {
      if (lineBuf.trim()) onLine(lineBuf.trim());
      lineBuf = '';
    });
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        const t = line.replace(/\r$/, '').trim();
        if (t) log('sidecar.err', t.length > 4000 ? `${t.slice(0, 4000)}…` : t);
      }
    });

    proc.on('error', (err) => {
      log('sidecar', `进程错误：${errText(err)}`);
      finish(reject, new Error(`侧车进程错误：${errText(err)}`));
    });

    proc.on('exit', (code, signal) => {
      log('sidecar', `进程退出 code=${code} signal=${signal}`);
      child = null;
      if (stopping) {
        if (stoppingResolve) {
          stoppingResolve();
          stoppingResolve = null;
        }
        return;
      }
      if (state === 'starting') {
        finish(reject, new Error(`后端在就绪前退出（code=${code ?? signal ?? '未知'}），详见日志 ${logFileLabel()}`));
        markFailed(`后端在就绪前退出（code=${code ?? signal ?? '未知'}）`);
      } else if (state === 'ready') {
        markFailed(`后端进程意外退出（code=${code ?? signal ?? '未知'}）`);
      }
    });

    const poller = setInterval(() => {
      if (state !== 'starting') return;
      if (stdoutPort === null) {
        const fromFile = readReadyFilePort();
        if (fromFile !== null) {
          log('sidecar', `ready 文件已写入 port=${fromFile}`);
          stdoutPort = fromFile;
        }
      }
    }, READY_POLL_MS);

    const watchdog = setTimeout(() => {
      if (state !== 'starting') return;
      finish(reject, new Error(`后端 30 秒内未就绪（未收到 ready 信号）`));
      markFailed('后端 30 秒内未就绪');
      void killProcess(proc, 1500);
    }, READY_TIMEOUT_MS);

    // 就绪探测：拿到端口后轮询 /api/health
    const probe = setInterval(() => {
      if (state !== 'starting' || settled) {
        clearInterval(probe);
        return;
      }
      const port = stdoutPort;
      if (port === null) return;
      void healthCheck(port).then((ok) => {
        if (state !== 'starting' || settled) return;
        if (ok) {
          state = 'ready';
          config = { baseUrl: `http://127.0.0.1:${port}`, token };
          log('sidecar', `就绪：${config.baseUrl}`);
          finish(resolve, config);
          emitReady(config);
        }
      });
    }, 250);
  });
}

function logFileLabel(): string {
  return 'userData/logs/main.log';
}

/**
 * 停止侧车：先 SIGTERM，graceMs 后仍存活则 SIGKILL（Windows 走 taskkill /T /F）。
 * 正常停止不触发「意外退出」失败广播。
 */
export async function stopSidecar(graceMs = 3_000): Promise<void> {
  const proc = child;
  if (!proc) return;
  stopping = true;
  state = 'stopped';
  config = null;
  child = null;
  await killProcess(proc, graceMs);
  // killProcess 已按 graceMs 升级到 SIGKILL（Windows 为 taskkill /T /F），此处兜底等待进程真正退出
  await waitForExit(proc, 1_000);
  try {
    fs.rmSync(readyFilePath, { force: true });
  } catch {
    /* 忽略 */
  }
  log('sidecar', '已停止');
}
