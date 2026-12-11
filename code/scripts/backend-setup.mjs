#!/usr/bin/env node
/**
 * 创建后端虚拟环境并安装依赖（npm run backend:setup），Windows / macOS / Linux 通用。
 * 优先使用 uv（快），没有 uv 时退回标准 venv + pip。
 * 可用环境变量覆盖：PYTHON（解释器，默认 3.12）、PYPI_INDEX（镜像源）
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const IS_WIN = process.platform === 'win32';
const CODE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VENV = path.join(CODE_ROOT, 'backend', '.venv');
const REQUIREMENTS = path.join('backend', 'requirements-dev.txt');
const PYTHON = process.env.PYTHON || '3.12';
const INDEX = process.env.PYPI_INDEX || 'https://mirrors.aliyun.com/pypi/simple/';

function run(command, args, env = {}) {
  console.log(`[backend] ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { cwd: CODE_ROOT, stdio: 'inherit', env: { ...process.env, ...env }, shell: IS_WIN });
  if (result.error) {
    console.error(`[backend] 无法启动 ${command}：${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function has(command) {
  const probe = spawnSync(command, IS_WIN ? ['/c', `${command} --version`] : ['--version'], { stdio: 'ignore', shell: IS_WIN });
  return probe.status === 0;
}

const venvPython = path.join(VENV, IS_WIN ? path.join('Scripts', 'python.exe') : path.join('bin', 'python'));

if (has('uv')) {
  run('uv', ['venv', 'backend/.venv', '--python', PYTHON, '--allow-existing']);
  run('uv', ['pip', 'install', '--python', 'backend/.venv', '-r', REQUIREMENTS], { UV_INDEX_URL: INDEX });
} else {
  console.log('[backend] 没有安装 uv，改用标准 venv + pip（推荐安装 uv：https://docs.astral.sh/uv/）');
  if (!fs.existsSync(venvPython)) run('python3', ['-m', 'venv', 'backend/.venv']);
  const python = fs.existsSync(venvPython) ? venvPython : 'python3';
  run(python, ['-m', 'pip', 'install', '--upgrade', 'pip', '-i', INDEX]);
  run(python, ['-m', 'pip', 'install', '-i', INDEX, '-r', REQUIREMENTS]);
}

console.log(`[backend] 依赖安装完成：${venvPython}`);
