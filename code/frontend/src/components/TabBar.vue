<script setup lang="ts">
/**
 * 标签栏：连接中心 / 分屏墙 / 设置三个固定入口，后面跟着打开的会话标签。
 * 会话标签带环境色条、状态灯、实时延迟；右键有菜单（复制会话 / 关闭其他 / 关闭右侧 / 存入连接库）；
 * 按住左右拖动可以排序（鼠标越过相邻标签就和它换位，松手即生效）。
 */
import { computed, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { Grid, Monitor, Setting, Star } from '@element-plus/icons-vue';
import { latencyMs, useSessionsStore, type SessionTab } from '@/stores/sessions';
import { useUiStore, ENV_CLASSES } from '@/stores/ui';

const sessionsStore = useSessionsStore();
const ui = useUiStore();

/**
 * 标签栏的顺序以 ui.sessionTabs 为准（拖动排序改的就是它）。
 * 不在这个列表里的普通会话（理论上不会有）排在后面，保证不会漏显示。
 */
const sessionTabs = computed<SessionTab[]>(() => {
  const listed = ui.sessionTabs.map((id) => sessionsStore.tabBySession(id)).filter((t): t is SessionTab => !!t && !t.wall);
  const seen = new Set(listed.map((t) => t.sessionId));
  return [...listed, ...sessionsStore.tabs.filter((t) => !t.wall && !seen.has(t.sessionId))];
});

function dotClass(tab: SessionTab): string {
  switch (tab.status) {
    case 'connected':
      return 'dot-on';
    case 'connecting':
    case 'reconnecting':
      return 'dot-warn';
    default:
      return 'dot-off';
  }
}

/** 延迟配色：100ms 内绿色、300ms 内琥珀、再高就是红色 */
function latencyClass(tab: SessionTab): string {
  const ms = latencyMs(tab.stats);
  return ms < 100 ? 'lat-good' : ms < 300 ? 'lat-mid' : 'lat-bad';
}

function isActive(tab: SessionTab): boolean {
  return ui.view === 'session' && ui.activeSessionId === tab.sessionId;
}

function activate(tab: SessionTab): void {
  ui.activateSession(tab.sessionId);
}

function close(tab: SessionTab): void {
  void sessionsStore.closeTab(tab.sessionId);
}

type TabCommand = 'duplicate' | 'closeOthers' | 'closeRight' | 'save';

async function onCommand(tab: SessionTab, command: TabCommand): Promise<void> {
  if (command === 'duplicate') {
    await sessionsStore.duplicateSession(tab.sessionId);
    return;
  }
  if (command === 'save') {
    await saveAdhoc(tab);
    return;
  }
  // 批量关闭不逐个弹小结，免得连着弹一串
  const index = sessionTabs.value.findIndex((t) => t.sessionId === tab.sessionId);
  if (index < 0) return;
  const victims =
    command === 'closeOthers'
      ? sessionTabs.value.filter((t) => t.sessionId !== tab.sessionId)
      : sessionTabs.value.slice(index + 1);
  for (const victim of victims) await sessionsStore.closeTab(victim.sessionId, false);
}

/** 快速直连的临时会话存进连接库并收藏；之后重连就能用上连接里保存的密码 */
async function saveAdhoc(tab: SessionTab): Promise<void> {
  try {
    const conn = await sessionsStore.saveAdhocSession(tab.sessionId, true);
    if (conn) ElMessage.success(`已存入连接库并收藏：${conn.name}`);
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '保存失败');
  }
}

/* ---------- 拖拽排序 ---------- */
const dragging = ref<string | null>(null);
const barRef = ref<HTMLElement | null>(null);

function onTabMouseDown(event: MouseEvent, tab: SessionTab): void {
  if (event.button !== 0) return;
  if (ui.sessionTabs.indexOf(tab.sessionId) < 0) return;
  // 点在关闭按钮 / 收藏星标上：那是点击，不是拖拽
  if ((event.target as HTMLElement | null)?.closest('.tab-close, .tab-star')) return;
  dragging.value = tab.sessionId;
}

function onBarMouseMove(event: MouseEvent): void {
  const dragged = dragging.value;
  if (dragged === null) return;
  // 标签元素上放不了自定义属性（el-dropdown 的触发器会盖掉 id）：按文档顺序和 sessionTabs 一一对应
  const under = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('.tab-session');
  if (!under || !barRef.value) return;
  // 鼠标越过一个标签就把被拖的那个挪到它的位置：每跨过一格换一次位，跟得上手的移动
  const target = sessionTabs.value[Array.from(barRef.value.querySelectorAll('.tab-session')).indexOf(under)]?.sessionId;
  if (!target || target === dragged) return;
  const order = ui.sessionTabs;
  const from = order.indexOf(dragged);
  const to = order.indexOf(target);
  if (from < 0 || to < 0) return;
  order.splice(from, 1);
  order.splice(to, 0, dragged);
  // 会话列表也排成同样的顺序，免得两边的顺序对不上
  sessionsStore.reorderTabs(order.slice());
}

function onBarMouseUp(): void {
  dragging.value = null;
}
</script>

<template>
  <div ref="barRef" class="tabbar" @mousemove="onBarMouseMove" @mouseup="onBarMouseUp" @mouseleave="onBarMouseUp">
    <div class="tab-item" :class="{ active: ui.view === 'connections' }" @click="ui.switchView('connections')">
      <el-icon><Monitor /></el-icon>
      <span>连接中心</span>
    </div>
    <div class="tab-item" :class="{ active: ui.view === 'wall' }" @click="ui.switchView('wall')">
      <el-icon><Grid /></el-icon>
      <span>分屏墙</span>
    </div>
    <div class="tab-item" :class="{ active: ui.view === 'settings' }" @click="ui.switchView('settings')">
      <el-icon><Setting /></el-icon>
      <span>设置</span>
    </div>

    <el-dropdown
      v-for="tab in sessionTabs"
      :key="tab.sessionId"
      trigger="contextmenu"
      @command="(command: TabCommand) => onCommand(tab, command)"
    >
      <div
        class="tab-item tab-session"
        :class="{ active: isActive(tab), dragging: dragging === tab.sessionId }"
        :title="`${tab.name} · ${tab.host}`"
        @click="activate(tab)"
        @mousedown="onTabMouseDown($event, tab)"
      >
        <span class="tab-env" :class="ENV_CLASSES[tab.env]" />
        <span class="tab-dot" :class="dotClass(tab)" />
        <span class="tab-title">{{ tab.name }}</span>
        <span
          v-if="tab.connectionId === null"
          class="tab-star"
          title="把这台主机存入连接库并收藏"
          @click.stop="saveAdhoc(tab)"
        >
          <el-icon><Star /></el-icon>
        </span>
        <span v-if="tab.status === 'connected'" class="tab-latency" :class="latencyClass(tab)">
          {{ latencyMs(tab.stats) }} ms
        </span>
        <span class="tab-close" title="断开并关闭" @click.stop="close(tab)">×</span>
      </div>
      <template #dropdown>
        <el-dropdown-menu>
          <el-dropdown-item command="duplicate">再开一个会话</el-dropdown-item>
          <el-dropdown-item v-if="tab.connectionId === null" command="save" divided>存入连接库并收藏</el-dropdown-item>
          <el-dropdown-item
            command="closeRight"
            divided
            :disabled="sessionTabs[sessionTabs.length - 1]?.sessionId === tab.sessionId"
          >
            关闭右侧标签
          </el-dropdown-item>
          <el-dropdown-item command="closeOthers" :disabled="sessionTabs.length <= 1">关闭其他标签</el-dropdown-item>
        </el-dropdown-menu>
      </template>
    </el-dropdown>
  </div>
</template>

<style scoped>
.tabbar :deep(.el-dropdown) {
  display: inline-flex;
  flex: none;
  max-width: 240px;
}
.tab-session {
  max-width: 240px;
  user-select: none;
  gap: 6px;
}
.tab-session.dragging {
  opacity: 0.75;
}
.tab-env {
  width: 3px;
  height: 15px;
  border-radius: 2px;
  flex: none;
  background: currentColor;
}
.tab-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tab-latency {
  font-size: 10.5px;
  font-weight: 650;
  padding: 0 5px;
  border-radius: 999px;
  flex: none;
}
.lat-good { background: #d1fae5; color: #047857; }
.lat-mid  { background: #fef3c7; color: #b45309; }
.lat-bad  { background: #ffe4e6; color: #be123c; }
.tab-star {
  display: inline-flex;
  align-items: center;
  flex: none;
  color: #cbd5e1;
  cursor: pointer;
}
.tab-star:hover {
  color: #f59e0b;
}
</style>
