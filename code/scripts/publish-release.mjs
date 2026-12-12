#!/usr/bin/env node
/**
 * 发布：把 releases/<版本>/ 里的成果物作为附件传到 GitHub Release。
 *
 *   npm run release:publish                          发布配置里的当前版本
 *   npm run release:publish -- --version 0.1.0       发布别的版本
 *   npm run release:publish -- --draft               先建成草稿（只有自己看得见），在网页上确认后再公开
 *   npm run release:publish -- --yes                 不再人工确认（给自动化用；默认会列出文件并等你输入 yes）
 *
 * 这是唯一一处对外发布的动作：安装包不进 Git（超过 GitHub 单文件 100 MB 上限），
 * 发布目录里提交的只有清单；别人拿到的安装包来自这里传上去的附件，自动更新（electron-updater）也从这里下载。
 * 所以脚本不替你做决定：上传前先核对每个文件的 SHA-256 和清单一致，再列出来等你确认。
 *
 * 用到 GitHub CLI（gh）：需要已经 `gh auth login`。不会打印令牌。
 * 注意：在 GitHub 上建标签会触发 CI——本仓库的流水线已改成只能手动触发，所以这里建 Release 不会启动云端构建。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { REPO_ROOT, loadReleaseConfig } from './release-config.mjs';
import { hashFile } from './release-manifest.mjs';

const TAG = '[publish]';

function fail(message, code = 1) {
  process.stderr.write(`${TAG} 错误：${message}\n`);
  process.exit(code);
}

function valueOf(args, name) {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
}

/** 列出目录里的全部文件（相对路径），跳过 . 开头的系统文件 */
function walk(folder, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(path.join(folder, entry.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

function gh(args, { allowFailure = false } = {}) {
  const result = spawnSync('gh', args, { cwd: REPO_ROOT, encoding: 'utf8' });
  if (result.error) fail(`运行不了 gh（需要先安装并登录 GitHub CLI）：${result.error.message}`);
  if (result.status !== 0 && !allowFailure) {
    fail(`gh ${args[0]} 失败（退出码 ${result.status}）：${(result.stderr || result.stdout).trim().slice(0, 500)}`);
  }
  return result;
}

async function main() {
  const args = process.argv.slice(2);
  const config = loadReleaseConfig();
  const version = valueOf(args, '--version') ?? config.version;
  const draft = args.includes('--draft');
  const prerelease = args.includes('--prerelease');
  const assumeYes = args.includes('--yes');
  const tag = `v${version}`;
  const dir = path.join(REPO_ROOT, config.releasesDir, version);
  if (!fs.existsSync(dir)) fail(`没有这个版本的成果物目录：${path.relative(REPO_ROOT, dir)}`);

  // gh 是否可用、是否登录：只看退出码，不输出任何令牌内容
  const auth = spawnSync('gh', ['auth', 'status'], { cwd: REPO_ROOT, encoding: 'utf8' });
  if (auth.error || auth.status !== 0) fail('GitHub CLI（gh）没有登录。先运行：gh auth login');

  const manifestFile = path.join(dir, 'manifest.json');
  if (!fs.existsSync(manifestFile)) fail(`缺少 manifest.json。先运行 npm run release:manifest`);
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const expected = new Map(manifest.files.map((entry) => [entry.path, entry.sha256]));
  const all = walk(dir);
  const binaries = all.filter((rel) => !/(\.md|\.json|\.txt)$/.test(rel) && !/latest.*\.yml$/.test(rel));
  if (binaries.length === 0) {
    fail(`这个版本的目录里没有安装包（只有清单）。安装包只留在打包机上；这台机器上没有的话，需要先在对应的系统上打包。`);
  }

  // 上传前逐个核对：和清单里的 SHA-256 不一致就不发
  const mismatched = [];
  for (const rel of all) {
    if (!expected.has(rel)) continue;
    const actual = await hashFile(path.join(dir, rel));
    if (actual !== expected.get(rel)) mismatched.push(rel);
  }
  if (mismatched.length > 0) {
    fail(`这些文件和 manifest.json 里的 SHA-256 对不上，不能发布（文件被改过，或者清单过期了：npm run release:manifest 重新生成）：\n${mismatched.join('\n')}`);
  }
  const unlisted = all.filter((rel) => !expected.has(rel));
  // 顶层这几个说明 / 清单文件不登记进 manifest.json 是正常的（清单没法登记它自己），
  // 其它没登记的文件仍然要拒绝：多半是打了新包忘了重新生成清单
  const metaFiles = new Set(['README.md', 'RELEASE_NOTES.md', 'manifest.json', 'SHA256SUMS.txt']);
  const unlistedReal = unlisted.filter((rel) => !metaFiles.has(rel));
  if (unlistedReal.length > 0) {
    fail(`这些文件不在 manifest.json 里，先运行 npm run release:manifest 重新生成清单：\n${unlistedReal.join('\n')}`);
  }
  for (const rel of ['manifest.json', 'SHA256SUMS.txt']) {
    if (!fs.existsSync(path.join(dir, rel))) fail(`缺少 ${rel}`);
  }

  const totalMb = binaries.reduce((sum, rel) => sum + fs.statSync(path.join(dir, rel)).size, 0) / 1024 / 1024;
  console.log(`${TAG} 准备发布 OpenVNCForMe ${version}${draft ? '（草稿）' : ''}：${binaries.length} 个附件，共 ${totalMb.toFixed(0)} MB`);
  for (const rel of binaries) console.log(`    ${rel}`);

  const existing = gh(['release', 'view', tag, '--json', 'tagName'], { allowFailure: true });
  if (existing.status === 0) {
    fail(`GitHub 上已经有 ${tag} 这个 Release。要替换里面的文件，请在网页上操作，或先删除它再重新发布。`);
  }

  if (!assumeYes) {
    const answer = await new Promise((resolve) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.question(`${TAG} 确认发布？上传后公开可见。输入 yes 继续，其它任意内容取消：`, (text) => {
        rl.close();
        resolve(text.trim().toLowerCase());
      });
    });
    if (answer !== 'yes') {
      console.log(`${TAG} 已取消，没有上传任何东西`);
      return;
    }
  }

  const notes = path.join(dir, 'RELEASE_NOTES.md');
  // 附件：安装包等二进制 + 两份清单（下载的人好核对）。README 和发布说明本身不用挂：
  // 说明文字已经是 Release 的正文
  const uploads = [...binaries, 'manifest.json', 'SHA256SUMS.txt'];
  // 标签打在打包时记录的那个提交上，不打在当前 main 上（main 可能已经往前走了）。
  // 不能靠 gh release create 的 --target 在那个提交上建标签：提交里有 .github/workflows/ 的文件时，
  // GitHub 会拒绝没有 workflow 权限的令牌建引用。先把标签用 git（走 SSH）推上去，
  // 创建 Release 时标签已经存在，就不用带 target 了。流水线只手动触发，推标签不会引起云端构建
  if (manifest.sourceCommit) {
    const want = String(manifest.sourceCommit);
    const remote = spawnSync('git', ['ls-remote', 'origin', `refs/tags/${tag}`], { cwd: REPO_ROOT, encoding: 'utf8' });
    const remoteSha = (remote.stdout || '').trim().split(/\s+/)[0] || '';
    if (remoteSha) {
      const resolved = spawnSync('git', ['rev-parse', `${want}^{commit}`], { cwd: REPO_ROOT, encoding: 'utf8' });
      const local = resolved.status === 0 ? resolved.stdout.trim() : '';
      if (!local || !remoteSha.startsWith(local.slice(0, remoteSha.length))) {
        fail(`远端已有标签 ${tag}，但它指向 ${remoteSha.slice(0, 7)}，不是打包时的提交 ${want.slice(0, 7)}。先在网页上核对再发`);
      }
      console.log(`${TAG} 标签 ${tag} 已经在远端，指向 ${remoteSha.slice(0, 7)}`);
    } else {
      console.log(`${TAG} 在打包时的提交 ${want.slice(0, 7)} 上建标签 ${tag} 并推送…`);
      const make = spawnSync('git', ['tag', '-f', tag, want], { cwd: REPO_ROOT, encoding: 'utf8' });
      if (make.status !== 0) fail(`git tag 失败：${(make.stderr || '').trim().slice(0, 200)}`);
      let pushed = false;
      for (let attempt = 0; attempt < 5 && !pushed; attempt += 1) {
        const push = spawnSync('git', ['push', 'origin', `refs/tags/${tag}`], { cwd: REPO_ROOT, encoding: 'utf8' });
        if (push.status === 0) {
          pushed = true;
        } else {
          console.log(`${TAG}    推送失败（第 ${attempt + 1} 次）：${(push.stderr || '').trim().slice(0, 160)}`);
        }
      }
      if (!pushed) fail(`标签推不上去。先手动执行 git push origin refs/tags/${tag}，再重新发布`);
    }
  }
  const ghArgs = [
    'release',
    'create',
    tag,
    '--title',
    `OpenVNCForMe ${version}`,
    '--notes-file',
    notes,
    ...(draft ? ['--draft'] : []),
    ...(prerelease ? ['--prerelease'] : []),
    // 把清单也一起挂上：下载的人可以核对校验值
    ...uploads.map((rel) => path.join(dir, rel)),
  ];
  const result = spawnSync('gh', ghArgs, { cwd: REPO_ROOT, stdio: 'inherit' });
  if (result.error) fail(`gh 启动失败：${result.error.message}`);
  if (result.status !== 0) fail(`gh release create 失败（退出码 ${result.status}）`);
  console.log(`${TAG} 已发布 ${tag}${draft ? '（草稿）' : ''}`);
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
