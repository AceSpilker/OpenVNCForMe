<script setup lang="ts">
/**
 * 会话工具条上的「文件剪贴板」胶囊和它的弹层。
 *
 * 配对之后文件就自动互传，平时只需要看一眼胶囊：未配对 / 已连接 / 连不上（鼠标停上去是原因）。
 * 弹层里做的事不多：第一次配对（输入被控机窗口里显示的配对码）、看对方剪贴板里有什么、
 * 手动再传一次、连不上时重试或忘记配对。
 *
 * 令牌不经过这里：配对成功时后端在消息里带上令牌，会话仓库把它存进系统密钥库（见 stores/sessions.ts）。
 */
import { computed, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Document, DocumentCopy, Folder } from '@element-plus/icons-vue';
import { useConnectionsStore } from '@/stores/connections';
import { useSessionsStore } from '@/stores/sessions';

const props = defineProps<{ sessionId: string }>();

const sessionsStore = useSessionsStore();
const connectionsStore = useConnectionsStore();

const tab = computed(() => sessionsStore.tabBySession(props.sessionId));
const clip = computed(() => tab.value?.clip);
/** 配对过（连接上记着助手的指纹）：连不上时可以先重试，不必重新输配对码 */
const pairedBefore = computed(() => Boolean(tab.value?.connectionId != null && connectionsStore.connectionById(tab.value.connectionId)?.helperFingerprint));

const visible = ref(false);
const code = ref('');
/** 连不上时点「重新配对」才显示输入框 */
const showPairForm = ref(false);
/** 这次连接是用户刚点了「配对 / 重试」发起的：连上之后提示一声（开会话时自己连上的不打扰） */
const asked = ref(false);

const label = computed(() => {
  if (!clip.value) return '';
  if (clip.value.progress) {
    const done = clip.value.progress.direction === 'send' ? '发送中' : '接收中';
    return `${done} ${Math.round((clip.value.progress.transferred / Math.max(1, clip.value.progress.total)) * 100)}%`;
  }
  switch (clip.value.state) {
    case 'idle':
    case 'connecting':
    case 'needToken':
      return '连接中';
    case 'paired':
      return '已连接';
    case 'error':
      return '连不上';
    case 'unavailable':
      return '不可用';
    default:
      return '未配对';
  }
});

const tone = computed(() => {
  switch (clip.value?.state) {
    case 'paired':
      return 'emerald';
    case 'error':
      return 'rose';
    case 'unavailable':
      return '';
    default:
      return 'sky';
  }
});

const title = computed(() => {
  if (!clip.value) return '';
  if (clip.value.state === 'error') return clip.value.reason;
  if (clip.value.state === 'unavailable') return '这个安装包里没有带助手，文件剪贴板在本机用不了';
  if (clip.value.state === 'paired') return `已和「${clip.value.device}」上的助手配对：在这边复制文件，到那边直接粘贴`;
  return '和那台电脑上的 OpenVNCForMe 助手配对之后，文件可以像文字一样跨系统复制粘贴';
});

const direction = computed(() => {
  if (!clip.value) return '';
  if (clip.value.canSend && clip.value.canRecv) return '双向';
  return clip.value.canSend ? '只发不收' : clip.value.canRecv ? '只收不发' : '两个方向都关了';
});

const percent = computed(() => {
  const progress = clip.value?.progress;
  if (!progress || progress.total <= 0) return 0;
  return Math.min(100, Math.round((progress.transferred / progress.total) * 100));
});

function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10240 ? 1 : 0)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(size < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(size / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function submitPair(): void {
  const text = code.value.trim();
  if (!text) {
    ElMessage.warning('请输入被控机窗口里显示的配对码');
    return;
  }
  sessionsStore.clipPair(props.sessionId, text);
  asked.value = true;
  code.value = '';
  showPairForm.value = false;
}

async function forget(): Promise<void> {
  try {
    await ElMessageBox.confirm('忘记之后两台电脑都不再记得这次配对，要重新输入配对码才能再用文件剪贴板。', '忘记配对', {
      type: 'warning',
      confirmButtonText: '忘记',
    });
  } catch {
    return;
  }
  sessionsStore.clipForget(props.sessionId);
}

// 弹层关掉时收起「重新配对」的输入框
watch(visible, (open) => {
  if (!open) showPairForm.value = false;
});
// 连上之后顺手关掉弹层；是用户刚点了「配对 / 重试」才连上的，再提示一声。切换到别的会话不算状态变化
watch(
  () => [props.sessionId, clip.value?.state] as const,
  ([sessionId, state], before) => {
    if (before === undefined || before[0] !== sessionId) return;
    if (state !== 'paired' || before[1] === 'paired' || before[1] === 'idle') return;
    visible.value = false;
    if (asked.value) {
      asked.value = false;
      ElMessage.success(`已连上「${clip.value?.device ?? ''}」上的助手`);
    }
  },
);
</script>

<template>
  <el-popover v-model:visible="visible" width="400" trigger="click">
    <template #reference>
      <span class="fb-item clip-pill" :class="tone" style="cursor: pointer" :title="title">
        <el-icon><DocumentCopy /></el-icon> 文件剪贴板：{{ label }}
      </span>
    </template>
    <div v-if="clip" class="clip-panel">
      <div class="clip-head">
        <strong>文件剪贴板</strong>
        <span class="clip-badge" :class="tone">{{ label }}</span>
      </div>

      <p v-if="clip.state === 'paired'" class="clip-tip">
        已和「{{ clip.device }}」上的助手配对（{{ direction }}）。在这边复制文件，到那边直接粘贴；那边复制了，这边直接粘贴。
      </p>
      <p v-else-if="clip.state === 'unpaired'" class="clip-tip">
        在那台电脑上运行「OpenVNCForMe 助手」（双击 openvnc-helper），它的窗口里会显示一个配对码。配对只需一次。
      </p>
      <p v-else-if="clip.state === 'unavailable'" class="clip-tip">这个安装包里没有带助手，文件剪贴板在本机用不了。</p>
      <p v-else-if="clip.state === 'error'" class="clip-reason">{{ clip.reason }}</p>
      <p v-else class="clip-tip">正在连接那台电脑上的助手…</p>

      <div v-if="clip.state === 'unpaired' || showPairForm" class="row mt8" style="gap: 8px">
        <el-input
          v-model="code"
          placeholder="XXXX-XXXX-XXXX-XXXX-123456"
          maxlength="40"
          class="mono clip-code"
          @keydown.enter.prevent="submitPair"
        />
        <el-button type="primary" class="clip-pair" :disabled="code.trim().length === 0" @click="submitPair">配对</el-button>
      </div>

      <div v-if="clip.state === 'error'" class="row mt8" style="gap: 8px">
        <el-button v-if="pairedBefore && !showPairForm" size="small" class="clip-retry" @click="asked = true; sessionsStore.clipRetry(sessionId)">重试</el-button>
        <el-button size="small" class="clip-repair" @click="showPairForm = !showPairForm">{{ showPairForm ? '取消' : '重新配对' }}</el-button>
        <el-button v-if="pairedBefore" size="small" text type="danger" @click="forget">忘记配对</el-button>
      </div>

      <div v-if="clip.notice" class="clip-reason clip-notice">{{ clip.notice }}</div>

      <template v-if="clip.state === 'paired'">
        <div v-if="clip.progress" class="clip-progress">
          <el-progress :percentage="percent" :stroke-width="6" :show-text="false" />
          <div class="clip-tip">
            {{ clip.progress.direction === 'send' ? '正在发往' : '正在取回' }}「{{ clip.progress.name }}」（第 {{ clip.progress.index }} / {{ clip.progress.count }} 个）·
            {{ formatSize(clip.progress.transferred) }} / {{ formatSize(clip.progress.total) }}
          </div>
        </div>

        <div class="clip-section">
          <div class="clip-section-title">
            <span>那台电脑的剪贴板里<span v-if="clip.files.length">（{{ clip.files.length }} 项）</span></span>
            <el-button
              v-if="clip.files.length"
              size="small"
              text
              type="primary"
              class="clip-pull"
              :disabled="!clip.canRecv"
              @click="sessionsStore.clipPull(sessionId)"
            >取到本机</el-button>
          </div>
          <div v-if="clip.files.length === 0" class="clip-tip">还没有文件。在那台电脑上复制文件之后会自动取回来，并放上本机的剪贴板。</div>
          <div v-for="file in clip.files" :key="file.ref ?? file.name" class="clip-file">
            <el-icon class="clip-file-icon"><Folder v-if="file.dir" /><Document v-else /></el-icon>
            <span class="clip-file-name" :title="file.name">{{ file.name }}</span>
            <span class="clip-tip" style="margin: 0">{{ file.size < 0 ? '已经不在那台电脑上' : file.dir ? '文件夹' : formatSize(file.size) }}</span>
          </div>
        </div>

        <div class="row mt8 clip-actions">
          <el-button size="small" class="clip-push" :disabled="!clip.canSend" @click="sessionsStore.clipPush(sessionId)">把本机剪贴板里的文件发过去</el-button>
          <el-button size="small" text type="danger" @click="forget">忘记配对</el-button>
        </div>
        <div class="clip-tip" style="margin-top: 8px">
          单个文件最大 {{ formatSize(clip.limits.maxFile) }}，一次最多 {{ formatSize(clip.limits.maxBatch) }}。取回的文件放在「下载目录/OpenVNCForMe 剪贴板」里。
        </div>
      </template>
    </div>
  </el-popover>
</template>

<style scoped>
.clip-panel {
  font-size: 13px;
  line-height: 1.6;
}
.clip-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}
.clip-badge {
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 12px;
  color: var(--el-text-color-regular);
  background: var(--el-fill-color);
}
.clip-badge.emerald {
  color: var(--el-color-success);
  background: var(--el-color-success-light-9);
}
.clip-badge.rose {
  color: var(--el-color-danger);
  background: var(--el-color-danger-light-9);
}
.clip-badge.sky {
  color: var(--el-color-primary);
  background: var(--el-color-primary-light-9);
}
.clip-tip {
  margin: 0;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.clip-reason {
  margin: 4px 0;
  padding: 6px 8px;
  border-radius: 6px;
  font-size: 12px;
  color: var(--el-color-warning-dark-2);
  background: var(--el-color-warning-light-9);
}
.clip-progress {
  margin: 8px 0;
}
.clip-section {
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--el-border-color-lighter);
}
.clip-section-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
  font-weight: 600;
}
.clip-file {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 0;
  min-width: 0;
}
.clip-file-icon {
  flex: none;
  color: var(--el-text-color-secondary);
}
.clip-file-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.clip-actions {
  justify-content: space-between;
}
.clip-actions :deep(.el-button + .el-button) {
  margin-left: 0;
}
</style>
