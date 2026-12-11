<script setup lang="ts">
/** 分屏墙格子画布挂载：把会话的 RfbCanvas DOM 元素挂进格子并做等比缩放显示 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useSessionsStore, type SessionTab } from '@/stores/sessions';

const props = defineProps<{ sessionId: string }>();

const container = ref<HTMLDivElement>();
const sessionsStore = useSessionsStore();

const tab = computed<SessionTab | undefined>(() => sessionsStore.tabBySession(props.sessionId));
const canvas = computed(() => sessionsStore.runtimeOf(props.sessionId)?.canvas);

let observer: ResizeObserver | null = null;

function applyDisplay(): void {
  const el = container.value;
  const cv = canvas.value;
  if (!el || !cv) return;
  cv.el.style.maxWidth = '100%';
  cv.el.style.maxHeight = '100%';
  const ratio = cv.width > 0 && cv.height > 0 ? cv.width / cv.height : 16 / 9;
  const w = el.clientWidth;
  const h = el.clientHeight;
  let cw = w;
  let ch = w / ratio;
  if (ch > h) {
    ch = h;
    cw = h * ratio;
  }
  cv.el.style.width = `${Math.max(1, Math.round(cw))}px`;
  cv.el.style.height = `${Math.max(1, Math.round(ch))}px`;
}

/** 把会话当前的画布放进格子；会话重连后画布是新的，先把旧的清掉，免得两张叠在一个格子里 */
function mount(): void {
  const el = container.value;
  const cv = canvas.value;
  if (!el || !cv) return;
  if (cv.el.parentElement !== el) {
    for (const child of [...el.children]) child.remove();
    el.appendChild(cv.el);
  }
  applyDisplay();
}

onMounted(() => {
  mount();
  observer = new ResizeObserver(() => applyDisplay());
  if (container.value) observer.observe(container.value);
});

onUnmounted(() => {
  observer?.disconnect();
  canvas.value?.el.remove();
});

watch(canvas, mount);

// 远程分辨率变了：格子里的显示大小要按新的宽高比重算
watch(
  () => [tab.value?.width, tab.value?.height],
  () => applyDisplay(),
);
</script>

<template>
  <div ref="container" style="position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; overflow: hidden" />
</template>
