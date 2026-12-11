#!/usr/bin/env node
/**
 * 打包（npm run dist）：在 `npm run build` 之后调用 electron-builder，再把成果物收进发布目录。
 *
 * 只打「有引擎」的架构。PyInstaller 引擎只能在同架构的机器上构建（npm run engine:build），
 * 没有引擎的架构打出来的安装包缺侧车，装上会报「侧车引擎不存在」。
 *   - 本机只构建了一个架构的引擎 → 只打这个架构；
 *   - CI 先在各架构的机器上分别出引擎，再汇总到同一台打包机上 → 两个架构一起打，
 *     自动更新的 latest*.yml 才会同时覆盖两个架构。
 *
 * 默认 --publish never（只打包不发布）。发布见 scripts/publish-release.mjs。
 *
 * 目录（规则和说明的唯一来源是 release.config.jsonc）：
 *   - electron-builder 先输出到暂存目录 code/dist/stage；
 *   - 核对通过后，把安装包、zip、blockmap、latest*.yml 收进 releases/<版本>/<当前系统的平台>/；
 *     解包目录留在暂存目录里给冒烟（npm run smoke -- --app）用；
 *   - 重新生成 releases/<版本>/manifest.json 和 SHA256SUMS.txt（按硬盘上实际有的文件，含别的平台和助手）。
 *   安装包不进 Git（见 .gitignore），发布目录里提交的只有清单类文件。
 *
 * 用法：
 *   npm run dist                                  打包 + 核对 + 收集 + 清单
 *   npm run dist -- --verify-only [--release-dir <目录>]   不打包，只核对现成产物里的引擎（排查用）
 *   npm run release:manifest                      不打包，只按硬盘上的文件重新生成清单
 *
 * 打包完成后逐个架构核对应用包里的引擎：electron-builder 漏带文件时只打警告、照样退出 0，
 * 不核对就会打出「装上连不上任何主机」的包。核对分三层：
 *   - 引擎可执行文件在不在；
 *   - 引擎目录逐项和 dist/engine-<arch> 比对（路径、类型、大小、内容摘要、符号链接的指向），
 *     解包目录、DMG、zip 里各比一遍。只看可执行文件是不够的：实测碰到过一次打包退出码 0、
 *     可执行文件也在，但引擎目录少了 21 个文件（numpy 的 C 扩展全在里面），装上后后端一起动就报缺模块；
 *   - 每个包只带自己架构的引擎：一次打两个架构时，x64 的包里不能有 arm64 的引擎（反之亦然），
 *     DMG / zip 文件名里标的架构要和包里的一致。
 * 远程助手（文件剪贴板的本机桥接，npm run helper:build 生成）同样逐个核对：在不在、和 dist/helper 下的是否一致。
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkGitRules, helperBinaryName, helperDirName, hostPlatformKey, loadReleaseConfig, versionDir } from './release-config.mjs';
import { collectArtifacts, writeManifest } from './release-manifest.mjs';

const CODE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(CODE_ROOT, 'dist');
/** electron-builder 的输出目录（暂存）：核对、冒烟都在这里做，成果物再收进发布目录 */
const STAGE_DIR = path.join(DIST, 'stage');
const CONFIG = path.join(CODE_ROOT, 'electron', 'builder', 'electron-builder.yml');
const BUILDER_CLI = path.join(CODE_ROOT, 'node_modules', 'electron-builder', 'cli.js');
const PRODUCT = 'OpenVNCForMe';
const ENGINE_NAME = process.platform === 'win32' ? 'openvnc-engine.exe' : 'openvnc-engine';
/** 远程助手（文件剪贴板的本机桥接）：和引擎一样，每个应用包里只带自己架构的那一个 */
const GO_OS = process.platform === 'darwin' ? 'darwin' : 'windows';

/** 引擎目录名 → electron-builder 的架构参数 */
const ARCH_BY_DIR = { 'engine-arm64': 'arm64', 'engine-x64': 'x64' };

/** 签名 / 公证的凭据变量。值为空字符串时当作没配置（见 buildEnv） */
const SIGNING_ENV = [
  'CSC_LINK',
  'CSC_KEY_PASSWORD',
  'CSC_INSTALLER_LINK',
  'CSC_INSTALLER_KEY_PASSWORD',
  'APPLE_ID',
  'APPLE_APP_SPECIFIC_PASSWORD',
  'APPLE_TEAM_ID',
];

/**
 * 给 electron-builder 的环境变量：签名 / 公证的凭据如果是空字符串，就从环境里拿掉。
 *
 * CI 里通常写成 `CSC_LINK: ${{ secrets.CSC_LINK }}`，没配这个 secret 时变量存在但为空。electron-builder 认为
 * 空字符串是一个合法的值（源码注释：allow to specify as empty string），于是把空字符串当成证书链接去解析，
 * 解析出来是工程目录本身，打包直接报「<工程目录> not a file」。拿掉以后它才按「没有证书」走，打未签名包。
 */
function buildEnv() {
  const env = { ...process.env };
  const empty = SIGNING_ENV.filter((name) => env[name] !== undefined && env[name].trim() === '');
  for (const name of empty) delete env[name];
  if (empty.length > 0) console.log(`[dist] 签名 / 公证变量为空字符串，按未配置处理（打未签名包）：${empty.join('、')}`);
  return env;
}

function fail(message, code = 1) {
  process.stderr.write(`[dist] 错误：${message}\n`);
  process.exit(code);
}

/** 单个文件的「签名」：大小和内容摘要；文件不存在返回 null */
function fileSignature(file) {
  if (!fs.existsSync(file)) return null;
  return `${fs.statSync(file).size}字节 sha256:${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`;
}

/** 各架构的远程助手在 dist/helper 下的位置和签名 */
function helpersByArch(config, arches) {
  const result = new Map();
  for (const arch of arches) {
    const file = path.join(DIST, 'helper', helperDirName(GO_OS, arch === 'x64' ? 'amd64' : 'arm64'), helperBinaryName(config));
    result.set(arch, { file, signature: fileSignature(file) });
  }
  return result;
}

/** 目录清单：相对路径 → 每一项的「签名」。普通文件记大小和内容摘要，符号链接记指向 */
function treeManifest(root) {
  const manifest = new Map();
  const visit = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.DS_Store') continue; // 在访达里点开过的目录会被系统塞进这个文件，和引擎无关
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) manifest.set(relPath, `链接→${fs.readlinkSync(full)}`);
      else if (entry.isDirectory()) visit(full, relPath);
      else if (entry.isFile()) {
        manifest.set(relPath, `${fs.statSync(full).size}字节 sha256:${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`);
      } else fail(`引擎目录里有不认识的条目：${full}`);
    }
  };
  visit(root, '');
  return manifest;
}

/** 逐项比对两份清单，返回对不上的项（空数组表示一致）。包里多出来的条目不算问题，只提示一下 */
function manifestProblems(expected, actual, where) {
  const problems = [];
  for (const [rel, signature] of expected) {
    if (!actual.has(rel)) problems.push(`${where}：缺少 ${rel}`);
    else if (actual.get(rel) !== signature) problems.push(`${where}：内容不一致 ${rel}`);
  }
  const extra = [...actual.keys()].filter((rel) => !expected.has(rel)).length;
  if (extra > 0) console.log(`[dist] 提示：${where} 多出 ${extra} 项`);
  return problems;
}

/** 从产物文件名里认出架构：…-arm64-mac.dmg 是 arm64，…-x64-mac.dmg 是 x64；认不出返回 null */
function archFromArtifactName(name) {
  if (/(^|[.\-_])arm64([.\-_]|$)/.test(name)) return 'arm64';
  if (/(^|[.\-_])x64([.\-_]|$)/.test(name)) return 'x64';
  return null;
}

/** 一个应用包的 Resources 目录里有哪些架构的引擎：engine-<arch>/openvnc-engine 这个主程序（目录）在才算 */
function enginesInDir(resourcesDir) {
  if (!fs.existsSync(resourcesDir)) return [];
  return fs
    .readdirSync(resourcesDir)
    .map((name) => /^engine-(.+)$/.exec(name))
    .filter((m) => m && fs.existsSync(path.join(resourcesDir, m[0], 'openvnc-engine')))
    .map((m) => m[1]);
}

/**
 * 在一个应用包的 Resources 目录里找到引擎，和同架构的源引擎比对。
 * 给出 expectArch（从产物文件名认出来的）时，包里必须正好是这个架构的引擎。
 */
function problemsInApp(resourcesDir, label, expectedByArch, expectArch = null, helpers = new Map()) {
  const present = enginesInDir(resourcesDir);
  const built = [...expectedByArch.keys()].map((a) => `engine-${a}`).join('、');
  if (present.length === 0) return [`${label}：里面没有引擎（找过 ${built}）`];
  const problems = [];
  if (present.length > 1) {
    problems.push(`${label}：里面同时有 ${present.join('、')} 两个架构的引擎，每个包只应带自己架构的`);
  } else if (expectArch && present[0] !== expectArch) {
    problems.push(`${label}：文件名标的是 ${expectArch}，里面却是 ${present[0]} 的引擎`);
  }
  for (const arch of present) {
    const expected = expectedByArch.get(arch);
    if (!expected) {
      // 多带了一个这次没有构建的架构的引擎：没有源引擎可比，只报多带
      problems.push(`${label}：多带了 ${arch} 的引擎（这次只构建了 ${built}）`);
      continue;
    }
    const manifest = treeManifest(path.join(resourcesDir, `engine-${arch}`, 'openvnc-engine'));
    problems.push(...manifestProblems(expected, manifest, `${label} 里的引擎`));
  }
  // 远程助手（文件剪贴板的本机桥接）也得在，而且和 dist/helper 下的一致：少了它，装上之后文件剪贴板用不了
  const helper = helpers.get(expectArch || present[0]);
  const helperFile = path.join(resourcesDir, 'helper', path.basename(helper?.file || 'openvnc-helper'));
  if (!helper || helper.signature === null) {
    problems.push(`${label}：dist/helper 里没有 ${expectArch || present[0]} 的远程助手，没法核对`);
  } else if (fileSignature(helperFile) !== helper.signature) {
    problems.push(`${label}：里面的远程助手 ${path.relative(resourcesDir, helperFile)} 缺失或和 dist/helper 下的不一致`);
  }
  return problems;
}

/** zip：只把引擎那一部分解到临时目录，再比对 */
function verifyZip(zipFile, label, expectedByArch, expectArch = null, helpers = new Map()) {
  const listing = spawnSync('unzip', ['-Z1', zipFile], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (listing.status !== 0) return [`${label}：读不出里面的文件列表（unzip 退出码 ${listing.status}）：${listing.stderr.trim()}`];
  // 条目形如 OpenVNCForMe.app/Contents/Resources/engine-arm64/openvnc-engine/…
  const engineBinaries = /\/engine-(arm64|x64)\/openvnc-engine\/openvnc-engine$/;
  const engineEntries = listing.stdout.split('\n').filter((name) => engineBinaries.test(name));
  if (engineEntries.length === 0) return [`${label}：里面没有引擎`];
  const found = [...new Set(engineEntries.map((name) => engineBinaries.exec(name)[1]))];
  const problems = [];
  if (found.length > 1) {
    problems.push(`${label}：里面同时有 ${found.join('、')} 两个架构的引擎，每个包只应带自己架构的`);
  } else if (expectArch && found[0] !== expectArch) {
    problems.push(`${label}：文件名标的是 ${expectArch}，里面却是 ${found[0]} 的引擎`);
  }
  const arch = found.includes(expectArch) ? expectArch : found[0];
  const engineEntry = engineEntries.find((name) => name.includes(`/engine-${arch}/`));
  const enginePrefix = engineEntry.slice(0, -'openvnc-engine'.length); // 以 / 结尾
  const resourcesPrefix = enginePrefix.slice(0, enginePrefix.lastIndexOf('/Resources/') + '/Resources/'.length);
  const unpackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openvnc-dist-check-'));
  try {
    // 引擎和远程助手都解出来（两者都在 Resources 下）；zip 里没有助手时 unzip 只对这一项报找不到，不算失败
    const extract = spawnSync('unzip', ['-q', '-o', zipFile, `${enginePrefix}*`, `${resourcesPrefix}helper/*`, '-d', unpackDir], {
      encoding: 'utf8',
    });
    if (extract.status !== 0) return [...problems, `${label}：解不出里面的引擎（unzip 退出码 ${extract.status}）：${extract.stderr.trim()}`];
    // 文件列表和解出来的目录都会发现「文件名标的架构和里面不一致」，去重后只报一次
    return [
      ...new Set(problems.concat(problemsInApp(path.join(unpackDir, resourcesPrefix), label, expectedByArch, expectArch, helpers))),
    ];
  } finally {
    fs.rmSync(unpackDir, { recursive: true, force: true });
  }
}

/** DMG：只读挂载到一个指定的空目录上，直接比对，核完卸载（按这个目录卸载，不会碰到用户自己挂载的卷） */
function verifyDmg(dmgFile, label, expectedByArch, expectArch = null, helpers = new Map()) {
  const mountDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openvnc-dist-mount-'));
  const attach = spawnSync('hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mountDir, dmgFile], {
    encoding: 'utf8',
  });
  if (attach.status !== 0) {
    fs.rmSync(mountDir, { recursive: true, force: true });
    return [`${label}：挂载失败（hdiutil 退出码 ${attach.status}）：${(attach.stderr.trim() || attach.stdout.trim()).slice(0, 300)}`];
  }
  try {
    const apps = fs.readdirSync(mountDir).filter((name) => name.endsWith('.app'));
    if (apps.length !== 1) return [`${label}：里面应当正好有一个 .app，实际有 ${apps.length} 个`];
    return problemsInApp(path.join(mountDir, apps[0], 'Contents', 'Resources'), label, expectedByArch, expectArch, helpers);
  } finally {
    if (spawnSync('hdiutil', ['detach', mountDir], { encoding: 'utf8' }).status !== 0) {
      if (spawnSync('hdiutil', ['detach', mountDir, '-force'], { encoding: 'utf8' }).status !== 0) {
        console.log(`[dist] 提示：核对用的挂载点没能卸载，请在访达里手动推出：${mountDir}`);
      }
    }
    fs.rmSync(mountDir, { recursive: true, force: true });
  }
}

/**
 * macOS 的 DMG 和 zip 是真正发给用户的两个包，里面的引擎各比一遍。
 * 只核对这一次打包新产出的文件（按修改时间判断，--verify-only 时核对全部）；文件名里标了架构的，
 * 包里的引擎必须是这个架构（…-arm64-mac.dmg 里不能是 x64 的引擎）。
 */
function verifyMacArtifacts(releaseDir, expectedByArch, helpers) {
  const problems = [];
  for (const name of fs.readdirSync(releaseDir)) {
    const file = path.join(releaseDir, name);
    if (!name.endsWith('.dmg') && !name.endsWith('-mac.zip')) continue;
    if (!verifyOnly && fs.statSync(file).mtimeMs < STARTED_AT) continue;
    const expectArch = archFromArtifactName(name);
    problems.push(
      ...(name.endsWith('.dmg')
        ? verifyDmg(file, name, expectedByArch, expectArch, helpers)
        : verifyZip(file, name, expectedByArch, expectArch, helpers)),
    );
  }
  return problems;
}

const verifyOnly = process.argv.includes('--verify-only');
const manifestOnly = process.argv.includes('--manifest-only');
const STARTED_AT = Date.now(); // 打完以后只核对这次新产出的 DMG 和 zip

const releaseConfig = loadReleaseConfig();

// --manifest-only：不打包，只按 releases/<版本>/ 里现有的文件重新生成清单（比如别的平台打完包之后汇总）
if (manifestOnly) {
  await writeManifest(releaseConfig);
  const ruleProblems = checkGitRules(releaseConfig);
  if (ruleProblems.length > 0) fail(`发布目录和配置对不上：\n${ruleProblems.join('\n')}`);
  process.exit(0);
}

// --release-dir <目录>：核对别处的产物目录（排查用，配合 --verify-only），默认是 electron-builder 的暂存目录
const releaseFlag = process.argv.indexOf('--release-dir');
const releaseDirArg = releaseFlag >= 0 ? process.argv[releaseFlag + 1] : null;
if (releaseFlag >= 0 && (!releaseDirArg || releaseDirArg.startsWith('--'))) fail('--release-dir 后面要跟一个目录');

if (!fs.existsSync(BUILDER_CLI)) fail('未找到 electron-builder，请先运行 npm ci');
if (!verifyOnly && !fs.existsSync(path.join(DIST, 'renderer', 'index.html'))) fail('未找到构建产物，请先运行 npm run build');
if (hostPlatformKey(releaseConfig) === null) {
  fail(`这台机器的系统（${process.platform}）不在 release.config.jsonc 的 platforms 里，没有对应的成果物文件夹`);
}

const arches = Object.entries(ARCH_BY_DIR)
  .filter(([dir]) => fs.existsSync(path.join(DIST, dir, 'openvnc-engine', ENGINE_NAME)))
  .map(([, arch]) => arch);
if (arches.length === 0) {
  fail('dist/ 下没有任何架构的引擎，请先运行 npm run engine:build（或 CI 的两阶段流程先汇总引擎）');
}

// 远程助手（文件剪贴板的本机桥接）要跟着应用包走：打包前先确认每个要打的架构都有
const helpers = helpersByArch(releaseConfig, arches);
const missingHelpers = [...helpers].filter(([, helper]) => helper.signature === null).map(([arch, helper]) => `${arch}（${path.relative(CODE_ROOT, helper.file)}）`);
if (missingHelpers.length > 0 && !verifyOnly) {
  fail(`dist/helper 下没有这些架构的远程助手：${missingHelpers.join('、')}。没有它，装上之后文件剪贴板用不了。请先运行 npm run helper:build`);
}

const publishFlag = process.argv.indexOf('--publish');
const publish = publishFlag >= 0 && process.argv[publishFlag + 1] ? process.argv[publishFlag + 1] : 'never';

// 输出目录用命令行覆盖（--config.<项>=<值>），electron-builder.yml 里不写死：暂存目录是这台机器上的事
const args = [
  '--config',
  CONFIG,
  `--config.directories.output=${STAGE_DIR}`,
  ...arches.map((a) => `--${a}`),
  '--publish',
  publish,
];
if (verifyOnly) {
  console.log(`[dist] 只核对不打包：架构 ${arches.join('、')}`);
} else {
  console.log(`[dist] 打包架构：${arches.join('、')}（只打有引擎的架构）；发布策略：${publish}`);
  const result = spawnSync(process.execPath, [BUILDER_CLI, ...args], { cwd: CODE_ROOT, stdio: 'inherit', env: buildEnv() });
  if (result.error) fail(result.error.message);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

// electron-builder 漏带文件时只打警告、照样退出 0。所以打完必须逐个架构核对引擎：先确认它在，再逐项比对。
const RELEASE_DIR = releaseDirArg ? path.resolve(releaseDirArg) : STAGE_DIR;
const IS_MAC = process.platform === 'darwin';
const expectedByArch = new Map();
let problems = [];
for (const arch of arches) {
  // electron-builder 的解包目录：x64 不带架构后缀（mac / win-unpacked），其余带后缀
  const unpackedDirs = arch === 'x64' ? ['win-unpacked', 'mac'] : [`win-${arch}-unpacked`, `mac-${arch}`];
  const candidates = unpackedDirs.map((dir) =>
    process.platform === 'win32'
      ? path.join(RELEASE_DIR, dir, 'resources', `engine-${arch}`, 'openvnc-engine', ENGINE_NAME)
      : path.join(RELEASE_DIR, dir, `${PRODUCT}.app`, 'Contents', 'Resources', `engine-${arch}`, 'openvnc-engine', ENGINE_NAME),
  );
  const bundled = candidates.find((p) => fs.existsSync(p));
  if (!bundled) {
    fail(`架构 ${arch} 的应用包里没有引擎（找过：${candidates.join('、')}）。这种包装上会报「侧车引擎不存在」，已按失败处理。`);
  }
  const expected = treeManifest(path.join(DIST, `engine-${arch}`, 'openvnc-engine'));
  expectedByArch.set(arch, expected);
  problems = problems.concat(manifestProblems(expected, treeManifest(path.dirname(bundled)), `${arch} 解包目录里的引擎`));
  const helper = helpers.get(arch);
  const bundledHelper = path.join(path.resolve(path.dirname(bundled), '..', '..'), 'helper', helperBinaryName(releaseConfig));
  if (helper.signature === null) problems.push(`${arch} 解包目录里没有远程助手可核对`);
  else if (fileSignature(bundledHelper) !== helper.signature) problems.push(`${arch} 解包目录里的远程助手缺失或和 dist/helper 下的不一致`);
  // 一次打两个架构时，每个包只应带自己的引擎。多带了别的架构的，安装包会白白大出一份。
  // 直接扫包里的 engine-* 目录，而不是只看这次构建过的架构：别的架构的引擎混进来同样要报
  const resourcesDir = path.resolve(path.dirname(bundled), '..', '..');
  for (const other of enginesInDir(resourcesDir)) {
    if (other !== arch) problems.push(`${arch} 解包目录里多带了 ${other} 的引擎，安装包会白白大出一份`);
  }
}
if (IS_MAC) problems = problems.concat(verifyMacArtifacts(RELEASE_DIR, expectedByArch, helpers));
if (problems.length > 0) {
  fail(
    [
      '应用包里的引擎和 dist/ 下的引擎对不上。这种包装上后后端起不来（报错在 userData/logs/main.log），已按失败处理，请重新运行 npm run dist。',
      ...problems.slice(0, 20),
      ...(problems.length > 20 ? [`…另有 ${problems.length - 20} 项`] : []),
    ].join('\n'),
  );
}
for (const arch of expectedByArch.keys()) {
  console.log(
    `[dist] 已核对 ${arch} 应用包内的引擎和远程助手（引擎 ${expectedByArch.get(arch).size} 项逐项一致，只带了自己架构的引擎${IS_MAC ? '，DMG 和 zip 里也一致' : ''}）`,
  );
}
if (verifyOnly) {
  console.log(`[dist] 核对完成：${RELEASE_DIR}`);
  process.exit(0);
}

// 核对通过才收集：有问题的包不进发布目录
const collected = collectArtifacts(releaseConfig, RELEASE_DIR);
await writeManifest(releaseConfig);
const ruleProblems = checkGitRules(releaseConfig);
if (ruleProblems.length > 0) fail(`发布目录和配置对不上：\n${ruleProblems.join('\n')}`);
console.log(`[dist] 完成：${collected.length} 个成果物已收进 ${path.relative(process.cwd(), versionDir(releaseConfig))}`);
console.log('[dist] 解包目录留在暂存目录供冒烟使用：npm run smoke -- --app');
