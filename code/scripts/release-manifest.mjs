/**
 * 发布目录（releases/<版本>/）的收集与清单。
 *
 * 目录约定（规则和说明的唯一来源是 code/release.config.jsonc）：
 *   releases/<版本>/
 *     README.md  RELEASE_NOTES.md     说明（由 release-config.mjs 生成）
 *     manifest.json  SHA256SUMS.txt   本模块生成：每个文件的大小、SHA-256、平台和架构
 *     macos/ windows/                 npm run dist 在哪种系统上跑，就把那边的安装包收进来
 *     helper/                         远程助手的 zip（scripts/build-helper.mjs 直接写到这里）
 *
 * 安装包只留在打包机的硬盘上（不进 Git，见 .gitignore），发布时用 scripts/publish-release.mjs 传到 GitHub Releases。
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, hostPlatformKey, versionDir } from './release-config.mjs';

const TAG = '[release]';

/** 只有 * 通配符的简单匹配：*.dmg、latest*.yml */
function globToRegExp(glob) {
  return new RegExp(`^${glob.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
}

function fail(message) {
  process.stderr.write(`${TAG} 错误：${message}\n`);
  process.exit(1);
}

export async function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 当前源码所在的提交：清单里记下，出了问题能对上是哪一份代码打出来的。拿不到（不在 Git 仓库里）记 null */
function sourceCommit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/**
 * 把 electron-builder 暂存目录（code/dist/stage）里的成果物收进 releases/<版本>/<当前系统的平台>/。
 * 解包目录（mac/、win-unpacked/ 等）不算成果物：留在暂存目录里给冒烟用。
 */
export function collectArtifacts(config, stageDir) {
  const platformKey = hostPlatformKey(config);
  if (!platformKey) fail(`这台机器的系统（${process.platform}）不在配置的 platforms 里，不知道成果物该收进哪个文件夹`);
  if (!fs.existsSync(stageDir)) fail(`暂存目录不存在：${stageDir}`);
  const matchers = config.deliverables.map(globToRegExp);
  // 只收这一次版本的：暂存目录里可能还留着上一个版本打出来的包，不能跟着混进新版本的目录
  const versionTag = [`-${config.version}-`, `-${config.version}.`];
  const isThisVersion = (name) => /^latest/.test(name) || versionTag.some((tag) => name.includes(tag));
  const names = fs
    .readdirSync(stageDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && matchers.some((re) => re.test(entry.name)) && isThisVersion(entry.name))
    .map((entry) => entry.name)
    .sort();
  if (names.length === 0) fail(`暂存目录里没有成果物（按 ${config.deliverables.join('、')} 找过）：${stageDir}`);
  const target = path.join(versionDir(config), platformKey);
  fs.mkdirSync(target, { recursive: true });
  for (const name of names) {
    const from = path.join(stageDir, name);
    const to = path.join(target, name);
    // 内容一样就不重写：保留原来的修改时间，清单里的 builtAt 才不会每次打包都变
    if (fs.existsSync(to) && fs.statSync(to).size === fs.statSync(from).size && fs.statSync(to).mtimeMs === fs.statSync(from).mtimeMs) continue;
    fs.copyFileSync(from, to);
    fs.utimesSync(to, fs.statSync(from).atime, fs.statSync(from).mtime);
  }
  console.log(`${TAG} 已收集 ${names.length} 个成果物 → ${path.relative(process.cwd(), target)}`);
  return names;
}

/** 文件名 → 架构。二合一的 Windows 包名字里不带架构，记为 universal；认不出返回 null */
export function archFromDeliverable(name) {
  if (/(^|[.\-_])arm64([.\-_]|$)/.test(name)) return 'arm64';
  if (/(^|[.\-_])x64([.\-_]|$)/.test(name)) return 'x64';
  if (/^OpenVNCForMe-(Setup-)?[\d.]+\.exe$/.test(name)) return 'universal';
  return null;
}

/** 文件名 → 种类（给看清单的人用的） */
export function kindFromDeliverable(name) {
  if (/\.dmg$/.test(name) || /^OpenVNCForMe-Setup-/.test(name)) return 'installer';
  if (/-mac\.zip$/.test(name)) return 'update';
  if (/^OpenVNCForMe-[\d.]+(-\w+)?\.exe$/.test(name)) return 'portable';
  if (/^latest.*\.yml$/.test(name)) return 'update-meta';
  if (/\.blockmap$/.test(name)) return 'update-meta';
  if (/^OpenVNCForMe-Helper-.*\.zip$/.test(name)) return 'helper';
  return 'other';
}

/** 扫描 releases/<版本>/ 下各平台文件夹里的全部文件 */
export function listArtifacts(config, version = config.version) {
  const root = path.join(REPO_ROOT, config.releasesDir, version);
  const files = [];
  for (const key of Object.keys(config.platforms)) {
    const folder = path.join(root, key);
    if (!fs.existsSync(folder)) continue;
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (entry.isFile()) files.push({ platform: key, rel: `${key}/${entry.name}`, file: path.join(folder, entry.name) });
    }
  }
  return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

/**
 * 重新生成 manifest.json 和 SHA256SUMS.txt（按硬盘上实际有的文件）。
 * `builtAt` 取文件的修改时间（UTC）。清单是给人和脚本核对的，内容只取决于文件本身。
 * version 默认是配置里的当前版本；给旧版本补清单时可以指定。
 */
export async function writeManifest(config, { log = true, version = config.version, sourceCommit: commit = sourceCommit() } = {}) {
  const root = path.join(REPO_ROOT, config.releasesDir, version);
  const files = listArtifacts(config, version);
  const entries = [];
  for (const item of files) {
    const stat = fs.statSync(item.file);
    entries.push({
      path: item.rel,
      platform: item.platform,
      arch: archFromDeliverable(path.basename(item.rel)),
      kind: kindFromDeliverable(path.basename(item.rel)),
      size: stat.size,
      sha256: await hashFile(item.file),
      builtAt: stat.mtime.toISOString(),
    });
  }
  const byPlatform = {};
  for (const entry of entries) byPlatform[entry.platform] = (byPlatform[entry.platform] ?? 0) + 1;
  const manifest = {
    name: 'OpenVNCForMe',
    version,
    sourceCommit: commit,
    platforms: Object.fromEntries(Object.entries(config.platforms).map(([key, value]) => [key, value.label])),
    counts: byPlatform,
    files: entries,
  };
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(
    path.join(root, 'SHA256SUMS.txt'),
    entries.map((entry) => `${entry.sha256}  ${entry.path}`).join('\n') + (entries.length ? '\n' : ''),
    'utf8',
  );
  if (log) {
    const totalMb = entries.reduce((sum, entry) => sum + entry.size, 0) / 1024 / 1024;
    console.log(
      `${TAG} 清单已更新：${entries.length} 个文件，共 ${totalMb.toFixed(0)} MB（${Object.entries(byPlatform)
        .map(([key, count]) => `${key} ${count}`)
        .join('、') || '还没有任何成果物'}）→ ${path.relative(process.cwd(), root)}`,
    );
  }
  return manifest;
}
