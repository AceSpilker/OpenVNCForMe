/**
 * 键位映射：把本地修饰键换算成发送给远程主机的修饰键。
 * 预设：
 *  - office：办公映射——复制、粘贴、保存这些快捷键按本机键盘的习惯就能用：
 *      - macOS 本机：Cmd → 远程 CTRL、Option → Super、本地 Ctrl → 远程 Alt；
 *      - Windows / Linux 本机控制 Mac 远程：Ctrl → 远程 Cmd（Mac 上这些快捷键用的是 Cmd）；
 *      - 其余情况等同 native；
 *  - native：不做映射；
 *  - custom：使用用户在设置中配置的 KeymapRow[]。
 */
import type { KeymapRow } from '@shared/protocol';

export type ModifierName = 'Meta' | 'Alt' | 'Control' | 'Shift' | 'CapsLock' | 'Super';

export type KeymapPresetName = 'office' | 'native' | 'custom';

export interface KeymapConfig {
  preset: KeymapPresetName;
  rows: KeymapRow[];
  /** 本机是否 macOS */
  localMac: boolean;
  /** 远程是不是 Mac（连接库里记的操作系统，临时直连按认证方式判断）。省略表示不是 */
  remoteMac?: boolean;
}

/** office 预设（macOS 控制 Windows/Linux 的高频痛点） */
const OFFICE_ROWS: KeymapRow[] = [
  { local: 'Meta', remote: 'Control' },
  { local: 'Alt', remote: 'Super' },
  { local: 'Control', remote: 'Alt' },
];

/**
 * office 预设，Windows / Linux 本机控制 Mac 远程：把 Ctrl 换成 Cmd。
 * 在 Windows 键盘上大家按的是 Ctrl+C / Ctrl+V，Mac 上对应的是 Cmd+C / Cmd+V；不换的话按了没反应
 * （剪贴板里的文字其实已经同步过去了）。发出去的 Cmd 是 Super_L / Super_R，和直接按键盘上的 Win / Cmd 键一样。
 * 代价：Mac 上本来就用 Ctrl 的组合（Ctrl + 点击 = 右键、Ctrl + 方向键 = 调度中心）也变成了 Cmd 的；
 * 用得到这些的话，在那条连接的「键位与高级」里选「原样发送」，或者自己配一张表。
 */
const MAC_REMOTE_ROWS: KeymapRow[] = [
  { local: 'Control', remote: 'Super' },
];

export function defaultKeymapRows(): KeymapRow[] {
  return [...OFFICE_ROWS.map((r) => ({ ...r }))];
}

export function createKeymapConfig(
  preset: KeymapPresetName,
  rows: KeymapRow[],
  localMac: boolean,
  remoteMac = false,
): KeymapConfig {
  return { preset, rows, localMac, remoteMac };
}

function resolveRows(cfg: KeymapConfig): KeymapRow[] {
  if (cfg.preset === 'native') return [];
  if (cfg.preset === 'office') {
    if (cfg.localMac) return OFFICE_ROWS;
    return cfg.remoteMac ? MAC_REMOTE_ROWS : [];
  }
  return cfg.preset === 'custom' ? cfg.rows : [];
}

/** 单个修饰键映射；无映射时原样返回 */
export function mapModifier(mod: ModifierName, cfg: KeymapConfig): ModifierName {
  for (const row of resolveRows(cfg)) {
    if (row.local === mod && row.remote) {
      return row.remote as ModifierName;
    }
  }
  return mod;
}

/** 把本地按下的一组修饰键映射为远程修饰键集合 */
export function mapModifiers(mods: Set<ModifierName>, cfg: KeymapConfig): Set<ModifierName> {
  const rows = resolveRows(cfg);
  if (rows.length === 0) return mods;
  const out = new Set<ModifierName>();
  for (const m of mods) out.add(mapModifier(m, cfg));
  return out;
}
