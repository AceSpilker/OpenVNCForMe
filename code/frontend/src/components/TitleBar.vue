<script setup lang="ts">
import { ref } from 'vue';
import { ElMessage } from 'element-plus';
import { Aim, Bell, CloseBold, FullScreen, Minus, Promotion, Setting, VideoCamera } from '@element-plus/icons-vue';
import { useSessionsStore } from '@/stores/sessions';
import { useUiStore } from '@/stores/ui';

const sessionsStore = useSessionsStore();
const ui = useUiStore();
const bridge = typeof window !== 'undefined' ? window.ovnc : undefined;
const isDesktop = !!bridge;
// macOS 桌面版用系统自带的红绿灯按钮（主窗口 titleBarStyle: hiddenInset），这里不留自绘按钮
const isMacDesktop = isDesktop && bridge.app.platform === 'darwin';

const quickInput = ref('');
const quickLoading = ref(false);

function parseHostPort(raw: string): { host: string; port: number } | null {
  const s = raw.trim();
  if (!s) return null;
  // 支持 host:port / [ipv6]:port / host
  const m6 = /^\[(.+)\]:(\d+)$/.exec(s);
  if (m6) return { host: m6[1], port: Number(m6[2]) };
  const parts = s.split(':');
  if (parts.length === 2 && /^\d+$/.test(parts[1])) {
    return { host: parts[0], port: Number(parts[1]) };
  }
  if (parts.length === 1) return { host: parts[0], port: 5900 };
  return null;
}

async function quickConnect(): Promise<void> {
  const parsed = parseHostPort(quickInput.value);
  if (!parsed) {
    ElMessage.warning('请输入 地址:端口，例如 192.168.10.24:5900');
    return;
  }
  quickLoading.value = true;
  try {
    const tab = await sessionsStore.openAdhoc(parsed.host, parsed.port);
    if (tab) quickInput.value = '';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ElMessage.error(`快速直连失败：${message}`);
  } finally {
    quickLoading.value = false;
  }
}

function winAction(action: 'min' | 'max' | 'close'): void {
  const bridge = window.ovnc;
  if (!bridge) return;
  if (action === 'min') void bridge.app.minimize();
  if (action === 'max') void bridge.app.toggleMaximize();
  if (action === 'close') void bridge.app.close();
}
</script>

<template>
  <div class="titlebar" :class="{ 'mac-native': isMacDesktop }">
    <div class="brand">
      <span class="brand-logo" aria-hidden="true"></span>
      OpenVNCForMe
    </div>

    <div class="quick-connect">
      <el-input
        v-model="quickInput"
        placeholder="输入 IP:端口 快速直连，例如 192.168.10.24:5900"
        size="small"
        clearable
        :disabled="quickLoading"
        @keyup.enter="quickConnect"
      >
        <template #append>
          <el-button type="primary" size="small" :icon="Promotion" :loading="quickLoading" @click="quickConnect">
            闪电连接
          </el-button>
        </template>
      </el-input>
    </div>

    <div class="top-actions row">
      <el-tooltip content="局域网扫描" placement="bottom">
        <el-button circle size="small" :icon="Aim" @click="ui.openDialog('lanScan')" />
      </el-tooltip>
      <el-tooltip content="连接模板库" placement="bottom">
        <el-button circle size="small" :icon="Bell" @click="ui.openDialog('templates')" />
      </el-tooltip>
      <el-tooltip content="操作审计日志" placement="bottom">
        <el-button circle size="small" :icon="VideoCamera" @click="ui.openDialog('audit')" />
      </el-tooltip>
      <el-tooltip content="设置" placement="bottom">
        <el-button circle size="small" :icon="Setting" @click="ui.switchView('settings')" />
      </el-tooltip>
      <template v-if="isDesktop && !isMacDesktop">
        <el-divider direction="vertical" />
        <el-button circle size="small" :icon="Minus" title="最小化" @click="winAction('min')" />
        <el-button circle size="small" :icon="FullScreen" title="最大化 / 还原" @click="winAction('max')" />
        <el-button circle size="small" :icon="CloseBold" title="关闭" @click="winAction('close')" />
      </template>
    </div>
  </div>
</template>
