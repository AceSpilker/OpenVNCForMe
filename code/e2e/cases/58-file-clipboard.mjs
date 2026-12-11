/**
 * 文件剪贴板（跨系统复制粘贴文件）：配对、本机 → 被控机、被控机 → 本机、重开会话不用重新配对、
 * 手动再传一次、忘记配对（两头都作废）、连不上与恢复。
 *
 * 两头都是假的，不碰这台机器真实的系统剪贴板：
 *   - 本机这一半：应用的后端连的是 backend/tests/fake_bridge.py（run.mjs 启动应用时用 OPENVNC_HELPER 指定），
 *     「本机剪贴板里的文件」就是状态文件（helpers.mjs 的 FAKE_BRIDGE.state）里的一个列表；
 *   - 被控机那一半：backend/tests/fake_helper.py 当独立进程跑（真的助手是 Go 写的，说的是同一种协议），
 *     往 control.json 里写一批路径就是「被控机上有人复制了这些文件」，report.json 是它现在的样子。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  addConnection,
  api,
  closedPort,
  confirmMessageBox,
  E2E_TMP,
  FAKE_BRIDGE,
  openSession,
  SECRETS_FILE,
  tabSnapshot,
  updateSettings,
  waitMessage,
  waitMessagesCleared,
  waitUntil,
} from '../helpers.mjs';
import { startPython, stopProcess } from '../lib.mjs';

export const title = '文件剪贴板';

const STATE_DIR = path.join(E2E_TMP, 'fake-helper');
const CONTROL = path.join(STATE_DIR, 'control.json');
const REPORT = path.join(STATE_DIR, 'report.json');
const TOKENS = path.join(STATE_DIR, 'tokens.json');
const DOWNLOADS = path.join(E2E_TMP, 'clip-downloads');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------------- 两头的假剪贴板 ---------------- */

/** 起一个「被控机上的助手」。不给端口就随便挑一个；给了端口就监听它（重启之后还是同一个地址） */
async function startHelper(port = 0) {
  const started = await startPython(['-m', 'tests.fake_helper', '--state-dir', STATE_DIR, '--port', String(port)], {
    label: '假助手（被控机）',
  });
  return { child: started.child, port: (await started.ready).port };
}

/** 假助手现在的样子：配对码、收到的请求、它的剪贴板、收到的文件 */
function helperState() {
  return JSON.parse(fs.readFileSync(REPORT, 'utf8'));
}

function count(state, kind) {
  return state.requests.filter((item) => item === kind).length;
}

/** 等假助手收到第 n 次这种请求，返回它当时的样子 */
function waitRequest(kind, n = 1) {
  return waitUntil(
    () => {
      const state = helperState();
      return count(state, kind) >= n ? state : null;
    },
    { timeout: 15000, label: `被控机第 ${n} 次收到 ${kind}` },
  );
}

function localClipboard() {
  try {
    return JSON.parse(fs.readFileSync(FAKE_BRIDGE.state, 'utf8'));
  } catch {
    return { files: [], seq: 0, self: [] };
  }
}

/** 剪贴板里的一项（和真桥接报上来的格式一样：名字、本机路径、大小、是不是文件夹） */
function describe(file) {
  const dir = fs.statSync(file).isDirectory();
  return { name: path.basename(file), path: file, size: dir ? 0 : fs.statSync(file).size, dir };
}

/** 「本机剪贴板里现在是这些文件」：改状态文件，假桥接每 50 毫秒看一眼 */
function setLocalClipboard(paths) {
  const seq = (localClipboard().seq ?? 0) + 1;
  fs.writeFileSync(FAKE_BRIDGE.state, JSON.stringify({ files: paths.map(describe), seq, self: [] }));
  return seq;
}

/** 等本机剪贴板里正好是这几个名字（取回文件之后后端会让桥接把它们放上去） */
function waitLocalClipboard(names) {
  return waitUntil(
    () => {
      const state = localClipboard();
      const have = (state.files ?? []).map((item) => item.name).sort();
      return JSON.stringify(have) === JSON.stringify([...names].sort()) ? state : null;
    },
    { label: `本机剪贴板里出现 ${names.join('、')}` },
  );
}

const readSecrets = () => JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8'));

async function connectionOf(t, name) {
  const res = await api(t, 'GET', '/api/connections');
  return res.json.find((item) => item.name === name);
}

/* ---------------- 界面 ---------------- */

function waitPill(app, text) {
  return app.waitFor(
    (wanted) => (document.querySelector('.clip-pill')?.textContent ?? '').includes(wanted),
    { timeout: 15000, interval: 50, label: `胶囊显示「${text}」` },
    text,
  );
}

const panelOpen = (app) => app.eval(() => !!document.querySelector('.el-popover .clip-panel')?.getBoundingClientRect().width);

/** 点胶囊打开弹层（已经开着就不动） */
async function openPanel(app) {
  if (await panelOpen(app)) return;
  await waitMessagesCleared(app); // 顶部的提示条会盖住工具条
  await app.click('.clip-pill');
  await app.waitFor(() => !!document.querySelector('.el-popover .clip-panel')?.getBoundingClientRect().width, { label: '文件剪贴板弹层打开' });
}

async function closePanel(app) {
  if (!(await panelOpen(app))) return;
  await app.click('.clip-pill');
  await app.waitFor(() => !document.querySelector('.el-popover .clip-panel')?.getBoundingClientRect().width, { label: '文件剪贴板弹层关上' });
}

const waitPanelClosed = (app) =>
  app.waitFor(() => !document.querySelector('.el-popover .clip-panel')?.getBoundingClientRect().width, { label: '文件剪贴板弹层收起' });

// 页面里执行的函数会被整段序列化过去，不能引用外面的东西：取「弹层里所有的说明 / 原因文字」要写两遍
const NOTES = `Array.from(document.querySelectorAll('.el-popover .clip-panel .clip-reason')).map((el) => (el.textContent ?? '').trim()).join(' | ')`;

function panelNotes(app) {
  return app.eval(`(${NOTES})`);
}

function waitReason(app, text) {
  return app.waitFor(
    (source, wanted) => eval(source).includes(wanted),
    { timeout: 15000, interval: 50, label: `弹层里出现「${text}」` },
    NOTES,
    text,
  );
}

/** 在弹层里输入配对码并点「配对」。输入框在「未配对」时一直在；连不上之后要先点「重新配对」 */
async function enterCode(app, code) {
  if (!(await app.eval(() => !!document.querySelector('.clip-code input')))) await app.click('.clip-repair');
  await app.type('.clip-code input', code);
  await app.click('.clip-pair');
}

/** 关掉所有标签再连一次：新会话、新的到助手的连接 */
async function reopenSession(t, name) {
  await t.app.eval(async () => {
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
    for (const tab of pinia._s.get('sessions').tabs.slice()) await pinia._s.get('sessions').closeTab(tab.sessionId, false);
  });
  await openSession(t, name);
}

/**
 * 等这个会话的文件剪贴板状态满足条件（传送进行中不算），返回状态的快照。
 * kind：files 文件数等于 arg / notice 说明里包含 arg / quiet 没有说明
 */
function waitClip(app, name, kind, arg, label) {
  return app.waitFor(
    ({ name, kind, arg }) => {
      const tab = document
        .querySelector('#app')
        .__vue_app__.config.globalProperties.$pinia._s.get('sessions')
        .tabs.find((item) => item.name === name);
      if (!tab || tab.clip.progress) return null;
      const clip = tab.clip;
      const ok = kind === 'files' ? clip.files.length === arg : kind === 'notice' ? clip.notice.includes(arg) : !clip.notice;
      return ok ? JSON.parse(JSON.stringify(clip)) : null;
    },
    { timeout: 15000, interval: 50, label },
    { name, kind, arg },
  );
}

/** 照后端发的格式给界面补一条传送进度的消息（文件小，真传的时候一瞬间就完，看不到进度条） */
function fakeProgress(app, message) {
  return app.eval((message) => {
    const sessions = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sessions');
    sessions.runtimeOf(sessions.tabs[0].sessionId).ws.handlers.onServerMessage(message);
  }, message);
}

export async function run(t) {
  const { app } = t;
  fs.rmSync(STATE_DIR, { recursive: true, force: true });
  fs.rmSync(DOWNLOADS, { recursive: true, force: true });
  let helper = await startHelper();
  /** 「被控机上的助手」重启一次：已配对的设备还留着（数据目录没动），还监听原来的端口 */
  const restartHelper = async () => {
    await stopProcess(helper.child);
    helper = await startHelper(helper.port);
  };
  try {
    await t.test(
      '文件剪贴板：输配对码（格式不对、配对码不对、不是那台电脑的都有提示）→ 已连接；本机复制文件后自动出现在被控机的剪贴板上，太大的不传并说明',
      async () => {
        await updateSettings(t, { downloadDir: DOWNLOADS, autoLock: 0 });
        const code = helperState().code; // 被控机窗口里显示的配对码：XXXX-XXXX-XXXX-XXXX-NNNNNN
        const name = '文件剪贴板-甲';
        await addConnection(t, { name, port: t.env.vncPort, env: 'test', helperPort: helper.port });
        await openSession(t, name);
        await waitPill(app, '未配对');

        // 配对码的三种错：每种都说清楚是哪里不对，配对不上
        await openPanel(app);
        const intro = (await app.text('.el-popover .clip-panel')) ?? '';
        t.expect(intro.includes('配对只需一次') && intro.includes('OpenVNCForMe 助手'), `未配对时说明怎么配对：${intro.slice(0, 60)}`);
        await enterCode(app, 'ABCD');
        await waitReason(app, '22 个字符');
        await waitPill(app, '连不上');
        await enterCode(app, `${code.slice(0, -6)}000000`);
        await waitReason(app, '配对码不对');
        await enterCode(app, 'AAAAAAAAAAAAAAAA123456');
        await waitReason(app, '不是同一个');
        await sleep(500); // 等弹层的淡入动画放完再截图
        await t.shot('文件剪贴板-连不上的说明');
        t.equal(helperState().tokens, 0, '输错三次也没有配对上');
        t.equal((await connectionOf(t, name)).helperFingerprint, '', '没配对成功就不记指纹');

        await enterCode(app, code);
        await waitPill(app, '已连接');
        await waitMessage(app, '已连上「被控机」上的助手');
        await waitPanelClosed(app);
        const clip = (await tabSnapshot(app, name)).clip;
        t.equal(clip.device, '被控机', '对方报上来的名字');
        t.equal(JSON.stringify(clip.limits), JSON.stringify({ maxFile: 1024 * 1024, maxBatch: 2 * 1024 * 1024 }), '对方的上限');
        const conn = await connectionOf(t, name);
        t.equal(conn.helperFingerprint, code.replaceAll('-', '').slice(0, 16), '连接上记下了助手的指纹（之后每次连接都核对）');
        await waitUntil(() => `conn:${conn.id}:helper` in readSecrets(), { label: '令牌存进系统密钥库' });
        const tokens = Object.keys(JSON.parse(fs.readFileSync(TOKENS, 'utf8')));
        t.equal(tokens.length, 1, '助手那边登记了一台设备');
        t.expect(!fs.readFileSync(SECRETS_FILE, 'utf8').includes(tokens[0]), '密钥库里是密文，没有明文令牌');
        t.expect(!JSON.stringify(conn).includes(tokens[0]), '连接数据里没有令牌');

        // 本机 → 被控机：在本机「复制」一个文件和一个文件夹（改假桥接的状态文件），不用点任何按钮
        const local = path.join(E2E_TMP, 'clip-local');
        fs.rmSync(local, { recursive: true, force: true });
        fs.mkdirSync(path.join(local, '资料', '子目录'), { recursive: true });
        const text = '从本机发出去的文字：中文、English、記号\n';
        const blob = Buffer.alloc(300 * 1024);
        for (let i = 0; i < blob.length; i += 1) blob[i] = (i * 7 + 3) % 251;
        fs.writeFileSync(path.join(local, '本机文件.txt'), text);
        fs.writeFileSync(path.join(local, '资料', '子目录', '数据.bin'), blob);
        setLocalClipboard([path.join(local, '本机文件.txt'), path.join(local, '资料')]);
        const pushed = await waitRequest('clip.set');
        t.equal(JSON.stringify(pushed.clipboard.map((item) => item.name)), JSON.stringify(['本机文件.txt', '资料']), '被控机剪贴板里现在是这两项');
        t.equal(
          Object.keys(pushed.inbox).sort().join(','),
          '本机文件.txt,资料/子目录/数据.bin',
          '被控机收到的文件（文件夹里的按相对路径放）',
        );
        t.equal(fs.readFileSync(pushed.inbox['本机文件.txt'], 'utf8'), text, '文字文件内容一致');
        t.expect(fs.readFileSync(pushed.inbox['资料/子目录/数据.bin']).equals(blob), '二进制文件逐字节一致');
        await waitClip(app, name, 'quiet', '', '传送结束后没有留下说明');

        // 太大的文件不传，弹层里说明原因
        const begins = count(helperState(), 'xfer.begin');
        fs.writeFileSync(path.join(local, '太大的文件.bin'), Buffer.alloc(1500 * 1024, 1));
        setLocalClipboard([path.join(local, '太大的文件.bin')]);
        await waitClip(app, name, 'notice', '超过那台电脑的单文件上限', '太大的文件没有传送的说明');
        await openPanel(app);
        const notice = (await app.text('.el-popover .clip-notice')) ?? '';
        t.expect(notice.includes('太大的文件.bin') && notice.includes('1.0 MB'), `说明里写明哪个文件、上限多大：${notice}`);
        await closePanel(app);
        t.equal(count(helperState(), 'xfer.begin'), begins, '太大的文件没有发出去');

        // 传送进度在胶囊和弹层里怎么显示
        await fakeProgress(app, {
          type: 'helperProgress',
          direction: 'recv',
          name: '大文件.iso',
          transferred: 3 * 1024 * 1024,
          total: 8 * 1024 * 1024,
          index: 1,
          count: 1,
        });
        await waitPill(app, '接收中 38%');
        await openPanel(app);
        const progress = (await app.text('.el-popover .clip-progress')) ?? '';
        t.expect(
          progress.includes('正在取回「大文件.iso」（第 1 / 1 个）') && progress.includes('3.0 MB / 8.0 MB'),
          `进度文字：${progress}`,
        );
        await closePanel(app);
        await fakeProgress(app, { type: 'helperProgress', done: true });
        await waitPill(app, '已连接');

        // 被控机 → 本机：那台电脑上「复制」了两个文件和一个文件夹，这边自动取回，并放上本机的剪贴板
        const remote = path.join(E2E_TMP, 'clip-remote');
        fs.rmSync(remote, { recursive: true, force: true });
        fs.mkdirSync(path.join(remote, '远程文件夹'), { recursive: true });
        const csv = '名称,数量\n苹果,3\n';
        fs.writeFileSync(path.join(remote, '被控机的表格.csv'), csv);
        fs.writeFileSync(path.join(remote, '空文件.txt'), '');
        fs.writeFileSync(path.join(remote, '远程文件夹', '里面.txt'), '文件夹里的文件');
        fs.writeFileSync(
          CONTROL,
          JSON.stringify({
            simulate: [path.join(remote, '被控机的表格.csv'), path.join(remote, '空文件.txt'), path.join(remote, '远程文件夹')],
          }),
        );
        const pulled = await waitClip(app, name, 'files', 3, '弹层里列出那台电脑剪贴板里的三个文件');
        t.equal(
          JSON.stringify(pulled.files.map((item) => item.name).sort()),
          JSON.stringify(['空文件.txt', '被控机的表格.csv', '远程文件夹']),
          '三个文件都在列表里',
        );
        t.equal(pulled.files.find((item) => item.name === '远程文件夹').dir, true, '文件夹标成文件夹');
        const state = await waitLocalClipboard(['被控机的表格.csv', '空文件.txt', '远程文件夹']);
        t.equal(JSON.stringify([...state.self].sort()), JSON.stringify(state.files.map((item) => item.path).sort()), '这三项是本机自己放上去的');
        const dir = path.dirname(state.files.find((item) => item.name === '被控机的表格.csv').path);
        t.expect(
          dir.startsWith(path.join(DOWNLOADS, 'OpenVNCForMe 剪贴板') + path.sep),
          `取回的文件放在下载目录下的「OpenVNCForMe 剪贴板/<时间>/」里：${dir}`,
        );
        t.equal(fs.readFileSync(path.join(dir, '被控机的表格.csv'), 'utf8'), csv, '文字文件内容一致');
        t.equal(fs.statSync(path.join(dir, '空文件.txt')).size, 0, '空文件也是 0 字节');
        t.equal(fs.readFileSync(path.join(dir, '远程文件夹', '里面.txt'), 'utf8'), '文件夹里的文件', '文件夹里的文件放在文件夹里');
        await waitClip(app, name, 'quiet', '', '取回之后，上一次「太大的文件」的说明清掉了');
        await openPanel(app);
        await sleep(500); // 等弹层的淡入动画放完再截图
        await t.shot('文件剪贴板-已连接');
        await closePanel(app);
        await sleep(1500);
        t.equal(count(helperState(), 'xfer.begin'), begins, '取回来的文件不会再传回被控机');
        return `配对、推送 ${Object.keys(pushed.inbox).length} 个文件、取回 3 项`;
      },
    );

    await t.test(
      '文件剪贴板：重开会话不用重新配对；「把本机剪贴板里的文件发过去」「取到本机」各再传一次；忘记配对之后两台电脑都不再记得，要重新输配对码',
      async () => {
        const name = '文件剪贴板-甲';
        const tokensBefore = helperState().tokens;
        await reopenSession(t, name);
        await waitPill(app, '已连接');
        t.equal((await tabSnapshot(app, name)).clip.device, '被控机', '重开之后直接连上了那台电脑上的助手');
        t.equal(helperState().tokens, tokensBefore, '没有重新配对（用的还是存着的令牌）');

        await openPanel(app);
        t.equal(
          JSON.stringify((await app.texts('.el-popover .clip-file-name')).sort()),
          JSON.stringify(['空文件.txt', '被控机的表格.csv', '远程文件夹']),
          '弹层里列着那台电脑剪贴板里的文件',
        );

        // 手动再传一次（平时只在内容变了的时候自动传）：本机剪贴板里现在是刚取回来的三项
        const sets = count(helperState(), 'clip.set');
        await app.click('.el-popover .clip-push');
        const again = await waitRequest('clip.set', sets + 1);
        for (const file of ['被控机的表格.csv', '空文件.txt', '远程文件夹/里面.txt']) {
          t.expect(file in again.inbox, `那台电脑收到了 ${file}：${Object.keys(again.inbox).join(', ')}`);
        }
        const pulls = count(helperState(), 'xfer.pull');
        const seq = localClipboard().seq;
        await app.click('.el-popover .clip-pull');
        await waitRequest('xfer.pull', pulls + 1);
        await waitUntil(() => localClipboard().seq > seq, { label: '取回的文件又放上了本机剪贴板' }); // 内容和上次一样，只能看版本号变没变
        await waitClip(app, name, 'quiet', '', '传送结束后没有留下说明');

        // 忘记配对：确认之后两台电脑都不再记得
        await openPanel(app);
        const conn = await connectionOf(t, name);
        await app.click('.el-popover .clip-panel button', { text: '忘记配对', exact: true });
        await app.waitFor(() => !!document.querySelector('.el-message-box'), { label: '「忘记配对」确认框' });
        t.expect(((await app.text('.el-message-box')) ?? '').includes('两台电脑都不再记得'), '确认框里说明后果');
        await confirmMessageBox(app, '忘记');
        await waitPill(app, '未配对');
        t.equal(helperState().tokens, 0, '那台电脑上的助手不再记得这台设备');
        t.equal((await connectionOf(t, name)).helperFingerprint, '', '连接上记的指纹清掉了');
        await waitUntil(() => !(`conn:${conn.id}:helper` in readSecrets()), { label: '密钥库里的令牌删掉了' });
        await reopenSession(t, name);
        await waitPill(app, '未配对');
        return '重开不用配对，手动各传一次，忘记配对两头都生效';
      },
    );

    await t.test(
      '文件剪贴板：助手没在运行时说明原因；起来之后点「重试」就连上（不用再输配对码）；换了一个助手（证书变了）就拒绝，重新配对后才连',
      async () => {
        // 从没配对过、那台电脑上的助手也没开：输配对码时说明连不上，没有「重试」可点
        await addConnection(t, { name: '文件剪贴板-没开助手', port: t.env.vncPort, env: 'test', helperPort: await closedPort() });
        await openSession(t, '文件剪贴板-没开助手');
        await waitPill(app, '未配对');
        await openPanel(app);
        await enterCode(app, helperState().code);
        await waitReason(app, '连不上那台电脑上的助手');
        await waitPill(app, '连不上');
        t.equal(await app.count('.el-popover .clip-repair'), 1, '有「重新配对」');
        t.equal(await app.count('.el-popover .clip-retry'), 0, '没配对过，没有「重试」');
        await closePanel(app);

        // 配对过的连接：助手停了 → 连不上并说明原因；起来之后点「重试」就用存着的令牌连上
        const name = '文件剪贴板-乙';
        await addConnection(t, { name, port: t.env.vncPort, env: 'test', helperPort: helper.port });
        await reopenSession(t, name);
        await waitPill(app, '未配对');
        await openPanel(app);
        await enterCode(app, helperState().code);
        await waitPill(app, '已连接');
        await waitPanelClosed(app); // 连上之后弹层自己收起（收起的动画没放完时再点胶囊会把它点开）
        const tokensBefore = helperState().tokens;
        await stopProcess(helper.child);
        await reopenSession(t, name);
        await waitPill(app, '连不上');
        await openPanel(app);
        t.expect((await panelNotes(app)).includes('连不上那台电脑上的助手'), `说明连不上的原因：${await panelNotes(app)}`);
        t.equal(await app.count('.el-popover .clip-retry'), 1, '配对过的连接有「重试」');
        await restartHelper();
        await app.click('.el-popover .clip-retry');
        await waitPill(app, '已连接');
        t.equal(helperState().tokens, tokensBefore, '重试用的是存着的令牌，没有重新配对');

        // 那台电脑上的助手换了一个（证书变了）：存着的配对不能再用，要说清楚；重新配对之后才连
        await stopProcess(helper.child);
        fs.rmSync(path.join(STATE_DIR, 'cert.pem'));
        fs.rmSync(path.join(STATE_DIR, 'key.pem'));
        helper = await startHelper(helper.port);
        await waitMessagesCleared(app);
        await reopenSession(t, name);
        await waitPill(app, '连不上');
        await openPanel(app);
        t.expect((await panelNotes(app)).includes('不是同一个'), `说明助手换了：${await panelNotes(app)}`);
        await enterCode(app, helperState().code);
        await waitPill(app, '已连接');
        t.equal((await connectionOf(t, name)).helperFingerprint, helperState().code.replaceAll('-', '').slice(0, 16), '重新配对后记下新的指纹');
        return '没开助手 / 重试 / 换了助手';
      },
    );
  } finally {
    await stopProcess(helper.child);
    await updateSettings(t, { downloadDir: '' }).catch(() => undefined);
  }
}
