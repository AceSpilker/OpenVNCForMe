<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { Right } from '@element-plus/icons-vue';
import type { QualityLevel, Settings } from '@shared/protocol';
import { useSettingsStore } from '@/stores/settings';
import { useUiStore } from '@/stores/ui';

const settingsStore = useSettingsStore();
const ui = useUiStore();

const step = ref(0);
const draft = ref<{ accent: Settings['accent']; defaultQuality: QualityLevel; confirmConnect: boolean; autoLock: number }>({
  accent: 'sky',
  defaultQuality: 'auto',
  confirmConnect: true,
  autoLock: 0,
});

const visible = computed(() => !!settingsStore.settings && !settingsStore.settings.onboarded && ui.topDialog('password') === null);

const accentOptions: { value: Settings['accent']; label: string; color: string }[] = [
  { value: 'sky', label: '晴空青蓝', color: '#0284c7' },
  { value: 'emerald', label: '翡翠绿', color: '#059669' },
  { value: 'violet', label: '薰衣草紫', color: '#7c3aed' },
  { value: 'rose', label: '珊瑚红', color: '#e11d48' },
  { value: 'amber', label: '活力琥珀', color: '#d97706' },
];

// 选色后立刻预览：整套主题色变量跟着 <html data-accent> 走，选中项的高亮边框也会换成新挑的颜色
watch(
  () => draft.value.accent,
  (accent) => {
    document.documentElement.dataset.accent = accent;
  },
);

function next(): void {
  if (step.value === 0) {
    step.value = 1;
    return;
  }
  if (step.value === 1) {
    step.value = 2;
    return;
  }
  finish();
}

function finish(): void {
  settingsStore.update({
    accent: draft.value.accent,
    defaultQuality: draft.value.defaultQuality,
    confirmConnect: draft.value.confirmConnect,
    autoLock: draft.value.autoLock,
    onboarded: true,
  });
  ElMessage.success('初始设置完成，开始使用吧');
}
</script>

<template>
  <el-dialog
    :model-value="visible"
    title="欢迎使用 OpenVNCForMe"
    width="560px"
    :close-on-click-modal="false"
    :close-on-press-escape="false"
    :show-close="false"
  >
    <el-steps :active="step" align-center finish-status="success" style="margin-bottom: 18px">
      <el-step title="欢迎" />
      <el-step title="外观偏好" />
      <el-step title="会话偏好" />
    </el-steps>

    <div v-if="step === 0" style="text-align: center; padding: 6px 0 2px">
      <div class="brand-logo" style="margin: 0 auto 12px; width: 46px; height: 46px"></div>
      <p class="strong" style="font-size: 15px; margin: 0 0 8px">现代化 VNC 客户端 · 连接管理 / 分屏监控 / 安全传输</p>
      <p class="muted" style="margin: 0; line-height: 1.9">
        凭据保存在系统安全区（Keychain / DPAPI），永不入库。<br />
        支持 SSH 跳板隧道、TOFU 证书信任、剪贴板与 SFTP 文件传输。
      </p>
    </div>

    <div v-else-if="step === 1">
      <div class="row" style="margin-bottom: 10px">
        <span class="strong grow">主题色</span>
      </div>
      <div class="row" style="flex-wrap: wrap; gap: 10px">
        <div
          v-for="opt in accentOptions"
          :key="opt.value"
          class="row"
          style="cursor: pointer; padding: 6px 12px; border: 1px solid #e2e8f0; border-radius: 9px"
          :style="draft.accent === opt.value ? 'border-color: var(--ov-accent); background: var(--ov-accent-soft)' : ''"
          @click="draft.accent = opt.value"
        >
          <span class="dot" :style="{ background: opt.color, width: '12px', height: '12px' }" />
          <span>{{ opt.label }}</span>
        </div>
      </div>
    </div>

    <div v-else>
      <div class="row" style="margin-bottom: 12px">
        <span class="strong grow">默认画质</span>
        <el-select v-model="draft.defaultQuality" style="width: 200px" size="small">
          <el-option label="智能自适应" value="auto" />
          <el-option label="原画无损" value="lossless" />
          <el-option label="高清流畅" value="smooth" />
          <el-option label="极速省流" value="low" />
        </el-select>
      </div>
      <div class="row" style="margin-bottom: 12px">
        <span class="strong grow">连接生产环境前二次确认</span>
        <el-switch v-model="draft.confirmConnect" />
      </div>
      <div class="row">
        <span class="strong grow">空闲自动锁屏（分钟，0 不锁）</span>
        <el-input-number v-model="draft.autoLock" :min="0" :max="240" size="small" />
      </div>
    </div>

    <template #footer>
      <el-button v-if="step > 0" @click="step -= 1">上一步</el-button>
      <el-button type="primary" :icon="Right" @click="next">{{ step === 2 ? '完成' : '下一步' }}</el-button>
    </template>
  </el-dialog>
</template>
