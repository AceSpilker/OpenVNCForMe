import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * 极简文件日志：只写 userData/logs/main.log，按大小轮转（main.log.1）。
 * 不向 stdout 打印无界日志；冒烟模式的关键一行由 index.ts 自行 console.log。
 */

const MAX_LOG_SIZE = 1 * 1024 * 1024; // 1MB 轮转
const KEEP_ROTATIONS = 1;

let logFile: string | null = null;

export function initLogger(dir: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    logFile = path.join(dir, 'main.log');
    log('app', `日志初始化：${logFile}`);
  } catch (err) {
    // 日志初始化失败不应影响应用启动
    logFile = null;
    void err;
  }
}

export function getLogFile(): string | null {
  return logFile;
}

function rotateIfNeeded(): void {
  if (!logFile) return;
  try {
    const st = fs.statSync(logFile);
    if (st.size >= MAX_LOG_SIZE) {
      const older = `${logFile}.${KEEP_ROTATIONS}`;
      try {
        fs.rmSync(older, { force: true });
      } catch {
        /* 忽略 */
      }
      fs.renameSync(logFile, older);
    }
  } catch {
    /* 文件不存在等情况忽略 */
  }
}

/** 追加一行带时间戳的日志（同步写，量小无性能问题） */
export function log(tag: string, message: string): void {
  if (!logFile) return;
  try {
    rotateIfNeeded();
    const line = `[${new Date().toISOString()}] [${tag}] ${message}\n`;
    fs.appendFileSync(logFile, line, 'utf8');
  } catch {
    /* 磁盘失败忽略 */
  }
}

/** 把任意错误转成可读字符串 */
export function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** 日志文件末尾的内容（诊断包用）；maxBytes 限制读取长度 */
export function readLogTail(maxBytes = 65_536): string {
  if (!logFile) return '';
  try {
    const size = fs.statSync(logFile).size;
    const start = Math.max(0, size - maxBytes);
    const handle = fs.openSync(logFile, 'r');
    try {
      const buffer = Buffer.alloc(size - start);
      fs.readSync(handle, buffer, 0, buffer.length, start);
      return start > 0 ? `…（更早的内容已省略）\n${buffer.toString('utf8')}` : buffer.toString('utf8');
    } finally {
      fs.closeSync(handle);
    }
  } catch (err) {
    return `（读取日志失败：${errText(err)}）`;
  }
}
