#!/usr/bin/env node
/**
 * 开发启动器（npm run dev / npm run dev:web）：
 *
 *   1. 找到后端 Python（backend/.venv）；找不到提示先运行 `npm run backend:setup` 并退出非 0；
 *   web 模式：
 *     1. 生成随机 token，以环境变量 OPENVNC_TOKEN / OPENVNC_PORT（默认 59500）/ OPENVNC_READY_FILE /
 *        OPENVNC_DATA_DIR（backend/.data，不碰正式数据）启动后端 `python -m app.main`（cwd=backend），
 *        等待就绪（ready 文件或 stdout JSON 行，20 秒超时）；
 *     2. 以环境变量 OVNC_BACKEND_PORT / OVNC_BACKEND_TOKEN 启动 Vite dev server，由它在服务端注入 token；
 *     3. 打印访问地址后保持运行。
 *   electron 模式：后端由 Electron 主进程作为侧车启动（数据目录同样是 backend/.data），
 *     这里只启动 Vite dev server，再以 VITE_DEV_SERVER_URL=http://localhost:5173 启动 `electron .`。
 *
 * Ctrl+C 时按 electron → vite → backend 顺序清理子进程（Windows 走 taskkill /PID x /T /F）。
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const IS_WIN = process.platform === 'win32';
const MODE = process.argv[2] === 'web' ? 'web' : 'electron';
const CODE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BACKEND_DIR = path.join(CODE_ROOT, 'backend');
const VENV_PYTHON = path.join(
  BACKEND_DIR,
  '.venv',
  IS_WIN ? path.join('Scripts', 'python.exe') : path.join('bin', 'python'),
);
const VITE_ENTRY = path.join(CODE_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
const ELECTRON_ENTRY = path.join(CODE_ROOT, 'node_modules', 'electron', 'cli.js');
const VITE_URL = 'http://localhost:5173';
const BACKEND_READY_TIMEOUT_MS = 20_000;
const VITE_READY_TIMEOUT_MS = 30_000;

const TOKEN = randomBytes(32).toString('hex');
const PORT = String(process.env.OPENVNC_PORT || 59500);
const READY_FILE = path.join(
  os.tmpdir(),
  `openvnc-dev-ready-${process.pid}-${randomBytes(6).toString('hex')}.json`,
);

const children = [];
let shuttingDown = false;

function log(tag, message) {
  process.stdout.write(`[${tag}] ${message}\n`);
}

function fail(message) {
  process.stderr.write(`[dev] 错误：${message}\n`);
  process.exit(1);
}

function run(cmd, args, options = {}) {
  const child = spawn(cmd, args, {
    cwd: CODE_ROOT,
    detached: !IS_WIN, // POSIX 独立进程组，便于整组终止
    windowsHide: true,
    ...options,
  });
  children.push(child);
  return child;
}

/** 终止子进程（Windows 终止整棵进程树） */
function killChild(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null) return;
  try {
    if (IS_WIN) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      try {
        process.kill(-child.pid, signal); // 先杀进程组
      } catch {
        child.kill(signal);
      }
    }
  } catch {
    /* 进程可能已退出 */
  }
}

async function cleanupAndExit(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('dev', '正在停止所有子进程…');
  // electron → vite → backend
  for (let i = children.length - 1; i >= 0; i -= 1) {
    killChild(children[i]);
  }
  try {
    fs.rmSync(READY_FILE, { force: true });
  } catch {
    /* 忽略 */
  }
  // 给 SIGTERM 一点时间，仍存活则强杀
  setTimeout(() => {
    for (const child of children) {
      if (IS_WIN || child.exitCode !== null) continue;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          /* 忽略 */
        }
      }
    }
    process.exit(code);
  }, 1_500);
}

process.on('SIGINT', () => {
  void cleanupAndExit(0);
});
process.on('SIGTERM', () => {
  void cleanupAndExit(0);
});

/** 逐行读取流 */
function pipeLines(stream, onLine) {
  const rl = readline.createInterface({ input: stream });
  rl.on('line', (line) => {
    const t = line.replace(/\r$/, '');
    if (t) onLine(t);
  });
  return rl;
}

function readReadyFilePort() {
  try {
    const raw = fs.readFileSync(READY_FILE, 'utf8');
    const obj = JSON.parse(raw);
    if (obj && typeof obj.port === 'number') return obj.port;
    return PORT;
  } catch {
    return null;
  }
}

/** 启动后端并等待就绪，resolve 实际端口 */
function startBackend() {
  return new Promise((resolve, reject) => {
    log('backend', `启动：${VENV_PYTHON} -m app.main（cwd=${path.relative(CODE_ROOT, BACKEND_DIR)}）`);
    const child = run(VENV_PYTHON, ['-m', 'app.main'], {
      cwd: BACKEND_DIR,
      env: {
        ...process.env,
        OPENVNC_TOKEN: TOKEN,
        OPENVNC_PORT: PORT,
        OPENVNC_READY_FILE: READY_FILE,
        // 开发模式的数据放在 backend/.data，与正式安装版互不影响；显式给了 OPENVNC_DATA_DIR 则尊重它
        OPENVNC_DATA_DIR: process.env.OPENVNC_DATA_DIR || path.join(BACKEND_DIR, '.data'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdoutPort = null;
    let settled = false;
    const recentLines = [];

    const remember = (line) => {
      recentLines.push(line);
      if (recentLines.length > 20) recentLines.shift();
    };

    pipeLines(child.stdout, (line) => {
      log('backend', line);
      remember(line);
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj.port === 'number') stdoutPort = obj.port;
      } catch {
        /* 非 JSON 行 */
      }
    });
    pipeLines(child.stderr, (line) => {
      log('backend:err', line);
      remember(line);
    });

    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`后端进程提前退出（code=${code}）。最近输出：\n  ${recentLines.join('\n  ')}`));
      }
    });

    const poller = setInterval(() => {
      const fromFile = readReadyFilePort();
      if (fromFile !== null) stdoutPort = fromFile;
    }, 200);

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearInterval(poller);
      reject(new Error(
        `后端 20 秒内未就绪（未检测到 ready 文件或 stdout JSON）。最近输出：\n  ${recentLines.join('\n  ')}`,
      ));
      killChild(child);
    }, BACKEND_READY_TIMEOUT_MS);

    const check = setInterval(() => {
      if (settled) {
        clearInterval(check);
        return;
      }
      if (stdoutPort !== null) {
        settled = true;
        clearInterval(check);
        clearTimeout(timeout);
        clearInterval(poller);
        resolve({ port: stdoutPort, child });
      }
    }, 120);
  });
}

/** 等待 HTTP 地址可访问 */
async function waitForHttp(url, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1_500) });
      if (res.status < 500) return;
    } catch {
      /* 继续等 */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  fail(`${what}在 ${timeoutMs / 1000} 秒内未就绪：${url}`);
}

async function main() {
  if (!fs.existsSync(VENV_PYTHON)) {
    process.stderr.write(
      '[dev] 未找到后端 Python 虚拟环境（backend/.venv）。\n' +
        '[dev] 请先运行：npm run backend:setup\n',
    );
    process.exit(1);
  }
  if (!fs.existsSync(VITE_ENTRY)) {
    fail('未找到 node_modules/vite，请先执行 npm install');
  }

  /** 启动 Vite dev server；退出时连带收尾 */
  function startVite(backendPort, backendToken) {
    const vite = run(process.execPath, [VITE_ENTRY, '--config', 'frontend/vite.config.ts'], {
      env: { ...process.env, OVNC_BACKEND_PORT: backendPort, OVNC_BACKEND_TOKEN: backendToken },
      stdio: 'inherit',
    });
    vite.on('exit', (code) => {
      if (!shuttingDown) {
        log('dev', `Vite 退出（code=${code}）`);
        void cleanupAndExit(code ?? 0);
      }
    });
    return vite;
  }

  if (MODE === 'web') {
    const { port } = await startBackend();
    log('dev', `后端就绪：http://127.0.0.1:${port}`);
    log('dev', '启动 Vite dev server…');
    startVite(String(port), TOKEN);
    await waitForHttp(VITE_URL, VITE_READY_TIMEOUT_MS, 'Vite dev server');
    log('dev', 'Web 开发模式已就绪');
    log('dev', `访问地址：${VITE_URL}（后端 API 与 token 由 Vite 服务端代理注入，渲染进程无需感知）`);
    log('dev', '按 Ctrl+C 退出（将同时停止 Vite 与后端）');
    return;
  }

  if (!fs.existsSync(ELECTRON_ENTRY)) {
    fail('未找到 node_modules/electron，请先执行 npm install');
  }
  log('dev', '启动 Vite dev server…（后端由 Electron 主进程作为侧车启动）');
  startVite(PORT, '');
  await waitForHttp(VITE_URL, VITE_READY_TIMEOUT_MS, 'Vite dev server');

  log('dev', '启动 Electron…');
  const electron = run(process.execPath, [ELECTRON_ENTRY, '.'], {
    env: {
      ...process.env,
      // Vite dev server 地址；主进程据此加载开发页面
      VITE_DEV_SERVER_URL: VITE_URL,
    },
    stdio: 'inherit',
  });
  electron.on('exit', (code) => {
    log('dev', `Electron 退出（code=${code}）`);
    void cleanupAndExit(code ?? 0);
  });
}

main().catch((err) => {
  fail(err && err.message ? err.message : String(err));
});

// 进程退出兜底清理 ready 文件
process.on('exit', () => {
  try {
    fs.rmSync(READY_FILE, { force: true });
  } catch {
    /* 忽略 */
  }
});
