/* ============================================================
   doc-helper.js —— 子文档内嵌脚本（请保持每篇文档都引入）
   作用：
   1. 自动为 h2/h3 生成锚点 id（有 id 的保留原 id）
   2. 被文档中心 iframe 加载时：向父页面汇报目录、滚动位置，
      实现左侧二级菜单联动高亮与平滑跳转（postMessage，file:// 也可用）
   3. 单独打开文档时：在顶部注入「返回文档中心」入口
   ============================================================ */
(function () {
  'use strict';

  var PROTOCOL = '__basicframework_docs__';

  function currentFile() {
    return decodeURIComponent(
      location.href.split('/').pop().split('#')[0].split('?')[0]
    );
  }

  function post(msg) {
    msg[PROTOCOL] = true;
    msg.file = currentFile();
    try { window.parent.postMessage(msg, '*'); } catch (e) { /* ignore */ }
  }

  /* ---------- 锚点 id 生成（与 index.html 中规则保持一致） ---------- */
  function slugBase(text, idx) {
    var base = String(text == null ? '' : text)
      .trim().toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/[^\w\u4e00-\u9fff-]+/g, '')
      .replace(/^-+|-+$/g, '');
    return base || ('sec-' + (idx + 1));
  }

  function buildToc() {
    var used = Object.create(null);
    var items = [];
    var heads = document.querySelectorAll('h2, h3');
    for (var i = 0; i < heads.length; i++) {
      var h = heads[i];
      var id = h.getAttribute('id');
      if (!id) {
        var base = slugBase(h.textContent, i);
        id = base;
        var n = 2;
        while (used[id]) id = base + '-' + (n++);
        h.setAttribute('id', id);
      }
      used[id] = true;
      items.push({ id: id, text: (h.textContent || '').trim(), level: Number(h.tagName.slice(1)) });
    }
    return items;
  }

  var embedded = (function () {
    try { return window.parent && window.parent !== window; }
    catch (e) { return false; }
  })();

  /* ---------- 单独打开：注入返回文档中心的入口 ---------- */
  if (!embedded) {
    var back = document.createElement('a');
    back.className = 'back-link';
    back.href = './index.html';
    back.innerHTML = '&#8592; 返回文档中心';
    var docBody = document.querySelector('.doc') || document.body;
    docBody.insertBefore(back, docBody.firstChild);
    return;
  }

  /* ---------- 被嵌入：目录上报 / 滚动联动 / 跳转 ---------- */
  var toc = [];

  function reportToc() {
    toc = buildToc();
    post({ type: 'toc', title: document.title, items: toc });
  }

  var headsCache = null;
  function heads() {
    if (!headsCache) headsCache = Array.prototype.slice.call(document.querySelectorAll('h2, h3'));
    return headsCache;
  }

  function sendScroll() {
    var hs = heads();
    var activeId = null;
    for (var i = 0; i < hs.length; i++) {
      if (hs[i].getBoundingClientRect().top <= 100) activeId = hs[i].id;
      else break;
    }
    var scrollable = document.documentElement.scrollHeight - window.innerHeight;
    var ratio = scrollable > 0 ? Math.min(1, Math.max(0, window.scrollY / scrollable)) : 1;
    if (ratio >= 0.999 && hs.length) activeId = hs[hs.length - 1].id; // 滚到底时高亮最后一节
    post({ type: 'scroll', activeId: activeId, ratio: ratio });
  }

  var ticking = false;
  window.addEventListener('scroll', function () {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(function () {
      ticking = false;
      sendScroll();
    });
  }, { passive: true });

  function flash(el) {
    el.classList.remove('anchor-flash');
    void el.offsetWidth; /* restart animation */
    el.classList.add('anchor-flash');
  }

  function goto(id, instant) {
    var behavior = instant ? 'auto' : 'smooth';
    if (!id) {
      window.scrollTo({ top: 0, behavior: behavior });
      return;
    }
    var el = document.getElementById(id);
    if (!el) return;
    el.scrollIntoView({ behavior: behavior, block: 'start' });
    flash(el);
  }

  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || d[PROTOCOL] !== true) return;
    if (d.type === 'query') reportToc();
    else if (d.type === 'goto') goto(d.id, !!d.instant);
    else if (d.type === 'scroll-sync') sendScroll();
  });

  /* 点击文档内指向其他文档的链接时交给父页面统一处理 */
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a') : null;
    if (!a) return;
    var href = a.getAttribute('href') || '';
    if (!href || href.charAt(0) === '#' || /^(https?:|mailto:|tel:)/i.test(href)) return;
    var url;
    try { url = new URL(href, location.href); } catch (err) { return; }
    if (!/\.html?($|[?#])/i.test(url.pathname)) return;
    e.preventDefault();
    post({
      type: 'nav',
      navFile: decodeURIComponent(url.pathname.split('/').pop()),
      anchor: decodeURIComponent(url.hash.replace(/^#/, '')) || null
    });
  });

  function start() {
    reportToc();
    sendScroll();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
