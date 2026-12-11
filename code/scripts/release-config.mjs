#!/usr/bin/env node
/**
 * 版本与发布配置（release.config.jsonc）：读取、同步、校验。
 *
 *   node scripts/release-config.mjs --write          把版本同步到各处（npm run version:sync）
 *   node scripts/release-config.mjs --check          只校验，不同步；有不一致时退出码 1（npm run version:check）
 *   node scripts/release-config.mjs --print version  打印版本号（给别的脚本和 CI 用）
 *
 * release.config.jsonc 是版本号和发布规则的唯一来源。--write 会同步：
 *   - package.json、package-lock.json 的 version
 *   - shared/version.ts          界面显示的版本（替代原来写死在 shared/protocol.ts 里的常量）
 *   - backend/app/_version.py    后端报的版本（健康检查、就绪行、诊断包）
 *   - releases/<版本>/RELEASE_NOTES.md、README.md，releases/README.md
 * 生成的文件照样提交进仓库，新克隆下来不跑同步也能构建。
 *
 * 为什么构建引擎之前必须同步：后端的版本号是 PyInstaller 打包时冻结进引擎的，引擎打完再改就没用了。
 * 所以 package.json 里 engine:build、build 之前都挂了 version:sync。
 *
 * --check 还核对两件事：
 *   - .gitignore 和配置里的 trackedInGit 一致（该进 Git 的没被忽略，安装包确实被忽略）；
 *   - 会进 Git 的文件都没有超过 trackedMaxBytes（GitHub 单文件硬上限是 100 MB）。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CODE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_ROOT = path.resolve(CODE_ROOT, '..');
export const CONFIG_PATH = path.join(CODE_ROOT, 'release.config.jsonc');
const TAG = '[release]';

const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/**
 * 去掉 JSON 里的行注释和块注释再解析。字符串里的斜杠不动。
 * 只支持标准 JSON 加注释，不支持尾逗号（配置文件头上有说明）。
 * 块注释里不要再出现「星号斜杠」这个结束符本身，否则注释会提前结束。
 */
export function parseJsonc(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (text[j] === '\\') j += 2;
        else if (text[j] === '"') {
          j += 1;
          break;
        } else j += 1;
      }
      out += text.slice(i, j);
      i = j;
    } else if (ch === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i);
      i = end < 0 ? n : end;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) throw new Error(`${path.basename(CONFIG_PATH)} 里有一段 /* 注释没有闭合（字符位置 ${i}）`);
      i = end + 2;
    } else {
      out += ch;
      i += 1;
    }
  }
  return JSON.parse(out);
}

function fail(message) {
  process.stderr.write(`${TAG} 错误：${message}\n`);
  process.exit(1);
}

/** 读取并校验配置。结构不对时直接报错退出：配置错了，后面每一步都会跟着错。 */
export function loadReleaseConfig() {
  if (!fs.existsSync(CONFIG_PATH)) fail(`未找到 ${path.relative(REPO_ROOT, CONFIG_PATH)}`);
  let config;
  try {
    config = parseJsonc(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    fail(`${path.relative(REPO_ROOT, CONFIG_PATH)} 解析失败：${err instanceof Error ? err.message : String(err)}`);
  }
  if (typeof config !== 'object' || config === null || Array.isArray(config)) fail('配置内容必须是一个对象');
  if (typeof config.version !== 'string' || !SEMVER.test(config.version)) {
    fail(`version 必须是「主.次.修订」的语义化版本号，现在是：${JSON.stringify(config.version)}`);
  }
  if (typeof config.releasesDir !== 'string' || !config.releasesDir) fail('releasesDir 必须是非空的相对路径');
  if (path.isAbsolute(config.releasesDir)) fail('releasesDir 必须相对仓库根目录，不能写绝对路径');
  if (!Array.isArray(config.trackedInGit) || config.trackedInGit.length === 0) fail('trackedInGit 必须是非空数组');
  if (!Number.isInteger(config.trackedMaxBytes) || config.trackedMaxBytes <= 0) fail('trackedMaxBytes 必须是正整数（字节）');
  const platforms = config.platforms;
  if (typeof platforms !== 'object' || platforms === null || Array.isArray(platforms)) fail('platforms 必须是对象');
  for (const [key, value] of Object.entries(platforms)) {
    if (!/^[a-z0-9-]+$/.test(key)) fail(`platforms 的键是文件夹名，只能用小写字母、数字和连字符：${key}`);
    if (typeof value !== 'object' || value === null || typeof value.label !== 'string') fail(`platforms.${key}.label 必须是字符串`);
  }
  const notes = config.releaseNotes;
  if (typeof notes !== 'object' || notes === null || Array.isArray(notes)) fail('releaseNotes 必须是对象');
  if (typeof notes.summary !== 'string') fail('releaseNotes.summary 必须是字符串');
  for (const key of ['changes', 'knownIssues', 'unverified', 'manualChecks']) {
    if (!Array.isArray(notes[key]) || notes[key].some((item) => typeof item !== 'string')) fail(`releaseNotes.${key} 必须是字符串数组`);
  }
  const helper = config.helper;
  if (typeof helper !== 'object' || helper === null) fail('helper 必须是对象');
  if (typeof helper.binary !== 'string' || !helper.binary) fail('helper.binary 必须是非空字符串');
  if (!Array.isArray(helper.targets) || helper.targets.length === 0) fail('helper.targets 必须是非空数组');
  const helperDirs = new Set();
  for (const target of helper.targets) {
    if (typeof target?.os !== 'string' || typeof target?.arch !== 'string') fail('helper.targets 里每一项都要有 os 和 arch');
    if (typeof target.dir !== 'string' || typeof target.label !== 'string' || !target.label) fail('helper.targets 里每一项都要有 dir 和 label');
    // dir 必须正好是 electron-builder 的 ${os}-${arch}：extraResources 靠它找到当前架构的助手
    const expectedDir = helperDirName(target.os, target.arch);
    if (target.dir !== expectedDir) {
      fail(`helper.targets 里 ${target.os}/${target.arch} 的 dir 应该是 ${expectedDir}（和 electron-builder 的 \${os}-\${arch} 对得上），现在是 ${target.dir}`);
    }
    if (helperDirs.has(target.dir)) fail(`helper.targets 里目录 ${target.dir} 重复了`);
    helperDirs.add(target.dir);
  }
  return config;
}

/** 某个版本的成果物目录：releases/<版本>/ */
export function versionDir(config) {
  return path.join(REPO_ROOT, config.releasesDir, config.version);
}

/** 当前这台机器对应的平台键：macOS 打包机 → macos，Windows 打包机 → windows；别的系统 → null */
export function hostPlatformKey(config) {
  return Object.keys(config.platforms).find((key) => config.platforms[key].host === process.platform) ?? null;
}

/**
 * 助手在 code/dist/helper 下的目录名，例如 mac-arm64、win-x64。
 * 用的是 electron-builder 的叫法：它的 extraResources 按 `${os}-${arch}` 找当前架构的助手。
 * 入参用 Go 的叫法（darwin / windows，amd64 / arm64）；不认识的组合返回 null
 */
export function helperDirName(os, arch) {
  const osName = os === 'darwin' ? 'mac' : os === 'windows' ? 'win' : null;
  const archName = arch === 'amd64' ? 'x64' : arch === 'arm64' ? 'arm64' : null;
  return osName && archName ? `${osName}-${archName}` : null;
}

/** 助手可执行文件名：Windows 上带 .exe */
export function helperBinaryName(config, os = process.platform) {
  return os === 'win32' ? `${config.helper.binary}.exe` : config.helper.binary;
}

function renderReleaseNotes(config) {
  const notes = config.releaseNotes;
  const list = (items) => (items.length === 0 ? '无' : items.map((item) => `- ${item}`).join('\n'));
  return [
    `# OpenVNCForMe ${config.version}${config.codename ? `「${config.codename}」` : ''}`,
    '',
    notes.summary,
    '',
    '## 变化',
    '',
    list(notes.changes),
    '',
    '## 已知问题',
    '',
    list(notes.knownIssues),
    '',
    '## 未验证',
    '',
    list(notes.unverified),
    '',
    '## 需要人工确认',
    '',
    list(notes.manualChecks),
    '',
    '---',
    '',
    '各平台的文件清单和 SHA-256 见同目录的 `manifest.json`、`SHA256SUMS.txt`。',
    '本文件由 `code/release.config.jsonc` 生成（`npm run version:sync`），不要手改。',
    '',
  ].join('\n');
}

function renderReadme(config) {
  const rows = Object.entries(config.platforms).map(([key, value]) => `| \`${key}/\` | ${value.label} 的成果物 |`);
  const tracked = config.trackedInGit.map((pattern) => `\`${pattern}\``).join('、');
  return [
    `# OpenVNCForMe ${config.version} 的成果物`,
    '',
    '这个文件夹里放着同一个版本、所有平台的成果物。',
    '',
    '| 位置 | 内容 |',
    '| --- | --- |',
    ...rows,
    '| `manifest.json` | 每个文件的大小、SHA-256、适用平台和架构 |',
    '| `SHA256SUMS.txt` | 校验值：`shasum -a 256 -c SHA256SUMS.txt` |',
    '| `RELEASE_NOTES.md` | 这个版本的变化、已知问题、未验证的部分 |',
    '',
    '## 哪些文件在 Git 里',
    '',
    `只有下面这些进 Git：${tracked}。`,
    '',
    '安装包（dmg / exe / zip）都超过了 GitHub 单文件 100 MB 的上限，只留在打包机的这个文件夹里，发布时作为附件传到 GitHub Releases。',
    '所以新克隆下来的仓库里没有安装包。要用的话从 GitHub Releases 下载，或者在对应的系统上重新打包（`npm run dist`）。',
    '',
    '本文件由 `code/release.config.jsonc` 生成（`npm run version:sync`），不要手改。',
    '',
  ].join('\n');
}

function renderReleasesReadme(config) {
  const maxMb = Math.round(config.trackedMaxBytes / 1024 / 1024);
  return [
    '# releases/',
    '',
    '每个版本一个文件夹，文件夹名就是版本号；同一个版本所有平台的成果物都放在这一个文件夹里。',
    '',
    '```',
    `${config.releasesDir}/`,
    '├── README.md            ← 本文件',
    '└── <版本>/',
    '    ├── README.md',
    '    ├── RELEASE_NOTES.md',
    '    ├── manifest.json',
    '    ├── SHA256SUMS.txt',
    ...Object.keys(config.platforms).map((key) => `    └── ${key}/`),
    '```',
    '',
    '## 规则',
    '',
    '1. 版本号只在 `code/release.config.jsonc` 里改，其余位置由 `npm run version:sync` 同步。',
    '2. `npm run dist` 在哪种系统上跑，成果物就收进那个平台的文件夹；打包完自动重新生成 `manifest.json` 和 `SHA256SUMS.txt`。',
    `3. 安装包不进 Git（GitHub 单文件上限 100 MB），只提交清单类文件；单个文件超过 ${maxMb} MB 的也不会被提交。`,
    '4. 发布：`npm run release:publish -- --version <版本>` 把整个版本文件夹作为附件传到 GitHub Release。',
    '',
    '本文件由 `code/release.config.jsonc` 生成（`npm run version:sync`），不要手改。',
    '',
  ].join('\n');
}

/** JSON 改一项后原样写回：保持两格缩进，原来结尾有没有换行也保持不变 */
function renderJsonPreserving(text, mutate) {
  const value = JSON.parse(text);
  mutate(value);
  const body = JSON.stringify(value, null, 2);
  return text.endsWith('\n') ? `${body}\n` : body;
}

/** 所有由配置生成的文件：绝对路径 → 应有的内容 */
export function generatedFiles(config) {
  const files = new Map();
  const packagePath = path.join(CODE_ROOT, 'package.json');
  const lockPath = path.join(CODE_ROOT, 'package-lock.json');
  if (!fs.existsSync(packagePath)) fail('未找到 code/package.json');
  files.set(
    packagePath,
    renderJsonPreserving(fs.readFileSync(packagePath, 'utf8'), (pkg) => {
      pkg.version = config.version;
    }),
  );
  if (fs.existsSync(lockPath)) {
    files.set(
      lockPath,
      renderJsonPreserving(fs.readFileSync(lockPath, 'utf8'), (lock) => {
        lock.version = config.version;
        if (lock.packages && typeof lock.packages === 'object' && lock.packages['']) lock.packages[''].version = config.version;
      }),
    );
  }
  files.set(
    path.join(CODE_ROOT, 'shared', 'version.ts'),
    [
      '// 由 scripts/release-config.mjs 根据 release.config.jsonc 生成，不要手改。',
      '// 要改版本号：改 release.config.jsonc，再运行 npm run version:sync。',
      `export const APP_VERSION = '${config.version}';`,
      '',
    ].join('\n'),
  );
  files.set(
    path.join(CODE_ROOT, 'backend', 'app', '_version.py'),
    [
      '"""由 scripts/release-config.mjs 根据 release.config.jsonc 生成，不要手改。',
      '',
      '要改版本号：改 release.config.jsonc，再运行 npm run version:sync。',
      '"""',
      '',
      `VERSION = "${config.version}"`,
      '',
    ].join('\n'),
  );
  files.set(path.join(versionDir(config), 'RELEASE_NOTES.md'), renderReleaseNotes(config));
  files.set(path.join(versionDir(config), 'README.md'), renderReadme(config));
  files.set(path.join(REPO_ROOT, config.releasesDir, 'README.md'), renderReleasesReadme(config));
  return files;
}

function writeFiles(config) {
  let changed = 0;
  for (const [file, content] of generatedFiles(config)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) continue;
    fs.writeFileSync(file, content, 'utf8');
    changed += 1;
    console.log(`${TAG} 已同步 ${path.relative(REPO_ROOT, file)}`);
  }
  console.log(changed === 0 ? `${TAG} 版本 ${config.version}：各处已一致，没有改动` : `${TAG} 版本 ${config.version}：已同步 ${changed} 个文件`);
}

function checkFiles(config) {
  const problems = [];
  for (const [file, content] of generatedFiles(config)) {
    const label = path.relative(REPO_ROOT, file);
    if (!fs.existsSync(file)) problems.push(`${label} 不存在`);
    else if (fs.readFileSync(file, 'utf8') !== content) problems.push(`${label} 和配置不一致`);
  }
  return problems;
}

/** 在仓库根目录问 git：这个路径会不会被忽略。没有 git 可用时返回 null */
function isIgnored(relPath) {
  const result = spawnSync('git', ['check-ignore', '-q', '--', relPath], { cwd: REPO_ROOT });
  if (result.error || result.status === null) return null;
  return result.status === 0;
}

/**
 * trackedInGit 里的写法换成一个具体路径，拿去问 git。
 * 通配符换成像样的名字：* → macos，latest*.yml → latest-mac.yml，helper/*.zip → helper/<助手名>.zip
 */
function samplePathFor(config, relDir, pattern) {
  const parts = pattern.split('/').map((segment) => {
    if (segment === '*') return 'macos';
    if (segment === 'latest*.yml') return 'latest-mac.yml';
    return segment.replace(/\*/g, `${config.helper.name}-${config.version}-windows-x64`);
  });
  return `${relDir}/${parts.join('/')}`;
}

/**
 * 核对 .gitignore 和 trackedInGit 一致，以及会进 Git 的文件都不超过大小上限。
 * 用 git 自己的判定（git check-ignore），不靠人读规则。
 */
export function checkGitRules(config) {
  const problems = [];
  const dir = versionDir(config);
  const relDir = path.relative(REPO_ROOT, dir).split(path.sep).join('/');
  const tracked = config.trackedInGit.map((pattern) => samplePathFor(config, relDir, pattern)).concat([`${config.releasesDir}/README.md`]);
  const binaries = [
    `macos/OpenVNCForMe-${config.version}-arm64-mac.dmg`,
    `macos/OpenVNCForMe-${config.version}-arm64-mac.zip`,
    `macos/OpenVNCForMe-${config.version}-arm64-mac.dmg.blockmap`,
    `windows/OpenVNCForMe-Setup-${config.version}-x64.exe`,
    `windows/OpenVNCForMe-Setup-${config.version}-x64.exe.blockmap`,
    `windows/OpenVNCForMe-${config.version}-x64.exe`,
  ].map((name) => `${relDir}/${name}`);

  const ask = (sample, problem) => {
    const ignored = isIgnored(sample);
    if (ignored === null) return false;
    if (ignored !== problem.shouldBeIgnored) problems.push(problem.message(ignored));
    return true;
  };
  let gitAvailable = true;
  for (const sample of tracked) {
    gitAvailable = ask(sample, {
      shouldBeIgnored: false,
      message: () => `按 .gitignore，「${sample}」会被忽略，但配置里它应该进 Git`,
    });
    if (!gitAvailable) break;
  }
  if (gitAvailable) {
    for (const sample of binaries) {
      gitAvailable = ask(sample, {
        shouldBeIgnored: true,
        message: () => `按 .gitignore，「${sample}」不会被忽略；安装包不能进 Git（GitHub 单文件上限 100 MB）`,
      });
      if (!gitAvailable) break;
    }
  }
  if (!gitAvailable) {
    console.log(`${TAG} 提示：这里用不了 git，跳过 .gitignore 的核对`);
    return problems;
  }

  // 实际会进 Git 的文件：没被忽略的都算。逐个看大小。
  const walk = (folder) => {
    if (!fs.existsSync(folder)) return;
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const rel = path.relative(REPO_ROOT, full);
      const size = fs.statSync(full).size;
      if (isIgnored(rel) === false && size > config.trackedMaxBytes) {
        problems.push(`${rel.split(path.sep).join('/')} 有 ${(size / 1024 / 1024).toFixed(1)} MB，超过进 Git 的上限`);
      }
    }
  };
  walk(dir);
  return problems;
}

function runCheck(config) {
  const problems = [...checkFiles(config), ...checkGitRules(config)];
  if (problems.length > 0) {
    process.stderr.write(`${TAG} 版本配置不一致：\n${problems.map((problem) => `  - ${problem}`).join('\n')}\n`);
    process.stderr.write(`${TAG} 先运行 npm run version:sync\n`);
    process.exit(1);
  }
  console.log(`${TAG} 版本 ${config.version}：各处一致，.gitignore 与配置相符`);
}

function main() {
  const args = process.argv.slice(2);
  const config = loadReleaseConfig();
  const printAt = args.indexOf('--print');
  if (printAt >= 0) {
    const key = args[printAt + 1];
    if (key === 'version') process.stdout.write(`${config.version}\n`);
    else if (key === 'releasesDir') process.stdout.write(`${config.releasesDir}\n`);
    else fail('--print 后面只支持 version 或 releasesDir');
    return;
  }
  if (args.includes('--write')) {
    writeFiles(config);
    return;
  }
  if (args.includes('--check') || args.length === 0) {
    runCheck(config);
    return;
  }
  fail(`不认识的参数：${args.join(' ')}（支持 --write、--check、--print version）`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
