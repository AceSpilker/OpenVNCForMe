/**
 * 设置存储：启动时 GET，修改后防抖 PUT；主题色同步到 <html data-accent>。
 * DEFAULT_SETTINGS 必须与后端 app/storage/repo.py 的 DEFAULT_SETTINGS 保持一致（「恢复默认」用它）。
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { KeymapRow, Macro, Settings, Shortcut } from '@shared/protocol';
import { getSettings, putSettings } from '@/api/rest';

export const DEFAULT_SETTINGS: Settings = {
  language: 'zh-CN',
  accent: 'sky',
  launchAtLogin: false,
  closeBehavior: 'tray',
  confirmConnect: true,
  defaultQuality: 'auto',
  defaultScale: 'auto',
  fpsCap: 30,
  scrollSpeed: 1,
  toolbarLinger: 2,
  adaptive: true,
  reconnect: true,
  retryTimes: 3,
  retryInterval: 2,
  wallFps: 8,
  keymapPreset: 'office',
  keymap: [],
  cursorMode: 'local',
  showHud: true,
  clipMode: 'both',
  clipEncode: 'auto',
  downloadDir: '',
  confirmTransfer: true,
  autoLock: 0,
  auditDays: 90,
  certPolicy: 'warn',
  scanRange: '192.168.1.0/24',
  scanPorts: '5900-5910',
  mdns: true,
  probeInterval: 30,
  sshTimeout: 10,
  channel: 'stable',
  autoUpdate: true,
  onboarded: false,
  shortcuts: [],
  macros: [],
};

const SAVE_DEBOUNCE_MS = 500;

function applyAccent(accent: Settings['accent']): void {
  document.documentElement.dataset.accent = accent;
}

export const useSettingsStore = defineStore('settings', () => {
  const settings = ref<Settings | null>(null);
  const loaded = ref(false);
  const saving = ref(false);
  const lastError = ref('');
  /** 主密码是否已设置（来自 GET /api/security） */
  const masterPasswordSet = ref(false);
  let saveTimer: number | null = null;

  const isMac = computed(() => navigator.platform.toLowerCase().includes('mac'));

  async function load(): Promise<void> {
    settings.value = await getSettings();
    loaded.value = true;
    applyAccent(settings.value.accent);
    void syncLaunchAtLoginFromSystem();
    syncCloseBehavior(settings.value.closeBehavior);
    void syncUpdaterOptions(settings.value.channel, settings.value.autoUpdate);
  }

  function scheduleSave(): void {
    if (saveTimer !== null) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      saveTimer = null;
      void saveNow();
    }, SAVE_DEBOUNCE_MS);
  }

  async function saveNow(): Promise<void> {
    if (!settings.value) return;
    saving.value = true;
    try {
      settings.value = await putSettings(settings.value);
      lastError.value = '';
    } catch (err) {
      lastError.value = err instanceof Error ? err.message : String(err);
    } finally {
      saving.value = false;
    }
  }

  /** 修改设置（合并 patch，本地立即生效，防抖后 PUT） */
  function update(patch: Partial<Settings>): void {
    if (!settings.value) return;
    const next: Settings = { ...settings.value, ...patch };
    const loginChanged = next.launchAtLogin !== settings.value.launchAtLogin;
    settings.value = next;
    if (patch.accent !== undefined) applyAccent(next.accent);
    if (loginChanged) void syncLaunchAtLogin(next.launchAtLogin);
    if (patch.closeBehavior !== undefined) syncCloseBehavior(next.closeBehavior);
    if (patch.channel !== undefined || patch.autoUpdate !== undefined) {
      void syncUpdaterOptions(next.channel, next.autoUpdate);
    }
    scheduleSave();
  }

  /**
   * 开机自启以系统里的真实状态为准（用户可能在系统设置里手动删掉过）：
   * 启动时只读回来，不往系统里写。
   */
  async function syncLaunchAtLoginFromSystem(): Promise<void> {
    const bridge = window.ovnc;
    if (!bridge) return;
    try {
      const actual = await bridge.app.getLaunchAtLogin();
      if (settings.value && settings.value.launchAtLogin !== actual) {
        settings.value = { ...settings.value, launchAtLogin: actual };
      }
    } catch {
      // 读不到时保持已保存的值
    }
  }

  /** 用户切换开关时才真正写系统设置；系统没接受就退回原状态，并把原因显示在设置页底部 */
  async function syncLaunchAtLogin(on: boolean): Promise<void> {
    const bridge = window.ovnc;
    if (!bridge) return;
    try {
      await bridge.app.setLaunchAtLogin(on);
    } catch (err) {
      lastError.value = err instanceof Error ? err.message : String(err);
      if (settings.value) settings.value = { ...settings.value, launchAtLogin: !on };
    }
  }

  /** 关闭窗口的行为由主进程执行（隐藏到托盘 / 退出 / 交给渲染进程询问） */
  function syncCloseBehavior(behavior: Settings['closeBehavior']): void {
    const bridge = window.ovnc;
    if (bridge) void bridge.app.setCloseBehavior(behavior).catch(() => undefined);
  }

  async function syncUpdaterOptions(channel: Settings['channel'], autoUpdate: boolean): Promise<void> {
    const bridge = window.ovnc;
    if (!bridge) return;
    try {
      await bridge.updater.setOptions({ channel, autoDownload: autoUpdate });
    } catch {
      // 桥不可用时静默跳过
    }
  }

  /** 恢复默认：以默认值全量 PUT（后端返回合并结果） */
  async function resetDefaults(): Promise<void> {
    const current = settings.value;
    if (!current) return;
    settings.value = { ...DEFAULT_SETTINGS, onboarded: current.onboarded, shortcuts: current.shortcuts, macros: current.macros };
    applyAccent(settings.value.accent);
    syncCloseBehavior(settings.value.closeBehavior);
    void syncUpdaterOptions(settings.value.channel, settings.value.autoUpdate);
    await saveNow();
  }

  /* ---------- 常用分组更新 ---------- */

  function updateShortcuts(shortcuts: Shortcut[]): void {
    update({ shortcuts });
  }

  function updateMacros(macros: Macro[]): void {
    update({ macros });
  }

  function updateKeymap(keymap: KeymapRow[]): void {
    update({ keymap, keymapPreset: 'custom' });
  }

  return {
    settings,
    loaded,
    saving,
    lastError,
    masterPasswordSet,
    isMac,
    load,
    update,
    saveNow,
    resetDefaults,
    updateShortcuts,
    updateMacros,
    updateKeymap,
  };
});
