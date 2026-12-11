/**
 * SFTP 文件传输：登录远程主机（密码错了的提示）、目录浏览（进子目录 / 回上级）、
 * 上传（选择文件 / 从系统里拖进来）、下载（另存为对话框 / 指定下载目录 / 中文名）、
 * 重命名 / 新建目录 / 删除（含确认与取消）、大文件传输前确认、经跳板机登录、主机密钥变了就拒绝。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { addConnection, openSession, updateSettings, waitMessage, waitMessagesCleared } from '../helpers.mjs';

export const title = '文件传输（SFTP）';

const SSH_PASSWORD = 'sftp-pass';
const SSH_USER = 'tester';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const REMOTE_PANE = '.sftp-pane:nth-child(2)';
const LOCAL_PANE = '.sftp-pane:nth-child(1)';

let prepared = null;

/** 建连接、往远端目录和本地目录里各放几个文件。推迟到第一个用例开头再准备 */
function prepare(t) {
  prepared ??= (async () => {
    await addConnection(t, { name: '文件-直连', port: t.env.vncPort, env: 'test' });
    await addConnection(t, {
      name: '文件-经跳板',
      port: t.env.vncPort,
      env: 'pre',
      sshTunnel: true,
      sshHost: '127.0.0.1',
      sshPort: t.env.sshPort,
      sshUser: SSH_USER,
    });
    await updateSettings(t, { confirmTransfer: true, downloadDir: '', autoLock: 0 });

    const root = t.env.sshRoot;
    fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
    fs.mkdirSync(t.env.filesDir, { recursive: true });
    fs.writeFileSync(path.join(root, '远端资料.txt'), 'OpenVNCForMe 文件传输测试\n'.repeat(200));
    fs.writeFileSync(path.join(root, 'data.bin'), crypto.randomBytes(300 * 1024));
    fs.writeFileSync(path.join(root, 'logs', 'app.log'), 'line 1\nline 2\n');
    fs.writeFileSync(path.join(root, 'empty.txt'), '');
    fs.writeFileSync(path.join(t.env.filesDir, '上传测试.txt'), '从本地上传的文件：中文内容要原样到达。\n'.repeat(100));
    fs.writeFileSync(path.join(t.env.filesDir, '拖拽上传.bin'), crypto.randomBytes(64 * 1024));
    // 51 MB 的稀疏文件：只为了触发「大文件传输前确认」
    const big = path.join(t.env.filesDir, '大文件.bin');
    if (!fs.existsSync(big)) {
      const fd = fs.openSync(big, 'w');
      fs.ftruncateSync(fd, 51 * 1024 * 1024);
      fs.closeSync(fd);
    }
  })();
  return prepared;
}

/** 打开某台主机的会话和它的文件传输抽屉 */
async function openSftp(t, name, sessionPassword) {
  await openSession(t, name, undefined, sessionPassword);
  await t.app.click('.session-view .fb-item', { text: '文件传输', exact: true });
  await t.app.waitFor(() => !!document.querySelector('.sftp-drawer')?.getBoundingClientRect().width, { label: '文件传输抽屉' });
  await t.app.waitFor(() => !!document.querySelector('.sftp-connect'), { label: 'SSH 登录表单' });
}

/** 填登录表单里给出的几项并点「连接」 */
async function login(app, { host, port, user, password }) {
  if (host !== undefined) await app.type('.sftp-connect input[placeholder="主机地址或域名"]', host);
  if (port !== undefined) await app.type('.sftp-connect .el-input-number input', String(port));
  if (user !== undefined) await app.type('.sftp-connect input[placeholder="SSH 登录用户名"]', user);
  if (password !== undefined) await app.type('.sftp-connect input[placeholder="SSH 密码（改用私钥时可留空）"]', password);
  await app.click('.sftp-connect button', { text: '连接', exact: true });
}

/** 登录「文件-直连」用的参数：SSH 就是本机上的测试跳板机 */
function directLogin(t) {
  return { port: t.env.sshPort, user: SSH_USER, password: SSH_PASSWORD };
}

const listNames = (app, pane) =>
  app.eval(
    (selector) => Array.from(document.querySelectorAll(`${selector} .sftp-row .ellipsis`)).map((el) => el.textContent.trim()),
    pane,
  );
const remoteNames = (app) => listNames(app, REMOTE_PANE);
const localNames = (app) => listNames(app, LOCAL_PANE);
const remotePath = (app) => app.eval(() => document.querySelector('.sftp-path .mono')?.textContent.trim() ?? '');

function waitListed(app, pane, name, timeout = 8000) {
  return app.waitFor(
    ({ pane, name }) => Array.from(document.querySelectorAll(`${pane} .sftp-row .ellipsis`)).some((el) => el.textContent.trim() === name),
    { timeout, label: `列表里出现「${name}」` },
    { pane, name },
  );
}

function waitGone(app, pane, name, timeout = 8000) {
  return app.waitFor(
    ({ pane, name }) => !Array.from(document.querySelectorAll(`${pane} .sftp-row .ellipsis`)).some((el) => el.textContent.trim() === name),
    { timeout, label: `列表里不再有「${name}」` },
    { pane, name },
  );
}

/** 等传输队列里某个文件的那一行变成指定状态（同名可能传过多次，任何一行到了就算） */
async function waitTransfer(app, name, status, timeout = 10000) {
  try {
    return await app.waitFor(
      ({ name, status }) =>
        Array.from(document.querySelectorAll('.transfer-panel > div')).some(
          (block) =>
            (block.querySelector('.ellipsis')?.textContent ?? '').includes(name) &&
            block.querySelector('.el-tag')?.textContent.trim() === status,
        ),
      { timeout, interval: 100, label: `「${name}」的传输变成「${status}」` },
      { name, status },
    );
  } catch (err) {
    // 失败时把这一行的文字和悬停提示（出错原因写在 title 里）带出来，省得再猜
    const rows = await app.eval(
      (name) =>
        Array.from(document.querySelectorAll('.transfer-panel > div'))
          .map((block) => `${block.innerText.replace(/\s+/g, ' ').trim()}｜${block.querySelector('.ellipsis')?.getAttribute('title') ?? ''}`)
          .filter((text) => text.includes(name)),
      name,
    );
    throw new Error(`${err.message}；传输行：${rows.join(' / ')}`);
  }
}

/** 在 Node 这边等磁盘上的文件出现 / 消失（页面里读不到文件系统） */
async function waitFile(file, { gone = false, timeout = 10000 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (fs.existsSync(file) !== gone) return true;
    await sleep(50);
  }
  throw new Error(`${gone ? '等文件消失' : '等文件出现'}超时：${file}`);
}

/** 在远端列表的某一行里点一个按钮（按 title 找） */
function clickRemote(app, name, title) {
  return app.click(`${REMOTE_PANE} .sftp-row button[title="${title}"]`, { scope: '.sftp-row', scopeText: name });
}

/** 等一个输入框（ElMessageBox.prompt / confirm）出现 */
function waitPrompt(app, label) {
  return app.waitFor(() => !!document.querySelector('.el-message-box')?.getBoundingClientRect().width, { label });
}

function waitPromptClosed(app) {
  return app.waitFor(() => !document.querySelector('.el-message-box')?.getBoundingClientRect().width, { label: '输入框关闭' });
}

/** 「文件-直连」：开会话、开抽屉、登录 */
async function openAndLogin(t) {
  await prepare(t);
  await openSftp(t, '文件-直连');
  await login(t.app, directLogin(t));
  await waitListed(t.app, REMOTE_PANE, 'welcome.txt');
}

export async function run(t) {
  const { app } = t;
  const root = () => t.env.sshRoot;

  await t.test('登录远程主机：密码错了有明确提示；登录后列出目录，能进子目录、回上级', async () => {
    await prepare(t);
    await openSftp(t, '文件-直连');
    t.equal(await app.eval(() => document.querySelector('.sftp-connect input[placeholder="主机地址或域名"]').value), '127.0.0.1', '主机预填成这台主机自己');
    await app.click('.sftp-connect button', { text: '连接', exact: true });
    await app.waitFor(() => (document.querySelector('.sftp-connect .el-alert')?.textContent ?? '').includes('请填写 SSH 用户名'), { label: '没填用户名的提示' });
    await login(app, { ...directLogin(t), password: 'wrong-password' });
    await app.waitFor(() => (document.querySelector('.sftp-connect .el-alert')?.textContent ?? '').includes('认证失败'), { label: '密码错误的提示' });
    const alert = await app.text('.sftp-connect .el-alert');
    t.expect(alert.includes('SSH 主机'), `这回连的是主机本身，不该说成跳板机：${alert}`);
    t.equal(alert.includes('跳板机'), false, `措辞：${alert}`);

    await login(app, { password: SSH_PASSWORD });
    await app.waitFor(() => !document.querySelector('.sftp-connect'), { label: '登录成功' });
    await waitListed(app, REMOTE_PANE, '远端资料.txt');
    const names = await remoteNames(app);
    t.equal(JSON.stringify(names), JSON.stringify(['logs', '资料', 'data.bin', 'empty.txt', 'welcome.txt', '远端资料.txt']), '目录排在前面，其余按名称排序');
    const rows = await app.texts(`${REMOTE_PANE} .sftp-row`);
    t.expect(rows.some((row) => row.includes('data.bin') && row.includes('300.0 KB')), '文件行显示大小');
    t.expect(rows.some((row) => row.includes('logs') && row.includes('目录')), '目录行显示「目录」');
    t.equal(((await app.text('.sftp-head .el-tag')) ?? '').replace(/\s+/g, ''), `${SSH_USER}@127.0.0.1`, '标题栏显示当前登录的是谁');
    const home = await remotePath(app);
    t.equal(home, '/', `登录后停在根目录：${home}`);

    await app.dblclick(`${REMOTE_PANE} .sftp-row .ellipsis`, { text: 'logs' });
    await waitListed(app, REMOTE_PANE, 'app.log');
    t.equal(await remotePath(app), path.posix.join(home, 'logs'), '进入了子目录');
    await app.click(`${REMOTE_PANE} button[title="上级目录"]`);
    await waitListed(app, REMOTE_PANE, 'welcome.txt');
    t.equal(await remotePath(app), home, '回到上级目录');
    // 双击文件不会进目录
    await app.dblclick(`${REMOTE_PANE} .sftp-row .ellipsis`, { text: 'welcome.txt' });
    await sleep(300);
    t.equal(await remotePath(app), home, '双击文件不会进目录');
    return `${names.length} 项`;
  });

  await t.test('上传：选文件 → 上传，远端内容与本地逐字节一致，列表自动刷新，审计有记录', async () => {
    await openAndLogin(t);
    const local = path.join(t.env.filesDir, '上传测试.txt');
    const expected = fs.readFileSync(local);
    fs.rmSync(path.join(root(), '上传测试.txt'), { force: true });

    // 没选文件时「全部上传」不可点
    t.equal(
      await app.eval(() => Array.from(document.querySelectorAll('.sftp-drawer button')).find((b) => b.textContent.includes('全部上传'))?.disabled),
      true,
      '没选文件时「全部上传」是灰的',
    );
    // 在选择框里点了取消：什么都不发生
    await app.click('.sftp-drawer button', { text: '选择文件', exact: true });
    await sleep(500);
    t.equal((await localNames(app)).length, 0, '取消选择框后待上传列表仍为空');

    await app.chooseFilesWith('.sftp-drawer button', [local], { text: '选择文件', exact: true });
    await waitListed(app, LOCAL_PANE, '上传测试.txt');
    t.equal(
      await app.eval(() => Array.from(document.querySelectorAll('.sftp-drawer button')).find((b) => b.textContent.includes('全部上传'))?.disabled),
      false,
      '选了文件以后「全部上传」可点',
    );
    await app.click(`${LOCAL_PANE} .sftp-row button`, { scope: '.sftp-row', scopeText: '上传测试.txt' });
    await waitTransfer(app, '上传测试.txt', '完成');
    const remote = path.join(root(), '上传测试.txt');
    t.expect(fs.existsSync(remote), '远端应出现这个文件');
    t.expect(fs.readFileSync(remote).equals(expected), '远端内容与本地逐字节一致');
    await waitListed(app, REMOTE_PANE, '上传测试.txt');
    t.equal((await localNames(app)).length, 0, '传完以后从待上传列表移走');
    const audit = await app.eval(async () => {
      const cfg = await window.ovnc.backend.get();
      const res = await fetch(`${cfg.baseUrl}/api/audit?type=file`, { headers: { 'X-App-Token': cfg.token } });
      return res.json();
    });
    t.expect(
      audit.some((entry) => entry.type === 'file' && entry.target === '上传测试.txt' && entry.detail.startsWith('上传完成')),
      `审计里有这次上传：${JSON.stringify(audit.slice(0, 2))}`,
    );
    return `${expected.length} 字节`;
  });

  await t.test('拖拽上传：把文件从系统里拖进抽屉即加入待上传，重复拖不重复加', async () => {
    await openAndLogin(t);
    const local = path.join(t.env.filesDir, '拖拽上传.bin');
    const expected = fs.readFileSync(local);
    fs.rmSync(path.join(root(), '拖拽上传.bin'), { force: true });
    const href = await app.eval(() => location.href);

    const { dropped } = await app.dropFiles('.sftp-drawer', [local]);
    // 拖到一半（还没松手）时抽屉上有提示
    t.equal(await app.eval(() => !!document.querySelector('.sftp-drop-hint')), true, '文件拖到抽屉上时出现「松手加入待上传列表」的提示');
    await dropped;
    await waitListed(app, LOCAL_PANE, '拖拽上传.bin');
    await waitMessage(app, '已加入 1 个文件');
    t.equal(await app.eval(() => location.href), href, '拖文件进抽屉不会让页面跳走');

    // 再拖一次同样的文件：不重复加入
    await app.dropFiles('.sftp-drawer', [local]);
    await waitMessage(app, '已经在待上传列表里了');
    t.equal((await localNames(app)).length, 1, '同一个文件不会重复加入');

    await waitMessagesCleared(app);
    await app.click('.sftp-drawer button', { text: '全部上传', exact: true });
    await waitTransfer(app, '拖拽上传.bin', '完成');
    t.expect(fs.readFileSync(path.join(root(), '拖拽上传.bin')).equals(expected), '拖进来上传的文件内容一致');
    return `${expected.length} 字节`;
  });

  await t.test('拖文件到窗口其它位置不会出事；页面跳转一律被拦下，界面不会消失', async () => {
    await prepare(t);
    await app.click('.tabbar .tab-item', { text: '连接中心' });
    await app.waitFor(() => document.querySelectorAll('.host-card').length > 0, { label: '连接中心' });
    const before = await app.eval(() => location.href);
    const file = path.join(t.env.filesDir, '上传测试.txt');
    const { dropped } = await app.dropFiles('.host-grid', [file]);
    await dropped;
    await sleep(600);
    t.equal(await app.eval(() => location.href), before, '页面地址没变');
    t.equal(await app.eval(() => document.querySelectorAll('.host-card').length > 0), true, '连接中心照常显示');

    // 把文件拖进窗口时，Chromium 的默认反应是「导航去打开这个文件」，整个界面就没了。
    // 模拟的拖放走不到浏览器那一层，所以这里直接发起一次同类的跳转，验证主进程确实拦下
    await app.eval(() => {
      location.href = 'file:///etc/hosts';
    });
    await sleep(800);
    t.equal(await app.eval(() => location.href), before, '跳转被拦下，还停在应用界面');
    t.equal(await app.eval(() => window.__ovncReady === true && !!document.querySelector('#app').__vue_app__), true, '应用界面还在');
    const userData = await t.main.eval(`process.mainModule.require('electron').app.getPath('userData')`);
    const mainLog = fs.readFileSync(path.join(userData, 'logs', 'main.log'), 'utf8');
    t.expect(mainLog.includes('已拦截页面跳转：file:///etc/hosts'), '日志里记下了这次被拦下的跳转');
    return '已拦截';
  });

  await t.test('下载：另存为对话框（中文名不乱码）、指定下载目录不弹框、空文件也能下', async () => {
    await openAndLogin(t);
    fs.rmSync(t.env.saveDir, { recursive: true, force: true });
    fs.mkdirSync(t.env.saveDir, { recursive: true });

    await clickRemote(app, '远端资料.txt', '下载');
    await waitTransfer(app, '远端资料.txt', '完成');
    const saved = path.join(t.env.saveDir, '远端资料.txt');
    t.expect(fs.existsSync(saved), `应保存成中文名：${fs.readdirSync(t.env.saveDir).join(', ')}`);
    t.expect(fs.readFileSync(saved).equals(fs.readFileSync(path.join(root(), '远端资料.txt'))), '下载内容一致');
    const log = await t.main.dialogLog();
    t.expect(log.saves.at(-1).defaultPath.endsWith('远端资料.txt'), `保存框的默认文件名：${log.saves.at(-1).defaultPath}`);
    t.equal(
      await app.eval(() => Array.from(document.querySelectorAll('.transfer-panel button')).some((b) => b.textContent.includes('打开位置'))),
      true,
      '下载完成后有「打开位置」按钮',
    );

    // 指定下载目录：不弹保存框，直接落进去
    fs.rmSync(t.env.downloadDir, { recursive: true, force: true });
    await updateSettings(t, { downloadDir: t.env.downloadDir });
    const savesBefore = (await t.main.dialogLog()).saves.length;
    await clickRemote(app, 'data.bin', '下载');
    await waitTransfer(app, 'data.bin', '完成');
    const bin = path.join(t.env.downloadDir, 'data.bin');
    t.expect(fs.existsSync(bin), '应直接存进下载目录');
    t.expect(fs.readFileSync(bin).equals(fs.readFileSync(path.join(root(), 'data.bin'))), '300 KB 二进制内容一致');
    t.equal((await t.main.dialogLog()).saves.length, savesBefore, '指定了下载目录就不再弹保存框');

    await clickRemote(app, 'empty.txt', '下载');
    await waitTransfer(app, 'empty.txt', '完成');
    t.equal(fs.statSync(path.join(t.env.downloadDir, 'empty.txt')).size, 0, '空文件下载后也是 0 字节');
    await updateSettings(t, { downloadDir: '' });
    return '另存为 + 下载目录';
  });

  await t.test('重命名 / 新建目录 / 删除：改名即时生效，删除要先确认，取消就不删，目录连内容一起删', async () => {
    await openAndLogin(t);
    fs.rmSync(path.join(root(), '改名后的空文件.txt'), { force: true });
    fs.rmSync(path.join(root(), '新建的目录'), { recursive: true, force: true });
    await app.click(`${REMOTE_PANE} button[title="刷新"]`);
    await sleep(400);

    // 名称里带斜杠：输入框直接拦下
    await clickRemote(app, 'empty.txt', '重命名');
    await waitPrompt(app, '重命名输入框');
    t.equal(await app.eval(() => document.querySelector('.el-message-box input').value), 'empty.txt', '重命名时预填原名');
    await app.type('.el-message-box input', 'a/b');
    await app.click('.el-message-box button', { text: '确定', exact: true });
    await app.waitFor(() => (document.querySelector('.el-message-box')?.textContent ?? '').includes('名称不能包含斜杠'), { label: '斜杠被拦下' });
    await app.type('.el-message-box input', '改名后的空文件.txt');
    await app.click('.el-message-box button', { text: '确定', exact: true });
    await waitPromptClosed(app);
    await waitListed(app, REMOTE_PANE, '改名后的空文件.txt');
    t.expect(fs.existsSync(path.join(root(), '改名后的空文件.txt')) && !fs.existsSync(path.join(root(), 'empty.txt')), '远端文件已改名');

    await app.click(`${REMOTE_PANE} button[title="新建目录"]`);
    await waitPrompt(app, '新建目录输入框');
    await app.type('.el-message-box input', '新建的目录');
    await app.click('.el-message-box button', { text: '创建', exact: true });
    await waitListed(app, REMOTE_PANE, '新建的目录');
    t.expect(fs.statSync(path.join(root(), '新建的目录')).isDirectory(), '远端出现新目录');

    // 删除：先取消
    await clickRemote(app, '改名后的空文件.txt', '删除');
    await waitPrompt(app, '删除确认框');
    t.expect((await app.text('.el-message-box')).includes('确定删除远端文件「改名后的空文件.txt」'), '确认框写明删的是哪个文件');
    await app.click('.el-message-box button', { text: '取消', exact: true });
    await waitPromptClosed(app);
    await sleep(300);
    t.expect(fs.existsSync(path.join(root(), '改名后的空文件.txt')), '取消后文件还在');
    t.expect((await remoteNames(app)).includes('改名后的空文件.txt'), '取消后列表里也还在');

    await clickRemote(app, '改名后的空文件.txt', '删除');
    await waitPrompt(app, '删除确认框');
    await app.click('.el-message-box button', { text: '删除', exact: true });
    await waitFile(path.join(root(), '改名后的空文件.txt'), { gone: true });
    await waitGone(app, REMOTE_PANE, '改名后的空文件.txt');

    // 删除带内容的目录
    await clickRemote(app, 'logs', '删除');
    await waitPrompt(app, '删除目录确认框');
    t.expect((await app.text('.el-message-box')).includes('目录里的内容会一并删除'), '确认框提醒目录内容会一起删');
    await app.click('.el-message-box button', { text: '删除', exact: true });
    await waitFile(path.join(root(), 'logs'), { gone: true });
    await waitGone(app, REMOTE_PANE, 'logs');
    // 还原，后面的用例还要用
    fs.mkdirSync(path.join(root(), 'logs'), { recursive: true });
    fs.writeFileSync(path.join(root(), 'logs', 'app.log'), 'line 1\nline 2\n');
    return '改名 / 建目录 / 删文件 / 删目录';
  });

  await t.test('大文件传输前确认：取消就不传；确认后传完', async () => {
    await openAndLogin(t);
    const big = path.join(t.env.filesDir, '大文件.bin');
    const bigName = '大文件.bin';
    const size = fs.statSync(big).size;
    fs.rmSync(path.join(root(), bigName), { force: true });
    await app.chooseFilesWith('.sftp-drawer button', [big], { text: '选择文件', exact: true });
    await waitListed(app, LOCAL_PANE, bigName);
    await app.click(`${LOCAL_PANE} .sftp-row button`, { scope: '.sftp-row', scopeText: bigName });
    await waitPrompt(app, '大文件确认框');
    t.expect((await app.text('.el-message-box')).includes('51.0 MB'), '确认框里写明文件大小');
    await app.click('.el-message-box button', { text: '取消', exact: true });
    await waitTransfer(app, bigName, '已取消');
    t.equal(fs.existsSync(path.join(root(), bigName)), false, '取消后远端没有这个文件');
    t.equal((await localNames(app)).length, 1, '取消后文件还在待上传列表里，可以再传');

    await app.click(`${LOCAL_PANE} .sftp-row button`, { scope: '.sftp-row', scopeText: bigName });
    await waitPrompt(app, '大文件确认框');
    await app.click('.el-message-box button', { text: '开始上传', exact: true });
    await waitTransfer(app, bigName, '完成', 90000);
    t.equal(fs.statSync(path.join(root(), bigName)).size, size, '远端文件大小一致');
    return `${Math.round(size / 1024 / 1024)} MB`;
  });

  await t.test('经跳板机的文件传输：登录的是跳板机，密码用连接里保存的那个，不用再输；断开与关闭', async () => {
    await prepare(t);
    await openSftp(t, '文件-经跳板', SSH_PASSWORD);
    t.equal(await app.eval(() => document.querySelector('.sftp-connect input[placeholder="主机地址或域名"]').value), '127.0.0.1', '主机预填成跳板机');
    t.equal(await app.eval(() => document.querySelector('.sftp-connect .el-input-number input').value), String(t.env.sshPort), '端口预填成跳板机端口');
    t.equal(await app.eval(() => document.querySelector('.sftp-connect input[placeholder="SSH 登录用户名"]').value), SSH_USER, '用户名预填');
    await app.waitFor(
      (expected) => document.querySelector('.sftp-connect input[placeholder="SSH 密码（改用私钥时可留空）"]')?.value === expected,
      { label: '密码从密钥库带出来' },
      SSH_PASSWORD,
    );
    t.expect((await app.text('.sftp-head')).includes('文件-经跳板'), '标题里写明是哪个会话的文件传输');
    await app.click('.sftp-connect button', { text: '连接', exact: true });
    await waitListed(app, REMOTE_PANE, 'welcome.txt');
    t.equal(((await app.text('.sftp-head .el-tag')) ?? '').replace(/\s+/g, ''), `${SSH_USER}@127.0.0.1`, '登录的是跳板机');
    await app.click('.sftp-drawer button', { text: '断开', exact: true });
    await app.waitFor(() => !!document.querySelector('.sftp-connect'), { label: '断开后回到登录表单' });
    t.equal((await remoteNames(app)).length, 0, '断开后远端列表清空');
    await app.click('.sftp-drawer button[title="关闭"]');
    await app.waitFor(() => !document.querySelector('.sftp-drawer')?.getBoundingClientRect().width, { label: '抽屉关闭' });
    return '跳板机登录';
  });

  await t.test('主机密钥变了：拒绝连接并说明怎么处理；换回原密钥后又能连', async () => {
    await openAndLogin(t);
    // 先用原来的密钥正常连一次：known_hosts 里有这台主机的记录，之后密钥变了才谈得上「对不上」
    await app.click('.sftp-drawer button', { text: '断开', exact: true });
    await app.waitFor(() => !!document.querySelector('.sftp-connect'), { label: '断开' });
    await t.servers.stopSsh();
    await t.servers.startSsh({ rotated: true });
    try {
      await login(app, directLogin(t));
      await app.waitFor(() => (document.querySelector('.sftp-connect .el-alert')?.textContent ?? '').includes('主机密钥与之前记录的不一致'), {
        label: '主机密钥变化的提示',
        timeout: 10000,
      });
      const alert = await app.text('.sftp-connect .el-alert');
      t.expect(alert.includes('可能遭到中间人攻击') && alert.includes('known_hosts'), `提示里说明风险和处理办法：${alert}`);
      t.equal(await app.count('.sftp-split'), 0, '没有连上，也没有列出任何文件');
    } finally {
      await t.servers.stopSsh();
      await t.servers.startSsh();
    }
    await login(app, { password: SSH_PASSWORD });
    await waitListed(app, REMOTE_PANE, 'welcome.txt');
    return '拒绝 → 恢复';
  });
}
