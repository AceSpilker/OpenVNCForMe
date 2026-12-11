/**
 * 标签页：快速直连与收藏、右键菜单、拖拽排序、关闭与会话小结；
 * 断线自动重连：服务端重启后自动恢复、连不上时按 1 秒 / 2 秒 / 4 秒退避、次数用完就停下、稳定运行后计数归零。
 */
import {
  addConnection,
  closedPort,
  connect,
  dialogText,
  openSession,
  tabSnapshot,
  updateSettings,
  waitConnected,
  waitMessage,
  waitMessagesCleared,
  waitStatusText,
} from '../helpers.mjs';

export const title = '标签页与自动重连';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 当前所有会话标签里第 index 个「看得见」的标签（分屏墙的会话不进标签栏） */
function tabBox(app, index) {
  return app.eval(
    (i) => {
      const el = document.querySelectorAll('.tab-session')[i];
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: el.querySelector('.tab-title')?.textContent.trim() };
    },
    index,
  );
}

/** 右键点某个标签（同名标签有多个时按 index 指定），返回随后出现的菜单项 */
async function openTabMenu(app, name, index = null) {
  await app.click('.tab-session', { text: name, index, button: 'right' });
  await app.waitFor(() => document.querySelectorAll('.el-dropdown-menu__item').length > 0, { label: '标签右键菜单' });
  await sleep(350);
  return app.eval(() =>
    Array.from(document.querySelectorAll('.el-dropdown-menu__item'))
      .filter((el) => el.getBoundingClientRect().width > 0)
      .map((el) => ({ text: el.textContent.trim(), disabled: el.classList.contains('is-disabled') })),
  );
}

/**
 * 停掉服务端以后，记录会话状态文字每次变化的时刻，直到会话彻底断开为止。
 * 返回 [{ at, status, text, attempt }]，at 是相对第一条记录的毫秒数。
 */
async function recordUntilClosed(app, name, timeoutMs = 15000) {
  const started = Date.now();
  const log = [];
  let last = '';
  while (Date.now() - started < timeoutMs) {
    const tab = await tabSnapshot(app, name);
    // 服务端刚被停掉的那一瞬，断线事件可能还没传到：从状态第一次变化开始记
    if (tab?.status === 'connected') {
      await sleep(20);
      continue;
    }
    const key = `${tab?.status}|${tab?.statusText}`;
    if (key !== last) {
      last = key;
      log.push({ at: Date.now() - started, status: tab?.status, text: tab?.statusText ?? '', attempt: tab?.reconnectAttempt });
    }
    if (tab?.status === 'closed') return log;
    await sleep(40);
  }
  throw new Error(`等了 ${timeoutMs}ms 会话也没有彻底断开；记录：${JSON.stringify(log)}`);
}

let prepared = null;

/** 建好用例要用的几条连接、把重连参数调成好观察的值。推迟到第一个用例开头再准备 */
function prepare(t) {
  prepared ??= (async () => {
    const vncPort = t.env.vncPort;
    await addConnection(t, { name: '标签-A', port: vncPort, env: 'test' });
    await addConnection(t, { name: '标签-B', port: vncPort, env: 'office' });
    await addConnection(t, { name: '标签-C', port: vncPort, env: 'home' });
    await addConnection(t, { name: '重连-带密码', port: t.env.vncAuthPort, env: 'pre' });
    await updateSettings(t, { retryTimes: 3, retryInterval: 1, reconnect: true, autoLock: 0 });
  })();
  return prepared;
}

export async function run(t) {
  const { app } = t;
  const vncPort = t.env.vncPort;

  await t.test('快速直连：输入 地址:端口 回车就连；临时标签可一键存入连接库并收藏', async () => {
    await prepare(t);
    const target = `127.0.0.1:${vncPort}`;
    await app.type('.quick-connect input', 'a:b:c');
    await app.press('Enter');
    await waitMessage(app, '请输入 地址:端口');
    await waitMessagesCleared(app); // 提示条挡着输入框
    await app.type('.quick-connect input', target);
    await app.press('Enter');
    await app.waitFor(
      () => {
        const tabs = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs;
        return tabs.length === 1 && tabs[0].status === 'connected' && tabs[0].stats.frontFps > 0;
      },
      { label: '快速直连出画面' },
    );
    const tab = (await app.state('sessions')).tabs[0];
    t.equal(tab.connectionId, null, '快速直连建立的是临时会话（没有入库）');
    t.equal(tab.name, target, '标签名');
    t.equal(await app.eval(() => document.querySelector('.quick-connect input').value), '', '连上以后输入框清空');
    t.equal(await app.count('.tab-session .tab-star'), 1, '临时标签上有收藏星标');

    await app.click('.tab-session .tab-star');
    await waitMessage(app, '已存入连接库并收藏');
    await app.waitFor(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs[0].connectionId !== null, {
      label: '标签挂到新建的连接上',
    });
    const savedId = (await tabSnapshot(app, target)).connectionId;
    const saved = (await app.state('connections')).connections.find((c) => c.id === savedId);
    t.expect(!!saved, '连接库里应有这条连接');
    t.equal(saved.favorite, true, '默认收藏');
    t.equal(Number(saved.port), vncPort, '端口');
    t.equal(await app.count('.tab-session .tab-star'), 0, '存好以后星标消失');
    t.equal((await app.state('sessions')).tabs.length, 1, '会话本身没有断开重连');

    // 连不上的地址：给出带排查建议的对话框
    await waitMessagesCleared(app);
    await app.type('.quick-connect input', `127.0.0.1:${await closedPort()}`);
    await app.press('Enter');
    await app.waitFor(() => window.__e2eDialogText().includes('主机不可达'), { label: '快速直连失败的对话框' });
    t.expect((await dialogText(app)).includes('排查建议'), '对话框里应有排查建议');
    await app.click('.el-dialog button', { text: '关闭', exact: true });
    return `已收藏为「${saved.name}」`;
  });

  await t.test('标签右键菜单：再开一个会话、关闭右侧标签、关闭其他标签', async () => {
    await prepare(t);
    await openSession(t, '标签-A');
    await connect(t, '标签-B');
    await waitConnected(app, '标签-B');
    await app.click('.session-view .fb-item', { text: '控制中', exact: true }); // 第二个标签切成只读，后面用来核对「再开一个」有没有继承
    await connect(t, '标签-C');
    await waitConnected(app, '标签-C');
    t.equal(await app.count('.tab-session'), 3, '三个标签');

    await openTabMenu(app, '标签-B');
    await app.click('.el-dropdown-menu__item', { text: '关闭右侧标签', exact: true });
    await app.waitFor(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs.length === 2, {
      label: '只剩两个标签',
    });
    t.equal(JSON.stringify((await app.state('sessions')).tabs.map((x) => x.name)), JSON.stringify(['标签-A', '标签-B']), '「关闭右侧」关掉的是「标签-C」');

    await openTabMenu(app, '标签-B');
    await app.click('.el-dropdown-menu__item', { text: '再开一个会话', exact: true });
    await app.waitFor(
      () => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs.length === 3,
      { label: '又多出一个标签' },
    );
    await app.waitFor(() => document.querySelectorAll('.tab-session').length === 3, { label: '标签栏出现三个标签' });
    const copy = (await app.state('sessions')).tabs[2];
    t.equal(copy.name, '标签-B', '新标签连的是同一台主机');
    t.equal(copy.readOnly, true, '只读设置跟着带过去');
    t.equal(copy.sessionId, (await app.state('ui')).activeSessionId, '新标签成为当前标签');

    // 新标签排在最后：右边没有别的标签
    let items = await openTabMenu(app, '标签-B', 1);
    t.equal(items.find((item) => item.text === '关闭右侧标签')?.disabled, true, '右边没有标签时「关闭右侧」变灰');
    t.equal(items.find((item) => item.text === '关闭其他标签')?.disabled, false, '有别的标签时「关闭其他」可点');

    // 「关闭其他标签」：只留当前这个
    await app.click('.el-dropdown-menu__item', { text: '关闭其他标签', exact: true });
    await app.waitFor(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs.length === 1, {
      label: '只剩一个标签',
    });
    t.equal((await app.state('sessions')).tabs[0].readOnly, true, '留下的是右键点的那个标签');
    t.equal((await app.state('sessions')).tabs[0].status, 'connected', '留下的标签没有被断开');

    // 只剩一个标签时两项都是灰的
    items = await openTabMenu(app, '标签-B');
    t.equal(
      items.map((item) => `${item.text}${item.disabled ? '（灰）' : ''}`).join(','),
      '再开一个会话,关闭右侧标签（灰）,关闭其他标签（灰）',
      '入库连接的右键菜单',
    );
    await app.press('Escape');
    await app.hover('.workspace');
    await sleep(300);
    return '关闭右侧 / 再开一个 / 关闭其他';
  });

  await t.test('标签拖拽排序：按住一个标签拖到另一个标签上，松手即换位', async () => {
    await prepare(t);
    await openSession(t, '标签-A');
    await connect(t, '标签-B');
    await waitConnected(app, '标签-B');
    t.equal(JSON.stringify((await app.state('sessions')).tabs.map((x) => x.name)), JSON.stringify(['标签-A', '标签-B']), '初始顺序');
    const from = await tabBox(app, 1);
    const to = await tabBox(app, 0);
    await app.drag({ x: from.x, y: from.y }, { x: to.x + 20, y: to.y }, 12);
    await sleep(200);
    const after = (await app.state('sessions')).tabs.map((x) => x.name);
    t.equal(JSON.stringify(after), JSON.stringify(['标签-B', '标签-A']), '拖完以后「标签-B」排到了前面');
    const titles = await app.eval(() => Array.from(document.querySelectorAll('.tab-session .tab-title')).map((el) => el.textContent.trim()));
    t.equal(JSON.stringify(titles), JSON.stringify(after), '标签栏的画面顺序跟着变');
    t.equal((await app.state('sessions')).tabs.length, 2, '拖动不会把标签拖丢');
    t.equal((await tabSnapshot(app, '标签-A')).status, 'connected', '会话不受影响');
    return '标签-B ↔ 标签-A';
  });

  await t.test('关闭标签：× 和「断开」都会弹出会话小结；关掉最后一个标签回到连接中心', async () => {
    await prepare(t);
    await openSession(t, '标签-A');
    await connect(t, '标签-B');
    await waitConnected(app, '标签-B');
    await app.click('.tab-session .tab-close', { index: 0 });
    await app.waitFor(() => window.__e2eDialogText().includes('会话小结'), { label: '会话小结' });
    const summary = await dialogText(app);
    t.expect(summary.includes('标签-A'), `小结里写明主机：${summary.slice(0, 80)}`);
    t.expect(/会话时长/.test(summary) && /下行流量/.test(summary), '小结里有时长和流量');
    await app.click('.el-dialog button', { text: '知道了', exact: true });
    t.equal(JSON.stringify((await app.state('sessions')).tabs.map((x) => x.name)), JSON.stringify(['标签-B']), '关掉的是点了 × 的那个');

    await app.click('.session-view .fb-item', { text: '断开', exact: true });
    await app.waitFor(() => window.__e2eDialogText().includes('会话小结'), { label: '断开后的小结' });
    await app.click('.el-dialog button', { text: '知道了', exact: true });
    await app.waitFor(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions').tabs.length === 0, { label: '标签全部关闭' });
    t.equal((await app.state('ui')).view, 'connections', '最后一个标签关掉后回到连接中心');
    t.equal(await app.count('.tab-session'), 0, '标签栏里没有会话标签了');
    return '小结弹窗 + 回到连接中心';
  });

  await t.test('断线自动重连：服务端重启后自己恢复画面；稳定运行 30 秒后再断线，重试次数从头算', async () => {
    await prepare(t);
    const first = await openSession(t, '标签-A');
    await t.servers.stopVnc();
    await waitStatusText(app, '标签-A', '第 1/3 次自动重连');
    t.equal((await tabSnapshot(app, '标签-A')).status, 'reconnecting', '断线后进入重连状态');
    t.expect(((await app.text('.canvas-frame')) ?? '').includes('自动重连'), '画面上写明正在自动重连');
    await t.servers.startVnc(); // 在第一次重试发出去之前就回来
    const back = await waitConnected(app, '标签-A', 15000);
    t.equal(back.reconnectAttempt, 1, '重试了一次就连上');
    t.equal(back.sessionId === first.sessionId, false, '后端重建了会话（会话号变了）');
    t.equal((await app.state('ui')).sessionTabs.length, 1, '标签还在');
    t.equal((await app.state('ui')).activeSessionId, back.sessionId, '当前标签指向新的会话');
    t.equal((await app.text('.canvas-frame') ?? '').includes('自动重连'), false, '画面上的重连提示消失');

    // 稳定运行满 30 秒后再断一次：计数归零，从「第 1/3 次」重新开始
    const waitMs = back.firstFrameAt + 31_000 - Date.now();
    await sleep(Math.max(0, waitMs));
    await t.servers.stopVnc();
    const again = await waitStatusText(app, '标签-A', '第 1/3 次自动重连');
    t.equal(again.reconnectAttempt, 1, '稳定运行后的断线算新故障：重试次数从头算');
    await t.servers.startVnc();
    await waitConnected(app, '标签-A', 15000);
    return '两次都自动恢复';
  });

  await t.test('一直连不上：按 1 秒 / 2 秒 / 4 秒的间隔重试，次数用完就停下并说明原因', async () => {
    await prepare(t);
    await openSession(t, '标签-A');
    await t.servers.stopVnc();
    const log = await recordUntilClosed(app, '标签-A');
    try {
      const texts = log.map((item) => item.text);
      t.equal(JSON.stringify(texts), JSON.stringify(['第 1/3 次自动重连', '第 2/3 次自动重连', '第 3/3 次自动重连', '已自动重连 3 次，仍未连上']), '状态文字的变化顺序');
      t.equal(log.at(-1).status, 'closed', '最后停在已断开');
      // 间隔逐次翻倍：1 秒、2 秒、4 秒
      const gaps = [log[1].at - log[0].at, log[2].at - log[1].at, log[3].at - log[2].at];
      const near = (value, expected) => Math.abs(value - expected) < 700;
      t.expect(near(gaps[0], 1000), `第 1 → 2 次的间隔应约 1 秒：${gaps[0]}ms`);
      t.expect(near(gaps[1], 2000), `第 2 → 3 次的间隔应约 2 秒：${gaps[1]}ms`);
      t.expect(near(gaps[2], 4000), `第 3 次到放弃应约 4 秒：${gaps[2]}ms`);
      t.expect(((await app.text('.canvas-frame')) ?? '').includes('已自动重连 3 次'), '画面上说明重试次数已用完');
      // 停下以后不再自己重试
      await sleep(2500);
      t.equal((await tabSnapshot(app, '标签-A')).status, 'closed', '不会无限重连');

      // 用户点「重新连接」：服务端回来以后能连上（finally 里统一重启服务端，这里只等它就绪）
      await t.servers.startVnc();
      await app.click('.session-view button', { text: '重新连接', exact: true });
      await waitConnected(app, '标签-A', 15000);
      t.equal((await app.state('sessions')).tabs.length, 1, '重连后还是同一个标签');
      return `间隔 ${gaps.map((g) => Math.round(g / 100) / 10).join(' / ')} 秒`;
    } finally {
      await t.servers.startVnc();
    }
  });

  await t.test('带密码的主机断线重连：不再询问密码；关掉自动重连后直接断开', async () => {
    await prepare(t);
    const tab = await openSession(t, '重连-带密码');
    t.equal(tab.connectionId !== null, true, '这是入库的连接');
    await t.servers.stopVncAuth();
    await waitStatusText(app, '重连-带密码', '第 1/3 次自动重连');
    await t.servers.startVncAuth();
    const back = await waitConnected(app, '重连-带密码', 15000);
    t.equal(back.status, 'connected', '用密钥库里的密码自动重连，全程没有弹密码框');
    t.equal(await app.eval(() => window.__e2eDialogText().length), 0, '没有弹出任何对话框');

    // 关掉自动重连：断线后不再重试，直接停在已断开
    await updateSettings(t, { reconnect: false });
    await t.servers.stopVncAuth();
    const closed = await waitStatusText(app, '重连-带密码', '连接已断开');
    t.equal(closed.status, 'closed', '没有自动重连');
    t.equal(closed.reconnectAttempt, back.reconnectAttempt, '没有发起新的重试');
    t.expect(((await app.text('.canvas-frame')) ?? '').includes('连接已断开'), '画面上写明连接已断开');
    await t.servers.startVncAuth();
    await updateSettings(t, { reconnect: true });
    return '免密重连 + 手动关闭自动重连';
  });

}
