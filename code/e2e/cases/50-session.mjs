/**
 * 远程会话：连接与密码、画面与 HUD、画质 / 缩放 / 只读、组合键 / 宏 / 快捷键录制、中文输入、
 * 截图（保存 / 复制到剪贴板）、屏幕标注、录屏、分辨率（预设 / 自定义 / 跟随窗口）、全屏工具条、
 * 生产环境确认、连接失败对话框、Cmd/Ctrl + K。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  addConnection,
  closedPort,
  connect,
  connectFromCard,
  openSession,
  recordKeys,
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

    // 中文输入：逐字符发送
    await app.click('.session-view .fb-item', { text: '中文输入', exact: true });
    await app.type('.el-popper textarea', '你好');
    await app.click('.el-popper button', { text: '逐字符发送', exact: true });
    await waitMessage(app, '已逐字符发送到远程');
    const chars = await app.eval(() => window.__keys.splice(0));
    t.equal(chars.length, 4, '两个汉字 = 按下、松开各两次');
    t.equal(chars[0].slice(1), chars[1].slice(1), '第一个字按下和松开是同一个 keysym');
    t.equal(chars[2].slice(1), chars[3].slice(1), '第二个字按下和松开是同一个 keysym');
    return `组合键、快捷键、宏、中文输入都按预期发出`;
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

  await t.test('全屏：工具条自动隐藏、动鼠标出现、可固定', async () => {
    await prepare(t);
    await openSession(t, '会话-带密码');
    await app.click('.session-view .fb-item', { text: '全屏', exact: true });
    t.equal((await t.main.windowState()).fullscreen, true, '进入全屏');
    await app.waitFor(() => document.querySelector('.float-toolbar-wrap') !== null && !document.querySelector('.float-toolbar-wrap').classList.contains('is-hidden'), { label: '工具条先显示' });
    await app.waitFor(() => document.querySelector('.float-toolbar-wrap').classList.contains('is-hidden'), { timeout: 6000, label: '鼠标静止后工具条收起' });
    await app.clickAt(640, 400);
    await app.waitFor(() => !document.querySelector('.float-toolbar-wrap').classList.contains('is-hidden'), { label: '动一下鼠标工具条出现' });
    await app.click('.session-view .fb-item', { text: '固定工具条', exact: true });
    await new Promise((resolve) => setTimeout(resolve, 3000));
    t.expect(!(await app.eval(() => document.querySelector('.float-toolbar-wrap').classList.contains('is-hidden'))), '固定后不应自动隐藏');
    await app.click('.session-view .fb-item', { text: '全屏', exact: true });
    t.equal((await t.main.windowState()).fullscreen, false, '退出全屏');
    return '隐藏 / 唤出 / 固定';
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

  await t.test('剪贴板双向同步：本地复制的内容发给远程（不重复发）；远程剪贴板的变化写进系统剪贴板（不回发）', async () => {
    await prepare(t);
    await openSession(t, '会话-免密');
    await app.eval(() => {
      const sessions = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions');
      window.__clip = [];
      for (const tab of sessions.tabs) {
        const ws = sessions.runtimeOf(tab.sessionId)?.ws;
        if (ws && !ws.__clipPatched) {
          ws.__clipPatched = true;
          const send = ws.sendClipboard.bind(ws);
          ws.sendClipboard = (text) => {
            window.__clip.push(text);
            return send(text);
          };
        }
      }
    });
    const E = `process.mainModule.require('electron')`;
    await t.main.eval(`${E}.clipboard.writeText('本地复制的文字-abc')`);
    await app.waitFor(() => window.__clip.includes('本地复制的文字-abc'), { timeout: 8000, interval: 200, label: '本地剪贴板里的新内容发给了远程' });
    const sent = await app.eval(() => window.__clip.length);
    await new Promise((resolve) => setTimeout(resolve, 4500));
    t.equal(await app.eval(() => window.__clip.length), sent, '剪贴板内容没变就不会反复发送');

    // 远程 → 本地：服务端推来一条剪贴板消息
    await app.eval(() => {
      const sessions = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions');
      const tab = sessions.tabs[0];
      sessions.runtimeOf(tab.sessionId).clipboard.handleServerMessage({ type: 'clipboard', text: '远程复制的文字-xyz' });
    });
    let clip = '';
    for (let i = 0; i < 20 && clip !== '远程复制的文字-xyz'; i++) {
      clip = await t.main.eval(`${E}.clipboard.readText()`);
      if (clip !== '远程复制的文字-xyz') await new Promise((resolve) => setTimeout(resolve, 100));
    }
    t.equal(clip, '远程复制的文字-xyz', '远程剪贴板的内容写进了系统剪贴板');
    await new Promise((resolve) => setTimeout(resolve, 2500));
    t.equal(await app.eval(() => window.__clip.includes('远程复制的文字-xyz')), false, '来自远程的内容不会再被发回远程');
    return '双向都通';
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
