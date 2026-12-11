<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { ElConfigProvider, ElMessage } from 'element-plus';
import zhCn from 'element-plus/es/locale/lang/zh-cn';
import { RefreshRight, Setting, Upload } from '@element-plus/icons-vue';
import { ensureBackend, retryBackend } from '@/api/transport';
import { getHealth, getSecurityState } from '@/api/rest';
import { useSettingsStore } from '@/stores/settings';
import { useConnectionsStore } from '@/stores/connections';
import { useSessionsStore, type SessionTab } from '@/stores/sessions';
import { useUiStore } from '@/stores/ui';
import { initSecureStoreInfo } from '@/services/secureStore';
import TitleBar from '@/components/TitleBar.vue';
import TabBar from '@/components/TabBar.vue';
import ConnectionsView from '@/components/ConnectionsView.vue';
import SettingsView from '@/components/SettingsView.vue';
import WallView from '@/components/WallView.vue';
import SessionView from '@/components/SessionView.vue';
import ConnectionDrawer from '@/components/ConnectionDrawer.vue';
import SftpDrawer from '@/components/SftpDrawer.vue';
import DialogHost from '@/components/DialogHost.vue';
import LockOverlay from '@/components/LockOverlay.vue';
import OnboardingWizard from '@/components/OnboardingWizard.vue';

const zhCnLocale = zhCn;
const settingsStore = useSettingsStore();
const connectionsStore = useConnectionsStore();
const sessionsStore = useSessionsStore();
const ui = useUiStore();

const bootStage = ref<'connecting' | 'loading' | 'ready'>('connecting');
const bootError = ref('');

const activeTab = computed<SessionTab | null>(() => {
  if (ui.view !== 'session' || ui.activeSessionId === null) return null;
  return sessionsStore.tabBySession(ui.activeSessionId) ?? null;
});

async function boot(): Promise<void> {
  bootStage.value = 'connecting';
  bootError.value = '';
  try {
    await ensureBackend();
    bootStage.value = 'loading';
    await getHealth();
    await settingsStore.load();
    await connectionsStore.load();
    connectionsStore.startProbing();
    await initSecureStoreInfo();
    try {
      const security = await getSecurityState();
      settingsStore.masterPasswordSet = security.masterPasswordSet;
    } catch {
      // 安全状态获取失败不阻断启动
    }
    bootStage.value = 'ready';
    window.__ovncReady = true;
  } catch (err) {
    bootError.value = err instanceof Error ? err.message : String(err);
  }
}

function retry(): void {
  void retryBackend().catch(() => undefined);
  void boot();
}

/* ---------- 空闲自动锁屏 ---------- */
let idleTimer: number | null = null;

function rearmIdleLock(): void {
  if (idleTimer !== null) window.clearTimeout(idleTimer);
  idleTimer = null;
  const s = settingsStore.settings;
  if (!s || s.autoLock <= 0 || !settingsStore.masterPasswordSet || ui.locked) return;
  idleTimer = window.setTimeout(() => {
    ui.locked = true;
  }, s.autoLock * 60 * 1000);
}

function onIdleActivity(): void {
  rearmIdleLock();
}

// 锁屏时间或主密码状态刚改完就按新值重新计时，不用等到下一次鼠标移动
watch(() => settingsStore.settings?.autoLock, rearmIdleLock);
watch(() => settingsStore.masterPasswordSet, rearmIdleLock);

/* ---------- 桌面壳（Electron）：关闭确认 / 托盘菜单 / 全屏状态 ---------- */
let detachDesktop: (() => void)[] = [];
let closeAskOpen = false;
let onWebFullscreen: (() => void) | null = null;

/**
 * 全屏状态以主进程为准：应用菜单的 F11 / ⌃⌘F、macOS 的绿色按钮、工具条上的按钮都能切换窗口全屏，
 * 主进程每次都广播过来（app:fullscreen-changed）。窗口全屏且停在会话上时进入沉浸全屏，界面上只留远程桌面。
 */
function initFullscreenState(): void {
  const bridge = window.ovnc;
  if (bridge) {
    detachDesktop.push(bridge.app.onFullscreen((on) => (ui.windowFullscreen = on)));
    void bridge.app.isFullscreen().then((on) => (ui.windowFullscreen = on));
    return;
  }
  // Web 模式没有主进程：用浏览器自己的全屏接口
  document.addEventListener('fullscreenchange', (onWebFullscreen = () => (ui.windowFullscreen = !!document.fullscreenElement)));
}

function initDesktopBridge(): void {
  const bridge = window.ovnc;
  initFullscreenState();
  if (!bridge) return;
  detachDesktop.push(
    bridge.app.onCloseRequested(() => {
      void handleCloseRequested();
    }),
    bridge.tray.onConnect((connectionId) => {
      const conn = connectionsStore.connections.find((c) => c.id === connectionId);
      if (conn) void sessionsStore.openConnection(conn);
    }),
    bridge.tray.onLock(lockNow),
  );
}

/** 关闭行为为「每次询问」：主进程把关闭请求交过来，由用户选择托盘 / 退出 / 取消 */
async function handleCloseRequested(): Promise<void> {
  if (closeAskOpen) return; // 弹窗还开着时不重复弹
  closeAskOpen = true;
  try {
    const choice = (await ui.openDialog('closeAsk')) as 'tray' | 'quit' | null;
    if (choice === 'tray' || choice === 'quit') await window.ovnc?.app.close(choice);
  } finally {
    closeAskOpen = false;
  }
}

/**
 * Cmd/Ctrl + K：从任何页面回到连接中心并聚焦搜索框。
 * 监听在捕获阶段：会话画布的键盘处理在目标阶段，会先把按键发往远程并拦掉冒泡。
 */
function onSearchHotkey(event: KeyboardEvent): void {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k') return;
  event.preventDefault();
  event.stopPropagation();
  if (ui.locked) return;
  ui.switchView('connections');
  // 等连接中心挂载完再聚焦
  window.setTimeout(() => {
    const input = Array.from(document.querySelectorAll<HTMLInputElement>('.toolbar .el-input__inner')).find(
      (el) => (el.placeholder ?? '').startsWith('搜索名称'),
    );
    input?.focus();
    input?.select();
  }, 60);
}

/** 托盘菜单的「锁定」：没有主密码就锁不回来，所以先提示去设置 */
function lockNow(): void {
  if (!settingsStore.masterPasswordSet) {
    ElMessage.warning('请先在「设置 → 安全」里设置主密码，再使用锁定');
    return;
  }
  ui.locked = true;
}

onMounted(() => {
  void boot();
  initDesktopBridge();
  window.addEventListener('mousemove', onIdleActivity, { passive: true });
  window.addEventListener('keydown', onSearchHotkey, true);
  // 键盘活动也记在捕获阶段：发给远程的按键在文档的捕获阶段就被拦下、不再往下传，冒泡阶段监听不到它
  window.addEventListener('keydown', onIdleActivity, { passive: true, capture: true });
  window.addEventListener('mousedown', onIdleActivity, { passive: true });
  rearmIdleLock();
});

onUnmounted(() => {
  for (const detach of detachDesktop) detach();
  detachDesktop = [];
  if (onWebFullscreen) document.removeEventListener('fullscreenchange', onWebFullscreen);
  connectionsStore.stopProbing();
  sessionsStore.stopAll();
  if (idleTimer !== null) window.clearTimeout(idleTimer);
  window.removeEventListener('mousemove', onIdleActivity);
  window.removeEventListener('keydown', onSearchHotkey, true);
  window.removeEventListener('keydown', onIdleActivity, true);
  window.removeEventListener('mousedown', onIdleActivity);
});
</script>

<template>
  <el-config-provider :locale="zhCnLocale">
    <div class="shell" :class="{ immersive: ui.immersive }">
      <!-- 沉浸全屏时标题栏和标签栏都收起：整屏只有远程桌面，切换会话用悬浮工具条上的「会话」菜单 -->
      <TitleBar v-if="!ui.immersive" />
      <TabBar v-if="!ui.immersive" />
      <div class="workspace">
        <ConnectionsView v-if="ui.view === 'connections'" />
        <WallView v-else-if="ui.view === 'wall'" />
        <SettingsView v-else-if="ui.view === 'settings'" />
        <template v-else-if="activeTab">
          <SessionView :key="activeTab.sessionId" :session-id="activeTab.sessionId" />
        </template>
        <div v-else class="empty-state" style="flex: 1; margin: 20px; align-self: center">
          <div class="big">没有激活的远程会话</div>
          <div>从连接中心选择一台主机开始连接</div>
          <el-button type="primary" plain style="margin-top: 12px" @click="ui.switchView('connections')">回到连接中心</el-button>
        </div>
        <SftpDrawer v-if="ui.sftpSessionId" />
      </div>
      <ConnectionDrawer v-if="ui.connectionDrawer" />
      <DialogHost />
      <LockOverlay v-if="ui.locked" @unlocked="rearmIdleLock" />
      <OnboardingWizard v-if="settingsStore.settings && !settingsStore.settings.onboarded && bootStage === 'ready'" />

      <!-- 启动 / 后端未就绪遮罩 -->
      <div v-if="bootStage !== 'ready'" class="boot-overlay">
        <div class="boot-card">
          <div class="brand-logo" aria-hidden="true"></div>
          <div class="boot-title">OpenVNCForMe</div>
          <template v-if="bootError">
            <div class="boot-desc" style="color: #e11d48">{{ bootError }}</div>
            <el-button type="primary" :icon="RefreshRight" class="mt14" @click="retry">重试</el-button>
          </template>
          <template v-else-if="bootStage === 'connecting'">
            <div class="boot-desc">正在启动本地服务…</div>
            <el-icon class="mt14 is-loading" :size="22"><Setting /></el-icon>
          </template>
          <template v-else>
            <div class="boot-desc">正在加载连接与设置…</div>
            <el-icon class="mt14 is-loading" :size="22"><Upload /></el-icon>
          </template>
        </div>
      </div>
    </div>
  </el-config-provider>
</template>
