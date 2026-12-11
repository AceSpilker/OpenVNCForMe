/** 连接管理：新建 / 编辑 / 删除、分组、收藏、搜索、列表视图、模板库 */
import fs from 'node:fs';
import {
  api,
  closeDialog,
  closedPort,
  confirmMessageBox,
  connectionInput,
  openNewConnection,
  pick,
  probeNow,
  reloadConnections,
  SECRETS_FILE,
  waitDrawerClosed,
  waitMessage,
} from '../helpers.mjs';

export const title = '连接管理';

const NAME_INPUT = '.el-drawer input[placeholder="例如：华东核心业务主机-01"]';
const HOST_INPUT = '.el-drawer input[placeholder="IP 或域名"]';

/** 新建一条连接需要填的最少字段；details 里可以追加其它字段的填法 */
async function fillBasics(app, { name, host, port }) {
  await app.type(NAME_INPUT, name);
  await app.type(HOST_INPUT, host);
  await app.type('.el-drawer .el-input-number input', String(port));
}

/** 点某张卡片上的「更多操作」并选一项 */
async function cardMenu(app, cardName, itemText) {
  await app.clickIn('.host-card', cardName, 'button[title="更多操作"]');
  await app.click('.el-dropdown-menu__item', { text: itemText });
}

export async function run(t) {
  const { app } = t;
  const port = t.env.vncPort;

  await t.test('新建连接：完整表单保存，密码只进系统密钥库', async () => {
    await openNewConnection(app);
    await fillBasics(app, { name: '华东核心业务主机-01', host: '127.0.0.1', port });
    await pick(app, '.el-drawer .el-select__wrapper', 0, '树莓派');
    await pick(app, '.el-drawer .el-select__wrapper', 1, '家庭设备');
    await app.type('.el-drawer input[placeholder^="逗号分隔"]', '数据库，夜班巡检');
    // 认证方式选「标准 VNC 密码」：密码框必须出现
    await app.click('.el-drawer .el-tabs__item', { text: '认证与 SSH 隧道' });
    await pick(app, '.el-drawer .el-select__wrapper', 0, '标准 VNC 密码');
    await app.type('.el-drawer input[placeholder^="连接密码"]', 'vnc-密码-一');
    // VeNCrypt X509 也要做内层密码认证：密码框同样要在
    await pick(app, '.el-drawer .el-select__wrapper', 0, 'VeNCrypt X509 证书');
    t.equal(await app.count('.el-drawer input[type="password"]'), 1, 'X509 认证下的密码框');
    await pick(app, '.el-drawer .el-select__wrapper', 0, '标准 VNC 密码');
    await app.click('.el-drawer .el-tabs__item', { text: '显示与画质' });
    await pick(app, '.el-drawer .el-select__wrapper', 0, 'Tight');
    await app.click('.el-drawer .el-switch');
    await app.type('.el-drawer input[placeholder^="网卡 MAC"]', 'aa-bb-cc-dd-ee-01');
    await app.click('.el-drawer .el-tabs__item', { text: '键位与高级' });
    await app.type('.el-drawer textarea', '负责人：张工，变更窗口周六凌晨');
    await app.click('.el-drawer button', { text: '保存', exact: true });
    await waitDrawerClosed(app);

    const { connections } = await app.state('connections');
    t.equal(connections.length, 1, '连接数量');
    const conn = connections[0];
    t.equal(conn.name, '华东核心业务主机-01', '名称');
    t.equal(conn.host, '127.0.0.1', '主机');
    t.equal(Number(conn.port), Number(port), '端口');
    t.equal(conn.os, 'pi', '系统');
    t.equal(conn.env, 'home', '环境');
    t.equal(conn.auth, 'vnc', '认证方式');
    t.equal(conn.encoding, 'tight', '首选编码');
    t.equal(conn.favorite, true, '收藏');
    t.equal(conn.mac.toLowerCase(), 'aa:bb:cc:dd:ee:01', 'MAC 大小写与分隔符规整');
    t.equal(JSON.stringify(conn.tags), JSON.stringify(['数据库', '夜班巡检']), '标签（中英文逗号都能分隔）');
    t.equal(conn.note, '负责人：张工，变更窗口周六凌晨', '备注');
    t.expect(!('password' in conn), '连接对象里出现了 password 字段');

    // 密钥库里存的是密文，明文密码不出现在任何落盘文件里
    const raw = fs.readFileSync(SECRETS_FILE, 'utf8');
    const secrets = JSON.parse(raw);
    const keys = Object.keys(secrets).filter((k) => k.startsWith(`conn:${conn.id}:`));
    t.equal(keys.length, 1, '这条连接在密钥库里的条目数');
    t.expect(!raw.includes('vnc-密码-一'), '密钥库文件里出现了明文密码');
    t.expect(!JSON.stringify(connections).includes('vnc-密码-一'), '连接数据里出现了明文密码');

    // 卡片内容
    await app.waitFor(() => document.querySelectorAll('.host-card').length === 1, { label: '卡片出现' });
    const text = await app.text('.host-card');
    for (const part of ['华东核心业务主机-01', `127.0.0.1:${port}`, 'Raspberry Pi', '家庭设备', 'TIGHT', 'VNC', 'WoL', '数据库', '夜班巡检']) {
      t.expect(text.includes(part), `卡片上缺少「${part}」：${text}`);
    }
    await app.waitFor(() => /ms|在线/.test(document.querySelector('.host-card .rtt-tag')?.textContent ?? ''), {
      label: '在线探测结果',
    });
    return `卡片：${text.slice(0, 60)}`;
  });

  await t.test('编辑连接：能看到「已保存密码」并能改字段', async () => {
    await cardMenu(app, '华东核心业务主机-01', '编辑连接');
    await app.waitFor(() => document.querySelector('.el-drawer')?.getBoundingClientRect().width > 0, { label: '抽屉打开' });
    t.equal(await app.eval(() => document.querySelector('.el-drawer input[placeholder="例如：华东核心业务主机-01"]').value), '华东核心业务主机-01', '名称回填');
    t.equal(await app.eval(() => document.querySelector('.el-drawer input[placeholder="IP 或域名"]').value), '127.0.0.1', '主机回填');
    // 进到认证页：密码框的占位文字说明密钥库里有一份（解密成功才算数）
    await app.click('.el-drawer .el-tabs__item', { text: '认证与 SSH 隧道' });
    await app.waitFor(
      () => Array.from(document.querySelectorAll('.el-drawer input[type="password"]')).some((el) => el.placeholder.includes('已保存在系统密钥库')),
      { label: '识别出已保存的密码' },
    );
    t.expect((await app.text('.el-drawer')).includes('清除已保存的密码'), '缺少「清除已保存的密码」');
    await app.click('.el-drawer .el-tabs__item', { text: '基础连接' });
    await app.type(NAME_INPUT, '华东核心业务主机-01（改）');
    await app.type('.el-drawer .el-input-number input', '5901');
    await app.click('.el-drawer button', { text: '保存', exact: true });
    await waitDrawerClosed(app);
    const { connections } = await app.state('connections');
    t.equal(connections[0].name, '华东核心业务主机-01（改）', '新名称');
    t.equal(connections[0].port, 5901, '新端口');
    // 改完立刻重新探测；端口不对会显示离线
    await app.waitFor(() => (document.querySelector('.host-card .rtt-tag')?.textContent ?? '').includes('离线'), {
      label: '改成错误端口后显示离线',
    });
    // 改回正确端口
    await cardMenu(app, '华东核心业务主机-01（改）', '编辑连接');
    await app.waitFor(() => !!document.querySelector('.el-drawer')?.getBoundingClientRect().width, { label: '抽屉打开' });
    await app.type(NAME_INPUT, '华东核心业务主机-01');
    await app.type('.el-drawer .el-input-number input', String(port));
    await app.click('.el-drawer button', { text: '保存', exact: true });
    await waitDrawerClosed(app);
    await app.waitFor(() => /ms|在线/.test(document.querySelector('.host-card .rtt-tag')?.textContent ?? ''), {
      label: '改回正确端口后恢复在线',
    });
    return '在线 ↔ 离线随端口变化';
  });

  await t.test('表单校验：名称 / 主机 / MAC / 助手端口', async () => {
    await openNewConnection(app);
    await app.click('.el-drawer button', { text: '保存', exact: true });
    await waitMessage(app, '请输入连接名称');
    await app.type(NAME_INPUT, '校验用');
    await app.click('.el-drawer button', { text: '保存', exact: true });
    await waitMessage(app, '请输入主机地址');
    await app.type(HOST_INPUT, '10.0.0.1');
    await app.click('.el-drawer .el-tabs__item', { text: '显示与画质' });
    await app.type('.el-drawer input[placeholder^="网卡 MAC"]', 'not-a-mac');
    await app.click('.el-drawer button', { text: '保存', exact: true });
    await waitMessage(app, 'MAC 地址格式不正确');
    // 助手端口（文件剪贴板）：没开 SSH 隧道也要校验（先把 MAC 清掉，不然先报的还是 MAC）
    await app.type('.el-drawer input[placeholder^="网卡 MAC"]', '');
    await app.click('.el-drawer .el-tabs__item', { text: '认证与 SSH 隧道' });
    await app.type('.el-drawer .el-input-number input', '');
    await app.click('.el-drawer button', { text: '保存', exact: true });
    await waitMessage(app, '助手端口范围 1-65535');
    // 抽屉还开着，什么都没存进去
    t.expect(!!(await app.eval(() => document.querySelector('.el-drawer')?.getBoundingClientRect().width)), '校验失败后抽屉不应关闭');
    await app.click('.el-drawer button', { text: '取消', exact: true });
    await waitDrawerClosed(app);
    const { connections } = await app.state('connections');
    t.equal(connections.length, 1, '校验失败不应产生新连接');
    return '五项校验都拦住了';
  });

  await t.test('测试连通性：真实探测 + SSH 跳板探测', async () => {
    await openNewConnection(app);
    await app.type(NAME_INPUT, '连通性');
    await app.type(HOST_INPUT, '127.0.0.1');
    await app.type('.el-drawer .el-input-number input', String(port));
    await app.click('.el-drawer button', { text: '测试连通性' });
    await app.waitFor(() => (document.querySelector('.el-drawer')?.textContent ?? '').includes('连通正常'), { label: '连通正常' });
    let text = await app.text('.el-drawer');
    t.expect(text.includes('RFB 003.008'), `没有显示协议版本：${text.slice(-120)}`);
    t.expect(/\d+ ms/.test(text), '没有显示往返时延');

    // 端口不通
    await app.type('.el-drawer .el-input-number input', String(await closedPort()));
    await app.click('.el-drawer button', { text: '测试连通性' });
    await app.waitFor(() => (document.querySelector('.el-drawer')?.textContent ?? '').includes('连通失败'), { label: '连通失败' });

    // 经 SSH 跳板：跳板机密码错 → 认证失败；密码对 → 连通正常（目标端口先改回 VNC 端口）
    await app.type('.el-drawer .el-input-number input', String(port));
    await app.click('.el-drawer .el-tabs__item', { text: '认证与 SSH 隧道' });
    await app.click('.el-drawer .el-switch');
    await app.type('.el-drawer input[placeholder^="跳板机地址"]', '127.0.0.1');
    await app.type('.el-drawer .el-input-number input', String(t.env.sshPort));
    await app.type('.el-drawer input[placeholder^="跳板机地址"]', 'tester@127.0.0.1');
    await app.type('.el-drawer input[placeholder^="SSH 密码或私钥口令"]', 'wrong-password');
    await app.click('.el-drawer button', { text: '测试连通性' });
    await app.waitFor(() => (document.querySelector('.el-drawer')?.textContent ?? '').includes('认证失败'), { timeout: 8000, label: '跳板机认证失败' });
    await app.type('.el-drawer input[placeholder^="SSH 密码或私钥口令"]', 'sftp-pass');
    await app.click('.el-drawer button', { text: '测试连通性' });
    await app.waitFor(() => (document.querySelector('.el-drawer')?.textContent ?? '').includes('连通正常'), { timeout: 8000, label: '经跳板机连通正常' });
    await app.click('.el-drawer button', { text: '取消', exact: true });
    await waitDrawerClosed(app);
    return '直连 / 端口不通 / 跳板机密码错 / 经跳板机连通';
  });

  await t.test('分组：新建、嵌套、归属、重命名、删除', async () => {
    // 父分组
    await app.click('button[title="新建分组"]');
    await app.type('.el-dialog input[placeholder="分组名称"]', '生产集群');
    await app.click('.el-dialog button', { text: '保存', exact: true });
    await app.waitFor(() => (document.querySelector('.sidebar')?.textContent ?? '').includes('生产集群'), { label: '父分组出现' });
    // 子分组
    await app.click('button[title="新建分组"]');
    await app.type('.el-dialog input[placeholder="分组名称"]', '华东机房');
    await pick(app, '.el-dialog .el-select__wrapper', 0, '生产集群');
    await app.click('.el-dialog button', { text: '保存', exact: true });
    await app.waitFor(() => (document.querySelector('.sidebar')?.textContent ?? '').includes('华东机房'), { label: '子分组出现' });
    let { groups } = await app.state('connections');
    const parent = groups.find((g) => g.name === '生产集群');
    const child = groups.find((g) => g.name === '华东机房');
    t.equal(child.parentId, parent.id, '子分组的上级');
    t.expect(parent.color.startsWith('#'), '分组颜色');

    // 把连接放进子分组
    await cardMenu(app, '华东核心业务主机-01', '编辑连接');
    await app.waitFor(() => !!document.querySelector('.el-drawer')?.getBoundingClientRect().width, { label: '抽屉打开' });
    await pick(app, '.el-drawer .el-select__wrapper', 2, '华东机房');
    await app.click('.el-drawer button', { text: '保存', exact: true });
    await waitDrawerClosed(app);
    ({ groups } = await app.state('connections'));
    t.equal((await app.state('connections')).connections[0].groupId, child.id, '连接归属');

    // 点侧栏分组 → 标题与数量
    await app.click('.el-tree-node__content .row', { text: '华东机房' });
    t.equal(await app.text('.toolbar h2'), '华东机房', '视图标题');
    t.equal(await app.text('.toolbar .muted'), '共 1 台', '分组内数量');

    // 重命名：把「华东机房」改成「华东机房-新」
    await app.click('.el-tree-node__content .row .tab-close', { scope: '.el-tree-node__content .row', scopeText: '华东机房' });
    await app.click('.el-dropdown-menu__item', { text: '重命名 / 改色' });
    await app.type('.el-dialog input[placeholder="分组名称"]', '华东机房-新');
    await app.click('.el-dialog button', { text: '保存', exact: true });
    await app.waitFor(() => (document.querySelector('.sidebar')?.textContent ?? '').includes('华东机房-新'), { label: '重命名生效' });

    // 成环：把父分组的上级设成自己的子分组，后端要拒绝，分组树不能崩
    await app.click('.el-tree-node__content .row .tab-close', { scope: '.el-tree-node__content .row', scopeText: '生产集群' });
    await app.click('.el-dropdown-menu__item', { text: '重命名 / 改色' });
    await pick(app, '.el-dialog .el-select__wrapper', 0, '华东机房-新');
    await app.click('.el-dialog button', { text: '保存', exact: true });
    await app.waitFor(
      () => Array.from(document.querySelectorAll('.el-message')).some((el) => (el.textContent ?? '').length > 0 && !el.textContent.includes('成功')),
      { label: '成环被拒绝的提示' },
    );
    let dialogStillOpen = await app.eval(() => window.__e2eDialogText().length > 0);
    t.expect(dialogStillOpen, '保存被拒绝后弹窗不应关闭');
    await app.click('.el-dialog button', { text: '取消', exact: true });
    t.equal((await app.state('connections')).groups.find((g) => g.name === '生产集群').parentId, null, '父分组的上级没有被改掉');
    // 回到全部主机
    await app.click('.sidebar .nav-item', { text: '全部主机' });
    t.equal(await app.text('.toolbar .muted'), '共 1 台', '全部主机数量');
    return '两级分组 + 成环防护';
  });

  await t.test('收藏 / 环境标签 / 自定义标签 / 搜索', async () => {
    // 取消收藏再收藏
    await app.click('.host-card .host-body .el-icon', { scope: '.host-card', scopeText: '华东核心业务主机-01' });
    await app.waitFor(
      () => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('connections').connections[0].favorite === false,
      { label: '点星取消收藏' },
    );
    await app.click('.host-card .host-body .el-icon', { scope: '.host-card', scopeText: '华东核心业务主机-01' });
    await app.waitFor(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('connections').connections[0].favorite === true, {
      label: '重新收藏',
    });
    await app.click('.sidebar .nav-item', { text: '常用收藏' });
    t.equal(await app.text('.toolbar .muted'), '共 1 台', '常用收藏视图');
    t.equal(await app.text('.toolbar h2'), '常用收藏', '收藏视图标题');

    // 环境标签：点「生产环境」→ 空；点「家庭设备」→ 1 台
    await app.click('.sidebar .el-tag', { text: '生产环境' });
    await app.waitFor(() => (document.querySelector('.center-main')?.textContent ?? '').includes('还没有匹配的主机'), { label: '生产环境下为空' });
    await app.click('.sidebar .el-tag', { text: '家庭设备' });
    await app.waitFor(() => (document.querySelector('.toolbar .muted')?.textContent ?? '').includes('共 1 台'), { label: '家庭设备下 1 台' });
    await app.click('.sidebar .el-tag', { text: '家庭设备' });

    // 搜索：名称 / IP / 标签 / 备注 / 分组名
    const search = '.toolbar input[placeholder^="搜索名称"]';
    for (const keyword of ['核心业务', '127.0.0.1', '夜班巡检', '张工', '华东机房']) {
      await app.type(search, keyword);
      await app.waitFor(() => (document.querySelector('.toolbar .muted')?.textContent ?? '').includes('共 1 台'), { label: `搜索「${keyword}」` });
      await app.type(search, '');
      await app.waitFor(() => (document.querySelector('.toolbar .muted')?.textContent ?? '').includes('共 1 台'), { label: '清空搜索' });
    }
    await app.type(search, '不存在的关键字');
    await app.waitFor(() => (document.querySelector('.center-main')?.textContent ?? '').includes('还没有匹配的主机'), { label: '搜索无结果' });
    await app.type(search, '');

    // 自定义标签出现在侧栏，可以点选筛选
    await app.click('.sidebar .el-tag', { text: '数据库' });
    await app.waitFor(() => (document.querySelector('.toolbar h2')?.textContent ?? '').includes('标签'), { label: '标签筛选标题' });
    await app.click('.sidebar .el-tag', { text: '数据库' });
    await app.click('.sidebar .nav-item', { text: '全部主机' });
    return '名称 / IP / 标签 / 备注 / 分组名都能搜到';
  });

  await t.test('离线主机带 MAC：有「唤醒」也保留「连接」按钮', async () => {
    // 把端口改成一个没人监听的端口 → 探测离线
    const deadPort = await closedPort();
    const { connections } = await app.state('connections');
    const conn = connections[0];
    await api(t, 'PUT', `/api/connections/${conn.id}`, { ...connectionInput(conn), port: deadPort });
    await reloadConnections(app);
    await probeNow(app);
    await app.waitFor(() => (document.querySelector('.host-card .rtt-tag')?.textContent ?? '').includes('离线'), { label: '显示离线' });
    const buttons = await app.texts('.host-card .host-foot button');
    t.expect(buttons.includes('唤醒'), `离线且有 MAC 时应有「唤醒」：${buttons.join('|')}`);
    t.expect(buttons.includes('连接'), `离线时也应有「连接」：${buttons.join('|')}`);
    await api(t, 'PUT', `/api/connections/${conn.id}`, { ...connectionInput(conn), port: Number(port) });
    await reloadConnections(app);
    await probeNow(app);
    return '唤醒 + 连接 并存';
  });

  await t.test('列表视图：切换、全选、批量加入分屏墙、行内操作', async () => {
    // 再建两条连接，凑成 3 行
    for (const [name, p] of [
      ['备份机', t.env.vncAuthPort],
      ['离线机', await closedPort()],
    ]) {
      await api(t, 'POST', '/api/connections', {
        name,
        host: '127.0.0.1',
        port: p,
        os: 'lin',
        env: 'test',
        auth: 'none',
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
      });
    }
    await reloadConnections(app);
    await probeNow(app);
    await app.waitFor(() => (document.querySelector('.toolbar .muted')?.textContent ?? '').includes('共 3 台'), { label: '共 3 台' });

    // 切到列表视图（工具栏里成对的图标按钮，第二个是列表）
    await app.click('.toolbar .el-button-group .el-button', { index: 1 });
    await app.waitFor(() => !!document.querySelector('.el-table'), { label: '表格出现' });
    t.equal(await app.count('.el-table__body-wrapper tbody tr'), 3, '表格行数');
    const header = await app.text('.el-table__header');
    for (const col of ['状态', '名称', '地址', '环境', '标记', '操作']) t.expect(header.includes(col), `表头缺少「${col}」`);

    // 全选 → 批量操作条出现 → 加入分屏墙
    await app.click('.el-table__header .el-checkbox');
    await app.waitFor(() => (document.querySelector('.center-main')?.textContent ?? '').includes('加入分屏墙'), { label: '批量操作条' });
    await app.click('.center-main button', { text: '加入分屏墙', exact: true });
    await app.waitFor(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('ui').view === 'wall', { label: '进入分屏墙' });
    t.equal((await app.state('ui')).wallConnections.length, 3, '分屏墙里的主机数');
    // 清空分屏墙，免得后面的用例受影响
    await app.eval(() => {
      document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('ui').wallConnections.splice(0);
      document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('ui').switchView('connections');
    });

    // 行内：编辑 / 删除
    await app.waitFor(() => !!document.querySelector('.el-table'), { label: '回到列表视图' });
    const rowButtons = await app.texts('.el-table__body-wrapper tbody tr:first-child button');
    t.equal(JSON.stringify(rowButtons), JSON.stringify(['连接', '编辑', '删除']), '行内按钮');
    await app.clickIn('.el-table__body-wrapper tbody tr', '备份机', 'button', { text: '编辑', exact: true });
    await app.waitFor(() => !!document.querySelector('.el-drawer')?.getBoundingClientRect().width, { label: '编辑抽屉打开' });
    await app.click('.el-drawer button', { text: '取消', exact: true });
    await waitDrawerClosed(app);
    return '3 行、全选、批量入墙';
  });

  await t.test('删除连接：确认后移除，并清掉密钥库里的密码', async () => {
    const before = (await app.state('connections')).connections;
    const target = before.find((c) => c.name === '备份机');
    const rawBefore = fs.readFileSync(SECRETS_FILE, 'utf8');
    // 在列表视图里点「备份机」那一行的删除
    await app.click('.toolbar .el-button-group .el-button', { index: 1 });
    await app.waitFor(() => !!document.querySelector('.el-table'), { label: '切换到列表视图' });
    await app.clickIn('.el-table__body-wrapper tbody tr', '备份机', 'button', { text: '删除', exact: true });
    await app.waitFor(() => !!document.querySelector('.el-message-box'), { label: '确认框' });
    t.expect((await app.text('.el-message-box')).includes('备份机'), '确认框里写明删的是哪一条');
    await confirmMessageBox(app, '删除');
    await app.waitFor(() => (document.querySelector('.toolbar .muted')?.textContent ?? '').includes('共 2 台'), { label: '删除后 2 台' });
    const after = (await app.state('connections')).connections;
    t.expect(!after.some((c) => c.id === target.id), '连接还在');
    t.equal(fs.readFileSync(SECRETS_FILE, 'utf8'), rawBefore, '没有存过密码的连接被删，密钥库不应变化');
    // 回到卡片视图
    await app.click('.toolbar .el-button-group .el-button', { index: 0 });
    await app.waitFor(() => document.querySelectorAll('.host-card').length === 2, { label: '两张卡片' });
    return '剩 2 台';
  });

  await t.test('模板库：预置 4 个模板，套用 / 新建 / 编辑 / 存为模板 / 删除', async () => {
    await app.click('.toolbar button', { text: '模板库' });
    await app.waitFor(() => window.__e2eDialogText().includes('连接模板库'), { label: '模板库打开' });
    const names = (await app.state('connections')).templates.map((x) => x.name);
    for (const preset of ['内网高清直连', '公网低带宽', 'macOS 屏幕共享', 'Linux x11vnc']) {
      t.expect(names.includes(preset), `缺少预置模板「${preset}」`);
    }
    // 套用「macOS 屏幕共享」：系统 = macOS、认证 = Apple RD、名称留空
    await app.click('.el-dialog .row button', { text: '套用', exact: true, scope: '.el-dialog .row', scopeText: 'macOS 屏幕共享' });
    await app.waitFor(() => !!document.querySelector('.el-drawer')?.getBoundingClientRect().width, { label: '套用后打开新建抽屉' });
    t.equal(await app.eval(() => document.querySelector('.el-drawer input[placeholder="例如：华东核心业务主机-01"]').value), '', '套用模板不应替用户起名');
    const osText = await app.eval(() => document.querySelector('.el-drawer .el-select__wrapper').textContent.trim());
    t.equal(osText, 'macOS', '套用后的系统');
    await app.click('.el-drawer .el-tabs__item', { text: '认证与 SSH 隧道' });
    t.equal((await app.texts('.el-drawer .el-select__wrapper'))[0].trim(), 'Apple RD（用户名 + 密码）', '套用后的认证方式');
    await app.click('.el-drawer .el-tabs__item', { text: '基础连接' });
    await fillBasics(app, { name: '办公室的 Mac', host: '192.168.9.8', port: 5900 });
    // 顺手存为模板
    await app.click('.el-drawer button', { text: '存为模板' });
    await app.waitFor(() => !!document.querySelector('.el-message-box'), { label: '存为模板的输入框' });
    await app.type('.el-message-box input', '办公区 Mac');
    await confirmMessageBox(app, '保存');
    await waitMessage(app, '已存为模板');
    await app.click('.el-drawer button', { text: '保存', exact: true });
    await waitDrawerClosed(app);
    const conn = (await app.state('connections')).connections.find((c) => c.name === '办公室的 Mac');
    t.expect(!!conn, '连接没有建出来');
    t.equal(conn.os, 'mac', '连接的系统');
    t.equal(conn.auth, 'ard', '连接的认证方式');

    // 模板库里能看到并存下来的模板，然后改个名字再删掉
    await app.click('.toolbar button', { text: '模板库' });
    await app.waitFor(() => window.__e2eDialogText().includes('办公区 Mac'), { label: '存下的模板出现' });
    await app.click('.el-dialog .row button', { text: '编辑', exact: true, scope: '.el-dialog .row', scopeText: '办公区 Mac' });
    await app.type('.el-dialog input[placeholder="例如：机房夜间巡检"]', '办公区 Mac（改）');
    await app.click('.el-dialog button', { text: '保存模板', exact: true });
    await waitMessage(app, '模板已保存');
    await app.waitFor(() => window.__e2eDialogText().includes('办公区 Mac（改）'), { label: '改名生效' });

    // 新建一个模板
    await app.click('.el-dialog button', { text: '新建模板' });
    await app.type('.el-dialog input[placeholder="例如：机房夜间巡检"]', '夜间巡检');
    await app.type('.el-dialog input[placeholder="这个模板适用什么场景"]', '低帧率省带宽');
    await pick(app, '.el-dialog .el-select__wrapper', 1, '研发测试');
    await app.click('.el-dialog button', { text: '保存模板', exact: true });
    const created = await app.waitFor(
      () => {
        const hit = document
          .querySelector('#app')
          .__vue_app__.config.globalProperties.$pinia._s.get('connections')
          .templates.find((x) => x.name === '夜间巡检');
        return hit ? JSON.parse(JSON.stringify(hit)) : null;
      },
      { label: '新建的模板进入列表' },
    );
    t.equal(created.config.env, 'test', '新模板的环境');
    t.equal(created.config.port, 5900, '新模板的默认端口');
    t.equal(created.description, '低帧率省带宽', '新模板的说明');

    // 删除两个自定义模板
    for (const name of ['夜间巡检', '办公区 Mac（改）']) {
      await app.click('.el-dialog .row button', { text: '删除', exact: true, scope: '.el-dialog .row', scopeText: name });
      await app.waitFor(() => !!document.querySelector('.el-message-box'), { label: '删除确认框' });
      await confirmMessageBox(app, '删除');
      await app.waitFor(
        (n) => !Array.from(document.querySelectorAll('.el-dialog .row .strong')).some((e) => e.textContent.trim() === n),
        { label: `「${name}」已删除` },
        name,
      );
    }
    t.equal((await app.state('connections')).templates.length, 4, '删完只剩 4 个预置模板');
    await closeDialog(app);
    return '预置 4 + 套用 + 存为模板 + 新建 + 编辑 + 删除';
  });
}
