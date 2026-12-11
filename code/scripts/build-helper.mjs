#!/usr/bin/env node
/**
 * 远程助手构建（npm run helper:build）：把 code/helper（Go）交叉编译成四个平台的小程序。
 *
 * 助手只用 Go 标准库和系统自带的编译器，不需要 npm 依赖。四个平台是：
 *   windows-amd64 → dist/helper/win-x64       windows-arm64 → dist/helper/win-arm64
 *   darwin-arm64  → dist/helper/mac-arm64     darwin-amd64  → dist/helper/mac-x64
 * （目录名用 electron-builder 的叫法，和 electron/builder/electron-builder.yml 里 extraResources 的
 *   `${os}-${arch}` 对得上：应用包里只带打包机当前架构的那一个，给本机的后端当桥接用。）
 *
 * macOS 的两个目标用到 cgo（读写剪贴板要调 AppKit），只能在 Mac 上编，需要 Xcode 命令行工具；
 * Windows 的两个目标不用 cgo，哪台机器都能交叉编译。在别的系统上运行时，编不了的目标会跳过并提示。
 *
 * 每个平台再打一个 zip 放进 releases/<版本>/helper/：在被控机上下载、解开就能用。zip 进 Git（很小）。
 * 规则的唯一来源是 release.config.jsonc；打包完成后重新生成发布目录的清单。
 *
 * 用法：
 *   npm run helper:build            跑测试 + 编译四个平台 + 打 zip + 更新清单
 *   npm run helper:test             只跑测试（go vet + go test）
 *   node scripts/build-helper.mjs --no-zip     只编译，不打 zip、不动发布目录
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkGitRules, helperBinaryName, loadReleaseConfig, versionDir } from './release-config.mjs';
import { writeManifest } from './release-manifest.mjs';

const TAG = '[helper]';
const CODE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HELPER_SRC = path.join(CODE_ROOT, 'helper');
const DIST = path.join(CODE_ROOT, 'dist', 'helper');

function fail(message) {
  process.stderr.write(`${TAG} 错误：${message}\n`);
  process.exit(1);
}

/** 找 go：先看 GO 环境变量，再看 PATH，最后看几个常见的安装位置 */
function findGo() {
  const candidates = [
    process.env.GO,
    process.env.GOROOT ? path.join(process.env.GOROOT, 'bin', 'go') : '',
    'go',
    // Homebrew 装在自定义前缀下时不在 PATH 里（这台机器就是这样）
    path.join(process.env.HOMEBREW_PREFIX || path.join(os.homedir(), 'homebrew'), 'bin', 'go'),
    '/opt/homebrew/bin/go',
    '/usr/local/bin/go',
    '/usr/local/go/bin/go',
    'C:\\Go\\bin\\go',
  ];
  for (const bin of candidates) {
    if (!bin) continue;
    const probe = spawnSync(bin, ['version'], { encoding: 'utf8' });
    if (probe.status === 0) return { bin, version: (probe.stdout || '').trim() };
  }
  return null;
}

function go(goBin, args, env = {}, { allowFailure = false } = {}) {
  const result = spawnSync(goBin, args, { cwd: HELPER_SRC, env: { ...process.env, ...env }, encoding: 'utf8' });
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  if (result.error) fail(`go ${args[0]} 启动失败：${result.error.message}`);
  if (result.status !== 0) {
    if (allowFailure) return { ok: false, output };
    process.stderr.write(`${output}\n`);
    fail(`go ${args.join(' ')} 失败（退出码 ${result.status}）`);
  }
  return { ok: true, output };
}

/** zip 里附带给被控机用户看的说明 */
function readme(config, target) {
  const exe = helperBinaryName(config, target.os === 'windows' ? 'win32' : 'darwin');
  const lines = [
    `OpenVNCForMe 助手 ${config.version}（${target.label}）`,
    '',
    '让文件像文字一样跨系统复制粘贴：在这台电脑上复制文件，到另一台电脑上直接粘贴；反过来也一样。',
    '',
    '怎么用',
    '  1. 双击 ' + exe + '（macOS 上见下面的「macOS 第一次打开」）。会开一个窗口，上面显示配对码。',
    '  2. 在另一台电脑上用 OpenVNCForMe 连上这台电脑，点会话工具条上的「文件剪贴板」，输入配对码。',
    '  3. 配对只需一次。之后保持这个窗口开着就行。',
    '',
    '说明',
    '  - 监听端口默认 ' + config.helper.defaultPort + '。连不上时检查防火墙是否放行（Windows 第一次运行会询问，选「允许」）。',
    '  - 配对码后 6 位每 10 分钟换一次；窗口里显示的永远是当前有效的。',
    '  - 数据（证书、已配对设备、收到的文件）放在程序旁边的 openvnc-helper.state 文件夹里。',
    '    删掉它等于「忘记所有已配对的设备」。',
    '  - 单个文件最大 512 MB，一次粘贴最大 2 GB。需要更大：openvnc-helper serve --max-file-mb 2048 --max-batch-mb 8192',
    '  - 收到的文件放在 openvnc-helper.state 的 inbox 里，30 天后自动清理（还在剪贴板里的不清理）。',
    '',
    'macOS 第一次打开',
    '  这个程序没有经过苹果公证。第一次打开请在终端里执行：',
    '    xattr -d com.apple.quarantine ./openvnc-helper',
    '  然后双击，或直接运行 ./openvnc-helper。',
    '',
    '命令行',
    '  openvnc-helper                         在这台电脑上提供服务（等同 serve）',
    '  openvnc-helper serve --port ' + config.helper.defaultPort + ' --name 这台电脑的名字',
    '  openvnc-helper version',
    '',
  ];
  return lines.join('\r\n');
}

const noZip = process.argv.includes('--no-zip');
const testOnly = process.argv.includes('--test');
const config = loadReleaseConfig();
const found = findGo();
if (!found) {
  fail(
    '没找到 Go（需要 1.23 或更新）。安装：https://go.dev/dl/ ，或 brew install go / choco install golang；' +
      '也可以用环境变量 GO 指定 go 可执行文件的位置。',
  );
}
console.log(`${TAG} ${found.version}`);

// 先过一遍检查和测试：编得过不等于是对的
go(found.bin, ['vet', './...']);
go(found.bin, ['test', '-count=1', ...(['darwin', 'linux'].includes(process.platform) ? ['-race'] : []), './...']);
if (testOnly) {
  console.log(`${TAG} go vet、go test 全部通过`);
  process.exit(0);
}

if (!fs.existsSync(HELPER_SRC)) fail(`找不到助手的源码目录：${path.relative(process.cwd(), HELPER_SRC)}`);
fs.mkdirSync(DIST, { recursive: true });

const built = [];
const skipped = [];
for (const target of config.helper.targets) {
  const dir = path.join(DIST, target.dir);
  const exe = path.join(dir, helperBinaryName(config, target.os === 'windows' ? 'win32' : 'darwin'));
  const env = { GOOS: target.os, GOARCH: target.arch, CGO_ENABLED: target.os === 'darwin' ? '1' : '0' };
  const label = `${target.os}/${target.arch}`;
  console.log(`${TAG} 编译 ${label}（${target.label}）→ ${path.relative(process.cwd(), exe)}`);
  // 静态检查按目标平台再过一遍（只在本机平台上 vet 过的话，Windows 那份代码可能根本没被检查过）。
  // windows 目标关掉 unsafeptr：那几个地址来自系统接口，就是要在一次调用里马上用掉
  const vet = go(found.bin, ['vet', ...(target.os === 'windows' ? ['-unsafeptr=false'] : []), './...'], env, { allowFailure: true });
  if (!vet.ok) {
    // 不在这台机器上编不了的目标（比如 Linux 上编 macOS 的）：跳过并说明原因
    skipped.push(`${label}（go vet 没过：${vet.output.split('\n').slice(-2).join(' ')}）`);
    continue;
  }
  const result = go(
    found.bin,
    ['build', '-trimpath', '-buildvcs=false', `-ldflags=-s -w -X main.version=${config.version}`, '-o', exe, '.'],
    env,
    { allowFailure: true },
  );
  if (!result.ok || !fs.existsSync(exe)) {
    skipped.push(`${label}（${result.output.split('\n').slice(-1)[0] || '没有产出可执行文件'}）`);
    continue;
  }
  built.push({ target, exe, size: fs.statSync(exe).size });
}

// 本机架构那一个必须编得出来：应用包里的桥接用的就是它，没有它文件剪贴板在本机就用不了
const hostDir = `${process.platform === 'darwin' ? 'mac' : 'win'}-${process.arch}`;
if (!built.some((item) => item.target.dir === hostDir)) {
  fail(
    `本机架构的助手（${hostDir}）没有编出来，应用包里会缺桥接程序。` +
      (skipped.length ? `跳过的目标：${skipped.join('；')}` : ''),
  );
}
for (const item of built) console.log(`${TAG}   ${(item.size / 1024 / 1024).toFixed(1)} MB`);
if (skipped.length > 0) console.log(`${TAG} 跳过了编不了的目标（在这台机器上正常）：${skipped.join('；')}`);

if (noZip) process.exit(0);

// 每个平台打一个 zip 放进发布目录，给被控机上的人下载
const zipDir = path.join(versionDir(config), 'helper');
fs.mkdirSync(zipDir, { recursive: true });
const stagingRoot = path.join(DIST, '.zip-staging');
fs.rmSync(stagingRoot, { recursive: true, force: true });
for (const item of built) {
  const { target } = item;
  const osLabel = target.os === 'windows' ? 'windows' : 'macos';
  const archLabel = target.arch === 'amd64' ? 'x64' : target.arch;
  const base = `${config.helper.name}-${config.version}-${osLabel}-${archLabel}`;
  const staging = path.join(stagingRoot, base);
  fs.mkdirSync(staging, { recursive: true });
  const exeName = path.basename(item.exe);
  fs.copyFileSync(item.exe, path.join(staging, exeName));
  fs.writeFileSync(path.join(staging, '使用说明.txt'), readme(config, target));
  const zipFile = path.join(zipDir, `${base}.zip`);
  fs.rmSync(zipFile, { force: true });
  const packed =
    process.platform === 'darwin'
      ? spawnSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', staging, zipFile], { encoding: 'utf8' })
      : spawnSync('zip', ['-q', '-r', zipFile, base], { cwd: stagingRoot, encoding: 'utf8' });
  if (packed.error || packed.status !== 0) fail(`打 zip 失败：${base}：${packed.error ? packed.error.message : packed.stderr}`);
  console.log(`${TAG} ${path.relative(process.cwd(), zipFile)}（${(fs.statSync(zipFile).size / 1024 / 1024).toFixed(1)} MB）`);
}
fs.rmSync(stagingRoot, { recursive: true, force: true });

// 清掉这次没编的目标留下的旧 zip（换了目标列表之后别留过期的文件）
const wanted = new Set(built.map((item) => `${config.helper.name}-${config.version}-${item.target.os === 'windows' ? 'windows' : 'macos'}-${item.target.arch === 'amd64' ? 'x64' : item.target.arch}.zip`));
for (const name of fs.readdirSync(zipDir)) {
  if (name.endsWith('.zip') && name.startsWith(`${config.helper.name}-${config.version}-`) && !wanted.has(name)) {
    fs.rmSync(path.join(zipDir, name));
    console.log(`${TAG} 删除过期的 ${name}`);
  }
}

await writeManifest(config);
const ruleProblems = checkGitRules(config);
if (ruleProblems.length > 0) fail(`发布目录和配置对不上：\n${ruleProblems.join('\n')}`);
console.log(`${TAG} 完成：${built.length} 个平台 → ${path.relative(process.cwd(), zipDir)}`);
