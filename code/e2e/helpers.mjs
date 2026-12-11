/**
 * 用例之间共用的界面操作小工具。
 */
import os from 'node:os';
import path from 'node:path';
import { CODE_ROOT, reservePort, scaled } from './lib.mjs';

export const E2E_TMP = path.join(os.tmpdir(), 'openvnc-e2e');
/**
 * 端到端里「本机的系统剪贴板」是假的：应用的后端连的是 backend/tests/fake_bridge.py（run.mjs 启动应用时用
 * OPENVNC_HELPER 指定），它把剪贴板里的文件列表放在这个状态文件里，用例直接读写（见 cases/58-file-clipboard.mjs）。
 */
export const FAKE_BRIDGE = {
  binary: path.join(CODE_ROOT, 'backend', 'tests', 'fake_bridge.py'),
  state: path.join(E2E_TMP, 'fake-bridge-state.json'),
};
/** Electron 用户数据目录里的密钥库文件（密文） */
export const SECRETS_FILE = path.join(E2E_TMP, 'userdata', 'secrets.json');

/** 直接调本地后端接口：用来准备用例的前置状态、核对界面背后的数据 */
export function api(t, method, pathname, body) {
  return t.app.eval(
    async ({ method, pathname, body }) => {
      const cfg = await window.ovnc.backend.get();
      const res = await fetch(`${cfg.baseUrl}${pathname}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-App-Token': cfg.token },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* 非 JSON */
      }
      return { status: res.status, json, text };
    },
    { method, pathname, body },
  );
}

/** 等顶部弹出包含这段文字的提示；超时的时候把期间出现过的提示都列出来，方便判断 */
export async function waitMessage(app, text, timeout = 5000) {
  const deadline = Date.now() + timeout;
  const seen = new Set();
  while (Date.now() < deadline) {
    const texts = await app.eval(() => Array.from(document.querySelectorAll('.el-message')).map((el) => el.textContent ?? ''));
    texts.forEach((item) => seen.add(item));
    if (texts.some((item) => item.includes(text))) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等待「提示「${text}」」超时；期间出现过的提示：${[...seen].join(' | ') || '（没有）'}`);
}

/**
 * 取一个「此刻没人监听」的端口，用来模拟离线主机。
 * 不能拿某个端口的邻居凑数：系统分配临时端口是连号的，邻居很可能正好被应用的后端或调试端口占着。
 */
export async function closedPort() {
  return reservePort();
}

/** 在 Node 这边反复调用一个异步函数，直到它返回真值（窗口是否可见、进程是否退出这类页面里读不到的状态） */
export async function waitUntil(fn, { timeout = 10000, interval = 100, label = '条件' } = {}) {
  const deadline = Date.now() + scaled(timeout);
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err.message;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`等待「${label}」超时（${timeout}ms），最后一次取值：${JSON.stringify(last) ?? '空'}`);
}

/** 等顶部的提示条全部消失（它会挡住下面的搜索框 / 快速直连输入框） */
export async function waitMessagesCleared(app, timeout = 8000) {
  // 提示条出现在顶部正中，鼠标常常正好停在那附近：停在上面时它不会自动消失，先挪开
  await app.moveTo(980, 760);
  return app.waitFor(() => document.querySelectorAll('.el-message').length === 0, { timeout, label: '提示条消失' });
}

/** 等标题包含某段文字的弹窗关闭（打开过的弹窗会隐藏着留在页面里，不能只看元素在不在） */
export function waitDialogClosed(app, title) {
  return app.waitFor((text) => !window.__e2eDialogText().includes(text), { label: `「${title}」弹窗关闭` }, title);
}

/** 点开第 index 个下拉框并选中指定选项 */
export async function pick(app, wrapperSelector, index, optionText) {
  await app.click(wrapperSelector, { index });
  await app.click('.el-select-dropdown__item', { text: optionText, exact: true });
}

/** 打开「新建连接」抽屉 */
export async function openNewConnection(app) {
  await app.click('.toolbar button', { text: '新建连接', exact: true });
  await app.waitFor(() => !!document.querySelector('.el-drawer')?.getBoundingClientRect().width, { label: '连接抽屉打开' });
}

export function waitDrawerClosed(app) {
  return app.waitFor(() => !document.querySelector('.el-drawer')?.getBoundingClientRect().width, { label: '连接抽屉关闭' });
}

export function confirmMessageBox(app, buttonText) {
  return app.click('.el-message-box button', { text: buttonText, exact: true });
}

/** 关掉最上层的弹窗（右上角 ×） */
export function closeDialog(app) {
  return app.click('.el-dialog__headerbtn');
}

/** 连接对象 → 接口接受的输入（去掉 id、时间戳这些只读字段） */
export function connectionInput(conn) {
  const { id, lastConnected, createdAt, updatedAt, ...input } = conn;
  return input;
}

/**
 * 立即探测一轮在线状态。后台探测正在进行时，界面上的「立即探测」会被直接忽略，
 * 所以先等它结束再探测，结果才反映当前状态。
 */
export async function probeNow(app) {
  await app.eval(async () => {
    const store = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('connections');
    const deadline = Date.now() + 15000;
    while (store.probing && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    await store.probeOnce();
  });
}

/** 让连接中心重新从后端读一遍数据 */
export function reloadConnections(app) {
  return app.eval(() =>
    document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('connections').load(),
  );
}

/** 改设置并让设置页重新读一遍（等价于用户在设置页改完） */
export async function updateSettings(t, patch) {
  const res = await api(t, 'PUT', '/api/settings', patch);
  if (res.status !== 200) throw new Error(`改设置失败：${res.status} ${res.text}`);
  await reloadSettings(t.app);
  return res.json;
}

/** 让设置页重新从后端读一遍数据 */
export function reloadSettings(app) {
  return app.eval(() =>
    document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings').load(),
  );
}

/** 当前看得见的弹窗文字（打开过的弹窗关掉以后还留在页面里，只是隐藏了） */
export function dialogText(app) {
  return app.eval(() => window.__e2eDialogText());
}

/* ---------------- 远程会话 ---------------- */

/** 直接走接口建一条连接（准备用例的前置状态），并让连接中心重新读一遍 */
export async function addConnection(t, fields) {
  const res = await api(t, 'POST', '/api/connections', {
    name: '未命名',
    host: '127.0.0.1',
    port: 5900,
    os: 'lin',
    env: 'test',
    auth: 'auto',
    username: '',
    encoding: 'auto',
    sshTunnel: false,
    sshHost: '',
    sshPort: 22,
    sshUser: '',
    sshKeyPath: '',
    favorite: false,
    tags: [],
    mac: '',
    note: '',
    ...fields,
  });
  if (res.status !== 201) throw new Error(`建连接失败：${res.status} ${res.text}`);
  await reloadConnections(t.app);
  return res.json;
}

export function connectFromCard(app, name) {
  return app.clickIn('.host-card', name, 'button', { text: '连接', exact: true });
}

/** 回到连接中心，从卡片上点「连接」 */
export async function connect(t, name) {
  await t.app.click('.tabbar .tab-item', { text: '连接中心' });
  await t.app.waitFor(() => document.querySelectorAll('.host-card').length > 0, { label: '连接中心的卡片' });
  await connectFromCard(t.app, name);
}

/** 密码弹窗在 waitMs 内出现就填上并点「连接」；没出现直接返回 false */
export async function answerPasswordPrompt(t, password, waitMs) {
  const { app } = t;
  try {
    await app.waitFor(() => window.__e2eDialogText().includes('输入连接密码'), { timeout: waitMs, label: '密码弹窗' });
  } catch {
    return false;
  }
  await app.type('.el-dialog input[type="password"]', password);
  await app.click('.el-dialog button', { text: '连接', exact: true });
  return true;
}

/** 把某台主机连上并等到出画面（用例之间会话会被关掉，所以每个用例自己连） */
export async function openSession(t, name, timeout, password = 'demo123') {
  await connect(t, name);
  // 单独跑某个用例时「输密码」那一步可能没人做过：这里顺手把密码填上
  await answerPasswordPrompt(t, password, 1500);
  return waitConnected(t.app, name, timeout);
}

/** 等某个标签连上并出画面；返回标签的快照 */
export function waitConnected(app, name, timeout = 20000) {
  return app.waitFor(
    (label) => {
      const tab = document
        .querySelector('#app')
        .__vue_app__.config.globalProperties.$pinia._s.get('sessions')
        .tabs.find((item) => item.name === label);
      // 「出画面」要看当前这次连接的 firstFrameAt：帧率统计在重连时不清零，上一段连接的数字还在，
      // 只看它的话，新连接刚建立、一帧都没到就会被当成就绪（firstFrameAt 这时还是 0）
      return tab && tab.status === 'connected' && tab.firstFrameAt > 0 && tab.stats.frontFps > 0
        ? JSON.parse(JSON.stringify(tab))
        : null;
    },
    { timeout, interval: 250, label: `会话「${name}」连上并出画面` },
    name,
  );
}

/** 某个会话标签的快照（同名有多条时取第 index 条） */
export function tabSnapshot(app, name, index = 0) {
  return app.eval(
    ({ label, index }) => {
      const tabs = document
        .querySelector('#app')
        .__vue_app__.config.globalProperties.$pinia._s.get('sessions')
        .tabs.filter((item) => item.name === label);
      return tabs[index] ? JSON.parse(JSON.stringify(tabs[index])) : null;
    },
    { label: name, index },
  );
}

/** 等会话的远程分辨率变成指定值 */
export function resizedTo(app, name, width, height) {
  return app.waitFor(
    ({ label, width, height }) => {
      const tab = document
        .querySelector('#app')
        .__vue_app__.config.globalProperties.$pinia._s.get('sessions')
        .tabs.find((item) => item.name === label);
      return tab && tab.width === width && tab.height === height && tab.status === 'connected' ? JSON.parse(JSON.stringify(tab)) : null;
    },
    { timeout: 15000, interval: 250, label: `会话「${name}」的分辨率变成 ${width}×${height}` },
    { label: name, width, height },
  );
}

/** 记录发给远程的按键事件（挂在会话的 WS 客户端上） */
export async function recordKeys(app) {
  await app.eval(() => {
    if (!window.__keys) {
      window.__keys = [];
      window.__patchKeys = () => {
        const sessions = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions');
        for (const tab of sessions.tabs) {
          const ws = sessions.runtimeOf(tab.sessionId)?.ws;
          if (ws && !ws.__recorded) {
            ws.__recorded = true;
            const send = ws.sendKey.bind(ws);
            ws.sendKey = (down, keysym) => {
              window.__keys.push(`${down ? '+' : '-'}${keysym}`);
              return send(down, keysym);
            };
          }
        }
      };
    }
    window.__keys.length = 0;
    window.__patchKeys();
  });
}

/**
 * 记录发给远程的指针事件（挂在会话的 WS 客户端上）：每条是 [掩码, x, y]。
 * 掩码里 8 / 16 是滚轮向上 / 向下按住，0 是松开。
 */
export async function recordPointers(app) {
  await app.eval(() => {
    if (!window.__pointers) {
      window.__pointers = [];
      window.__patchPointers = () => {
        const sessions = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions');
        for (const tab of sessions.tabs) {
          const ws = sessions.runtimeOf(tab.sessionId)?.ws;
          if (ws && !ws.__pointersRecorded) {
            ws.__pointersRecorded = true;
            const send = ws.sendPointer.bind(ws);
            ws.sendPointer = (mask, x, y) => {
              window.__pointers.push([mask, x, y]);
              return send(mask, x, y);
            };
          }
        }
      };
    }
    window.__pointers.length = 0;
    window.__patchPointers();
  });
}

/** 远程画布中心的屏幕坐标（鼠标、滚轮事件用） */
export function canvasCenter(app) {
  return app.eval(() => {
    const rect = document.querySelector('.session-view .remote-canvas').getBoundingClientRect();
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
  });
}

/** 等某个会话的状态文字变成指定内容 */
export function waitStatusText(app, name, text, timeout = 8000) {
  return app.waitFor(
    ({ label, text }) => {
      const tab = document
        .querySelector('#app')
        .__vue_app__.config.globalProperties.$pinia._s.get('sessions')
        .tabs.find((item) => item.name === label);
      return tab && tab.statusText.includes(text) ? JSON.parse(JSON.stringify(tab)) : null;
    },
    { timeout, interval: 50, label: `会话「${name}」的状态变成「${text}」` },
    { label: name, text },
  );
}

/* ---------------- 托盘菜单 ---------------- */

/**
 * 让渲染进程把收藏 / 最近主机重推一遍，托盘菜单会跟着重建；
 * 主进程里的菜单模板已被截下来（见 run.mjs），之后可以按文字点其中的菜单项。
 */
export async function refreshTrayMenu(t) {
  await t.app.eval(async () => {
    await document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('connections').updateTrayEntries();
  });
}

/** 点托盘菜单里的一项（点的是菜单项真实的 click 处理函数） */
export async function clickTrayItem(t, label, { afterMs = 0 } = {}) {
  const ok = await t.main.eval(`(() => {
    const menu = (globalThis.__e2eMenus ?? []).at(-1) ?? [];
    const item = menu.find((one) => one.label === ${JSON.stringify(label)});
    if (!item || typeof item.click !== 'function') return { ok: false, labels: menu.map((one) => one.label) };
    ${afterMs > 0 ? `setTimeout(() => item.click(), ${afterMs});` : 'item.click();'}
    return { ok: true };
  })()`);
  if (!ok.ok) throw new Error(`托盘菜单里没有「${label}」这一项，现有：${(ok.labels ?? []).join(' / ')}`);
}

/** 重新打开应用窗口（等价于点托盘图标或菜单里的「打开主窗口」） */
export function showWindow(t) {
  return t.main.eval(
    `(() => { const win = process.mainModule.require('electron').BrowserWindow.getAllWindows()[0]; if (win.isMinimized()) win.restore(); win.show(); win.focus(); return true; })()`,
  );
}
