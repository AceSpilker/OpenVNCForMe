<script setup lang="ts">
/**
 * 远程会话视图：画布挂载与输入捕获、悬浮工具栏（画质 / 缩放 / 只读 / 组合键 /
 * 宏 / 文件剪贴板 / 截图 / 录屏 / 画笔标注 / 性能面板 / 全屏 / 文件传输 / 断开）、
 * 生产环境提示条、自动重连横幅、底部 HUD。
 *
 * 全屏：窗口全屏且停在这个会话上时是「沉浸全屏」，标题栏、标签栏由 App.vue 收起，
 * 这里把工具条和 HUD 改成悬浮在画面上，画面铺满整屏（样式见 base.css 的 .shell.immersive）。
 * 工具条不跟着鼠标走：鼠标贴到画面顶边才出现，离开一会儿自动收起（时长见设置里的「全屏时工具条停留」），
 * 也可以固定住。
 *
 * 键盘：按键原样发到远程（中文由远程自己的输入法输入），长按会重复。监听挂在整个文档上，
 * 点过工具条之后按键照样进远程；侧边面板、对话框开着的时候键盘归应用。
 * 全屏快捷键 F11 由主进程接管（webContents 的 before-input-event），不会发给远程。
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import ClipSharePill from '@/components/ClipSharePill.vue';
import {
  Aim,
  ArrowDown,
  Camera,
  CircleCheck,
  Connection,
  DArrowLeft,
  EditPen,
  Expand,
  Files,
  FullScreen,
  InfoFilled,
  Lock,
  Memo,
  RefreshRight,
  Star,
  Switch,
  SwitchButton,
  VideoCamera,
  VideoPause,
} from '@element-plus/icons-vue';
import type { QualityLevel } from '@shared/protocol';
import { f11ReleaseAfterConfirm, f11State } from '@/services/f11';
import { copyImage, copyText, saveBinaryFile } from '@/services/saveFile';
import { attachKeyboard, attachPointer, sendCombo, type DetachKeyboard } from '@/vnc/input';
import type { KeymapConfig } from '@/vnc/keymap';
import { formatRate, latencyMs, useSessionsStore, type SessionTab } from '@/stores/sessions';
import { useSettingsStore } from '@/stores/settings';
import { useUiStore } from '@/stores/ui';

const props = defineProps<{ sessionId: string }>();

const sessionsStore = useSessionsStore();
const settingsStore = useSettingsStore();
const ui = useUiStore();

const tab = computed<SessionTab>(() => sessionsStore.tabBySession(props.sessionId) as SessionTab);
const rt = computed(() => sessionsStore.runtimeOf(props.sessionId));

const stageRef = ref<HTMLDivElement>();
const frameRef = ref<HTMLDivElement>();
const perfOn = ref(false);

/** 其它打开的会话（不含分屏墙里的）：沉浸全屏时标签栏收起了，用工具条上的「会话」菜单切换 */
const otherSessions = computed(() => sessionsStore.tabs.filter((item) => !item.wall));

const QUALITY_OPTIONS: { value: QualityLevel; label: string }[] = [
  { value: 'auto', label: '智能自适应' },
  { value: 'lossless', label: '原画无损' },
  { value: 'smooth', label: '高清流畅' },
  { value: 'low', label: '极速省流' },
];

const SCALE_OPTIONS = [
  { value: 'auto', label: '自适应窗口' },
  { value: '100%', label: '1:1 原始像素' },
  { value: 'fill', label: '铺满窗口' },
] as const;

/* ---------- 组合键菜单：用「设置 → 快捷键」里的表；表为空时退回内置常用项 ---------- */
const BUILTIN_COMBOS = [
  { name: 'Ctrl + Alt + Del', keys: 'ctrl+alt+del' },
  { name: 'Win + L（锁屏）', keys: 'win+l' },
  { name: 'Win + R（运行）', keys: 'win+r' },
  { name: 'Win + D（显示桌面）', keys: 'win+d' },
  { name: 'Alt + Tab', keys: 'alt+tab' },
  { name: 'Alt + F4', keys: 'alt+f4' },
  { name: 'Ctrl + Shift + Esc（任务管理器）', keys: 'ctrl+shift+esc' },
  { name: 'Cmd + Space（Spotlight）', keys: 'cmd+space' },
];
const comboItems = computed(() => {
  const rows = settingsStore.settings?.shortcuts ?? [];
  return rows.length > 0 ? rows.map((s) => ({ name: s.name, keys: s.keys })) : BUILTIN_COMBOS;
});

/* ---------- 远程分辨率（需要服务端支持 ExtendedDesktopSize，不支持时后端会回一条提示） ---------- */
const RESOLUTION_PRESETS: [number, number][] = [
  [1920, 1080],
  [1680, 1050],
  [1600, 900],
  [1440, 900],
  [1366, 768],
  [1280, 1024],
  [1280, 800],
  [1280, 720],
  [1024, 768],
];

/* ---------- 生命周期：画布挂载 / 输入捕获 ---------- */
let detachKeyboard: DetachKeyboard | null = null;
let detachPointer: (() => void) | null = null;
let resizeObserver: ResizeObserver | null = null;
let onActivity: ((e: MouseEvent) => void) | null = null;
let followTimer: number | null = null;

function isCurrent(): boolean {
  return ui.view === 'session' && ui.activeSessionId === props.sessionId;
}

// 应用锁定（主密码遮罩）期间，或者这个会话是只读观察：键盘和鼠标一律不发往远程
function inputBlocked(): boolean {
  return tab.value.readOnly || ui.locked;
}

function applyScale(): void {
  const stage = stageRef.value;
  const canvas = rt.value?.canvas;
  if (!stage || !canvas) return;
  const style = window.getComputedStyle(stage);
  const w = stage.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const h = stage.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  canvas.applyDisplaySize(Math.max(80, w), Math.max(60, h));
  // 标注覆盖层跟着画面尺寸走，否则窗口变了之后画上去的线会变形
  if (annotateOn.value) resizeAnnotCanvas();
  scheduleFollowResize();
}

function sendKeyEvent(down: boolean, keysym: number): void {
  rt.value?.ws.sendKey(down, keysym);
}

function sendPointerEvent(mask: number, x: number, y: number): void {
  rt.value?.ws.sendPointer(mask, x, y);
}

function onPaste(e: ClipboardEvent): void {
  if (!isCurrent()) return;
  const text = e.clipboardData?.getData('text/plain');
  if (!text) return;
  const clip = rt.value?.clipboard;
  if (clip?.handlePaste(text)) {
    e.preventDefault();
    ElMessage.success('已把剪贴板内容同步到远程');
  }
}

onMounted(() => {
  const t = tab.value;
  const frame = frameRef.value;
  const canvas = rt.value?.canvas;
  if (!t || !frame || !canvas) return;
  frame.appendChild(canvas.el);
  canvas.setScaleMode(t.scale);
  applyScale();
  resizeObserver = new ResizeObserver(() => applyScale());
  if (stageRef.value) resizeObserver.observe(stageRef.value);
  const canvasEl = canvas.el;
  // 每次按键都取最新配置：这台主机单独设置的映射优先，其次才是全局设置（改了设置立刻生效）
  const keymap = (): KeymapConfig => sessionsStore.keymapConfig(tab.value);
  // 键盘监听挂在整个文档上：停在会话页、焦点不在应用自己的输入框里时，按键就直接进远程。
  // 默认行为是按键原样发过去，中文由远程电脑自己的输入法输入，本机输入法不参与
  detachKeyboard = attachKeyboard({
    onKeyDown: sendKeyEvent,
    isReadOnly: inputBlocked,
    keymap,
    isActive: isCurrent,
  });
  detachPointer = attachPointer(canvasEl, {
    onPointer: sendPointerEvent,
    toRemote: (cx, cy) => rt.value?.canvas.clientToRemote(cx, cy) ?? { x: 0, y: 0 },
    isReadOnly: inputBlocked,
    scrollSpeed: () => settingsStore.settings?.scrollSpeed ?? 1,
  });
  canvasEl.addEventListener('paste', onPaste);
  canvasEl.focus();
  // 全屏时工具条的显示跟着鼠标走（贴到顶边才出现，离开一会儿收起）
  document.addEventListener('mousemove', (onActivity = onPointerMove));
  document.addEventListener('mouseleave', onPointerLeave);
  void refreshF11();
  applyScale();
});

// 进入 / 退出沉浸全屏后画面区域的大小变了：重算缩放，并把焦点交还给远程画布
watch(
  () => ui.immersive,
  () => {
    applyScale();
    rt.value?.canvas.el.focus();
  },
);

// 应用锁定、会话切成只读的时候，把已经发给远程、还按着的键松开，远程那边不能留下卡住的键
watch(inputBlocked, (blocked) => {
  if (blocked) detachKeyboard?.releaseAll();
});

// 远程分辨率或缩放模式变了：按新尺寸重算画布显示大小（窗口大小变化由 ResizeObserver 负责）
watch(
  () => [tab.value.width, tab.value.height, tab.value.scale],
  () => applyScale(),
);

onUnmounted(() => {
  detachKeyboard?.();
  detachPointer?.();
  resizeObserver?.disconnect();
  rt.value?.canvas.el.removeEventListener('paste', onPaste);
  if (onActivity) document.removeEventListener('mousemove', onActivity);
  document.removeEventListener('mouseleave', onPointerLeave);
  cancelToolbarHide();
  toolbarDropdowns.clear();
  if (followTimer !== null) window.clearTimeout(followTimer);
  if (recorder.value !== null) stopRecording(true);
});

/* ---------- 工具栏操作 ---------- */

function setQuality(level: QualityLevel): void {
  sessionsStore.setQuality(props.sessionId, level);
}

function setScale(mode: 'auto' | '100%' | 'fill'): void {
  sessionsStore.setScale(props.sessionId, mode);
}

function toggleReadOnly(): void {
  sessionsStore.toggleReadOnly(props.sessionId);
}

function sendSystemCombo(keys: string): void {
  const ws = rt.value?.ws;
  if (!ws || tab.value.readOnly || ui.locked) return; // 只读观察 / 锁定期间不发组合键
  sendCombo((down, keysym) => ws.sendKey(down, keysym), keys);
}

function resizeRemote(width: number, height: number): void {
  if (width === tab.value.width && height === tab.value.height) return;
  sessionsStore.sendResize(props.sessionId, width, height);
}

async function resizeRemoteCustom(): Promise<void> {
  try {
    const { value } = await ElMessageBox.prompt('输入远程分辨率，格式 宽x高，例如 1600x900', '自定义分辨率', {
      confirmButtonText: '调整',
      cancelButtonText: '取消',
      inputValue: `${tab.value.width}x${tab.value.height}`,
      inputPattern: /^\d{2,5}\s*[xX×*]\s*\d{2,5}$/,
      inputErrorMessage: '格式应为 宽x高，例如 1600x900',
    });
    const [width, height] = value.split(/[xX×*]/).map((part) => Number(part.trim()));
    if (width < 320 || width > 3840 || height < 240 || height > 2160) {
      ElMessage.warning('分辨率需在 320×240 到 3840×2160 之间');
      return;
    }
    resizeRemote(width, height);
  } catch {
    // 用户取消
  }
}

/* ---------- 跟随窗口大小自动调整远程分辨率 ---------- */
const FOLLOW_DEBOUNCE_MS = 700;
/** 服务端可能只接受某些步进（或干脆拒绝），差得不多就不再发请求，避免来回拉锯 */
const FOLLOW_MIN_DIFF_PX = 48;
let lastFollowRequest = '';

function toggleFollowResize(): void {
  tab.value.followResize = !tab.value.followResize;
  lastFollowRequest = '';
  if (tab.value.followResize) scheduleFollowResize();
}

/** 窗口大小稳定下来以后，把远程分辨率调成和画面显示区域一样大 */
function scheduleFollowResize(): void {
  if (!tab.value.followResize || tab.value.status !== 'connected') return;
  if (followTimer !== null) window.clearTimeout(followTimer);
  followTimer = window.setTimeout(() => {
    followTimer = null;
    const stage = stageRef.value;
    const current = tab.value;
    if (!stage || !current.followResize || current.status !== 'connected') return;
    // 取偶数：不少服务端的分辨率步进是 2 或 4；四周留一点边，画面不会贴着滚动条
    const width = Math.max(320, Math.min(3840, Math.floor((stage.clientWidth - 16) / 2) * 2));
    const height = Math.max(240, Math.min(2160, Math.floor((stage.clientHeight - 16) / 2) * 2));
    if (Math.abs(width - current.width) < FOLLOW_MIN_DIFF_PX && Math.abs(height - current.height) < FOLLOW_MIN_DIFF_PX) return;
    const request = `${width}x${height}`;
    if (request === lastFollowRequest) return; // 上一次就要的这个尺寸，服务端没给，不再重复要
    lastFollowRequest = request;
    resizeRemote(width, height);
  }, FOLLOW_DEBOUNCE_MS);
}

/* ---------- 全屏时工具条自动隐藏 ---------- */
/**
 * 鼠标贴到画面最上面这么高的一条里，才把工具条叫出来。取窄一点：远程桌面顶部常常是被控窗口的标签栏、菜单栏，
 * 不能鼠标一碰就弹出来挡住。
 */
const TOOLBAR_EDGE_PX = 4;
const toolbarPinned = ref(false);
const toolbarHidden = ref(false);
let toolbarIdleTimer: number | null = null;
let pointerX = -1;
let pointerY = -1;
/** 上一次看的时候，鼠标是不是停在工具条上（或者贴在顶边） */
let toolbarEngaged = false;

function toolbarLingerMs(): number {
  return Math.max(1, settingsStore.settings?.toolbarLinger ?? 2) * 1000;
}

/** 工具条上的下拉菜单（模板里每个下拉都挂了 :ref="trackDropdown"） */
const toolbarDropdowns = new Set<{ handleClose: () => void }>();

/** 每次重新渲染都会再调用一遍，同一个实例登记多次也只算一个。卸载了的组件留着不碍事（handleClose 是空操作） */
function trackDropdown(el: unknown): void {
  if (el && typeof el === 'object' && 'handleClose' in el) toolbarDropdowns.add(el as { handleClose: () => void });
}

/**
 * 收工具条之前先把它开着的菜单收掉。悬停型的下拉靠「鼠标离开」才收，光标被一下子挪走（或者菜单因为
 * 别的原因滞留）时它可能一直开着；菜单开着工具条就不能收，结果两个都留在画面上。
 */
function closeToolbarMenus(): void {
  for (const dropdown of toolbarDropdowns) dropdown.handleClose();
}

/** 鼠标是不是「在工具条上」：贴在顶边，或者停在工具条、它弹出的菜单上 */
function pointerOnToolbar(): boolean {
  if (pointerY >= 0 && pointerY <= TOOLBAR_EDGE_PX) return true;
  if (pointerX < 0) return false;
  const el = document.elementFromPoint(pointerX, pointerY);
  return el instanceof Element && el.closest('.float-toolbar-wrap, .el-popper') !== null;
}

function cancelToolbarHide(): void {
  if (toolbarIdleTimer !== null) window.clearTimeout(toolbarIdleTimer);
  toolbarIdleTimer = null;
}

/**
 * 全屏时工具条不跟着鼠标走：
 *   - 鼠标贴到画面顶边才把它叫出来，在别处怎么动都不出现；
 *   - 叫出来之后，鼠标停在工具条、它弹出的菜单上就一直留着；离开之后过「设置 → 全屏时工具条停留」
 *     那么多秒收起。从离开那一刻开始算，期间鼠标在别处动不动都照样计时；
 *   - 收的时候把它开着的菜单也收掉；
 *   - 固定住以后一直不收。
 */
function scheduleToolbarHide(): void {
  cancelToolbarHide();
  if (!ui.windowFullscreen || toolbarPinned.value) return;
  toolbarIdleTimer = window.setTimeout(() => {
    toolbarIdleTimer = null;
    if (toolbarPinned.value || !ui.windowFullscreen) return;
    if (pointerOnToolbar()) return; // 鼠标又回到工具条上了：留着，等它再离开时重新计时
    closeToolbarMenus();
    // 组件库收菜单有 150 毫秒的延迟：等它开始收了再收工具条，两者一起淡出
    toolbarIdleTimer = window.setTimeout(() => {
      toolbarIdleTimer = null;
      if (toolbarPinned.value || !ui.windowFullscreen || pointerOnToolbar()) return;
      toolbarHidden.value = true;
    }, 160);
  }, toolbarLingerMs());
}

function trackPointer(e: MouseEvent | null): void {
  if (e !== null) {
    pointerX = e.clientX;
    pointerY = e.clientY;
  }
  if (!ui.windowFullscreen) return;
  if (pointerY >= 0 && pointerY <= TOOLBAR_EDGE_PX) toolbarHidden.value = false; // 贴到顶边：叫出来
  const engaged = pointerOnToolbar();
  if (engaged === toolbarEngaged) return;
  toolbarEngaged = engaged;
  if (engaged) cancelToolbarHide();
  else scheduleToolbarHide();
}

const onPointerMove = (e: MouseEvent) => trackPointer(e);
const onPointerLeave = () => {
  pointerX = -1;
  pointerY = -1;
  trackPointer(null);
};

// 进全屏时工具条先出来一小会儿（让人看得到「固定」「退出全屏」在哪），鼠标不在它上面的话到点就收
watch(
  () => ui.windowFullscreen,
  (on) => {
    toolbarEngaged = false;
    toolbarHidden.value = false;
    if (on) scheduleToolbarHide();
    else cancelToolbarHide();
  },
);
watch(toolbarPinned, (pinned) => {
  if (pinned) {
    cancelToolbarHide();
    toolbarHidden.value = false;
  } else {
    scheduleToolbarHide();
  }
});

/** 沉浸全屏时从工具条的「会话」菜单切换会话 */
function switchSession(sessionId: string): void {
  ui.activateSession(sessionId);
}

/** 快速直连的临时会话存进连接库并收藏（设计里的「直连后一键收藏」） */
async function saveToLibrary(): Promise<void> {
  try {
    const connection = await sessionsStore.saveAdhocSession(props.sessionId, true);
    if (connection) ElMessage.success(`已存入连接库并收藏：${connection.name}`);
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '保存失败');
  }
}

function sendMacro(keys: string[]): void {
  const ws = rt.value?.ws;
  if (!ws) return;
  for (const combo of keys) {
    sendCombo((down, keysym) => ws.sendKey(down, keysym), combo);
  }
}

/* ---------- 截图 ---------- */

/** 当前画面（有标注时连同标注层一起合成）转成 PNG */
async function capturePng(): Promise<Blob> {
  const canvas = rt.value?.canvas;
  if (!canvas) throw new Error('画面还没有准备好');
  try {
    let target: HTMLCanvasElement = canvas.el;
    if (annotationShapes.value.length > 0) {
      // 有标注：合成主画布 + 标注层
      const merged = document.createElement('canvas');
      merged.width = canvas.el.width;
      merged.height = canvas.el.height;
      const ctx = merged.getContext('2d');
      if (ctx) {
        ctx.drawImage(canvas.el, 0, 0);
        ctx.drawImage(annotCanvas.value ?? canvas.el, 0, 0, merged.width, merged.height);
        target = merged;
      }
    }
    return await new Promise<Blob>((resolve, reject) => {
      target.toBlob((b) => (b ? resolve(b) : reject(new Error('画布导出失败'))), 'image/png');
    });
  } catch (err) {
    throw err instanceof Error ? err : new Error('截图失败');
  }
}

/** 保存为 PNG，文件名「主机名_时间戳」 */
async function screenshot(): Promise<void> {
  try {
    const blob = await capturePng();
    const name = `${tab.value.name}_${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.png`;
    const saved = await saveBinaryFile(name, blob);
    // 用户在保存对话框里点了取消时不能还说「已保存」
    if (saved) ElMessage.success('截图已保存');
    else ElMessage.info('已取消保存');
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '截图失败');
  }
}

/** 把当前画面复制到系统剪贴板，直接粘到聊天窗口 / 文档里 */
async function copyScreenshot(): Promise<void> {
  try {
    const ok = await copyImage(await capturePng());
    if (ok) ElMessage.success('截图已复制到剪贴板');
    else ElMessage.error('当前环境不支持把图片复制到剪贴板');
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '复制失败');
  }
}

/* ---------- 录屏 ---------- */
const recorder = ref<MediaRecorder | null>(null);
const recordChunks = ref<Blob[]>([]);
/** 录屏实际用的容器：停止时按它决定文件扩展名 */
let recordExt: 'mp4' | 'webm' = 'webm';

/**
 * 优先 MP4（H.264）：Windows / macOS 自带播放器都能直接打开，时长信息也完整
 * （MediaRecorder 直接生成的 WebM 没有时长，很多播放器显示「未知时长」）；不支持时退回 WebM。
 */
const RECORDING_FORMATS: { mime: string; ext: 'mp4' | 'webm' }[] = [
  { mime: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' },
  { mime: 'video/mp4;codecs=avc1', ext: 'mp4' },
  { mime: 'video/mp4', ext: 'mp4' },
  { mime: 'video/webm;codecs=vp8', ext: 'webm' },
  { mime: 'video/webm', ext: 'webm' },
];

function pickRecordingFormat(): { mime: string; ext: 'mp4' | 'webm' } | null {
  if (typeof MediaRecorder === 'undefined') return null;
  return RECORDING_FORMATS.find((f) => MediaRecorder.isTypeSupported(f.mime)) ?? null;
}

function startRecording(): void {
  const canvas = rt.value?.canvas;
  if (!canvas) return;
  const format = pickRecordingFormat();
  if (!format) {
    ElMessage.warning('当前环境不支持 MediaRecorder 录屏');
    return;
  }
  try {
    const stream = canvas.captureStream(30);
    const rec = new MediaRecorder(stream, { mimeType: format.mime });
    recordExt = format.ext;
    recordChunks.value = [];
    rec.ondataavailable = (ev: BlobEvent) => {
      if (ev.data.size > 0) recordChunks.value.push(ev.data);
    };
    rec.onstop = () => {
      const blob = new Blob(recordChunks.value, { type: format.mime.split(';')[0] });
      recordChunks.value = [];
      const name = `${tab.value.name}_${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.${recordExt}`;
      // 录完必须告诉用户结果：存到哪里了、还是取消了，不能停在「正在保存…」
      void saveBinaryFile(name, blob).then(
        (saved) => (saved ? ElMessage.success('录屏已保存') : ElMessage.info('已取消保存录屏')),
        (err) => ElMessage.error(err instanceof Error ? err.message : '录屏保存失败'),
      );
    };
    rec.start(1000);
    recorder.value = rec;
    sessionsStore.markRecording(props.sessionId, true);
    ElMessage.success('录屏已开始');
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '录屏启动失败');
  }
}

function stopRecording(silent = false): void {
  const rec = recorder.value;
  recorder.value = null;
  sessionsStore.markRecording(props.sessionId, false);
  if (rec && rec.state !== 'inactive') {
    rec.stop();
    if (!silent) ElMessage.info('录屏已停止，正在保存…');
  }
}

async function toggleRecording(): Promise<void> {
  if (recorder.value !== null) {
    stopRecording();
    return;
  }
  startRecording();
}

/* ---------- 画笔标注 ---------- */
const annotateOn = ref(false);
const annotTool = ref<'pen' | 'rect' | 'arrow' | 'highlighter'>('pen');
const annotColor = ref('#e11d48');
const annotCanvas = ref<HTMLCanvasElement | null>(null);
interface AnnotShape {
  tool: 'pen' | 'rect' | 'arrow' | 'highlighter';
  color: string;
  points: { x: number; y: number }[];
}
const annotationShapes = ref<AnnotShape[]>([]);
const drawing = ref<AnnotShape | null>(null);

watch(annotateOn, (on) => {
  if (on) {
    window.setTimeout(() => resizeAnnotCanvas(), 50);
  } else {
    // 覆盖层收起后把焦点还给远程画布，否则退出标注后敲键盘没反应
    rt.value?.canvas.el.focus();
  }
});

/** 选一种画笔就进入标注模式 */
function pickAnnotTool(tool: AnnotShape['tool']): void {
  annotTool.value = tool;
  annotateOn.value = true;
}

function resizeAnnotCanvas(): void {
  const c = annotCanvas.value;
  const frame = frameRef.value;
  if (!c || !frame) return;
  c.width = frame.clientWidth;
  c.height = frame.clientHeight;
  redrawAnnot();
}

function redrawAnnot(): void {
  const c = annotCanvas.value;
  if (!c) return;
  const ctx = c.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, c.width, c.height);
  for (const shape of annotationShapes.value) drawShape(ctx, shape);
  if (drawing.value) drawShape(ctx, drawing.value);
}

function drawShape(ctx: CanvasRenderingContext2D, shape: AnnotShape): void {
  ctx.save();
  ctx.strokeStyle = shape.color;
  ctx.fillStyle = shape.color;
  ctx.lineWidth = shape.tool === 'highlighter' ? 16 : shape.tool === 'arrow' ? 3 : 4;
  if (shape.tool === 'highlighter') {
    ctx.globalAlpha = 0.35;
    ctx.lineCap = 'square';
  } else {
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
  }
  const pts = shape.points;
  if (pts.length === 0) {
    ctx.restore();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  if (shape.tool === 'pen' || shape.tool === 'highlighter') {
    for (const p of pts.slice(1)) ctx.lineTo(p.x, p.y);
    ctx.stroke();
  } else if (shape.tool === 'rect') {
    const last = pts[pts.length - 1];
    ctx.rect(pts[0].x, pts[0].y, last.x - pts[0].x, last.y - pts[0].y);
    ctx.stroke();
  } else {
    const last = pts[pts.length - 1];
    ctx.lineTo(last.x, last.y);
    ctx.stroke();
    // 箭头头部
    const angle = Math.atan2(last.y - pts[0].y, last.x - pts[0].x);
    const head = 14;
    ctx.beginPath();
    ctx.moveTo(last.x, last.y);
    ctx.lineTo(last.x - head * Math.cos(angle - Math.PI / 7), last.y - head * Math.sin(angle - Math.PI / 7));
    ctx.moveTo(last.x, last.y);
    ctx.lineTo(last.x - head * Math.cos(angle + Math.PI / 7), last.y - head * Math.sin(angle + Math.PI / 7));
    ctx.stroke();
  }
  ctx.restore();
}

function annotPos(e: MouseEvent): { x: number; y: number } {
  const c = annotCanvas.value;
  if (!c) return { x: 0, y: 0 };
  const rect = c.getBoundingClientRect();
  return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

function annotDown(e: MouseEvent): void {
  drawing.value = { tool: annotTool.value, color: annotColor.value, points: [annotPos(e)] };
}

function annotMove(e: MouseEvent): void {
  if (!drawing.value) return;
  drawing.value.points.push(annotPos(e));
  redrawAnnot();
}

function annotUp(): void {
  if (!drawing.value) return;
  if (drawing.value.points.length > 1) annotationShapes.value.push(drawing.value);
  drawing.value = null;
  redrawAnnot();
}

function undoAnnot(): void {
  annotationShapes.value.pop();
  redrawAnnot();
}

function clearAnnot(): void {
  annotationShapes.value = [];
  redrawAnnot();
}

/* ---------- macOS 上的 F11：被系统的「显示桌面」占着时，工具条上给个入口把它让出来 ---------- */
const f11Occupied = ref(false);

async function refreshF11(): Promise<void> {
  f11Occupied.value = (await f11State())?.occupied ?? false;
}

async function releaseF11(): Promise<void> {
  try {
    if (await f11ReleaseAfterConfirm()) ElMessage.success('已把 F11 让给全屏');
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : String(err));
  }
  await refreshF11();
}

/* ---------- 全屏 / 断开 ---------- */

/**
 * 切换窗口全屏。全屏时界面上只有远程桌面（沉浸全屏，见 ui.immersive）。
 * 快捷键：Windows / Linux 是 F11；macOS 是 ⌃⌘F，F11 默认被系统的「显示桌面」占用。
 */
async function toggleFullscreen(): Promise<void> {
  const bridge = window.ovnc;
  if (bridge) {
    // 以主进程的真实状态为准：菜单、系统的全屏按钮也能切换，本地记的可能已经旧了
    const next = !(await bridge.app.isFullscreen());
    await bridge.app.setFullscreen(next);
    ui.windowFullscreen = next;
    return;
  }
  if (document.fullscreenElement) {
    await document.exitFullscreen();
  } else {
    await document.documentElement.requestFullscreen();
  }
}

async function disconnect(): Promise<void> {
  const t = tab.value;
  if (recorder.value !== null) {
    try {
      await ElMessageBox.confirm('录屏仍在进行，断开会话将停止录制并保存视频。', '确认断开', {
        confirmButtonText: '停止录制并断开',
        cancelButtonText: '继续会话',
        type: 'warning',
      });
    } catch {
      return;
    }
  }
  stopRecording(true);
  await sessionsStore.closeTab(props.sessionId);
}

function openSftp(): void {
  ui.sftpSessionId = props.sessionId;
}

function copyHud(): void {
  const s = tab.value.stats;
  void copyText(`FPS ${s.frontFps} / 响应 ${latencyMs(s)}ms / 下行 ${formatRate(s.kbps)} / 编码 ${s.encoding}`);
}
</script>

<template>
  <div v-if="tab" class="session-view">
    <!-- 生产环境提示条 -->
    <div v-if="tab.env === 'prod'" class="prod-banner">
      <div class="row">
        <el-icon><InfoFilled /></el-icon>
        <span>生产环境主机 —— 已默认开启只读观察；解锁控制请符合变更管理规范</span>
      </div>
      <el-button size="small" :type="tab.readOnly ? 'danger' : 'success'" plain @click="toggleReadOnly">
        {{ tab.readOnly ? '当前只读 · 点击解锁控制' : '控制已解锁' }}
      </el-button>
    </div>

    <!-- 重连横幅 -->
    <div v-if="tab.status === 'reconnecting'" class="reconnect-banner">
      <div class="row">
        <el-icon class="is-loading"><RefreshRight /></el-icon>
        <span>连接中断，{{ tab.statusText || '正在自动重连…' }}</span>
      </div>
      <el-button size="small" @click="disconnect">放弃重连</el-button>
    </div>
    <div v-else-if="tab.status === 'closed' || tab.status === 'error'" class="reconnect-banner" style="background: #fff1f2; border-color: #fecdd3; color: #be123c">
      <div class="row">
        <el-icon><InfoFilled /></el-icon>
        <span>会话已断开{{ tab.statusText ? `：${tab.statusText}` : '' }}</span>
      </div>
      <div class="row" style="gap: 8px">
        <el-button size="small" type="primary" @click="sessionsStore.retrySession(tab.sessionId)">重新连接</el-button>
        <el-button size="small" plain @click="sessionsStore.lastSummary && ui.openDialog('summary', { ...sessionsStore.lastSummary })">
          查看小结
        </el-button>
      </div>
    </div>

    <!-- 悬浮工具栏。mousedown 不让浏览器转移焦点：点过工具条之后按键照样直接进远程，不用再点一下远程画面 -->
    <div class="float-toolbar-wrap" :class="{ 'is-hidden': toolbarHidden }">
      <div class="float-toolbar" @mousedown.prevent>
        <el-dropdown :ref="trackDropdown" v-if="ui.immersive && otherSessions.length > 1" @command="switchSession">
          <span class="fb-item sky" style="cursor: pointer" title="切换会话（标签栏在全屏时收起了）"><el-icon><Switch /></el-icon> 会话 ▾</span>
          <template #dropdown>
            <el-dropdown-item
              v-for="item in otherSessions"
              :key="item.sessionId"
              :command="item.sessionId"
              :disabled="item.sessionId === props.sessionId"
            >{{ item.name }}{{ item.sessionId === props.sessionId ? '（当前）' : '' }}</el-dropdown-item>
          </template>
        </el-dropdown>

        <el-dropdown :ref="trackDropdown">
          <span class="fb-item sky" style="cursor: pointer">画质：{{ QUALITY_OPTIONS.find((q) => q.value === tab.quality)?.label }}</span>
          <template #dropdown>
            <el-dropdown-item v-for="q in QUALITY_OPTIONS" :key="q.value" :command="q.value" @click="setQuality(q.value)">
              {{ q.label }}
            </el-dropdown-item>
          </template>
        </el-dropdown>

        <el-dropdown :ref="trackDropdown">
          <span class="fb-item" style="cursor: pointer">缩放：{{ SCALE_OPTIONS.find((s) => s.value === tab.scale)?.label }}</span>
          <template #dropdown>
            <el-dropdown-item v-for="s in SCALE_OPTIONS" :key="s.value" @click="setScale(s.value)">
              {{ s.label }}
            </el-dropdown-item>
          </template>
        </el-dropdown>

        <span class="fb-item" :class="tab.readOnly ? 'rose' : 'emerald'" style="cursor: pointer" @click="toggleReadOnly">
          {{ tab.readOnly ? '只读观察中' : '控制中' }}
        </span>

        <el-dropdown :ref="trackDropdown">
          <span class="fb-item violet" style="cursor: pointer"><el-icon><Connection /></el-icon> 组合键 ▾</span>
          <template #dropdown>
            <el-dropdown-item v-for="c in comboItems" :key="c.keys" @click="sendSystemCombo(c.keys)">{{ c.name }}</el-dropdown-item>
          </template>
        </el-dropdown>

        <el-dropdown :ref="trackDropdown">
          <span class="fb-item" style="cursor: pointer">分辨率 {{ tab.width }}×{{ tab.height }} ▾</span>
          <template #dropdown>
            <el-dropdown-item @click="toggleFollowResize">
              {{ tab.followResize ? '✓ ' : '' }}跟随窗口大小自动调整
            </el-dropdown-item>
            <el-dropdown-item v-for="[w, h] in RESOLUTION_PRESETS" :key="`${w}x${h}`" @click="resizeRemote(w, h)">
              {{ w }} × {{ h }}<span v-if="w === tab.width && h === tab.height" class="muted">（当前）</span>
            </el-dropdown-item>
            <el-dropdown-item divided @click="resizeRemoteCustom">自定义…</el-dropdown-item>
          </template>
        </el-dropdown>

        <el-dropdown :ref="trackDropdown" v-if="(settingsStore.settings?.macros ?? []).length > 0">
          <span class="fb-item violet" style="cursor: pointer"><el-icon><Memo /></el-icon> 宏 ▾</span>
          <template #dropdown>
            <el-dropdown-item v-for="(m, i) in settingsStore.settings?.macros ?? []" :key="i" @click="sendMacro(m.keys)">
              {{ m.name }}（{{ m.keys.join(' + ') }}）
            </el-dropdown-item>
          </template>
        </el-dropdown>

        <!-- 文件剪贴板：和被控机上的助手配对之后，文件像文字一样跨系统复制粘贴。没保存的临时连接没有这个功能 -->
        <ClipSharePill v-if="tab.connectionId !== null" :session-id="props.sessionId" />

        <span class="fb-item" style="cursor: pointer" title="保存为 PNG（主机名_时间戳）" @click="screenshot">
          <el-icon><Camera /></el-icon> 截图
        </span>
        <el-dropdown :ref="trackDropdown" trigger="click">
          <span class="fb-item fb-caret" style="cursor: pointer" title="复制到剪贴板"><el-icon><ArrowDown /></el-icon></span>
          <template #dropdown>
            <el-dropdown-item @click="copyScreenshot">复制到剪贴板</el-dropdown-item>
            <el-dropdown-item @click="screenshot">保存为 PNG</el-dropdown-item>
          </template>
        </el-dropdown>

        <span class="fb-item" :class="recorder ? 'rose' : ''" style="cursor: pointer" @click="toggleRecording">
          <span v-if="recorder" class="rec-dot" />{{ recorder ? '停止录屏' : '录屏' }}
        </span>

        <el-dropdown :ref="trackDropdown">
          <span class="fb-item" :class="annotateOn ? 'sky' : ''" style="cursor: pointer"><el-icon><EditPen /></el-icon> 标注 {{ annotateOn ? '中' : '' }}</span>
          <template #dropdown>
            <div style="padding: 8px 12px; min-width: 220px">
              <div v-if="!annotateOn" class="muted" style="font-size: 12px; margin-bottom: 8px">选一种画笔即可在画面上标注（只画在本机，不会发到远程）</div>
              <div class="row" style="flex-wrap: wrap; gap: 6px">
                <el-button size="small" :type="annotateOn && annotTool === 'pen' ? 'primary' : ''" @click="pickAnnotTool('pen')">画笔</el-button>
                <el-button size="small" :type="annotateOn && annotTool === 'rect' ? 'primary' : ''" @click="pickAnnotTool('rect')">矩形</el-button>
                <el-button size="small" :type="annotateOn && annotTool === 'arrow' ? 'primary' : ''" @click="pickAnnotTool('arrow')">箭头</el-button>
                <el-button size="small" :type="annotateOn && annotTool === 'highlighter' ? 'primary' : ''" @click="pickAnnotTool('highlighter')">荧光笔</el-button>
                <el-button v-if="annotateOn" size="small" type="warning" plain @click="annotateOn = false">退出标注</el-button>
              </div>
              <div class="row mt8">
                <el-color-picker v-model="annotColor" size="small" />
                <el-button size="small" :icon="RefreshRight" @click="undoAnnot">撤销</el-button>
                <el-button size="small" type="danger" plain @click="clearAnnot">清空</el-button>
                <el-button size="small" type="success" plain :icon="Camera" @click="screenshot">存为截图</el-button>
              </div>
            </div>
          </template>
        </el-dropdown>

        <span class="fb-item" :class="perfOn ? 'sky' : ''" style="cursor: pointer" @click="perfOn = !perfOn">
          <el-icon><Aim /></el-icon> 性能
        </span>

        <span class="fb-item emerald" style="cursor: pointer" @click="openSftp"><el-icon><Files /></el-icon> 文件传输</span>

        <span
          class="fb-item"
          :class="ui.windowFullscreen ? 'sky' : ''"
          style="cursor: pointer"
          :title="settingsStore.isMac ? '全屏时整屏只有远程桌面。快捷键 ⌃⌘F；F11 要等系统的「显示桌面」放开它才生效' : '全屏时整屏只有远程桌面。快捷键 F11'"
          @click="toggleFullscreen"
        ><el-icon><FullScreen /></el-icon> {{ ui.windowFullscreen ? '退出全屏' : '全屏' }}</span>

        <!-- 只在 macOS 上、而且 F11 被系统的「显示桌面」占着时出现 -->
        <span
          v-if="f11Occupied"
          class="fb-item"
          style="cursor: pointer; color: #b45309"
          title="macOS 默认把 F11 给了系统的「显示桌面」，本应用收不到这个键。点这里把它让出来；⌃⌘F 不受影响"
          @click="releaseF11"
        >F11 被系统占用 · 让给全屏</span>

        <span
          v-if="ui.windowFullscreen"
          class="fb-item"
          :class="toolbarPinned ? 'sky' : ''"
          style="cursor: pointer"
          :title="toolbarPinned ? '取消固定：鼠标离开工具条后自动隐藏' : '固定工具条，不让它自动隐藏'"
          @click="toolbarPinned = !toolbarPinned"
        >{{ toolbarPinned ? '已固定' : '固定工具条' }}</span>

        <span
          v-if="tab.connectionId === null"
          class="fb-item"
          style="cursor: pointer; color: #b45309"
          title="把这台主机存入连接库并收藏"
          @click="saveToLibrary"
        ><el-icon><Star /></el-icon> 收藏</span>

        <span class="fb-item rose" style="cursor: pointer" @click="disconnect"><el-icon><SwitchButton /></el-icon> 断开</span>
      </div>
    </div>

    <!-- 画布 -->
    <div ref="stageRef" class="canvas-stage">
      <div class="perf-panel" v-if="perfOn">
        <div>后端 FPS：{{ tab.stats.fps }} · 前端 FPS：{{ tab.stats.frontFps }}</div>
        <div>响应：{{ latencyMs(tab.stats) }} ms（请求画面到收到画面的时间）· 下行：{{ formatRate(tab.stats.kbps) }}</div>
        <div>编码：{{ tab.stats.encoding || '协商中' }} · 分辨率：{{ tab.width }}×{{ tab.height }}</div>
      </div>
      <div
        ref="frameRef"
        class="canvas-frame"
        :class="{ readonly: tab.readOnly }"
      >
        <canvas
          v-show="annotateOn"
          ref="annotCanvas"
          class="annot-canvas"
          @mousedown="annotDown"
          @mousemove="annotMove"
          @mouseup="annotUp"
          @mouseleave="annotUp"
        />
        <div v-if="annotateOn" class="annot-badge" style="cursor: pointer" title="点击退出标注" @click="annotateOn = false">
          <el-icon><EditPen /></el-icon>
          标注模式（本地覆盖层，不会发送到远程）· 点击退出
        </div>
        <div
          v-if="tab.status !== 'connected'"
          style="position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: #e2e8f0; font-size: 13px; background: rgba(15, 23, 42, 0.55); z-index: 5"
        >
          <div style="text-align: center">
            <div class="strong" style="color: #fff; font-size: 15px; margin-bottom: 8px">
              {{ tab.status === 'connecting' ? '正在建立会话…' : tab.status === 'reconnecting' ? '正在重连…' : '会话已断开' }}
            </div>
            <div v-if="tab.statusText" class="muted" style="color: #cbd5e1; font-size: 12px">{{ tab.statusText }}</div>
          </div>
        </div>
      </div>
    </div>

    <!-- HUD。沉浸全屏时悬在画面底部，和工具条一起在鼠标静止后隐藏，不挡远程的任务栏 -->
    <div v-if="settingsStore.settings?.showHud" class="hud-footer" :class="{ 'is-hidden': ui.immersive && toolbarHidden }">
      <div class="row" style="flex-wrap: wrap; gap: 8px">
        <span class="hud-pill" style="cursor: pointer" @click="copyHud">
          <el-icon><Connection /></el-icon>
          {{ tab.wall ? '分屏墙会话' : '直连' }} · {{ tab.stats.encoding || '协商中' }} · {{ tab.stats.frontFps }} FPS
        </span>
        <span class="hud-pill" title="从请求画面到收到画面的时间">响应 {{ latencyMs(tab.stats) }} ms · 下行 {{ formatRate(tab.stats.kbps) }}</span>
        <span v-if="tab.desktopName" class="hud-pill mono">{{ tab.desktopName }}（{{ tab.width }}×{{ tab.height }}）</span>
      </div>
      <div class="row" style="gap: 8px">
        <span v-if="tab.reconnectAttempt > 0" class="hud-pill"><el-icon><D-arrow-left /></el-icon> 已重连 {{ tab.reconnectAttempt }} 次</span>
        <span class="hud-pill"><el-icon><Lock v-if="tab.readOnly" /><CircleCheck v-else /></el-icon> {{ tab.readOnly ? '只读' : '可控制' }}</span>
      </div>
    </div>
  </div>
</template>
