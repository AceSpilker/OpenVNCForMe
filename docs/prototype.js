const { createApp, ref, computed, nextTick, onMounted } = Vue;
const { ElMessage } = ElementPlus;

// 诊断收集：模板告警 / 运行时错误统一记到 window.__ovIssues，便于原型自检
window.__ovIssues = window.__ovIssues || [];
const pushIssue = (tag, args) => window.__ovIssues.push(tag + ' ' + args.map(x => (x && x.message) || String(x)).join(' ').slice(0, 400));
const rawWarn = console.warn, rawError = console.error;
console.warn = function () { pushIssue('[warn]', [...arguments]); rawWarn.apply(console, arguments); };
console.error = function () { pushIssue('[error]', [...arguments]); rawError.apply(console, arguments); };
window.addEventListener('error', e => window.__ovIssues.push('[js] ' + e.message));
window.addEventListener('unhandledrejection', e => window.__ovIssues.push('[promise] ' + (e.reason && e.reason.message || e.reason)));

const app = createApp({
  setup() {
    const showTour = ref(true);
    const fullscreen = ref(false);
    const quickAddr = ref('');
    const activeTabId = ref('home');
    const activeNav = ref('all');
    const searchKey = ref('');
    const viewMode = ref('card');
    const wallLayout = ref('wall-2x2');
    const locked = ref(false);
    const unlockPwd = ref('');

    const hosts = ref([
      { id: 1, name: '华东核心业务主机-01', host: '10.20.8.15', port: 5900, group: 'prod', os: 'win', osName: 'Windows Server 2022', resolution: '1920×1080', env: 'prod', online: true, rtt: 12, encoding: 'Tight', auth: 'TLS', sshTunnel: true, favorite: true },
      { id: 2, name: 'iOS / macOS 打包构建机', host: '192.168.1.88', port: 5900, group: 'dev', os: 'mac', osName: 'Mac Studio M2 Ultra', resolution: '2560×1440', env: 'mac', online: true, rtt: 4, encoding: 'Tight', auth: 'ARD', sshTunnel: false, favorite: true },
      { id: 3, name: 'AI 训练与可视化节点', host: '172.16.4.201', port: 5901, group: 'dev', os: 'lin', osName: 'Ubuntu 24.04 Desktop', resolution: '1920×1080', env: 'dev', online: true, rtt: 18, encoding: 'ZRLE', auth: 'VNC', sshTunnel: true, favorite: false },
      { id: 4, name: '客厅树莓派控制端', host: '192.168.1.120', port: 5900, group: 'home', os: 'pi', osName: 'Raspberry Pi 5', resolution: '1280×720', env: 'home', online: false, rtt: 0, encoding: 'Tight', auth: 'VNC', sshTunnel: false, favorite: true },
      { id: 5, name: '华南数据库跳板桌面', host: '10.30.2.99', port: 5900, group: 'prod', os: 'lin', osName: 'Rocky Linux 9', resolution: '1920×1080', env: 'prod', online: true, rtt: 26, encoding: 'ZRLE', auth: 'TLS', sshTunnel: true, favorite: false },
      { id: 6, name: '家庭飞牛 / 群晖监控机', host: '192.168.1.66', port: 5900, group: 'home', os: 'win', osName: 'Windows 11 Pro', resolution: '1920×1080', env: 'home', online: true, rtt: 3, encoding: 'Tight', auth: 'VNC', sshTunnel: false, favorite: false },
    ]);

    const openTabs = ref([]);
    const currentTab = computed(() => openTabs.value.find(t => t.id === activeTabId.value));
    const envLabel = { prod: '生产环境', dev: '研发测试', mac: 'macOS 编译机', home: '家庭设备' };
    const navTitleMap = {
      all: '全部主机', fav: '常用收藏', online: '在线主机',
      prod: '华东生产集群', dev: '研发测试环境', home: '家庭 NAS 与树莓派',
      ssh: 'SSH 跳板隧道', mac: 'macOS 屏幕共享'
    };

    const filteredHosts = computed(() => hosts.value.filter(h => {
      if (activeNav.value === 'fav' && !h.favorite) return false;
      if (activeNav.value === 'online' && !h.online) return false;
      if (['prod', 'dev', 'home'].includes(activeNav.value) && h.group !== activeNav.value) return false;
      if (activeNav.value === 'ssh' && !h.sshTunnel) return false;
      if (activeNav.value === 'mac' && h.os !== 'mac') return false;
      if (searchKey.value.trim()) {
        const q = searchKey.value.trim().toLowerCase();
        return h.name.toLowerCase().includes(q) || h.host.includes(q) || h.osName.toLowerCase().includes(q);
      }
      return true;
    }));

    const auditLogs = ref([
      { time: '2026-12-08 19:12', host: '华东核心业务主机-01', action: 'SSH 隧道连接成功', rtt: '12 ms' },
      { time: '2026-12-08 18:45', host: 'iOS / macOS 打包构建机', action: 'ARD 会话正常断开', rtt: '4 ms' },
    ]);
    const mediaItems = ref([
      { name: '华东核心业务主机-01_1915.png', type: '截图', size: '842 KB', time: '2026-12-08 19:15' },
      { name: 'AI训练节点_排障录屏.mp4', type: '录屏', size: '14.2 MB', time: '2026-12-08 17:30' },
    ]);

    const connectHost = (h) => {
      const id = 'sess-' + h.id;
      if (!openTabs.value.find(t => t.id === id)) {
        openTabs.value.push({
          id, type: 'session', title: h.name, host: h,
          quality: '智能自适应', scale: '自适应', monitor: '显示器 1',
          readOnly: h.env === 'prod', recording: false, annotating: false, reconnecting: false
        });
      }
      activeTabId.value = id;
      auditLogs.value.unshift({ time: '刚刚', host: h.name, action: '建立会话', rtt: (h.rtt || 8) + ' ms' });
      ElMessage.success(`已连接到 ${h.name}（${h.host}:${h.port}）`);
    };

    const handleQuickConnect = () => {
      const raw = quickAddr.value.trim() || '192.168.10.24:5900';
      const [host, portStr] = raw.split(':');
      connectHost({
        id: Date.now(), name: '快速连接 ' + host, host, port: Number(portStr) || 5900,
        group: 'dev', os: 'lin', osName: 'Remote VNC Host', resolution: '1920×1080',
        env: 'dev', online: true, rtt: 9, encoding: 'Tight', auth: 'VNC', sshTunnel: false, favorite: false
      });
    };

    const openWallTab = () => {
      if (!openTabs.value.find(t => t.id === 'wall')) openTabs.value.push({ id: 'wall', type: 'wall', title: '分屏监控墙' });
      activeTabId.value = 'wall';
    };
    const closeTab = (id) => {
      const idx = openTabs.value.findIndex(t => t.id === id);
      if (idx !== -1) openTabs.value.splice(idx, 1);
      if (activeTabId.value === id) activeTabId.value = openTabs.value.length ? openTabs.value[openTabs.value.length - 1].id : 'home';
    };
    const wakeHost = (h) => {
      ElMessage.info(`正在向 ${h.name} 发送 Wake-on-LAN 魔术包...`);
      setTimeout(() => { h.online = true; h.rtt = 6; ElMessage.success(`${h.name} 已唤醒上线！`); }, 600);
    };

    // 真实 Canvas 自由画笔标注
    const annotCanvas = ref(null);
    let drawing = false;
    const toggleAnnotate = async (tab) => {
      tab.annotating = !tab.annotating;
      if (tab.annotating) {
        await nextTick();
        const c = annotCanvas.value;
        if (c) { c.width = c.parentElement.clientWidth; c.height = c.parentElement.clientHeight; }
      }
    };
    const startDraw = (e) => {
      drawing = true;
      const ctx = annotCanvas.value?.getContext('2d');
      if (!ctx) return;
      ctx.strokeStyle = '#e11d48'; ctx.lineWidth = 3; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(e.offsetX, e.offsetY);
    };
    const onDraw = (e) => {
      if (!drawing && e.buttons === 1) startDraw(e);
      if (!drawing) return;
      const ctx = annotCanvas.value?.getContext('2d');
      if (!ctx) return;
      ctx.lineTo(e.offsetX, e.offsetY); ctx.stroke();
    };
    const endDraw = () => { drawing = false; };
    const clearCanvas = () => {
      const c = annotCanvas.value;
      if (c) c.getContext('2d').clearRect(0, 0, c.width, c.height);
    };

    // 抽屉与弹窗
    const drawerVisible = ref(false);
    const drawerTab = ref('basic');
    const editingId = ref(null);
    const form = ref({ name: '', host: '', port: 5900, group: 'dev', os: 'win', env: 'dev', auth: 'VNC', password: '', sshTunnel: false, sshHost: '', sshUser: 'ops', encoding: 'Tight' });
    const openCreateDrawer = (tab = 'basic') => {
      editingId.value = null; drawerTab.value = tab;
      form.value = { name: '', host: '', port: 5900, group: 'dev', os: 'win', env: 'dev', auth: 'VNC', password: '', sshTunnel: tab === 'sec', sshHost: 'bastion.internal:22', sshUser: 'ops', encoding: 'Tight' };
      drawerVisible.value = true;
    };
    const openEditDrawer = (h) => {
      editingId.value = h.id; drawerTab.value = 'basic';
      form.value = { ...h, password: '••••••••', sshHost: 'bastion.internal:22', sshUser: 'ops' };
      drawerVisible.value = true;
    };
    const saveHost = () => {
      if (!form.value.name || !form.value.host) return ElMessage.warning('请填写主机名称和地址');
      const osNames = { win: 'Windows 11', mac: 'macOS Sonoma', lin: 'Ubuntu 24.04', pi: 'Raspberry Pi 5' };
      if (editingId.value) {
        const target = hosts.value.find(h => h.id === editingId.value);
        if (target) Object.assign(target, form.value, { osName: osNames[form.value.os] });
        ElMessage.success('连接配置已更新');
      } else {
        hosts.value.unshift({ ...form.value, id: Date.now(), osName: osNames[form.value.os], resolution: '1920×1080', online: true, rtt: 11, favorite: false });
        ElMessage.success('已新增主机连接');
      }
      drawerVisible.value = false;
    };
    const deleteHost = (h) => { hosts.value = hosts.value.filter(x => x.id !== h.id); ElMessage.success(`已删除 ${h.name}`); };

    const templatesVisible = ref(false);
    const templates = [
      { name: '内网高清直连', desc: 'ZRLE 无损编码 · 60 FPS · 双向剪贴板', patch: { encoding: 'ZRLE', sshTunnel: false, auth: 'VNC' } },
      { name: '公网 SSH 跳板', desc: '开启 SSH 隧道 · Tight 压缩 · 生产只读保护', patch: { encoding: 'Tight', sshTunnel: true, auth: 'TLS', env: 'prod', group: 'prod' } },
      { name: 'macOS 屏幕共享', desc: 'Apple Remote Desktop (ARD) · Retina 清晰缩放', patch: { os: 'mac', auth: 'ARD', env: 'mac' } },
    ];
    const useTemplate = (tpl) => {
      templatesVisible.value = false;
      openCreateDrawer('basic');
      Object.assign(form.value, tpl.patch);
      ElMessage.info(`已套用模板「${tpl.name}」`);
    };

    const connectingVisible = ref(false);
    const connectStep = ref(2);
    const openConnecting = () => {
      connectingVisible.value = true; connectStep.value = 1;
      setTimeout(() => { connectStep.value = 2; }, 350);
      setTimeout(() => { connectStep.value = 3; }, 700);
      setTimeout(() => { connectStep.value = 4; }, 1050);
    };

    const authPwdVisible = ref(false);
    const authPwd = ref('');
    const tlsCertVisible = ref(false);
    const connFailVisible = ref(false);
    const tearoffVisible = ref(false);
    const imeVisible = ref(false);
    const imeText = ref('');
    const sendImeText = () => {
      if (!imeText.value.trim()) return ElMessage.warning('请输入要发送的中文内容');
      ElMessage.success(`已注入远程焦点：${imeText.value}`);
      imeText.value = ''; imeVisible.value = false;
    };
    const macrosVisible = ref(false);
    const backupVisible = ref(false);
    const mediaVisible = ref(false);
    const logsVisible = ref(false);
    const trayVisible = ref(false);
    const settingsVisible = ref(false);
    const wolVisible = ref(false);
    const summaryVisible = ref(false);
    const updateVisible = ref(false);
    const perfVisible = ref(false);
    const themeName = ref('sky');
    const themePalettes = {
      sky:     { p: '#0284c7', l3: '#38bdf8', l9: '#e0f2fe' },
      emerald: { p: '#059669', l3: '#34d399', l9: '#d1fae5' },
      violet:  { p: '#7c3aed', l3: '#a78bfa', l9: '#ede9fe' },
      amber:   { p: '#d97706', l3: '#fbbf24', l9: '#fef3c7' },
    };
    const applyTheme = (name) => {
      const c = themePalettes[name] || themePalettes.sky;
      const r = document.documentElement.style;
      r.setProperty('--el-color-primary', c.p);
      r.setProperty('--el-color-primary-light-3', c.l3);
      r.setProperty('--el-color-primary-light-9', c.l9);
      ElMessage.success('已切换浅色主题配色');
    };

    const changeQuality = (tab, q) => { tab.quality = q; ElMessage.success(`画质已切换为「${q}」`); };
    const switchMonitor = (tab) => {
      const list = ['显示器 1', '显示器 2', '全部显示'];
      tab.monitor = list[(list.indexOf(tab.monitor) + 1) % list.length];
      ElMessage.info(`已切换至 ${tab.monitor}`);
    };
    const sendHotkey = (cmd) => ElMessage.success(`已向远程主机发送：${cmd}`);
    const takeScreenshot = (tab) => {
      mediaItems.value.unshift({ name: `${tab.title}_截图.png`, type: '截图', size: '910 KB', time: '刚刚' });
      ElMessage.success(`已截取 ${tab.title} 画面并保存至媒体库`);
    };
    const toggleRecord = (tab) => {
      tab.recording = !tab.recording;
      if (!tab.recording) mediaItems.value.unshift({ name: `${tab.title}_录屏.mp4`, type: '录屏', size: '8.6 MB', time: '刚刚' });
      ElMessage[tab.recording ? 'warning' : 'success'](tab.recording ? '开始录制远程桌面 (MP4)...' : '录屏已保存至媒体库');
    };

    const sftpVisible = ref(false);
    const transferPct = ref(0);
    const localFiles = ref([
      { name: 'release-v1.0.tar.gz', size: '18.4 MB' },
      { name: 'deploy-config.yaml', size: '3.1 KB' },
      { name: 'ssh-key.pub', size: '0.6 KB' },
    ]);
    const sftpFiles = ref([
      { name: 'deploy-prod.sh', size: '4.2 KB' },
      { name: 'app-error.log', size: '12.8 MB' },
      { name: 'nginx.conf', size: '2.1 KB' },
    ]);
    const simulateTransfer = (label) => {
      transferPct.value = 20;
      const timer = setInterval(() => {
        transferPct.value += 25;
        if (transferPct.value >= 100) {
          transferPct.value = 100; clearInterval(timer);
          ElMessage.success(`${label} 完成！`);
          setTimeout(() => { transferPct.value = 0; }, 800);
        }
      }, 150);
    };

    const lanVisible = ref(false);
    const scanning = ref(false);
    const lanDevices = ref([
      { name: 'studio-mac-01.local', addr: '192.168.1.45:5900', proto: 'ARD / mDNS', os: 'mac' },
      { name: 'ubuntu-lab-gpu', addr: '192.168.1.108:5901', proto: 'RFB 3.8', os: 'lin' },
    ]);
    const openLanScan = () => { lanVisible.value = true; runLanScan(); };
    const runLanScan = () => { scanning.value = true; setTimeout(() => { scanning.value = false; ElMessage.success('发现 2 台可用 VNC 设备'); }, 450); };
    const importLanDevice = (d) => {
      const [host, port] = d.addr.split(':');
      hosts.value.unshift({
        id: Date.now(), name: d.name, host, port: Number(port), group: 'dev', os: d.os,
        osName: d.os === 'mac' ? 'macOS 屏幕共享' : 'Linux VNC', resolution: '1920×1080',
        env: 'dev', online: true, rtt: 5, encoding: 'Tight', auth: d.os === 'mac' ? 'ARD' : 'VNC', sshTunnel: false, favorite: false
      });
      ElMessage.success(`已导入 ${d.name} 到连接中心`);
    };

    const closeAllOverlays = () => {
      locked.value = false;
      fullscreen.value = false;
      drawerVisible.value = false;
      templatesVisible.value = false;
      connectingVisible.value = false;
      authPwdVisible.value = false;
      tlsCertVisible.value = false;
      connFailVisible.value = false;
      tearoffVisible.value = false;
      sftpVisible.value = false;
      lanVisible.value = false;
      imeVisible.value = false;
      macrosVisible.value = false;
      mediaVisible.value = false;
      logsVisible.value = false;
      backupVisible.value = false;
      settingsVisible.value = false;
      trayVisible.value = false;
      wolVisible.value = false;
      summaryVisible.value = false;
      updateVisible.value = false;
      perfVisible.value = false;
    };

    const jumpScreen = async (cmd) => {
      if (cmd === 'show-tour') { showTour.value = true; return; }
      closeAllOverlays();
      if (cmd === 'home-card') { activeTabId.value = 'home'; viewMode.value = 'card'; }
      else if (cmd === 'home-table') { activeTabId.value = 'home'; viewMode.value = 'table'; }
      else if (cmd === 'session') { connectHost(hosts.value[0]); }
      else if (cmd === 'annotate') { connectHost(hosts.value[0]); await nextTick(); if (currentTab.value && !currentTab.value.annotating) toggleAnnotate(currentTab.value); }
      else if (cmd === 'fullscreen') { connectHost(hosts.value[0]); fullscreen.value = true; }
      else if (cmd === 'wall') { openWallTab(); }
      else if (cmd === 'tearoff') { tearoffVisible.value = true; }
      else if (cmd === 'connecting') { openConnecting(); }
      else if (cmd === 'auth-pwd') { authPwdVisible.value = true; }
      else if (cmd === 'tls-cert') { tlsCertVisible.value = true; }
      else if (cmd === 'conn-fail') { connFailVisible.value = true; }
      else if (cmd === 'reconnect') { connectHost(hosts.value[0]); if (currentTab.value) currentTab.value.reconnecting = true; }
      else if (cmd === 'lock') { locked.value = true; }
      else if (cmd === 'drawer-basic') { openCreateDrawer('basic'); }
      else if (cmd === 'drawer-sec') { openCreateDrawer('sec'); }
      else if (cmd === 'drawer-disp') { openCreateDrawer('disp'); }
      else if (cmd === 'drawer-adv') { openCreateDrawer('adv'); }
      else if (cmd === 'templates') { templatesVisible.value = true; }
      else if (cmd === 'sftp') { sftpVisible.value = true; }
      else if (cmd === 'lan') { openLanScan(); }
      else if (cmd === 'ime') { imeVisible.value = true; }
      else if (cmd === 'macros') { macrosVisible.value = true; }
      else if (cmd === 'media') { mediaVisible.value = true; }
      else if (cmd === 'logs') { logsVisible.value = true; }
      else if (cmd === 'backup') { backupVisible.value = true; }
      else if (cmd === 'settings') { settingsVisible.value = true; }
      else if (cmd === 'tray') { trayVisible.value = true; }
      else if (cmd === 'wol') { wolVisible.value = true; }
      else if (cmd === 'summary') { summaryVisible.value = true; }
      else if (cmd === 'update') { updateVisible.value = true; }
      else if (cmd === 'perf') { perfVisible.value = true; }
    };

    const unlockApp = () => { locked.value = false; unlockPwd.value = ''; ElMessage.success('欢迎回来'); };

    // 支持 URL hash 深链，例如 prototype.html#screen=sftp
    const applyHash = () => {
      const m = location.hash.match(/screen=([a-z0-9-]+)/i);
      if (m) jumpScreen(m[1]);
    };
    window.__ovJump = jumpScreen;
    onMounted(() => {
      applyHash();
      window.addEventListener('hashchange', applyHash);
    });

    return {
      showTour, fullscreen, quickAddr, activeTabId, activeNav, searchKey, viewMode, wallLayout, locked, unlockPwd,
      hosts, openTabs, currentTab, envLabel, navTitleMap, filteredHosts, auditLogs, mediaItems,
      connectHost, handleQuickConnect, openWallTab, closeTab, wakeHost,
      annotCanvas, toggleAnnotate, startDraw, onDraw, endDraw, clearCanvas,
      drawerVisible, drawerTab, editingId, form, openCreateDrawer, openEditDrawer, saveHost, deleteHost,
      templatesVisible, templates, useTemplate,
      connectingVisible, connectStep, openConnecting, authPwdVisible, authPwd, tlsCertVisible, connFailVisible, tearoffVisible,
      imeVisible, imeText, sendImeText, macrosVisible, backupVisible, mediaVisible, logsVisible, trayVisible, settingsVisible,
      wolVisible, summaryVisible, updateVisible, perfVisible, themeName, applyTheme,
      changeQuality, switchMonitor, sendHotkey, takeScreenshot, toggleRecord,
      sftpVisible, transferPct, localFiles, sftpFiles, simulateTransfer,
      lanVisible, scanning, lanDevices, openLanScan, runLanScan, importLanDevice,
      jumpScreen, unlockApp, ElMessage
    };
  }
});

app.config.warnHandler = msg => window.__ovIssues.push('[vue-warn] ' + msg.slice(0, 400));
app.config.errorHandler = err => window.__ovIssues.push('[vue-error] ' + String(err && err.message || err).slice(0, 400));
app.use(ElementPlus, { locale: ElementPlusLocaleZhCn });
if (window.ElementPlusIconsVue) {
  Object.keys(ElementPlusIconsVue).forEach(name => app.component(name, ElementPlusIconsVue[name]));
}
app.mount('#app');
