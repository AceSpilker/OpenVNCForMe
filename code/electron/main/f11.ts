/**
 * macOS 上的 F11 全屏键。只在 macOS 上有意义；别的平台上 f11State() 一律报「不支持」。
 *
 * macOS 默认把 F11 给了「显示桌面」（调度中心的快捷键）。这个快捷键在系统层就被吃掉了，应用根本收不到 F11：
 * 主进程的 F11 接管（window.ts）、菜单里的加速键都不会触发，按下去只会显示桌面。
 * 「系统设置 → 键盘 → 键盘快捷键 → 调度中心」里能把它关掉，但很少有人知道要这么做。
 *
 * 这里做两件事，都不会自己动手，只在界面上点了才执行：
 *   - f11State()：只读地看一眼 F11 是不是被「显示桌面」占着；
 *   - f11Release()：把系统的「显示桌面」快捷键关掉，再重启程序坞（它要重启才认新的快捷键）。
 *     动手之前把这两项原来的值记在本应用的数据目录里，f11Restore() 照着改回去。
 *
 * 「显示桌面」存在系统偏好 com.apple.symbolichotkeys 这个域的 AppleSymbolicHotKeys 字典里，是 36、37 两项；
 * 没有这两项就是默认值（启用、F11）。
 * OPENVNC_F11_DOMAIN 指向别的域时只改那个域、也不重启程序坞——端到端测试拿它对着一个假的域走一遍流程。
 */
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

export interface F11State {
  /** 这台机器是不是 macOS（只有 macOS 上 F11 会被系统这么占用） */
  supported: boolean;
  /** F11 现在被系统的「显示桌面」占着 */
  occupied: boolean;
  /** 「显示桌面」的 F11 是被本应用关掉的（可以恢复） */
  releasedByApp: boolean;
  /** 没查成的时候的原因 */
  error?: string;
  /** 改的是测试用的假域名（OPENVNC_F11_DOMAIN），不是真的系统设置，也不会重启程序坞 */
  isolatedDomain: boolean;
}

interface HotkeyEntry {
  enabled?: boolean;
  value?: { parameters?: number[]; type?: string };
}

/** 「显示桌面」的两项 */
const SHOW_DESKTOP = ['36', '37'];
/** F11 在系统快捷键参数里的键码 */
const F11_KEYCODE = 103;
/** 关掉之后写进去的值：参数还是 F11（fn + F11，和默认值一样），只是 enabled 为假——和在系统设置里取消勾选一样 */
const DISABLED: HotkeyEntry = { enabled: false, value: { parameters: [65535, F11_KEYCODE, 8388608], type: 'standard' } };

const realDomain = !process.env.OPENVNC_F11_DOMAIN;
const DOMAIN = process.env.OPENVNC_F11_DOMAIN || 'com.apple.symbolichotkeys';
const KEY = 'AppleSymbolicHotKeys';

let backupFile = '';

export function initF11(userData: string): void {
  backupFile = path.join(userData, 'f11-show-desktop-backup.json');
}

interface CommandResult {
  status: number;
  stdout: string;
  stderr: string;
}

function run(cmd: string, args: string[], input?: string): CommandResult {
  const result = spawnSync(cmd, args, { input, encoding: 'utf8', timeout: 8000 });
  if (result.error) throw result.error;
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/**
 * 现在整个 AppleSymbolicHotKeys 字典。域里没有这个键（或者整个域都没人写过）就是空字典。
 * 这几条 defaults / plutil 都是几十毫秒级的同步命令，只在用户看设置页或者点按钮时才跑。
 */
function readEntries(): Record<string, unknown> {
  const exported = run('defaults', ['export', DOMAIN, '-']);
  if (exported.status !== 0) throw new Error(exported.stderr.trim() || `defaults export 退出码 ${exported.status}`);
  const json = run('plutil', ['-convert', 'json', '-o', '-', '-'], exported.stdout);
  if (json.status !== 0) throw new Error(json.stderr.trim() || `plutil 退出码 ${json.status}`);
  const parsed = JSON.parse(json.stdout) as Record<string, unknown>;
  const hotkeys = parsed[KEY];
  return hotkeys && typeof hotkeys === 'object' && !Array.isArray(hotkeys) ? (hotkeys as Record<string, unknown>) : {};
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 值 → 属性列表的 XML 文本（defaults write 认这种写法） */
function toXml(value: unknown): string {
  if (typeof value === 'boolean') return value ? '<true/>' : '<false/>';
  if (typeof value === 'number') return `<integer>${value}</integer>`;
  if (typeof value === 'string') return `<string>${escapeXml(value)}</string>`;
  if (Array.isArray(value)) return `<array>${value.map(toXml).join('')}</array>`;
  if (value && typeof value === 'object') {
    return `<dict>${Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `<key>${escapeXml(k)}</key>${toXml(v)}`)
      .join('')}</dict>`;
  }
  throw new Error(`属性列表里不认识的类型：${typeof value}`);
}

/** 这一项现在是不是「启用着的 F11」。没有这一项就是默认值：启用、F11 */
function isLiveF11(entry: unknown): boolean {
  if (entry === undefined) return true;
  if (!entry || typeof entry !== 'object') return false;
  const item = entry as HotkeyEntry;
  if (item.enabled === false) return false;
  const params = item.value?.parameters;
  return !Array.isArray(params) || params[1] === F11_KEYCODE;
}

async function readBackup(): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await fs.readFile(backupFile, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function f11State(): Promise<F11State> {
  if (process.platform !== 'darwin') return { supported: false, occupied: false, releasedByApp: false, isolatedDomain: !realDomain };
  try {
    const entries = readEntries();
    return {
      supported: true,
      occupied: SHOW_DESKTOP.some((key) => isLiveF11(entries[key])),
      releasedByApp: (await readBackup()) !== null,
      isolatedDomain: !realDomain,
    };
  } catch (err) {
    return { supported: true, occupied: false, releasedByApp: false, isolatedDomain: !realDomain, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function f11Release(): Promise<F11State> {
  const state = await f11State();
  if (state.error) throw new Error(state.error);
  if (!state.occupied) return state;
  const entries = readEntries();
  // 先把原来的值记下来再改：中途失败也不会丢掉恢复所需的记录
  const backup: Record<string, unknown> = {};
  for (const key of SHOW_DESKTOP) backup[key] = entries[key] ?? null;
  await fs.writeFile(backupFile, JSON.stringify(backup), 'utf8');
  const next = { ...entries };
  for (const key of SHOW_DESKTOP) next[key] = DISABLED;
  const written = run('defaults', ['write', DOMAIN, KEY, toXml(next)]);
  if (written.status !== 0) {
    await fs.unlink(backupFile).catch(() => undefined);
    throw new Error(written.stderr.trim() || `defaults write 退出码 ${written.status}`);
  }
  // 程序坞负责调度中心的快捷键，重启之后才认新的设置
  if (realDomain) {
    const killed = run('killall', ['Dock']);
    if (killed.status !== 0) throw new Error(`快捷键已经关掉，但程序坞没有重启（${killed.stderr.trim() || killed.status}）。请手动执行 killall Dock`);
  }
  return { supported: true, occupied: false, releasedByApp: true, isolatedDomain: !realDomain };
}

export async function f11Restore(): Promise<F11State> {
  const state = await f11State();
  if (state.error) throw new Error(state.error);
  const backup = await readBackup();
  if (backup === null) return state;
  const entries = readEntries();
  for (const key of SHOW_DESKTOP) {
    if (backup[key] === null || backup[key] === undefined) delete entries[key];
    else entries[key] = backup[key];
  }
  const result = Object.keys(entries).length
    ? run('defaults', ['write', DOMAIN, KEY, toXml(entries)])
    : run('defaults', ['delete', DOMAIN, KEY]);
  if (result.status !== 0) throw new Error(result.stderr.trim() || `defaults 退出码 ${result.status}`);
  await fs.unlink(backupFile).catch(() => undefined);
  if (realDomain) {
    const killed = run('killall', ['Dock']);
    if (killed.status !== 0) throw new Error(`设置已经改回去，但程序坞没有重启（${killed.stderr.trim() || killed.status}）。请手动执行 killall Dock`);
  }
  return f11State();
}
