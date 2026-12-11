/**
 * UI 全局状态：当前视图、激活标签、全局弹窗队列。
 * 弹窗采用 Promise 模式：openDialog() 返回 Promise，由 DialogHost 组件渲染并 resolve。
 */
import { defineStore } from 'pinia';
import { computed, reactive, ref } from 'vue';
import type { ConnectionInput, EnvType } from '@shared/protocol';

export type MainView = 'connections' | 'settings' | 'wall' | 'session';

export type DialogType =
  | 'password'
  | 'cert'
  | 'error'
  | 'lanScan'
  | 'wol'
  | 'templates'
  | 'group'
  | 'import'
  | 'export'
  | 'audit'
  | 'update'
  | 'summary'
  | 'closeAsk';

export interface DialogItem {
  id: number;
  type: DialogType;
  /** 弹窗展示数据（只放可序列化对象） */
  payload: Record<string, unknown>;
}

export interface ConnectionDrawerState {
  mode: 'create' | 'edit';
  connectionId: number | null;
  /** 以模板 / 局域网设备导入预填 */
  preset?: Partial<ConnectionInput>;
  presetName?: string;
}

const dialogResolvers = new Map<number, (value: unknown) => void>();
let nextDialogId = 1;

export const useUiStore = defineStore('ui', () => {
  const view = ref<MainView>('connections');
  /** 激活的会话标签（sessionId） */
  const activeSessionId = ref<string | null>(null);
  /** 打开的会话标签 id 顺序 */
  const sessionTabs = ref<string[]>([]);
  const dialogs = ref<DialogItem[]>([]);
  /** 连接编辑抽屉 */
  const connectionDrawer = ref<ConnectionDrawerState | null>(null);
  /** SFTP 抽屉针对的会话 */
  const sftpSessionId = ref<string | null>(null);
  /** 锁屏遮罩 */
  const locked = ref(false);
  /**
   * 窗口是不是全屏。以主进程通知的为准（应用菜单的 F11 / ⌃⌘F、系统的绿色按钮、工具条上的按钮都能切换），
   * 不由哪个按钮自己记：否则用菜单切了全屏，按钮上的文字还是旧的。
   */
  const windowFullscreen = ref(false);
  /** 沉浸全屏：窗口全屏，而且正停在一个会话上。这时界面上只留远程桌面，标题栏、标签栏都收起 */
  const immersive = computed(() => windowFullscreen.value && view.value === 'session' && activeSessionId.value !== null);
  /** 分屏墙 */
  const wallConnections = ref<number[]>([]);
  const wallLayout = ref<'1x2' | '2x2' | '3x3'>('2x2');

  function switchView(v: MainView): void {
    view.value = v;
  }

  function activateSession(sessionId: string): void {
    if (!sessionTabs.value.includes(sessionId)) sessionTabs.value.push(sessionId);
    activeSessionId.value = sessionId;
    view.value = 'session';
  }

  function closeSessionTab(sessionId: string): void {
    const idx = sessionTabs.value.indexOf(sessionId);
    if (idx >= 0) sessionTabs.value.splice(idx, 1);
    if (activeSessionId.value === sessionId) {
      activeSessionId.value = sessionTabs.value.length > 0 ? sessionTabs.value[sessionTabs.value.length - 1] : null;
      if (activeSessionId.value === null && view.value === 'session') view.value = 'connections';
    }
  }

  /* ---------- 弹窗 Promise 管理 ---------- */

  function openDialog(type: DialogType, payload: Record<string, unknown> = {}): Promise<unknown> {
    return new Promise((resolve) => {
      const id = nextDialogId++;
      dialogResolvers.set(id, resolve);
      dialogs.value.push({ id, type, payload: reactive(payload) });
    });
  }

  function resolveDialog(id: number, value: unknown): void {
    const resolve = dialogResolvers.get(id);
    if (resolve) {
      dialogResolvers.delete(id);
      resolve(value);
    }
    const idx = dialogs.value.findIndex((d) => d.id === id);
    if (idx >= 0) dialogs.value.splice(idx, 1);
  }

  function dismissDialog(id: number): void {
    resolveDialog(id, null);
  }

  function topDialog(type: DialogType): DialogItem | null {
    return dialogs.value.find((d) => d.type === type) ?? null;
  }

  return {
    view,
    activeSessionId,
    sessionTabs,
    dialogs,
    connectionDrawer,
    sftpSessionId,
    locked,
    windowFullscreen,
    immersive,
    wallConnections,
    wallLayout,
    switchView,
    activateSession,
    closeSessionTab,
    openDialog,
    resolveDialog,
    dismissDialog,
    topDialog,
  };
});

/** 环境标签展示名 */
export const ENV_LABELS: Record<EnvType, string> = {
  prod: '生产环境',
  pre: '预发环境',
  test: '研发测试',
  home: '家庭设备',
  office: '办公工位',
};

/** 环境标签对应的 CSS class */
export const ENV_CLASSES: Record<EnvType, string> = {
  prod: 'env-prod',
  pre: 'env-pre',
  test: 'env-test',
  home: 'env-home',
  office: 'env-office',
};
