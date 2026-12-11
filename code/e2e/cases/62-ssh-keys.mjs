/**
 * SSH 私钥与多跳：私钥登录（测试跳板机关掉密码认证，能连上只能是因为私钥）、
 * 带口令的私钥（口令错 → 现场补口令，填对后记住）、两跳跳板（第二跳的账号写在地址里）。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  addConnection,
  answerPasswordPrompt,
  connectFromCard,
  openNewConnection,
  openSession,
  SECRETS_FILE,
  waitConnected,
  waitDrawerClosed,
} from '../helpers.mjs';

export const title = 'SSH 私钥与多跳';

const REMOTE_PANE = '.sftp-pane:nth-child(2)';
const USER_INPUT = '.sftp-connect input[placeholder="SSH 登录用户名"]';
const PASS_INPUT = '.sftp-connect input[placeholder^="SSH 密码"]';
const KEY_INPUT = '.sftp-connect input[placeholder^="可选，本机私钥文件路径"]';
const KEY_PASS_INPUT = '.sftp-connect input[placeholder="私钥设置了口令时填写"]';
const NAME_INPUT = '.el-drawer input[placeholder="例如：华东核心业务主机-01"]';
const HOST_INPUT = '.el-drawer input[placeholder="IP 或域名"]';

let prepared = null;

/** 用例要用的连接。推迟到第一个用例开头再准备，只跑别的分组时不会进到这里 */
function prepare(t) {
  prepared ??= (async () => {
    await addConnection(t, { name: '私钥-直连', port: t.env.vncPort, env: 'test' });
    await addConnection(t, {
      name: '私钥-带口令',
      port: t.env.vncPort,
      env: 'pre',
      sshTunnel: true,
      sshHost: '127.0.0.1',
      sshPort: t.env.sshKeyPort,
      sshUser: 'tester',
      sshKeyPath: t.env.sshKeyEnc,
    });
  })();
  return prepared;
}

const remoteNames = (app) =>
  app.eval(
    (selector) => Array.from(document.querySelectorAll(`${selector} .sftp-row .ellipsis`)).map((el) => el.textContent.trim()),
    REMOTE_PANE,
  );

/** 等远端列表里出现某个名字 */
const waitListed = (app, name) =>
  app.waitFor(
    ({ selector, name }) => Array.from(document.querySelectorAll(`${selector} .sftp-row .ellipsis`)).some((el) => el.textContent.trim() === name),
    { label: `列表里出现「${name}」` },
    { selector: REMOTE_PANE, name },
  );

const waitAlert = (app, keyword) =>
  app.waitFor((keyword) => (document.querySelector('.sftp-connect .el-alert')?.textContent ?? '').includes(keyword), { label: `提示里有「${keyword}」` }, keyword);

const alertText = (app) => app.text('.sftp-connect .el-alert');
const clickConnect = (app) => app.click('.sftp-connect button', { text: '连接', exact: true });

export async function run(t) {
  const { app } = t;
  const passphrase = t.env.sshKeyPassphrase;

  await t.test('私钥登录：跳板机不收密码时，文件传输填私钥路径就能登录；带口令的私钥要填对口令', async () => {
    await prepare(t);
    t.expect(t.env.sshKeyEnc && fs.existsSync(t.env.sshKeyEnc), '测试用的带口令私钥没有生成（后端环境里应该装了 bcrypt）');
    await openSession(t, '私钥-直连');
    await app.click('.session-view .fb-item', { text: '文件传输', exact: true });
    await app.waitFor(() => !!document.querySelector('.sftp-connect'), { label: 'SSH 登录表单' });

    // 无口令私钥，不填密码
    await app.type('.sftp-connect .el-input-number input', String(t.env.sshKeyPort));
    await app.type(USER_INPUT, 'tester');
    await app.type(KEY_INPUT, t.env.sshKey);
    await clickConnect(app);
    await waitListed(app, 'welcome.txt');
    t.equal(((await app.text('.sftp-head .el-tag')) ?? '').replace(/\s+/g, ''), 'tester@127.0.0.1', '标题栏显示私钥登录的账号');
    await app.click('.sftp-drawer button', { text: '断开', exact: true });
    await app.waitFor(() => !!document.querySelector('.sftp-connect'), { label: '断开后回到登录表单' });

    // 去掉私钥、改用密码：这台跳板机不收密码，必须被拒（说明刚才能登录靠的是私钥）
    await app.type(PASS_INPUT, 'sftp-pass');
    await app.type(KEY_INPUT, '');
    await app.press('Backspace');
    t.equal(await app.eval((selector) => document.querySelector(selector).value, KEY_INPUT), '', '私钥路径已清空');
    await clickConnect(app);
    await waitAlert(app, '认证失败');

    // 带口令的私钥：不填口令、口令错都过不去
    await app.type(PASS_INPUT, '');
    await app.press('Backspace');
    await app.type(KEY_INPUT, t.env.sshKeyEnc);
    await app.waitFor(() => !!document.querySelector('.sftp-connect input[placeholder="私钥设置了口令时填写"]'), { label: '出现「私钥口令」输入框' });
    await clickConnect(app);
    await waitAlert(app, '口令');
    let alert = await alertText(app);
    t.expect(alert.includes('SSH 主机') && alert.includes('私钥'), `说明是私钥的口令问题：${alert}`);
    await app.type(KEY_PASS_INPUT, 'wrong-pass');
    await clickConnect(app);
    await waitAlert(app, '口令');
    await app.type(KEY_PASS_INPUT, passphrase);
    await clickConnect(app);
    await waitListed(app, 'welcome.txt');
    const names = await remoteNames(app);
    t.expect(names.includes('资料') && names.includes('welcome.txt'), `带口令的私钥登录后列出目录：${names.join('、')}`);

    // 「记住密码」默认勾选：只填了私钥口令时，口令也该记住——关掉抽屉再打开，不用重输就能登录
    const conn = (await app.state('connections')).connections.find((item) => item.name === '私钥-直连');
    const raw = fs.readFileSync(SECRETS_FILE, 'utf8');
    t.expect(raw.includes(`conn:${conn.id}:ssh`), '私钥口令存进了系统密钥库');
    t.expect(!raw.includes(passphrase), '密钥库文件里没有口令明文');
    await app.click('.sftp-drawer button[title="关闭"]');
    await app.waitFor(() => !document.querySelector('.sftp-drawer')?.getBoundingClientRect().width, { label: '抽屉关闭' });
    await app.click('.session-view .fb-item', { text: '文件传输', exact: true });
    await app.waitFor(() => !!document.querySelector('.sftp-connect'), { label: '再次打开登录表单' });
    t.equal(await app.eval((selector) => document.querySelector(selector).value, KEY_INPUT), t.env.sshKeyEnc, '私钥路径还在');
    await clickConnect(app);
    await waitListed(app, 'welcome.txt');
    await app.click('.sftp-drawer button[title="关闭"]');
    return `${names.length} 项，口令记住后免输`;
  });

  await t.test('带口令的私钥建隧道：口令错就弹窗补口令；填对后连上并存进系统密钥库，之后不再问', async () => {
    await prepare(t);
    await connectFromCard(app, '私钥-带口令');
    await app.waitFor(() => window.__e2eDialogText().includes('输入连接密码'), { label: '要私钥口令的弹窗' });
    const first = await app.text('.el-dialog');
    t.expect(first.includes('私钥的口令'), `弹窗应说明要的是 SSH 密码或私钥口令：${first.slice(0, 120)}`);

    await app.type('.el-dialog input[type="password"]', 'wrong-pass');
    await app.click('.el-dialog button', { text: '连接', exact: true });
    await app.waitFor(() => window.__e2eDialogText().includes('认证失败') || window.__e2eDialogText().includes('口令'), { label: '口令错误后再次询问' });
    await app.type('.el-dialog input[type="password"]', passphrase);
    await app.click('.el-dialog button', { text: '连接', exact: true });
    const tab = await waitConnected(app, '私钥-带口令', 25000);
    t.equal(`${tab.width}x${tab.height}`, '1280x720', '画面经「只收私钥」的跳板机送来');

    const raw = fs.readFileSync(SECRETS_FILE, 'utf8');
    t.expect(raw.includes(`conn:${tab.connectionId}:ssh`), '私钥口令存进了系统密钥库');
    t.expect(!raw.includes(passphrase), '密钥库文件里没有口令明文');

    // 关掉标签再连一次：口令从密钥库带出来，不再弹窗
    await app.eval(async () => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      await pinia._s.get('sessions').closeTab(pinia._s.get('ui').activeSessionId, false);
    });
    await connectFromCard(app, '私钥-带口令');
    const prompted = await answerPasswordPrompt(t, passphrase, 2500);
    t.equal(prompted, false, '再连一次不该再问口令');
    await waitConnected(app, '私钥-带口令', 25000);
    return '口令错 → 补口令 → 连上 → 免输';
  });

  await t.test('两跳跳板：先登第一台，再从它里面登第二台（每跳的账号写在各自地址里）；测试连通性和正式连接都经两跳', async () => {
    const { sshPort, sshHop2Port, sshKey, vncPort } = t.env;
    await openNewConnection(app);
    await app.type(NAME_INPUT, '私钥-两跳');
    await app.type(HOST_INPUT, '127.0.0.1');
    await app.type('.el-drawer .el-input-number input', String(vncPort));
    await app.click('.el-drawer .el-tabs__item', { text: '认证与 SSH 隧道' });
    await app.click('.el-drawer .el-switch');
    // 两跳各自带账号：第一跳 tester，第二跳 ops（写在地址里，优先于「SSH 用户」一栏）
    await app.type('.el-drawer input[placeholder^="跳板机地址"]', `tester@127.0.0.1:${sshPort},ops@127.0.0.1:${sshHop2Port}`);
    await app.type('.el-drawer input[placeholder^="可选，PEM"]', sshKey);

    await app.click('.el-drawer button', { text: '测试连通性' });
    await app.waitFor(() => (document.querySelector('.el-drawer')?.textContent ?? '').includes('连通正常'), { timeout: 12000, label: '经两跳测试连通' });

    await app.click('.el-drawer button', { text: '保存', exact: true });
    await waitDrawerClosed(app);
    await connectFromCard(app, '私钥-两跳');
    const tab = await waitConnected(app, '私钥-两跳', 25000);
    t.equal(`${tab.width}x${tab.height}`, '1280x720', '画面经两台跳板机送来');

    // 两台跳板机的主机密钥都记下了（各自「首次信任」）
    const known = fs.readFileSync(path.join(t.env.dataDir, 'known_hosts'), 'utf8');
    t.expect(known.includes(`[127.0.0.1]:${sshPort}`), `第一跳的记录：${known}`);
    t.expect(known.includes(`[127.0.0.1]:${sshHop2Port}`), `第二跳的记录：${known}`);
    return `两跳，画面 ${tab.width}×${tab.height}`;
  });
}
