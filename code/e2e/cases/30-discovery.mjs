/** 局域网发现：扫描与导入、真实网段扫描、网络唤醒（抓包验证魔术包）、审计日志、检查更新 */
import { execFileSync } from 'node:child_process';
import dgram from 'node:dgram';
import os from 'node:os';
import path from 'node:path';
import { CODE_ROOT } from '../lib.mjs';
import {
  addConnection,
  api,
  closeDialog,
  closedPort,
  connectionInput,
  pick,
  probeNow,
  reloadConnections,
  waitMessage,
  waitUntil,
} from '../helpers.mjs';

export const title = '局域网发现 / 唤醒 / 日志';

const MAC = 'aa:bb:cc:dd:ee:01';

/** 打开标题栏上的图标按钮（0 局域网扫描 / 1 模板库 / 2 审计 / 3 设置）并等弹窗标题出现 */
async function openTool(app, index, title) {
  await app.click('.top-actions button', { index });
  await app.waitFor((text) => window.__e2eDialogText().includes(text), { label: `${title}弹窗` }, title);
}

function lanIp() {
  const hit = Object.values(os.networkInterfaces())
    .flat()
    .find((info) => info && info.family === 'IPv4' && !info.internal);
  return hit ? hit.address : null;
}

export async function run(t) {
  const { app } = t;

  await t.test('局域网扫描：发现开放端口、导入为连接、重复导入自动跳过', async () => {
    await openTool(app, 0, '局域网扫描');
    await app.type('.el-dialog input[placeholder^="网段 CIDR"]', '127.0.0.1/32');
    await app.type('.el-dialog input[placeholder^="端口范围"]', `${t.env.vncPort},${t.env.vncAuthPort}`);
    await app.click('.el-dialog .el-checkbox'); // 关掉 mDNS：这轮只验证 TCP 扫描
    await app.click('.el-dialog button', { text: '开始扫描', exact: true });
    await app.waitFor(() => document.querySelectorAll('.el-dialog .el-table__body-wrapper tbody tr').length === 2, {
      timeout: 10000,
      label: '扫描到两行结果',
    });
    const rows = await app.texts('.el-dialog .el-table__body-wrapper tbody tr');
    for (const port of [t.env.vncPort, t.env.vncAuthPort]) {
      t.expect(rows.some((row) => row.includes(`127.0.0.1`) && row.includes(String(port)) && row.includes('TCP')), `结果里缺少 ${port}：${rows.join(' | ')}`);
    }
    // 不勾选 = 全部导入。免密码那台已经在连接库里（华东核心业务主机-01），应被跳过
    await app.click('.el-dialog button', { text: '导入为连接', exact: true });
    await waitMessage(app, '已存在跳过 1 台');
    await app.waitFor(() => window.__e2eDialogText().length === 0, { label: '扫描弹窗关闭' });
    const { connections } = await app.state('connections');
    const imported = connections.find((c) => Number(c.port) === Number(t.env.vncAuthPort));
    t.expect(!!imported, '带密码的那台没有导入');
    t.equal(imported.name, `127.0.0.1:${t.env.vncAuthPort}`, '导入连接的默认名称');
    t.equal(imported.env, 'home', '导入连接的默认环境');
    t.equal(connections.filter((c) => c.host === '127.0.0.1' && Number(c.port) === Number(t.env.vncPort)).length, 1, '已存在的连接不应重复导入');

    // 再扫一次全部导入：都存在了，提示 0 台导入
    await openTool(app, 0, '局域网扫描');
    await app.type('.el-dialog input[placeholder^="网段 CIDR"]', '127.0.0.1/32');
    await app.type('.el-dialog input[placeholder^="端口范围"]', `${t.env.vncPort},${t.env.vncAuthPort}`);
    await app.click('.el-dialog .el-checkbox');
    await app.click('.el-dialog button', { text: '开始扫描', exact: true });
    await app.waitFor(() => document.querySelectorAll('.el-dialog .el-table__body-wrapper tbody tr').length === 2, { timeout: 10000, label: '再次扫描到两行' });
    await app.click('.el-dialog button', { text: '导入为连接', exact: true });
    await waitMessage(app, '导入 0 台，已存在跳过 2 台');

    // 非法网段
    await openTool(app, 0, '局域网扫描');
    await app.type('.el-dialog input[placeholder^="网段 CIDR"]', '999.999.1.1/24');
    await app.click('.el-dialog button', { text: '开始扫描', exact: true });
    await waitMessage(app, '网段格式不正确');
    await closeDialog(app);
    return '2 台发现、1 台导入、1 台跳过';
  });

  await t.test('真实网段扫描：本机所在的 /28 网段（避开 5900），含 mDNS 发现', async () => {
    const ip = lanIp();
    t.expect(!!ip, '本机没有局域网 IPv4 地址');
    await openTool(app, 0, '局域网扫描');
    await app.type('.el-dialog input[placeholder^="网段 CIDR"]', `${ip}/28`);
    // 绝不探测 5900：macOS 上那是系统自带的「屏幕共享」
    await app.type('.el-dialog input[placeholder^="端口范围"]', '5901-5902');
    // 先不依赖应用、用 zeroconf 自己看一眼：这个网络里有没有设备在广播 _rfb._tcp（比如 Mac 的「屏幕共享」）。
    // 有的话，应用的扫描结果里就必须出现 mDNS 来源的条目。只看服务名，不连接任何设备
    const python = path.join(CODE_ROOT, 'backend', '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    const probe = JSON.parse(execFileSync(python, ['-W', 'ignore', '-m', 'tools.mdns_probe', '3'], { cwd: path.join(CODE_ROOT, 'backend'), encoding: 'utf8' }));

    const started = Date.now();
    await app.click('.el-dialog button', { text: '开始扫描', exact: true });
    await app.waitFor(
      () => {
        const button = Array.from(document.querySelectorAll('.el-dialog button')).find((b) => b.textContent.includes('开始扫描'));
        return button && !button.classList.contains('is-loading');
      },
      { timeout: 30000, label: '真实网段扫描结束' },
    );
    const elapsed = Date.now() - started;
    t.expect(elapsed < 25000, `扫描耗时 ${elapsed}ms，太久了`);
    const text = await app.text('.el-dialog');
    t.expect(!text.includes('失败'), `扫描出错：${text.slice(0, 120)}`);
    // 绝不导入、也不连接 mDNS 看到的设备（其中可能有本机 5900 端口上的系统「屏幕共享」）：只数结果里有多少条
    const mdnsRows = await app.eval(() => Array.from(document.querySelectorAll('.el-dialog .el-table .el-tag')).filter((el) => el.textContent.trim() === 'mDNS').length);
    if (probe.found > 0) {
      t.expect(mdnsRows > 0, `网络里有 ${probe.found} 个设备在广播 _rfb._tcp，应用的扫描结果里却一条 mDNS 都没有：${text.replace(/\s+/g, ' ').slice(0, 200)}`);
    }
    await closeDialog(app);
    return `${ip}/28 × 2 个端口，${elapsed}ms；mDNS ${probe.found > 0 ? `发现 ${mdnsRows} 条` : '本网络没有广播 _rfb._tcp 的设备，这一项没验证到'}`;
  });

  await t.test('网络唤醒：魔术包格式正确，只发往填写的广播地址', async () => {
    // 起一个 UDP 监听，抓应用发出来的包
    const socket = dgram.createSocket('udp4');
    const received = [];
    socket.on('message', (message) => received.push(message));
    await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));
    const udpPort = socket.address().port;
    try {
      // 让带 MAC 的那台主机离线，卡片上才会出现「唤醒」
      const conn = (await app.state('connections')).connections.find((c) => c.mac.toLowerCase() === MAC);
      t.expect(!!conn, '没有带 MAC 的连接');
      await api(t, 'PUT', `/api/connections/${conn.id}`, { ...connectionInput(conn), port: await closedPort() });
      await reloadConnections(app);
      await probeNow(app);
      await app.waitFor(() => (document.querySelector('.host-card .rtt-tag')?.textContent ?? '').includes('离线'), { label: '离线' });
      await app.clickIn('.host-card', conn.name, 'button', { text: '唤醒', exact: true });
      await app.waitFor(() => window.__e2eDialogText().includes('Wake-on-LAN'), { label: '唤醒弹窗' });
      t.equal((await app.eval(() => document.querySelector('.el-dialog input[placeholder="AA:BB:CC:DD:EE:FF"]').value)).toLowerCase(), MAC, 'MAC 预填');
      await app.type('.el-dialog input[placeholder^="可选，默认"]', '127.0.0.1');
      await app.type('.el-dialog .el-input-number input', String(udpPort));
      await app.click('.el-dialog button', { text: '发送魔术包', exact: true });
      await waitMessage(app, '魔术包已发送');
      const deadline = Date.now() + 3000;
      while (received.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      t.equal(received.length, 3, '每个地址发 3 次');
      const macBytes = Buffer.from(MAC.replaceAll(':', ''), 'hex');
      for (const packet of received) {
        t.equal(packet.length, 102, '魔术包长度（6 + 16×6）');
        t.expect(packet.subarray(0, 6).equals(Buffer.alloc(6, 0xff)), '前 6 字节应是 0xFF');
        t.expect(packet.subarray(6).equals(Buffer.concat(Array(16).fill(macBytes))), '后 96 字节应是 MAC 重复 16 次');
      }
      // 后端不允许保存非法 MAC
      const badMac = await api(t, 'PUT', `/api/connections/${conn.id}`, { ...connectionInput(conn), mac: 'zz:zz:zz:zz:zz:zz' });
      t.equal(badMac.status, 422, '非法 MAC 不应能保存');
      // 在弹窗里手填非法 MAC 也要被拦住
      await app.clickIn('.host-card', conn.name, 'button', { text: '唤醒', exact: true });
      await app.waitFor(() => window.__e2eDialogText().includes('Wake-on-LAN'), { label: '唤醒弹窗' });
      await app.type('.el-dialog input[placeholder="AA:BB:CC:DD:EE:FF"]', 'zz:zz:zz:zz:zz:zz');
      await app.type('.el-dialog input[placeholder^="可选，默认"]', '127.0.0.1');
      await app.type('.el-dialog .el-input-number input', String(udpPort));
      await app.click('.el-dialog button', { text: '发送魔术包', exact: true });
      await waitMessage(app, 'MAC 地址格式不正确');
      await closeDialog(app);
      // 还原
      await api(t, 'PUT', `/api/connections/${conn.id}`, connectionInput(conn));
      await reloadConnections(app);
      await probeNow(app);
      return '3 个 102 字节的魔术包';
    } finally {
      socket.close();
    }
  });

  await t.test('审计日志：类型显示中文、按类型筛选、清空', async () => {
    await openTool(app, 2, '操作与连接审计');
    /** 当前显示着的审计弹窗里，每一行「类型」列的文字。打开过的弹窗会隐藏着留在页面里，所以只认看得见的那个 */
    const auditTypes = () =>
      app.eval(() => {
        const dialog = Array.from(document.querySelectorAll('.el-dialog')).find(
          (el) => el.getBoundingClientRect().width > 0 && el.textContent.includes('操作与连接审计'),
        );
        return dialog
          ? Array.from(dialog.querySelectorAll('.el-table__body-wrapper tbody tr')).map((row) => row.querySelector('td:nth-child(2)')?.textContent.trim() ?? '')
          : null;
      });
    // 弹窗淡入、列表加载都要时间（机器繁忙时更久）：等到类型列读得到为止
    const types = await waitUntil(async () => {
      const rows = await auditTypes();
      return rows && rows.length > 0 ? rows : false;
    }, { label: '审计记录' });
    t.expect(types.every((type) => /[\u4e00-\u9fa5]/.test(type)), `类型列应显示中文：${types.join('|')}`);
    const all = await app.text('.el-dialog');
    t.expect(all.includes('后端已启动') || all.includes('OpenVNCForMe'), '应有系统启动记录');
    // 筛选「系统」
    await pick(app, '.el-dialog .el-select__wrapper', 0, '系统');
    await waitUntil(async () => {
      const rows = await auditTypes();
      return !!rows && rows.length > 0 && rows.every((type) => type === '系统');
    }, { label: '只剩系统类型' });
    // 清空
    await app.click('.el-dialog button', { text: '清空日志', exact: true });
    await app.waitFor(() => !!document.querySelector('.el-message-box'), { label: '清空确认框' });
    await app.click('.el-message-box button', { text: '确定', exact: true });
    await waitMessage(app, '已清空');
    await waitUntil(async () => (await auditTypes())?.length === 0, { label: '表格已空' });
    await closeDialog(app);
    return `${types.length} 条记录`;
  });

  await t.test('按分组关闭在线探测：整组（含子分组）显示「未探测」、不进离线列表；重新打开后恢复', async () => {
    // 新建一个关掉探测的分组
    await app.click('button[title="新建分组"]');
    await app.type('.el-dialog input[placeholder="分组名称"]', '不便扫描的网段');
    await app.click('.el-dialog .el-checkbox'); // 关掉「探测组内主机的在线状态」
    await app.click('.el-dialog button', { text: '保存', exact: true });
    await app.waitFor(() => (document.querySelector('.sidebar')?.textContent ?? '').includes('不便扫描的网段'), { label: '分组出现' });
    const group = (await app.state('connections')).groups.find((g) => g.name === '不便扫描的网段');
    t.equal(group.probe, false, '分组保存了「不探测」');

    // 子分组默认是探测的，但上级关了就跟着关
    await app.click('button[title="新建分组"]');
    await app.type('.el-dialog input[placeholder="分组名称"]', '网段下的子分组');
    await pick(app, '.el-dialog .el-select__wrapper', 0, '不便扫描的网段');
    await app.click('.el-dialog button', { text: '保存', exact: true });
    await app.waitFor(() => (document.querySelector('.sidebar')?.textContent ?? '').includes('网段下的子分组'), { label: '子分组出现' });
    const child = (await app.state('connections')).groups.find((g) => g.name === '网段下的子分组');
    t.equal(child.probe, true, '子分组自己没有关');
    await addConnection(t, { name: '探测-甲', port: t.env.vncPort, env: 'test', groupId: group.id });
    await addConnection(t, { name: '探测-乙', port: await closedPort(), env: 'test', groupId: child.id });
    await reloadConnections(app);
    await probeNow(app);
    await new Promise((resolve) => setTimeout(resolve, 500));
    for (const name of ['探测-甲', '探测-乙']) {
      const tag = await app.eval(
        (label) => Array.from(document.querySelectorAll('.host-card')).find((card) => card.textContent.includes(label))?.querySelector('.rtt-tag')?.textContent.trim() ?? '',
        name,
      );
      t.expect(tag.includes('未探测'), `「${name}」应显示未探测：${tag}`);
    }
    // 离线列表里没有它们（乙其实连不上，但没探测就不该被算成离线）
    await app.click('.sidebar .nav-item', { text: '离线主机' });
    await app.waitFor(() => (document.querySelector('.toolbar h2')?.textContent ?? '').includes('离线'), { label: '离线视图' });
    t.equal(await app.eval(() => Array.from(document.querySelectorAll('.host-card')).some((card) => card.textContent.includes('探测-'))), false, '没探测的主机不进离线列表');
    await app.click('.sidebar .nav-item', { text: '全部主机' });

    // 重新打开上级分组的探测
    await app.click('.el-tree-node__content .row .tab-close', { scope: '.el-tree-node__content .row', scopeText: '不便扫描的网段' });
    await app.click('.el-dropdown-menu__item', { text: '重命名 / 改色' });
    await app.waitFor(() => window.__e2eDialogText().includes('编辑分组'), { label: '编辑分组弹窗' });
    const checkbox = () =>
      app.eval(() => {
        const dialog = Array.from(document.querySelectorAll('.el-dialog')).find((el) => el.getBoundingClientRect().width > 0);
        return dialog?.querySelector('.el-checkbox')?.classList.contains('is-checked') ?? null;
      });
    t.equal(await checkbox(), false, '弹窗里如实显示「不探测」');
    await app.click('.el-dialog .el-checkbox');
    t.equal(await checkbox(), true, '勾上以后是探测');
    await app.click('.el-dialog button', { text: '保存', exact: true });
    await app.waitFor(() => window.__e2eDialogText().length === 0, { label: '弹窗关闭' });
    t.equal((await app.state('connections')).groups.find((g) => g.name === '不便扫描的网段').probe, true, '分组的探测重新打开');
    await reloadConnections(app);
    await probeNow(app);
    const tagOf = (name) =>
      app.eval(
        (label) => Array.from(document.querySelectorAll('.host-card')).find((card) => card.textContent.includes(label))?.querySelector('.rtt-tag')?.textContent.trim() ?? '',
        name,
      );
    let online = '';
    for (let i = 0; i < 30 && !/\d+ ms/.test(online); i++) {
      online = await tagOf('探测-甲');
      if (!/\d+ ms/.test(online)) {
        await reloadConnections(app);
        await probeNow(app);
      }
    }
    t.expect(/\d+ ms/.test(online), `重新打开后「探测-甲」显示在线：${online}`);
    t.expect((await tagOf('探测-乙')).includes('离线'), '「探测-乙」连不上，如实显示离线');
    return '关 → 子分组继承 → 重新打开';
  });

  await t.test('检查更新：未打包环境给出中文说明，下载 / 安装不可点', async () => {
    await app.click('.top-actions button', { index: 3 });
    await app.waitFor(() => !!document.querySelector('.settings-tabs'), { label: '设置页' });
    await app.click('.settings-tabs .el-tabs__item', { text: '备份与更新' });
    await app.click('.settings-wrap button', { text: '立即检查', exact: true });
    await app.waitFor(() => window.__e2eDialogText().includes('检查更新'), { label: '更新弹窗' });
    /** 当前显示着的更新弹窗里的状态标签（别的弹窗隐藏在页面里，也可能有标签，不能拿「页面里第一个标签」） */
    const updateTag = () =>
      app.eval(() => {
        const dialog = Array.from(document.querySelectorAll('.el-dialog')).find(
          (el) => el.getBoundingClientRect().width > 0 && el.textContent.includes('当前状态'),
        );
        return dialog?.querySelector('.el-tag')?.textContent.trim() ?? '';
      });
    const initial = await updateTag();
    t.expect(initial !== 'idle', `初始状态不应直接显示英文状态码：${initial}`);
    await app.click('.el-dialog button', { text: '检查更新', exact: true });
    await app.waitFor(
      () => {
        const dialog = Array.from(document.querySelectorAll('.el-dialog')).find(
          (el) => el.getBoundingClientRect().width > 0 && el.textContent.includes('当前状态'),
        );
        return (dialog?.querySelector('.el-tag')?.textContent ?? '').includes('开发模式下自动更新不可用');
      },
      { label: '开发模式提示' },
    );
    const disabled = await app.eval(() =>
      Array.from(document.querySelectorAll('.el-dialog button'))
        .filter((button) => ['下载', '安装并重启'].includes(button.textContent.trim()))
        .map((button) => button.disabled),
    );
    t.equal(JSON.stringify(disabled), JSON.stringify([true, true]), '下载 / 安装按钮应禁用');
    await closeDialog(app);
    await app.click('.tabbar .tab-item', { text: '连接中心' });
    return '开发模式提示';
  });
}
