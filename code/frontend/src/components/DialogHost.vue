<script setup lang="ts">
/**
 * 全局弹窗宿主：密码 / 证书信任 / 连接错误 / 局域网扫描 / WoL / 模板库 /
 * 分组管理 / 导入向导 / 导出 / 审计日志 / 检查更新 / 会话小结。
 */
import { computed, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import type { ConnectionInput, LanDevice, Template, TemplateInput } from '@shared/protocol';
import {
  ApiError,
  backupExport,
  backupImport,
  clearAudit,
  createTemplate,
  deleteTemplate,
  getDiagnostics,
  lanScan,
  listAudit,
  updateTemplate,
  wakeOnLan,
  type AuditEntry,
} from '@/api/rest';
import { readLocalFile, pickFiles, saveBinaryFile, saveTextFile } from '@/services/saveFile';
import { AUTH_OPTIONS, ENCODING_OPTIONS, ENV_OPTIONS, OS_OPTIONS } from '@/connectionOptions';
import { useConnectionsStore } from '@/stores/connections';
import { useSettingsStore } from '@/stores/settings';
import { useUiStore, type DialogItem } from '@/stores/ui';
import { adhocInput } from '@/stores/sessions';

const ui = useUiStore();
const connectionsStore = useConnectionsStore();
const settingsStore = useSettingsStore();
const hasUpdater = !!window.ovnc;

const pwdDialog = computed<DialogItem | null>(() => ui.topDialog('password'));
const certDialog = computed<DialogItem | null>(() => ui.topDialog('cert'));
const errorDialog = computed<DialogItem | null>(() => ui.topDialog('error'));
const scanDialog = computed<DialogItem | null>(() => ui.topDialog('lanScan'));
const wolDialog = computed<DialogItem | null>(() => ui.topDialog('wol'));
const tplDialog = computed<DialogItem | null>(() => ui.topDialog('templates'));
const groupDialog = computed<DialogItem | null>(() => ui.topDialog('group'));
const importDialog = computed<DialogItem | null>(() => ui.topDialog('import'));
const exportDialog = computed<DialogItem | null>(() => ui.topDialog('export'));
const auditDialog = computed<DialogItem | null>(() => ui.topDialog('audit'));
const updateDialog = computed<DialogItem | null>(() => ui.topDialog('update'));
const summaryDialog = computed<DialogItem | null>(() => ui.topDialog('summary'));
const closeAskDialog = computed<DialogItem | null>(() => ui.topDialog('closeAsk'));

function payload<T extends object>(dialog: DialogItem | null, defaults: T): T {
  if (!dialog) return { ...defaults };
  return { ...defaults, ...(dialog.payload as Partial<T>) };
}

/* ==================== 密码弹窗 ==================== */
const pwForm = reactive({ password: '', save: true });
watch(pwdDialog, (d) => {
  if (d) {
    pwForm.password = '';
    pwForm.save = true;
  }
});
function submitPassword(): void {
  if (!pwdDialog.value) return;
  ui.resolveDialog(pwdDialog.value.id, { password: pwForm.password, saveToStore: pwForm.save });
}
const pwReasonText = computed(() => {
  const d = pwdDialog.value;
  if (!d) return '该主机需要密码才能连接';
  const reason = payload<{ reason?: string }>(d, {}).reason;
  if (reason === 'auth_failed') return '远程主机拒绝了上一次的密码（认证失败），请重新输入';
  if (reason === 'ssh_auth') return '跳板机拒绝了登录：请输入 SSH 密码，或私钥的口令';
  return '该主机需要密码才能连接';
});

/* ==================== 证书信任弹窗 ==================== */
function resolveCert(trusted: boolean): void {
  if (!certDialog.value) return;
  ui.resolveDialog(certDialog.value.id, { trusted });
}

/* ==================== 连接错误弹窗 ==================== */
function errorAction(action: 'retry' | 'edit' | 'close'): void {
  if (!errorDialog.value) return;
  ui.resolveDialog(errorDialog.value.id, { action });
}
/** 对话框关闭动画期间 errorDialog 已经为空；留着上一份内容，淡出时不会闪成空白的「连接失败」 */
const lastError = ref<Record<string, unknown>>({});
watch(errorDialog, (d) => {
  if (d) lastError.value = { ...d.payload };
}, { immediate: true });
const errorView = computed(() => ({
  title: '连接失败',
  name: '',
  code: '',
  message: '',
  suggestions: [] as string[],
  connectionId: null as number | null,
  ...lastError.value,
}));

/* ==================== 局域网扫描 ==================== */
const scanForm = reactive({ cidr: '', ports: '', mdns: true });
const scanDevices = ref<LanDevice[]>([]);
const scanLoading = ref(false);
const scanSelected = ref<LanDevice[]>([]);
watch(scanDialog, (d) => {
  if (d) {
    scanForm.cidr = settingsStore.settings?.scanRange ?? '192.168.1.0/24';
    scanForm.ports = settingsStore.settings?.scanPorts ?? '5900-5905';
    scanForm.mdns = settingsStore.settings?.mdns ?? true;
    scanDevices.value = [];
    scanSelected.value = [];
  }
});
async function doScan(): Promise<void> {
  scanLoading.value = true;
  try {
    scanDevices.value = await lanScan(scanForm.cidr, scanForm.ports, scanForm.mdns);
    if (scanDevices.value.length === 0) ElMessage.info('未发现开放 VNC 端口的设备');
  } catch (err) {
    ElMessage.error(err instanceof ApiError ? err.message : '扫描失败');
  } finally {
    scanLoading.value = false;
  }
}
async function importSelected(): Promise<void> {
  const targets = scanSelected.value.length > 0 ? scanSelected.value : scanDevices.value;
  if (targets.length === 0) return;
  // 连接库里已经有同一台主机（地址 + 端口）就不再建一遍
  const existing = new Set(connectionsStore.connections.map((c) => `${c.host.toLowerCase()}:${c.port}`));
  const fresh = targets.filter((dev) => !existing.has(`${dev.host.toLowerCase()}:${dev.port}`));
  const skipped = targets.length - fresh.length;
  const results = await Promise.allSettled(
    fresh.map((dev) =>
      connectionsStore.addConnection({ ...adhocInput(dev.host, dev.port), name: dev.name || `${dev.host}:${dev.port}`, env: 'home' }),
    ),
  );
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  const failed = results.length - ok;
  const parts = [`导入 ${ok} 台`];
  if (skipped > 0) parts.push(`已存在跳过 ${skipped} 台`);
  if (failed > 0) parts.push(`失败 ${failed} 台`);
  if (failed > 0) ElMessage.warning(`局域网设备没有全部导入：${parts.join('，')}`);
  else ElMessage.success(`已${parts.join('，')}`);
  // 有失败的留着弹窗，方便用户看到是哪几台再试一次
  if (scanDialog.value && failed === 0) ui.dismissDialog(scanDialog.value.id);
}

/* ==================== WoL 唤醒 ==================== */
const wolForm = reactive({ mac: '', broadcast: '', port: 9 });
const wolLoading = ref(false);
watch(wolDialog, (d) => {
  if (d) {
    const p = payload<{ mac?: string; broadcast?: string; port?: number }>(d, {});
    wolForm.mac = p.mac ?? '';
    wolForm.broadcast = p.broadcast ?? '';
    wolForm.port = p.port ?? 9;
  }
});
async function sendWol(): Promise<void> {
  if (!wolForm.mac) {
    ElMessage.warning('请输入网卡 MAC 地址');
    return;
  }
  wolLoading.value = true;
  try {
    await wakeOnLan(wolForm.mac, wolForm.broadcast || undefined, wolForm.port);
    ElMessage.success('魔术包已发送，请稍候设备启动');
    if (wolDialog.value) ui.dismissDialog(wolDialog.value.id);
  } catch (err) {
    ElMessage.error(err instanceof ApiError ? err.message : '唤醒失败');
  } finally {
    wolLoading.value = false;
  }
}

/* ==================== 模板库 ==================== */
type TemplateConfig = Required<Pick<ConnectionInput, 'os' | 'env' | 'auth' | 'encoding' | 'port' | 'sshTunnel'>>;

/** 新建模板的初始值：套用模板只预填这些参数，主机地址与名称仍由用户填写 */
const EMPTY_TEMPLATE_CONFIG: TemplateConfig = {
  os: 'win',
  env: 'home',
  auth: 'auto',
  encoding: 'auto',
  port: 5900,
  sshTunnel: false,
};
const tplEditing = ref<{ id: number | null; name: string; description: string; config: TemplateConfig } | null>(
  null,
);

function startTemplateEdit(template: Template | null): void {
  tplEditing.value = template
    ? { id: template.id, name: template.name, description: template.description, config: { ...EMPTY_TEMPLATE_CONFIG, ...template.config } }
    : { id: null, name: '', description: '', config: { ...EMPTY_TEMPLATE_CONFIG } };
}

async function saveTemplate(): Promise<void> {
  const draft = tplEditing.value;
  if (!draft) return;
  if (!draft.name.trim()) {
    ElMessage.warning('请输入模板名称');
    return;
  }
  const input: TemplateInput = {
    name: draft.name.trim(),
    description: draft.description.trim(),
    config: { ...draft.config },
  };
  try {
    if (draft.id === null) await createTemplate(input);
    else await updateTemplate(draft.id, input);
    await connectionsStore.reloadTemplates();
    tplEditing.value = null;
    ElMessage.success('模板已保存');
  } catch (err) {
    ElMessage.error(err instanceof ApiError ? err.message : '保存模板失败');
  }
}

function applyTemplate(templateId: number): void {
  const tpl = connectionsStore.templates.find((t) => t.id === templateId);
  if (!tpl) return;
  // 只预填参数：名称留给用户自己起
  ui.connectionDrawer = { mode: 'create', connectionId: null, preset: tpl.config };
  if (tplDialog.value) ui.dismissDialog(tplDialog.value.id);
}

async function removeTemplate(templateId: number): Promise<void> {
  const tpl = connectionsStore.templates.find((t) => t.id === templateId);
  try {
    await ElMessageBox.confirm(`删除模板「${tpl?.name ?? ''}」？已经建好的连接不受影响。`, '删除模板', {
      confirmButtonText: '删除',
      cancelButtonText: '取消',
      type: 'warning',
    });
  } catch {
    return;
  }
  try {
    await deleteTemplate(templateId);
    if (tplEditing.value?.id === templateId) tplEditing.value = null;
    await connectionsStore.reloadTemplates();
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '删除模板失败');
  }
}

/* ==================== 分组管理 ==================== */
const groupForm = reactive({ name: '', color: '#0284c7', parentId: null as number | null, probe: true });
watch(groupDialog, (d) => {
  if (!d) return;
  const p = payload<{ groupId?: number }>(d, {});
  const existing = p.groupId !== undefined ? connectionsStore.groups.find((g) => g.id === p.groupId) : undefined;
  groupForm.name = existing?.name ?? '';
  groupForm.color = existing?.color ?? '#0284c7';
  groupForm.parentId = existing?.parentId ?? null;
  groupForm.probe = existing?.probe ?? true;
});
async function saveGroup(): Promise<void> {
  if (!groupForm.name.trim()) {
    ElMessage.warning('请输入分组名称');
    return;
  }
  const p = groupDialog.value ? payload<{ groupId?: number }>(groupDialog.value, {}) : {};
  try {
    if (p.groupId !== undefined) {
      await connectionsStore.editGroup(p.groupId, {
        name: groupForm.name.trim(),
        color: groupForm.color,
        parentId: groupForm.parentId,
        sortOrder: 0,
        probe: groupForm.probe,
      });
    } else {
      await connectionsStore.addGroup({
        name: groupForm.name.trim(),
        color: groupForm.color,
        parentId: groupForm.parentId,
        sortOrder: 0,
        probe: groupForm.probe,
      });
    }
    ui.dismissDialog(groupDialog.value?.id ?? 0);
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '保存分组失败');
  }
}

/* ==================== 导入向导 ==================== */
const importStep = ref(0);
const importFile = ref<File | null>(null);
const importGroupId = ref<number | null>(null);
const importPolicy = ref<'skip' | 'overwrite'>('skip');
/** .ovnc 加密备份的口令（导出时设的那个） */
const importPassword = ref('');
const importResult = ref<{ imported: number; skipped: number; failed: number; details: string[] } | null>(null);
const importLoading = ref(false);
watch(importDialog, (d) => {
  if (d) {
    importStep.value = 0;
    importFile.value = null;
    importGroupId.value = null;
    importPolicy.value = 'skip';
    importPassword.value = '';
    importResult.value = null;
  }
});
const importIsEncrypted = computed(() => importFile.value?.name.toLowerCase().endsWith('.ovnc') ?? false);
async function chooseImportFile(): Promise<void> {
  const isDesktop = !!window.ovnc;
  if (isDesktop) {
    const res = await readLocalFile([{ name: '连接与备份文件', extensions: ['ovnc', 'json', 'csv', 'vnc', 'remmina'] }]);
    // 必须用原始字节：加密备份是二进制，CSV 可能是 GBK，当成文本读会直接损坏
    if (res) importFile.value = new File([res.bytes], res.name);
  } else {
    const files = await pickFiles(false);
    if (files.length > 0) importFile.value = files[0];
  }
}
async function doImport(): Promise<void> {
  if (!importFile.value) return;
  importLoading.value = true;
  try {
    importResult.value = await backupImport(
      importFile.value,
      importGroupId.value,
      importPolicy.value,
      importPassword.value || undefined,
    );
    await connectionsStore.load();
    importStep.value = 2;
  } catch (err) {
    ElMessage.error(err instanceof ApiError ? err.message : '导入失败');
  } finally {
    importLoading.value = false;
  }
}

/* ==================== 导出 ==================== */
const exportForm = reactive({ format: 'ovnc' as 'ovnc' | 'json' | 'csv', scope: 'all' as 'all' | 'favorites', password: '' });
const exportLoading = ref(false);
async function doExport(): Promise<void> {
  exportLoading.value = true;
  try {
    const blob = await backupExport({ format: exportForm.format, scope: exportForm.scope, password: exportForm.password || undefined });
    const ext = exportForm.format;
    const saved = await saveBinaryFile(`OpenVNCForMe-backup-${Date.now()}.${ext}`, blob);
    ElMessage.success(saved ? '导出完成' : '已取消保存');
    if (saved && exportDialog.value) ui.dismissDialog(exportDialog.value.id);
  } catch (err) {
    ElMessage.error(err instanceof ApiError ? err.message : '导出失败');
  } finally {
    exportLoading.value = false;
  }
}

/* ==================== 审计日志 ==================== */
const auditEntries = ref<AuditEntry[]>([]);
const auditType = ref('');
const auditLoading = ref(false);
watch(auditDialog, (d) => {
  if (d) void loadAudit();
});
async function loadAudit(): Promise<void> {
  auditLoading.value = true;
  try {
    const type = auditType.value === '' ? undefined : (auditType.value as AuditEntry['type']);
    auditEntries.value = await listAudit(200, type);
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '加载审计日志失败');
  } finally {
    auditLoading.value = false;
  }
}
const diagLoading = ref(false);

/** 导出诊断包：一份纯文本报告（运行环境、连接、设置、最近审计、主进程日志），不含任何密码 */
async function exportDiagnostics(): Promise<void> {
  diagLoading.value = true;
  try {
    const report = await getDiagnostics();
    const bridge = window.ovnc;
    const shell = bridge
      ? `Electron 桌面版 v${bridge.app.version} · ${bridge.app.platform}`
      : 'Web 开发模式（浏览器）';
    const log = bridge ? await bridge.app.readLog(64 * 1024).catch(() => '') : '';
    const stamp = new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-');
    const saved = await saveTextFile(`OpenVNCForMe-诊断-${stamp}.txt`, renderDiagnostics(report, shell, log));
    if (saved) ElMessage.success('诊断包已导出（不含密码）');
    else ElMessage.info('已取消保存');
  } catch (err) {
    ElMessage.error(err instanceof ApiError ? err.message : '导出诊断包失败');
  } finally {
    diagLoading.value = false;
  }
}

function renderDiagnostics(report: Record<string, unknown>, shell: string, log: string): string {
  const list = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
  const backend = (report['backend'] ?? {}) as Record<string, unknown>;
  const counts = (report['counts'] ?? {}) as Record<string, unknown>;
  const lines: string[] = [
    `OpenVNCForMe 诊断包    生成于 ${String(report['generatedAt'] ?? '')}`,
    '本文件不含任何密码或私钥；连接的地址与参数、设置、审计记录、主进程日志用于排查问题。',
    '',
    '== 运行环境 ==',
    `桌面壳：${shell}`,
    `后端：Python ${String(backend['python'] ?? '?')} · ${String(backend['system'] ?? '')} ${String(backend['release'] ?? '')} ${String(backend['machine'] ?? '')}`,
    `应用版本：${String(report['version'] ?? '')} · 连接 ${String(counts['connections'] ?? 0)} 条 · 分组 ${String(counts['groups'] ?? 0)} 个 · 模板 ${String(counts['templates'] ?? 0)} 个`,
    '',
    '== 连接 ==',
  ];
  interface DiagConnection {
    name: string;
    host: string;
    port: number;
    env: string;
    os: string;
    auth: string;
    encoding: string;
    sshTunnel: boolean;
    sshHost: string;
    sshPort: number;
    groupId: number | null;
    tags: string[];
    note: string;
    lastConnected: string | null;
  }
  for (const c of list<DiagConnection>(report['connections'])) {
    const via = c.sshTunnel ? ` · 经 SSH 跳板 ${c.sshHost}:${c.sshPort}` : '';
    const tags = (c.tags ?? []).join('/') || '-';
    const note = c.note ? `  备注：${c.note}` : '';
    lines.push(
      `- ${c.name}  ${c.host}:${c.port}${via}  [${c.env}/${c.os}]  认证 ${c.auth} · 编码 ${c.encoding}  分组 #${c.groupId ?? '-'}  标签 ${tags}${note}`,
    );
  }
  lines.push('', '== 设置 ==', JSON.stringify(report['settings'] ?? {}, null, 2), '', '== 最近审计 ==');
  for (const entry of list<{ time: string; type: string; target: string; detail: string }>(report['audit'])) {
    lines.push(`${entry.time}  [${entry.type}]  ${entry.target}  ${entry.detail}`);
  }
  if (log) lines.push('', '== 主进程日志（末尾） ==', log);
  return lines.join('\n');
}

async function doClearAudit(): Promise<void> {
  try {
    await ElMessageBox.confirm('确定清空全部审计日志？该操作不可恢复。', '清空审计', { type: 'warning' });
  } catch {
    return;
  }
  await clearAudit();
  await loadAudit();
  ElMessage.success('已清空');
}

/* ==================== 检查更新（仅 Electron） ==================== */
const updateState = ref<{ state: string; version?: string; percent?: number; message?: string }>({ state: 'idle' });
let unSub: (() => void) | null = null;
/** 更新状态的中文说法（出错时直接显示原因） */
const UPDATE_LABELS: Record<string, string> = {
  idle: '尚未检查',
  checking: '正在检查…',
  available: '发现新版本',
  downloading: '正在下载',
  ready: '已下载，可重启安装',
  'not-available': '已是最新版本',
};
const updateLabel = computed(() => {
  const s = updateState.value;
  if (s.state === 'error') return s.message || '检查失败';
  if (s.state === 'downloading' && s.percent !== undefined) return `正在下载 ${Math.round(s.percent)}%`;
  return UPDATE_LABELS[s.state] ?? s.state;
});
/** 审计类型在表格里显示中文 */
const AUDIT_LABELS: Record<string, string> = {
  connect: '连接',
  disconnect: '断开',
  file: '文件传输',
  security: '安全',
  warn: '警告',
  error: '错误',
  system: '系统',
};
watch(updateDialog, async (d) => {
  unSub?.();
  unSub = null;
  if (!d) return;
  const bridge = window.ovnc;
  if (!bridge) return;
  try {
    updateState.value = await bridge.updater.getStatus();
    unSub = bridge.updater.onStatus((s) => (updateState.value = s));
  } catch {
    updateState.value = { state: 'error', message: '更新服务不可用' };
  }
});
async function updateAction(action: 'check' | 'download' | 'install'): Promise<void> {
  const bridge = window.ovnc;
  if (!bridge) return;
  try {
    if (action === 'check') await bridge.updater.check();
    if (action === 'download') await bridge.updater.download();
    if (action === 'install') await bridge.updater.install();
    updateState.value = await bridge.updater.getStatus();
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '更新操作失败');
  }
}

/* ==================== 关闭主窗口（设置为「每次询问」时） ==================== */
function closeChoice(choice: 'tray' | 'quit' | null): void {
  if (!closeAskDialog.value) return;
  ui.resolveDialog(closeAskDialog.value.id, choice);
}

/* ==================== 会话小结 ==================== */
function fmtDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h} 小时 ${m % 60} 分 ${s % 60} 秒`;
  if (m > 0) return `${m} 分 ${s % 60} 秒`;
  return `${s} 秒`;
}
function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}
</script>

<template>
  <!-- 密码 -->
  <el-dialog :model-value="!!pwdDialog" title="输入连接密码" width="420px" @close="pwdDialog && ui.dismissDialog(pwdDialog.id)">
    <p class="muted" style="margin-top: 0">{{ pwReasonText }}</p>
    <el-input v-model="pwForm.password" type="password" placeholder="VNC / ARD 密码，或 SSH 跳板机密码" show-password @keyup.enter="submitPassword" />
    <el-checkbox v-model="pwForm.save" class="mt8" :disabled="!payload<{ canSave?: boolean }>(pwdDialog, {}).canSave">
      保存到系统密钥库（Keychain / DPAPI，永不入库）
    </el-checkbox>
    <template #footer>
      <el-button @click="pwdDialog && ui.dismissDialog(pwdDialog.id)">取消</el-button>
      <el-button type="primary" :disabled="!pwForm.password" @click="submitPassword">连接</el-button>
    </template>
  </el-dialog>

  <!-- 证书信任 -->
  <el-dialog :model-value="!!certDialog" title="TLS 证书确认" width="500px" :close-on-click-modal="false" @close="certDialog && ui.dismissDialog(certDialog.id)">
    <template v-if="certDialog">
      <el-alert
        v-if="payload<{ changed?: boolean }>(certDialog, {}).changed"
        type="error"
        title="证书指纹与已信任记录不一致！"
        description="若非您主动更换了服务端证书，可能存在中间人风险。"
        show-icon
        :closable="false"
        class="mt8"
      />
      <el-alert v-else type="warning" title="首次连接，服务端证书尚未信任" show-icon :closable="false" class="mt8" />
      <div class="mt14">
        <div class="row"><span class="muted" style="width: 90px">主机</span><span class="strong">{{ payload<{ name?: string }>(certDialog, {}).name }}</span></div>
        <div class="row mt8"><span class="muted" style="width: 90px">证书主题</span><span>{{ payload<{ subject?: string }>(certDialog, {}).subject || '（未提供）' }}</span></div>
        <div class="row mt8"><span class="muted" style="width: 90px">SHA-256</span><span class="mono" style="word-break: break-all">{{ payload<{ fingerprint?: string }>(certDialog, {}).fingerprint }}</span></div>
        <div v-if="payload<{ previous?: string }>(certDialog, {}).previous" class="row mt8">
          <span class="muted" style="width: 90px">原指纹</span><span class="mono" style="word-break: break-all; color: #e11d48">{{ payload<{ previous?: string }>(certDialog, {}).previous }}</span>
        </div>
      </div>
    </template>
    <template #footer>
      <el-button @click="resolveCert(false)">取消连接</el-button>
      <el-button type="primary" @click="resolveCert(true)">信任并继续</el-button>
    </template>
  </el-dialog>

  <!-- 连接错误 -->
  <el-dialog :model-value="!!errorDialog" width="520px" :title="errorView.title" @close="errorDialog && errorAction('close')">
    <template v-if="errorDialog">
      <p style="margin-top: 0">
        <span class="strong">{{ errorView.name }}</span>
        <el-tag size="small" type="danger" style="margin-left: 8px">{{ errorView.code }}</el-tag>
      </p>
      <p class="muted">{{ errorView.message }}</p>
      <div v-if="errorView.suggestions.length > 0">
        <div class="strong mt8" style="margin-bottom: 6px">排查建议</div>
        <ul style="margin: 0; padding-left: 20px; color: var(--ov-text-2); line-height: 1.9">
          <li v-for="(s, i) in errorView.suggestions" :key="i">{{ s }}</li>
        </ul>
      </div>
    </template>
    <template #footer>
      <el-button v-if="errorView.connectionId" @click="errorAction('edit')">编辑连接</el-button>
      <el-button @click="errorAction('close')">关闭</el-button>
      <el-button type="primary" @click="errorAction('retry')">重试</el-button>
    </template>
  </el-dialog>

  <!-- 局域网扫描 -->
  <el-dialog :model-value="!!scanDialog" title="局域网扫描" width="640px" @close="scanDialog && ui.dismissDialog(scanDialog.id)">
    <div class="row" style="flex-wrap: wrap">
      <el-input v-model="scanForm.cidr" placeholder="网段 CIDR，如 192.168.1.0/24" style="width: 210px" size="small" />
      <el-input v-model="scanForm.ports" placeholder="端口范围，如 5900-5905" style="width: 170px" size="small" />
      <el-checkbox v-model="scanForm.mdns">mDNS 发现</el-checkbox>
      <el-button type="primary" size="small" :loading="scanLoading" @click="doScan">开始扫描</el-button>
      <el-button size="small" type="success" :disabled="scanDevices.length === 0" @click="importSelected">导入为连接</el-button>
    </div>
    <el-table :data="scanDevices" size="small" class="mt8" max-height="320" @selection-change="(rows: LanDevice[]) => (scanSelected = rows)">
      <el-table-column type="selection" width="42" />
      <el-table-column prop="host" label="主机" min-width="140" class-name="mono" />
      <el-table-column prop="port" label="端口" width="70" />
      <el-table-column prop="name" label="名称" min-width="140" />
      <el-table-column prop="source" label="来源" width="90">
        <template #default="{ row }">
          <el-tag size="small" :type="row.source === 'mdns' ? 'success' : 'info'">{{ row.source === 'mdns' ? 'mDNS' : 'TCP' }}</el-tag>
        </template>
      </el-table-column>
    </el-table>
  </el-dialog>

  <!-- WoL -->
  <el-dialog :model-value="!!wolDialog" title="网络唤醒（Wake-on-LAN）" width="420px" @close="wolDialog && ui.dismissDialog(wolDialog.id)">
    <el-form label-width="96px" size="small">
      <el-form-item label="MAC 地址">
        <el-input v-model="wolForm.mac" placeholder="AA:BB:CC:DD:EE:FF" class="mono" />
      </el-form-item>
      <el-form-item label="广播地址">
        <el-input v-model="wolForm.broadcast" placeholder="可选，默认 255.255.255.255" class="mono" />
      </el-form-item>
      <el-form-item label="UDP 端口">
        <el-input-number v-model="wolForm.port" :min="1" :max="65535" />
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="wolDialog && ui.dismissDialog(wolDialog.id)">取消</el-button>
      <el-button type="primary" :loading="wolLoading" @click="sendWol">发送魔术包</el-button>
    </template>
  </el-dialog>

  <!-- 模板库 -->
  <el-dialog :model-value="!!tplDialog" title="连接模板库" width="620px" @close="tplDialog && ui.dismissDialog(tplDialog.id)">
    <div class="row" style="justify-content: space-between; margin-bottom: 10px">
      <span class="muted" style="font-size: 12px">套用模板只预填参数，主机地址和名称仍需填写；也可以在连接抽屉里「存为模板」。</span>
      <el-button size="small" type="primary" plain @click="startTemplateEdit(null)">新建模板</el-button>
    </div>

    <div
      v-if="tplEditing"
      style="border: 1px solid var(--ov-border-soft); border-radius: 10px; padding: 12px 12px 2px; margin-bottom: 12px; background: var(--ov-accent-soft)"
    >
      <el-form label-width="76px" size="small">
        <el-form-item label="名称" required>
          <el-input v-model="tplEditing.name" placeholder="例如：机房夜间巡检" maxlength="60" />
        </el-form-item>
        <el-form-item label="说明">
          <el-input v-model="tplEditing.description" placeholder="这个模板适用什么场景" maxlength="300" />
        </el-form-item>
        <div class="row" style="gap: 12px">
          <el-form-item label="系统" class="grow">
            <el-select v-model="tplEditing.config.os">
              <el-option v-for="o in OS_OPTIONS" :key="o.value" :label="o.label" :value="o.value" />
            </el-select>
          </el-form-item>
          <el-form-item label="环境" class="grow">
            <el-select v-model="tplEditing.config.env">
              <el-option v-for="o in ENV_OPTIONS" :key="o.value" :label="o.label" :value="o.value" />
            </el-select>
          </el-form-item>
        </div>
        <div class="row" style="gap: 12px">
          <el-form-item label="认证" class="grow">
            <el-select v-model="tplEditing.config.auth">
              <el-option v-for="o in AUTH_OPTIONS" :key="o.value" :label="o.label" :value="o.value" />
            </el-select>
          </el-form-item>
          <el-form-item label="编码" class="grow">
            <el-select v-model="tplEditing.config.encoding">
              <el-option v-for="o in ENCODING_OPTIONS" :key="o.value" :label="o.label" :value="o.value" />
            </el-select>
          </el-form-item>
        </div>
        <div class="row" style="gap: 12px">
          <el-form-item label="默认端口" class="grow">
            <el-input-number v-model="tplEditing.config.port" :min="1" :max="65535" controls-position="right" />
          </el-form-item>
          <el-form-item label="SSH 隧道" class="grow">
            <el-switch v-model="tplEditing.config.sshTunnel" />
          </el-form-item>
        </div>
      </el-form>
      <div class="row" style="justify-content: flex-end; padding-bottom: 10px">
        <el-button size="small" @click="tplEditing = null">取消</el-button>
        <el-button size="small" type="primary" @click="saveTemplate">保存模板</el-button>
      </div>
    </div>

    <div v-if="connectionsStore.templates.length === 0" class="empty-state">
      <div class="big">暂无模板</div>
      <div>点右上角「新建模板」，或在连接抽屉里「存为模板」</div>
    </div>
    <div v-else>
      <div v-for="tpl in connectionsStore.templates" :key="tpl.id" class="row" style="padding: 8px 4px; border-bottom: 1px solid #f1f5f9">
        <div class="grow">
          <div class="strong">{{ tpl.name }}</div>
          <div class="muted" style="font-size: 12px">{{ tpl.description }}</div>
        </div>
        <el-button size="small" @click="startTemplateEdit(tpl)">编辑</el-button>
        <el-button size="small" type="primary" @click="applyTemplate(tpl.id)">套用</el-button>
        <el-button size="small" type="danger" plain @click="removeTemplate(tpl.id)">删除</el-button>
      </div>
    </div>
  </el-dialog>

  <!-- 分组管理 -->
  <el-dialog :model-value="!!groupDialog" :title="payload<{ groupId?: number }>(groupDialog, {}).groupId !== undefined ? '编辑分组' : '新建分组'" width="420px" @close="groupDialog && ui.dismissDialog(groupDialog.id)">
    <el-form label-width="80px" size="small">
      <el-form-item label="名称">
        <el-input v-model="groupForm.name" placeholder="分组名称" />
      </el-form-item>
      <el-form-item label="颜色">
        <el-color-picker v-model="groupForm.color" />
      </el-form-item>
      <el-form-item label="上级分组">
        <el-select v-model="groupForm.parentId" clearable placeholder="无（顶级分组）" style="width: 100%">
          <el-option v-for="g in connectionsStore.groups" :key="g.id" :label="g.name" :value="g.id" />
        </el-select>
      </el-form-item>
      <el-form-item label="在线探测">
        <el-checkbox v-model="groupForm.probe">探测组内主机的在线状态</el-checkbox>
        <div class="muted" style="font-size: 12px; line-height: 1.6">
          关掉后这个分组（含子分组）里的主机不再定时探测，卡片显示「未探测」。适合不便被扫描的网段。
        </div>
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="groupDialog && ui.dismissDialog(groupDialog.id)">取消</el-button>
      <el-button type="primary" @click="saveGroup">保存</el-button>
    </template>
  </el-dialog>

  <!-- 导入向导 -->
  <el-dialog :model-value="!!importDialog" title="导入连接" width="560px" @close="importDialog && ui.dismissDialog(importDialog.id)">
    <el-steps :active="importStep" align-center finish-status="success" style="margin-bottom: 16px">
      <el-step title="选择文件" />
      <el-step title="上传导入" />
      <el-step title="结果" />
    </el-steps>
    <div v-if="importStep === 0" style="text-align: center">
      <input type="file" style="display: none" />
      <div v-if="importFile" class="strong mt8">{{ importFile.name }}</div>
      <el-button type="primary" class="mt14" @click="chooseImportFile">{{ importFile ? '重新选择' : '选择备份文件' }}</el-button>
      <p class="muted mt8" style="font-size: 12px">支持 .ovnc 加密备份 / .json / .csv / .vnc（RealVNC、TigerVNC）/ .remmina（Remmina）</p>
    </div>
    <div v-else-if="importStep === 1">
      <div class="row" style="margin-bottom: 12px">
        <span class="muted" style="width: 90px">导入文件</span>
        <span class="strong">{{ importFile?.name }}</span>
      </div>
      <div class="row" style="margin-bottom: 12px">
        <span class="muted" style="width: 90px">目标分组</span>
        <el-select v-model="importGroupId" clearable placeholder="不分组" size="small" style="width: 220px">
          <el-option v-for="g in connectionsStore.groups" :key="g.id" :label="g.name" :value="g.id" />
        </el-select>
      </div>
      <div class="row">
        <span class="muted" style="width: 90px">重复策略</span>
        <el-radio-group v-model="importPolicy" size="small">
          <el-radio value="skip">跳过同名主机</el-radio>
          <el-radio value="overwrite">覆盖更新</el-radio>
        </el-radio-group>
      </div>
      <div v-if="importIsEncrypted" class="row" style="margin-top: 12px">
        <span class="muted" style="width: 90px">备份口令</span>
        <el-input
          v-model="importPassword"
          type="password"
          size="small"
          style="width: 260px"
          placeholder="导出这个 .ovnc 文件时设置的口令"
          show-password
        />
      </div>
    </div>
    <div v-else-if="importResult" style="text-align: center">
      <el-result icon="success" title="导入完成">
        <template #sub-title>
          <span>导入 {{ importResult.imported }} · 跳过 {{ importResult.skipped }} · 失败 {{ importResult.failed }}</span>
          <div v-if="importResult.details.length > 0" class="mono muted" style="font-size: 11px; margin-top: 8px; text-align: left">
            <div v-for="(d, i) in importResult.details.slice(0, 8)" :key="i">{{ d }}</div>
          </div>
        </template>
      </el-result>
    </div>
    <template #footer>
      <template v-if="importStep === 0">
        <el-button @click="importDialog && ui.dismissDialog(importDialog.id)">取消</el-button>
        <el-button type="primary" :disabled="!importFile" @click="importStep = 1">下一步</el-button>
      </template>
      <template v-else-if="importStep === 1">
        <el-button @click="importStep = 0">上一步</el-button>
        <el-button type="primary" :loading="importLoading" @click="doImport">开始导入</el-button>
      </template>
      <template v-else>
        <el-button type="primary" @click="importDialog && ui.dismissDialog(importDialog.id)">完成</el-button>
      </template>
    </template>
  </el-dialog>

  <!-- 导出 -->
  <el-dialog :model-value="!!exportDialog" title="导出连接" width="440px" @close="exportDialog && ui.dismissDialog(exportDialog.id)">
    <el-form label-width="88px" size="small">
      <el-form-item label="格式">
        <el-radio-group v-model="exportForm.format">
          <el-radio value="ovnc">.ovnc 加密备份</el-radio>
          <el-radio value="json">JSON</el-radio>
          <el-radio value="csv">CSV</el-radio>
        </el-radio-group>
      </el-form-item>
      <el-form-item label="范围">
        <el-radio-group v-model="exportForm.scope">
          <el-radio value="all">全部连接</el-radio>
          <el-radio value="favorites">仅收藏</el-radio>
        </el-radio-group>
      </el-form-item>
      <el-form-item v-if="exportForm.format === 'ovnc'" label="加密口令">
        <el-input v-model="exportForm.password" type="password" placeholder="备份文件加密口令" show-password />
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="exportDialog && ui.dismissDialog(exportDialog.id)">取消</el-button>
      <el-button type="primary" :loading="exportLoading" @click="doExport">导出并保存</el-button>
    </template>
  </el-dialog>

  <!-- 审计日志 -->
  <el-dialog :model-value="!!auditDialog" title="操作与连接审计" width="760px" @close="auditDialog && ui.dismissDialog(auditDialog.id)">
    <div class="row" style="margin-bottom: 10px">
      <el-select v-model="auditType" size="small" style="width: 160px" placeholder="全部类型" @change="loadAudit">
        <el-option label="全部类型" value="" />
        <el-option label="连接" value="connect" />
        <el-option label="断开" value="disconnect" />
        <el-option label="文件传输" value="file" />
        <el-option label="安全" value="security" />
        <el-option label="警告" value="warn" />
        <el-option label="错误" value="error" />
        <el-option label="系统" value="system" />
      </el-select>
      <el-button size="small" :loading="diagLoading" @click="exportDiagnostics">导出诊断包</el-button>
      <el-button size="small" type="danger" plain @click="doClearAudit">清空日志</el-button>
    </div>
    <el-table :data="auditEntries" size="small" max-height="380" v-loading="auditLoading">
      <el-table-column prop="time" label="时间" width="160" />
      <el-table-column prop="type" label="类型" width="100">
        <template #default="{ row }">
          <el-tag size="small" :type="row.type === 'error' ? 'danger' : row.type === 'warn' ? 'warning' : row.type === 'connect' ? 'success' : 'info'">
            {{ AUDIT_LABELS[row.type] ?? row.type }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column prop="target" label="目标" min-width="160" />
      <el-table-column prop="detail" label="详情" min-width="220" />
    </el-table>
  </el-dialog>

  <!-- 检查更新 -->
  <el-dialog :model-value="!!updateDialog" title="检查更新" width="440px" @close="updateDialog && ui.dismissDialog(updateDialog.id)">
    <template v-if="!hasUpdater">
      <el-result icon="info" title="仅桌面版支持在线更新" sub-title="Web 开发模式无法访问 Electron 自动更新器" />
    </template>
    <template v-else>
      <div class="row">
        <span class="muted grow">当前状态</span>
        <el-tag size="small" :type="updateState.state === 'error' ? 'danger' : updateState.state === 'ready' ? 'success' : 'info'">
          {{ updateLabel }}
        </el-tag>
      </div>
      <div v-if="updateState.version" class="row mt8">
        <span class="muted grow">最新版本</span><span class="strong">v{{ updateState.version }}</span>
      </div>
      <el-progress v-if="updateState.state === 'downloading' && updateState.percent !== undefined" :percentage="updateState.percent" class="mt8" />
      <div class="row mt14" style="justify-content: flex-end">
        <el-button size="small" @click="updateAction('check')">检查更新</el-button>
        <el-button size="small" type="primary" :disabled="updateState.state !== 'available'" @click="updateAction('download')">下载</el-button>
        <el-button size="small" type="success" :disabled="updateState.state !== 'ready'" @click="updateAction('install')">安装并重启</el-button>
      </div>
    </template>
  </el-dialog>

  <!-- 关闭主窗口：设置为「每次询问」时由主进程转交过来 -->
  <el-dialog :model-value="!!closeAskDialog" title="关闭主窗口" width="430px" align-center :close-on-click-modal="false" @close="closeChoice(null)">
    <p style="margin: 0 0 6px">要怎么处理这次关闭？</p>
    <p class="muted" style="margin: 0; font-size: 12px; line-height: 1.8">
      最小化到托盘后，正在进行的远程会话会继续保持连接；退出程序会断开全部会话。<br />
      可以在「设置 → 常规」里改为固定行为，不再每次询问。
    </p>
    <template #footer>
      <el-button @click="closeChoice(null)">取消</el-button>
      <el-button type="danger" plain @click="closeChoice('quit')">退出程序</el-button>
      <el-button type="primary" @click="closeChoice('tray')">最小化到托盘</el-button>
    </template>
  </el-dialog>

  <!-- 会话小结 -->
  <el-dialog :model-value="!!summaryDialog" title="会话小结" width="420px" @close="summaryDialog && ui.dismissDialog(summaryDialog.id)">
    <template v-if="summaryDialog">
      <div class="row"><span class="muted" style="width: 100px">主机</span><span class="strong">{{ payload<{ name?: string }>(summaryDialog, {}).name }}</span></div>
      <div class="row mt8"><span class="muted" style="width: 100px">会话时长</span><span>{{ fmtDuration(payload<{ durationMs?: number }>(summaryDialog, {}).durationMs ?? 0) }}</span></div>
      <div class="row mt8"><span class="muted" style="width: 100px">平均响应</span><span>{{ payload<{ avgRttMs?: number }>(summaryDialog, {}).avgRttMs ?? 0 }} ms</span></div>
      <div class="row mt8"><span class="muted" style="width: 100px">下行流量</span><span>{{ fmtBytes(payload<{ bytesIn?: number }>(summaryDialog, {}).bytesIn ?? 0) }}</span></div>
    </template>
    <template #footer>
      <el-button type="primary" @click="summaryDialog && ui.dismissDialog(summaryDialog.id)">知道了</el-button>
    </template>
  </el-dialog>
</template>
