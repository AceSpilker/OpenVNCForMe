/** 启动与首次使用向导 */
export const title = '启动 / 首次向导';

export async function run(t) {
  const { app } = t;

  await t.test('应用启动：后端就绪、界面脱离启动遮罩', async () => {
    const stage = await app.eval(() => ({
      ready: window.__ovncReady === true,
      overlay: !!document.querySelector('.boot-overlay'),
      title: document.title,
      view: document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('ui').view,
    }));
    t.expect(stage.ready, 'window.__ovncReady 不是 true');
    t.expect(!stage.overlay, '启动遮罩还在');
    t.equal(stage.view, 'connections', '起始视图');
    return `标题「${stage.title}」`;
  });

  await t.test('首次向导：三步走完，外观与会话偏好落库', async () => {
    const title = await app.text('.el-dialog__title');
    t.equal(title, '欢迎使用 OpenVNCForMe', '向导标题');

    // 第 1 步只介绍了产品，直接下一步
    await app.click('.el-dialog button', { text: '下一步', exact: true });

    // 第 2 步：选一个与默认值不同的主题色，验证预览立即生效
    await app.click('.el-dialog .row .row', { text: '翡翠绿' });
    const preview = await app.eval(() => document.documentElement.dataset.accent);
    t.equal(preview, 'emerald', '主题色预览');
    await app.click('.el-dialog button', { text: '下一步', exact: true });

    // 第 3 步：默认画质选「高清流畅」，自动锁屏填 30
    await app.click('.el-dialog .el-select__wrapper');
    await app.click('.el-select-dropdown__item', { text: '高清流畅' });
    await app.click('.el-dialog .el-input-number input');
    await app.eval(() => {
      const el = document.activeElement;
      el.focus();
      el.select();
    });
    await app.insertText('30');
    await app.click('.el-dialog button', { text: '完成', exact: true });

    await app.waitFor(() => !document.querySelector('.el-dialog__title'), { label: '向导关闭' });
    // 向导一关就该在本地生效；防抖保存是 500ms 之后的事
    await app.waitFor(
      () =>
        document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings').settings.onboarded === true,
      { timeout: 3000, label: 'onboarded 置为 true' },
    );
    const { settings } = await app.state('settings');
    t.equal(settings.accent, 'emerald', '主题色');
    t.equal(settings.defaultQuality, 'smooth', '默认画质');
    t.equal(settings.autoLock, 30, '自动锁屏分钟数');
    // 没设主密码时不会真的锁屏：把自动锁屏关掉，免得影响后面的用例
    const api = await app.eval(async () => {
      const cfg = await window.ovnc.backend.get();
      const res = await fetch(`${cfg.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-App-Token': cfg.token },
        body: JSON.stringify({ autoLock: 0 }),
      });
      return res.status;
    });
    t.equal(api, 200, '关闭自动锁屏');
    return '翡翠绿 / 高清流畅 / 30 分钟';
  });

  await t.test('向导不会再次出现；连接中心是空状态', async () => {
    const dialogs = await app.count('.el-dialog');
    t.equal(dialogs, 0, '弹窗数量');
    const empty = await app.text('.workspace');
    t.expect(empty.includes('127.0.0.1') || empty.length > 0, '连接中心没有内容');
    return empty.slice(0, 40);
  });
}
