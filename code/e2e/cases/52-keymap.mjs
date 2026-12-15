/**
 * 键位映射：macOS 上默认把 Cmd 发成远程的 Ctrl（办公预设）；Windows / Linux 本机控制 Mac 远程时把 Ctrl 发成 Cmd；
 * 单台主机可以改成原样发送或自定义映射；设置页里能套用办公预设、增删映射行；全局预设改了，新会话跟着变。
 */
import { addConnection, openSession, recordKeys, tabSnapshot, updateSettings, waitMessage } from '../helpers.mjs';

export const title = '键位映射';

/** X11 keysym：Ctrl=65507、Meta_L=65511、Alt=65513、Super_L=65515（Cmd / Win 键按下时发的就是它） */
const KEYSYM = { CTRL: 65507, META: 65511, ALT: 65513, SUPER: 65515 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let prepared = null;

function prepare(t) {
  prepared ??= (async () => {
    const port = t.env.vncPort;
    await addConnection(t, { name: '键位-跟随全局', port, env: 'test' });
    await addConnection(t, { name: '键位-原样发送', port, env: 'test', keymapMode: 'native', keymap: [] });
    await addConnection(t, { name: '键位-自定义', port, env: 'test', keymapMode: 'custom', keymap: [{ local: 'Meta', remote: 'Alt' }] });
    await updateSettings(t, { keymapPreset: 'office', keymap: [], autoLock: 0 });
  })();
  return prepared;
}

/** 打开会话、记录发到远程的按键，再单独按一下 / 松开 Cmd 键，返回这次发出的 keysym 序列 */
async function pressMetaIn(t, name) {
  await openSession(t, name);
  await recordKeys(t.app);
  // 只带修饰键标志的合成按键不会产生 Cmd 自己的 keydown，所以 Cmd 要单独按一下
  await t.app.tapModifier('Meta');
  await sleep(150);
  return t.app.eval(() => window.__keys.splice(0));
}

export async function run(t) {
  const { app } = t;

  await t.test('三种键位模式：默认办公映射把 Cmd 发成 Ctrl；原样发送发 Meta_L；自定义映射按表来', async () => {
    await prepare(t);
    t.equal(JSON.stringify(await pressMetaIn(t, '键位-跟随全局')), JSON.stringify([`+${KEYSYM.CTRL}`, `-${KEYSYM.CTRL}`]), '默认：macOS 的 Cmd → 远程 Ctrl');
    const native = await pressMetaIn(t, '键位-原样发送');
    t.equal(JSON.stringify(native), JSON.stringify([`+${KEYSYM.META}`, `-${KEYSYM.META}`]), '原样发送：Cmd 按 Meta_L 原样发出');
    const custom = await pressMetaIn(t, '键位-自定义');
    t.equal(JSON.stringify(custom), JSON.stringify([`+${KEYSYM.ALT}`, `-${KEYSYM.ALT}`]), '自定义：这张表里写的是 Cmd → Alt');
    const tab = await tabSnapshot(app, '键位-自定义');
    t.equal(tab.keymapMode, 'custom', '会话带着这台主机自己的键位设置');
    return 'Ctrl / Meta_L / Alt';
  });

  await t.test('全局预设改成「原样发送」：跟随全局的主机跟着变，原来自定义的那台不受影响', async () => {
    await prepare(t);
    await updateSettings(t, { keymapPreset: 'native', keymap: [] });
    t.equal(JSON.stringify(await pressMetaIn(t, '键位-跟随全局')), JSON.stringify([`+${KEYSYM.META}`, `-${KEYSYM.META}`]), '跟随全局的主机：Cmd 原样发出');
    t.equal(JSON.stringify(await pressMetaIn(t, '键位-自定义')), JSON.stringify([`+${KEYSYM.ALT}`, `-${KEYSYM.ALT}`]), '自定义映射的主机不受全局预设影响');
    await updateSettings(t, { keymapPreset: 'office', keymap: [] });
    return '全局 / 单机互不干扰';
  });

  await t.test('Windows / Linux 本机控制 Mac 远程：办公预设把 Ctrl 发成 Cmd；远程是别的系统时 Ctrl 原样', async () => {
    await prepare(t);
    await addConnection(t, { name: '键位-Mac远程', port: t.env.vncPort, env: 'test', os: 'mac' });
    await addConnection(t, { name: '键位-Win远程', port: t.env.vncPort, env: 'test', os: 'win' });
    await addConnection(t, { name: '键位-Mac远程-原样', port: t.env.vncPort, env: 'test', os: 'mac', keymapMode: 'native', keymap: [] });
    // 键位配置按 navigator.platform 判断本机是不是 Mac：测试机是 Mac，这里把本机当成 Windows
    await app.eval(() => Object.defineProperty(navigator, 'platform', { get: () => 'Win32', configurable: true }));
    /** 会话开着的时候单独按一下修饰键，返回这次发出的 keysym 序列 */
    const press = async (key) => {
      await recordKeys(app);
      await app.tapModifier(key);
      await sleep(150);
      return app.eval(() => window.__keys.splice(0));
    };
    try {
      await openSession(t, '键位-Mac远程');
      t.equal((await tabSnapshot(app, '键位-Mac远程')).remoteOs, 'mac', '后端告诉界面：这台远程是 Mac');
      t.equal(JSON.stringify(await press('Control')), JSON.stringify([`+${KEYSYM.SUPER}`, `-${KEYSYM.SUPER}`]), 'Mac 远程：Ctrl 发成 Cmd（Super_L）');
      t.equal(JSON.stringify(await press('Alt')), JSON.stringify([`+${KEYSYM.ALT}`, `-${KEYSYM.ALT}`]), 'Alt 不动');
      await openSession(t, '键位-Win远程');
      t.equal(JSON.stringify(await press('Control')), JSON.stringify([`+${KEYSYM.CTRL}`, `-${KEYSYM.CTRL}`]), 'Windows 远程：Ctrl 原样');
      await openSession(t, '键位-Mac远程-原样');
      t.equal(JSON.stringify(await press('Control')), JSON.stringify([`+${KEYSYM.CTRL}`, `-${KEYSYM.CTRL}`]), '那台主机选了「原样发送」：不换');
    } finally {
      await app.eval(() => delete navigator.platform);
    }
    return 'Mac 远程 Ctrl → Cmd，其余不变';
  });

  await t.test('设置 → 键位映射：套用办公预设、添加 / 删除映射行', async () => {
    await prepare(t);
    await app.click('.top-actions button', { index: 3 });
    await app.waitFor(() => !!document.querySelector('.settings-tabs'), { label: '设置页' });
    await app.click('.settings-tabs .el-tabs__item', { text: '键位映射' });
    // 设置对象是响应式代理：要先在页面里转成普通数据再带出来，否则只剩空对象
    const rows = () =>
      app.eval(() =>
        JSON.parse(JSON.stringify(document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings').settings.keymap)),
      );
    const rowCount = (count) =>
      app.waitFor(
        (n) => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings').settings.keymap.length === n,
        { label: `映射表变成 ${count} 行` },
        count,
      );
    const rowIs = (index, field, value) =>
      app.waitFor(
        ({ index, field, value }) =>
          document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings').settings.keymap[index]?.[field] === value,
        { label: `第 ${index + 1} 行的「${field}」变成 ${value}` },
        { index, field, value },
      );
    t.equal((await rows()).length, 0, '出厂状态：空表（跟随预设）');

    await app.click('.settings-wrap button', { text: '套用办公预设', exact: true });
    await waitMessage(app, '已应用办公映射');
    await rowCount(3);
    const office = await rows();
    t.equal(JSON.stringify(office), JSON.stringify([{ local: 'Meta', remote: 'Control' }, { local: 'Alt', remote: 'Super' }, { local: 'Control', remote: 'Alt' }]), '办公预设：Cmd→Ctrl、Option→Super、Ctrl→Alt');

    await app.click('.settings-wrap button', { text: '添加映射', exact: true });
    await rowCount(4);
    // 新增的一行默认是 Meta → Control：把发送目标改成 Super
    await app.click('.settings-wrap .el-table tbody tr:nth-child(4) .el-select', { index: 1 });
    await app.click('.el-select-dropdown__item', { text: 'Super', exact: true });
    await rowIs(3, 'remote', 'Super');
    await app.click('.settings-wrap .el-table tbody tr:nth-child(4) button', { text: '删除', exact: true });
    await rowCount(3);

    // 改映射要真的生效：把第一行改成 Meta → Alt
    await app.click('.settings-wrap .el-table tbody tr:nth-child(1) .el-select', { index: 1 });
    await app.click('.el-select-dropdown__item', { text: 'Alt', exact: true });
    await rowIs(0, 'remote', 'Alt');
    await app.click('.tabbar .tab-item', { text: '连接中心' });
    await app.waitFor(() => document.querySelectorAll('.host-card').length > 0, { label: '连接中心' });
    t.equal(JSON.stringify(await pressMetaIn(t, '键位-跟随全局')), JSON.stringify([`+${KEYSYM.ALT}`, `-${KEYSYM.ALT}`]), '设置页里改的映射，新会话立刻按它发送');
    await updateSettings(t, { keymapPreset: 'office', keymap: [] });
    return '预设 / 增删 / 即时生效';
  });
}
