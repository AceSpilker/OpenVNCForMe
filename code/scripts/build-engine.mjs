#!/usr/bin/env node
/**
 * 引擎构建（npm run engine:build）：
 *
 * 用 backend/.venv 的 Python 执行 PyInstaller，spec 为 backend/openvnc-engine.spec
 * （onedir 产物目录名 openvnc-engine），产物输出到 code/dist/engine-<arch>，中间产物在
 * code/dist/.pyinstaller。
 *
 * arch 映射（process.platform / process.arch → dist 目录）：
 *   darwin|linux arm64 → engine-arm64     darwin|linux x64 → engine-x64
 *   win32 x64 → engine-x64                win32 arm64 → engine-arm64
 *
 * 构建后检查 dist/engine-<arch>/openvnc-engine/openvnc-engine[.exe] 必须存在，否则非 0 退出。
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
const SPEC = path.join(CODE_ROOT, 'backend', 'openvnc-engine.spec');

function engineDirName() {
  const { platform, arch } = process;
  if ((platform === 'darwin' || platform === 'linux') && arch === 'arm64') return 'engine-arm64';
  if ((platform === 'darwin' || platform === 'linux') && arch === 'x64') return 'engine-x64';
  if (platform === 'win32' && arch === 'x64') return 'engine-x64';
  if (platform === 'win32' && arch === 'arm64') return 'engine-arm64';
  return null;
}

function fail(message) {
  process.stderr.write(`[engine:build] 错误：${message}\n`);
  process.exit(1);
}

const distName = engineDirName();
if (!distName) {
  fail(`不支持的平台/架构组合：${process.platform}/${process.arch}`);
}
if (!fs.existsSync(VENV_PYTHON)) {
  process.stderr.write(
    '[engine:build] 未找到后端 Python 虚拟环境（backend/.venv）。\n' +
      '[engine:build] 请先运行：npm run backend:setup\n',
  );
  process.exit(1);
}
if (!fs.existsSync(SPEC)) {
  fail(`未找到 PyInstaller spec 文件：${path.relative(CODE_ROOT, SPEC)}（应由后端仓库提供）`);
}

const distPath = path.join(CODE_ROOT, 'dist', distName);
const workPath = path.join(CODE_ROOT, 'dist', '.pyinstaller');

console.log(`[engine:build] 平台 ${process.platform}/${process.arch} → dist/${distName}`);
console.log(`[engine:build] PyInstaller：${VENV_PYTHON} -m PyInstaller ${path.relative(CODE_ROOT, SPEC)}`);

const result = spawnSync(
  VENV_PYTHON,
  ['-m', 'PyInstaller', SPEC, '--distpath', distPath, '--workpath', workPath, '--noconfirm'],
  { cwd: CODE_ROOT, stdio: 'inherit' },
);

if (result.error) {
  fail(`PyInstaller 启动失败：${result.error.message}`);
}
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

const engineName = IS_WIN ? 'openvnc-engine.exe' : 'openvnc-engine';
const engineBin = path.join(distPath, 'openvnc-engine', engineName);
if (!fs.existsSync(engineBin)) {
  fail(`构建完成但未找到产物：${path.relative(CODE_ROOT, engineBin)}`);
}

console.log(`[engine:build] 产物就绪：${path.relative(CODE_ROOT, engineBin)}`);
