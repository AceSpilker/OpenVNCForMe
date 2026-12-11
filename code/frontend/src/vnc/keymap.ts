/**
 * 键位映射：把本地修饰键换算成发送给远程主机的修饰键。
 * 预设：
 *  - office：办公映射（macOS Cmd → 远程 Ctrl、Option → Super、本地 Ctrl → 远程 Alt）；
 *    仅在 macOS 本机生效，其他平台等同 native；
 *  - native：不做映射；
 *  - custom：使用用户在设置中配置的 KeymapRow[]。
 */
import type { KeymapRow } from '@shared/protocol';

export type ModifierName = 'Meta' | 'Alt' | 'Control' | 'Shift' | 'CapsLock' | 'Super';

export type KeymapPresetName = 'office' | 'native' | 'custom';

export interface KeymapConfig {
  preset: KeymapPresetName;
  rows: KeymapRow[];
  /** 本机是否 macOS（office 预设只在 macOS 生效） */
  localMac: boolean;
}

/** office 预设（macOS 控制 Windows/Linux 的高频痛点） */
const OFFICE_ROWS: KeymapRow[] = [
  { local: 'Meta', remote: 'Control' },
  { local: 'Alt', remote: 'Super' },
  { local: 'Control', remote: 'Alt' },
];

export function defaultKeymapRows(): KeymapRow[] {
  return [...OFFICE_ROWS.map((r) => ({ ...r }))];
}

export function createKeymapConfig(
  preset: KeymapPresetName,
  rows: KeymapRow[],
  localMac: boolean,
): KeymapConfig {
  return { preset, rows, localMac };
}

function resolveRows(cfg: KeymapConfig): KeymapRow[] {
  if (cfg.preset === 'native') return [];
  if (cfg.preset === 'office') return cfg.localMac ? OFFICE_ROWS : [];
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
