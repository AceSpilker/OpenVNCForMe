/**
 * 界面规范巡检：图标和文字必须垂直居中。
 *
 * 用户反馈过：不少按钮里图标是顶对齐、文字是垂直居中，看着不齐。根因是有些「图标 + 文字」用的是行内元素，
 * 图标贴着文字的基线排。这里不靠人眼：逐个页面找出所有看得见的「图标 + 文字」，
 * 量图标中心和文字中心的垂直差，超过 1 像素就报出来。
 *
 * 文件名排在启动组之后（15-）：首次启动向导在启动组里走完，这里运行时界面上没有遮罩。
 * 单独运行（--only 界面规范）时向导可能还开着，所以开头自己把它走完。
 * 巡检要建一条连接、开一个会话，结束时不留下任何东西：后面的用例是从「连接中心是空的」起步的。
 */
import { addConnection, api, openSession, reloadConnections } from '../helpers.mjs';

export const title = '界面规范';

/**
 * 在页面里执行。对每个看得见的图标，看它和同一层的文字是不是垂直居中：
 * 图标中心与文字中心（文字第一行顶部到底部的中点）的差超过 1 像素就算不居中。
 * 只有图标、没有文字的（圆形图标按钮）不参与。
 */
const AUDIT = () => {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
  };
  const bad = [];
  let checked = 0;
  for (const icon of Array.from(document.querySelectorAll('.el-icon'))) {
    if (!visible(icon)) continue;
    const container = icon.parentElement;
    if (!container) continue;
    // 同一层里的文字：文本节点，或者不含图标的元素
    const textRects = [];
    for (const node of container.childNodes) {
      if (node === icon) continue;
      if (node.nodeType === 3 && node.textContent.trim()) {
        const range = document.createRange();
        range.selectNodeContents(node);
        textRects.push(...range.getClientRects());
      } else if (node.nodeType === 1 && !node.querySelector('.el-icon') && (node.textContent ?? '').trim()) {
        const range = document.createRange();
        range.selectNodeContents(node);
        textRects.push(...range.getClientRects());
      }
    }
    if (textRects.length === 0) continue;
    const iconRect = icon.getBoundingClientRect();
    const top = Math.min(...textRects.map((r) => r.top));
    const bottom = Math.max(...textRects.map((r) => r.bottom));
    const diff = iconRect.top + iconRect.height / 2 - (top + bottom) / 2;
    // 图标在上、文字在下一行（分屏墙格子里的空位提示）：这是上下排，不是「图标挨着文字」，不管
    if (Math.abs(diff) >= iconRect.height) continue;
    checked += 1;
    if (Math.abs(diff) > 1.01) {
      const cs = getComputedStyle(container);
      const span = Array.from(container.children).find((el) => el !== icon);
      const sr = span?.getBoundingClientRect();
      bad.push({
        text: (container.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 30),
        cls: String(container.className).slice(0, 60),
        diff: Number(diff.toFixed(1)),
        // 排错用：容器和两个子元素的关键尺寸
        box: `${container.getBoundingClientRect().height.toFixed(1)}[${cs.display}/${cs.alignItems}/lh ${cs.lineHeight}/pad ${cs.paddingTop}+${cs.paddingBottom}]`,
        icon: `${iconRect.height.toFixed(1)}@${(iconRect.top - container.getBoundingClientRect().top).toFixed(1)}`,
        text: span && sr ? `${sr.height.toFixed(1)}@${(sr.top - container.getBoundingClientRect().top).toFixed(1)} lh ${getComputedStyle(span).lineHeight}` : '',
      });
    }
  }
  return { checked, bad };
};

export async function run(t) {
  const { app } = t;

  /** 首次启动向导还开着就走完它（默认选项）：否则它的遮罩挡着，后面的点击都点不到 */
  async function finishWizard() {
    await app.waitFor(() => window.__ovncReady === true && !document.querySelector('.boot-overlay'), { label: '启动完成' });
    if (!(await app.eval(() => !!document.querySelector('.el-dialog__title')))) return;
    for (let step = 0; step < 2; step += 1) await app.click('.el-dialog button', { text: '下一步', exact: true });
    await app.click('.el-dialog button', { text: '完成', exact: true });
    await app.waitFor(() => !document.querySelector('.el-dialog__title'), { label: '向导关闭' });
  }

  /** 巡检用过的东西全部清掉：面板、会话、分屏墙、视图、连接 */
  async function cleanup(connection) {
    await app.eval(async () => {
      const stores = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s;
      const ui = stores.get('ui');
      const connections = stores.get('connections');
      const sessions = stores.get('sessions');
      connections.viewMode = 'card';
      ui.wallConnections = [];
      ui.locked = false;
      for (const tab of [...sessions.tabs]) await sessions.closeTab(tab.sessionId, false);
      ui.switchView('connections');
    });
    if (connection) await api(t, 'DELETE', `/api/connections/${connection.id}`);
    await reloadConnections(app);
  }

  await t.test('图标与文字垂直居中：连接中心 / 表格 / 设置 / 分屏墙 / 会话工具条与 HUD / 标注菜单 / 文件传输', async () => {
    await finishWizard();
    /** 在当前页面上巡检；checked 是参与检查的「图标 + 文字」个数 */
    const audit = async (where, requireAny = true) => {
      const result = await app.eval(AUDIT);
      if (requireAny) t.expect(result.checked > 0, `${where}：没有找到任何「图标 + 文字」的元素，检查本身可能失效了`);
      t.equal(result.bad.length, 0, `${where}：图标和文字没有垂直居中的元素：${JSON.stringify(result.bad)}`);
      return result.checked;
    };
    let connection = null;
    try {
      connection = await addConnection(t, { name: '规范-免密', port: t.env.vncPort, env: 'test' });
      // 连接中心（卡片视图）：标签栏、标题栏、工具栏上的按钮、卡片
      await app.waitFor(() => document.querySelectorAll('.host-card').length > 0, { label: '连接中心的卡片' });
      let checked = await audit('连接中心');

      // 表格视图
      await app.eval(() => {
        document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('connections').viewMode = 'table';
      });
      await app.waitFor(() => !!document.querySelector('.el-table'), { label: '表格视图' });
      checked += await audit('表格视图');
      await app.eval(() => {
        document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('connections').viewMode = 'card';
      });

      // 设置页
      await app.click('.tabbar .tab-item', { text: '设置' });
      await app.waitFor(() => !!document.querySelector('.settings-tabs'), { label: '设置页' });
      await app.click('.settings-tabs .el-tabs__item', { text: '关于' });
      await app.waitFor(() => Array.from(document.querySelectorAll('.settings-wrap button')).some((b) => b.textContent.includes('恢复默认设置')), { label: '关于页' });
      checked += await audit('设置页');

      // 分屏墙：一格放主机、其余是空格子
      await app.eval(
        (id) => {
          const ui = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('ui');
          ui.wallConnections = [id];
          ui.switchView('wall');
        },
        connection.id,
      );
      await app.waitFor(() => document.querySelectorAll('.wall-tile').length > 0, { label: '分屏墙的格子' });
      checked += await audit('分屏墙');
      await app.eval(() => {
        const ui = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('ui');
        ui.wallConnections = [];
        ui.switchView('connections');
      });

      // 会话页：悬浮工具条（这次问题的重灾区）和底部 HUD
      await openSession(t, '规范-免密');
      checked += await audit('会话页');
      // 标注下拉里的按钮带图标
      await app.hover('.session-view .fb-item', { text: '标注' });
      await app.waitFor(
        () => Array.from(document.querySelectorAll('.el-popper')).some((el) => el.getBoundingClientRect().width > 0 && (el.textContent ?? '').includes('画笔')),
        { label: '标注菜单弹出' },
      );
      checked += await audit('标注菜单', false);
      await app.moveTo(640, 600);
      await app.waitFor(
        () => !Array.from(document.querySelectorAll('.el-popper')).some((el) => el.getBoundingClientRect().width > 0 && (el.textContent ?? '').includes('画笔')),
        { label: '标注菜单收起' },
      );
      // 文件传输面板（图标 + 文件名的行）
      await app.click('.session-view .fb-item', { text: '文件传输', exact: true });
      await app.waitFor(() => !!document.querySelector('.sftp-drawer'), { label: '文件传输面板' });
      checked += await audit('文件传输面板', false);
      await app.click('.sftp-drawer button[title="关闭"]');
      return `一共检查了 ${checked} 处「图标 + 文字」`;
    } finally {
      await cleanup(connection);
    }
  });
}
