/**
 * 桌面外壳：应用菜单与权限白名单、F11 与系统的「显示桌面」、关闭窗口（收进托盘 / 每次询问 / 直接退出）、
 * 托盘菜单（打开窗口 / 主机 / 锁定 / 退出）、单实例、钥匙串里的密码重启后还能用、删除连接时清掉密码、锁定与空闲自动锁定、
 * 开机自启、窗口状态记忆、退出后不残留后端。
 */
import fs from 'node:fs';
import path from 'node:path';
import { launchApp, reservePort, stopProcess } from '../lib.mjs';
import {
  E2E_TMP,
  SECRETS_FILE,
  addConnection,
  api,
  clickTrayItem,
  closeDialog,
  confirmMessageBox,
  connect,
  openSession,
  recordKeys,
  refreshTrayMenu,
  showWindow,
  tabSnapshot,
  updateSettings,
  waitConnected,
  waitMessage,
  waitMessagesCleared,
  waitUntil,
} from '../helpers.mjs';

export const title = '桌面外壳';

const E = `process.mainModule.require('electron')`;
const MASTER_PASSWORD = 'master-pw-1';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let prepared = null;

/** 建两条连接：「壳-免密」收藏（会出现在托盘菜单里）、「壳-带密码」用来验证钥匙串 */
function prepare(t) {
  prepared ??= (async () => {
    await addConnection(t, { name: '壳-免密', port: t.env.vncPort, env: 'test', favorite: true });
    await addConnection(t, { name: '壳-带密码', port: t.env.vncAuthPort, env: 'home' });
    await updateSettings(t, { autoLock: 0, closeBehavior: 'tray' });
  })();
  return prepared;
}

const windowVisible = (t) => t.main.windowState().then((state) => state.exists && state.visible);
const loginItemOn = (t) => t.main.eval(`${E}.app.getLoginItemSettings().openAtLogin === true`);

async function goSettings(app, tab) {
  await app.click('.top-actions button', { index: 3 });
  await app.waitFor(() => !!document.querySelector('.settings-tabs'), { label: '设置页' });
  await app.click('.settings-tabs .el-tabs__item', { text: tab });
}

async function backToConnections(app) {
  await app.click('.tabbar .tab-item', { text: '连接中心' });
  await app.waitFor(() => document.querySelectorAll('.host-card').length > 0, { label: '连接中心的卡片' });
}

/** 在「设置 → 常规」里选「关闭主窗口时」的行为（界面改设置时才会把新行为推给主进程） */
async function setCloseBehavior(t, label, value) {
  await prepare(t);
  await goSettings(t.app, '常规');
  await t.app.click('.setting-row .el-select', { scope: '.setting-row', scopeText: '关闭主窗口时' });
  await t.app.click('.el-select-dropdown__item', { text: label, exact: true });
  await t.app.waitFor(
    (expected) => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings').settings.closeBehavior === expected,
    { label: `关闭行为切成「${label}」` },
    value,
  );
  await backToConnections(t.app);
}

const trayLabels = (t) => t.main.eval(`((globalThis.__e2eMenus ?? []).at(-1) ?? []).map((item) => item.label)`);

export async function run(t) {
  // 重启应用后调试连接是新的对象，app 要跟着换
  let app = t.app;
  const restart = async () => {
    await t.restartApp();
    app = t.app;
  };

  await t.test('应用菜单与权限白名单：编辑菜单保证复制粘贴，视图能切全屏；剪贴板放行，通知 / 定位一律拒绝', async () => {
    const menu = await t.main.eval(`(() => {
      const E = ${E};
      const appMenu = E.Menu.getApplicationMenu();
      // 顶层菜单是按角色生成的（role: editMenu / viewMenu），生成后只剩下文字
      const sub = (...labels) => (appMenu.items.find((item) => labels.includes(item.label))?.submenu?.items ?? []).map((item) => item.role).filter(Boolean);
      return { labels: appMenu.items.map((item) => item.label), edit: sub('编辑', 'Edit'), view: sub('视图', 'View', '查看') };
    })()`);
    t.expect(menu.edit.includes('copy') && menu.edit.includes('paste') && menu.edit.includes('cut'), `编辑菜单要有剪切 / 拷贝 / 粘贴：${menu.edit}`);
    t.expect(menu.view.includes('togglefullscreen'), '视图菜单里能切换全屏');
    t.expect(menu.labels.some((label) => label.includes('窗口')), `应有「窗口」菜单：${menu.labels}`);

    // 权限：从页面里真的发起一次请求，看结果
    const permissions = await app.eval(async () => {
      const out = { focused: document.hasFocus() };
      const attempt = async (key, run) => {
        try {
          out[key] = await run();
        } catch (err) {
          out[key] = `error:${err.name}`;
        }
      };
      await attempt('clipboardWrite', async () => {
        await navigator.clipboard.writeText('权限测试');
        return 'ok';
      });
      await attempt('clipboardRead', async () => {
        await navigator.clipboard.readText();
        return 'ok';
      });
      await attempt('notification', () => Notification.requestPermission());
      await attempt('geolocation', () => new Promise((resolve) => {
        navigator.geolocation.getCurrentPosition(() => resolve('granted'), (err) => resolve(`denied:${err.code}`), { timeout: 3000 });
        setTimeout(() => resolve('timeout'), 6000);
      }));
      return out;
    });
    t.equal(permissions.notification, 'denied', `通知权限应被拒绝：${JSON.stringify(permissions)}`);
    t.expect(String(permissions.geolocation).startsWith('denied'), `定位权限应被拒绝：${JSON.stringify(permissions)}`);
    // 剪贴板接口要求窗口处在焦点上；测试期间焦点可能被别的窗口拿走，所以只在有焦点时核对
    if (permissions.focused) {
      t.equal(permissions.clipboardRead, 'ok', `读剪贴板应放行：${JSON.stringify(permissions)}`);
      t.equal(permissions.clipboardWrite, 'ok', `写剪贴板应放行：${JSON.stringify(permissions)}`);
    }
    return permissions.focused ? '剪贴板放行，通知 / 定位拒绝' : '通知 / 定位拒绝（窗口没有焦点，剪贴板未核对）';
  });

  await t.test('F11 与系统的「显示桌面」：macOS 上能检测、在设置页一键让出、能恢复；别的平台没有这回事', async () => {
    const state = () => app.eval(() => window.ovnc.app.f11State());
    const first = await state();
    if (process.platform !== 'darwin') {
      t.equal(`${first.supported}/${first.occupied}`, 'false/false', '不是 macOS：不支持');
      return '非 macOS 不支持';
    }
    // 安全阀：必须确认改的是假的偏好域名。真的系统设置不能在测试里动，程序坞也不能被重启
    t.equal(first.isolatedDomain, true, `测试必须对着假的偏好域名：${JSON.stringify(first)}`);
    t.equal(`${first.supported}/${first.occupied}/${first.releasedByApp}`, 'true/true/false', '开始：F11 被系统的「显示桌面」占着');
    const waitState = (predicate, label) => waitUntil(async () => predicate(await state()), { label });
    try {
      // 单独跑这一组时连接库还是空的：先建两条连接，末尾才回得到连接中心
      await prepare(t);
      await goSettings(app, '会话与画质');
      await app.waitFor(() => Array.from(document.querySelectorAll('.setting-row')).some((row) => row.textContent.includes('F11 全屏键')), { label: '设置页上有「F11 全屏键」' });
      await app.click('.setting-row button', { scope: '.setting-row', scopeText: 'F11 全屏键', text: '关掉「显示桌面」的 F11', exact: true });
      await app.waitFor(() => Array.from(document.querySelectorAll('.el-message-box button')).some((b) => b.textContent.includes('关掉「显示桌面」的 F11')), { label: '弹出确认' });
      t.expect((await app.eval(() => document.querySelector('.el-message-box__message')?.textContent ?? '')).includes('重启程序坞'), '确认框里说明了会重启程序坞');
      await confirmMessageBox(app, '关掉「显示桌面」的 F11');
      await waitMessage(app, '已把 F11 让给全屏');
      await waitState((s) => s.releasedByApp && !s.occupied, 'F11 已经让出来');
      await app.waitFor(() => Array.from(document.querySelectorAll('.setting-row')).some((row) => row.textContent.includes('按 F11 就是本应用全屏')), { label: '设置页显示已经让出来' });
      await app.click('.setting-row button', { scope: '.setting-row', scopeText: 'F11 全屏键', text: '恢复', exact: true });
      await app.waitFor(() => !!document.querySelector('.el-message-box'), { label: '恢复前先确认' });
      await confirmMessageBox(app, '改回去');
      await waitMessage(app, '已恢复系统的「显示桌面」快捷键');
      await waitState((s) => !s.releasedByApp && s.occupied, '改回原样');
      await backToConnections(app);
    } finally {
      // 没走完的话也要把假的域名清掉，不影响下一次
      await t.main.eval(`(() => { try { process.mainModule.require('child_process').execFileSync('defaults', ['delete', ${JSON.stringify(process.env.OPENVNC_F11_DOMAIN ?? '')}]); } catch { /* 本来就没有 */ } })()`);
    }
    return '检测占用 / 让出 / 恢复';
  });

  await t.test('关闭窗口：默认收进托盘，应用和后台会话都还在；托盘菜单「打开主窗口」能找回窗口', async () => {
    await prepare(t);
    await openSession(t, '壳-免密');
    t.equal(await windowVisible(t), true, '起点：窗口可见');
    await t.main.closeWindow();
    await waitUntil(async () => !(await windowVisible(t)), { label: '窗口隐藏' });
    const state = await t.main.windowState();
    t.equal(state.exists, true, '窗口只是隐藏，没有被销毁');
    await sleep(1500);
    t.equal((await tabSnapshot(app, '壳-免密'))?.status, 'connected', '后台会话没有被断开');

    await refreshTrayMenu(t);
    const labels = await trayLabels(t);
    t.expect(labels.includes('打开主窗口') && labels.includes('锁定') && labels.includes('退出'), `托盘菜单：${labels}`);
    await clickTrayItem(t, '打开主窗口');
    await waitUntil(() => windowVisible(t), { label: '窗口重新显示' });
    t.equal(await windowVisible(t), true, '窗口回来了');
    t.equal((await tabSnapshot(app, '壳-免密'))?.status, 'connected', '会话照旧');
    return '托盘';
  });

  await t.test('托盘菜单里的主机：窗口收着的时候点一下就连上，并把窗口带到前台', async () => {
    await prepare(t);
    t.equal(await app.count('.tab-session'), 0, '起点没有会话');
    await t.main.closeWindow();
    await waitUntil(async () => !(await windowVisible(t)), { label: '窗口隐藏' });
    await refreshTrayMenu(t);
    const labels = await trayLabels(t);
    t.expect(labels.includes('壳-免密'), `收藏的主机应出现在托盘菜单里：${labels}`);
    await clickTrayItem(t, '壳-免密');
    await waitUntil(() => windowVisible(t), { label: '窗口被带到前台' });
    await waitConnected(app, '壳-免密');
    t.equal((await app.state('ui')).view, 'session', '直接进入会话');
    return '托盘直连';
  });

  await t.test('「每次询问」：取消 → 窗口不动；最小化到托盘 → 收起；退出程序 → 整个应用退出且不留后端进程', async () => {
    await setCloseBehavior(t, '每次询问', 'ask');
    await openSession(t, '壳-免密');
    await t.main.closeWindow();
    await app.waitFor(() => window.__e2eDialogText().includes('关闭主窗口'), { label: '「关闭主窗口」询问框' });
    const text = await app.eval(() => window.__e2eDialogText());
    t.expect(text.includes('退出程序') && text.includes('最小化到托盘'), '三个选项都在');
    await app.click('.el-dialog button', { text: '取消', exact: true });
    await sleep(400);
    t.equal(await windowVisible(t), true, '取消后窗口还在');
    t.equal((await tabSnapshot(app, '壳-免密'))?.status, 'connected', '会话没有受影响');

    await t.main.closeWindow();
    await app.waitFor(() => window.__e2eDialogText().includes('关闭主窗口'), { label: '「关闭主窗口」询问框' });
    await app.click('.el-dialog button', { text: '最小化到托盘', exact: true });
    await waitUntil(async () => !(await windowVisible(t)), { label: '窗口收进托盘' });
    t.equal((await t.main.windowState()).exists, true, '应用没有退出');
    t.equal((await tabSnapshot(app, '壳-免密'))?.status, 'connected', '后台会话还在');

    await showWindow(t);
    await waitUntil(() => windowVisible(t), { label: '窗口重新显示' });
    await t.main.closeWindow();
    await app.waitFor(() => window.__e2eDialogText().includes('关闭主窗口'), { label: '「关闭主窗口」询问框' });
    // 带着调试器时主进程会等调试器离开才真正退出：先断开调试连接再点「退出程序」
    await t.main.close();
    // 点下去应用就开始退出，这次点击的回执不一定等得到：忽略它的报错，退出与否由下面的 waitExit 判断
    await app.click('.el-dialog button', { text: '退出程序', exact: true }).catch(() => undefined);
    await app.waitFor(() => !document.querySelector('#app')?.isConnected, { timeout: 3000, label: '窗口销毁' }).catch(() => undefined);
    await app.close();
    const code = await t.waitExit();
    t.equal(code, 0, '退出码');
    t.equal((await t.backends()).length, 0, '退出后没有残留的后端进程');
    await restart();
    t.equal(await windowVisible(t), true, '重新启动后窗口可见');
    t.equal((await app.state('settings')).settings.closeBehavior, 'ask', '关闭行为的选择重启后还在');
    await setCloseBehavior(t, '最小化到托盘', 'tray');
    return '取消 / 托盘 / 退出';
  });

  await t.test('「直接退出」：关窗口就是退出应用，不留后端进程', async () => {
    await setCloseBehavior(t, '直接退出', 'quit');
    // 和点窗口上的关闭按钮是同一条路（IPC app:close → 窗口 close 事件）
    await t.main.close();
    // 窗口一关，这条评估请求就等不到回音了：忽略它的报错
    await app.eval(() => window.ovnc.app.close()).catch(() => undefined);
    await app.close();
    const code = await t.waitExit();
    t.equal(code, 0, '退出码');
    await sleep(500);
    t.equal((await t.backends()).length, 0, '退出后没有残留的后端进程');
    await restart();
    await setCloseBehavior(t, '最小化到托盘', 'tray');
    return '退出码 0';
  });

  await t.test('钥匙串里的密码：重启应用后仍然免密直连，文件里只有密文；删除连接时一并清掉', async () => {
    await prepare(t);
    const tab = await openSession(t, '壳-带密码');
    const id = tab.connectionId;
    const raw = fs.readFileSync(SECRETS_FILE, 'utf8');
    t.expect(raw.includes(`conn:${id}:password`), '密码存进了钥匙串文件');
    t.equal(raw.includes('demo123'), false, '文件里没有明文密码');

    await restart();
    t.equal(await windowVisible(t), true, '重启后窗口可见');
    await backToConnections(app);
    await connect(t, '壳-带密码');
    const again = await waitConnected(app, '壳-带密码');
    t.equal(again.status, 'connected', '重启后用钥匙串里的密码直接连上');
    t.equal(await app.eval(() => window.__e2eDialogText().length), 0, '全程没有再问密码');

    await backToConnections(app);
    await app.clickIn('.host-card', '壳-带密码', 'button[title="更多操作"]');
    await app.click('.el-dropdown-menu__item', { text: '删除', exact: true });
    await app.waitFor(() => !!document.querySelector('.el-message-box'), { label: '删除确认框' });
    t.expect((await app.text('.el-message-box')).includes('保存在系统密钥库中的密码也会一并清理'), '确认框说明密码会一并清理');
    await app.click('.el-message-box button', { text: '删除', exact: true });
    await waitMessage(app, '已删除');
    await waitUntil(() => !fs.readFileSync(SECRETS_FILE, 'utf8').includes(`conn:${id}:`), { label: '钥匙串里这条连接的密码被清掉' });
    t.equal((await app.state('connections')).connections.some((c) => c.id === id), false, '连接已删除');
    return '重启后免密 + 删除即清理';
  });

  await t.test('锁定：没设主密码时提示先去设置；设好后从托盘锁定，输错解不开、输对才解锁；锁定期间按键到不了远程', async () => {
    await prepare(t);
    await openSession(t, '壳-免密');
    await refreshTrayMenu(t);
    await clickTrayItem(t, '锁定');
    await waitMessage(app, '请先在「设置 → 安全」里设置主密码');
    t.equal(await app.count('.lock-overlay'), 0, '没有主密码时不会把自己锁死');

    await goSettings(app, '安全');
    // 两次输入不一致：不保存
    await app.click('.settings-wrap button', { text: '设置主密码', exact: true });
    await app.waitFor(() => !!document.querySelector('.el-message-box'), { label: '主密码输入框' });
    await app.type('.el-message-box input', MASTER_PASSWORD);
    await app.click('.el-message-box button', { text: '下一步', exact: true });
    await app.waitFor(() => (document.querySelector('.el-message-box')?.textContent ?? '').includes('请再输入一次'), { label: '第二遍输入框' });
    await app.type('.el-message-box input', 'not-the-same');
    await app.click('.el-message-box button', { text: '保存', exact: true });
    await waitMessage(app, '两次输入的主密码不一致');
    t.equal(await app.eval(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings').masterPasswordSet), false, '两次不一致时没有保存');

    await waitMessagesCleared(app);
    await app.click('.settings-wrap button', { text: '设置主密码', exact: true });
    await app.waitFor(() => !!document.querySelector('.el-message-box'), { label: '主密码输入框' });
    await app.type('.el-message-box input', MASTER_PASSWORD);
    await app.click('.el-message-box button', { text: '下一步', exact: true });
    await app.waitFor(() => (document.querySelector('.el-message-box')?.textContent ?? '').includes('请再输入一次'), { label: '第二遍输入框' });
    await app.type('.el-message-box input', MASTER_PASSWORD);
    await app.click('.el-message-box button', { text: '保存', exact: true });
    await waitMessage(app, '主密码已保存');
    t.expect((await app.text('.settings-wrap')).includes('已开启'), '设置页显示已开启');

    // 锁定
    await refreshTrayMenu(t);
    await clickTrayItem(t, '锁定');
    await app.waitFor(() => !!document.querySelector('.lock-overlay'), { label: '锁屏遮罩' });
    // 遮罩挂载后稍等一下才把焦点放进输入框
    await app.waitFor(() => document.activeElement?.closest('.lock-card') !== null, { label: '焦点在解锁输入框里', timeout: 2000 });
    await recordKeys(app);
    await app.tapKey('a');
    await app.press('F11');
    t.equal(await app.eval(() => window.__keys.length), 0, '锁定期间按键不会发到远程');
    // F11 归应用：锁定期间到不了远程，本机窗口却照常切换全屏（和 ⌃⌘F、窗口上的绿色按钮一样）。
    // 记下来，用例末尾还原；全屏下没有标题栏，留给后面的用例会连带出错
    const f11Fullscreen = (await t.main.windowState()).fullscreen;
    if (process.platform === 'darwin') t.equal(f11Fullscreen, true, '锁定期间按 F11：切换的是本机窗口全屏');
    await app.type('.lock-card input', 'wrong-password');
    await app.click('.lock-card button', { text: '解锁', exact: true });
    await waitMessage(app, '主密码不正确');
    t.equal(await app.count('.lock-overlay'), 1, '输错后仍然锁着');
    await app.type('.lock-card input', MASTER_PASSWORD);
    await app.click('.lock-card button', { text: '解锁', exact: true });
    await app.waitFor(() => !document.querySelector('.lock-overlay'), { label: '解锁' });
    t.equal((await tabSnapshot(app, '壳-免密'))?.status, 'connected', '解锁后会话还在');
    if (f11Fullscreen) {
      await t.main.eval(`(() => { const win = ${E}.BrowserWindow.getAllWindows()[0]; win.setFullScreen(false); return true; })()`);
      await app.waitFor(() => !document.querySelector('.shell')?.classList.contains('immersive'), { label: '还原：退出全屏' });
    }
    return '设置 → 锁定 → 解锁';
  });

  await t.test('诊断包：审计日志里一键导出，含环境 / 连接 / 日志，不含任何密码', async () => {
    await prepare(t);
    // 先存一个密码进钥匙串、留下一段主进程日志，看诊断包里会不会漏出来
    await addConnection(t, { name: '诊断-带密码', port: t.env.vncAuthPort, env: 'home' });
    await openSession(t, '诊断-带密码');
    await app.click('.top-actions button', { index: 2 });
    await app.waitFor(() => window.__e2eDialogText().includes('操作与连接审计'), { label: '审计弹窗' });
    fs.rmSync(t.env.saveDir, { recursive: true, force: true });
    fs.mkdirSync(t.env.saveDir, { recursive: true });
    await app.click('.el-dialog button', { text: '导出诊断包', exact: true });
    await waitMessage(app, '诊断包已导出');
    let file = '';
    for (let i = 0; i < 50 && !file; i++) {
      const names = fs.readdirSync(t.env.saveDir).filter((name) => name.startsWith('OpenVNCForMe-诊断-'));
      if (names.length === 1) file = path.join(t.env.saveDir, names[0]);
      else await new Promise((resolve) => setTimeout(resolve, 100));
    }
    t.expect(!!file, '诊断包没有落盘');
    const text = fs.readFileSync(file, 'utf8');
    t.expect(text.includes('OpenVNCForMe') && text.includes('Electron 桌面版'), `应用信息：${text.slice(0, 80)}`);
    t.expect(text.includes('诊断-带密码') && text.includes(`127.0.0.1:${t.env.vncAuthPort}`), '连接清单');
    t.expect(text.includes('后端已启动') || text.includes('启动'), '有审计记录');
    t.expect(text.includes('日志初始化'), '附了主进程日志');
    t.equal(/demo123|master-pw-1|sftp-pass/.test(text), false, '诊断包里不能出现任何密码');
    const audit = await app.eval(async () => {
      const cfg = await window.ovnc.backend.get();
      const res = await fetch(`${cfg.baseUrl}/api/audit?type=system`, { headers: { 'X-App-Token': cfg.token } });
      return res.json();
    });
    t.expect(audit.some((entry) => entry.target === '诊断包' && entry.detail === '导出诊断报告'), '导出这件事本身也记进审计');
    await closeDialog(app);
    await app.waitFor(() => window.__e2eDialogText().length === 0, { label: '审计弹窗关闭' });
    return `${Math.round(text.length / 1024)} KB`;
  });

  await t.test('空闲自动锁定：设成 1 分钟，一分钟不动就自动锁上', async () => {
    await prepare(t);
    // 整组跑的时候主密码是上一项设的；单独跑这一项时自己设
    if (!(await app.state('settings')).masterPasswordSet) {
      const set = await api(t, 'POST', '/api/security/master-password', { password: MASTER_PASSWORD });
      t.expect(set.status === 200 && set.json?.ok === true, `设主密码：${JSON.stringify(set)}`);
      await app.eval(() => {
        document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings').masterPasswordSet = true;
      });
    }
    t.equal((await app.state('settings')).masterPasswordSet, true, '已设主密码');
    // 这一分钟里窗口不能收到任何鼠标 / 键盘事件（桌面上有人动一下就会打断空闲计时）：测试驱动已经屏蔽了真人输入
    await updateSettings(t, { autoLock: 1 });
    await app.waitFor(
      () => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings').settings.autoLock === 1,
      { label: '自动锁定设成 1 分钟' },
    );
    const started = Date.now();
    await app.waitFor(() => !!document.querySelector('.lock-overlay'), { timeout: 80000, interval: 500, label: '空闲一分钟后自动锁定' });
    t.expect(Date.now() - started >= 55000, `不到一分钟不应该锁：${Math.round((Date.now() - started) / 1000)} 秒`);
    await app.type('.lock-card input', MASTER_PASSWORD);
    await app.click('.lock-card button', { text: '解锁', exact: true });
    await app.waitFor(() => !document.querySelector('.lock-overlay'), { label: '解锁' });
    await updateSettings(t, { autoLock: 0 });
    return `约 ${Math.round((Date.now() - started) / 1000)} 秒`;
  });

  await t.test('开机自启：开关的状态和系统里的真实状态一致（系统不接受时开关退回并说明原因）', async () => {
    await prepare(t);
    const before = await loginItemOn(t);
    let accepted = false;
    const switchOn = () =>
      app.eval(() => {
        const row = Array.from(document.querySelectorAll('.setting-row')).find((el) => el.textContent.includes('开机自动启动'));
        return row?.querySelector('.el-switch')?.classList.contains('is-checked') ?? null;
      });
    try {
      await goSettings(app, '常规');
      t.equal(await switchOn(), before, '开关初始状态与系统一致');
      await app.click('.setting-row .el-switch', { scope: '.setting-row', scopeText: '开机自动启动' });
      await sleep(1500);
      const real = await loginItemOn(t);
      const shown = await switchOn();
      t.equal(shown, real, '开关显示的状态和系统里的真实状态一致');
      if (real === before) {
        // 系统没有接受（比如开发用的 Electron 不在「应用程序」里）：要有明确说明，不能假装开成功了
        const lastError = await app.eval(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings').lastError);
        t.expect(String(lastError).includes('系统没有接受开机自启设置'), `应说明系统没接受：${lastError}`);
      } else {
        accepted = true;
        await app.click('.setting-row .el-switch', { scope: '.setting-row', scopeText: '开机自动启动' });
        await sleep(1500);
        t.equal(await loginItemOn(t), before, '关掉以后系统里也移除');
      }
    } finally {
      // 无论中间出什么事，都把系统里的开机自启还原成测试前的样子
      if ((await loginItemOn(t)) !== before) {
        await t.main.eval(`${E}.app.setLoginItemSettings({ openAtLogin: ${before} })`);
      }
      await backToConnections(app);
    }
    return accepted ? `系统接受了开关，已还原为${before ? '开启' : '关闭'}` : `系统没有接受，开关如实显示「${before ? '开启' : '关闭'}」`;
  });

  await t.test('单实例：应用已经在运行时再启动一次，不会出现第二份，而是把已有窗口叫到前台', async () => {
    await prepare(t);
    await t.main.closeWindow();
    await waitUntil(async () => !(await windowVisible(t)), { label: '窗口先收进托盘' });
    const cdpPort = await reservePort();
    const inspectPort = await reservePort();
    const second = await launchApp({ userDataDir: path.join(E2E_TMP, 'userdata'), cdpPort, inspectPort, env: {} });
    try {
      await waitUntil(() => windowVisible(t), { timeout: 20000, label: '已有窗口被带到前台' });
      const deadline = Date.now() + 10000;
      while (second.child.exitCode === null && second.child.signalCode === null && Date.now() < deadline) await sleep(100);
      t.equal(second.child.exitCode, 0, '第二份实例自己退出');
      t.equal(await t.main.eval(`${E}.BrowserWindow.getAllWindows().length`), 1, '仍然只有一个窗口');
      t.equal((await t.backends()).length, 1, '后端仍然只有原来那一份');
    } finally {
      await stopProcess(second.child);
    }
    return '第二份立即退出';
  });

  await t.test('窗口状态记忆：改过窗口大小和位置，重启后原样恢复', async () => {
    await prepare(t);
    const original = (await t.main.windowState()).bounds;
    await t.main.eval(
      `(() => { const win = ${E}.BrowserWindow.getAllWindows()[0]; win.setBounds({ ...${JSON.stringify(original)}, width: 1100, height: 700 }); return true; })()`,
    );
    await sleep(1500);
    const moved = (await t.main.windowState()).bounds;
    await restart();
    const restored = (await t.main.windowState()).bounds;
    t.equal(`${restored.width}x${restored.height}`, `${moved.width}x${moved.height}`, '窗口大小恢复');
    t.equal(`${restored.x},${restored.y}`, `${moved.x},${moved.y}`, '窗口位置恢复');
    await t.main.eval(`(() => { const win = ${E}.BrowserWindow.getAllWindows()[0]; win.setBounds(${JSON.stringify(original)}); return true; })()`);
    return `${restored.width}×${restored.height}`;
  });

  await t.test('托盘菜单「退出」：整个应用正常退出，退出码 0，不留后端进程', async () => {
    await prepare(t);
    await openSession(t, '壳-免密');
    await refreshTrayMenu(t);
    await clickTrayItem(t, '退出', { afterMs: 400 }); // 稍后再点：留出断开调试连接的时间
    await t.main.close();
    await app.close();
    const code = await t.waitExit();
    t.equal(code, 0, '退出码');
    await sleep(500);
    t.equal((await t.backends()).length, 0, '退出后没有残留的后端进程');
    await restart();
    t.equal(await windowVisible(t), true, '还能再启动');
    return '退出码 0';
  });
}
