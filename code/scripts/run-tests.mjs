#!/usr/bin/env node
/**
 * 跨平台跑后端测试（npm test）：
 * 优先使用 backend/.venv 里的解释器（Windows 是 Scripts\python.exe，其余平台是 bin/python），
 * 没有虚拟环境时退回系统 python3 / python。额外的命令行参数原样传给 pytest；
 * 写成相对 backend/ 的测试路径会自动补全前缀，例如：
 *   npm test -- tests/test_api.py -k backup -x
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const IS_WIN = process.platform === 'win32';
const CODE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VENV_PYTHON = path.join(
  CODE_ROOT,
  'backend',
  '.venv',
  IS_WIN ? path.join('Scripts', 'python.exe') : path.join('bin', 'python'),
);

let python = VENV_PYTHON;
if (!fs.existsSync(VENV_PYTHON)) {
  python = IS_WIN ? 'python' : 'python3';
  console.warn('[test] 未找到 backend/.venv，改用系统解释器（建议先运行 npm run backend:setup）');
}

// 参数保持原顺序；其中「相对 backend/ 能找到的路径」补全成 backend/<路径>。没给任何路径就跑全部
const args = process.argv.slice(2);
let hasPath = false;
const mapped = args.map((arg) => {
  if (arg.startsWith('-') || path.isAbsolute(arg)) return arg;
  const underBackend = path.join('backend', arg);
  if (!fs.existsSync(path.join(CODE_ROOT, underBackend))) return arg;
  hasPath = true;
  return underBackend;
});
const targets = hasPath ? [] : ['backend/tests'];

const result = spawnSync(python, ['-m', 'pytest', ...targets, ...mapped, '-c', 'backend/pytest.ini'], {
  cwd: CODE_ROOT,
  stdio: 'inherit',
});
if (result.error) {
  console.error(`[test] 无法启动 ${python}：${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
