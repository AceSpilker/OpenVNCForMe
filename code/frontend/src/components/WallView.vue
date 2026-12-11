<script setup lang="ts">
/**
 * 分屏监控墙：1×2 / 2×2 / 3×3 网格，每格是一条低画质低帧率的真实会话。
 * 点击格子进入完整会话视图。
 *
 * 每台选中的主机在墙上始终占一个格子，按状态显示：正在连接 / 画面 / 连接失败（写明原因）/
 * 已停止 / 已在独立标签中打开。这样「要密码」「连不上」的主机不会悄无声息地消失。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { Grid, Key, Link, Loading, Monitor, Plus, Refresh, Setting, VideoPlay, Warning } from '@element-plus/icons-vue';
import type { Connection } from '@shared/protocol';
import { ApiError } from '@/api/rest';
import { useConnectionsStore } from '@/stores/connections';
import { formatRate, latencyMs, sessionErrorTitle, useSessionsStore, type SessionTab } from '@/stores/sessions';
import { useSettingsStore } from '@/stores/settings';
import { useUiStore } from '@/stores/ui';
import WallTileCanvas from './WallTileCanvas.vue';

const connectionsStore = useConnectionsStore();
const sessionsStore = useSessionsStore();
const settingsStore = useSettingsStore();
const ui = useUiStore();

const layouts = [
  { key: '1x2', label: '1×2', count: 2 },
  { key: '2x2', label: '2×2', count: 4 },
  { key: '3x3', label: '3×3', count: 9 },
] as const;

const layoutCount = computed(() => layouts.find((l) => l.key === ui.wallLayout)?.count ?? 4);

/** 当前布局里放得下的主机（多选的留在列表里，换更大的布局才会显示） */
const activeConns = computed<Connection[]>(() =>
  ui.wallConnections
    .map((id) => connectionsStore.connectionById(id))
    .filter((c): c is Connection => !!c)
    .slice(0, layoutCount.value),
);
const hiddenCount = computed(() =>
  Math.max(0, ui.wallConnections.filter((id) => connectionsStore.connectionById(id)).length - layoutCount.value),
);

/** 没能连上的主机：连接 id → 原因。只放在本视图里，离开再进来会重试 */
interface WallFailure {
  code: string;
  message: string;
  /** 证书策略是「严格拒绝」时的拒绝：后端不会因为点了「信任」就放行，只能看原因 */
  strict?: boolean;
}
const failures = reactive(new Map<number, WallFailure>());

/** 把一次连接失败的原因记成格子里的提示 */
function failureOf(err: unknown): WallFailure {
  if (!(err instanceof ApiError)) return { code: 'internal', message: err instanceof Error ? err.message : String(err) };
  if (err.code === 'untrusted_cert' && err.extra['strict'] === true) {
    return {
      code: err.code,
      strict: true,
      message: `证书策略是「严格拒绝」，只接受系统信任的证书链签发的证书；这张证书没有通过校验，已拒绝连接。${err.str('detail') ? `校验结果：${err.str('detail')}` : ''}`,
    };
  }
  return { code: err.code, message: err.message };
}
/** 正在建立会话的主机：连接 id → 格子里显示的进度文字 */
const pending = reactive(new Map<number, string>());
/** 用户已当面确认过的生产环境主机：这次在墙上不再反复问（移出分屏墙后重新算） */
const confirmed = reactive(new Set<number>());

type WallSlot =
  | { kind: 'session'; key: string; tab: SessionTab; connection: Connection }
  | { kind: 'failed'; key: string; connection: Connection; failure: WallFailure }
  | { kind: 'opened'; key: string; connection: Connection; tab: SessionTab }
  | { kind: 'idle'; key: string; connection: Connection };

const slots = computed<WallSlot[]>(() => {
  const out: WallSlot[] = [];
  for (const c of activeConns.value) {
    const wallTab = sessionsStore.wallTabByConnection(c.id);
    if (wallTab) {
      out.push({ kind: 'session', key: `s-${c.id}`, tab: wallTab, connection: c });
      continue;
    }
    const failure = failures.get(c.id);
    if (failure) {
      out.push({ kind: 'failed', key: `f-${c.id}`, connection: c, failure });
      continue;
    }
    // 同一台主机已经在独立标签里开着：不再开第二路（有些 VNC 服务端只允许一个观看者，新连接会把原来的挤掉）
    const opened = sessionsStore.tabByConnection(c.id);
    if (opened) {
      out.push({ kind: 'opened', key: `o-${c.id}`, connection: c, tab: opened });
      continue;
    }
    out.push({ kind: 'idle', key: `i-${c.id}`, connection: c });
  }
  return out;
});

const emptySlots = computed(() => Math.max(0, layoutCount.value - slots.value.length));

/**
 * 在墙上启动一台主机。interactive=false 时不弹任何窗口，失败原因记到格子里；
 * interactive=true 时走和连接中心一样的流程（密码 / 证书 / 带建议的错误详情）。
 * 返回 null 表示没连上，undefined 表示这台本来就有会话、无需启动。
 */
async function startOne(c: Connection, interactive = false): Promise<SessionTab | null | undefined> {
  if (sessionsStore.wallTabByConnection(c.id) || sessionsStore.tabByConnection(c.id)) return undefined;
  failures.delete(c.id);
  // 「连接生产环境前二次确认」在分屏墙上同样算数：不声不响地去连生产主机不行。
  // 格子里给出「确认并连接」，等用户当面点；确认过之后，这次在墙上就不再反复问
  if (!interactive && !confirmed.has(c.id) && settingsStore.settings?.confirmConnect && c.env === 'prod') {
    failures.set(c.id, { code: 'prod_confirm', message: '生产环境主机：连接前需要你确认，分屏墙不会自动去连' });
    return null;
  }
  // 走交互流程时其实是在等人输密码 / 确认证书，格子里的文字照实说
  pending.set(c.id, interactive ? '等待完成验证…' : '正在连接…');
  // 用户在弹窗里放弃时，把当时的原因继续写在格子里（要密码 / 连不上），不让它变成一句笼统的「未连接」
  const keepReason = (err: ApiError): void => {
    failures.set(c.id, failureOf(err));
  };
  try {
    return await sessionsStore.openWithInteractions(
      c,
      null,
      interactive ? { quality: 'low', wall: true, onDismiss: keepReason } : { quality: 'low', wall: true, interactive: false },
    );
  } catch (err) {
    failures.set(c.id, failureOf(err));
    return null;
  } finally {
    pending.delete(c.id);
  }
}

/** 把当前布局里还没会话的主机都连上；有连不上的统一提示一次，原因看格子 */
async function startMissing(): Promise<void> {
  const results = await Promise.allSettled(activeConns.value.map((c) => startOne(c)));
  const failed = results.filter((r) => r.status === 'fulfilled' && r.value === null).length;
  if (failed > 0) ElMessage.warning(`${failed} 台主机没能连上，原因见分屏格里的提示`);
}

async function startOneQuietly(c: Connection): Promise<void> {
  await startOne(c);
}

async function reconnectAll(): Promise<void> {
  for (const t of [...sessionsStore.wallTabs()]) await sessionsStore.closeTab(t.sessionId, false);
  failures.clear();
  await startMissing();
}

async function stopAll(): Promise<void> {
  await Promise.all([...sessionsStore.wallTabs()].map((t) => sessionsStore.closeTab(t.sessionId, false)));
}

/** 分屏墙里这台主机的「重连」：先关掉旧的会话记录，再重新启动 */
async function retryTab(tab: SessionTab, connection: Connection): Promise<void> {
  await sessionsStore.closeTab(tab.sessionId, false);
  await startOneQuietly(connection);
}

/** 处理连不上的主机：走完整交互流程（含生产环境确认），连上后格子恢复成画面 */
async function resolveFailure(c: Connection): Promise<void> {
  const tab = await startOne(c, true);
  if (tab) {
    confirmed.add(c.id);
    return;
  }
  // 用户在确认框里点了取消：格子继续标成「待确认」，而不是变成一句笼统的「未连接」
  if (!failures.has(c.id) && settingsStore.settings?.confirmConnect && c.env === 'prod' && !sessionsStore.wallTabByConnection(c.id)) {
    failures.set(c.id, { code: 'prod_confirm', message: '生产环境主机：连接前需要你确认，分屏墙不会自动去连' });
  }
}

function resolveLabel(failure: WallFailure): string {
  const code = failure.code;
  if (code === 'password_required' || code === 'auth_failed' || code === 'ssh_auth') return '输入密码';
  if (code === 'cert_changed' || (code === 'untrusted_cert' && !failure.strict)) return '确认证书';
  if (code === 'prod_confirm') return '确认并连接';
  return '查看详情';
}

function removeFromWall(connectionId: number): void {
  confirmed.delete(connectionId);
  const t = sessionsStore.wallTabByConnection(connectionId);
  if (t) void sessionsStore.closeTab(t.sessionId, false);
  failures.delete(connectionId);
  pending.delete(connectionId);
  ui.wallConnections = ui.wallConnections.filter((id) => id !== connectionId);
}

/** 点击画面格子：从墙上取下，进入完整会话 */
function openFull(tab: SessionTab): void {
  sessionsStore.promoteFromWall(tab.sessionId);
}

function pickLayout(key: '1x2' | '2x2' | '3x3'): void {
  ui.wallLayout = key;
}

const starting = ref(false);

onMounted(async () => {
  if (activeConns.value.length === 0) {
    ElMessage.warning('请先在连接中心选择主机加入分屏墙（卡片菜单 → 加入分屏墙）');
    return;
  }
  starting.value = true;
  try {
    await startMissing();
  } finally {
    starting.value = false;
  }
});

// 换了更大的布局：新露出来的主机也要连上
watch(
  () => ui.wallLayout,
  () => {
    void startMissing();
  },
);
</script>

<template>
  <div class="wall-view">
    <div class="toolbar" style="margin-bottom: 0">
      <div class="toolbar-left">
        <h2>分屏监控墙</h2>
        <span class="muted">低画质 · {{ settingsStore.settings?.wallFps ?? 8 }} FPS 省带宽模式</span>
        <el-button-group>
          <el-button
            v-for="l in layouts"
            :key="l.key"
            size="small"
            :type="ui.wallLayout === l.key ? 'primary' : ''"
            @click="pickLayout(l.key)"
          >{{ l.label }}</el-button>
        </el-button-group>
        <span v-if="hiddenCount > 0" class="muted">还有 {{ hiddenCount }} 台没显示，换更大的布局</span>
      </div>
      <div class="toolbar-right">
        <el-button size="small" :icon="Setting" @click="ui.switchView('connections')">去选择主机</el-button>
        <el-button size="small" :icon="Refresh" :loading="starting" @click="reconnectAll">重新连接全部</el-button>
        <el-button size="small" type="danger" plain :disabled="sessionsStore.wallTabs().length === 0" @click="stopAll">停止全部</el-button>
      </div>
    </div>

    <div class="wall-grid" :class="`wall-${ui.wallLayout}`">
      <template v-for="slot in slots" :key="slot.key">
        <!-- 有会话的格子：画面 / 正在连接 / 已断开 -->
        <div v-if="slot.kind === 'session'" class="wall-tile" @click="openFull(slot.tab)">
          <div class="wall-tile-head">
            <span class="row" style="gap: 6px">
              <span class="dot" :class="slot.tab.status === 'connected' ? 'dot-on' : slot.tab.status === 'reconnecting' ? 'dot-warn' : 'dot-off'" />
              {{ slot.connection.name }}
            </span>
            <span class="row" style="gap: 4px">
              <span v-if="slot.tab.status === 'connected'" class="muted mono" style="font-size: 11px">{{ slot.tab.stats.frontFps }} fps · {{ latencyMs(slot.tab.stats) }} ms</span>
              <span v-else class="muted mono" style="font-size: 11px">未连接</span>
              <el-button size="small" text circle :icon="Monitor" title="放大接管" @click.stop="openFull(slot.tab)" />
              <el-button size="small" text circle type="danger" title="移出分屏墙" @click.stop="removeFromWall(slot.connection.id)">×</el-button>
            </span>
          </div>
          <div class="wall-tile-body">
            <template v-if="slot.tab.status === 'connected' && sessionsStore.runtimeOf(slot.tab.sessionId)">
              <!-- 画布由 WallTileCanvas 挂载 -->
              <WallTileCanvas :session-id="slot.tab.sessionId" />
            </template>
            <template v-else-if="slot.tab.status === 'closed'">
              <div class="wall-state-title">连接已断开</div>
              <div v-if="slot.tab.statusText" class="wall-state-text">{{ slot.tab.statusText }}</div>
              <el-button size="small" type="primary" plain :icon="Refresh" @click.stop="retryTab(slot.tab, slot.connection)">重连</el-button>
            </template>
            <template v-else>
              <el-icon class="is-loading" :size="22"><Loading /></el-icon>
              <div>{{ slot.tab.status === 'connecting' ? '正在连接…' : '重连中…' }}</div>
              <div v-if="slot.tab.statusText" class="wall-state-text">{{ slot.tab.statusText }}</div>
            </template>
          </div>
        </div>

        <!-- 连不上的格子：写明原因，给出对应的处理入口 -->
        <div v-else-if="slot.kind === 'failed'" class="wall-tile wall-tile-static">
          <div class="wall-tile-head">
            <span class="row" style="gap: 6px">
              <span class="dot dot-off" />
              {{ slot.connection.name }}
            </span>
            <el-button size="small" text circle type="danger" title="移出分屏墙" @click.stop="removeFromWall(slot.connection.id)">×</el-button>
          </div>
          <div class="wall-tile-body wall-tile-state">
            <div class="wall-state-title is-error">
              <el-icon :size="18"><Warning /></el-icon>
              {{ slot.failure.strict ? '证书未被信任' : sessionErrorTitle(slot.failure.code) }}
            </div>
            <div class="wall-state-text">{{ slot.failure.message }}</div>
            <div class="row" style="gap: 8px; margin-top: 10px">
              <el-button size="small" type="primary" :icon="Key" @click.stop="resolveFailure(slot.connection)">
                {{ resolveLabel(slot.failure) }}
              </el-button>
              <el-button size="small" :icon="Refresh" @click.stop="startOneQuietly(slot.connection)">重试</el-button>
            </div>
          </div>
        </div>

        <!-- 这台主机已在独立标签里打开：墙上不再开第二路 -->
        <div v-else-if="slot.kind === 'opened'" class="wall-tile wall-tile-static">
          <div class="wall-tile-head">
            <span class="row" style="gap: 6px">
              <span class="dot" :class="slot.tab.status === 'connected' ? 'dot-on' : 'dot-warn'" />
              {{ slot.connection.name }}
            </span>
            <el-button size="small" text circle type="danger" title="移出分屏墙" @click.stop="removeFromWall(slot.connection.id)">×</el-button>
          </div>
          <div class="wall-tile-body wall-tile-state">
            <div class="wall-state-title">已在独立标签中打开</div>
            <div class="wall-state-text">分屏墙不会对同一台主机再开第二路连接，以免把正在用的会话挤掉</div>
            <el-button size="small" type="primary" plain :icon="Link" style="margin-top: 10px" @click.stop="ui.activateSession(slot.tab.sessionId)">
              切到这个标签
            </el-button>
          </div>
        </div>

        <!-- 选进了墙但还没连（刚加进来 / 已停止） -->
        <div v-else-if="slot.kind === 'idle'" class="wall-tile wall-tile-static">
          <div class="wall-tile-head">
            <span class="row" style="gap: 6px">
              <span class="dot dot-off" />
              {{ slot.connection.name }}
            </span>
            <el-button size="small" text circle type="danger" title="移出分屏墙" @click.stop="removeFromWall(slot.connection.id)">×</el-button>
          </div>
          <div class="wall-tile-body wall-tile-state">
            <template v-if="pending.has(slot.connection.id)">
              <el-icon class="is-loading" :size="22"><Loading /></el-icon>
              <div>{{ pending.get(slot.connection.id) }}</div>
            </template>
            <template v-else>
              <div class="wall-state-title">未连接</div>
              <el-button size="small" type="primary" plain :icon="VideoPlay" @click.stop="resolveFailure(slot.connection)">连接</el-button>
            </template>
          </div>
        </div>
      </template>

      <div
        v-for="n in emptySlots"
        :key="`empty-${n}`"
        class="wall-tile wall-tile-static wall-tile-empty"
        @click.stop
      >
        <div class="wall-tile-body wall-tile-state">
          <el-icon :size="26"><Grid /></el-icon>
          <div class="muted">空槽位</div>
          <el-button size="small" text type="primary" :icon="Plus" @click.stop="ui.switchView('connections')">选择主机</el-button>
        </div>
      </div>
    </div>
  </div>
</template>
