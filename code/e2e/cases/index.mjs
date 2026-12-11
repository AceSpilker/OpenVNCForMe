/**
 * 用例注册表：cases 目录下的 .mjs 文件按文件名顺序执行（文件名用两位数字开头表示先后）。
 * 新增用例只要在这个目录里加文件，不用来这里登记。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));

export const cases = fs
  .readdirSync(dir)
  .filter((file) => file.endsWith('.mjs') && file !== 'index.mjs')
  .sort()
  .map((file) => new URL(file, import.meta.url).href);
