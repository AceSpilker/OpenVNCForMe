/**
 * e2e 测试驱动（仅测试用，不参与打包）。
 *
 * 两条调试通道：
 *  - 渲染进程：Chrome 调试协议（CDP）。点击、输入都是真实的鼠标 / 键盘事件，走的正是用户操作的那条路。
 *  - 主进程：Node 调试协议。原生「保存 / 打开文件」对话框没法自动化点击，这里把 electron 的 dialog
 *    换成测试实现；另外用它查询窗口可见性、在测试结束时退出应用。
 *
 * 驱动不依赖任何第三方包：Node 22+ 自带 WebSocket 与 fetch。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 机器繁忙时把等待时间整体放宽。整套用例要跑十来分钟，如果这时虚拟机、浏览器也在跑，界面和后端都会慢好几倍，
 * 超时太紧会把「慢」误报成「功能坏了」。按启动时的系统负载估算（每个核的负载 × 2），最多 4 倍；
 * 也可以用环境变量 E2E_SLOW 直接指定倍数。
 */
export const SLOW = (() => {
  if (process.env.E2E_SLOW) return Math.max(1, Number(process.env.E2E_SLOW) || 1);
  const [load] = os.loadavg();
  return Math.min(4, Math.max(1, (load / Math.max(1, os.cpus().length)) * 2));
})();

/** 按负载放宽后的等待时间 */
export const scaled = (ms) => Math.round(ms * SLOW);

export const CODE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 让系统分配一个空闲端口：先占住再放出来给测试服务端用 */
export function reservePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** 最简单的调试协议客户端：一个 WebSocket + 自增 id */
export class Channel {
  static async connect(url, timeoutMs = 20_000) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`连接 ${url} 超时`));
      }, timeoutMs);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error(`连接 ${url} 失败`));
      };
    });
    return new Channel(ws);
  }

  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
    ws.onclose = () => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error('调试连接已断开（应用退出了？）'));
      this.pending.clear();
    };
    ws.onmessage = (message) => {
      const msg = JSON.parse(message.data);
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (!p) return;
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params);
      }
    };
  }

  /** 订阅调试协议的事件；返回取消订阅的函数 */
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
    return () => {
      this.listeners.set(
        method,
        (this.listeners.get(method) ?? []).filter((one) => one !== fn),
      );
    };
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error(`调试连接已断开，无法执行 ${method}`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* 忽略 */
    }
  }
}

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function waitForTarget(port, pick, what, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const list = await fetchJson(`http://127.0.0.1:${port}/json/list`);
      const hit = pick(list);
      if (hit) return hit;
      last = list.map((t) => `${t.type}:${t.url ?? ''}`).join(' ');
    } catch (err) {
      last = err.message;
    }
    await sleep(250);
  }
  throw new Error(`没有等到${what}（端口 ${port}）：${last}`);
}

/** 连到应用窗口（渲染进程）的调试目标 */
export async function connectRenderer(port, timeoutMs = 60_000) {
  const target = await waitForTarget(
    port,
    (list) => list.find((t) => t.type === 'page' && /index\.html/.test(t.url ?? '')),
    '应用窗口',
    timeoutMs,
  );
  const ch = await Channel.connect(target.webSocketDebuggerUrl);
  await ch.send('Page.enable');
  await ch.send('Runtime.enable');
  // 页面里 <input type=file> 被点击时不弹真正的系统选择框（测试期间屏幕上不会冒出对话框），
  // 改由 App.chooseFilesWith 把文件直接塞进去
  await ch.send('Page.setInterceptFileChooserDialog', { enabled: true });
  return new App(ch);
}

/** 连到 Electron 主进程的调试目标（启动时带 --inspect=端口） */
export async function connectMain(port, timeoutMs = 60_000) {
  const target = await waitForTarget(port, (list) => list[0], '主进程调试目标', timeoutMs);
  const ch = await Channel.connect(target.webSocketDebuggerUrl);
  return new Main(ch);
}

/* ------------------------------ 渲染进程 ------------------------------ */

/**
 * 在页面里找元素：可见、没被别的东西盖住、文字匹配。命中后打上标记，
 * 后续的 type / hover / 读值都通过标记找回同一个元素。
 */
const FIND = (selector, text, exact, index, seq, scope, scopeText) => {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
  };
  const norm = (v) => (v || '').replace(/\s+/g, ' ').trim();
  const covered = (el) => {
    const r = el.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!top && top !== el && !el.contains(top);
  };
  let hits = Array.from(document.querySelectorAll(selector)).filter(visible);
  if (scope) {
    // 只在某个容器里找：容器（比如某张卡片、表格的某一行）的文字要包含 scopeText
    hits = hits.filter((el) => {
      const box = el.closest(scope);
      return !!box && (box.innerText ?? '').includes(scopeText);
    });
  }
  if (text != null) {
    hits = hits.filter((el) => {
      const t = norm(el.innerText ?? el.textContent);
      return exact ? t === text : t.includes(text);
    });
  }
  if (index != null) hits = hits.slice(index, index + 1);
  for (const el of hits) {
    // 在列表下方看不见的元素先滚进来；滚不进来（比如还在屏幕外滑入的抽屉）就换下一个
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const r0 = el.getBoundingClientRect();
    if (r0.left >= innerWidth || r0.right <= 0 || r0.top >= innerHeight || r0.bottom <= 0) continue;
    if (covered(el)) continue;
    el.setAttribute('data-e2e-hit', seq);
    const r = el.getBoundingClientRect();
    return {
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
      w: Math.round(r.width),
      h: Math.round(r.height),
      text: norm(el.innerText ?? el.textContent).slice(0, 80),
    };
  }
  return null;
};

const HIT = (seq) => document.querySelector(`[data-e2e-hit="${seq}"]`);

const KEYS = {
  Enter: [13, 'Enter'],
  Escape: [27, 'Escape'],
  Tab: [9, 'Tab'],
  Backspace: [8, 'Backspace'],
  Delete: [46, 'Delete'],
  ArrowDown: [40, 'ArrowDown'],
  ArrowUp: [38, 'ArrowUp'],
  ArrowLeft: [37, 'ArrowLeft'],
  ArrowRight: [39, 'ArrowRight'],
  Space: [32, 'Space'],
  Home: [36, 'Home'],
  End: [35, 'End'],
  F11: [122, 'F11'],
};

const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };

export class App {
  constructor(channel) {
    this.ch = channel;
    this.seq = 1;
  }

  /**
   * 屏蔽真人操作。测试窗口真实显示在桌面上，整套用例要跑十来分钟：这期间被人点一下、敲个字，
   * 界面状态就乱了，后面的用例会成片失败。这里在页面的捕获阶段拦下所有鼠标 / 键盘 / 滚轮 / 拖放事件，
   * 只放行测试驱动自己派发的（见 input()）。页面脚本自己触发的事件（isTrusted 为 false）不拦。
   */
  async shieldUserInput() {
    await this.eval(() => {
      if (window.__e2eUserInputShielded) return;
      window.__e2eUserInputShielded = true;
      window.__e2eSyntheticInput = false;
      // mouseenter / mouseleave 这类进出事件不冒泡，但 window 的捕获阶段照样收得到，必须一起拦：
      // 拦掉它们，真人挪动鼠标才不会把测试刚悬停打开的下拉菜单收起
      const types = [
        'mousemove', 'mouseover', 'mouseout', 'mouseenter', 'mouseleave',
        'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'wheel',
        'keydown', 'keypress', 'keyup',
        'pointerdown', 'pointermove', 'pointerup', 'pointerover', 'pointerout', 'pointerenter', 'pointerleave',
        'dragenter', 'dragover', 'dragleave', 'drop',
      ];
      const guard = (event) => {
        if (!event.isTrusted || window.__e2eSyntheticInput) return;
        event.stopImmediatePropagation();
        event.preventDefault();
      };
      for (const type of types) window.addEventListener(type, guard, { capture: true, passive: false });
    });
    // 自检：调试协议派发的事件和真人操作一样是「可信」的。绕过 input() 直接派发（相当于真人操作的）必须被拦下，
    // 走 input() 的必须放行，点击和「鼠标移上来」都算。有一条不成立，整套用例的结果就不可信，直接报错
    await this.eval(() => {
      const probe = document.createElement('button');
      probe.id = '__e2e_input_probe';
      probe.style.cssText = 'position:fixed;left:4px;top:60px;width:24px;height:24px;z-index:2147483647;opacity:0';
      window.__e2eProbe = { clicks: 0, enters: 0 };
      probe.addEventListener('click', () => {
        window.__e2eProbe.clicks += 1;
      });
      probe.addEventListener('mouseenter', () => {
        window.__e2eProbe.enters += 1;
      });
      document.body.appendChild(probe);
    });
    const at = await this.eval(() => {
      const r = document.getElementById('__e2e_input_probe').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, awayX: innerWidth - 40, awayY: innerHeight - 40 };
    });
    const away = { type: 'mouseMoved', x: at.awayX, y: at.awayY, button: 'none', buttons: 0 };
    const click = [
      { type: 'mouseMoved', x: at.x, y: at.y, button: 'none', buttons: 0 },
      { type: 'mousePressed', x: at.x, y: at.y, button: 'left', buttons: 1, clickCount: 1 },
      { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', buttons: 0, clickCount: 1 },
    ];
    // 浏览器自己记着「鼠标上次停在哪」，位置没变就不会再报一次进入：每一轮都先挪到别处，再移到探针上
    await this.input('Input.dispatchMouseEvent', away);
    for (const params of click) await this.ch.send('Input.dispatchMouseEvent', params);
    const blocked = await this.eval(() => ({ ...window.__e2eProbe }));
    await this.input('Input.dispatchMouseEvent', away);
    for (const params of click) await this.input('Input.dispatchMouseEvent', params);
    const allowed = await this.eval(() => ({ ...window.__e2eProbe }));
    await this.eval(() => document.getElementById('__e2e_input_probe')?.remove());
    // 收尾把鼠标挪回探针原来的位置：后面的用例都从「鼠标停在左上角」开始
    await this.input('Input.dispatchMouseEvent', { ...away, x: at.x, y: at.y });
    const none = blocked.clicks === 0 && blocked.enters === 0;
    const once = allowed.clicks === 1 && allowed.enters === 1;
    if (!none || !once) {
      throw new Error(
        `屏蔽真人输入的自检失败：绕过 input() 派发时点到了 ${blocked.clicks} 次、进入 ${blocked.enters} 次（都应为 0），` +
          `走 input() 时点到了 ${allowed.clicks} 次、进入 ${allowed.enters} 次（都应为 1）`,
      );
    }
  }

  /** 派发一条输入事件：只在派发的这一刻放行（其余时间的输入事件来自真人，见 shieldUserInput） */
  async input(method, params) {
    await this.eval(() => {
      window.__e2eSyntheticInput = true;
    });
    try {
      return await this.ch.send(method, params);
    } finally {
      await this.eval(() => {
        window.__e2eSyntheticInput = false;
      }).catch(() => undefined);
    }
  }

  async eval(fn, ...args) {
    const expression =
      typeof fn === 'function'
        ? `(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(',')})`
        : String(fn);
    const r = await this.ch.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`页面脚本执行失败：${(d.exception && d.exception.description) || d.text}`);
    }
    return r.result.value;
  }

  /** 轮询直到 fn 返回真值；超时抛出带 label 的错误 */
  async waitFor(fn, { timeout = 6000, interval = 100, label = '条件' } = {}, ...args) {
    timeout = scaled(timeout);
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      try {
        last = await this.eval(fn, ...args);
        if (last) return last;
      } catch (err) {
        last = err.message;
      }
      await sleep(interval);
    }
    throw new Error(`等待「${label}」超时（${timeout}ms），最后一次取值：${JSON.stringify(last) ?? '空'}`);
  }

  /** 等待并返回可点击的元素信息；找不到则一直等到超时 */
  async find(selector, { text = null, exact = false, index = null, timeout = 5000, scope = null, scopeText = '' } = {}) {
    timeout = scaled(timeout);
    const deadline = Date.now() + timeout;
    const seq = this.seq++;
    let lastError = '';
    while (Date.now() < deadline) {
      try {
        const hit = await this.eval(FIND, selector, text, exact, index, seq, scope, scopeText);
        if (hit) return { ...hit, seq };
      } catch (err) {
        lastError = err.message;
      }
      await sleep(80);
    }
    throw new Error(
      `找不到可点击的元素 ${selector}${text != null ? `（文字「${text}」${exact ? '精确' : '包含'}）` : ''}${
        index != null ? ` 第 ${index} 个` : ''
      }${scope ? `（限定在文字含「${scopeText}」的 ${scope} 里）` : ''}${lastError ? `：${lastError}` : ''}`,
    );
  }

  async clickAt(x, y, button = 'left') {
    const buttons = button === 'left' ? 1 : 2;
    await this.input('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    await this.input('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons, clickCount: 1 });
    await this.input('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: 1 });
  }

  /**
   * 找到元素并等它的位置连续几拍都不动（抽屉滑入、下拉菜单弹出的动画结束了）再返回。
   * 元素还在移动时点击会点到旁边的东西，这是自动化里最常见的误点。
   */
  async stableHit(selector, opts = {}) {
    const timeout = scaled(opts.timeout ?? 5000);
    const deadline = Date.now() + timeout;
    let prev = await this.find(selector, { ...opts, timeout: timeout / 2 });
    let stable = 0;
    while (Date.now() < deadline) {
      await sleep(50);
      const next = await this.find(selector, { ...opts, timeout: Math.max(200, deadline - Date.now()) });
      stable = Math.abs(next.x - prev.x) < 0.5 && Math.abs(next.y - prev.y) < 0.5 ? stable + 1 : 0;
      prev = next;
      if (stable >= 2) return next;
    }
    throw new Error(`元素一直在移动，没法操作：${selector}`);
  }

  /** 点击元素中心：真实鼠标事件。元素被遮罩盖住时自动换下一个候选 */
  async click(selector, opts = {}) {
    const hit = await this.stableHit(selector, opts);
    await this.clickAt(hit.x, hit.y, opts.button ?? 'left');
    return hit;
  }

  /** 只把鼠标移到某个坐标，不点击（提示条在鼠标停着不放时会暂停自动消失，读数前先把鼠标挪开） */
  async moveTo(x, y) {
    await this.input('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
  }

  /** 在某个位置滚一下滚轮（像素；deltaY 为正向下滚）。两次调用之间记得留出间隔：靠得近会被当成同一次滚动 */
  async wheel(x, y, deltaY, deltaX = 0) {
    await this.input('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY, button: 'none', buttons: 0 });
  }

  /** 连着滚几下、中间不等（模拟触控板或快速滚动：事件挨得很近，属于同一次滚动） */
  async wheelBurst(x, y, deltas) {
    await this.eval(() => {
      window.__e2eSyntheticInput = true;
    });
    try {
      for (const deltaY of deltas) {
        this.ch.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY, button: 'none', buttons: 0 });
      }
      await sleep(60);
    } finally {
      await this.eval(() => {
        window.__e2eSyntheticInput = false;
      }).catch(() => undefined);
    }
  }

  /** 双击元素中心（进入目录这类操作） */
  async dblclick(selector, opts = {}) {
    const hit = await this.stableHit(selector, opts);
    await this.input('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hit.x, y: hit.y, button: 'none', buttons: 0 });
    for (const clickCount of [1, 2]) {
      await this.input('Input.dispatchMouseEvent', { type: 'mousePressed', x: hit.x, y: hit.y, button: 'left', buttons: 1, clickCount });
      await this.input('Input.dispatchMouseEvent', { type: 'mouseReleased', x: hit.x, y: hit.y, button: 'left', buttons: 0, clickCount });
    }
    return hit;
  }

  /**
   * 把本机文件「拖放」到某个元素上：走浏览器真实的拖放事件，页面拿到的是带内容的 File 对象，
   * 和用户从访达 / 资源管理器里拖进来是同一条路。
   */
  async dropFiles(selector, files, opts = {}) {
    const hit = await this.stableHit(selector, opts);
    const data = {
      items: [
        { mimeType: 'text/uri-list', data: files.map((file) => `file://${file}`).join('\r\n'), title: '', baseURL: '' },
        { mimeType: 'text/plain', data: files.join('\n') },
      ],
      files,
      dragOperationsMask: 1,
    };
    await this.input('Input.dispatchDragEvent', { type: 'dragEnter', x: hit.x, y: hit.y, data });
    await this.input('Input.dispatchDragEvent', { type: 'dragOver', x: hit.x, y: hit.y, data });
    return { hit, dropped: this.input('Input.dispatchDragEvent', { type: 'drop', x: hit.x, y: hit.y, data }) };
  }

  async hover(selector, opts = {}) {
    const hit = await this.stableHit(selector, opts);
    await this.input('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hit.x, y: hit.y, button: 'none', buttons: 0 });
    return hit;
  }

  /**
   * 和 click 一样，但鼠标先移过去，等悬停状态落实了再按下去。用在悬停弹出的菜单这类地方。
   *
   * 浏览器会把 mouseenter / mouseleave 推迟到布局稳定之后才派发，悬停菜单靠它们维持和收起。
   * 「移到菜单项上」和「点它」挨得太近的话，mouseenter 可能落在 click 之后：菜单刚被这次点击收起，
   * 又被迟到的 mouseenter 重新打开——选中的那一项生效了，菜单却还开着，紧接着的按键就被当成「菜单开着」留给应用。
   * 人做不到在同一帧里既移到又点下去，测试也不该这么点。等不到（有的环境里合成的事件不算 :hover）也照常点。
   */
  async clickSettled(selector, opts = {}) {
    const hit = await this.stableHit(selector, opts);
    // Element Plus 弹层展开动画（约 300ms）的最后几帧里点下去，click 会落在动画中的父层上，
    // 菜单项收不到这个点击——菜单不收起、焦点卡在菜单项上，紧接着的按键全被它接走。
    // 真人都是看着菜单完全展开了才点：这里等动画类摘干净再点，等不到也照常点（有的弹层没有过渡）
    await this.waitFor(
      () => {
        const el = document.elementFromPoint(hit.x, hit.y);
        const popper = el ? el.closest('.el-popper') : null;
        return !popper || !String(popper.className).includes('-enter-active');
      },
      { timeout: 1500, interval: 16, label: '等展开动画结束' },
    ).catch(() => undefined);
    await this.input('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hit.x, y: hit.y, button: 'none', buttons: 0 });
    await this.waitFor((seq) => !!document.querySelector(`[data-e2e-hit="${seq}"]:hover`), { timeout: 500, interval: 20, label: '悬停状态落实' }, hit.seq).catch(
      () => undefined,
    );
    await this.eval(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await this.input('Input.dispatchMouseEvent', { type: 'mousePressed', x: hit.x, y: hit.y, button: 'left', buttons: 1, clickCount: 1 });
    await this.input('Input.dispatchMouseEvent', { type: 'mouseReleased', x: hit.x, y: hit.y, button: 'left', buttons: 0, clickCount: 1 });
    return hit;
  }

  /**
   * 悬停打开一个菜单，再点其中一项。悬停菜单靠鼠标停在上面维持：机器很忙时偶尔没弹出，或者刚弹出就被别的动静收起。
   * 点不到就先把鼠标挪到画面中间、再悬停一次（真人也是这么做的）；几次都不行才报最后一次的错。
   */
  async hoverAndClick(trigger, triggerOpts, option, optionOpts = {}) {
    const away = await this.eval(() => ({ x: innerWidth / 2, y: innerHeight / 2 }));
    const attempts = 4;
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0) await this.moveTo(away.x, away.y);
      await this.hover(trigger, triggerOpts);
      try {
        return await this.clickSettled(option, { ...optionOpts, timeout: 2500 });
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  }

  /** 鼠标按住拖动（走 mousedown / mousemove / mouseup，用于滑块、拖拽排序） */
  async drag(from, to, steps = 8) {
    await this.input('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, button: 'none', buttons: 0 });
    await this.input('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 });
    for (let i = 1; i <= steps; i++) {
      await this.input('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: from.x + ((to.x - from.x) * i) / steps,
        y: from.y + ((to.y - from.y) * i) / steps,
        button: 'left',
        buttons: 1,
      });
      await sleep(20);
    }
    await this.input('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 });
  }

  /** 点进输入框、全选原有内容，再像输入法一样插入文本（触发真实的 input 事件） */
  async type(selector, text, opts = {}) {
    const hit = await this.stableHit(selector, opts);
    await this.clickAt(hit.x, hit.y);
    await this.eval(HIT_INIT, hit.seq);
    await this.input('Input.insertText', { text });
    return hit;
  }

  /** 在当前焦点上继续追加输入 */
  async insertText(text) {
    await this.input('Input.insertText', { text });
  }

  async press(key, modifiers = []) {
    const mask = modifiers.reduce((m, name) => m | (MOD[name] ?? 0), 0);
    const [vk, code] = KEYS[key] ?? [];
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: mask };
    const withText = key === 'Enter' ? '\r' : key === 'Tab' ? '\t' : '';
    await this.input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    if (withText) await this.input('Input.dispatchKeyEvent', { type: 'char', ...base, text: withText, unmodifiedText: withText });
    await this.input('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  /** 敲一个普通字符（keydown 事件里 key / code 齐全，用于「录制快捷键」这类监听 keydown 的界面） */
  async tapKey(key, modifiers = []) {
    const mask = modifiers.reduce((m, name) => m | (MOD[name] ?? 0), 0);
    const upper = key.toUpperCase();
    const code = /[a-z]/i.test(key) ? `Key${upper}` : key === ' ' ? 'Space' : `Digit${key}`;
    const vk = /[a-z]/i.test(key) ? upper.charCodeAt(0) : key.charCodeAt(0);
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: mask, text: key, unmodifiedText: key };
    await this.input('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
    await this.input('Input.dispatchKeyEvent', { type: 'keyUp', ...base, text: undefined, unmodifiedText: undefined });
  }

  /**
   * 单独按一下再松开一个修饰键（Meta / Shift / Control / Alt）。
   * 合成按键时修饰键标志不会产生修饰键自己的 keydown，所以要验证「Cmd 被映射成什么」得把它当成一个键来按。
   */
  async tapModifier(key) {
    const table = { Meta: ['MetaLeft', 91], Shift: ['ShiftLeft', 16], Control: ['ControlLeft', 17], Alt: ['AltLeft', 18] };
    const [code, vk] = table[key] ?? [];
    if (!code) throw new Error(`不认识的修饰键：${key}`);
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: 0, location: 1 };
    await this.input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    await this.input('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async screenshot(file) {
    const r = await this.ch.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  }

    /** 在某个容器（卡片、表格行…）里点击元素：容器的文字要包含 containerText */
  clickIn(containerSelector, containerText, selector, opts = {}) {
    return this.click(selector, { ...opts, scope: containerSelector, scopeText: containerText });
  }

  /**
   * 点一个会弹出文件选择框的按钮，并替用户把文件选进去。
   * 选择框已被拦截（见 connectRenderer），这里只是把文件交给那次弹出的选择框。
   */
  async chooseFilesWith(selector, files, opts = {}) {
    let opened = null;
    const off = this.ch.on('Page.fileChooserOpened', (params) => {
      opened = params;
    });
    try {
      const hit = await this.stableHit(selector, opts);
      this.clickAt(hit.x, hit.y);
      const deadline = Date.now() + 5000;
      while (!opened && Date.now() < deadline) await sleep(20);
      if (!opened) throw new Error(`点了 ${selector} 之后页面没有弹出文件选择框`);
      await this.ch.send('DOM.setFileInputFiles', { files, backendNodeId: opened.backendNodeId });
    } finally {
      off();
    }
  }

  /** 给 <input type="file"> 指定本地文件（不弹系统选择框） */
  async setFiles(selector, files) {
    const { root } = await this.ch.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await this.ch.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) throw new Error(`找不到文件输入框 ${selector}`);
    await this.ch.send('DOM.setFileInputFiles', { files, nodeId });
  }

  /** 第一个看得见的匹配元素的文字（隐藏的弹窗、收起的菜单不算） */
  text(selector) {
    return this.eval((sel) => {
      const el = Array.from(document.querySelectorAll(sel)).find((node) => node.getBoundingClientRect().width > 0);
      return el ? (el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim() : null;
    }, selector);
  }

  texts(selector) {
    return this.eval(
      (sel) =>
        Array.from(document.querySelectorAll(sel))
          .filter((el) => el.getBoundingClientRect().width > 0)
          .map((el) => (el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim()),
      selector,
    );
  }

  count(selector) {
    return this.eval(
      (sel) => Array.from(document.querySelectorAll(sel)).filter((el) => el.getBoundingClientRect().width > 0).length,
      selector,
    );
  }

  values(selector) {
    return this.eval((sel) => Array.from(document.querySelectorAll(sel)).map((el) => el.value), selector);
  }

  /**
   * 记录最近的鼠标 / 键盘事件（调试用）：用例失败时打印出来，
   * 一眼就能看出点击到底落在哪个元素上。
   */
  enableEventLog() {
    return this.eval(() => {
      if (!window.__e2eDialogText) {
        // 打开过的弹窗关掉以后还留在页面里（只是隐藏了）：取「当前看得见的那一个」的文字
        window.__e2eDialogText = () =>
          Array.from(document.querySelectorAll('.el-dialog'))
            .filter((el) => el.getBoundingClientRect().width > 0)
            .map((el) => el.textContent ?? '')
            .join(' ');
      }
      if (window.__events) return;
      window.__events = [];
      const note = (type) => (event) => {
        const target = event.target;
        window.__events.push(
          `${type}@${target && target.tagName}${target && target.className ? '.' + String(target.className).slice(0, 40) : ''}(${Math.round(event.clientX ?? 0)},${Math.round(event.clientY ?? 0)})${event.key ? '#' + event.key : ''}`,
        );
        if (window.__events.length > 40) window.__events.shift();
      };
      for (const type of ['pointerdown', 'click', 'keydown']) window.addEventListener(type, note(type), true);
    });
  }

  recentEvents() {
    return this.eval(() => (window.__events ?? []).slice());
  }

  /** Pinia 仓库（直接读写状态，用来准备用例和断言） */
  store(name) {
    return this.eval(
      (n) => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get(n),
      name,
    );
  }

  async state(name) {
    // 仓库里可能有运行期对象，统一按 JSON 取快照
    return this.eval((n) => {
      const s = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get(n);
      return JSON.parse(JSON.stringify(s.$state));
    }, name);
  }

  async close() {
    this.ch.close();
  }
}

const HIT_INIT = (seq) => {
  const el = document.querySelector(`[data-e2e-hit="${seq}"]`);
  if (!el) return;
  el.focus();
  if (typeof el.select === 'function') el.select();
};

/* ------------------------------ 主进程 ------------------------------ */

/** 主进程上下文里没有全局 require，统一从入口模块取 */
const E = `process.mainModule.require('electron')`;
const N = `process.mainModule.require`;

export class Main {
  constructor(channel) {
    this.ch = channel;
  }

  async eval(expression) {
    const r = await this.ch.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`主进程脚本执行失败：${(d.exception && d.exception.description) || d.text}`);
    }
    return r.result.value;
  }

  /** 把系统的「保存 / 打开」对话框换成测试实现：保存直接落盘到 saveDir，打开返回指定的文件 */
  async patchDialogs(saveDir) {
    await this.eval(`(() => {
      const E = ${E};
      const N = ${N};
      globalThis.__e2e = { saves: [], opens: [], nextOpen: [], saveDir: ${JSON.stringify(saveDir)} };
      E.dialog.showSaveDialog = async (...args) => {
        const opts = args.find((a) => a && typeof a === 'object' && !('webContents' in a)) || {};
        const name = N('path').basename(opts.defaultPath || 'e2e-file');
        globalThis.__e2e.saves.push({ defaultPath: opts.defaultPath, canceled: globalThis.__e2e.cancelSave === true });
        if (globalThis.__e2e.cancelSave === true) return { canceled: true, filePath: undefined };
        return { canceled: false, filePath: N('path').join(globalThis.__e2e.saveDir, name) };
      };
      E.dialog.showOpenDialog = async (...args) => {
        const opts = args.find((a) => a && typeof a === 'object' && !('webContents' in a)) || {};
        globalThis.__e2e.opens.push(opts);
        const file = globalThis.__e2e.nextOpen.shift();
        if (!file) return { canceled: true, filePaths: [] };
        return { canceled: false, filePaths: [file] };
      };
      return true;
    })()`);
  }

  /**
   * 把之后构建出的每份菜单模板留一份在主进程里（应用菜单、托盘菜单都走 Menu.buildFromTemplate）。
   * 托盘对象是模块私有的，自动化拿不到；留着模板就能按文字找到菜单项，直接调它的 click。
   */
  async patchMenus() {
    await this.eval(`(() => {
      const Menu = ${E}.Menu;
      if (Menu.__e2ePatched) return true;
      Menu.__e2ePatched = true;
      const build = Menu.buildFromTemplate.bind(Menu);
      Menu.buildFromTemplate = (template) => {
        globalThis.__e2eMenus = [...(globalThis.__e2eMenus ?? []), template];
        return build(template);
      };
      return true;
    })()`);
  }

  /** 下一次「打开文件」对话框返回这个文件 */
  async nextOpen(file) {
    await this.eval(`globalThis.__e2e.nextOpen.push(${JSON.stringify(file)})`);
  }

  dialogLog() {
    return this.eval(`({ saves: globalThis.__e2e.saves.slice(), opens: globalThis.__e2e.opens.length })`);
  }

  /** 主窗口状态：是否可见、是否最小化、是否全屏 */
  windowState() {
    return this.eval(`(() => {
      const win = ${E}.BrowserWindow.getAllWindows()[0];
      if (!win) return { exists: false };
      return { exists: true, visible: win.isVisible(), minimized: win.isMinimized(), fullscreen: win.isFullScreen(), bounds: win.getBounds() };
    })()`);
  }

  /** 主窗口开在哪块屏幕上：secondary 表示不是主屏的那块（副屏） */
  windowDisplay() {
    return this.eval(`(() => {
      const E = ${E};
      const win = E.BrowserWindow.getAllWindows()[0];
      const display = E.screen.getDisplayMatching(win.getBounds());
      return {
        secondary: display.id !== E.screen.getPrimaryDisplay().id,
        bounds: display.bounds,
        workArea: display.workArea,
        window: win.getBounds(),
        displays: E.screen.getAllDisplays().length,
      };
    })()`);
  }

  /** 像用户点红色关闭按钮一样关窗口（走 close 事件） */
  closeWindow() {
    return this.eval(`(() => { const win = ${E}.BrowserWindow.getAllWindows()[0]; if (win) win.close(); return true; })()`);
  }

  /** 正常退出应用：走 before-quit，侧车会被停掉 */
  quit() {
    return this.eval(`${E}.app.quit(), true`);
  }

  async close() {
    this.ch.close();
  }
}

/* ------------------------------ 启动应用与测试服务端 ------------------------------ */

/**
 * 启动应用（node_modules 里的 Electron 加载本项目）。数据目录用 --user-data-dir 隔离，
 * 不会碰用户真实的应用数据。窗口会真实显示在屏幕上。
 */
export async function launchApp({ userDataDir, cdpPort, inspectPort, env = {} }) {
  fs.mkdirSync(userDataDir, { recursive: true });
  // Windows 上 .bin 里放的是 electron.cmd，新版 Node 不带 shell 起不了 .cmd：直接用 electron 包里的可执行文件
  const electronExe = process.platform === 'win32' ? path.join(CODE_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe') : null;
  const electronBin =
    electronExe && fs.existsSync(electronExe)
      ? electronExe
      : path.join(CODE_ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'electron.cmd' : 'electron');
  const logFile = path.join(userDataDir, 'electron-output.log');
  const out = fs.createWriteStream(logFile);
  const child = spawn(
    electronBin,
    [
      `--user-data-dir=${userDataDir}`,
      `--remote-debugging-port=${cdpPort}`,
      `--inspect=${inspectPort}`,
      // 测试窗口会被别的窗口盖住：告诉内核「窗口被遮挡时不用降速」，否则画面帧率和定时器都会停，用例会误判
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      CODE_ROOT,
    ],
    { cwd: CODE_ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child.stdout.pipe(out, { end: false });
  child.stderr.pipe(out, { end: false });
  child.on('exit', () => out.end());
  return { child, logFile };
}

function tcpOpen(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.unref();
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('error', () => resolve(false));
  });
}

/** 每个测试服务端的输出流，按名字复用（重启后的同名服务端接着写同一个文件） */
const serverLogs = new Map();

/**
 * 测试服务端的输出另外落一份盘：<系统临时目录>/openvnc-e2e/server-logs/<名字>.log。
 * 服务端的报错平时只在它启动失败时才打印；用例中途失败后，回头还能看到它当时报了什么。
 */
function serverLog(label) {
  let stream = serverLogs.get(label);
  if (!stream) {
    const dir = path.join(os.tmpdir(), 'openvnc-e2e', 'server-logs');
    fs.mkdirSync(dir, { recursive: true });
    stream = fs.createWriteStream(path.join(dir, `${label.replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, '-')}.log`), { flags: 'a' });
    serverLogs.set(label, stream);
  }
  return stream;
}

/**
 * 启动一个 Python 测试服务端并等它就绪。
 * 给出 port 时等到端口可以连通为止；否则等它在 stdout 打出 {"type":"ready"} 行。
 */
export async function startPython(args, { cwd = path.join(CODE_ROOT, 'backend'), label = 'python', port = 0 } = {}) {
  const python = path.join(
    CODE_ROOT,
    'backend',
    '.venv',
    process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
  );
  const child = spawn(python, ['-W', 'ignore', ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const log = serverLog(label);
  log.write(`\n===== ${new Date().toISOString()} 启动（pid ${child.pid}）=====\n`);
  const note = (chunk) => {
    output += chunk;
    log.write(chunk);
  };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', note);
  const ready = await new Promise((resolve, reject) => {
    // 没就绪就抛错之前先把自己的子进程收掉，不给外面留孤儿进程
    const fail = (err) => {
      clearTimeout(timer);
      child.kill('SIGTERM');
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error(`${label} 20 秒内没有就绪\n${output.slice(-1500)}`)), 20_000);
    child.on('exit', (code) => {
      fail(new Error(`${label} 启动后立即退出（code=${code}）\n${output.slice(-1500)}`));
    });
    const done = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    if (port) {
      const poll = async () => {
        while (!(await tcpOpen(port))) await sleep(150);
        done({ port });
      };
      void poll().catch(() => undefined);
      return;
    }
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        try {
          const msg = JSON.parse(line);
          if (msg.type === 'ready') done(msg);
        } catch {
          /* 非 JSON 行（访问日志等）忽略 */
        }
      }
    });
  });
  return { child, ready };
}

export function stopProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 忽略 */
      }
      resolve();
    }, 4000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}
