<script setup lang="ts">
/**
 * SFTP 文件传输抽屉。
 * 控制消息（列目录、新建 / 重命名 / 删除）走 /ws/sftp/{handle}；文件内容走 HTTP 流：
 *  - 下载：桌面版由主进程直接流式落盘（带进度），Web 模式交给浏览器下载；
 *  - 上传：浏览器把本地文件作为请求体流式发出，不读进内存；
 *    本地文件可以点「选择文件」，也可以直接从访达 / 资源管理器拖进这个抽屉。
 * 一条 SFTP 连接同一时间只做一个传输，所以这里维护一个串行队列。
 */
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import {
  Back,
  Delete,
  Document,
  Edit,
  Folder,
  FolderAdd,
  Plus,
  Refresh,
  Sort,
  Upload,
} from '@element-plus/icons-vue';
import type { SftpEntry } from '@shared/protocol';
import { secretKeys } from '@shared/protocol';
import {
  ApiError,
  sftpConnect,
  sftpDisconnect,
  sftpDownloadFile,
  sftpDownloadUrl,
  sftpUploadFile,
  type SftpUploadHandle,
} from '@/api/rest';
import { transport, wsBaseUrl } from '@/api/transport';
import { pickFiles, saveBinaryFile } from '@/services/saveFile';
import { secureGet, secureSet } from '@/services/secureStore';
import { sftpLastLogins } from '@/services/sftpLastLogin';
import { useSessionsStore, type SessionTab } from '@/stores/sessions';
import { useSettingsStore } from '@/stores/settings';
import { useUiStore } from '@/stores/ui';

const sessionsStore = useSessionsStore();
const settingsStore = useSettingsStore();
const ui = useUiStore();

const tab = computed<SessionTab | undefined>(() =>
  ui.sftpSessionId ? sessionsStore.tabBySession(ui.sftpSessionId) : undefined,
);

/** 单个文件超过这个大小，且打开了「传输前确认」时，先问一句 */
const LARGE_FILE_BYTES = 50 * 1024 * 1024;

interface TransferItem {
  id: number;
  name: string;
  dir: 'upload' | 'download';
  size: number;
  transferred: number;
  status: 'queued' | 'running' | 'done' | 'error' | 'canceled';
  error: string;
  /** 桌面版下载完成后，文件所在的本地路径 */
  path: string;
  /** 传输途中可以取消 */
  cancel?: () => void;
}

/* ---------------- SSH 登录 ---------------- */
const form = reactive({ host: '', port: 22, username: '', password: '', keyPath: '', passphrase: '', remember: true });
const connecting = ref(false);
const connectError = ref('');
const handle = ref<string | null>(null);
const isDesktop = computed(() => !!window.ovnc);

let ws: WebSocket | null = null;
let nextTransferId = 1;

function secretKey(): string | null {
  const id = tab.value?.connectionId;
  return id === null || id === undefined ? null : secretKeys(id).ssh;
}

async function connectSftp(): Promise<void> {
  if (!tab.value || connecting.value) return;
  if (!form.host.trim()) {
    connectError.value = '请填写 SSH 主机地址';
    return;
  }
  if (!form.username.trim()) {
    connectError.value = '请填写 SSH 用户名';
    return;
  }
  connecting.value = true;
  connectError.value = '';
  try {
    const res = await sftpConnect({
      host: form.host.trim(),
      port: form.port,
      username: form.username.trim(),
      password: form.password || undefined,
      keyPath: form.keyPath || undefined,
      keyPassphrase: form.passphrase || undefined,
    });
    const key = secretKey();
    // 「记住密码」记下这次用的 SSH 机密：登录密码；只填了私钥口令时记的就是口令（后端会拿这一格去解私钥）
    const secret = form.password || form.passphrase;
    if (key && form.remember && secret) await secureSet(key, secret);
    const connectionId = tab.value.connectionId;
    if (connectionId !== null && connectionId !== undefined) {
      sftpLastLogins.set(connectionId, { port: form.port, username: form.username, keyPath: form.keyPath });
    }
    handle.value = res.handle;
    remotePath.value = '.';
    openWs(res.handle);
  } catch (err) {
    connectError.value = err instanceof Error ? err.message : String(err);
  } finally {
    connecting.value = false;
  }
}

async function disconnect(): Promise<void> {
  const h = handle.value;
  handle.value = null;
  ws?.close();
  ws = null;
  remoteEntries.value = [];
  if (h) await sftpDisconnect(h).catch(() => undefined);
}

function openWs(h: string): void {
  const base = wsBaseUrl(transport.endpoint);
  const socket = new WebSocket(`${base}/ws/sftp/${encodeURIComponent(h)}?token=${encodeURIComponent(transport.endpoint.token)}`);
  ws = socket;
  socket.onopen = () => {
    void listRemote(remotePath.value);
  };
  socket.onmessage = (ev: MessageEvent) => {
    if (typeof ev.data === 'string') handleText(ev.data);
  };
  socket.onerror = () => {
    connectError.value = '文件传输通道连接失败';
  };
  socket.onclose = () => {
    // 通道被后端关掉（空闲超时、连接断开）：回到登录界面
    if (ws === socket) {
      ws = null;
      handle.value = null;
      remoteEntries.value = [];
    }
  };
}

async function sendMsg(message: Record<string, unknown>): Promise<void> {
  const socket = ws;
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify(message));
}

function handleText(raw: string): void {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return;
  }
  switch (msg['type']) {
    case 'entries': {
      remotePath.value = String(msg['path'] ?? remotePath.value);
      remoteEntries.value = (msg['entries'] as SftpEntry[]) ?? [];
      remoteLoading.value = false;
      break;
    }
    case 'done': {
      // 目录操作完成后刷新；download / upload 的 done 属于兼容路径，这里不用
      if (msg['transfer'] !== 'download' && msg['transfer'] !== 'upload') void listRemote(remotePath.value);
      break;
    }
    case 'error': {
      remoteLoading.value = false;
      ElMessage.warning(String(msg['message'] ?? '远程操作失败'));
      break;
    }
    default:
      break;
  }
}

/* ---------------- 远程目录 ---------------- */
const remotePath = ref('.');
const remoteEntries = ref<SftpEntry[]>([]);
const remoteLoading = ref(false);

const pathParts = computed(() => remotePath.value.split('/').filter(Boolean));

function joinPath(base: string, name: string): string {
  return base.endsWith('/') ? `${base}${name}` : `${base}/${name}`;
}

function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

async function listRemote(path: string): Promise<void> {
  remoteLoading.value = true;
  await sendMsg({ type: 'list', path });
}

function enterRemote(entry: SftpEntry): void {
  if (!entry.isDir) return;
  void listRemote(joinPath(remotePath.value, entry.name));
}

function upRemote(): void {
  const parts = pathParts.value;
  void listRemote(parts.length <= 1 ? '/' : '/' + parts.slice(0, -1).join('/'));
}

async function mkdirRemote(): Promise<void> {
  try {
    const { value } = await ElMessageBox.prompt('输入新目录的名称', '新建目录', {
      confirmButtonText: '创建',
      cancelButtonText: '取消',
      inputPattern: /^[^/\\]+$/,
      inputErrorMessage: '目录名不能包含斜杠',
    });
    await sendMsg({ type: 'mkdir', path: joinPath(remotePath.value, value.trim()) });
  } catch {
    // 用户取消或输入不合法
  }
}

async function renameRemote(entry: SftpEntry): Promise<void> {
  try {
    const { value } = await ElMessageBox.prompt(`把「${entry.name}」重命名为`, '重命名', {
      confirmButtonText: '确定',
      cancelButtonText: '取消',
      inputValue: entry.name,
      inputPattern: /^[^/\\]+$/,
      inputErrorMessage: '名称不能包含斜杠',
    });
    const name = value.trim();
    if (name && name !== entry.name) {
      await sendMsg({
        type: 'rename',
        path: joinPath(remotePath.value, entry.name),
        to: joinPath(remotePath.value, name),
      });
    }
  } catch {
    // 用户取消或输入不合法
  }
}

async function deleteRemote(entry: SftpEntry): Promise<void> {
  const kind = entry.isDir ? '目录' : '文件';
  try {
    await ElMessageBox.confirm(
      `确定删除远端${kind}「${entry.name}」？${entry.isDir ? '目录里的内容会一并删除，' : ''}此操作无法撤销。`,
      '删除确认',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
    );
  } catch {
    return;
  }
  await sendMsg({ type: 'delete', path: joinPath(remotePath.value, entry.name) });
}

/* ---------------- 传输队列 ---------------- */
const transfers = ref<TransferItem[]>([]);
const localFiles = ref<File[]>([]);
const waiting: Array<() => Promise<void>> = [];
let pumping = false;

function pushTransfer(name: string, dir: TransferItem['dir'], size: number): TransferItem {
  // 必须是响应式对象：传输过程中会不断改它的进度和状态，普通对象改了界面不会跟着变
  const item = reactive<TransferItem>({
    id: nextTransferId++,
    name,
    dir,
    size,
    transferred: 0,
    status: 'queued',
    error: '',
    path: '',
  });
  transfers.value.push(item);
  if (transfers.value.length > 50) transfers.value.splice(0, transfers.value.length - 50);
  return item;
}

function enqueue(task: () => Promise<void>): void {
  waiting.push(task);
  void pump();
}

async function pump(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    while (waiting.length > 0) {
      const task = waiting.shift();
      // 每个任务自己负责把结果写进进度条
      if (task) await task().catch(() => undefined);
    }
  } finally {
    pumping = false;
  }
}

function isCanceled(err: unknown): boolean {
  return err === 'cancel' || err === 'close' || (err instanceof ApiError && err.code === 'canceled');
}

async function confirmLarge(name: string, size: number, action: string): Promise<boolean> {
  if (!settingsStore.settings?.confirmTransfer || size < LARGE_FILE_BYTES) return true;
  try {
    await ElMessageBox.confirm(`「${name}」有 ${formatSize(size)}，确定${action}吗？`, '大文件传输', {
      type: 'warning',
      confirmButtonText: `开始${action}`,
      cancelButtonText: '取消',
    });
    return true;
  } catch {
    return false;
  }
}

function fail(item: TransferItem, err: unknown): void {
  if (isCanceled(err)) {
    item.status = 'canceled';
  } else {
    item.status = 'error';
    item.error = err instanceof Error ? err.message : String(err);
  }
}

function downloadRemote(entry: SftpEntry): void {
  if (!handle.value) return;
  const item = pushTransfer(entry.name, 'download', entry.size);
  enqueue(async () => {
    item.status = 'running';
    try {
      if (!(await confirmLarge(entry.name, entry.size, '下载'))) {
        item.status = 'canceled';
        return;
      }
      const url = await sftpDownloadUrl(handle.value ?? '', joinPath(remotePath.value, entry.name));
      const bridge = window.ovnc;
      if (bridge) {
        // 桌面版：主进程把文件流式写到磁盘，这里只收进度
        const off = bridge.app.onDownloadProgress((progress) => {
          if (progress.url === url) item.transferred = progress.received;
        });
        try {
          const result = await bridge.app.download({
            url,
            defaultName: entry.name,
            directory: settingsStore.settings?.downloadDir || undefined,
          });
          if (result.ok) {
            item.status = 'done';
            item.transferred = entry.size;
            item.path = result.path ?? '';
          } else {
            fail(item, result.canceled ? 'cancel' : new Error(result.error || '下载失败'));
          }
        } finally {
          off();
        }
      } else {
        // Web 模式：带令牌取回整个文件（有进度、可取消），收完再交给浏览器保存
        const job = await sftpDownloadFile(handle.value ?? '', joinPath(remotePath.value, entry.name), (received) => {
          item.transferred = received;
        });
        item.cancel = job.cancel;
        const blob = await job.done;
        await saveBinaryFile(entry.name, blob);
        item.status = 'done';
        item.transferred = blob.size;
      }
    } catch (err) {
      fail(item, err);
    }
  });
}

function chooseLocal(): void {
  void pickFiles(true).then((files) => {
    localFiles.value = [...localFiles.value, ...files];
  });
}

/* ---------------- 拖拽上传 ---------------- */
const dragOver = ref(false);

function onDragOver(): void {
  if (handle.value) dragOver.value = true;
}

function onDragLeave(event: DragEvent): void {
  // 在抽屉里各个子元素之间移动时也会触发 dragleave：只有真的离开整个抽屉才收起提示
  const from = event.currentTarget;
  const to = event.relatedTarget;
  if (from instanceof Node && to instanceof Node && from.contains(to)) return;
  dragOver.value = false;
}

function onDrop(event: DragEvent): void {
  dragOver.value = false;
  if (!handle.value) {
    ElMessage.warning('请先连接 SSH，再把文件拖进来上传');
    return;
  }
  const transfer = event.dataTransfer;
  if (!transfer) return;
  const picked: File[] = [];
  let folders = 0;
  for (const item of Array.from(transfer.items ?? [])) {
    if (item.kind !== 'file') continue;
    // 整个文件夹现在传不了（需要递归上传）：明确告诉用户，而不是悄悄建一个同名空文件
    if (item.webkitGetAsEntry?.()?.isDirectory) {
      folders += 1;
      continue;
    }
    const file = item.getAsFile();
    if (file) picked.push(file);
  }
  const fresh = picked.filter(
    (file) => !localFiles.value.some((existing) => existing.name === file.name && existing.size === file.size),
  );
  localFiles.value = [...localFiles.value, ...fresh];
  if (folders > 0) ElMessage.warning(`暂不支持拖入整个文件夹，已忽略 ${folders} 个文件夹（请进入文件夹后选择文件）`);
  if (fresh.length > 0) ElMessage.success(`已加入 ${fresh.length} 个文件，点「全部上传」或单个「上传」开始传输`);
  else if (folders === 0 && picked.length > 0) ElMessage.info('这些文件已经在待上传列表里了');
}

function uploadLocal(file: File): void {
  if (!handle.value) return;
  const item = pushTransfer(file.name, 'upload', file.size);
  enqueue(async () => {
    item.status = 'running';
    try {
      if (!(await confirmLarge(file.name, file.size, '上传'))) {
        item.status = 'canceled';
        return;
      }
      const job = await sftpUploadFile(handle.value ?? '', joinPath(remotePath.value, file.name), file, (sent) => {
        item.transferred = sent;
      });
      item.cancel = () => job.cancel();
      await job.done;
      item.status = 'done';
      item.transferred = file.size;
      localFiles.value = localFiles.value.filter((f) => f !== file);
      void listRemote(remotePath.value);
    } catch (err) {
      fail(item, err);
    }
  });
}

function uploadAll(): void {
  for (const file of [...localFiles.value]) uploadLocal(file);
}

function clearFinished(): void {
  transfers.value = transfers.value.filter((t) => t.status === 'queued' || t.status === 'running');
}

function showInFolder(item: TransferItem): void {
  if (item.path) void window.ovnc?.app.showItemInFolder(item.path);
}

/* ---------------- 生命周期 ---------------- */
function close(): void {
  ui.sftpSessionId = null;
}

onMounted(async () => {
  const t = tab.value;
  if (!t) return;
  if (t.ssh) {
    form.host = t.ssh.host;
    form.port = t.ssh.port;
    form.username = t.ssh.user;
    form.keyPath = t.ssh.keyPath;
  }
  if (!t.ssh?.tunnel) {
    // 不经跳板机的主机：上次登录这台主机的文件传输时填的端口 / 账号 / 私钥路径还在
    const previous = t.connectionId === null || t.connectionId === undefined ? undefined : sftpLastLogins.get(t.connectionId);
    if (previous) Object.assign(form, previous);
  }
  // 之前为这条连接保存过 SSH 密码：自动带上
  const key = secretKey();
  if (key) {
    const saved = await secureGet(key);
    if (saved) form.password = saved;
  }
});

onUnmounted(() => {
  const h = handle.value;
  handle.value = null;
  ws?.close();
  ws = null;
  if (h) void sftpDisconnect(h).catch(() => undefined);
});
</script>

<template>
  <!-- keyboard-local：这个面板开着的时候键盘归应用（里面要输地址、账号），不往远程发。见 vnc/input.ts -->
  <div class="sftp-drawer keyboard-local" @dragover.prevent="onDragOver" @dragleave="onDragLeave" @drop.prevent="onDrop">
    <div v-if="dragOver" class="sftp-drop-hint">松手加入待上传列表（上传到当前远程目录）</div>
    <div class="sftp-head">
      <span class="strong">文件传输（SFTP）</span>
      <span v-if="tab" class="muted ellipsis">{{ tab.name }}</span>
      <el-tag v-if="handle" size="small" type="success">{{ form.username }}@{{ form.host }}</el-tag>
      <span class="grow" />
      <el-button v-if="handle" size="small" text @click="disconnect">断开</el-button>
      <el-button size="small" circle :icon="Back" title="关闭" @click="close" />
    </div>

    <!-- 未连接：SSH 登录 -->
    <div v-if="!handle" class="sftp-connect">
      <p class="muted" style="margin: 0 0 12px; font-size: 12px; line-height: 1.8">
        文件传输通过 SSH（SFTP）进行。连接配置了跳板机时，登录的是跳板机；否则登录远程主机本身。
        第一次连接会记住主机密钥，之后密钥若发生变化会拒绝连接。
      </p>
      <el-form label-width="88px" size="small" @submit.prevent="connectSftp">
        <el-form-item label="SSH 主机">
          <el-input v-model="form.host" placeholder="主机地址或域名" />
        </el-form-item>
        <el-form-item label="端口">
          <el-input-number v-model="form.port" :min="1" :max="65535" controls-position="right" style="width: 140px" />
        </el-form-item>
        <el-form-item label="用户名">
          <el-input v-model="form.username" placeholder="SSH 登录用户名" @keyup.enter="connectSftp" />
        </el-form-item>
        <el-form-item label="密码">
          <el-input
            v-model="form.password"
            type="password"
            show-password
            placeholder="SSH 密码（改用私钥时可留空）"
            @keyup.enter="connectSftp"
          />
        </el-form-item>
        <el-form-item label="私钥文件">
          <el-input v-model="form.keyPath" class="mono" placeholder="可选，本机私钥文件路径，例如 ~/.ssh/id_ed25519" />
        </el-form-item>
        <el-form-item v-if="form.keyPath" label="私钥口令">
          <el-input v-model="form.passphrase" type="password" show-password placeholder="私钥设置了口令时填写" />
        </el-form-item>
      </el-form>
      <el-alert v-if="connectError" type="error" :title="connectError" :closable="false" class="mt8" show-icon />
      <div class="row" style="justify-content: flex-end; margin-top: 12px">
        <el-checkbox v-if="secretKey()" v-model="form.remember">记住密码（存入系统密钥库）</el-checkbox>
        <el-button type="primary" :loading="connecting" @click="connectSftp">连接</el-button>
      </div>
    </div>

    <div v-else class="sftp-split">
      <!-- 本地栏：待上传 -->
      <div class="sftp-pane">
        <div class="sftp-pane-head">
          <span>本地（待上传）</span>
          <div class="row" style="gap: 4px">
            <el-button size="small" :icon="Plus" @click="chooseLocal">选择文件</el-button>
            <el-button size="small" type="primary" plain :icon="Upload" :disabled="localFiles.length === 0" @click="uploadAll">
              全部上传
            </el-button>
          </div>
        </div>
        <div class="sftp-list">
          <div v-if="localFiles.length === 0" class="sftp-empty">点「选择文件」，或把文件拖到这里，上传到当前远程目录</div>
          <div v-for="f in localFiles" :key="`${f.name}:${f.size}:${f.lastModified}`" class="sftp-row">
            <el-icon><Document /></el-icon>
            <span class="ellipsis grow">{{ f.name }}</span>
            <span class="size">{{ formatSize(f.size) }}</span>
            <el-button size="small" text type="primary" :icon="Upload" @click="uploadLocal(f)">上传</el-button>
          </div>
        </div>
      </div>

      <!-- 远程栏 -->
      <div class="sftp-pane">
        <div class="sftp-pane-head">
          <span>远程</span>
          <div class="row" style="gap: 4px">
            <el-button size="small" circle :icon="Back" :disabled="pathParts.length === 0" title="上级目录" @click="upRemote" />
            <el-button size="small" circle :icon="Refresh" title="刷新" @click="listRemote(remotePath)" />
            <el-button size="small" circle :icon="FolderAdd" title="新建目录" @click="mkdirRemote" />
          </div>
        </div>
        <div class="sftp-path">
          <el-icon><Folder /></el-icon>
          <span class="ellipsis mono">{{ remotePath }}</span>
        </div>
        <div v-loading="remoteLoading" class="sftp-list">
          <div v-if="!remoteLoading && remoteEntries.length === 0" class="sftp-empty">空目录</div>
          <div v-for="e in remoteEntries" :key="e.name" class="sftp-row" @dblclick="enterRemote(e)">
            <el-icon><Folder v-if="e.isDir" /><Document v-else /></el-icon>
            <span class="ellipsis grow" :title="e.name">{{ e.name }}</span>
            <span class="size">{{ e.isDir ? '目录' : formatSize(e.size) }}</span>
            <el-button v-if="!e.isDir" size="small" text :icon="Sort" title="下载" @click.stop="downloadRemote(e)" />
            <el-button size="small" text :icon="Edit" title="重命名" @click.stop="renameRemote(e)" />
            <el-button size="small" text type="danger" :icon="Delete" title="删除" @click.stop="deleteRemote(e)" />
          </div>
        </div>
      </div>
    </div>

    <!-- 传输队列 -->
    <div v-if="handle" class="transfer-panel">
      <div class="row" style="margin-bottom: 6px">
        <span class="strong" style="font-size: 12px">传输队列</span>
        <span class="muted" style="font-size: 11px">
          {{ transfers.some((t) => t.status === 'running' || t.status === 'queued') ? '传输中' : '空闲' }}
        </span>
        <span class="grow" />
        <el-button
          v-if="transfers.some((t) => t.status === 'done' || t.status === 'error' || t.status === 'canceled')"
          size="small"
          text
          @click="clearFinished"
        >
          清除已结束
        </el-button>
      </div>
      <div v-if="transfers.length === 0" class="muted" style="font-size: 12px">暂无传输任务</div>
      <div v-for="t in transfers" :key="t.id" style="margin-bottom: 8px">
        <div class="row" style="font-size: 12px">
          <el-icon :color="t.dir === 'upload' ? '#0284c7' : '#059669'"><Upload v-if="t.dir === 'upload'" /><Sort v-else /></el-icon>
          <span class="ellipsis grow" :title="t.status === 'error' ? t.error : t.name">
            {{ t.dir === 'upload' ? '↑' : '↓' }} {{ t.name }}
          </span>
          <span v-if="t.size > 0" class="muted mono">{{ formatSize(t.transferred) }} / {{ formatSize(t.size) }}</span>
          <el-tag size="small" :type="t.status === 'done' ? 'success' : t.status === 'error' ? 'danger' : 'info'">
            {{ t.status === 'queued' ? '等待' : t.status === 'running' ? '传输中' : t.status === 'done' ? '完成' : t.status === 'canceled' ? '已取消' : '失败' }}
          </el-tag>
          <el-button v-if="t.status === 'done' && t.dir === 'download' && isDesktop && t.path" size="small" text type="primary" @click="showInFolder(t)">
            打开位置
          </el-button>
          <el-button v-if="t.status === 'running' && t.cancel" size="small" text @click="t.cancel()">取消</el-button>
        </div>
        <el-progress
          v-if="t.size > 0 && t.status !== 'canceled'"
          :percentage="Math.min(100, Math.round((t.transferred / t.size) * 100))"
          :stroke-width="6"
          :show-text="false"
          :status="t.status === 'error' ? 'exception' : undefined"
          style="margin-top: 4px"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.sftp-drawer {
  position: absolute; top: 0; right: 0; bottom: 0;
  width: 680px; max-width: 92%;
  background: var(--ov-surface);
  border-left: 1px solid var(--ov-border);
  box-shadow: -12px 0 32px rgba(15, 23, 42, 0.10);
  z-index: 20;
  display: flex; flex-direction: column; gap: 10px;
  padding: 12px 14px;
}
.sftp-head { display: flex; align-items: center; gap: 8px; flex: none; }
.sftp-connect { flex: 1; overflow-y: auto; padding: 4px 8px; }
.sftp-path {
  display: flex; align-items: center; gap: 6px;
  padding: 6px 10px; font-size: 12px; color: var(--ov-muted);
  border-bottom: 1px solid #f1f5f9;
}
.sftp-empty { padding: 16px; text-align: center; font-size: 12px; color: var(--ov-muted); }
.sftp-drop-hint {
  position: absolute; inset: 6px; z-index: 5;
  display: flex; align-items: center; justify-content: center;
  background: rgba(2, 132, 199, 0.08);
  border: 2px dashed #0284c7;
  border-radius: 12px;
  color: #0369a1; font-size: 14px; font-weight: 600;
  pointer-events: none;
}
.ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
