/**
 * 远程会话：连接与密码、画面与 HUD、画质 / 缩放 / 只读、组合键 / 宏 / 快捷键录制、
 * 截图（保存 / 复制到剪贴板）、屏幕标注、录屏、分辨率（预设 / 自定义 / 跟随窗口）、沉浸全屏（工具条顶边唤出）、
 * 滚轮速度、键盘直通（含长按重复）、F11 全屏键、生产环境确认、连接失败对话框、Cmd/Ctrl + K。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  addConnection,
  canvasCenter,
  closedPort,
  connect,
  connectFromCard,
  openSession,
  recordKeys,
  recordPointers,
  reloadConnections,
  resizedTo,
  SECRETS_FILE,
  tabSnapshot,
  updateSettings,
  waitConnected,
  waitDialogClosed,
  waitMessage,
  waitMessagesCleared,
} from '../helpers.mjs';

export const title = '远程会话';

const KEYSYM = { CTRL: 65507, ALT: 65513, SUPER: 65515, SHIFT: 65505, DEL: 65535, R: 114, L: 108, Q: 113, TAB: 65289 };
/** 出厂预置的组合键条数 */
const DEFAULT_SHORTCUTS = 9;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const E = `process.mainModule.require('electron')`;

/** 一次「组合键」发到远程的事件：按下的键、松开的键、是否先全部按下再全部松开 */
function parseCombo(events) {
  const downs = [];
  const ups = [];
  let sawUp = false;
  let ordered = true;
  for (const event of events) {
    if (event[0] === '+') {
      if (sawUp) ordered = false;
      downs.push(Number(event.slice(1)));
    } else {
      sawUp = true;
      ups.push(Number(event.slice(1)));
    }
  }
  return { downs: downs.sort((a, b) => a - b), ups: ups.sort((a, b) => a - b), ordered };
}

/** 悬停打开工具栏下拉并点一项（工具栏的下拉默认是悬停触发） */
/** 悬停工具栏的某一项打开下拉菜单，再点菜单里的一项（弹不出来会挪开鼠标重试，见 lib 的 hoverAndClick） */
async function toolMenu(app, itemText, optionText, exact = false) {
  await app.hoverAndClick('.session-view .fb-item', { text: itemText }, '.el-dropdown-menu__item', { text: optionText, exact });
}

async function onlySavedFile(t, extension) {
  const deadline = Date.now() + 8000;
  let last = -1;
  let stable = 0;
  while (Date.now() < deadline) {
    const names = fs.readdirSync(t.env.saveDir).filter((name) => name.endsWith(extension));
    if (names.length === 1) {
      const size = fs.statSync(path.join(t.env.saveDir, names[0])).size;
      stable = size === last ? stable + 1 : 0;
      last = size;
      if (stable >= 3 && size > 0) return path.join(t.env.saveDir, names[0]);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`保存目录里 8 秒内没有写完 .${extension} 文件`);
}

function pngSize(buffer) {
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

let prepared = null;

/** 建好用例要用的几条连接。只跑别的分组时不会进到这里，所以推迟到第一个用例开头再准备 */
function prepare(t) {
  prepared ??= (async () => {
    const port = t.env.vncPort;
    await addConnection(t, { name: '会话-带密码', port: t.env.vncAuthPort, env: 'home' });
    await addConnection(t, { name: '会话-免密', port, env: 'test' });
    await addConnection(t, { name: '会话-生产', port, env: 'prod' });
    await addConnection(t, { name: '会话-离线', port: await closedPort(), env: 'office' });
    await addConnection(t, {
      name: '会话-经跳板',
      port,
      env: 'pre',
      sshTunnel: true,
      sshHost: '127.0.0.1',
      sshPort: t.env.sshPort,
      sshUser: 'tester',
    });
    await updateSettings(t, { retryTimes: 3, retryInterval: 1, autoLock: 0 });
  })();
  return prepared;
}

export async function run(t) {
  const { app } = t;

  await t.test('连接要密码的主机：输错一次、输对后保存到系统密钥库，之后不再询问', async () => {
    await prepare(t);
    await connectFromCard(app, '会话-带密码');
    await app.waitFor(() => window.__e2eDialogText().includes('输入连接密码'), { label: '密码弹窗' });
    await app.type('.el-dialog input[type="password"]', 'wrong-password');
    await app.click('.el-dialog button', { text: '连接', exact: true });
    await app.waitFor(() => window.__e2eDialogText().includes('认证失败'), { label: '提示密码被拒绝' });
    await app.type('.el-dialog input[type="password"]', 'demo123');
    // 「保存到系统密钥库」默认勾选
    t.equal(await app.eval(() => document.querySelector('.el-dialog .el-checkbox.is-checked') !== null), true, '保存开关默认勾选');
    await app.click('.el-dialog button', { text: '连接', exact: true });
    const tab = await waitConnected(app, '会话-带密码');
    const raw = fs.readFileSync(SECRETS_FILE, 'utf8');
    t.expect(raw.includes(`conn:${tab.connectionId}:password`), '密码没有写进密钥库');
    t.expect(!raw.includes('demo123'), '密钥库文件里出现了明文密码');
    t.equal(tab.readOnly, false, '非生产环境默认可控制');
    return `${tab.width}×${tab.height}`;
  });

  await t.test('画面、HUD 与标签：出帧、编码与延迟', async () => {
    await prepare(t);
    const tab = await openSession(t, '会话-带密码');
    t.equal(tab.width, 1024, '远程宽度');
    t.equal(tab.height, 768, '远程高度');
    await app.waitFor(() => (document.querySelector('.hud-footer')?.textContent ?? '').match(/[1-9]\d* FPS/), { label: 'HUD 帧率大于 0' });
    const hud = await app.text('.hud-footer');
    t.expect(hud.includes('响应') && hud.includes('下行'), `HUD 缺少响应 / 下行：${hud}`);
    t.expect(hud.includes('可控制'), 'HUD 应显示可控制');
    const canvas = await app.eval(() => {
      const el = document.querySelector('.canvas-frame canvas:not(.annot-canvas)');
      return el ? { width: el.width, height: el.height } : null;
    });
    t.expect(canvas && canvas.width === 1024 && canvas.height === 768, `画布尺寸：${JSON.stringify(canvas)}`);
    await app.waitFor(() => /\d+ ms/.test(document.querySelector('.tab-session .tab-latency')?.textContent ?? ''), { label: '标签上显示延迟' });
    const sessionTab = await app.text('.tab-session');
    t.expect(sessionTab.includes('会话-带密码'), `标签文字：${sessionTab}`);
    const envBar = await app.eval(() => document.querySelector('.tab-session .tab-env')?.className ?? '');
    t.expect(envBar.includes('env-home'), `标签环境色条：${envBar}`);
    // 点性能面板
    await app.click('.session-view .fb-item', { text: '性能', exact: true });
    const perf = await app.text('.perf-panel');
    t.expect(perf.includes('前端 FPS') && perf.includes('编码'), `性能面板：${perf}`);
    return hud.slice(0, 50);
  });

  await t.test('设置项生效：关掉 HUD 就没有底栏；光标模式改了，已连接的会话立刻跟着变', async () => {
    await prepare(t);
    await openSession(t, '会话-免密');
    const CANVAS = '.canvas-frame canvas:not(.annot-canvas)';
    const cursorOf = () => app.eval((selector) => getComputedStyle(document.querySelector(selector)).cursor, CANVAS);
    t.equal(await cursorOf(), 'default', '默认显示本机光标');
    t.expect((await app.count('.hud-footer')) === 1, '默认显示底部 HUD');

    await app.click('.top-actions button', { index: 3 });
    await app.waitFor(() => !!document.querySelector('.settings-tabs'), { label: '设置页' });
    await app.click('.settings-tabs .el-tabs__item', { text: '会话与画质' });
    await app.clickIn('.setting-row', '显示底部 HUD', '.el-switch');
    await app.clickIn('.setting-row', '光标模式', '.el-select');
    await app.click('.el-select-dropdown__item', { text: '远程画面里的光标', exact: true });

    // 回到会话：会话一直开着，设置是即时生效的
    await app.click('.tabbar .tab-item', { text: '会话-免密' });
    await app.waitFor(() => !document.querySelector('.hud-footer'), { label: 'HUD 收起' });
    t.equal(await cursorOf(), 'none', '光标模式「远程」：本机光标隐藏');
    const settings = (await app.state('settings')).settings;
    t.equal(settings.showHud, false, 'HUD 开关已落库');
    t.equal(settings.cursorMode, 'remote', '光标模式已落库');

    // 选回「本地光标」、打开 HUD：立刻恢复
    await app.click('.top-actions button', { index: 3 });
    await app.waitFor(() => !!document.querySelector('.settings-tabs'), { label: '设置页' });
    await app.click('.settings-tabs .el-tabs__item', { text: '会话与画质' });
    await app.clickIn('.setting-row', '光标模式', '.el-select');
    await app.click('.el-select-dropdown__item', { text: '隐藏光标', exact: true });
    await app.click('.tabbar .tab-item', { text: '会话-免密' });
    await app.waitFor(() => getComputedStyle(document.querySelector('.canvas-frame canvas:not(.annot-canvas)')).cursor === 'none', { label: '隐藏光标生效' });
    t.equal((await app.state('settings')).settings.cursorMode, 'hide', '「隐藏」同样是不显示本机光标');
    await updateSettings(t, { showHud: true, cursorMode: 'local' });
    await app.waitFor(() => getComputedStyle(document.querySelector('.canvas-frame canvas:not(.annot-canvas)')).cursor === 'default', { label: '光标恢复显示' });
    return 'HUD 开关、三种光标模式都即时生效';
  });

  await t.test('最近连接：连过的主机马上出现在「最近连接」里（数量和列表），刚连的排在最前', async () => {
    await prepare(t);
    // 整套用例跑下来，前面已经连过不少主机：这里用两台全新的主机，只看数量的变化
    await addConnection(t, { name: '最近-A', port: t.env.vncPort, env: 'test' });
    await addConnection(t, { name: '最近-B', port: t.env.vncPort, env: 'test' });
    await reloadConnections(app);
    const recentCount = () =>
      app.eval(() => {
        const item = Array.from(document.querySelectorAll('.sidebar .nav-item')).find((el) => el.textContent.includes('最近连接'));
        return Number(item?.querySelector('.nav-pill')?.textContent.trim() ?? -1);
      });
    const waitRecent = (expected) =>
      app.waitFor(
        (value) => {
          const item = Array.from(document.querySelectorAll('.sidebar .nav-item')).find((el) => el.textContent.includes('最近连接'));
          return item?.querySelector('.nav-pill')?.textContent.trim() === String(value);
        },
        { label: `「最近连接」的数量变成 ${expected}` },
        expected,
      );
    const backToCenter = async () => {
      await app.click('.tabbar .tab-item', { text: '连接中心' });
      await app.waitFor(() => document.querySelectorAll('.host-card').length > 0, { label: '回到连接中心' });
    };
    await app.click('.tabbar .tab-item', { text: '连接中心' });
    await app.waitFor(() => document.querySelectorAll('.host-card').length > 0, { label: '连接中心' });
    const before = await recentCount();
    t.expect(before >= 0, `侧栏有「最近连接」的数量：${before}`);

    await openSession(t, '最近-A');
    await backToCenter();
    await waitRecent(before + 1);
    await openSession(t, '最近-B');
    await backToCenter();
    await waitRecent(before + 2);

    await app.click('.sidebar .nav-item', { text: '最近连接' });
    await app.waitFor((count) => document.querySelectorAll('.host-card').length === count, { label: '最近连接列表' }, before + 2);
    const names = await app.texts('.host-card');
    t.expect(names[0].includes('最近-B') && names[1].includes('最近-A'), `刚连的排在最前：${names.slice(0, 2).map((n) => n.replace(/\s+/g, ' ').slice(0, 20)).join(' | ')}`);
    await app.click('.sidebar .nav-item', { text: '全部主机' });
    return `${before} → ${before + 2}，刚连的排在最前`;
  });

  await t.test('画质 / 缩放 / 只读观察', async () => {
    await prepare(t);
    await openSession(t, '会话-带密码');
    await toolMenu(app, '画质：', '极速省流');
    await app.waitFor(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs.find((x) => x.name === '会话-带密码').quality === 'low', { label: '切到极速省流' });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    let tab = await tabSnapshot(app, '会话-带密码');
    t.equal(tab.status, 'connected', '切换画质后会话仍在线');
    t.expect(tab.stats.fps > 0, `切换画质后仍有画面（后端帧率 ${tab.stats.fps}）`);
    await toolMenu(app, '画质：', '原画无损');
    await app.waitFor(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs.find((x) => x.name === '会话-带密码').quality === 'lossless', { label: '切到原画无损' });

    for (const [label, value] of [
      ['1:1 原始像素', '100%'],
      ['铺满窗口', 'fill'],
      ['自适应窗口', 'auto'],
    ]) {
      await toolMenu(app, '缩放：', label);
      await app.waitFor(
        (expected) => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs.find((x) => x.name === '会话-带密码').scale === expected,
        { label: `缩放切到 ${label}` },
        value,
      );
    }

    await app.click('.session-view .fb-item', { text: '控制中', exact: true });
    tab = await tabSnapshot(app, '会话-带密码');
    t.equal(tab.readOnly, true, '点一下进入只读');
    t.equal(await app.eval(() => document.querySelector('.canvas-frame').classList.contains('readonly')), true, '画面标记为只读');
    await app.click('.session-view .fb-item', { text: '只读观察中', exact: true });
    t.equal((await tabSnapshot(app, '会话-带密码')).readOnly, false, '再点一下恢复控制');
    return '4 档画质、3 种缩放、只读开关';
  });

  await t.test('组合键 / 自定义快捷键录制 / 宏 / 中文输入：实际发到远程的按键', async () => {
    await prepare(t);
    await openSession(t, '会话-带密码');
    await recordKeys(app);
    await toolMenu(app, '组合键', 'Ctrl+Alt+Del');
    let combo = parseCombo(await app.eval(() => window.__keys.splice(0)));
    t.equal(JSON.stringify(combo.downs), JSON.stringify([KEYSYM.CTRL, KEYSYM.ALT, KEYSYM.DEL]), 'Ctrl+Alt+Del 按下的键');
    t.equal(JSON.stringify(combo.ups), JSON.stringify([KEYSYM.CTRL, KEYSYM.ALT, KEYSYM.DEL]), 'Ctrl+Alt+Del 松开的键');
    t.expect(combo.ordered, '应当先全部按下再全部松开');
    await toolMenu(app, '组合键', 'Win+L 锁屏');
    combo = parseCombo(await app.eval(() => window.__keys.splice(0)));
    t.equal(JSON.stringify(combo.downs), JSON.stringify([KEYSYM.L, KEYSYM.SUPER]), 'Win+L 按下的键');

    // 设置里录一个自定义快捷键、加一个宏
    await app.click('.tabbar .tab-item', { text: '设置' });
    await app.waitFor(() => !!document.querySelector('.settings-tabs'), { label: '设置页' });
    await app.click('.settings-tabs .el-tabs__item', { text: '快捷键与宏' });
    await app.click('.settings-wrap button', { text: '添加快捷键', exact: true });
    await app.waitFor(
      () => Array.from(document.querySelectorAll('.settings-wrap .el-table button')).some((b) => b.textContent.includes('按下组合键')),
      { label: '进入录制状态' },
    );
    // 录制用的隐藏输入框必须自己拿到焦点，否则按键落在刚才点的按钮上
    t.equal(await app.eval(() => document.activeElement?.tagName), 'INPUT', '进入录制状态后焦点在录制输入框里');
    await app.tapKey('Q', ['ctrl', 'shift']);
    await app.waitFor(
      () => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings').settings.shortcuts.some((s) => s.keys === 'Ctrl+Shift+Q'),
      { label: '录到 Ctrl+Shift+Q' },
    );
    // 快捷键表里原有几条预置项，新加的那条在最后一行（设置页里还有别的表，只数看得见的这张）
    const shortcutRows = await app.eval(() => {
      const tables = Array.from(document.querySelectorAll('.settings-wrap .el-table')).filter(
        (el) => el.getBoundingClientRect().width > 0 && (el.innerText ?? '').includes('组合键'),
      );
      return tables[0].querySelectorAll('tbody tr').length;
    });
    t.equal(shortcutRows, DEFAULT_SHORTCUTS + 1, '新加的快捷键排在预置项后面');
    await app.type('.settings-wrap .el-table tbody tr input', '打开任务管理器', { scope: '.el-table', scopeText: '组合键', index: shortcutRows - 1 });
    await app.click('.settings-wrap button', { text: '添加宏', exact: true });
    await app.type('.settings-wrap .el-table input', '重启服务', { scope: '.el-table', scopeText: '组合键序列' });
    await app.type('.settings-wrap .el-table .mono input', 'win+r,win+l', { scope: '.el-table', scopeText: '组合键序列' });
    await app.waitFor(
      () => {
        const macros = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings').settings.macros;
        return macros.length === 1 && macros[0].name === '重启服务' && macros[0].keys.join(',') === 'win+r,win+l';
      },
      { label: '宏保存到设置' },
    );

    // 回到会话：自定义快捷键出现在组合键菜单里，宏有独立的菜单
    await app.click('.tab-session', { text: '会话-带密码' });
    await app.waitFor(() => !!document.querySelector('.session-view'), { label: '回到会话' });
    await app.eval(() => window.__patchKeys());
    await toolMenu(app, '组合键', '打开任务管理器');
    combo = parseCombo(await app.eval(() => window.__keys.splice(0)));
    t.equal(JSON.stringify(combo.downs), JSON.stringify([KEYSYM.Q, KEYSYM.SHIFT, KEYSYM.CTRL]), '自定义快捷键 Ctrl+Shift+Q（Shift 没丢）');
    await toolMenu(app, '宏', '重启服务');
    const events = await app.eval(() => window.__keys.splice(0));
    const first = parseCombo(events.slice(0, 4));
    const second = parseCombo(events.slice(4));
    t.equal(JSON.stringify([first.downs, second.downs]), JSON.stringify([[KEYSYM.R, KEYSYM.SUPER], [KEYSYM.L, KEYSYM.SUPER]]), '宏按顺序发送 win+r、win+l');
    t.equal(events.length, 8, '宏一共 8 个按键事件');

    t.equal(
      await app.eval(() => Array.from(document.querySelectorAll('.session-view .fb-item')).some((el) => el.textContent.includes('发送中文文本'))),
      false,
      '工具条上没有「发送中文文本」了（平时直接打字，中文由远程的输入法输入）',
    );
    return `组合键、快捷键、宏都按预期发出`;
  });

  await t.test('截图：保存 PNG（主机名_时间戳）、复制到剪贴板、取消保存', async () => {
    await prepare(t);
    await openSession(t, '会话-带密码');
    fs.rmSync(t.env.saveDir, { recursive: true, force: true });
    fs.mkdirSync(t.env.saveDir, { recursive: true });
    await app.click('.session-view .fb-item', { text: '截图', exact: true });
    await waitMessage(app, '截图已保存');
    const file = await onlySavedFile(t, '.png');
    const png = fs.readFileSync(file);
    t.equal(png.subarray(1, 4).toString('latin1'), 'PNG', 'PNG 文件头');
    t.expect(path.basename(file).startsWith('会话-带密码_'), `文件名：${path.basename(file)}`);
    t.equal(JSON.stringify(pngSize(png)), JSON.stringify({ width: 1024, height: 768 }), '截图尺寸等于远程分辨率');

    await app.click('.session-view .fb-caret');
    await app.click('.el-dropdown-menu__item', { text: '复制到剪贴板', exact: true });
    await waitMessage(app, '截图已复制到剪贴板');
    const clip = await t.main.eval(`(async () => {
      const items = await process.mainModule.require('electron').clipboard.read();
      const item = items.find((entry) => entry.types.includes('image/png'));
      if (!item) return { types: items.map((entry) => entry.types) };
      const blob = await item.getType('image/png');
      return { size: blob.size };
    })()`);
    t.expect(clip.size > 5000, `剪贴板里应有 PNG 图片：${JSON.stringify(clip)}`);

    await t.main.eval('globalThis.__e2e.cancelSave = true');
    await app.click('.session-view .fb-item', { text: '截图', exact: true });
    await waitMessage(app, '已取消保存');
    await t.main.eval('globalThis.__e2e.cancelSave = false');
    return `${png.length} 字节 PNG，剪贴板图片 ${clip.size} 字节`;
  });

  await t.test('录屏：录 3 秒保存为 MP4', async () => {
    await prepare(t);
    await openSession(t, '会话-带密码');
    fs.rmSync(t.env.saveDir, { recursive: true, force: true });
    fs.mkdirSync(t.env.saveDir, { recursive: true });
    await app.click('.session-view .fb-item', { text: '录屏', exact: true });
    await waitMessage(app, '录屏已开始');
    t.equal((await tabSnapshot(app, '会话-带密码')).recording, true, '标签标记为录制中');
    await new Promise((resolve) => setTimeout(resolve, 3200));
    await app.click('.session-view .fb-item', { text: '停止录屏', exact: true });
    await waitMessage(app, '录屏已保存', 12000);
    const file = await onlySavedFile(t, '.mp4');
    const head = fs.readFileSync(file).subarray(0, 16);
    t.equal(head.subarray(4, 8).toString('latin1'), 'ftyp', 'MP4 文件头');
    t.expect(fs.statSync(file).size > 8000, `录屏文件过小：${fs.statSync(file).size}`);
    t.equal((await tabSnapshot(app, '会话-带密码')).recording, false, '录制状态已清除');
    return `${Math.round(fs.statSync(file).size / 1024)} KB`;
  });

  await t.test('远程分辨率：预设、自定义、跟随窗口大小', async () => {
    await prepare(t);
    await openSession(t, '会话-带密码');
    // 当前是 1024×768：先从预设里挑一个别的
    await toolMenu(app, '分辨率', '1280 × 720');
    await waitMessage(app, '远程分辨率已调整为 1280×720');
    let tab = await resizedTo(app, '会话-带密码', 1280, 720);
    // 等上一条提示消失，再点当前这个预设：尺寸没变，不该再发一次请求、也不该弹提示
    await app.waitFor(() => document.querySelectorAll('.el-message').length === 0, { label: '上一条提示消失', timeout: 8000 });
    await toolMenu(app, '分辨率', '1280 × 720');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    t.equal(await app.eval(() => document.querySelectorAll('.el-message').length), 0, '尺寸没变时不应弹提示');

    await toolMenu(app, '分辨率', '自定义…', true);
    await app.waitFor(() => !!document.querySelector('.el-message-box'), { label: '自定义分辨率输入框' });
    await app.type('.el-message-box input', '800x600');
    await app.click('.el-message-box button', { text: '调整', exact: true });
    await waitMessage(app, '远程分辨率已调整为 800×600');
    tab = await resizedTo(app, '会话-带密码', 800, 600);
    t.equal(`${tab.width}x${tab.height}`, '800x600', '自定义分辨率');

    // 自定义格式写错：输入框直接拦下
    await toolMenu(app, '分辨率', '自定义…', true);
    await app.waitFor(() => !!document.querySelector('.el-message-box'), { label: '自定义分辨率输入框' });
    await app.type('.el-message-box input', ' abc ');
    await app.waitFor(() => (document.querySelector('.el-message-box')?.textContent ?? '').includes('格式应为'), { label: '格式错误提示' });
    await app.click('.el-message-box button', { text: '调整', exact: true });
    await new Promise((resolve) => setTimeout(resolve, 500));
    t.expect(await app.eval(() => !!document.querySelector('.el-message-box')?.getBoundingClientRect().width), '格式不对时点「调整」不应关掉输入框');
    t.equal((await tabSnapshot(app, '会话-带密码')).width, 800, '格式不对时不应改动远程分辨率');
    await app.click('.el-message-box button', { text: '取消', exact: true });
    await app.waitFor(() => !document.querySelector('.el-message-box')?.getBoundingClientRect().width, { label: '输入框关闭' });

    // 跟随窗口：调大应用窗口，远程分辨率跟着变大，而且不逐次弹提示
    await t.main.eval(`process.mainModule.require('electron').BrowserWindow.getAllWindows()[0].setContentSize(1280, 820)`);
    await toolMenu(app, '分辨率', '跟随窗口大小自动调整');
    await app.waitFor(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs.find((x) => x.name === '会话-带密码').followResize === true, { label: '打开跟随窗口' });
    await t.main.eval(`process.mainModule.require('electron').BrowserWindow.getAllWindows()[0].setContentSize(1560, 980)`);
    tab = await app.waitFor(
      () => {
        const current = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs.find((x) => x.name === '会话-带密码');
        return current.width > 1100 ? JSON.parse(JSON.stringify(current)) : null;
      },
      { timeout: 10000, label: '远程分辨率跟着窗口变大' },
    );
    t.expect(tab.width >= 1250 && tab.width <= 1560, `跟随后的宽度：${tab.width}`);
    t.expect(tab.height >= 700 && tab.height <= 980, `跟随后的高度：${tab.height}`);
    const toasts = await app.eval(() => Array.from(document.querySelectorAll('.el-message')).map((el) => el.textContent));
    t.expect(!toasts.some((text) => text.includes('远程分辨率已调整为')), `跟随模式下不应弹提示：${toasts.join('|')}`);
    // 两秒后尺寸不再变化（没有来回拉锯）
    await new Promise((resolve) => setTimeout(resolve, 2200));
    const settled = await tabSnapshot(app, '会话-带密码');
    t.equal(`${settled.width}x${settled.height}`, `${tab.width}x${tab.height}`, '尺寸稳定下来');
    await toolMenu(app, '分辨率', '跟随窗口大小自动调整');
    await app.waitFor(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs.find((x) => x.name === '会话-带密码').followResize === false, { label: '关闭跟随窗口' });
    await t.main.eval(`process.mainModule.require('electron').BrowserWindow.getAllWindows()[0].setContentSize(1280, 820)`);
    return `${tab.width}×${tab.height}`;
  });

  /** 用例中途失败时也把全屏退掉，不然后面的用例找不到被收起的标签栏 */
  const leaveFullscreen = async (t) => {
    if ((await t.main.windowState()).fullscreen) await t.main.eval(`${E}.BrowserWindow.getAllWindows()[0].setFullScreen(false)`);
  };

  await t.test('全屏：整屏只有远程桌面；工具条只在鼠标贴到顶边时出现、离开后到点收起、停留时间可设置、可固定', async () => {
    await prepare(t);
    await openSession(t, '会话-带密码');
    try {
        await app.click('.session-view .fb-item', { text: '全屏', exact: true });
        t.equal((await t.main.windowState()).fullscreen, true, '进入全屏');
        const layout = await app.waitFor(
        () => {
          if (!document.querySelector('.shell')?.classList.contains('immersive')) return null;
          const stage = document.querySelector('.canvas-stage');
          const frame = document.querySelector('.canvas-frame');
          if (!stage || !frame) return null;
          const s = stage.getBoundingClientRect();
          const f = frame.getBoundingClientRect();
          const round = (r) => [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
          return {
            titlebar: !!document.querySelector('.titlebar'),
            tabbar: !!document.querySelector('.tabbar'),
            stage: round(s),
            frame: round(f),
            viewport: [innerWidth, innerHeight],
            stagePadding: getComputedStyle(stage).padding,
            frameRadius: getComputedStyle(frame).borderRadius,
            frameBorder: getComputedStyle(frame).borderTopWidth,
            // 远程桌面的宽高比和屏幕不一样时会留黑边，所以只要求有一边贴满
            fills: f.height >= s.height - 1 || f.width >= s.width - 1,
            toolbarOverlays: getComputedStyle(document.querySelector('.float-toolbar-wrap')).position,
          };
        },
        { label: '进入沉浸全屏' },
      );
      t.equal(layout.titlebar, false, '全屏时标题栏收起');
      t.equal(layout.tabbar, false, '全屏时标签栏收起');
      t.equal(JSON.stringify(layout.stage), JSON.stringify([0, 0, layout.viewport[0], layout.viewport[1]]), '画面区域铺满整个窗口');
      t.equal(layout.stagePadding, '0px', '画面区域不留内边距');
      t.equal(layout.frameBorder, '0px', '画面没有边框');
      t.equal(layout.frameRadius, '0px', '画面没有圆角');
      t.expect(layout.fills, `远程画面应当贴满画面区域至少一边：画面 ${layout.frame}，区域 ${layout.stage}`);
      t.equal(layout.toolbarOverlays, 'absolute', '工具条悬浮在画面上，不占画面的高度');
      // macOS 上 F11 被系统的「显示桌面」占着（端到端里对着假的偏好域名，默认就是占着）：工具条上有让出来的入口；别的平台没有
      t.equal(
        await app.eval(() => Array.from(document.querySelectorAll('.session-view .fb-item')).some((el) => el.textContent.includes('F11 被系统占用'))),
        process.platform === 'darwin',
        process.platform === 'darwin' ? 'macOS：工具条上有「F11 被系统占用」的入口' : '别的平台没有这一项',
      );
      t.equal(
        await app.eval(() => getComputedStyle(document.querySelector('.float-toolbar-wrap')).pointerEvents),
        'none',
        '工具条外层不挡远程画面（只有工具条本身能点）',
      );
      t.equal(
        await app.eval(() => getComputedStyle(document.querySelector('.float-toolbar')).pointerEvents),
        'auto',
        '工具条本身可以点',
      );
      const isHidden = () => app.eval(() => document.querySelector('.float-toolbar-wrap').classList.contains('is-hidden'));
      const shown = (label) => app.waitFor(() => !document.querySelector('.float-toolbar-wrap').classList.contains('is-hidden'), { label });
      const gone = (label, timeout = 6000) =>
        app.waitFor(() => document.querySelector('.float-toolbar-wrap').classList.contains('is-hidden'), { timeout, label });
      const setLinger = async (seconds) => {
        await updateSettings(t, { toolbarLinger: seconds });
        await app.waitFor(
          (value) => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings').settings.toolbarLinger === value,
          { label: `工具条停留时间设成 ${seconds} 秒` },
          seconds,
        );
      };
      const center = await canvasCenter(app);
      await shown('进全屏时工具条先出来');
      // 鼠标离开工具条：从离开那一刻起，过了停留时间（默认 2 秒）就收起
      await app.moveTo(center.x, center.y);
      await gone('鼠标离开后工具条收起');
      // 在画面里怎么动鼠标都不出现（以前一动就出来）
      await app.moveTo(center.x - 120, center.y + 80);
      await app.moveTo(center.x + 120, center.y - 80);
      await sleep(700);
      t.equal(await isHidden(), true, '鼠标在画面里动，工具条不出现');
      // 贴到画面顶边：出现
      await app.moveTo(center.x, 1);
      await shown('鼠标贴到画面顶边，工具条出现');
      await app.moveTo(center.x, center.y);
      await gone('离开顶边和工具条后收起');
      // 停留时间可以设置：1 秒
      await setLinger(1);
      await app.moveTo(center.x, 1);
      await shown('顶边唤出');
      await sleep(400); // 等淡入动画走完再量位置
      const item = await app.eval(() => {
        const r = document.querySelector('.session-view .fb-item').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      await app.moveTo(item.x, item.y);
      await sleep(2500);
      t.equal(await isHidden(), false, '鼠标停在工具条上：过了停留时间也不收');
      await app.moveTo(center.x, center.y);
      await gone('停留 1 秒：离开后很快收起', 3000);
      // 调成 5 秒：离开 3 秒还在，5 秒后才收
      await setLinger(5);
      await app.moveTo(center.x, 1);
      await shown('顶边唤出');
      await app.moveTo(center.x, center.y);
      await sleep(3000);
      t.equal(await isHidden(), false, '停留 5 秒：离开 3 秒还在');
      await gone('停留 5 秒：到点收起', 8000);
      await setLinger(2);
      // 固定住以后一直不收
      await app.moveTo(center.x, 1);
      await shown('顶边唤出');
      await app.click('.session-view .fb-item', { text: '固定工具条', exact: true });
      await app.moveTo(center.x, center.y);
      await sleep(3000);
      t.expect(!(await isHidden()), '固定后不应自动隐藏');
      await app.click('.session-view .fb-item', { text: '退出全屏', exact: true });
      t.equal((await t.main.windowState()).fullscreen, false, '退出全屏');
      await app.waitFor(() => !!document.querySelector('.tabbar') && !!document.querySelector('.titlebar'), { label: '退出后标题栏、标签栏回来' });
      t.equal(await app.eval(() => getComputedStyle(document.querySelector('.float-toolbar-wrap')).position), 'static', '退出后工具条回到文档流里，不再悬浮');
      return `窗口 ${layout.viewport.join('×')}，画面 ${layout.frame[2]}×${layout.frame[3]}；顶边唤出 / 到点收起 / 固定`;
    } finally {
      await leaveFullscreen(t);
    }
  });

  await t.test('全屏：用菜单切换后按钮状态同步；「会话」菜单在全屏时切换会话', async () => {
    await prepare(t);
    await openSession(t, '会话-带密码');
    await connect(t, '会话-免密');
    await waitConnected(app, '会话-免密');
    try {
      const isMac = process.platform === 'darwin';
      // 相当于用应用菜单切到全屏：macOS 另外给了一条 F11 菜单项，直接点它的处理函数
      // （合成的按键事件走不到系统的菜单快捷键，所以不按键盘，而是调菜单项）
      const entered = await t.main.eval(`(() => {
        const E = ${E};
        const menu = E.Menu.getApplicationMenu();
        const item = ${isMac} ? menu.getMenuItemById('fullscreen-f11') : null;
        if (item) { if (item.accelerator !== 'F11') return { ok: false, reason: 'accelerator=' + item.accelerator }; item.click(); return { ok: true, via: 'f11-menu' }; }
        E.BrowserWindow.getAllWindows()[0].setFullScreen(true);
        return { ok: true, via: 'direct' };
      })()`);
      t.expect(entered.ok, `macOS 的 F11 菜单项：${JSON.stringify(entered)}`);
      t.equal((await t.main.windowState()).fullscreen, true, `${entered.via === 'f11-menu' ? '菜单里的 F11' : '主进程'}切到全屏`);
      await app.waitFor(() => document.querySelector('.shell')?.classList.contains('immersive'), { label: '界面进入沉浸全屏' });
      t.equal(
        await app.eval(() => Array.from(document.querySelectorAll('.session-view .fb-item')).some((el) => el.textContent.trim() === '退出全屏')),
        true,
        '不是用按钮进的全屏，工具条上的按钮也显示「退出全屏」',
      );
      // 两个会话都开着：工具条上有「会话」菜单，当前是「会话-免密」
      const activeName = () => app.eval(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabBySession(document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('ui').activeSessionId)?.name);
      t.equal(await activeName(), '会话-免密', '起点是最后打开的会话');
      await toolMenu(app, '会话', '会话-带密码');
      await app.waitFor(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('ui').activeSessionId === document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs.find((item) => item.name === '会话-带密码').sessionId, { label: '切到另一个会话' });
      t.equal(await activeName(), '会话-带密码', '不退出全屏就切到了另一个会话');
      t.equal((await t.main.windowState()).fullscreen, true, '切换会话不影响全屏');
      // 用视图菜单退出：同样要同步到按钮。
      // macOS 上「进入 / 退出全屏」这一项是系统原生处理的（相当于点绿色的全屏按钮），脚本调不到它的处理函数，
      // 所以 macOS 上用菜单里的 F11 那一项退出——它和原生那一项做的是同一件事：切换窗口全屏。
      // Windows / Linux 上这一项按角色生成，处理函数要调用方把「焦点窗口」传进来（菜单真正触发时系统会传）。
      // 退出有一小段动画，所以每 100 毫秒采一次样，看状态怎么变
      const exitInfo = await t.main.eval(`(async () => {
        const E = ${E};
        const win = E.BrowserWindow.getAllWindows()[0];
        const menu = E.Menu.getApplicationMenu();
        if (${isMac}) {
          menu.getMenuItemById('fullscreen-f11').click();
        } else {
          const view = menu.items.find((item) => ['视图', 'View', '查看'].includes(item.label));
          const item = view.submenu.items.find((one) => one.role === 'togglefullscreen');
          if (!item) return { error: '视图菜单里没有切换全屏这一项', roles: view.submenu.items.map((one) => one.role ?? one.label) };
          item.click(null, win, win.webContents);
        }
        const samples = [];
        for (let i = 0; i < 40; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          samples.push(win.isFullScreen() ? 'F' : '-');
        }
        return { samples: samples.join('') };
      })()`);
      t.equal(exitInfo.error ?? null, null, `用菜单退出全屏：${JSON.stringify(exitInfo)}`);
      t.equal(exitInfo.samples.at(-1), '-', `用菜单退出全屏后窗口应不再是全屏（F = 全屏，每 100 毫秒采样一次）：${JSON.stringify(exitInfo)}`);
      await app.waitFor(() => !!document.querySelector('.tabbar'), { label: '退出后标签栏回来' });
      t.equal(
        await app.eval(() => Array.from(document.querySelectorAll('.session-view .fb-item')).some((el) => el.textContent.trim() === '全屏')),
        true,
        '按钮文字回到「全屏」',
      );
      return `${entered.via === 'f11-menu' ? '菜单 F11 进入' : '主进程进入'}、菜单退出、会话切换`;
    } finally {
      await leaveFullscreen(t);
    }
  });

  await t.test('滚轮：按滚动幅度换算成格数，滚轮速度设置生效', async () => {
    await prepare(t);
    await openSession(t, '会话-免密');
    await recordPointers(app);
    const at = await canvasCenter(app);
    const take = async () => {
      await sleep(250);
      const events = await app.eval(() => window.__pointers.splice(0).filter((event) => event[0] & 24));
      return { up: events.filter((event) => event[0] & 8).length, down: events.filter((event) => event[0] & 16).length };
    };
    /** 单独滚一下（和上一次隔着一会儿，算新的一次滚动） */
    const scroll = async (deltaY) => {
      await sleep(120);
      await app.wheel(at.x, at.y, deltaY);
      return take();
    };
    // 鼠标滚轮一格：和以前一样一格
    t.equal(JSON.stringify(await scroll(100)), JSON.stringify({ up: 0, down: 1 }), '向下滚一格发一格');
    t.equal(JSON.stringify(await scroll(-100)), JSON.stringify({ up: 1, down: 0 }), '向上滚一格发一格');
    // 幅度大（鼠标快速滚动带加速度）：按比例多发
    t.equal((await scroll(350)).down, 3, '一次滚 350 像素发 3 格');
    // 连着快速滚 3 格：合计 300 像素，一共 3 格
    await app.wheelBurst(at.x, at.y, [100, 100, 100]);
    t.equal((await take()).down, 3, '连着快速滚 3 格发 3 格');
    // 触控板：细碎的小事件按距离累计，20 个 10 像素的事件一共 2 格（以前一个事件一格，是 20 格）
    await app.wheelBurst(at.x, at.y, Array.from({ length: 20 }, () => 10));
    t.equal((await take()).down, 2, '触控板 200 像素发 2 格');
    // 上一次没满一格的余量（50 像素）不带累到下一次：隔一会儿再向上滚一格，还是正好一格
    await app.wheelBurst(at.x, at.y, [100, 50]);
    t.equal((await take()).down, 1, '150 像素：1 格，余 50');
    t.equal(JSON.stringify(await scroll(-100)), JSON.stringify({ up: 1, down: 0 }), '余量不影响换方向之后的格数');

    // 设置里的滚轮速度
    await updateSettings(t, { scrollSpeed: 3 });
    await app.waitFor(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings').settings.scrollSpeed === 3, { label: '滚轮速度设成 3' });
    t.equal((await scroll(100)).down, 3, '速度 3 倍：滚一格发 3 格');
    t.equal((await scroll(-100)).up, 3, '向上同样是 3 格');
    // 倍数可以调到很大（远程是 Mac 时一格滚得很短，10 倍不够用）：40 倍滚一格发 40 格，
    // 一口气发不完的排成小批隔一会儿发，免得挤在同一时刻被服务端合并掉
    await updateSettings(t, { scrollSpeed: 40 });
    await app.waitFor(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings').settings.scrollSpeed === 40, { label: '滚轮速度设成 40' });
    t.equal((await scroll(100)).down, 40, '速度 40 倍：滚一格发 40 格');
    await updateSettings(t, { scrollSpeed: 1 });
    return '一格对一格、按幅度多发、触控板按距离累计、倍速生效（可以到 100）';
  });

  await t.test('键盘直通：点过工具条、选过菜单之后按键照常进远程；输入框和侧边面板里的按键不外发', async () => {
    await prepare(t);
    await openSession(t, '会话-免密');
    await recordKeys(app);
    const typed = async () => app.eval(() => window.__keys.splice(0).join(','));
    const center = await canvasCenter(app);
    // 没有任何元素持有焦点（相当于刚点过一个不可聚焦的地方）：按键直接进远程，不用先点一下远程画面
    await app.eval(() => document.activeElement?.blur?.());
    await app.tapKey('a');
    t.equal(await typed(), '+97,-97', '没有焦点时按键直接进远程');
    // 点过工具条上的按钮之后（以前焦点会丢，按键不再进远程）
    await app.click('.session-view .fb-item', { text: '性能', exact: true });
    t.equal(await app.eval(() => !!document.querySelector('.perf-panel')), true, '按钮本身照常起作用');
    await app.tapKey('b');
    t.equal(await typed(), '+98,-98', '点过工具条之后按键照常进远程');
    await app.click('.session-view .fb-item', { text: '性能', exact: true });
    // 从下拉菜单里选过一项之后
    await toolMenu(app, '缩放', '1:1 原始像素');
    t.equal((await tabSnapshot(app, '会话-免密')).scale, '100%', '菜单项生效');
    // 鼠标挪回画面中央再敲：光标停在菜单附近不动的话，菜单收起时布局一变，浏览器会再派发一次
    // mouseenter 把菜单重新弹开（真人会把鼠标挪开，不会停在原地）。然后等两帧：Vue 要到下一帧
    // 才给弹层挂上「收起中」的过渡类，应用靠这个类判断菜单已经不算开着；合成事件快到能和点击
    // 落在同一帧里，真人最快也要一两百毫秒，过渡类早就挂上了。等完仍然落在淡出的三百毫秒里，
    // 淡出期间吞不吞键照旧要验
    await app.moveTo(center.x, center.y);
    await app.eval(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await app.tapKey('c');
    t.equal(await typed(), '+99,-99', '选过下拉菜单之后按键照常进远程');
    // 选完菜单焦点留在那个下拉的触发器上：在远程里按回车 / 空格照样进远程，不会把刚用过的菜单再弹出来
    await app.press('Enter');
    await app.tapKey(' ');
    t.equal(await typed(), '+65293,-65293,+32,-32', '选完菜单后回车 / 空格进远程');
    // 菜单收起有几百毫秒动画：等它收完，再确认回车 / 空格没有把它重新弹出来
    await app.waitFor(() => Array.from(document.querySelectorAll('.el-dropdown-menu__item')).every((el) => !el.getBoundingClientRect().width), { label: '下拉菜单收起' });
    await sleep(400);
    t.equal(
      await app.eval(() => Array.from(document.querySelectorAll('.el-dropdown-menu__item')).some((el) => el.getBoundingClientRect().width > 0)),
      false,
      '回车 / 空格没有把菜单弹出来',
    );
    await toolMenu(app, '缩放', '自适应窗口');
    await app.waitFor(() => Array.from(document.querySelectorAll('.el-dropdown-menu__item')).every((el) => !el.getBoundingClientRect().width), { label: '下拉菜单收起' });
    // 应用自己的输入框：焦点在里面时按键留给输入框
    await app.click('.titlebar .quick-connect input');
    await app.tapKey('d');
    t.equal(await typed(), '', '焦点在应用的输入框里时按键不发给远程');
    t.equal(await app.eval(() => document.activeElement?.value.slice(-1)), 'd', '这个键留在了输入框里');
    await app.eval(() => {
      document.activeElement.value = '';
      document.activeElement.dispatchEvent(new Event('input', { bubbles: true }));
      document.activeElement.blur();
    });
    // 侧边面板（文件传输）开着、点在面板里：键盘归面板；关掉之后自动回到远程，不用再点远程画面
    await app.click('.session-view .fb-item', { text: '文件传输', exact: true });
    await app.waitFor(() => !!document.querySelector('.sftp-drawer'), { label: '文件传输面板打开' });
    await app.click('.sftp-head .strong');
    await app.tapKey('e');
    t.equal(await typed(), '', '面板开着、点在面板里时按键不发给远程');
    await app.click('.sftp-drawer button[title="关闭"]');
    await app.waitFor(() => !document.querySelector('.sftp-drawer'), { label: '面板关闭' });
    await app.tapKey('f');
    t.equal(await typed(), '+102,-102', '面板关掉之后按键自动回到远程');
    // 按住一个键的时候焦点去了输入框：松开事件仍然发给远程，远程不会留下按住不放的键
    const g = { key: 'g', code: 'KeyG', windowsVirtualKeyCode: 71, nativeVirtualKeyCode: 71, modifiers: 0 };
    await app.input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...g });
    await app.click('.titlebar .quick-connect input');
    await app.input('Input.dispatchKeyEvent', { type: 'keyUp', ...g });
    t.equal(await typed(), '+103,-103', '按下时发给了远程的键，松开时不管焦点在哪都补发松开');
    // 用键盘操作应用时，按键归控件：在输入框里按 Tab 切到「闪电连接」按钮，回车是点这个按钮，不发给远程
    await app.eval(() => document.activeElement?.blur?.());
    await app.click('.titlebar .quick-connect input');
    await app.press('Tab');
    t.equal(await app.eval(() => document.activeElement?.textContent?.trim()), '闪电连接', 'Tab 把焦点移到「闪电连接」按钮');
    await app.press('Enter');
    t.equal(await waitMessage(app, '请输入 地址:端口'), true, '回车点动了按钮（输入框是空的，弹出提示）');
    t.equal(await typed(), '', '键盘操作控件时的回车不发给远程');
    await waitMessagesCleared(app);
    // 鼠标点回远程画面之后，打字回到远程
    await app.clickAt(center.x, center.y);
    await app.tapKey('i');
    t.equal(await typed(), '+105,-105', '点一下远程画面之后按键回到远程');
    return '工具条 / 菜单之后照常进远程，输入框与面板不外发，松开不丢';
  });

  await t.test('长按重复：按住不放时远程持续输入（以前只触发一次）', async () => {
    await prepare(t);
    await openSession(t, '会话-免密');
    await recordKeys(app);
    const typed = async () => app.eval(() => window.__keys.splice(0).join(','));
    const h = { key: 'h', code: 'KeyH', windowsVirtualKeyCode: 72, nativeVirtualKeyCode: 72, modifiers: 0 };
    // 按下 → 系统连着发的三次重复 → 松开
    await app.input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...h });
    await app.input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...h, autoRepeat: true });
    await app.input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...h, autoRepeat: true });
    await app.input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...h, autoRepeat: true });
    await app.input('Input.dispatchKeyEvent', { type: 'keyUp', ...h });
    t.equal(await typed(), '+104,-104,+104,-104,+104,-104,+104,-104', '第一次按下发一次，之后每次重复补发「松开再按下」，最后松开');
    // 修饰键长按：重复事件不发给远程（不然远程的 Ctrl 会被反复松开再按）
    // 本机是 macOS、办公预设把本机 Ctrl 换成了远程的 Alt：发出的 keysym 是哪一个取决于映射，这里只看「按一下、松一下，重复不重发」
    const ctrl = { key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17, modifiers: 2, location: 1 };
    await app.input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...ctrl });
    await app.input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...ctrl, autoRepeat: true });
    await app.input('Input.dispatchKeyEvent', { type: 'keyUp', ...ctrl });
    const modifier = (await typed()).split(',');
    t.equal(modifier.length, 2, '修饰键长按：只有按下、松开各一次（重复事件不重发）');
    t.equal(modifier[0].slice(1), modifier[1].slice(1), '按下和松开是同一个 keysym');
    // 按住的过程中松开 Shift：字符从大写变成小写，之后的重复按新的字符发
    const j = (shift) => ({ key: shift ? 'J' : 'j', code: 'KeyJ', windowsVirtualKeyCode: 74, nativeVirtualKeyCode: 74, modifiers: shift ? 8 : 0 });
    const shift = { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16, modifiers: 8, location: 1 };
    await app.input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...shift });
    await app.input('Input.dispatchKeyEvent', { type: 'keyDown', ...j(true), text: 'J', unmodifiedText: 'j' });
    await app.input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...j(true), autoRepeat: true });
    await app.input('Input.dispatchKeyEvent', { type: 'keyUp', ...shift, modifiers: 0 });
    await app.input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...j(false), autoRepeat: true });
    await app.input('Input.dispatchKeyEvent', { type: 'keyUp', ...j(false) });
    t.equal(await typed(), `+${KEYSYM.SHIFT},+74,-74,+74,-${KEYSYM.SHIFT},-74,+106,-106`, '松开 Shift 的那一刻先发 Shift 的松开，之后的重复变成小写 j');
    return '按住不放持续输入，修饰键不重复';
  });

  await t.test('F11：由应用接管，切换全屏，不发给远程；带修饰键的 F11 照旧发给远程', async () => {
    await prepare(t);
    await openSession(t, '会话-免密');
    await recordKeys(app);
    const typed = async () => app.eval(() => window.__keys.splice(0).join(','));
    const fullscreen = async () => (await t.main.windowState()).fullscreen;
    /** 走主进程的 sendInputEvent：和真实键盘同一条路（先过主进程的 before-input-event，再到页面） */
    // 一次只能发一个事件
    const send = async (events) => {
      for (const event of events) await t.main.eval(`${E}.BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(${JSON.stringify(event)})`);
    };
    const waitFullscreen = async (want) => {
      for (let i = 0; i < 80 && (await fullscreen()) !== want; i += 1) await sleep(100);
      if ((await fullscreen()) !== want) throw new Error(`窗口没有${want ? '进入' : '退出'}全屏`);
      await app.waitFor((value) => document.querySelector('.shell')?.classList.contains('immersive') === value, { label: want ? '界面进入沉浸全屏' : '界面退出全屏' }, want);
    };
    const center = await canvasCenter(app);
    try {
      await send([{ type: 'keyDown', keyCode: 'F11' }, { type: 'keyUp', keyCode: 'F11' }]);
      await waitFullscreen(true);
      t.equal(await fullscreen(), true, '按 F11 进入全屏');
      t.equal(await typed(), '', 'F11 没有发给远程');
      await app.moveTo(center.x, center.y);
      await app.waitFor(() => document.querySelector('.float-toolbar-wrap').classList.contains('is-hidden'), { timeout: 6000, label: '鼠标不在工具条上，到点收起' });
      await app.moveTo(center.x, 1);
      await app.waitFor(() => !document.querySelector('.float-toolbar-wrap').classList.contains('is-hidden'), { label: '贴到顶边，工具条出现' });
      await app.click('.session-view .fb-item', { text: '退出全屏', exact: true });
      await waitFullscreen(false);
      t.equal(await fullscreen(), false, '用工具条上的按钮退出全屏');
      // Shift + F11 是要发给远程的组合键，不归应用。测试窗口不抢焦点，主进程注入的按键到不了页面，
      // 所以这里分两步看：主进程确实看到了带 Shift 的 F11、没有把它当成全屏键（窗口没进全屏）；
      // 页面这一侧对带修饰键的 F11 没有特殊处理，原样发给远程
      await t.main.eval(
        `(() => { globalThis.__f11Seen = []; ${E}.BrowserWindow.getAllWindows()[0].webContents.on('before-input-event', (_e, input) => { if (input.key === 'F11') globalThis.__f11Seen.push([input.type, input.shift]); }); })()`,
      );
      await send([{ type: 'keyDown', keyCode: 'Shift' }, { type: 'keyDown', keyCode: 'F11', modifiers: ['shift'] }, { type: 'keyUp', keyCode: 'F11', modifiers: ['shift'] }, { type: 'keyUp', keyCode: 'Shift' }]);
      await sleep(500);
      t.equal(await fullscreen(), false, 'Shift + F11 不切换全屏');
      t.equal(JSON.stringify(await t.main.eval('globalThis.__f11Seen')), JSON.stringify([['keyDown', true], ['keyUp', true]]), '主进程看到的是带 Shift 的 F11');
      await app.eval(() => document.activeElement?.blur?.());
      // macOS 上 Shift + F11 被系统当成另一个功能键（Chromium 按它的规则换算），所以只断言「一个功能键被原样发出」
      const shiftDown = { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16, modifiers: 8, location: 1 };
      const f11 = { key: 'F11', code: 'F11', windowsVirtualKeyCode: 103, nativeVirtualKeyCode: 103, modifiers: 8 };
      await app.input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...shiftDown });
      await app.input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...f11 });
      await app.input('Input.dispatchKeyEvent', { type: 'keyUp', ...f11 });
      await app.input('Input.dispatchKeyEvent', { type: 'keyUp', ...shiftDown, modifiers: 0 });
      const forwarded = (await typed()).split(',');
      const sym = (event) => Number(event.slice(1));
      const fine =
        forwarded.length === 4 &&
        forwarded[0] === `+${KEYSYM.SHIFT}` &&
        forwarded[3] === `-${KEYSYM.SHIFT}` &&
        forwarded[1].startsWith('+') &&
        forwarded[2] === `-${sym(forwarded[1])}` &&
        sym(forwarded[1]) >= 0xffbe &&
        sym(forwarded[1]) <= 0xffd5;
      t.equal(fine, true, `页面把 Shift + 功能键原样发给远程（${forwarded.join(',')}）`);
    } finally {
      if (await fullscreen()) await t.main.eval(`${E}.BrowserWindow.getAllWindows()[0].setFullScreen(false)`);
    }
    return 'F11 切换全屏、不外发';
  });

  await t.test('多标签：切换、画质各自独立', async () => {
    await prepare(t);
    await openSession(t, '会话-带密码');
    await connect(t, '会话-免密');
    await waitConnected(app, '会话-免密');
    t.equal(await app.count('.tab-session'), 2, '两个会话标签');
    const defaultQuality = (await app.state('settings')).settings.defaultQuality;
    t.equal((await tabSnapshot(app, '会话-免密')).quality, defaultQuality, '新会话用设置里的默认画质');
    // 切到第二个标签，把它的画质改掉：第一个标签不受影响
    await app.click('.tab-session', { text: '会话-免密' });
    await app.waitFor(
      () => {
        const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
        const active = pinia._s.get('sessions').tabs.find((item) => item.sessionId === pinia._s.get('ui').activeSessionId);
        return active?.name === '会话-免密' && !!document.querySelector('.session-view');
      },
      { label: '激活的是「会话-免密」' },
    );
    await toolMenu(app, '画质：', '极速省流');
    await app.waitFor(
      () => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs.find((x) => x.name === '会话-免密').quality === 'low',
      { label: '第二个标签切到极速省流' },
    );
    t.equal((await tabSnapshot(app, '会话-带密码')).quality, defaultQuality, '另一个会话的画质不受影响');
    // 活动标签高亮的是当前这个
    const info = await app.eval(() => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      return {
        active: pinia._s.get('ui').activeSessionId,
        tabs: Array.from(document.querySelectorAll('.tab-session')).map((el) => ({ cls: el.className, text: el.querySelector('.tab-title')?.textContent.trim() ?? '' })),
      };
    });
    const lit = info.tabs.filter((item) => item.cls.includes('active'));
    t.equal(lit.length, 1, `只有当前标签高亮：${JSON.stringify(info)}`);
    t.expect(lit[0].text.includes('会话-免密'), `高亮的应是「会话-免密」：${lit[0].text}`);
    const order = (await app.state('sessions')).tabs.map((item) => item.name);
    t.equal(JSON.stringify(info.tabs.map((item) => item.text)), JSON.stringify(order), '标签栏的顺序和会话列表一致（拖拽排序按这个顺序认标签）');
    t.equal(await app.count('.session-view'), 1, '同一时间只渲染当前会话的画面');
    return '2 个标签，画质各自独立';
  });

  await t.test('生产环境：连接前二次确认，默认只读，可解锁', async () => {
    await prepare(t);
    await connectFromCard(app, '会话-生产');
    await app.waitFor(() => window.__e2eDialogText().includes('连接生产环境') || !!document.querySelector('.el-message-box'), { label: '二次确认框' });
    t.expect((await app.text('.el-message-box')).includes('会话-生产'), '确认框里写明主机名');
    await app.click('.el-message-box button', { text: '取消', exact: true });
    t.equal((await app.state('sessions')).tabs.length, 0, '取消后不应建立会话');
    await connectFromCard(app, '会话-生产');
    await app.waitFor(() => !!document.querySelector('.el-message-box'), { label: '二次确认框' });
    await app.click('.el-message-box button', { text: '继续连接', exact: true });
    const tab = await waitConnected(app, '会话-生产');
    t.equal(tab.readOnly, true, '生产环境默认只读');
    t.expect((await app.text('.prod-banner')).includes('生产环境主机'), '顶部有生产环境提示条');
    await recordKeys(app);
    await app.tapKey('a');
    t.equal((await app.eval(() => window.__keys.length)), 0, '只读时按键不应发到远程');
    await app.click('.prod-banner button');
    t.equal((await tabSnapshot(app, '会话-生产')).readOnly, false, '点击后解锁控制');
    return '确认 → 只读 → 解锁';
  });

  await t.test('连接失败：错误对话框带排查建议，可直接去编辑连接', async () => {
    await prepare(t);
    await connectFromCard(app, '会话-离线');
    await app.waitFor(() => window.__e2eDialogText().includes('主机不可达'), { label: '错误对话框' });
    const text = await app.text('.el-dialog');
    t.expect(text.includes('排查建议') && text.includes('会话-离线'), `对话框内容：${text.slice(0, 120)}`);
    await app.click('.el-dialog button', { text: '编辑连接', exact: true });
    await app.waitFor(() => !!document.querySelector('.el-drawer')?.getBoundingClientRect().width, { label: '编辑抽屉打开' });
    t.equal((await app.eval(() => document.querySelector('.el-drawer input[placeholder="IP 或域名"]').value)), '127.0.0.1', '抽屉里是这条连接');
    await app.click('.el-drawer button', { text: '取消', exact: true });
    return '主机不可达 + 排查建议';
  });

  await t.test('证书策略「严格拒绝」：不弹「信任并继续」，改成说明原因的错误框；只请求一次、不记指纹，分屏墙上写明原因', async () => {
    await prepare(t);
    await addConnection(t, { name: '会话-严格证书', port: t.env.vncPort, env: 'office' });
    await reloadConnections(app);
    // 演示服务端不支持 TLS：把「建立会话」这一个请求换成后端在严格策略下的真实应答（字段与后端 error_from_rfb 一致）
    await app.eval(() => {
      window.__realFetch = window.fetch.bind(window);
      window.__strictHits = 0;
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        if ((init?.method ?? 'GET') === 'POST' && url.endsWith('/api/sessions')) {
          window.__strictHits += 1;
          return new Response(
            JSON.stringify({
              detail: {
                code: 'untrusted_cert',
                message: '服务端证书未经确认',
                                fingerprint: Array.from({ length: 32 }, (_, i) => ['AB', 'CD', 'EF'][i] ?? '00').join(':'),
                subject: 'CN=demo.local',
                firstTime: true,
                strict: true,
                detail: 'unable to get local issuer certificate',
              },
            }),
            { status: 409, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return window.__realFetch(input, init);
      };
    });
    try {
      await connectFromCard(app, '会话-严格证书');
      await app.waitFor(() => window.__e2eDialogText().includes('证书未被信任'), { label: '「证书未被信任」错误框' });
      const text = await app.text('.el-dialog');
      t.expect(text.includes('严格拒绝') && text.includes('unable to get local issuer certificate'), `写明策略和校验原因：${text.slice(0, 200)}`);
      t.expect(text.includes('证书策略是「严格拒绝」'), '给出排查建议');
      t.equal(await app.eval(() => Array.from(document.querySelectorAll('.el-dialog button')).filter((el) => el.textContent.includes('信任并继续') && el.getBoundingClientRect().width > 0).length), 0, '没有「信任并继续」可点');
      await app.click('.el-dialog button', { text: '关闭', exact: true });
      await waitDialogClosed(app);
      const conn = (await app.state('connections')).connections.find((item) => item.name === '会话-严格证书');
      t.equal(conn.trustedFingerprint ?? '', '', '没有把指纹记成已信任');
      t.equal(await app.eval(() => window.__strictHits), 1, '只发了一次建立会话的请求，没有反复重试');

      // 分屏墙里同样如此：格子写明「证书未被信任」，按钮是「查看详情」而不是「确认证书」
      await app.eval(async (name) => {
        const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
        const target = pinia._s.get('connections').connections.find((item) => item.name === name);
        pinia._s.get('ui').wallConnections = [target.id];
        pinia._s.get('ui').switchView('wall');
      }, '会话-严格证书');
      const tileTextOf = (name) =>
        app.eval(
          (label) =>
            Array.from(document.querySelectorAll('.wall-tile'))
              .map((el) => el.innerText.replace(/\s+/g, ' ').trim())
              .find((text) => text.includes(label)) ?? '',
          name,
        );
      await app.waitFor(
        (label) => Array.from(document.querySelectorAll('.wall-tile')).some((el) => el.innerText.includes(label) && el.innerText.includes('证书未被信任')),
        { label: '分屏格显示「证书未被信任」' },
        '会话-严格证书',
      );
      const tile = await tileTextOf('会话-严格证书');
      t.expect(tile.includes('查看详情') && !tile.includes('确认证书'), `格子里的按钮是「查看详情」：${tile.slice(0, 160)}`);
      t.expect(tile.includes('严格拒绝'), `格子里写明原因：${tile.slice(0, 200)}`);
      await app.clickIn('.wall-tile', '会话-严格证书', 'button', { text: '查看详情', exact: true });
      await app.waitFor(() => window.__e2eDialogText().includes('证书未被信任'), { label: '从分屏墙点开也是错误框' });
      await app.click('.el-dialog button', { text: '关闭', exact: true });
      await waitDialogClosed(app);
      // 连接中心 1 次 + 分屏墙自动连 1 次 + 点「查看详情」1 次：关掉错误框后没有再自己重试
      t.equal(await app.eval(() => window.__strictHits), 3, '分屏墙上也没有多出来的请求');
    } finally {
      await app.eval(() => {
        window.fetch = window.__realFetch;
      });
    }
    return '错误框 + 排查建议，无死循环';
  });

  await t.test('证书首次信任与证书变更：确认后带着「信任」重试并记住指纹；证书变了给出强告警，取消就不连', async () => {
    await prepare(t);
    await addConnection(t, { name: '会话-证书', port: t.env.vncPort, env: 'test' });
    await reloadConnections(app);
    /** 造一个格式正确的 SHA-256 指纹（32 段）：开头几段用给定的字节，其余补 0 */
    const fingerprint = (...head) => Array.from({ length: 32 }, (_, i) => (i < head.length ? head[i] : '00')).join(':');
    const FP1 = fingerprint('11', '22', '33');
    const FP2 = fingerprint('AA', 'BB', 'CC');
    // 演示服务端不支持 TLS：前两次「建立会话」换成后端的真实应答格式，之后放行到真正的后端
    await app.eval(
      (fingerprints) => {
        const [first, changed] = fingerprints;
        window.__realFetch = window.fetch.bind(window);
        window.__certStage = 'first';
        window.__sessionBodies = [];
        const refuse = (payload) =>
          new Response(JSON.stringify({ detail: payload }), { status: 409, headers: { 'Content-Type': 'application/json' } });
        window.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : input.url;
          if ((init?.method ?? 'GET') === 'POST' && url.endsWith('/api/sessions')) {
            window.__sessionBodies.push(init?.body ? JSON.parse(init.body) : null);
            if (window.__certStage === 'first') {
              window.__certStage = 'off';
              return refuse({ code: 'untrusted_cert', message: '服务端证书未经确认', fingerprint: first, subject: 'CN=demo.local', firstTime: true, strict: false, detail: 'self-signed certificate' });
            }
            if (window.__certStage === 'changed') {
              window.__certStage = 'off';
              return refuse({ code: 'cert_changed', message: '服务端证书与之前信任的不一致', fingerprint: changed, previous: first, subject: 'CN=demo.local' });
            }
          }
          return window.__realFetch(input, init);
        };
      },
      [FP1, FP2],
    );
    const storedFingerprint = async () => (await app.state('connections')).connections.find((item) => item.name === '会话-证书').trustedFingerprint;
    const closeTabs = () =>
      app.eval(async () => {
        const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
        await Promise.allSettled(pinia._s.get('sessions').tabs.map((tab) => pinia._s.get('sessions').closeTab(tab.sessionId, false)));
      });
    try {
      // 首次连接：确认后带着「信任」重试，指纹记进连接
      await connectFromCard(app, '会话-证书');
      await app.waitFor(() => window.__e2eDialogText().includes('TLS 证书确认'), { label: '证书确认弹窗' });
      let text = await app.text('.el-dialog');
      t.expect(text.includes('首次连接，服务端证书尚未信任') && text.includes(FP1) && text.includes('CN=demo.local'), `弹窗内容：${text.slice(0, 200)}`);
      await app.click('.el-dialog button', { text: '信任并继续', exact: true });
      const tab = await waitConnected(app, '会话-证书');
      const bodies = await app.eval(() => window.__sessionBodies.splice(0));
      t.equal(bodies.length, 2, '确认后重试了一次');
      t.equal(bodies[0].trustFingerprint, undefined, '第一次没有带「信任」');
      t.equal(bodies[1].trustFingerprint, true, '重试时带上了「信任这张证书」');
      t.equal(await storedFingerprint(), FP1, '指纹记进了连接');
      t.equal(`${tab.width}x${tab.height}`, '1280x720', '确认后画面正常送来');

      // 证书变了：强告警 + 原指纹；取消就不连，已信任的指纹不变
      await closeTabs();
      await app.eval(() => {
        window.__certStage = 'changed';
      });
      await connectFromCard(app, '会话-证书');
      await app.waitFor(() => window.__e2eDialogText().includes('证书指纹与已信任记录不一致'), { label: '证书变更告警' });
      text = await app.text('.el-dialog');
      t.expect(text.includes('原指纹') && text.includes(FP1) && text.includes(FP2) && text.includes('中间人'), `告警内容：${text.slice(0, 220)}`);
      await app.click('.el-dialog button', { text: '取消连接', exact: true });
      await waitDialogClosed(app);
      t.equal((await tabSnapshot(app, '会话-证书')) ?? null, null, '取消后没有开会话');
      t.equal(await storedFingerprint(), FP1, '取消后已信任的指纹不变');
      await app.eval(() => {
        window.__certStage = 'changed';
      });
      await connectFromCard(app, '会话-证书');
      await app.waitFor(() => window.__e2eDialogText().includes('证书指纹与已信任记录不一致'), { label: '再次告警' });
      await app.click('.el-dialog button', { text: '信任并继续', exact: true });
      await waitConnected(app, '会话-证书');
      t.equal(await storedFingerprint(), FP2, '确认换证后记住的是新指纹');
    } finally {
      await app.eval(() => {
        window.fetch = window.__realFetch;
      });
    }
    return '首次信任 → 记住指纹；变更告警 → 取消不连 / 确认后换新指纹';
  });

  await t.test('经 SSH 跳板连接：现场输入跳板机密码并保存，画面经隧道传输', async () => {
    await prepare(t);
    await connectFromCard(app, '会话-经跳板');
    await app.waitFor(() => window.__e2eDialogText().includes('输入连接密码'), { label: '跳板机密码弹窗' });
    t.expect((await app.text('.el-dialog')).includes('跳板机拒绝了登录'), '应说明是跳板机要密码');
    await app.type('.el-dialog input[type="password"]', 'sftp-pass');
    await app.click('.el-dialog button', { text: '连接', exact: true });
    const tab = await waitConnected(app, '会话-经跳板', 25000);
    t.equal(`${tab.width}x${tab.height}`, '1280x720', '经隧道拿到的画面尺寸');
    const raw = fs.readFileSync(SECRETS_FILE, 'utf8');
    t.expect(raw.includes(`conn:${tab.connectionId}:ssh`), '跳板机密码存进了密钥库');
    const envBar = await app.eval(() => Array.from(document.querySelectorAll('.tab-session .tab-env')).map((el) => el.className).join(' '));
    t.expect(envBar.includes('env-pre'), '预发环境标签的颜色条');
    return '隧道建立、画面 1280×720';
  });

  await t.test('屏幕标注：画笔 / 矩形 / 箭头只画在本机覆盖层（鼠标不会点到远程），能撤销、清空，截图会带上标注', async () => {
    await prepare(t);
    await openSession(t, '会话-免密');
    await app.eval(() => {
      const sessions = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions');
      window.__ptr = [];
      for (const tab of sessions.tabs) {
        const ws = sessions.runtimeOf(tab.sessionId)?.ws;
        if (ws && !ws.__ptrPatched) {
          ws.__ptrPatched = true;
          const send = ws.sendPointer.bind(ws);
          ws.sendPointer = (mask, x, y) => {
            window.__ptr.push(`${mask}@${Math.round(x)},${Math.round(y)}`);
            return send(mask, x, y);
          };
        }
      }
      window.__ptr.length = 0;
    });
    /** 覆盖层上有颜色的像素数；没有覆盖层时返回 -1 */
    const inked = () =>
      app.eval(() => {
        const canvas = document.querySelector('.annot-canvas');
        if (!canvas || !canvas.getBoundingClientRect().width) return -1;
        const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
        let count = 0;
        for (let i = 3; i < data.length; i += 4) if (data[i] > 0) count += 1;
        return count;
      });
    /** 覆盖层上最不透明的像素的透明度（0-255）：荧光笔画出来的应该是半透明的 */
    const inkAlpha = () =>
      app.eval(() => {
        const canvas = document.querySelector('.annot-canvas');
        const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
        let max = 0;
        for (let i = 3; i < data.length; i += 4) if (data[i] > max) max = data[i];
        return max;
      });
    /** 保存下来的截图里标注色（#e11d48 = 225,29,72）的像素数。演示桌面自己的红色是 (220,38,38)，容差 3 以内不会混淆 */
    const rosePixels = (file) =>
      t.main.eval(`(() => {
        const image = process.mainModule.require('electron').nativeImage.createFromPath(${JSON.stringify(file)});
        if (image.isEmpty()) return { error: '图片读不出来' };
        const size = image.getSize();
        const bitmap = image.toBitmap();
        let count = 0;
        for (let i = 0; i < bitmap.length; i += 4) {
          if (Math.abs(bitmap[i + 2] - 225) <= 3 && Math.abs(bitmap[i + 1] - 29) <= 3 && Math.abs(bitmap[i] - 72) <= 3) count += 1;
        }
        return { width: size.width, height: size.height, count };
      })()`);
    /** 等保存目录里出现一个不在 known 里、并且写完了的文件 */
    async function anotherSavedFile(t, extension, known) {
      const deadline = Date.now() + 8000;
      let last = -1;
      let stable = 0;
      while (Date.now() < deadline) {
        const names = fs.readdirSync(t.env.saveDir).filter((name) => name.endsWith(extension) && !known.includes(name));
        if (names.length === 1) {
          const size = fs.statSync(path.join(t.env.saveDir, names[0])).size;
          stable = size === last ? stable + 1 : 0;
          last = size;
          if (stable >= 3 && size > 0) return path.join(t.env.saveDir, names[0]);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`保存目录里 8 秒内没有写完另一个 .${extension} 文件`);
    }
    /** 悬停「标注」打开画笔面板，点其中一个按钮 */
    const annot = async (text) => {
      await app.hoverAndClick('.session-view .fb-item', { text: '标注' }, '.el-popper button', { text, exact: true });
    };

    t.equal(await inked(), -1, '没开标注时没有覆盖层');
    await app.clickAt(700, 400);
    await app.waitFor(() => window.__ptr.length > 0, { label: '普通状态下鼠标事件发到远程' });

    await annot('画笔');
    // 进入标注 50ms 后才把覆盖层铺满画面：等它的位图尺寸跟画面区域一样大再落笔
    await app.waitFor(() => {
      const canvas = document.querySelector('.annot-canvas');
      return !!canvas && canvas.width > 0 && canvas.width === canvas.parentElement.clientWidth;
    }, { label: '标注覆盖层铺满画面' });
    // 鼠标从画面移到工具条的那一刻，远程画布会照例发一个「松开所有按键」事件；从现在开始数
    await app.eval(() => {
      window.__ptr.length = 0;
    });
    const frame = await app.eval(() => {
      const r = document.querySelector('.canvas-frame').getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    });
    const at = (fx, fy) => ({ x: frame.x + frame.w * fx, y: frame.y + frame.h * fy });
    const stroke = async (a, b) => app.drag(at(...a), at(...b), 10);

    await stroke([0.25, 0.3], [0.5, 0.55]);
    const pen = await inked();
    t.expect(pen > 200, `画笔应留下笔迹：${pen} 个像素`);
    const leaked = await app.eval(() => window.__ptr.splice(0));
    t.equal(JSON.stringify(leaked), '[]', '标注时鼠标不会点到远程');

    await annot('矩形');
    await stroke([0.55, 0.3], [0.75, 0.55]);
    const rect = await inked();
    t.expect(rect > pen, `矩形又添了笔迹：${pen} → ${rect}`);
    await annot('箭头');
    await stroke([0.3, 0.65], [0.7, 0.8]);
    const arrow = await inked();
    t.expect(arrow > rect, `箭头又添了笔迹：${rect} → ${arrow}`);

    await annot('撤销');
    const undone = await inked();
    t.expect(undone < arrow && undone >= rect - 2, `撤销去掉最后画的那一笔：${arrow} → ${undone}`);
    await annot('清空');
    t.equal(await inked(), 0, '清空以后覆盖层上什么都没有');
    await annot('荧光笔');
    await stroke([0.4, 0.4], [0.6, 0.45]);
    const highlighter = await inked();
    const alpha = await inkAlpha();
    t.expect(highlighter > 0, '荧光笔留下笔迹');
    t.expect(alpha >= 80 && alpha <= 98, `荧光笔是半透明的（不透明度 35%，实测 ${Math.round((alpha / 255) * 100)}%）`);
    t.equal(JSON.stringify(await app.eval(() => window.__ptr.splice(0))), '[]', '画了几种笔迹，一个鼠标事件都没发到远程');

    // 带着标注截图：先截一张没有笔迹的做基准，画一笔再截一张，后者必须多出标注色
    fs.rmSync(t.env.saveDir, { recursive: true, force: true });
    fs.mkdirSync(t.env.saveDir, { recursive: true });
    await annot('撤销');
    t.equal(await inked(), 0, '荧光笔那一笔也能撤销');
    await annot('存为截图');
    const plain = await onlySavedFile(t, '.png');
    t.equal(JSON.stringify(pngSize(fs.readFileSync(plain))), JSON.stringify({ width: 1280, height: 720 }), '截图尺寸等于远程分辨率');
    await waitMessagesCleared(app);
    const before = await rosePixels(plain);

    await annot('画笔');
    await stroke([0.2, 0.6], [0.8, 0.6]);
    const marked = await inked();
    await annot('存为截图');
    const file = await anotherSavedFile(t, '.png', [path.basename(plain)]);
    await waitMessagesCleared(app);
    const after = await rosePixels(file);
    // 覆盖层按画面显示尺寸画，截图按远程分辨率存：同一条线在截图里的像素数约等于 覆盖层像素数 × 缩放比的平方
    const zoom = (1280 / (frame.w - 2)) * (720 / (frame.h - 2));
    const added = after.count - before.count;
    t.expect(after.width === 1280 && after.height === 720, `带标注的截图仍是远程分辨率：${after.width}×${after.height}`);
    t.expect(added >= 100, `标注被合成进了截图（标注色像素 ${before.count} → ${after.count}）`);
    t.expect(added >= marked * zoom * 0.6 && added <= marked * zoom * 1.6, `截图里的标注只有画的那一笔（覆盖层 ${marked} 像素 × ${zoom.toFixed(2)}，截图多出 ${added} 像素）`);
    fs.rmSync(t.env.saveDir, { recursive: true, force: true });
    fs.mkdirSync(t.env.saveDir, { recursive: true });

    await annot('退出标注');
    await app.waitFor(() => !document.querySelector('.annot-canvas')?.getBoundingClientRect().width, { label: '覆盖层收起' });
    t.equal(await inked(), -1, '退出后覆盖层收起');
    await app.clickAt(700, 400);
    await app.waitFor(() => window.__ptr.length > 0, { label: '退出标注后鼠标重新发到远程' });
    return `画笔 ${pen} 像素，撤销、清空，荧光笔透明度 ${Math.round((alpha / 255) * 100)}%，截图里标注色 ${before.count} → ${after.count} 像素`;
  });

  await t.test('剪贴板双向同步：本机复制的文字一秒内发到每个会话的远程（不重复发）；远程的变化写进系统剪贴板（不回发）', async () => {
    await prepare(t);
    await openSession(t, '会话-免密');
    const E = `process.mainModule.require('electron')`;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    // 这个用例会改写这台机器真实的系统剪贴板：先把原来的文字存下来，测完放回去
    const saved = await t.main.eval(`${E}.clipboard.readText()`);
    const patch = () =>
      app.eval(() => {
        const sessions = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions');
        window.__clip = window.__clip || [];
        for (const tab of sessions.tabs) {
          const ws = sessions.runtimeOf(tab.sessionId)?.ws;
          if (ws && !ws.__clipPatched) {
            ws.__clipPatched = true;
            const send = ws.sendClipboard.bind(ws);
            ws.sendClipboard = (text) => {
              window.__clip.push({ tab: tab.sessionId, text, at: performance.now() });
              return send(text);
            };
          }
        }
        return sessions.tabs.map((tab) => tab.sessionId);
      });
    try {
      await patch();
      const sentCount = async () => app.eval(() => window.__clip.length);

      // 本地 → 远程：像别的程序那样直接改系统剪贴板（不经过这个应用的输入）
      let started = Date.now();
      await t.main.eval(`${E}.clipboard.writeText('本地复制的文字-abc')`);
      await app.waitFor(() => window.__clip.some((item) => item.text === '本地复制的文字-abc'), { timeout: 5000, interval: 50, label: '本地剪贴板里的新内容发给了远程' });
      const took = Date.now() - started;
      t.expect(took < 1500, `复制之后发往远程用了 ${took} ms（轮询间隔 0.4 秒，应在一秒半以内）`);
      const sent = await sentCount();
      await sleep(2000);
      t.equal(await sentCount(), sent, '剪贴板内容没变就不会反复发送');

      // 开着两个会话时，本机复制一次，两个远程都收到
      await openSession(t, '会话-免密');
      await patch();
      const [firstTab, secondTab] = await app.eval(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs.map((tab) => tab.sessionId));
      started = Date.now();
      await t.main.eval(`${E}.clipboard.writeText('第二个会话开着时复制的-def')`);
      await app.waitFor(() => new Set(window.__clip.filter((item) => item.text === '第二个会话开着时复制的-def').map((item) => item.tab)).size >= 2, { timeout: 5000, interval: 50, label: '两个会话都收到了' });
      const fanTook = Date.now() - started;
      const receivers = await app.eval(() => window.__clip.filter((item) => item.text === '第二个会话开着时复制的-def').map((item) => item.tab));
      t.equal(new Set(receivers).size, 2, '两个会话各收到一次');
      t.equal(receivers.includes(firstTab) && receivers.includes(secondTab), true, '收到的正是这两个会话');
      await app.eval(async () => {
        const sessions = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions');
        const last = sessions.tabs.at(-1);
        await sessions.closeTab(last.sessionId, false);
      });
      await sleep(300);

      // 远程 → 本地：服务端推来一条剪贴板消息
      await app.eval(() => {
        const sessions = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions');
        const tab = sessions.tabs[0];
        sessions.runtimeOf(tab.sessionId).clipboard.handleServerMessage({ type: 'clipboard', text: '远程复制的文字-xyz' });
      });
      let clip = '';
      for (let i = 0; i < 30 && clip !== '远程复制的文字-xyz'; i++) {
        clip = await t.main.eval(`${E}.clipboard.readText()`);
        if (clip !== '远程复制的文字-xyz') await sleep(100);
      }
      t.equal(clip, '远程复制的文字-xyz', '远程剪贴板的内容写进了系统剪贴板');
      await sleep(1500);
      t.equal(await app.eval(() => window.__clip.some((item) => item.text === '远程复制的文字-xyz')), false, '来自远程的内容不会再被发回远程');

      // 远程的内容变了之后，同一段本地文字再复制一次：还得再发一次（远程现在装的不是它）
      const before = await sentCount();
      await t.main.eval(`${E}.clipboard.writeText('本地复制的文字-abc')`);
      await app.waitFor((count) => window.__clip.length > count, { timeout: 5000, interval: 50, label: '再次复制同一段文字会再发一次' }, before);
      const again = await app.eval(() => window.__clip.at(-1).text);
      t.equal(again, '本地复制的文字-abc', '再发的是刚复制的那段');
      return `复制到发往远程 ${took} ms，两个会话 ${fanTook} ms`;
    } finally {
      await t.main.eval(`${E}.clipboard.writeText(${JSON.stringify(saved)})`).catch(() => undefined);
      await app.eval(() => {
        window.__clip = [];
      }).catch(() => undefined);
    }
  });

  await t.test('Cmd/Ctrl + K：从会话页回到连接中心并聚焦搜索框', async () => {
    await prepare(t);
    await openSession(t, '会话-免密');
    t.equal((await app.state('ui')).view, 'session', '起点是会话页');
    await recordKeys(app);
    await app.tapKey('k', ['meta']);
    await app.waitFor(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('ui').view === 'connections', { label: '回到连接中心' });
    await app.waitFor(
      () => (document.activeElement?.getAttribute('placeholder') ?? '').startsWith('搜索名称'),
      { label: '搜索框获得焦点' },
    );
    t.equal((await app.eval(() => window.__keys.length)), 0, '这个快捷键不应发到远程');
    await app.type('.toolbar input[placeholder^="搜索名称"]', '会话-免密');
    await app.waitFor(() => (document.querySelector('.toolbar .muted')?.textContent ?? '').includes('共 1 台'), { label: '搜到 1 台' });
    await app.type('.toolbar input[placeholder^="搜索名称"]', '');
    return '聚焦搜索框，按键没有漏到远程';
  });
}
