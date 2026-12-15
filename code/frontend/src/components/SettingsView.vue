<script setup lang="ts">
/**
 * 设置中心：常规 / 外观 / 会话与画质 / 键位映射 / 剪贴板与文件 / 安全 /
 * 快捷键与宏 / 网络与发现 / 备份与更新 / 关于。全部防抖自动保存。
 */
import { computed, onMounted, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import type { InputInstance } from 'element-plus';
import { RefreshLeft } from '@element-plus/icons-vue';
import type { KeymapRow, Macro, Settings, Shortcut } from '@shared/protocol';
import { APP_VERSION } from '@shared/protocol';
import {
  clearMasterPassword,
  setMasterPassword,
  verifyMasterPassword,
} from '@/api/rest';
import { f11ReleaseAfterConfirm, f11RestoreAfterConfirm, f11State } from '@/services/f11';
import { useSettingsStore } from '@/stores/settings';
import { useUiStore } from '@/stores/ui';
import KeymapEditor from '@/components/KeymapEditor.vue';

const settingsStore = useSettingsStore();
const ui = useUiStore();
const isDesktop = !!window.ovnc;

const s = computed(() => settingsStore.settings);

function get<K extends keyof Settings>(key: K, fallback: Settings[K]): Settings[K] {
  return settingsStore.settings?.[key] ?? fallback;
}
function set<K extends keyof Settings>(key: K, value: Settings[K]): void {
  settingsStore.update({ [key]: value } as Partial<Settings>);
}

const tabName = ref('general');

/* ---------- macOS 上的 F11：系统默认把它给了「显示桌面」 ---------- */
type F11Info = NonNullable<Awaited<ReturnType<typeof f11State>>>;
const f11 = ref<F11Info | null>(null);

async function loadF11(): Promise<void> {
  f11.value = await f11State();
}

async function f11Action(release: boolean): Promise<void> {
  try {
    if (release ? await f11ReleaseAfterConfirm() : await f11RestoreAfterConfirm()) {
      ElMessage.success(release ? '已把 F11 让给全屏' : '已恢复系统的「显示桌面」快捷键');
    }
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : String(err));
  }
  await loadF11();
}

onMounted(() => void loadF11());

/* ---------- 外观 ---------- */
const accents: { value: Settings['accent']; label: string; color: string }[] = [
  { value: 'sky', label: '晴空青蓝', color: '#0284c7' },
  { value: 'emerald', label: '翡翠绿', color: '#059669' },
  { value: 'violet', label: '薰衣草紫', color: '#7c3aed' },
  { value: 'rose', label: '珊瑚红', color: '#e11d48' },
  { value: 'amber', label: '活力琥珀', color: '#d97706' },
];

/* ---------- 键位映射 ---------- */
/** 这里是全局映射；个别主机可以在连接抽屉的「键位与高级」里单独指定 */
const keymapModel = computed<KeymapRow[]>({
  get: () => settingsStore.settings?.keymap ?? [],
  set: (rows) => settingsStore.updateKeymap(rows),
});

function onApplyOffice(rows: KeymapRow[]): void {
  settingsStore.update({ keymapPreset: 'office', keymap: rows });
  ElMessage.success('已应用办公映射（macOS Cmd → 远程 Ctrl）');
}

/* ---------- 快捷键与宏 ---------- */
const recordingIndex = ref<number | null>(null);
/** 接收录制按键的隐藏输入框：进入录制状态时必须把焦点放进去，否则按键落在刚才点的按钮上 */
const recordInput = ref<InputInstance | null>(null);
watch(
  [recordingIndex, recordInput],
  () => {
    if (recordingIndex.value !== null) recordInput.value?.focus();
  },
  { flush: 'post' },
);

function shortcutRows(): Shortcut[] {
  return (settingsStore.settings?.shortcuts ?? []).map((x) => ({ ...x }));
}
function addShortcut(): void {
  const rows = shortcutRows();
  rows.push({ id: `sc_${Date.now()}`, name: '新快捷键', keys: 'Ctrl+Alt+Del' });
  settingsStore.updateShortcuts(rows);
  recordingIndex.value = rows.length - 1;
}
function removeShortcut(idx: number): void {
  const rows = shortcutRows();
  rows.splice(idx, 1);
  settingsStore.updateShortcuts(rows);
}
/**
 * 录制组合键：写成 sendCombo 能解析的键名（Ctrl / Alt / Shift / Win / Cmd + 主键）。
 * macOS 上的 Cmd 记成 Cmd，其余平台的系统键记成 Win；可打印字符保留 e.key 本身（含 Shift 变体）。
 */
function onRecordKey(ev: Event): void {
  // el-input 的 keydown 事件类型是 Event | KeyboardEvent，先收窄
  if (!(ev instanceof KeyboardEvent)) return;
  const e = ev;
  if (recordingIndex.value === null) return;
  e.preventDefault();
  e.stopPropagation();
  const isMac = navigator.platform.toLowerCase().includes('mac');
  const modifierOnly = ['Meta', 'Control', 'Alt', 'Shift', 'OS'].includes(e.key);
  const parts: string[] = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  // 字母 / 数字 / 功能键带上 Shift 时要记下来（Ctrl+Shift+Q 少了 Shift 就变成另一个组合键）；
  // 单个可打印字符（比如 Shift+/ 打出来的 ?）只记字符本身
  const alnum = e.key.length === 1 && /[a-z0-9]/i.test(e.key);
  const baseKey = alnum ? e.key.toUpperCase() : e.key;
  if (e.shiftKey && (e.key.length > 1 || alnum)) parts.push('Shift');
  if (e.metaKey) parts.push(isMac ? 'Cmd' : 'Win');
  if (!modifierOnly) parts.push(baseKey);
  if (modifierOnly || parts.length === 0) return; // 只按了修饰键：继续等主键
  const rows = shortcutRows();
  rows[recordingIndex.value].keys = parts.join('+');
  settingsStore.updateShortcuts(rows);
  recordingIndex.value = null;
}

function macroRows(): Macro[] {
  return (settingsStore.settings?.macros ?? []).map((m) => ({ ...m, keys: [...m.keys] }));
}
function macroKeysText(m: Macro): string {
  return m.keys.join(',');
}
function setMacroKeys(idx: number, text: string): void {
  const rows = macroRows();
  rows[idx].keys = text.split(/[,，]/).map((k) => k.trim()).filter(Boolean);
  settingsStore.updateMacros(rows);
}
function setMacroName(idx: number, name: string): void {
  const rows = macroRows();
  rows[idx].name = name;
  settingsStore.updateMacros(rows);
}
function addMacro(): void {
  const rows = macroRows();
  rows.push({ name: '新宏', keys: ['ctrl+alt+del'] });
  settingsStore.updateMacros(rows);
}
function removeMacro(idx: number): void {
  const rows = macroRows();
  rows.splice(idx, 1);
  settingsStore.updateMacros(rows);
}

/* ---------- 安全：主密码 ---------- */
async function setOrChangeMasterPassword(): Promise<void> {
  try {
    if (settingsStore.masterPasswordSet) {
      const { value: oldPw } = await ElMessageBox.prompt('请输入当前主密码', '修改主密码', {
        inputType: 'password',
        confirmButtonText: '下一步',
        cancelButtonText: '取消',
      });
      const ok = await verifyMasterPassword(oldPw);
      if (!ok.ok) {
        ElMessage.error('当前主密码不正确');
        return;
      }
    }
    const { value: pw } = await ElMessageBox.prompt('请输入新主密码（至少 6 位）', '设置主密码', {
      inputType: 'password',
      inputPattern: /^.{6,}$/,
      inputErrorMessage: '主密码至少 6 位',
      confirmButtonText: '下一步',
      cancelButtonText: '取消',
    });
    // 主密码没有找回途径，输错一次就可能再也解不开锁：必须再输一遍核对
    const { value: again } = await ElMessageBox.prompt('请再输入一次新主密码', '确认主密码', {
      inputType: 'password',
      confirmButtonText: '保存',
      cancelButtonText: '取消',
    });
    if (again !== pw) {
      ElMessage.warning('两次输入的主密码不一致，请重新设置');
      return;
    }
    await setMasterPassword(pw);
    settingsStore.masterPasswordSet = true;
    ElMessage.success('主密码已保存（哈希由后端保管）');
  } catch (err) {
    if (err === 'cancel' || err === 'close') return; // 用户取消
    ElMessage.error(err instanceof Error ? err.message : String(err));
  }
}

async function clearPassword(): Promise<void> {
  try {
    const { value: pw } = await ElMessageBox.prompt('输入当前主密码以关闭主密码', '关闭主密码', {
      inputType: 'password',
      confirmButtonText: '确认关闭',
      cancelButtonText: '取消',
    });
    const ok = await verifyMasterPassword(pw);
    if (!ok.ok) {
      ElMessage.error('主密码不正确');
      return;
    }
    await clearMasterPassword();
    settingsStore.masterPasswordSet = false;
    ElMessage.success('主密码已关闭');
  } catch (err) {
    if (err === 'cancel' || err === 'close') return; // 用户取消
    ElMessage.error(err instanceof Error ? err.message : String(err));
  }
}

async function resetDefaults(): Promise<void> {
  try {
    await ElMessageBox.confirm('恢复全部设置为默认值？（保留快捷键与宏）', '恢复默认', { type: 'warning' });
  } catch {
    return;
  }
  await settingsStore.resetDefaults();
  ElMessage.success('已恢复默认设置');
}

function checkUpdate(): void {
  if (!window.ovnc) {
    ElMessage.info('仅桌面版支持在线更新');
    return;
  }
  void ui.openDialog('update');
}
</script>

<template>
  <div v-if="s" class="settings-wrap">
    <el-tabs v-model="tabName" tab-position="left" style="height: 100%" class="settings-tabs">
      <!-- 常规 -->
      <el-tab-pane label="常规" name="general">
        <h3>常规</h3>
        <div class="setting-row">
          <div class="grow">
            <div class="strong">开机自动启动</div>
            <div class="muted">登录系统后自动启动并最小化到托盘（仅桌面版）</div>
          </div>
          <el-switch :model-value="get('launchAtLogin', false)" :disabled="!isDesktop" @update:model-value="(v: string | number | boolean) => set('launchAtLogin', !!v)" />
        </div>
        <div class="setting-row">
          <div class="grow">
            <div class="strong">关闭主窗口时</div>
            <div class="muted">最小化到托盘可保持会话后台运行</div>
          </div>
          <el-select :model-value="get('closeBehavior', 'tray')" style="width: 160px" @update:model-value="(v: Settings['closeBehavior']) => set('closeBehavior', v)">
            <el-option label="最小化到托盘" value="tray" />
            <el-option label="直接退出" value="quit" />
            <el-option label="每次询问" value="ask" />
          </el-select>
        </div>
        <div class="setting-row">
          <div class="grow">
            <div class="strong">连接生产环境前二次确认</div>
            <div class="muted">防止误操作生产主机</div>
          </div>
          <el-switch :model-value="get('confirmConnect', true)" @update:model-value="(v: string | number | boolean) => set('confirmConnect', !!v)" />
        </div>
        <div class="setting-row">
          <div class="grow">
            <div class="strong">空闲自动锁屏</div>
            <div class="muted">无操作超过 N 分钟锁定应用（0 表示不锁）</div>
          </div>
          <el-input-number :model-value="get('autoLock', 0)" :min="0" :max="240" @update:model-value="(v: number | undefined) => set('autoLock', v ?? 0)" />
        </div>
      </el-tab-pane>

      <!-- 外观 -->
      <el-tab-pane label="外观" name="appearance">
        <h3>外观</h3>
        <div class="setting-row">
          <div class="grow">
            <div class="strong">主题色</div>
            <div class="muted">立即生效并同步 Element Plus 组件库</div>
          </div>
          <div class="row" style="gap: 8px">
            <span
              v-for="a in accents"
              :key="a.value"
              class="accent-dot"
              :class="{ on: get('accent', 'sky') === a.value }"
              :style="{ background: a.color }"
              :title="a.label"
              @click="set('accent', a.value)"
            />
          </div>
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">语言</div><div class="muted">当前版本提供简体中文</div></div>
          <el-tag>简体中文（zh-CN）</el-tag>
        </div>
      </el-tab-pane>

      <!-- 会话与画质 -->
      <el-tab-pane label="会话与画质" name="session">
        <h3>会话与画质</h3>
        <div class="setting-row">
          <div class="grow"><div class="strong">默认画质</div><div class="muted">新会话的初始画质档位</div></div>
          <el-select :model-value="get('defaultQuality', 'auto')" style="width: 180px" @update:model-value="(v: Settings['defaultQuality']) => set('defaultQuality', v)">
            <el-option label="智能自适应" value="auto" />
            <el-option label="原画无损" value="lossless" />
            <el-option label="高清流畅" value="smooth" />
            <el-option label="极速省流" value="low" />
          </el-select>
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">默认显示缩放</div></div>
          <el-select :model-value="get('defaultScale', 'auto')" style="width: 180px" @update:model-value="(v: Settings['defaultScale']) => set('defaultScale', v)">
            <el-option label="自适应窗口" value="auto" />
            <el-option label="1:1 原始像素" value="100%" />
            <el-option label="铺满窗口" value="fill" />
          </el-select>
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">帧率上限</div><div class="muted">会话画面刷新帧率（1-60）</div></div>
          <el-input-number :model-value="get('fpsCap', 30)" :min="1" :max="60" @update:model-value="(v: number | undefined) => set('fpsCap', v ?? 30)" />
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">网络自适应编码</div><div class="muted">拥塞时自动降级画质保流畅</div></div>
          <el-switch :model-value="get('adaptive', true)" @update:model-value="(v: string | number | boolean) => set('adaptive', !!v)" />
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">断线自动重连</div></div>
          <el-switch :model-value="get('reconnect', true)" @update:model-value="(v: string | number | boolean) => set('reconnect', !!v)" />
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">重试次数 / 间隔</div><div class="muted">自动重连的最大尝试次数与间隔秒数</div></div>
          <div class="row">
            <el-input-number :model-value="get('retryTimes', 3)" :min="1" :max="10" @update:model-value="(v: number | undefined) => set('retryTimes', v ?? 3)" />
            <el-input-number :model-value="get('retryInterval', 2)" :min="1" :max="60" @update:model-value="(v: number | undefined) => set('retryInterval', v ?? 2)" />
          </div>
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">分屏墙帧率</div><div class="muted">监控墙每个格子的帧率上限</div></div>
          <el-input-number :model-value="get('wallFps', 8)" :min="1" :max="30" @update:model-value="(v: number | undefined) => set('wallFps', v ?? 8)" />
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">光标模式</div>
            <div class="muted">「远程」隐藏本地光标，看远程主机画在画面里的光标；「隐藏」适合只看不动</div>
          </div>
          <el-select :model-value="get('cursorMode', 'local')" style="width: 180px" @update:model-value="(v: Settings['cursorMode']) => set('cursorMode', v)">
            <el-option label="本地光标" value="local" />
            <el-option label="远程画面里的光标" value="remote" />
            <el-option label="隐藏光标" value="hide" />
          </el-select>
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">滚轮速度</div>
            <div class="muted">滚一格时远程滚动的倍数（1–100）。1 是一格对一格；嫌慢就调大（远程是 Mac 通常要 20 以上），立即生效</div>
          </div>
          <el-input-number :model-value="get('scrollSpeed', 1)" :min="1" :max="100" @update:model-value="(v: number | undefined) => set('scrollSpeed', v ?? 1)" />
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">全屏时工具条停留</div>
            <div class="muted">全屏时鼠标贴到画面顶边才出现工具条；鼠标离开它这么多秒后自动收起（1–30 秒）。工具条上可以固定住不让它收起</div>
          </div>
          <el-input-number :model-value="get('toolbarLinger', 2)" :min="1" :max="30" @update:model-value="(v: number | undefined) => set('toolbarLinger', v ?? 2)" />
        </div>
        <div v-if="f11" class="setting-row">
          <div class="grow"><div class="strong">F11 全屏键</div>
            <div v-if="f11.error" class="muted">没查到系统设置的状态：{{ f11.error }}</div>
            <div v-else-if="f11.occupied" class="muted">macOS 默认把 F11 给了系统的「显示桌面」，按 F11 本应用收不到。可以把它关掉（会重启程序坞）；⌃⌘F 不受影响</div>
            <div v-else-if="f11.releasedByApp" class="muted">「显示桌面」的 F11 已经关掉，按 F11 就是本应用全屏</div>
            <div v-else class="muted">F11 没有被系统占用，按 F11 即全屏</div>
          </div>
          <el-button v-if="f11.occupied && !f11.error" size="small" type="warning" plain @click="f11Action(true)">关掉「显示桌面」的 F11</el-button>
          <el-button v-else-if="f11.releasedByApp && !f11.error" size="small" plain @click="f11Action(false)">恢复</el-button>
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">显示底部 HUD</div><div class="muted">加密 / 编码 / 帧率 / 延迟 / 下行</div></div>
          <el-switch :model-value="get('showHud', true)" @update:model-value="(v: string | number | boolean) => set('showHud', !!v)" />
        </div>
      </el-tab-pane>

      <!-- 键位映射 -->
      <el-tab-pane label="键位映射" name="keymap">
        <h3>键位映射</h3>
        <div class="setting-row">
          <div class="grow">
            <div class="strong">映射预设</div>
            <div class="muted">office：复制 / 粘贴这些快捷键按本机键盘的习惯用——macOS 本机 Cmd → 远程 Ctrl；Windows / Linux 本机控制 Mac 远程时 Ctrl → Cmd；custom：使用下方自定义表</div>
          </div>
          <el-radio-group :model-value="get('keymapPreset', 'office')" @update:model-value="(v) => set('keymapPreset', v as Settings['keymapPreset'])">
            <el-radio-button value="office">办公</el-radio-button>
            <el-radio-button value="native">原样发送</el-radio-button>
            <el-radio-button value="custom">自定义</el-radio-button>
          </el-radio-group>
        </div>
        <KeymapEditor v-model="keymapModel" class="mt12" @apply-office="onApplyOffice" />
        <div class="muted mt8" style="font-size: 12px">个别主机需要不同的映射时，在那条连接的「键位与高级」里单独设置。</div>
      </el-tab-pane>

      <!-- 剪贴板与文件 -->
      <el-tab-pane label="剪贴板与文件" name="clipboard">
        <h3>剪贴板与文件</h3>
        <div class="setting-row">
          <div class="grow"><div class="strong">剪贴板同步方向</div></div>
          <el-select :model-value="get('clipMode', 'both')" style="width: 180px" @update:model-value="(v: Settings['clipMode']) => set('clipMode', v)">
            <el-option label="双向同步" value="both" />
            <el-option label="仅发送到远程" value="send" />
            <el-option label="仅从远程接收" value="recv" />
            <el-option label="禁用" value="off" />
          </el-select>
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">剪贴板编码</div><div class="muted">GBK 适配由后端负责转换</div></div>
          <el-select :model-value="get('clipEncode', 'auto')" style="width: 180px" @update:model-value="(v: Settings['clipEncode']) => set('clipEncode', v)">
            <el-option label="自动" value="auto" />
            <el-option label="UTF-8" value="utf8" />
            <el-option label="GBK" value="gbk" />
          </el-select>
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">下载目录</div>
            <div class="muted">桌面版 SFTP 下载的保存位置；留空则每次询问保存位置</div></div>
          <el-input :model-value="get('downloadDir', '')" class="mono" style="width: 240px" placeholder="系统默认下载目录" @update:model-value="(v: string) => set('downloadDir', v)" />
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">传输前确认</div><div class="muted">单个文件超过 50 MB 时，上传或下载前先提示确认</div></div>
          <el-switch :model-value="get('confirmTransfer', true)" @update:model-value="(v: string | number | boolean) => set('confirmTransfer', !!v)" />
        </div>
      </el-tab-pane>

      <!-- 安全 -->
      <el-tab-pane label="安全" name="security">
        <h3>安全</h3>
        <div class="setting-row">
          <div class="grow">
            <div class="strong">应用主密码</div>
            <div class="muted">主密码哈希由后端保管；开启后可配合空闲自动锁屏。主密码无法找回，请务必记牢</div>
          </div>
          <div class="row">
            <el-tag :type="settingsStore.masterPasswordSet ? 'success' : 'info'" style="margin-right: 8px">
              {{ settingsStore.masterPasswordSet ? '已开启' : '未设置' }}
            </el-tag>
            <el-button size="small" type="primary" plain @click="setOrChangeMasterPassword">
              {{ settingsStore.masterPasswordSet ? '修改' : '设置主密码' }}
            </el-button>
            <el-button v-if="settingsStore.masterPasswordSet" size="small" type="danger" plain @click="clearPassword">关闭</el-button>
          </div>
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">证书策略</div><div class="muted">严格拒绝：只接受系统信任的证书链，其余一律连不上；警告并确认：自签名证书在首次连接时核对指纹、确认后信任</div></div>
          <el-select :model-value="get('certPolicy', 'warn')" style="width: 180px" @update:model-value="(v: Settings['certPolicy']) => set('certPolicy', v)">
            <el-option label="警告并确认" value="warn" />
            <el-option label="严格拒绝" value="strict" />
          </el-select>
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">审计日志保留</div><div class="muted">超过天数的审计记录由后端定期清理</div></div>
          <el-input-number :model-value="get('auditDays', 90)" :min="1" :max="365" @update:model-value="(v: number | undefined) => set('auditDays', v ?? 90)" />
        </div>
      </el-tab-pane>

      <!-- 快捷键与宏 -->
      <el-tab-pane label="快捷键与宏" name="shortcuts">
        <h3>快捷键</h3>
        <p class="muted" style="margin: 0 0 8px; font-size: 12px">这里的组合键会出现在会话工具栏的「组合键」菜单里，一键发到远程主机。</p>
        <el-table :data="s.shortcuts" size="small" empty-text="暂无自定义快捷键">
          <el-table-column label="名称" min-width="140">
            <template #default="{ $index }">
              <el-input :model-value="s.shortcuts[$index].name" size="small" @update:model-value="(v: string) => { const rows = shortcutRows(); rows[$index].name = v; settingsStore.updateShortcuts(rows); }" />
            </template>
          </el-table-column>
          <el-table-column label="组合键" width="180">
            <template #default="{ row, $index }">
              <el-button size="small" :type="recordingIndex === $index ? 'primary' : 'default'" class="mono" @click="recordingIndex = $index">
                {{ recordingIndex === $index ? '按下组合键…' : row.keys }}
              </el-button>
            </template>
          </el-table-column>
          <el-table-column width="80">
            <template #default="{ $index }">
              <el-button size="small" text type="danger" @click="removeShortcut($index)">删除</el-button>
            </template>
          </el-table-column>
        </el-table>
        <div class="row mt8">
          <el-button size="small" @click="addShortcut">添加快捷键</el-button>
          <span v-if="recordingIndex !== null" class="muted" style="font-size: 12px">点击右侧按钮后按下组合键完成录制</span>
        </div>
        <el-input
          v-if="recordingIndex !== null"
          ref="recordInput"
          style="position: fixed; top: -100px; left: 0; opacity: 0"
          @keydown="onRecordKey"
          @blur="recordingIndex = null"
        />

        <h3 style="margin-top: 22px">自定义宏</h3>
        <p class="muted" style="margin-top: 0; font-size: 12px">依次发送的一组组合键，会话工具栏「宏」下拉菜单中调用。格式：ctrl+alt+del,win+r</p>
        <el-table :data="s.macros" size="small" empty-text="暂无宏">
          <el-table-column label="名称" min-width="130">
            <template #default="{ $index }">
              <el-input :model-value="s.macros[$index].name" size="small" @update:model-value="(v: string) => setMacroName($index, v)" />
            </template>
          </el-table-column>
          <el-table-column label="组合键序列" min-width="200">
            <template #default="{ $index }">
              <el-input :model-value="macroKeysText(s.macros[$index])" size="small" class="mono" @update:model-value="(v: string) => setMacroKeys($index, v)" />
            </template>
          </el-table-column>
          <el-table-column width="80">
            <template #default="{ $index }">
              <el-button size="small" text type="danger" @click="removeMacro($index)">删除</el-button>
            </template>
          </el-table-column>
        </el-table>
        <el-button size="small" class="mt8" @click="addMacro">添加宏</el-button>
      </el-tab-pane>

      <!-- 网络与发现 -->
      <el-tab-pane label="网络与发现" name="network">
        <h3>网络与发现</h3>
        <div class="setting-row">
          <div class="grow"><div class="strong">扫描网段</div><div class="muted">局域网扫描默认 CIDR</div></div>
          <el-input :model-value="get('scanRange', '192.168.1.0/24')" class="mono" style="width: 220px" @update:model-value="(v: string) => set('scanRange', v)" />
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">扫描端口范围</div></div>
          <el-input :model-value="get('scanPorts', '5900-5910')" class="mono" style="width: 220px" @update:model-value="(v: string) => set('scanPorts', v)" />
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">mDNS 发现</div><div class="muted">自动发现局域网内 Mac 屏幕共享等设备</div></div>
          <el-switch :model-value="get('mdns', true)" @update:model-value="(v: string | number | boolean) => set('mdns', !!v)" />
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">在线探测间隔</div><div class="muted">连接中心主机状态刷新周期（秒）</div></div>
          <el-input-number :model-value="get('probeInterval', 30)" :min="5" :max="300" @update:model-value="(v: number | undefined) => set('probeInterval', v ?? 30)" />
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">SSH 连接超时</div><div class="muted">跳板隧道建立超时秒数</div></div>
          <el-input-number :model-value="get('sshTimeout', 10)" :min="3" :max="120" @update:model-value="(v: number | undefined) => set('sshTimeout', v ?? 10)" />
        </div>
      </el-tab-pane>

      <!-- 备份与更新 -->
      <el-tab-pane label="备份与更新" name="backup">
        <h3>备份与更新</h3>
        <div class="setting-row">
          <div class="grow"><div class="strong">备份与恢复</div><div class="muted">加密导出全部连接，或从备份文件导入</div></div>
          <div class="row">
            <el-button size="small" @click="ui.openDialog('export')">导出备份</el-button>
            <el-button size="small" @click="ui.openDialog('import')">导入备份</el-button>
          </div>
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">更新通道</div>
            <div class="muted">测试版会接收标记为预发布的版本</div>
          </div>
          <el-select :model-value="get('channel', 'stable')" style="width: 160px" @update:model-value="(v: Settings['channel']) => set('channel', v)">
            <el-option label="稳定版" value="stable" />
            <el-option label="测试版" value="beta" />
          </el-select>
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">自动下载更新</div><div class="muted">发现新版本后自动下载并提示重启</div></div>
          <el-switch :model-value="get('autoUpdate', true)" @update:model-value="(v: string | number | boolean) => set('autoUpdate', !!v)" />
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">检查更新</div><div class="muted">{{ isDesktop ? '通过 Electron 自动更新器检查' : 'Web 模式不可用' }}</div></div>
          <el-button size="small" type="primary" plain @click="checkUpdate">立即检查</el-button>
        </div>
      </el-tab-pane>

      <!-- 关于 -->
      <el-tab-pane label="关于" name="about">
        <h3>关于 OpenVNCForMe</h3>
        <div class="setting-row">
          <div class="grow"><div class="strong">版本</div></div>
          <span class="mono">v{{ APP_VERSION }}</span>
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">运行环境</div></div>
          <span class="muted">{{ isDesktop ? 'Electron 桌面版' : 'Web 开发模式' }}</span>
        </div>
        <div class="setting-row">
          <div class="grow"><div class="strong">数据归属</div><div class="muted">连接与凭据仅保存在本机；凭据存于系统安全区</div></div>
          <el-tag type="success">本地优先</el-tag>
        </div>
        <div class="mt14">
          <el-button :icon="RefreshLeft" @click="resetDefaults">恢复默认设置</el-button>
        </div>
      </el-tab-pane>
    </el-tabs>

    <div v-if="settingsStore.saving" class="saving-tip muted">设置保存中…</div>
    <div v-else-if="settingsStore.lastError" class="saving-tip" style="color: #e11d48">保存失败：{{ settingsStore.lastError }}</div>
  </div>
  <div v-else class="empty-state" style="margin: 20px">
    <div class="big">设置尚未加载</div>
  </div>
</template>

<style scoped>
.settings-wrap {
  flex: 1; min-width: 0; padding: 16px 22px; overflow-y: auto;
  position: relative;
}
.settings-tabs { min-height: 100%; }
.settings-tabs h3 { margin: 4px 0 14px; font-size: 16px; }
.setting-row {
  display: flex; align-items: center; gap: 10px;
  padding: 12px 14px; border: 1px solid var(--ov-border-soft);
  border-radius: var(--ov-radius); background: var(--ov-surface);
  margin-bottom: 10px;
}
.accent-dot {
  width: 22px; height: 22px; border-radius: 50%; cursor: pointer;
  border: 3px solid transparent; box-shadow: 0 1px 4px rgba(15, 23, 42, 0.2);
}
.accent-dot.on { border-color: #fff; outline: 2px solid var(--ov-accent); }
.saving-tip {
  position: sticky; bottom: 0; text-align: center;
  font-size: 11.5px; padding: 4px; background: var(--ov-accent-soft);
  border-radius: var(--ov-radius-pill); margin-top: 10px;
}
</style>
