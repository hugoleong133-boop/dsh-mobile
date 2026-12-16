/*
 * DSH Mobile - Android 轻量脚本
 * 只做一件事：在文件卡片最左侧加一个 ⤓，点击走原生下载。
 * 不改任何布局（iPhone 那套 composer/toolbar 补丁在 Android 上会挤坏界面，这里不加载）。
 */
(function () {
  if (window.__DSHM_ANDROID_DL__) return;
  window.__DSHM_ANDROID_DL__ = true;

  var FILE_RE = /^[^\n\r\/:*?"<>|]{1,120}\.[A-Za-z0-9]{1,12}$/;
  var BTN = 'button[data-dshm-dl]';

  function post(payload) {
    try { DSHAndroid.post('dshmDownload', JSON.stringify(payload)); } catch (e) {}
  }

  function pathOf(name) {
    try {
      var text = document.body ? (document.body.innerText || '') : '';
      var esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      var re = new RegExp('([A-Za-z]:\\\\[^\\n\\r]*?' + esc + ')', 'i');
      var m = re.exec(text);
      return m ? m[1].trim() : '';
    } catch (e) { return ''; }
  }

  function apiUrlOf(name) {
    try {
      var want = name.toLowerCase();
      var els = document.querySelectorAll('a[href],iframe[src],img[src],[data-href],[data-url],[data-path]');
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        var cands = [el.getAttribute('href'), el.getAttribute('src'), el.getAttribute('data-href'), el.getAttribute('data-url'), el.getAttribute('data-path')];
        for (var j = 0; j < cands.length; j++) {
          var c = cands[j];
          if (!c) continue;
          try {
            var u = new URL(c, location.href);
            if (u.pathname.indexOf('/api/file') < 0) continue;
            var p = u.searchParams.get('path') || '';
            if (p && p.toLowerCase().slice(-want.length) === want) return u.href;
          } catch (e2) {}
        }
      }
    } catch (e) {}
    return '';
  }

  function composerTop() {
    try {
      var inputs = document.querySelectorAll('textarea, div[contenteditable="true"]');
      var top = window.innerHeight;
      for (var i = 0; i < inputs.length; i++) {
        var r = inputs[i].getBoundingClientRect();
        var cs = getComputedStyle(inputs[i]);
        if (cs.display === 'none' || cs.visibility === 'hidden' || r.width < 40 || r.height < 10) continue;
        top = Math.min(top, r.top - 48);
      }
      return top;
    } catch (e) { return window.innerHeight; }
  }

  function previewOpen() {
    try {
      var sel = '[class*="documentPreview"],[class*="document-preview"],[class*="previewPanel"],[class*="preview-panel"]';
      var list = document.querySelectorAll(sel);
      for (var i = 0; i < list.length; i++) {
        var r = list[i].getBoundingClientRect();
        var cs = getComputedStyle(list[i]);
        if (r.width > innerWidth * 0.5 && r.height > innerHeight * 0.5 && cs.display !== 'none' && cs.visibility !== 'hidden') return true;
      }
    } catch (e) {}
    return false;
  }

  function tabIsFile() {
    try {
      var tabs = document.querySelectorAll('[role="tab"][aria-selected="true"],[role="tab"][data-state="active"]');
      for (var i = 0; i < tabs.length; i++) {
        var t = (tabs[i].textContent || '').trim();
        if (/\.(pdf|docx?|xlsx?|pptx?|txt|md|csv|zip|png|jpe?g|gif|webp|mp4|mov|mp3|wav|apk|ipa|exe|bat|html)$/i.test(t)) return true;
      }
    } catch (e) {}
    return false;
  }

  function hideEnv() {
    return previewOpen() || tabIsFile();
  }

  function startDownload(btn, name) {
    var url = apiUrlOf(name);
    if (!url) {
      var p = btn.getAttribute('data-path') || pathOf(name);
      if (!p) {
        try {
          var x = new XMLHttpRequest();
          x.open('GET', '/__m/find?name=' + encodeURIComponent(name), false);
          x.send(null);
          var j = JSON.parse(x.responseText || '{}');
          if (j && j.results && j.results[0] && j.results[0].path) {
            p = j.results[0].path;
          }
        } catch (e) {}
      }
      if (p) url = new URL('/api/file?path=' + encodeURIComponent(p), location.href).href;
    }
    if (!url) { alert('没找到「' + name + '」的文件地址'); return; }
    btn.textContent = '…';
    post({ url: url, name: name });
    setTimeout(function () { try { btn.textContent = '⤓'; } catch (e) {} }, 1200);
  }

  function addBtn(card, name) {
    if (card.querySelector(BTN)) return;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-dshm-dl', '1');
    btn.textContent = '⤓';
    btn.title = '保存到手机';
    btn.style.cssText = 'position:absolute;left:12px;right:auto;top:50%;transform:translateY(-50%);'
      + 'width:36px;height:36px;border-radius:10px;border:1px solid rgba(255,255,255,.25);'
      + 'background:rgba(255,255,255,.10);color:#e8ece8;font-size:18px;line-height:34px;'
      + 'text-align:center;padding:0;z-index:1';
    try { if (getComputedStyle(card).position === 'static') card.style.position = 'relative'; } catch (e) {}
    card.appendChild(btn);
    btn.__card = card;
  }

  function placeAll() {
    var hide = hideEnv();
    var list = document.querySelectorAll(BTN);
    for (var i = 0; i < list.length; i++) {
      var b = list[i];
      var card = b.__card;
      if (!card || !document.body.contains(card)) { b.parentNode && b.parentNode.removeChild(b); continue; }
      var r = card.getBoundingClientRect();
      var bad = hide || r.width < innerWidth * 0.5 || r.height < 40 || r.bottom <= 0 || r.top >= innerHeight || r.bottom > composerTop() - 8;
      b.style.display = bad ? 'none' : '';
    }
  }

  function scan() {
    if (hideEnv()) { placeAll(); return; }
    var els = document.querySelectorAll('div,span,p,a,strong,b');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el.children.length !== 0) continue;
      var name = (el.textContent || '').trim();
      if (!FILE_RE.test(name)) continue;
      var r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 10) continue;
      var card = el.parentElement;
      for (var d = 0; d < 6 && card && card !== document.body; d++) {
        var cr = card.getBoundingClientRect();
        if (cr.width > innerWidth * 0.6 && cr.height >= 56 && cr.height <= 190) {
          var ct = card.textContent || '';
          if (/[A-Za-z]:[\\/]/.test(ct)) break;          // 查看器标题栏
          if (card.querySelector(BTN)) break;            // 已有
          if (!card.querySelector('svg,img')) break;     // 必须有图标
          addBtn(card, name);
          break;
        }
        card = card.parentElement;
      }
    }
    placeAll();
  }

  // 点击拦截：按下就下载，preventDefault 阻断卡片打开查看器
  function hit(e) {
    var path = e.composedPath ? e.composedPath() : [];
    for (var i = 0; i < path.length; i++) {
      if (path[i] && path[i].getAttribute && path[i].getAttribute('data-dshm-dl')) return path[i];
    }
    var t = e.target;
    if (t && t.nodeType === 3) t = t.parentElement;
    return t && t.closest ? t.closest(BTN) : null;
  }

  function onDown(e) {
    var b = hit(e);
    if (!b) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    var name = '';
    try { name = (b.parentElement && b.parentElement.textContent || '').trim(); } catch (x) {}
    // 用卡片里的文件名：从卡片文本中提取 name
    var card = b.__card;
    var fname = '';
    if (card) {
      var m = (card.textContent || '').match(/[^\s\/\\:*?"<>|]{1,120}\.[A-Za-z0-9]{1,12}/);
      if (m) fname = m[0];
    }
    if (!fname) fname = name;
    startDownload(b, fname);
  }

  window.addEventListener('pointerdown', onDown, true);
  window.addEventListener('touchstart', onDown, { capture: true, passive: false });
  ['pointerup', 'touchend', 'click'].forEach(function (t) {
    window.addEventListener(t, function (e) { if (hit(e)) { e.preventDefault(); e.stopPropagation(); } }, true);
  });

  var timer = null;
  function schedule() { if (timer) return; timer = setTimeout(function () { timer = null; try { scan(); } catch (e) {} }, 300); }
  window.addEventListener('resize', schedule, { passive: true });
  window.addEventListener('scroll', function () { placeAll(); }, { capture: true, passive: true });
  setInterval(function () { if (!document.hidden) { scan(); } }, 4000);
  try { new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true }); } catch (e) {}
  scan();

  // ---------- 诊断探针：把输入区/工具条的真实 class 链上报 ----------
  (function () {
    function rep(payload) {
      try {
        fetch('/__m/diag', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload), credentials: 'same-origin' }).catch(function () {});
      } catch (e) {}
    }
    var seen = {};
    function chainOf(el, n) {
      var out = [];
      var p = el;
      for (var i = 0; i < (n || 8) && p && p !== document.body; i++) {
        var cs = getComputedStyle(p);
        out.push(p.tagName + '.' + String(p.className || '').slice(0, 80)
          + ' (' + Math.round(p.getBoundingClientRect().width) + 'x' + Math.round(p.getBoundingClientRect().height)
          + ' ' + cs.display + ' ' + cs.flexWrap + ')');
        p = p.parentElement;
      }
      return out.join(' <- ');
    }
    function probe() {
      try {
        var anchors = ['提问引导', '白刃破甲', 'UNIT-02', '清洗面板', 'Hook 拦截'];
        for (var k = 0; k < anchors.length; k++) {
          var all = document.querySelectorAll('div,span,button,label');
          for (var i = 0; i < all.length; i++) {
            var el = all[i];
            if (el.children.length > 3) continue;
            if ((el.textContent || '').indexOf(anchors[k]) < 0) continue;
            if ((el.textContent || '').length > 60) continue;
            var ch = chainOf(el, 10);
            if (seen[ch]) continue;
            seen[ch] = 1;
            rep({ type: 'adprobe', anchor: anchors[k], chain: ch, ts: Date.now() });
            break;
          }
        }
        var ta = document.querySelector('textarea, div[contenteditable="true"]');
        if (ta) {
          var ch2 = chainOf(ta, 10);
          if (!seen['TA' + ch2]) { seen['TA' + ch2] = 1; rep({ type: 'adprobe', anchor: 'textarea', chain: ch2, ts: Date.now() }); }
        }
        // 所有含 toolbar/control/trailing 字样的 class
        var names = {};
        var es = document.querySelectorAll('*');
        for (var j = 0; j < es.length; j++) {
          var cn = String(es[j].className || '');
          if (/toolbar|control|trailing|composer|inputbar/i.test(cn)) {
            if (!names[cn.slice(0, 80)]) {
              names[cn.slice(0, 80)] = 1;
              rep({ type: 'adprobe', anchor: 'classname', chain: es[j].tagName + '.' + cn.slice(0, 120), ts: Date.now() });
            }
          }
        }
      } catch (e) {}
    }
    setInterval(probe, 3000);
    probe();
  })();

})();

// ---------- Android composer 重排 (ported from iOS)（2026-12-16 晚，按用户要求） ----------
// 需求：隐藏 白刃破甲v2(图一) 和 UNIT-02模型选择(图二)；Hook 拦截 移到 UNIT-02 原位；
// 回退/清洗面板(图四) + 46%上下文表/发送键(图五) 移到第二行空余处。
// ported from iOS mobile.js — 仅 Android 生效
(function () {
  function tx(e) { return (e.textContent || '').replace(/\s+/g, ' ').trim(); }
  function rootFromEditable() {
    var ta = document.querySelector('[contenteditable="true"]');
    if (!ta) return null;
    var e = ta;
    for (var i = 0; i < 8 && e; i++) {
      var c = String(e.className || '');
      if (c.indexOf('GRgSLq_root') >= 0) return e;
      e = e.parentElement;
    }
    return null;
  }
  function whitePill(root) {
    var cands = Array.from(root.querySelectorAll('span,div')).filter(function (e) {
      return tx(e).replace(/\s/g, '') === '白刃破甲v2' && e.getBoundingClientRect().width >= 60;
    });
    if (!cands.length) return null;
    var el = cands[0];
    while (el.parentElement && tx(el.parentElement).replace(/\s/g, '') === '白刃破甲v2'
           && el.parentElement.getBoundingClientRect().width <= 140) el = el.parentElement;
    return el;
  }
  function ctxMeter(root) {
    var dock = root.parentElement ? root.parentElement.querySelector('[class*="_dock"]') : null;
    if (!dock) return null;
    var b = Array.from(dock.querySelectorAll('button')).filter(function (x) { return /^\d+%$/.test(tx(x)); })[0];
    if (!b) return null;
    return b.closest('[class*="_root"]') || b;
  }
  function apply() {
    try {
      var root = rootFromEditable();
      if (!root) return;
      var tools = root.querySelector('[class*="_tools"]');
      if (!tools) return;
      var chip = root.querySelector('.u2-chip');
      if (chip) chip.style.display = 'none';
      var wp = whitePill(root);
      if (wp) wp.style.display = 'none';

      // Hook 拦截 → 原来 UNIT-02 的位置（chip 前）
      var hook = root.querySelector('.xsdsh-clean-switch-items');
      if (hook && chip && chip.parentNode) {
        if (hook.parentNode !== chip.parentNode || hook.nextElementSibling !== chip) {
          chip.parentNode.insertBefore(hook, chip);
        }
      }

      // 回退 / 清洗面板 / 46% 上下文表 / 发送键 → 移到 tools 尾（第二行空余）
      var rewind = root.querySelector('.xsdsh-rewind-wrap');
      var clean = root.querySelector('.xsdsh-clean-switch-wrap');
      [rewind, clean].forEach(function (el) {
        if (el && el.parentNode !== tools) { tools.appendChild(el); }
      });

      // ---- 最终布局（2026-12-16 22:50 用户指定）----
      // 行1: + 截图 相册 Hook 提问引导 完全权限
      // 行2: 回退 清洗面板 模型列表 麦克风 自动朗读
      // dock: 统计 · 上下文% · 发送
      var dockEl = root.parentElement ? root.parentElement.querySelector('[class*="_dock"]') : null;
      var meter = root.querySelector('[class*="A6Bq1a_root"]') || ctxMeter(root);
      var send = root.querySelector('[class*="_primary"]');
      var std = root.querySelector('[class*="_standardControls"]');
      var modes = root.querySelector('[class*="_modes"]');
      var mic = root.querySelector('button[aria-label*="语音输入"]') || root.querySelector('button[aria-label*="语音"]');
      var model = root.querySelector('[class*="_9r0rkG_root"]');
      var tts = root.querySelector('.dsh-tts-auto-pill');
      var addBtn = root.querySelector('[class*="_add"]');
      var shot = root.querySelector('.dsh-shot-root');
      var photo = root.querySelector('.dsh-photo-root');

      // 模型列表 → 麦克风前面
      if (model && mic && model.parentNode !== mic.parentNode) { try { mic.parentNode.insertBefore(model, mic); } catch (e) {} }
      // 发送 → 原来模型列表的位置（standardControls）
      if (std && send && send.parentNode !== std) { try { std.appendChild(send); } catch (e) {} }
      if (send) { try { send.style.position = 'relative'; send.style.top = '-30px'; } catch (e) {} }
      var _tr = root.querySelector('[class*="_trailing"]');
      if (_tr) { try { _tr.style.marginBottom = '-20px'; } catch (e) {} }
      // 上下文 → 回 dock 原位
      if (dockEl && meter && meter.parentNode !== dockEl) { try { dockEl.appendChild(meter); } catch (e) {} }

      if (tools) {
        try {
          var items = [];
          (function rec(el) {
            for (var i = 0; i < el.children.length; i++) {
              var c = el.children[i];
              var cs = getComputedStyle(c);
              if (cs.display === 'contents') rec(c);
              else if (c.getBoundingClientRect().width > 0) items.push(c);
            }
          })(tools);
          var qa = Array.from(tools.querySelectorAll('div')).filter(function (e) {
            return tx(e).indexOf('提问引导') >= 0 && e.getBoundingClientRect().width >= 120 && e.getBoundingClientRect().width <= 200;
          })[0] || null;
          var seq = [addBtn, shot, photo, hook, qa, modes, rewind, clean, mic, tts, model];
          items.forEach(function (it) { it.style.order = '999'; });
          seq.forEach(function (el, i) { if (el) el.style.order = String(i); });
        } catch (e) {}
      }
    } catch (e) {}
  }
  setInterval(apply, 1200);
  setTimeout(apply, 800);
})();
