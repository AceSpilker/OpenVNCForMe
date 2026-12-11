<script setup lang="ts">
import { computed, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import {
  CaretRight,
  Delete,
  DocumentCopy,
  Edit,
  FolderAdd,
  Grid,
  List,
  Plus,
  Refresh,
  Search,
  Star,
  StarFilled,
  Upload,
  Download,
  Collection,
} from '@element-plus/icons-vue';
import type { Connection, EnvType } from '@shared/protocol';
import { useConnectionsStore, type GroupTreeNode, type QuickView } from '@/stores/connections';
import { useSessionsStore } from '@/stores/sessions';
import { useUiStore, ENV_CLASSES, ENV_LABELS } from '@/stores/ui';

const store = useConnectionsStore();
const sessionsStore = useSessionsStore();
const ui = useUiStore();

const OS_THUMB: Record<Connection['os'], string> = {
  win: 'thumb-win',
  mac: 'thumb-mac',
  lin: 'thumb-lin',
  pi: 'thumb-pi',
  other: 'thumb-other',
};
const OS_ICON: Record<Connection['os'], string> = {
  win: 'Windows',
  mac: 'macOS',
  lin: 'Linux',
  pi: 'Raspberry Pi',
  other: 'VNC',
};

const quickViews: { key: QuickView; label: string; cls: string }[] = [
  { key: 'all', label: '全部主机', cls: 'p-sky' },
  { key: 'favorites', label: '常用收藏', cls: 'p-amber' },
  { key: 'online', label: '在线主机', cls: 'p-emerald' },
  { key: 'recent', label: '最近连接', cls: 'p-violet' },
  { key: 'offline', label: '离线主机', cls: 'p-gray' },
];

const envOptions: EnvType[] = ['prod', 'pre', 'test', 'home', 'office'];

const viewTitle = computed(() => {
  if (store.groupId !== null) return store.groupById(store.groupId)?.name ?? '分组';
  if (store.envFilter !== null) return ENV_LABELS[store.envFilter];
  if (store.tagFilter !== null) return `标签：${store.tagFilter}`;
  return quickViews.find((v) => v.key === store.quickView)?.label ?? '全部主机';
});

function pickQuickView(v: QuickView): void {
  store.quickView = v;
  store.groupId = null;
  store.envFilter = null;
  store.tagFilter = null;
}

function pickGroup(node: GroupTreeNode): void {
  store.groupId = node.id;
  store.quickView = 'all';
  store.envFilter = null;
  store.tagFilter = null;
}

/* ---------- 主机操作 ---------- */

async function connect(conn: Connection): Promise<void> {
  if (store.probeEnabled(conn) && !store.onlineOf(conn.id) && conn.mac) {
    ElMessage.info(`「${conn.name}」当前显示离线，仍将尝试连接；若失败可使用 WoL 唤醒`);
  }
  try {
    await sessionsStore.openConnection(conn);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ElMessage.error(`连接失败：${message}`);
  }
}

function wake(conn: Connection): void {
  ui.openDialog('wol', { mac: conn.mac, name: conn.name });
}

function toggleFavorite(conn: Connection): void {
  void store.toggleFavorite(conn.id);
}

function edit(conn: Connection): void {
  ui.connectionDrawer = { mode: 'edit', connectionId: conn.id };
}

async function remove(conn: Connection): Promise<void> {
  try {
    await ElMessageBox.confirm(`确定删除连接「${conn.name}」？保存在系统密钥库中的密码也会一并清理。`, '删除连接', {
      confirmButtonText: '删除',
      cancelButtonText: '取消',
      type: 'warning',
    });
  } catch {
    return;
  }
  try {
    await store.removeConnection(conn.id);
    ElMessage.success('已删除');
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '删除失败');
  }
}

function addToWall(conn: Connection): void {
  if (!ui.wallConnections.includes(conn.id)) ui.wallConnections.push(conn.id);
  ElMessage.success(`已加入分屏墙（${ui.wallConnections.length} 台）`);
}

/* ---------- 表格批量 ---------- */
const tableSelection = ref<Connection[]>([]);

function addSelectionToWall(): void {
  for (const c of tableSelection.value) {
    if (!ui.wallConnections.includes(c.id)) ui.wallConnections.push(c.id);
  }
  ElMessage.success(`已加入分屏墙（${ui.wallConnections.length} 台）`);
  ui.switchView('wall');
}

async function removeSelection(): Promise<void> {
  const n = tableSelection.value.length;
  if (n === 0) return;
  try {
    await ElMessageBox.confirm(`确定删除选中的 ${n} 个连接？`, '批量删除', { type: 'warning' });
  } catch {
    return;
  }
  for (const c of tableSelection.value) {
    await store.removeConnection(c.id).catch(() => undefined);
  }
  tableSelection.value = [];
  ElMessage.success('已删除');
}

/* ---------- 分组树操作 ---------- */
function newGroup(): void {
  ui.openDialog('group', {});
}
function editGroup(node: GroupTreeNode): void {
  ui.openDialog('group', { groupId: node.id });
}
async function removeGroup(node: GroupTreeNode): Promise<void> {
  try {
    await ElMessageBox.confirm(`删除分组「${node.label}」？组内连接将取消分组。`, '删除分组', { type: 'warning' });
  } catch {
    return;
  }
  await store.removeGroup(node.id);
}

function rttClass(c: Connection): string {
  const rtt = store.rttOf(c.id);
  if (!store.onlineOf(c.id)) return 'off';
  if (rtt !== null && rtt > 150) return 'warn';
  return '';
}

function rttText(c: Connection): string {
  // 分组把在线探测关了：显示「未探测」，不能让人误以为主机离线
  if (!store.probeEnabled(c)) return '未探测';
  if (!store.onlineOf(c.id)) return '离线';
  const rtt = store.rttOf(c.id);
  return rtt !== null ? `${rtt} ms` : '在线';
}

function badgeList(c: Connection): { text: string; cls: string }[] {
  const list: { text: string; cls: string }[] = [];
  if (c.sshTunnel) list.push({ text: 'SSH 跳板', cls: 'ssh' });
  if (c.auth !== 'auto' && c.auth !== 'none') list.push({ text: c.auth.toUpperCase(), cls: '' });
  if (c.encoding !== 'auto') list.push({ text: c.encoding.toUpperCase(), cls: '' });
  if (c.mac) list.push({ text: 'WoL', cls: '' });
  for (const t of c.tags.slice(0, 2)) list.push({ text: t, cls: '' });
  return list;
}
</script>

<template>
  <div class="sidebar">
    <div>
      <div class="nav-title">快捷视图</div>
      <div
        v-for="v in quickViews"
        :key="v.key"
        class="nav-item"
        :class="{ active: store.quickView === v.key && store.groupId === null && store.envFilter === null && store.tagFilter === null }"
        @click="pickQuickView(v.key)"
      >
        <span>{{ v.label }}</span>
        <span class="nav-pill" :class="v.cls">{{ store.countOf(v.key) }}</span>
      </div>
    </div>

    <div>
      <div class="row" style="padding: 0 8px 4px">
        <span class="nav-title grow" style="padding: 0">分组目录</span>
        <el-button size="small" text circle :icon="FolderAdd" title="新建分组" @click="newGroup" />
      </div>
      <el-tree
        v-if="store.groupTree.length > 0"
        :data="store.groupTree"
        node-key="id"
        :expand-on-click-node="false"
        :props="{ label: 'label', children: 'children' }"
        default-expand-all
      >
        <template #default="{ data }">
          <div class="row" style="width: 100%; min-width: 0" @click="pickGroup(data)">
            <span class="dot" :style="{ background: data.color }" />
            <span class="grow" style="font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{{ data.label }}</span>
            <el-dropdown trigger="click" @command="(cmd: string) => (cmd === 'edit' ? editGroup(data) : removeGroup(data))">
              <span class="tab-close" @click.stop>…</span>
              <template #dropdown>
                <el-dropdown-item command="edit">重命名 / 改色</el-dropdown-item>
                <el-dropdown-item command="delete">删除分组</el-dropdown-item>
              </template>
            </el-dropdown>
          </div>
        </template>
      </el-tree>
      <div v-else class="muted" style="font-size: 12px; padding: 4px 10px">暂无分组，点击右上角新建</div>
    </div>

    <div>
      <div class="nav-title">环境标签</div>
      <div class="row" style="flex-wrap: wrap; gap: 6px; padding: 0 8px">
        <el-tag
          v-for="env in envOptions"
          :key="env"
          size="small"
          :effect="store.envFilter === env ? 'dark' : 'plain'"
          style="cursor: pointer"
          @click="store.envFilter = store.envFilter === env ? null : env"
        >
          {{ ENV_LABELS[env] }}
        </el-tag>
      </div>
    </div>

    <div v-if="store.allTags.length > 0">
      <div class="nav-title">自定义标签</div>
      <div class="row" style="flex-wrap: wrap; gap: 6px; padding: 0 8px">
        <el-tag
          v-for="t in store.allTags"
          :key="t"
          size="small"
          type="info"
          :effect="store.tagFilter === t ? 'dark' : 'plain'"
          style="cursor: pointer"
          @click="store.tagFilter = store.tagFilter === t ? null : t"
        >
          {{ t }}
        </el-tag>
      </div>
    </div>
  </div>

  <div class="center-main">
    <div class="toolbar">
      <div class="toolbar-left">
        <h2>{{ viewTitle }}</h2>
        <span class="muted">共 {{ store.filtered.length }} 台</span>
        <el-input v-model="store.search" placeholder="搜索名称 / IP / 标签 / 备注（Ctrl/Cmd+K）" size="small" clearable style="width: 260px" :prefix-icon="Search" />
      </div>
      <div class="toolbar-right">
        <el-button-group>
          <el-button size="small" :type="store.viewMode === 'card' ? 'primary' : ''" :icon="Grid" @click="store.viewMode = 'card'" />
          <el-button size="small" :type="store.viewMode === 'table' ? 'primary' : ''" :icon="List" @click="store.viewMode = 'table'" />
        </el-button-group>
        <el-button size="small" :icon="Refresh" circle :loading="store.probing" title="立即探测在线状态" @click="store.probeOnce()" />
        <el-button size="small" :icon="Upload" @click="ui.openDialog('import')">导入</el-button>
        <el-button size="small" :icon="Download" @click="ui.openDialog('export')">导出</el-button>
        <el-button size="small" :icon="Collection" @click="ui.openDialog('templates')">模板库</el-button>
        <el-button size="small" type="primary" :icon="Plus" @click="ui.connectionDrawer = { mode: 'create', connectionId: null }">新建连接</el-button>
      </div>
    </div>

    <!-- 表格视图批量操作 -->
    <div v-if="store.viewMode === 'table' && tableSelection.length > 0" class="row mt8" style="margin-bottom: 10px">
      <el-button size="small" type="primary" :icon="Grid" @click="addSelectionToWall">加入分屏墙</el-button>
      <el-button size="small" :icon="Download" @click="ui.openDialog('export')">导出</el-button>
      <el-button size="small" type="danger" plain :icon="Delete" @click="removeSelection">删除</el-button>
    </div>

    <!-- 卡片视图 -->
    <div v-if="store.viewMode === 'card'" class="host-grid">
      <div v-for="c in store.filtered" :key="c.id" class="host-card">
        <div class="host-thumb" :class="OS_THUMB[c.os]" @click="connect(c)">
          <div class="thumb-top">
            <span class="env-tag" :class="ENV_CLASSES[c.env]">{{ ENV_LABELS[c.env] }}</span>
            <span class="rtt-tag" :class="rttClass(c)">
              <i class="dot" :class="store.onlineOf(c.id) ? 'dot-on' : 'dot-off'" />
              {{ rttText(c) }}
            </span>
          </div>
          <div class="row" style="background: rgba(255,255,255,.78); border-radius: 7px; padding: 5px 9px; font-size: 11px; color: #475569; justify-content: space-between">
            <span>{{ OS_ICON[c.os] }}</span>
            <span class="mono">{{ c.host }}:{{ c.port }}</span>
          </div>
        </div>
        <div class="host-body">
          <div class="row" style="margin-bottom: 3px">
            <span class="host-name grow">{{ c.name }}</span>
            <el-icon style="cursor: pointer" :color="c.favorite ? '#f59e0b' : '#cbd5e1'" @click="toggleFavorite(c)">
              <StarFilled v-if="c.favorite" />
              <Star v-else />
            </el-icon>
          </div>
          <div class="host-addr">
            {{ c.host }}:{{ c.port }}<template v-if="c.sshTunnel"> · 经 {{ c.sshHost }}</template>
          </div>
          <div class="host-foot">
            <div class="host-badges">
              <span v-for="(b, i) in badgeList(c)" :key="i" class="mini-badge" :class="b.cls">{{ b.text }}</span>
            </div>
            <div class="row" style="gap: 4px">
              <el-dropdown trigger="click" style="margin-right: 2px">
                <el-button size="small" text :icon="DocumentCopy" title="更多操作" />
                <template #dropdown>
                  <el-dropdown-item :icon="Edit" @click="edit(c)">编辑连接</el-dropdown-item>
                  <el-dropdown-item :icon="Grid" @click="addToWall(c)">加入分屏墙</el-dropdown-item>
                  <el-dropdown-item v-if="!store.onlineOf(c.id) && c.mac" :icon="CaretRight" @click="wake(c)">WoL 唤醒</el-dropdown-item>
                  <el-dropdown-item :icon="Delete" divided @click="remove(c)">删除</el-dropdown-item>
                </template>
              </el-dropdown>
              <el-button
                v-if="!store.onlineOf(c.id) && c.mac"
                size="small"
                color="#fef3c7"
                style="color: #b45309; font-weight: 650"
                @click="wake(c)"
              >唤醒</el-button>
              <el-button size="small" type="primary" plain class="strong" @click="connect(c)">连接</el-button>
            </div>
          </div>
        </div>
      </div>

      <div v-if="store.filtered.length === 0" class="empty-state" style="grid-column: 1 / -1">
        <div class="big">还没有匹配的主机</div>
        <div>点击右上角「新建连接」，或通过局域网扫描自动发现</div>
        <el-button type="primary" class="mt14" :icon="Plus" @click="ui.connectionDrawer = { mode: 'create', connectionId: null }">新建连接</el-button>
      </div>
    </div>

    <!-- 表格视图 -->
    <el-table
      v-else
      :data="store.filtered"
      size="small"
      style="width: 100%"
      @selection-change="(rows: Connection[]) => (tableSelection = rows)"
    >
      <el-table-column type="selection" width="42" />
      <el-table-column label="状态" width="90">
        <template #default="{ row }">
          <span class="rtt-tag" :class="rttClass(row as Connection)" style="background: transparent">
            <i class="dot" :class="store.onlineOf(row.id) ? 'dot-on' : 'dot-off'" />
            {{ rttText(row as Connection) }}
          </span>
        </template>
      </el-table-column>
      <el-table-column prop="name" label="名称" min-width="170" show-overflow-tooltip>
        <template #default="{ row }">
          <span class="strong">{{ row.name }}</span>
        </template>
      </el-table-column>
      <el-table-column label="地址" min-width="150" class-name="mono">
        <template #default="{ row }">{{ row.host }}:{{ row.port }}</template>
      </el-table-column>
      <el-table-column label="环境" width="90">
        <template #default="{ row }">
          <el-tag size="small" :class="ENV_CLASSES[(row as Connection).env]" effect="plain">{{ ENV_LABELS[(row as Connection).env] }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="标记" min-width="150">
        <template #default="{ row }">
          <span v-for="(b, i) in badgeList(row as Connection)" :key="i" class="mini-badge" :class="b.cls" style="margin-right: 4px">{{ b.text }}</span>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="210" fixed="right">
        <template #default="{ row }">
          <el-button size="small" type="primary" plain @click="connect(row as Connection)">连接</el-button>
          <el-button size="small" @click="edit(row as Connection)">编辑</el-button>
          <el-button size="small" text type="danger" @click="remove(row as Connection)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>

    <div v-if="store.viewMode === 'table' && store.filtered.length === 0" class="empty-state">
      <div class="big">还没有匹配的主机</div>
      <div>点击右上角「新建连接」开始使用</div>
    </div>
  </div>
</template>
