/** 备份：导出（JSON / CSV / 加密）经系统保存对话框落盘；导入（加密备份往返、GBK CSV、.vnc、Remmina） */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { api, closeDialog, connectionInput, reloadConnections, waitDialogClosed, waitMessage } from '../helpers.mjs';

/** 加密备份往返用例之间传递文件路径 */
let encryptedBackup = '';

export const title = '备份与导入';

const BACKUP_PASSWORD = 'backup-pass-1';

function emptySaveDir(t) {
  fs.rmSync(t.env.saveDir, { recursive: true, force: true });
  fs.mkdirSync(t.env.saveDir, { recursive: true });
}

/** 保存目录里唯一的文件：等它写完（大小不再变化）再返回 */
async function onlySavedFile(t) {
  const deadline = Date.now() + 5000;
  let last = -1;
  let stable = 0;
  while (Date.now() < deadline) {
    const names = fs.readdirSync(t.env.saveDir);
    if (names.length > 1) throw new Error(`保存目录里应当只有 1 个文件，实际：${names.join(', ')}`);
    if (names.length === 1) {
      const size = fs.statSync(path.join(t.env.saveDir, names[0])).size;
      stable = size === last ? stable + 1 : 0;
      last = size;
      if (stable >= 2 && size > 0) return path.join(t.env.saveDir, names[0]);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('保存目录里 5 秒内没有出现文件');
}

/** 打开导出弹窗，选格式，导出；返回落盘的文件路径 */
async function exportBackup(t, formatText, { password = '', scopeText = '', cancel = false } = {}) {
  const { app } = t;
  emptySaveDir(t);
  // 让被替换掉的「保存」对话框直接返回「取消」
  await t.main.eval(`globalThis.__e2e.cancelSave = ${cancel}`);
  await app.click('.toolbar button', { text: '导出', exact: true });
  await app.waitFor(() => window.__e2eDialogText().includes('导出连接'), { label: '导出弹窗' });
  await app.click('.el-dialog .el-radio', { text: formatText });
  if (scopeText) await app.click('.el-dialog .el-radio', { text: scopeText });
  if (password) await app.type('.el-dialog input[placeholder="备份文件加密口令"]', password);
  await app.click('.el-dialog button', { text: '导出并保存', exact: true });
  await waitMessage(app, cancel ? '已取消保存' : '导出完成');
  if (!cancel) {
    await app.waitFor(() => window.__e2eDialogText().length === 0, { label: '导出弹窗关闭' });
    return await onlySavedFile(t);
  }
  await closeDialog(app);
  await t.main.eval('globalThis.__e2e.cancelSave = false');
  return null;
}

/** 走导入向导：选择文件 → 下一步 → （选项）→ 开始导入；返回结果弹窗里的统计文字 */
async function importFile(t, file, { password = '', policy = '', group = '', keepOpen = false } = {}) {
  const { app } = t;
  await t.main.nextOpen(file);
  await app.click('.toolbar button', { text: '导入', exact: true });
  await app.waitFor(() => window.__e2eDialogText().includes('导入连接'), { label: '导入弹窗' });
  await app.click('.el-dialog button', { text: '选择备份文件', exact: true });
  await app.waitFor((name) => window.__e2eDialogText().includes(name), { label: '文件名回显' }, path.basename(file));
  await app.click('.el-dialog button', { text: '下一步', exact: true });
  if (group) await pickInDialog(app, group);
  if (policy) await app.click('.el-dialog .el-radio', { text: policy });
  if (password) await app.type('.el-dialog input[placeholder^="导出这个 .ovnc"]', password);
  await app.click('.el-dialog button', { text: '开始导入', exact: true });
  if (keepOpen) return null;
  await app.waitFor(() => window.__e2eDialogText().includes('导入完成'), { timeout: 15000, label: '导入完成' });
  const text = await app.text('.el-dialog');
  await app.click('.el-dialog button', { text: '完成', exact: true });
  await app.waitFor(() => window.__e2eDialogText().length === 0, { label: '导入弹窗关闭' });
  return text;
}

async function pickInDialog(app, optionText) {
  await app.click('.el-dialog .el-select__wrapper');
  await app.click('.el-select-dropdown__item', { text: optionText, exact: true });
}

async function deleteEveryConnection(t) {
  for (const conn of (await t.app.state('connections')).connections) {
    await api(t, 'DELETE', `/api/connections/${conn.id}`);
  }
  await reloadConnections(t.app);
}

export async function run(t) {
  const { app } = t;
  const files = t.env.filesDir;
  const python = path.join(process.cwd(), 'backend', '.venv', 'bin', 'python');
  const namesBefore = (await app.state('connections')).connections.map((c) => c.name).sort();

  await t.test('导出 JSON：经系统保存对话框落盘，内容不含密码', async () => {
    const file = await exportBackup(t, 'JSON');
    t.expect(file.endsWith('.json'), `扩展名：${file}`);
    const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
    t.equal(payload.app, 'OpenVNCForMe', '应用标识');
    t.equal(JSON.stringify(payload.connections.map((c) => c.name).sort()), JSON.stringify(namesBefore), '连接清单');
    t.expect(Array.isArray(payload.groups), '分组清单');
    t.expect(!/password/i.test(fs.readFileSync(file, 'utf8')), '导出文件里出现了 password 字样');
    const saves = await t.main.dialogLog();
    t.equal(saves.saves.length, 1, '弹出保存对话框的次数');
    t.expect(saves.saves[0].defaultPath.startsWith('OpenVNCForMe-backup-'), `默认文件名：${saves.saves[0].defaultPath}`);
    return path.basename(file);
  });

  await t.test('导出 CSV：带 BOM 的 UTF-8，中文表头', async () => {
    const file = await exportBackup(t, 'CSV');
    const raw = fs.readFileSync(file);
    t.expect(raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), '缺少 UTF-8 BOM（Excel 直接打开会乱码）');
    const lines = raw.subarray(3).toString('utf8').split('\n');
    t.expect(lines[0].startsWith('名称,主机,端口'), `表头：${lines[0].slice(0, 40)}`);
    t.equal(lines.filter((line) => line.trim()).length, namesBefore.length + 1, '数据行数');
    return `${namesBefore.length} 行`;
  });

  await t.test('导出加密备份 .ovnc：取消保存不产生文件；仅收藏范围', async () => {
    const cancelled = await exportBackup(t, '.ovnc 加密备份', { password: BACKUP_PASSWORD, cancel: true });
    t.equal(cancelled, null, '取消时不应有文件');
    t.equal(fs.readdirSync(t.env.saveDir).length, 0, '取消保存后目录应为空');
    const file = await exportBackup(t, '.ovnc 加密备份', { password: BACKUP_PASSWORD, scopeText: '仅收藏' });
    const raw = fs.readFileSync(file);
    t.expect(file.endsWith('.ovnc'), `扩展名：${file}`);
    t.equal(raw.subarray(0, 5).toString('latin1'), 'OVNC1', '文件魔数');
    t.expect(!raw.includes(Buffer.from('华东核心业务主机')), '加密备份里不应出现明文');
    t.expect(raw.length > 40, '文件过短');
    encryptedBackup = file;
    return `${raw.length} 字节`;
  });

  await t.test('导入加密备份：口令错被拒绝；口令对则原样恢复', async () => {
    const { app } = t;
    const file = encryptedBackup;
    t.expect(!!file, '上一项没有产出加密备份');
    await deleteEveryConnection(t);
    t.equal((await app.state('connections')).connections.length, 0, '清空后不应有连接');

    // 口令错：留在当前步骤并提示
    await t.main.nextOpen(file);
    await app.click('.toolbar button', { text: '导入', exact: true });
    await app.click('.el-dialog button', { text: '选择备份文件', exact: true });
    await app.click('.el-dialog button', { text: '下一步', exact: true });
    await app.type('.el-dialog input[placeholder^="导出这个 .ovnc"]', 'wrong-pass');
    await app.click('.el-dialog button', { text: '开始导入', exact: true });
    await waitMessage(app, '口令不正确');
    t.expect(await app.eval(() => window.__e2eDialogText().length > 0), '失败后弹窗不应关闭');
    t.expect((await app.text('.el-dialog')).includes('上传导入'), '失败后应停留在「上传导入」这一步');
    await closeDialog(app);

    const text = await importFile(t, file, { password: BACKUP_PASSWORD });
    const match = /导入 (\d+) · 跳过 (\d+) · 失败 (\d+)/.exec(text);
    t.expect(!!match, `结果里没有统计：${text.slice(0, 120)}`);
    t.equal(match[3], '0', '失败数');
    // 这份备份导出时选的是「仅收藏」，所以只恢复了收藏的那一台
    t.equal(match[1], '1', '导入数（备份范围是仅收藏）');
    const names = (await app.state('connections')).connections.map((c) => c.name).sort();
    t.equal(JSON.stringify(names), JSON.stringify(['华东核心业务主机-01']), '恢复后的连接清单');
    // 密码不在备份里：恢复出来的连接没有密码是预期行为，但其余字段要回来
    const main = (await app.state('connections')).connections.find((c) => c.name === '华东核心业务主机-01');
    t.equal(main.encoding, 'tight', '首选编码');
    t.equal(main.os, 'pi', '系统');
    t.equal(main.favorite, true, '收藏');
    return `恢复 ${match[1]} 条`;
  });

  await t.test('导入 CSV：Excel 导出的 GBK 编码与 UTF-8 都不乱码', async () => {
    const gbk = path.join(files, 'hosts-gbk.csv');
    execFileSync(python, [
      '-c',
      'import sys; open(sys.argv[1], "wb").write("名称,主机,端口,备注,收藏\\r\\n华东机房-GBK,10.1.2.3,5901,Excel 导出的 GBK 文件,是\\r\\n".encode("gbk"))',
      gbk,
    ]);
    const utf8 = path.join(files, 'hosts-utf8.csv');
    fs.writeFileSync(utf8, '\ufeff名称,主机,端口\n华南机房-UTF8,10.1.2.4,5902\n');
    for (const [file, expectedName, expectedHost] of [
      [gbk, '华东机房-GBK', '10.1.2.3'],
      [utf8, '华南机房-UTF8', '10.1.2.4'],
    ]) {
      const text = await importFile(t, file);
      t.expect(text.includes('导入 1 · 跳过 0 · 失败 0'), `${path.basename(file)}：${text.slice(0, 100)}`);
      const conn = (await app.state('connections')).connections.find((c) => c.host === expectedHost);
      t.expect(!!conn, `${expectedHost} 没有导入`);
      t.equal(conn.name, expectedName, `${path.basename(file)} 的名称`);
    }
    const gbkRow = (await app.state('connections')).connections.find((c) => c.host === '10.1.2.3');
    t.equal(gbkRow.note, 'Excel 导出的 GBK 文件', 'GBK 备注不能乱码');
    t.equal(gbkRow.favorite, true, '「是」识别为收藏');
    return 'GBK / UTF-8 各 1 条';
  });

  await t.test('导入外部软件配置：.vnc 与 Remmina', async () => {
    const vnc = path.join(files, 'bookmarks.vnc');
    fs.writeFileSync(vnc, '[Bookmarks]\nName=机房跳板\nServer=10.2.2.2:5905\n\n[Bookmarks]\nName=机房备份\nServer=10.2.2.3\n');
    const remmina = path.join(files, 'office-pc.remmina');
    fs.writeFileSync(remmina, '[remmina]\nname=办公室电脑\nserver=10.2.2.4:5900\nprotocol=vnc\n');
    const first = await importFile(t, vnc);
    t.expect(first.includes('导入 2 · 跳过 0 · 失败 0'), `导入 .vnc：${first.slice(0, 100)}`);
    const second = await importFile(t, remmina);
    t.expect(second.includes('导入 1 · 跳过 0 · 失败 0'), `导入 .remmina：${second.slice(0, 100)}`);
    const connections = (await app.state('connections')).connections;
    const jump = connections.find((c) => c.host === '10.2.2.2');
    t.equal(Number(jump?.port), 5905, '.vnc 里的端口');
    t.equal(jump?.name, '机房跳板', '.vnc 里的名称');
    t.equal(connections.find((c) => c.host === '10.2.2.4')?.name, '办公室电脑', 'Remmina 里的名称');
    return '.vnc 2 条、Remmina 1 条';
  });

  await t.test('重复策略：跳过 / 覆盖，以及导入到指定分组', async () => {
    // 先把「华东机房-GBK」的备注改掉，再用同一份文件覆盖导入，备注应被还原
    const conn = (await app.state('connections')).connections.find((c) => c.host === '10.1.2.3');
    await api(t, 'PUT', `/api/connections/${conn.id}`, { ...connectionInput(conn), note: '被改过的备注' });
    await reloadConnections(app);
    const gbk = path.join(files, 'hosts-gbk.csv');
    // 跳过同名主机：备注保持「被改过的」
    const skipped = await importFile(t, gbk, { policy: '跳过同名主机' });
    t.expect(skipped.includes('跳过 1'), `跳过策略：${skipped.slice(0, 100)}`);
    t.equal((await app.state('connections')).connections.find((c) => c.host === '10.1.2.3').note, '被改过的备注', '跳过时不应改动已有连接');
    // 覆盖更新：备注还原成文件里的
    const group = (await app.state('connections')).groups.find((g) => g.name === '华东机房-新');
    t.expect(!!group, '缺少「华东机房-新」分组');
    const overwritten = await importFile(t, gbk, { policy: '覆盖更新', group: '华东机房-新' });
    t.expect(overwritten.includes('导入 1'), `覆盖策略：${overwritten.slice(0, 100)}`);
    const after = (await app.state('connections')).connections.find((c) => c.host === '10.1.2.3');
    t.equal(after.note, 'Excel 导出的 GBK 文件', '覆盖后备注还原');
    t.equal(after.groupId, group.id, '导入到指定分组');
    t.equal((await app.state('connections')).connections.filter((c) => c.host === '10.1.2.3').length, 1, '不应产生重复连接');
    return '跳过 / 覆盖 / 指定分组';
  });

  await t.test('导入损坏的 .ovnc 与无法识别的文件：给出明确错误', async () => {
    const broken = path.join(files, 'broken.ovnc');
    fs.writeFileSync(broken, 'OVNC1\u0001' + Buffer.alloc(80, 7).toString('latin1'));
    await t.main.nextOpen(broken);
    await app.click('.toolbar button', { text: '导入', exact: true });
    await app.click('.el-dialog button', { text: '选择备份文件', exact: true });
    await app.click('.el-dialog button', { text: '下一步', exact: true });
    await app.type('.el-dialog input[placeholder^="导出这个 .ovnc"]', 'whatever-pass');
    await app.click('.el-dialog button', { text: '开始导入', exact: true });
    await waitMessage(app, '口令不正确');
    await closeDialog(app);
    const unknown = path.join(files, 'mystery.txt');
    fs.writeFileSync(unknown, '这不是任何一种备份格式\n');
    await t.main.nextOpen(unknown);
    await app.click('.toolbar button', { text: '导入', exact: true });
    await app.click('.el-dialog button', { text: '选择备份文件', exact: true });
    await app.click('.el-dialog button', { text: '下一步', exact: true });
    await app.click('.el-dialog button', { text: '开始导入', exact: true });
    await waitMessage(app, '无法识别的文件格式');
    await closeDialog(app);
    return '两种错误都有提示';
  });
}
