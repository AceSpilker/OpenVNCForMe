/**
 * 分屏监控墙：空墙提示、加入分屏墙、每格一条低画质会话、1×2 / 2×2 / 3×3 布局、
 * 放大接管、「已在独立标签中打开」、停止全部 / 重新连接全部、移出分屏墙、
 * 连不上的格子写明原因并可现场处理、服务端重启后恢复。
 */
import { addConnection, closedPort, dialogText, updateSettings, waitConnected, waitMessage, waitMessagesCleared } from '../helpers.mjs';

export const title = '分屏监控墙';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** 有画面的格子（不是「连不上 / 未连接 / 空槽位」那种静态格子） */
const LIVE_TILE = '.wall-tile:not(.wall-tile-static)';

let prepared = null;

/** 建分屏墙用例要用的几台主机。推迟到第一个用例开头再准备 */
function prepare(t) {
  prepared ??= (async () => {
    const port = t.env.vncPort;
    for (const [name, env] of [
      ['墙-A', 'test'],
      ['墙-B', 'office'],
      ['墙-C', 'home'],
    ]) {
      await addConnection(t, { name, port, env });
    }
    await addConnection(t, { name: '墙-带密码', port: t.env.vncAuthPort, env: 'pre' });
    await addConnection(t, { name: '墙-离线', port: await closedPort(), env: 'office' });
    await addConnection(t, { name: '墙-生产', port, env: 'prod' });
    await updateSettings(t, { autoLock: 0, retryTimes: 3, retryInterval: 1, reconnect: true, confirmConnect: true });
  })();
  return prepared;
}

const wallTabs = (app) => app.eval(() => JSON.parse(JSON.stringify(
  document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs.filter((tab) => tab.wall),
)));

function waitWallPicture(app, name, timeout = 25000) {
  return app.waitFor(
    (label) => {
      const tab = document
        .querySelector('#app')
        .__vue_app__.config.globalProperties.$pinia._s.get('sessions')
        .tabs.find((item) => item.wall && item.name === label);
      return tab && tab.status === 'connected' && tab.stats.frontFps > 0 ? JSON.parse(JSON.stringify(tab)) : null;
    },
    { timeout, interval: 250, label: `分屏格「${name}」出画面` },
    name,
  );
}

/** 在连接中心的卡片菜单里点「加入分屏墙」 */
async function addToWall(app, name) {
  await app.clickIn('.host-card', name, 'button[title="更多操作"]');
  await app.click('.el-dropdown-menu__item', { text: '加入分屏墙', exact: true });
  await waitMessage(app, '已加入分屏墙');
  await waitMessagesCleared(app);
}

async function openWall(app) {
  await app.click('.tabbar .tab-item', { text: '分屏墙' });
  await app.waitFor(() => !!document.querySelector('.wall-view'), { label: '分屏墙视图' });
}

function tileText(app, name) {
  return app.eval(
    (label) =>
      Array.from(document.querySelectorAll('.wall-tile'))
        .map((el) => el.innerText.replace(/\s+/g, ' ').trim())
        .find((text) => text.includes(label)) ?? '',
    name,
  );
}

/** 等某个主机的格子里出现指定文字 */
function waitTileText(app, name, text, timeout = 10000) {
  return app.waitFor(
    ({ name, text }) => Array.from(document.querySelectorAll('.wall-tile')).some((el) => el.innerText.includes(name) && el.innerText.includes(text)),
    { timeout, label: `格子「${name}」里出现「${text}」` },
    { name, text },
  );
}

function pickLayout(app, label) {
  return app.click('.wall-view .el-button-group button', { text: label, exact: true });
}

export async function run(t) {
  const { app } = t;

  await t.test('空的分屏墙：提示先去连接中心选主机，格子显示「空槽位」', async () => {
    await prepare(t);
    await openWall(app);
    await waitMessage(app, '请先在连接中心选择主机加入分屏墙');
    t.equal(await app.count('.wall-tile-empty'), 4, '默认 2×2，四个空槽位');
    t.equal((await app.state('sessions')).tabs.length, 0, '没有凭空建立任何会话');
    t.equal(await app.count('.tab-session'), 0, '标签栏里也没有会话');
    // 空槽位里的「选择主机」回到连接中心
    await app.click('.wall-tile-empty button', { text: '选择主机', exact: true });
    await app.waitFor(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('ui').view === 'connections', {
      label: '回到连接中心',
    });
    return '4 个空槽位';
  });

  await t.test('加入分屏墙：每格一条低画质会话，不进标签栏；1×2 / 2×2 / 3×3 布局切换', async () => {
    await prepare(t);
    for (const name of ['墙-A', '墙-B', '墙-C']) await addToWall(app, name);
    t.equal((await app.state('ui')).wallConnections.length, 3, '墙上有三台主机');
    await openWall(app);
    const pictures = [];
    for (const name of ['墙-A', '墙-B', '墙-C']) pictures.push(await waitWallPicture(app, name));
    t.equal(await app.count(LIVE_TILE), 3, '三个有画面的格子');
    t.equal(await app.count('.wall-tile canvas'), 3, '每格有自己的画布');
    t.equal(await app.count('.tab-session'), 0, '分屏墙的会话不进标签栏');
    for (const tab of pictures) {
      t.equal(tab.wall, true, '标记为分屏墙会话');
      t.equal(tab.quality, 'low', '分屏墙用低画质省带宽');
    }
    t.expect((await app.text('.wall-view .toolbar')).includes('省带宽模式'), '工具栏说明是省带宽模式');
    t.equal(await app.count('.wall-tile-empty'), 1, '2×2 还剩一个空槽位');

    await pickLayout(app, '1×2');
    await app.waitFor(() => document.querySelectorAll('.wall-tile:not(.wall-tile-static)').length === 2, { label: '1×2 只显示两格' });
    t.expect((await app.text('.wall-view')).includes('还有 1 台没显示'), '提示还有主机没显示');
    t.equal((await wallTabs(app)).length, 3, '没显示的那台会话没有断开');

    await pickLayout(app, '3×3');
    await app.waitFor(() => document.querySelectorAll('.wall-tile:not(.wall-tile-static)').length === 3, { label: '3×3 三格' });
    await app.waitFor(() => document.querySelectorAll('.wall-tile-empty').length === 6, { label: '3×3 六个空槽位' });
    t.equal((await app.text('.wall-view')).includes('没显示'), false, '3×3 放得下，不再提示');

    await pickLayout(app, '2×2');
    await app.waitFor(() => document.querySelectorAll('.wall-tile-empty').length === 1, { label: '回到 2×2' });
    t.equal((await app.state('ui')).wallLayout, '2x2', '布局记在状态里');
    return '3 格画面，三种布局';
  });

  await t.test('放大接管：格子里的画面变成完整标签，画质恢复；墙上显示「已在独立标签中打开」，不再开第二路', async () => {
    await prepare(t);
    for (const name of ['墙-A', '墙-B']) await addToWall(app, name);
    await openWall(app);
    const wallA = await waitWallPicture(app, '墙-A');
    await waitWallPicture(app, '墙-B');
    const defaultQuality = (await app.state('settings')).settings.defaultQuality;

    await app.click('.wall-tile button[title="放大接管"]', { scope: '.wall-tile', scopeText: '墙-A' });
    await app.waitFor(
      () =>
        document
          .querySelector('#app')
          .__vue_app__.config.globalProperties.$pinia._s.get('sessions')
          .tabs.some((tab) => tab.name === '墙-A' && !tab.wall && tab.status === 'connected' && tab.stats.frontFps > 0),
      { label: '「墙-A」变成普通标签并出画面' },
    );
    const tab = (await app.state('sessions')).tabs.find((item) => item.name === '墙-A');
    t.equal(tab.sessionId, wallA.sessionId, '接管的是同一条会话（没有重连）');
    t.equal(tab.quality, defaultQuality, '接管后画质恢复成常规档');
    t.equal(tab.wall, false, '不再是分屏墙会话');
    t.equal(await app.count('.tab-session'), 1, '标签栏里出现这个标签');
    t.equal((await app.state('ui')).view, 'session', '直接进入完整会话视图');
    t.equal((await app.state('sessions')).tabs.filter((item) => item.name === '墙-A').length, 1, '没有多开一条会话');

    await openWall(app);
    await app.waitFor(() => (document.querySelector('.wall-view')?.textContent ?? '').includes('已在独立标签中打开'), { label: '墙上标明已在标签中打开' });
    t.expect((await tileText(app, '墙-A')).includes('已在独立标签中打开'), `格子说明：${await tileText(app, '墙-A')}`);
    t.equal((await app.state('sessions')).tabs.filter((item) => item.name === '墙-A').length, 1, '墙上没有对同一台主机再开第二路');
    t.equal((await wallTabs(app)).map((item) => item.name).join(','), '墙-B', '墙-B 还在墙上');

    // 直接点格子里的画面也能接管
    await app.click(`${LIVE_TILE} .wall-tile-body`, { scope: '.wall-tile', scopeText: '墙-B' });
    await waitConnected(app, '墙-B');
    t.equal(await app.count('.tab-session'), 2, '两个标签');
    t.equal((await wallTabs(app)).length, 0, '墙上没有会话了');

    // 「切到这个标签」
    await openWall(app);
    await waitTileText(app, '墙-A', '切到这个标签');
    const tabAId = (await app.state('sessions')).tabs.find((item) => item.name === '墙-A').sessionId;
    await app.click('.wall-tile button', { scope: '.wall-tile', scopeText: '墙-A', text: '切到这个标签' });
    await app.waitFor(
      (id) => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('ui').activeSessionId === id,
      { label: '切到「墙-A」标签' },
      tabAId,
    );
    t.equal((await app.state('ui')).view, 'session', '进入会话视图');
    return '接管 / 不重复开 / 切回标签';
  });

  await t.test('停止全部 / 重新连接全部 / 移出分屏墙；离开再回来会话还在', async () => {
    await prepare(t);
    for (const name of ['墙-A', '墙-B', '墙-C']) await addToWall(app, name);
    await openWall(app);
    for (const name of ['墙-A', '墙-B', '墙-C']) await waitWallPicture(app, name);
    const ids = (await wallTabs(app)).map((tab) => tab.sessionId);
    // 离开再回来：会话原样保留
    await app.click('.tabbar .tab-item', { text: '连接中心' });
    await openWall(app);
    await waitWallPicture(app, '墙-A');
    t.equal(JSON.stringify((await wallTabs(app)).map((tab) => tab.sessionId)), JSON.stringify(ids), '离开分屏墙再回来，会话没有重建');

    await app.click('.wall-view button', { text: '停止全部', exact: true });
    await app.waitFor(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs.length === 0, {
      label: '墙上的会话全部关闭',
    });
    t.equal(await app.count(LIVE_TILE), 0, '没有画面了');
    for (const name of ['墙-A', '墙-B', '墙-C']) t.expect((await tileText(app, name)).includes('未连接'), `「${name}」的格子显示未连接`);
    t.equal(
      await app.eval(() => Array.from(document.querySelectorAll('.wall-view button')).find((b) => b.textContent.includes('停止全部'))?.disabled),
      true,
      '没有会话时「停止全部」变灰',
    );

    await app.click('.wall-view button', { text: '重新连接全部', exact: true });
    for (const name of ['墙-A', '墙-B', '墙-C']) await waitWallPicture(app, name);
    t.equal((await wallTabs(app)).length, 3, '三格都回来了');

    const connB = (await app.state('connections')).connections.find((c) => c.name === '墙-B');
    await app.click('.wall-tile button[title="移出分屏墙"]', { scope: '.wall-tile', scopeText: '墙-B' });
    await app.waitFor(
      (id) => !document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('ui').wallConnections.includes(id),
      { label: '「墙-B」从墙上移除' },
      connB.id,
    );
    t.equal((await wallTabs(app)).map((tab) => tab.name).join(','), '墙-A,墙-C', '移出时顺带断开它的会话');
    t.equal(await app.count(LIVE_TILE), 2, '只剩两格');
    return '停止 / 重连 / 移出';
  });

  await t.test('连不上的格子写明原因：离线主机给排查入口，要密码的可以当场输入', async () => {
    await prepare(t);
    for (const name of ['墙-带密码', '墙-离线']) await addToWall(app, name);
    await addConnection(t, { name: '墙-在线', port: t.env.vncPort, env: 'test' });
    await addToWall(app, '墙-在线');
    await openWall(app);
    await waitWallPicture(app, '墙-在线');
    await waitMessage(app, '2 台主机没能连上，原因见分屏格里的提示');
    await waitTileText(app, '墙-离线', '主机不可达');
    const offline = await tileText(app, '墙-离线');
    t.expect(offline.includes('主机不可达'), `离线格子：${offline}`);
    t.expect(offline.includes('查看详情') && offline.includes('重试'), '有「查看详情」和「重试」');
    await waitTileText(app, '墙-带密码', '需要密码');
    t.expect((await tileText(app, '墙-带密码')).includes('输入密码'), '带密码的格子给「输入密码」');

    // 当场输密码
    await app.click('.wall-tile button', { scope: '.wall-tile', scopeText: '墙-带密码', text: '输入密码', exact: true });
    await app.waitFor(() => window.__e2eDialogText().includes('输入连接密码'), { label: '密码弹窗' });
    await app.type('.el-dialog input[type="password"]', 'demo123');
    await app.click('.el-dialog button', { text: '连接', exact: true });
    await app.waitFor(
      () => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('ui').view === 'wall',
      { label: '仍停在分屏墙' },
    );
    await waitWallPicture(app, '墙-带密码');
    t.equal(await app.count('.tab-session'), 0, '输完密码后是墙上的会话，不会变成标签');

    // 离线主机：查看详情 → 带排查建议的对话框
    await app.click('.wall-tile button', { scope: '.wall-tile', scopeText: '墙-离线', text: '查看详情', exact: true });
    await app.waitFor(() => window.__e2eDialogText().includes('主机不可达'), { label: '错误详情对话框' });
    const detail = await dialogText(app);
    t.expect(detail.includes('墙-离线') && detail.includes('排查建议'), `对话框：${detail.slice(0, 100)}`);
    await app.click('.el-dialog button', { text: '关闭', exact: true });
    await app.waitFor(() => window.__e2eDialogText().length === 0, { label: '对话框关闭' });

    // 重试：还是连不上，格子继续说明原因
    await app.click('.wall-tile button', { scope: '.wall-tile', scopeText: '墙-离线', text: '重试', exact: true });
    await sleep(1500);
    t.expect((await tileText(app, '墙-离线')).includes('主机不可达'), '重试后仍写明原因');
    t.equal((await app.state('sessions')).tabs.filter((tab) => tab.name === '墙-离线').length, 0, '没有留下半截会话');
    return '离线 / 要密码 / 在线';
  });

  await t.test('生产环境主机在分屏墙上：不自动连，确认后才连（只读）；确认过一次后重连不再问，移出后重新确认', async () => {
    await prepare(t);
    const noSessions = () =>
      app.waitFor(
        () => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs.length === 0,
        { label: '没有任何会话' },
      );
    await addToWall(app, '墙-生产');
    await openWall(app);
    await waitTileText(app, '墙-生产', '生产环境待确认');
    t.expect((await tileText(app, '墙-生产')).includes('确认并连接'), '格子里给的是「确认并连接」');
    await sleep(1500);
    t.equal((await app.state('sessions')).tabs.length, 0, '没有确认之前不会去连生产主机');

    // 先取消一次：仍然不连
    await app.click('.wall-tile button', { scope: '.wall-tile', scopeText: '墙-生产', text: '确认并连接', exact: true });
    await app.waitFor(() => !!document.querySelector('.el-message-box'), { label: '生产环境确认框' });
    t.expect((await app.text('.el-message-box')).includes('「墙-生产」是生产环境主机'), '确认框写明主机');
    await app.click('.el-message-box button', { text: '取消', exact: true });
    await app.waitFor(() => !document.querySelector('.el-message-box')?.getBoundingClientRect().width, { label: '确认框关闭' });
    await sleep(600);
    t.equal((await app.state('sessions')).tabs.length, 0, '取消后不连');
    t.expect((await tileText(app, '墙-生产')).includes('生产环境待确认'), '格子继续等待确认');

    // 确认连接：墙上的生产主机是只读的
    await app.click('.wall-tile button', { scope: '.wall-tile', scopeText: '墙-生产', text: '确认并连接', exact: true });
    await app.waitFor(() => !!document.querySelector('.el-message-box'), { label: '生产环境确认框' });
    await app.click('.el-message-box button', { text: '继续连接', exact: true });
    await waitWallPicture(app, '墙-生产');
    t.equal((await wallTabs(app)).find((tab) => tab.name === '墙-生产')?.readOnly, true, '分屏墙上的生产主机是只读的');

    // 确认过一次：停止全部 → 重新连接全部，不再问
    await app.click('.wall-view button', { text: '停止全部', exact: true });
    await noSessions();
    await app.click('.wall-view button', { text: '重新连接全部', exact: true });
    await waitWallPicture(app, '墙-生产');
    t.equal(await app.eval(() => !!document.querySelector('.el-message-box')?.getBoundingClientRect().width), false, '确认过的主机重连时不再问');

    // 移出再加回来：要重新确认
    const prodId = (await app.state('connections')).connections.find((c) => c.name === '墙-生产').id;
    await app.click('.wall-tile button[title="移出分屏墙"]', { scope: '.wall-tile', scopeText: '墙-生产' });
    await app.waitFor(
      (id) => !document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('ui').wallConnections.includes(id),
      { label: '移出分屏墙' },
      prodId,
    );
    await app.click('.tabbar .tab-item', { text: '连接中心' });
    await app.waitFor(() => document.querySelectorAll('.host-card').length > 0, { label: '连接中心' });
    await addToWall(app, '墙-生产');
    await openWall(app);
    await waitTileText(app, '墙-生产', '生产环境待确认');

    // 用户在设置里关掉了「连接前确认」：分屏墙就直接连
    await updateSettings(t, { confirmConnect: false });
    await pickLayout(app, '1×2'); // 换一次布局会触发「把没连的连上」
    await waitWallPicture(app, '墙-生产');
    await updateSettings(t, { confirmConnect: true });
    return '确认 → 只读 → 重连不再问 → 移出后重新确认';
  });

  await t.test('服务端重启：分屏格里显示重连中，服务端回来后画面自己恢复', async () => {
    await prepare(t);
    for (const name of ['墙-A', '墙-B']) await addToWall(app, name);
    await openWall(app);
    await waitWallPicture(app, '墙-A');
    await waitWallPicture(app, '墙-B');
    await t.servers.stopVnc();
    await app.waitFor(
      () =>
        document
          .querySelector('#app')
          .__vue_app__.config.globalProperties.$pinia._s.get('sessions')
          .tabs.filter((tab) => tab.wall && tab.status === 'reconnecting').length === 2,
      { label: '两格都进入重连', timeout: 10000 },
    );
    t.expect((await tileText(app, '墙-A')).includes('自动重连'), `格子里写明正在自动重连：${await tileText(app, '墙-A')}`);
    await t.servers.startVnc();
    await waitWallPicture(app, '墙-A');
    await waitWallPicture(app, '墙-B');
    t.equal(await app.count('.tab-session'), 0, '恢复后仍然只在墙上');
    return '两格自动恢复';
  });
}
