/**
 * 端到端测试（在 code/ 下运行：npm run e2e）。
 *
 * 真实启动 Electron 应用，用调试协议在窗口里点击、输入，
 * 逐个功能点做验证。测试数据全部隔离，不碰用户真实的应用数据：
 *  - 应用数据目录 backend/.data 每次运行前清空（顺便覆盖「首次启动」的向导）；
 *  - Electron 的 userData 指到临时目录；
 *  - 测试服务端（演示 VNC ×2、SSH 跳板机 ×3：密码登录 / 只收私钥 / 多跳的第二跳）只监听本机，端口由系统随机分配。
 *
 * 用法：
 *   npm run e2e                 跑全部
 *   npm run e2e -- --only 局域网  只跑名字里带「局域网」的用例（也匹配用例所在的分组名，比如 --only 远程会话）
 *   E2E_ENGINE=1 npm run e2e    后端改用 dist 里打包好的引擎（默认用 backend/.venv 里的 Python，改动即时生效）
 *   E2E_SLOW=2 npm run e2e      把所有等待时间放宽到 2 倍（不写的话按启动时的系统负载自动放宽，机器空闲时是 1 倍）
 *   E2E_DISPLAY=primary npm run e2e   允许测试窗口开在主屏上。默认只开在副屏：测试会弹窗口、切全屏、发按键，
 *                                     不能打扰正在用主屏幕的人；机器上没有副屏时应用直接报错退出，不会在主屏上将就着开
 *
 * 端口 5900 在 macOS 上是系统自带的「屏幕共享」，这里绝不使用。
 * 测试期间应用窗口会真实出现在副屏上。窗口里只响应测试驱动派发的鼠标键盘操作（shieldUserInput 有自检），
 * 桌面上有人点它、敲键盘都不会打乱界面状态；窗口被别的窗口盖住也不影响（启动时关掉了「被遮挡就降速」）。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CODE_ROOT,
  connectMain,
  connectRenderer,
  launchApp,
  reservePort,
  SLOW,
  sleep,
  startPython,
  stopProcess,
} from './lib.mjs';
import { FAKE_BRIDGE } from './helpers.mjs';

const TMP = path.join(os.tmpdir(), 'openvnc-e2e');
const DATA_DIR = path.join(CODE_ROOT, 'backend', '.data');
const ENGINE = path.join(
  CODE_ROOT,
  'dist',
  process.arch === 'arm64' ? 'engine-arm64' : 'engine-x64',
  'openvnc-engine',
  process.platform === 'win32' ? 'openvnc-engine.exe' : 'openvnc-engine',
);

const argv = process.argv.slice(2);
const onlyIndex = argv.indexOf('--only');
const FILTER = onlyIndex >= 0 ? String(argv[onlyIndex + 1] ?? '') : '';
/** 在主进程的调试连接里取 electron 模块 */
const E = `process.mainModule.require('electron')`;

/* ------------------------------ 用例上下文 ------------------------------ */

class Tester {
  constructor() {
    this.results = [];
    this.app = null;
    this.main = null;
    this.env = {};
    this.quitApp = quitApp;
    this.restartApp = restartApp;
    this.servers = null;
    this.waitExit = waitExit;
    this.backends = orphanBackends;
    this.currentTitle = '';
  }

  /**
   * 收拾界面：上一个用例失败时可能留着抽屉、弹窗、打开的会话或别的视图。
   * 只动界面状态，不动数据——用例对数据的依赖由用例自己负责。
   */
  async cleanup() {
    if (!this.app) return;
    try {
      await this.app.eval(async () => {
        const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
        const ui = pinia._s.get('ui');
        ui.connectionDrawer = null;
        ui.sftpSessionId = null;
        ui.locked = false;
        for (const dialog of ui.dialogs.slice()) ui.resolveDialog(dialog.id, null);
        await Promise.allSettled(ui.sessionTabs.slice().map((id) => pinia._s.get('sessions').closeTab(id, false)));
        // 分屏墙里的会话不进标签栏，得单独关；墙上的主机清单也清掉，用例自己往里加
        await Promise.allSettled(pinia._s.get('sessions').tabs.filter((tab) => tab.wall).map((tab) => pinia._s.get('sessions').closeTab(tab.sessionId, false)));
        ui.wallConnections = [];
        ui.wallLayout = '2x2';
        if (ui.view !== 'connections') ui.switchView('connections');
        pinia._s.get('connections').viewMode = 'card';
      });
    } catch {
      /* 应用可能已经退出 */
    }
    // 上一个用例可能让窗口停在全屏（F11、菜单、工具条上的按钮）：全屏下没有标题栏和标签栏，setBounds 也不生效，
    // 后面的用例会连带出错。这里统一退出来，并等界面真的离开沉浸模式（macOS 退出全屏有一段动画）
    if (this.main) {
      try {
        if ((await this.main.windowState()).fullscreen) {
          await this.main.eval(`(() => { ${E}.BrowserWindow.getAllWindows()[0].setFullScreen(false); return true; })()`);
          await this.app.waitFor(() => !document.querySelector('.shell')?.classList.contains('immersive'), { label: '退出全屏', timeout: 5000 });
        }
      } catch {
        /* 应用可能已经退出 */
      }
    }
    // 上一个用例中途失败时，可能把测试服务端停在了半路（停了还没来得及重启）。
    // 不恢复的话，后面每个要连主机的用例都会连锁失败，把真正的问题淹掉。已经在跑的不动。
    if (this.servers) {
      await this.servers.startVnc().catch(() => undefined);
      await this.servers.startVncAuth().catch(() => undefined);
    }
  }

  /** 跑一个用例：失败不中断后面的用例，截图留证 */
  async test(name, fn) {
    if (FILTER && !name.includes(FILTER) && !this.currentTitle.includes(FILTER)) return;
    await this.cleanup();
    const started = Date.now();
    try {
      const detail = await fn();
      const ms = Date.now() - started;
      console.log(`  ✓ ${name}${detail ? `｜${detail}` : ''}（${ms}ms）`);
      this.results.push({ name, ok: true, detail: detail ? String(detail) : '', ms });
    } catch (err) {
      const ms = Date.now() - started;
      let message = err && err.message ? err.message : String(err);
      // 用例里的笔误（引用了不存在的变量之类）带上出错的那一行，省得靠猜
      if (process.env.E2E_EVENTS && err && err.stack) message += `｜${err.stack.split('\n')[1]?.trim() ?? ''}`;
      let shot = '';
      let events = [];
      try {
        // 文件名带上用例名：连着跑几个用例时不会互相覆盖，回头好找
        const slug = name.replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
        shot = await this.app.screenshot(path.join(TMP, 'shots', `fail-${this.results.length + 1}-${slug}.png`));
        events = await this.app.recentEvents();
      } catch {
        /* 应用可能已经退出 */
      }
      if (process.env.E2E_EVENTS) console.log(`    最近事件：${events.join(' | ')}`);
      console.log(`  ✗ ${name}｜${message}（${ms}ms${shot ? `，截图 ${shot}` : ''}）`);
      this.results.push({ name, ok: false, message, ms, shot });
    }
  }

  expect(condition, message) {
    if (!condition) throw new Error(message);
  }

  equal(actual, expected, label) {
    if (actual !== expected) throw new Error(`${label}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
  }

  async shot(name) {
    return this.app.screenshot(path.join(TMP, 'shots', `${name}.png`));
  }
}

const t = new Tester();
const children = [];
let appProc = null;

async function startServers() {
  const vncPort = await reservePort();
  const vncAuthPort = await reservePort();
  const sshPort = await reservePort();
  const sshKeyPort = await reservePort();
  const sshHop2Port = await reservePort();
  const sshRoot = path.join(TMP, 'sftp-root');
  const vnc = await startPython(['-m', 'tools.demo_server', '--port', String(vncPort), '--fps', '15'], {
    label: '演示 VNC（免密码）',
    port: vncPort,
  });
  children.push(vnc.child);
  const vncAuth = await startPython(
    ['-m', 'tools.demo_server', '--port', String(vncAuthPort), '--password', 'demo123', '--size', '1024x768', '--fps', '10'],
    { label: '演示 VNC（带密码）', port: vncAuthPort },
  );
  children.push(vncAuth.child);
  /**
   * 一台测试跳板机的启动参数：共用同一对测试私钥和同一个 SFTP 根目录（都在 sftp-keys / sftp-root 里），
   * 换一把主机密钥就是另一台机器
   */
  const fakeSsh = (port, extra = []) => [
    '-m',
    'tools.fake_ssh',
    '--port',
    String(port),
    '--root',
    sshRoot,
    '--allow',
    '127.0.0.1',
    ...extra,
  ];
  const sshArgs = (hostKey) => fakeSsh(sshPort, hostKey ? ['--host-key', hostKey] : []);
  const ssh = await startPython(sshArgs(), { label: 'SSH 跳板机' });
  children.push(ssh.child);
  // 只收公钥的跳板机：密码登录一定不通，能连上就说明私钥认证真的生效
  const sshKeyOnly = await startPython(fakeSsh(sshKeyPort, ['--no-password', '--host-key', path.join(TMP, 'sftp-keys', 'host_key_key_only')]), {
    label: 'SSH 跳板机（只收私钥）',
  });
  children.push(sshKeyOnly.child);
  // 多跳里的第二跳：账号是 ops，同样只收公钥
  const sshHop2 = await startPython(fakeSsh(sshHop2Port, ['--no-password', '--user', 'ops', '--host-key', path.join(TMP, 'sftp-keys', 'host_key_hop2')]), {
    label: 'SSH 跳板机（第二跳）',
  });
  children.push(sshHop2.child);
  t.env = {
    vncPort,
    vncAuthPort,
    sshPort: ssh.ready.port,
    sshKey: ssh.ready.key,
    sshRoot: ssh.ready.root,
    // 带口令的测试私钥（OpenSSH 格式）和它的口令
    sshKeyEnc: ssh.ready.keyEnc,
    sshKeyPassphrase: ssh.ready.keyPassphrase,
    sshKeyPort: sshKeyOnly.ready.port,
    sshHop2Port: sshHop2.ready.port,
    // 应用后端的数据目录（known_hosts 在这里）
    dataDir: DATA_DIR,
    saveDir: path.join(TMP, 'saved'),
    filesDir: path.join(TMP, 'files'),
    downloadDir: path.join(TMP, 'downloads'),
  };
  fs.mkdirSync(t.env.saveDir, { recursive: true });
  fs.mkdirSync(t.env.filesDir, { recursive: true });
  /** 一台测试服务端的停 / 起：重启后登记到同一个位置，退出时不会漏杀 */
  const restartable = (handle, args, label, port) => ({
    async stop() {
      await stopProcess(handle.child);
    },
    async start() {
      // 已经在跑就不动：重复启动的那个进程会因为端口被占而立刻退出，
      // 可「端口能连通」的判断会被原来那个进程骗过去，之后的 stop 就停错对象
      if (handle.child && handle.child.exitCode === null && handle.child.signalCode === null) return;
      const again = await startPython(args, { label, port });
      const index = children.indexOf(handle.child);
      if (index >= 0) children[index] = again.child;
      handle.child = again.child;
    },
  });
  const vncArgs = ['-m', 'tools.demo_server', '--port', String(vncPort), '--fps', '15'];
  const vncAuthArgs = [
    '-m',
    'tools.demo_server',
    '--port',
    String(vncAuthPort),
    '--password',
    'demo123',
    '--size',
    '1024x768',
    '--fps',
    '10',
  ];
  /** 测试服务端的控制入口：模拟服务端重启、宕机、跳板机重装 */
  t.servers = {
    async stopSsh() {
      await stopProcess(ssh.child);
    },
    /** rotated=true 时换一把主机密钥（模拟跳板机重装系统）；之后不带参数再启动会换回原来的密钥 */
    async startSsh({ rotated = false } = {}) {
      const hostKey = rotated ? path.join(TMP, 'sftp-keys', 'rotated_host_key') : ssh.ready.hostKey;
      const again = await startPython(sshArgs(hostKey), { label: 'SSH 跳板机' });
      const index = children.indexOf(ssh.child);
      if (index >= 0) children[index] = again.child;
      ssh.child = again.child;
    },
    stopVnc: () => restartable(vnc, vncArgs, '演示 VNC（免密码）', vncPort).stop(),
    startVnc: () => restartable(vnc, vncArgs, '演示 VNC（免密码）', vncPort).start(),
    stopVncAuth: () => restartable(vncAuth, vncAuthArgs, '演示 VNC（带密码）', vncAuthPort).stop(),
    startVncAuth: () => restartable(vncAuth, vncAuthArgs, '演示 VNC（带密码）', vncAuthPort).start(),
  };
}

/** 启动应用并连上两条调试通道；等渲染进程报告就绪 */
async function startApp() {
  const cdpPort = await reservePort();
  const inspectPort = await reservePort();
  const useEngine = process.env.E2E_ENGINE === '1';
  // 测试窗口只开在副屏上（主屏幕有人在工作）。只有一块屏幕的环境（比如 CI）要用 E2E_DISPLAY=primary 明确放开
  const display = process.env.E2E_DISPLAY ?? 'secondary';
  const env = { OPENVNC_DISPLAY: display };
  // 文件剪贴板两头都用假的，不碰这台机器真实的系统剪贴板：本机这一半换成 fake_bridge.py，从空剪贴板开始
  env.OPENVNC_HELPER = FAKE_BRIDGE.binary;
  env.OPENVNC_FAKE_BRIDGE_STATE = FAKE_BRIDGE.state;
  // macOS 上 F11 的「显示桌面」检测 / 让出 / 恢复对着一个假的偏好域名做，不碰真的系统设置，也不重启程序坞（见 electron/main/f11.ts）
  env.OPENVNC_F11_DOMAIN = 'com.example.openvncforme.e2e';
  if (process.platform === 'darwin') {
    // 上一次没跑完的话这个假的偏好域名可能还留着东西：先清掉，每次都从「F11 被系统占着」的默认状态开始
    try {
      execFileSync('defaults', ['delete', env.OPENVNC_F11_DOMAIN], { stdio: 'ignore' });
    } catch {
      /* 本来就没有 */
    }
  }
  fs.writeFileSync(FAKE_BRIDGE.state, JSON.stringify({ files: [], seq: 0, self: [] }));
  if (useEngine && fs.existsSync(ENGINE)) env.OPENVNC_ENGINE = ENGINE;
  console.log(`[e2e] 后端：${useEngine ? (env.OPENVNC_ENGINE ? '打包引擎' : '没有打包引擎，回退到 Python') : '开发虚拟环境里的 Python'}；窗口：${display === 'secondary' ? '副屏' : display}`);
  if (SLOW > 1.05) console.log(`[e2e] 机器繁忙：等待时间放宽到 ${SLOW.toFixed(1)} 倍`);
  appProc = await launchApp({ userDataDir: path.join(TMP, 'userdata'), cdpPort, inspectPort, env });
  // 应用可能在窗口出现之前就报错退出（比如要求开在副屏但只有一块屏幕）：不用干等调试端口超时
  const died = new Promise((_, reject) => {
    appProc.child.once('exit', (code) => {
      // 应用退出时临时目录可能已经被清掉了：读不到日志就算了，别让这个处理函数把整个测试进程带崩
      let tail = '';
      try {
        tail = fs.readFileSync(appProc.logFile, 'utf8').trim().split('\n').slice(-6).join('\n');
      } catch { /* 日志已经不在了 */ }
      reject(new Error(`应用启动时就退出了（退出码 ${code}）${tail ? `：\n${tail}` : ''}`));
    });
  });
  died.catch(() => undefined); // 没出错时不让这个 Promise 变成「未处理的拒绝」
  t.main = await Promise.race([connectMain(inspectPort), died]);
  t.app = await Promise.race([connectRenderer(cdpPort), died]);
  // 窗口已经创建：核对它确实开在要求的那块屏幕上
  const where = await t.main.windowDisplay();
  if (display === 'secondary' && !where.secondary) {
    throw new Error(`测试窗口没有开在副屏上：${JSON.stringify(where)}。按约定测试窗口只能开在副屏，本次运行中止。`);
  }
  console.log(`[e2e] 窗口开在${where.secondary ? '副屏' : '主屏'} ${where.workArea.width}×${where.workArea.height}（共 ${where.displays} 块屏幕）`);
  await t.app.waitFor(() => window.__ovncReady === true, { timeout: 60_000, label: '应用就绪' });
  await t.main.patchDialogs(t.env.saveDir);
  await t.main.patchMenus();
  await t.app.enableEventLog();
  // 窗口会一直显示在桌面上：屏蔽真人的鼠标键盘操作，只用测试驱动派发的输入
  await t.app.shieldUserInput();
  if (FILTER) {
    // 只跑部分用例时首次向导没人去点：直接标记为已完成，免得向导挡住后面的界面
    await t.app.eval(async () => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      const cfg = await window.ovnc.backend.get();
      await fetch(`${cfg.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-App-Token': cfg.token },
        body: JSON.stringify({ onboarded: true, autoLock: 0 }),
      });
      await pinia._s.get('settings').load();
    });
  }
}

async function stopApp() {
  if (!appProc) return;
  if (appProc.child.exitCode === null && appProc.child.signalCode === null) {
    await stopProcess(appProc.child);
  }
  appProc = null;
}

/** 正常退出应用并等进程结束，返回退出码。必须先断开调试连接：带着调试器时 Node 会等调试器离开才真正退出 */
async function quitApp() {
  await t.main.quit().catch(() => undefined);
  await t.main.close();
  await t.app.close();
  const deadline = Date.now() + 15_000;
  while (appProc && appProc.child.exitCode === null && appProc.child.signalCode === null && Date.now() < deadline) {
    await sleep(100);
  }
  const code = appProc ? appProc.child.exitCode : null;
  await stopApp();
  return code;
}

/** 等应用进程自己退出（比如用户在「每次询问」里选了退出），返回退出码 */
async function waitExit(timeout = 15000) {
  const alive = () => appProc && appProc.child.exitCode === null && appProc.child.signalCode === null;
  const deadline = Date.now() + timeout;
  while (alive() && Date.now() < deadline) await sleep(100);
  if (alive()) throw new Error(`应用 ${timeout}ms 内没有退出`);
  return appProc.child.exitCode;
}

/** 重启应用（验证「重启后还在」这类行为）。fresh=true 时先清空后端数据目录 */
async function restartApp({ fresh = false } = {}) {
  await quitApp();
  if (fresh) fs.rmSync(DATA_DIR, { recursive: true, force: true });
  await sleep(400);
  await startApp();
}

function orphanBackends() {
  try {
    const out = execFileSync('pgrep', ['-fl', 'openvnc-engine|-m app.main'], { encoding: 'utf8' });
    return out.split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(path.join(TMP, 'shots'), { recursive: true });
  // 全新的后端数据目录：每次运行都从「首次启动」开始
  fs.rmSync(DATA_DIR, { recursive: true, force: true });

  console.log('[e2e] 启动测试服务端…');
  await startServers();
  console.log(`[e2e] VNC ${t.env.vncPort}（免密码）/ ${t.env.vncAuthPort}（demo123）/ SSH ${t.env.sshPort}`);
  console.log('[e2e] 启动应用…');
  await startApp();

  const { cases } = await import('./cases/index.mjs');
  for (const file of cases) {
    const mod = await import(file);
    console.log(`\n[${mod.title}]`);
    t.currentTitle = mod.title;
    await mod.run(t);
  }

  console.log('\n[e2e] 退出应用…');
  const exitCode = await quitApp();
  await sleep(600);
  const orphans = orphanBackends();

  const passed = t.results.filter((r) => r.ok).length;
  const failed = t.results.length - passed;
  console.log(`\n[e2e] 应用退出码 ${exitCode}；残留后端进程 ${orphans.length} 个`);
  for (const r of t.results.filter((x) => !x.ok)) console.log(`  ✗ ${r.name}｜${r.message}`);
  console.log(`[e2e] ${passed} 通过，${failed} 失败`);
  if (failed > 0) console.log(`[e2e] 截图目录 ${path.join(TMP, 'shots')}`);
  return failed === 0 && exitCode === 0 && orphans.length === 0;
}

let ok = false;
try {
  ok = await main();
} catch (err) {
  console.error(`[e2e] 运行中断：${err && err.stack ? err.stack : err}`);
} finally {
  await stopApp().catch(() => undefined);
  for (const child of children.reverse()) await stopProcess(child);
}
process.exit(ok ? 0 : 1);
