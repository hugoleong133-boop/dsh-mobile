window.__DSHM_JS_V = 'rb-20261206-1';
/*
 * dsh-mobile 注入脚本。
 * 不 hook DSH 的 store，不拦截 fetch——只补浏览器环境缺的那几块：
 *   1. 标记"独立窗口"，让 CSS 挂安全区（Safari 主屏幕 与 App 内 WKWebView 都要判）
 *   2. visualViewport 高度同步，键盘弹起时输入框不被遮
 *   3. 从后台恢复时触发一次 DSH 自己的重连（它监听 online 事件）
 *   4. 布局探针：找出横向越界的元素并回报给电脑，用于定位窄屏适配问题
 */
(() => {
  const root = document.documentElement;

  // 诊断：页面里每次调用 confirm/alert/prompt 都回报电脑（只记录，不改变行为）。
  // 用来判断「删除会话没反应」到底是 confirm 没被调，还是弹窗没显示。
  if (!window.__dshmDialogHooked) {
    window.__dshmDialogHooked = true;
    const report = (kind, text) => {
      try {
        fetch('/__m/diag', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'dialog',
            kind,
            text: String(text).slice(0, 300),
            href: location.href,
            ts: Date.now(),
          }),
          credentials: 'same-origin',
        }).catch(() => {});
      } catch { /* 上报失败不影响页面 */ }
    };
    const origConfirm = window.confirm;
    window.confirm = function (msg) {
      report('confirm', msg);
      return origConfirm.apply(this, arguments);
    };
    const origAlert = window.alert;
    window.alert = function (msg) {
      report('alert', msg);
      return origAlert.apply(this, arguments);
    };
    const origPrompt = window.prompt;
    if (origPrompt) {
      window.prompt = function (msg, def) {
        report('prompt', msg);
        return origPrompt.apply(this, arguments);
      };
    }
  }

  // Safari「添加到主屏幕」时 navigator.standalone === true；
  // App 里的 WKWebView 里它是 undefined，只能靠 window.webkit 区分——
  // 之前漏了这条判断，导致 App 内安全区 CSS 一直没生效。
  const inWebView = !!(window.webkit && window.webkit.messageHandlers);
  const standalone = window.navigator.standalone === true
    || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);

  if (inWebView) root.dataset.dshmWebview = '1';
  if (standalone || inWebView) root.dataset.dshmStandalone = '1';

  const vv = window.visualViewport;
  if (vv) {
    const sync = () => {
      root.style.setProperty('--dshm-viewport-height', `${Math.round(vv.height)}px`);
      const shrunk = vv.height + 80 < window.innerHeight;
      if (shrunk) root.dataset.dshmKeyboard = '1';
      else delete root.dataset.dshmKeyboard;
    };
    vv.addEventListener('resize', sync, { passive: true });
    vv.addEventListener('scroll', sync, { passive: true });
    sync();
  }

  // 手机切回前台时套接字多半已断，DSH 的 ConnectionController 听 online 才立刻重试，
  // 但 iOS 从后台恢复不一定派发 online，这里补一次。
  const wake = () => {
    if (document.visibilityState !== 'visible') return;
    if (window.navigator.onLine === false) return;
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('focus'));
  };
  document.addEventListener('visibilitychange', wake, { passive: true });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) wake();
  });

  // 双击缩放会让长会话页抖，禁掉 dblclick 缩放但保留双指缩放
  let lastTouch = 0;
  document.addEventListener('touchend', (event) => {
    const now = Date.now();
    if (now - lastTouch <= 300 && event.touches.length === 0) event.preventDefault();
    lastTouch = now;
  }, { passive: false });

  // ---------------------------------------------------------------- 会话删除兜底
  //
  // dsh-session-delete-cascade 的流程是：
  //   POST /session-delete-cascade/plan  →  window.confirm(...)  →  POST /delete
  // WKWebView 里原生 confirm 若不可用会同步返回 false，插件立刻 return，
  // 表现就是「点了没反应」。这里在页面层直接接管这个按钮：
  // 自己弹确认框、自己调 plan/delete，完全不依赖 App 的原生弹窗能力。
  //
  // mobile.js 由代理注入，改完刷新页面即可生效，不需要重装 App。

  const CASCADE_ATTR = 'data-dsh-cascade-delete';
  const CASCADE_BASE = '/session-delete-cascade';

  async function cascadePost(path, body) {
    const response = await fetch(new URL(CASCADE_BASE + path, window.location.origin).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
      credentials: 'same-origin',
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      throw new Error((payload && payload.message) || ('HTTP ' + response.status));
    }
    return payload;
  }

  /** 页面内自绘确认框。返回 Promise<boolean>，不依赖 window.confirm。 */
  function dshmAsk(title, message, okLabel) {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.setAttribute('data-dshm-modal', '1');
      overlay.style.cssText = [
        'position:fixed', 'inset:0', 'z-index:2147483000',
        'background:rgba(0,0,0,.55)', 'display:flex',
        'align-items:center', 'justify-content:center',
        'padding:24px', '-webkit-backdrop-filter:blur(2px)', 'backdrop-filter:blur(2px)',
      ].join(';');

      const card = document.createElement('div');
      card.style.cssText = [
        'max-width:360px', 'width:100%', 'border-radius:16px',
        'background:#1d1d21', 'color:#e8e8ea', 'padding:20px',
        'box-shadow:0 12px 40px rgba(0,0,0,.5)',
        'font:15px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif',
      ].join(';');

      const heading = document.createElement('div');
      heading.textContent = title;
      heading.style.cssText = 'font-size:17px;font-weight:600;margin-bottom:10px';

      const body = document.createElement('div');
      body.textContent = message;
      body.style.cssText = 'white-space:pre-wrap;color:#a8a8b0;font-size:14px;max-height:45vh;overflow:auto';

      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:10px;justify-content:flex-end;margin-top:18px';

      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.textContent = '取消';
      cancel.style.cssText = 'padding:10px 18px;border-radius:10px;border:1px solid #3a3a42;background:transparent;color:#c8c8d0;font-size:15px';

      const ok = document.createElement('button');
      ok.type = 'button';
      ok.textContent = okLabel || '确定';
      ok.style.cssText = 'padding:10px 18px;border-radius:10px;border:none;background:#d94a4a;color:#fff;font-size:15px;font-weight:600';

      const done = (value) => {
        overlay.remove();
        resolve(value);
      };
      cancel.addEventListener('click', (e) => { e.stopPropagation(); done(false); });
      ok.addEventListener('click', (e) => { e.stopPropagation(); done(true); });
      overlay.addEventListener('click', (e) => { if (e.target === overlay) done(false); });

      row.appendChild(cancel);
      row.appendChild(ok);
      card.appendChild(heading);
      card.appendChild(body);
      card.appendChild(row);
      overlay.appendChild(card);
      document.body.appendChild(overlay);
    });
  }

  function dshmToast(text) {
    const el = document.createElement('div');
    el.setAttribute('data-dshm-toast', '1');
    el.textContent = text;
    el.style.cssText = [
      'position:fixed', 'left:50%', 'bottom:calc(24px + env(safe-area-inset-bottom,0px))',
      'transform:translateX(-50%)', 'z-index:2147483001',
      'max-width:86vw', 'padding:12px 18px', 'border-radius:12px',
      'background:rgba(30,30,34,.96)', 'color:#e8e8ea',
      'font:14px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif',
      'white-space:pre-wrap', 'box-shadow:0 8px 30px rgba(0,0,0,.45)',
    ].join(';');
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 5200);
  }

  let cascadeBusy = false;

  async function handleCascadeClick(button) {
    if (cascadeBusy) return;
    cascadeBusy = true;
    const sessionId = button.getAttribute(CASCADE_ATTR);
    try {
      const plan = await cascadePost('/plan', { sessionId });
      const nodes = (plan && plan.nodes) || [];
      const children = Math.max(0, nodes.length - 1);
      const live = nodes.filter((node) => node.live === true).length;
      const label = (plan && plan.root && plan.root.title) || sessionId;

      const scope = children > 0
        ? '这会一并删除它的 ' + children + ' 个子会话（共 ' + nodes.length + ' 个），并清除磁盘日志、投影缓存与工作区记录，不可恢复。'
        : '这会清除该会话的磁盘日志、投影缓存与工作区记录，不可恢复。';
      const liveNote = live > 0
        ? '\n\n其中 ' + live + ' 个正在运行：确认后会先停止它们的回合，再执行删除。'
        : '';

      const ok = await dshmAsk(
        '删除会话「' + label + '」？',
        scope + liveNote + '\n\n继续？',
        '删除',
      );
      if (!ok) return;

      const report = await cascadePost('/delete', {
        sessionId,
        dryRun: false,
        includeLive: true,
        allowSelf: true,
        protectSessionId: null,
      });

      const removed = (report && report.removed) || [];
      const skipped = (report && report.skipped) || [];
      const failed = ((report && report.nodes) || []).filter((node) => (node.errors || []).length > 0);

      if (removed.length > 0) {
        const nested = Math.max(0, removed.length - 1);
        const tail = nested > 0 ? '，连同 ' + nested + ' 个子会话' : '';
        const warn = failed.length > 0
          ? '\n' + failed.length + ' 个未能完全清理：' + failed.map((node) => node.id).join(', ')
          : '';
        dshmToast('已删除「' + label + '」' + tail + warn + '\n若它是当前会话，刷新页面后消失');
        return;
      }

      const reasons = skipped.length > 0
        ? skipped.map((item) => item.id + ' — ' + item.reason).join('\n')
        : failed.length > 0
          ? failed.map((node) => node.id + ' — ' + (node.errors || []).join('; ')).join('\n')
          : 'host 未报告任何可删除的产物';
      dshmToast('没有删除任何会话：\n' + reasons);
    } catch (error) {
      dshmToast('删除失败：' + ((error && error.message) || String(error)));
    } finally {
      cascadeBusy = false;
    }
  }

  // 捕获阶段先于 React 的委托处理，拦下插件的 confirm 路径
  document.addEventListener('click', (event) => {
    const node = event.target;
    if (!node || !node.closest) return;
    const button = node.closest('[' + CASCADE_ATTR + ']');
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    void handleCascadeClick(button);
  }, true);

  // ---------------------------------------------------------------- 音频解锁
  //
  // iOS 上 AudioContext 初始是 suspended，必须有用户手势才能跑起来。
  // TTS 插件在「回复结束」时自动播放，那一刻没有手势 → 声音被丢弃。
  // 这里 hook 构造函数，把所有实例记下来，在任何触摸/点击时统一 resume。

  (() => {
    const Native = window.AudioContext || window.webkitAudioContext;
    if (!Native) return;

    const live = [];
    const wrap = function (...args) {
      const ctx = new Native(...args);
      live.push(ctx);
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      return ctx;
    };
    wrap.prototype = Native.prototype;
    try {
      window.AudioContext = wrap;
      window.webkitAudioContext = wrap;
    } catch { /* 只读就保持原样 */ }

    const unlock = () => {
      for (const ctx of live) {
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      }
    };
    for (const ev of ['touchstart', 'touchend', 'pointerdown', 'click', 'keydown']) {
      document.addEventListener(ev, unlock, { passive: true, capture: true });
    }
    // 长时间停在前台时也补一次，防止被后台打断后不再恢复
    setInterval(unlock, 2500);
  })();



  // ---------------------------------------------------------------- 输入区溢出自动修复
  //
  // 插件（如「提问引导」）往输入框工具行里加控件后，窄屏放不下，整行会顶出卡片，
  // 按钮"飞"到卡片外面。前端是 CSS Modules 哈希类名，写死选择器不稳，
  // 所以这里按"谁溢出就给谁换行"来修，不依赖类名。
  (() => {
    const isRowNoWrap = (el) => {
      const cs = getComputedStyle(el);
      return (cs.display === 'flex' || cs.display === 'inline-flex') &&
             (cs.flexDirection === 'row' || cs.flexDirection === 'row-reverse') &&
             cs.flexWrap === 'nowrap';
    };

    const fixOnce = () => {
      // 找最大的可编辑区
      let editor = null;
      let best = 0;
      document.querySelectorAll('div[contenteditable="true"], textarea').forEach((el) => {
        const r = el.getBoundingClientRect();
        const a = r.width * r.height;
        if (a > best) { best = a; editor = el; }
      });
      if (!editor || best < 4000) return;

      // 往上找"卡片"（有圆角、够宽的第一个祖先）
      let card = editor;
      for (let i = 0; i < 8 && card && card !== document.body; i++) {
        const cs = getComputedStyle(card);
        const r = card.getBoundingClientRect();
        const radius = parseFloat(cs.borderTopLeftRadius) || 0;
        if (radius >= 6 && r.width >= 200) break;
        card = card.parentElement;
      }
      if (!card || card === document.body) return;

      card.style.maxWidth = '100%';
      card.style.boxSizing = 'border-box';

      // 卡内任何水平溢出的一行 -> 允许换行
      card.querySelectorAll('*').forEach((el) => {
        if (!isRowNoWrap(el)) return;
        if (el.scrollWidth > el.clientWidth + 2) {
          el.style.flexWrap = 'wrap';
          el.style.rowGap = '6px';
          el.style.columnGap = '6px';
          el.style.maxWidth = '100%';
          el.style.minWidth = '0';
          Array.prototype.forEach.call(el.children, (c) => {
            c.style.minWidth = '0';
            c.style.flexShrink = '0';
          });
        }
      });
    };

    let timer = null;
    const schedule = () => {
      if (timer) return;
      timer = setTimeout(() => { timer = null; try { fixOnce(); } catch (e) {} }, 150);
    };

    window.addEventListener('resize', schedule, { passive: true });
    window.addEventListener('orientationchange', schedule, { passive: true });

    let ticks = 0;
    const iv = setInterval(() => { schedule(); if (++ticks >= 15) clearInterval(iv); }, 1000);

    try {
      new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    } catch (e) {}

    schedule();
  })();


  // ---------------------------------------------------------------- 隐藏右下角悬浮按钮
  //
  // Xsdsh-purge 在窗口右下角放了一个固定悬浮按钮 .xsdsh-launch
  // （position:fixed; right:16px; bottom:16px）。
  // 手机上它会挡住输入区/发送键，需要隐藏；桌面端不经过本代理，不受影响。
  // 只隐藏这一个悬浮按钮，其它入口（工具行「清洗面板」、页签/首页 chip）保持原样。
  (() => {
    const hideOnce = () => {
      document.querySelectorAll('.xsdsh-launch, [data-testid="Xsdsh-purge-launch"]').forEach((el) => {
        el.style.display = 'none';
        el.setAttribute('data-dshm-hidden', '1');
      });
    };
    let timer = null;
    const schedule = () => {
      if (timer) return;
      timer = setTimeout(() => { timer = null; try { hideOnce(); } catch (e) {} }, 150);
    };
    window.addEventListener('resize', schedule, { passive: true });
    let ticks = 0;
    const iv = setInterval(() => { schedule(); if (++ticks >= 20) clearInterval(iv); }, 800);
    try { new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-open', 'class', 'style'] }); } catch (e) {}
    schedule();
  })();

  // ---------------------------------------------------------------- 文件卡片下载按钮（唯一实现）
  //
  // 只做一件事：在聊天里的「文件卡片」右侧（WPS 按钮左边）放一个 ⤓。
  // 点它 → 从当前对话文字里找到该文件的完整路径 → 请求 /api/file?path=... →
  // 交给 App 原生下载（没有原生通道时用 base64 兜底）→ 系统分享面板保存到「文件」。
  //
  // 之前试过的其它入口（链接按钮 / 查看器工具栏 / 悬浮按钮 / 图片角标）已全部删除。
  (() => {
    const FILE_RE = /^[^\n\r\/:*?"<>|]{1,120}\.(docx|doc|xlsx|xls|pptx|ppt|pdf|zip|rar|7z|tar\.gz|md|txt|csv|json|mp4|mov|mp3|wav)$/i;

    const b64 = (buf) => {
      const bytes = new Uint8Array(buf);
      let bin = '';
      const CH = 0x8000;
      for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
      return btoa(bin);
    };

    const saveUrl = async (url, name) => {
      try {
        const h = window.webkit && window.webkit.messageHandlers;
        if (h && h.dshmDownload) { h.dshmDownload.postMessage({ url }); return; }
        const res = await fetch(url, { credentials: 'include' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const buf = await res.arrayBuffer();
        const cd = res.headers.get('content-disposition') || '';
        let fn = name || 'download.bin';
        const m1 = /filename\*=UTF-8''([^;]+)/i.exec(cd);
        const m2 = /filename="?([^";]+)"?/i.exec(cd);
        if (m1) { try { fn = decodeURIComponent(m1[1]); } catch (e) {} }
        else if (m2) fn = m2[1];
        if (h && h.dshmSave) h.dshmSave.postMessage({ name: fn, data: b64(buf) });
        else location.href = url;
      } catch (e) { try { location.href = url; } catch (x) {} }
    };

    const findPath = (name) => {
      try {
        const text = document.body ? document.body.innerText : '';
        const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp('([A-Za-z]:\\\\[^\\n\\r]*?' + esc + ')', 'i');
        const m = re.exec(text || '');
        return m ? m[1].trim() : '';
      } catch (e) { return ''; }
    };

    const addBtn = (card, name) => {
      if (card.querySelector('button[data-dshm-cardbtn]')) return;
      try { const cs = getComputedStyle(card); if (cs.position === 'static') card.style.position = 'relative'; } catch (e) {}
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('data-dshm-cardbtn', '1');
      btn.textContent = '⤓';
      btn.title = '保存到手机';
      // 挂在 body 上、用 fixed 跟着卡片走：
      // 卡片内部可能有透明覆盖层，放在里面会点不到。
      btn.style.cssText = 'position:fixed;'
        + 'width:36px;height:36px;border-radius:10px;border:1px solid rgba(255,255,255,.25);'
        + 'background:rgba(255,255,255,.10);color:#e8ece8;font-size:18px;line-height:34px;text-align:center;padding:0;'
        + 'z-index:2147483000;pointer-events:auto';
      btn.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        const p0 = findPath(name);
        if (!p0) { alert('没找到「' + name + '」的完整路径'); return; }
        const prev = btn.textContent;
        btn.textContent = '…';
        setTimeout(() => { try { btn.textContent = prev; } catch (x) {} }, 1200);
        saveUrl(new URL('/api/file?path=' + encodeURIComponent(p0), location.href).href, name);
      }, true);
      btn.__dshmCard = card;
      document.body.appendChild(btn);
    };

    // 让 fixed 按钮跟随卡片位置
    setInterval(() => {
      try {
        document.querySelectorAll('button[data-dshm-cardbtn]').forEach((b) => {
          const card = b.__dshmCard;
          if (!card || !document.body.contains(card)) { b.remove(); return; }
          const r = card.getBoundingClientRect();
          if (r.width < 10 || r.bottom < 0 || r.top > window.innerHeight) { b.style.display = 'none'; return; }
          b.style.display = '';
          b.style.left = Math.max(8, r.right - 150) + 'px';
          b.style.top = Math.round(r.top + r.height / 2 - 18) + 'px';
        });
      } catch (e) {}
    }, 400);

    const scan = () => {
      const els = document.querySelectorAll('div,span,p,a,strong,b');
      for (const el of els) {
        if (el.children.length !== 0) continue;
        const name = (el.textContent || '').trim();
        if (!FILE_RE.test(name)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 40 || r.height < 10) continue;
        let card = el.parentElement;
        for (let i = 0; i < 6 && card && card !== document.body; i++) {
          const cr = card.getBoundingClientRect();
          if (cr.width > window.innerWidth * 0.6 && cr.height >= 36 && cr.height <= 190) {
            // 关键：如果「卡片」里含盘符路径（D:\...），它其实是文件查看器的标题栏，
            // 不是聊天里的文件卡片。之前正是这里把查看器标题里的 123.pdf 当成文件名，
            // 把按钮挂到了查看器工具栏 —— 这就是那个怎么都删不掉的 ⤓。
            const ct = card.textContent || '';
            // 必须是真正的文件卡片：里面有「文档/文件/表格…」这类描述文字，
            // 并且不含盘符路径（查看器标题栏会含）。
            if (/[A-Za-z]:[\\/]/.test(ct)) break;
            if (!/(文档|文件|表格|演示文稿|压缩包|来自电脑|Word|PDF|Excel|PPT)/.test(ct)) break;
            addBtn(card, name);
            break;
          }
          card = card.parentElement;
        }
      }
    };

    let tmr = null;
    const schedule = () => { if (tmr) return; tmr = setTimeout(() => { tmr = null; try { scan(); } catch (e) {} }, 400); };
    window.addEventListener('resize', schedule, { passive: true });
    setInterval(schedule, 2000);
    try { new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true }); } catch (e) {}
    schedule();
  })();

  // ---------------------------------------------------------------- 隐藏查看器 iframe 里的旧按钮
  //
  // 根因：文件查看器是一个 iframe（独立文档），它内部加载的是**缓存的旧 mobile.js**。
  // 主文档改代码、改 CSS 都进不去；用 JS 删元素又会和旧脚本互相抢（闪烁）。
  // 办法：从主文档往同源 iframe 的 document 里注入一段 <style>，只隐藏不删除。
  (() => {
    const CSS_TEXT = '#dshm-viewer-dl,[title="下载到手机"]{display:none!important;visibility:hidden!important;'
      + 'width:0!important;height:0!important;opacity:0!important;pointer-events:none!important}';

    const inject = () => {
      let frames = [];
      try { frames = Array.prototype.slice.call(document.querySelectorAll('iframe')); } catch (e) {}
      for (const f of frames) {
        try {
          const d = f.contentDocument;
          if (!d) continue;
          if (d.getElementById('dshm-hide-dl-style')) continue;
          const st = d.createElement('style');
          st.id = 'dshm-hide-dl-style';
          st.textContent = CSS_TEXT;
          (d.head || d.documentElement).appendChild(st);
        } catch (e) {}
      }
    };

    setInterval(inject, 800);
    inject();
  })();

  // ---------------------------------------------------------------- 下载按钮探针（诊断用）
  //
  // 目的：搞清楚查看器里那个 ⤓ 到底是什么元素、由谁创建、在哪一层文档里。
  // 找到后把 outerHTML 和父链上报到 /__m/diag，服务端可见。
  (() => {
    const reported = new Set();
    const report = (payload) => {
      try {
        fetch('/__m/diag', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          credentials: 'same-origin',
        }).catch(() => {});
      } catch (e) {}
    };

    const inspectDoc = (doc, where) => {
      if (!doc) return;
      let els = [];
      try { els = Array.prototype.slice.call(doc.querySelectorAll('[title="下载到手机"],#dshm-viewer-dl,button')); } catch (e) {}
      for (const el of els) {
        try {
          const txt = (el.textContent || '').trim();
          const title = el.getAttribute('title') || '';
          const r0 = el.getBoundingClientRect();
          const inTop = r0.top > -20 && r0.top < 220 && r0.width >= 16 && r0.width <= 90 && r0.height >= 16 && r0.height <= 90;
          const isCandidate = inTop || el.id === 'dshm-viewer-dl' || title.indexOf('下载到手机') >= 0 || txt === '⤓';
          if (!isCandidate) continue;
          const key = where + '|' + (el.outerHTML || '').slice(0, 120);
          if (reported.has(key)) continue;
          reported.add(key);
          const chain = [];
          let p = el;
          for (let i = 0; i < 8 && p; i++) {
            chain.push(p.tagName + (p.id ? '#' + p.id : '') + '.' + String(p.className || '').slice(0, 60));
            p = p.parentElement;
          }
          report({
            type: 'dlprobe',
            where,
            href: location.href,
            html: (el.outerHTML || '').slice(0, 600),
            text: txt.slice(0, 60),
            title: title.slice(0, 60),
            chain: chain.join(' <- '),
            ts: Date.now(),
          });
        } catch (e) {}
      }
    };

    const probe = () => {
      inspectDoc(document, 'top');
      try {
        document.querySelectorAll('iframe').forEach((f, i) => {
          try { inspectDoc(f.contentDocument, 'iframe[' + i + '] ' + (f.src || '')); } catch (e) {}
        });
      } catch (e) {}
    };

    setInterval(probe, 2000);
    probe();
  })();

  // ---------------------------------------------------------------- 录音结束通知
  //
  // 原生侧只有在网页真正请求麦克风时才把音频会话切到 playAndRecord，
  // 录音结束必须切回 playback —— 否则蓝牙会一直停在 HFP 窄带，
  // 之后播放 TTS 就会「炸音」。
  // 这里包装 getUserMedia，在音轨 ended 或被 stop() 时通知原生。
  (() => {
    const post = () => {
      try {
        if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.dshmMicEnd) {
          window.webkit.messageHandlers.dshmMicEnd.postMessage(1);
        }
      } catch (e) { /* 非 App 环境忽略 */ }
    };

    const md = navigator.mediaDevices;
    if (md && typeof md.getUserMedia === 'function') {
      const orig = md.getUserMedia.bind(md);
      md.getUserMedia = function (constraints) {
        return orig(constraints).then((stream) => {
          try {
            stream.getTracks().forEach((track) => {
              track.addEventListener('ended', post);
            });
          } catch (e) {}
          return stream;
        });
      };
    }

    // 很多录音实现是调 track.stop()，它不会触发 ended 事件
    if (typeof MediaStreamTrack !== 'undefined' && MediaStreamTrack.prototype && MediaStreamTrack.prototype.stop) {
      const origStop = MediaStreamTrack.prototype.stop;
      MediaStreamTrack.prototype.stop = function () {
        try { origStop.call(this); } finally { post(); }
      };
    }
  })();
  // ---------------------------------------------------------------- 语音面板几何诊断
  //
  // 「按住说话」面板是 bairen-persona 插件画的，几何由 composerBox() 每帧决定。
  // 出现「面板浮在输入框上方、比输入框高一倍」时，需要知道它到底量到了什么。
  // 面板出现时把三个矩形一次性报回电脑，比盲改 CSS 快得多。
  (() => {
    let reported = false;
    const tick = () => {
      const panel = document.getElementById('dsh-ptt-face');
      if (!panel || reported) return;
      const pr = panel.getBoundingClientRect();
      if (pr.width < 40) return;   // 还没真正布局

      const editors = Array.from(document.querySelectorAll('div[contenteditable="true"], textarea'));
      const editor = editors
        .map((el) => ({ el, r: el.getBoundingClientRect() }))
        .sort((a, b) => (b.r.width * b.r.height) - (a.r.width * a.r.height))[0];

      const mic = document.querySelector('[data-dsh-ptt]');
      const mr = mic ? mic.getBoundingClientRect() : null;

      reported = true;
      const rect = (r) => r ? {
        left: Math.round(r.left), top: Math.round(r.top),
        w: Math.round(r.width), h: Math.round(r.height),
      } : null;

      fetch('/__m/diag', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'ptt-geometry',
          patch: window.__BAIREN_PTT_PATCH__ || 'unknown',
          viewport: { w: window.innerWidth, h: window.innerHeight },
          panel: rect(pr),
          editor: editor ? rect(editor.r) : null,
          mic: rect(mr),
          hasMic: !!mic,
          secure: window.isSecureContext === true,
        }),
        credentials: 'same-origin',
      }).catch(() => {});
    };
    setInterval(tick, 1500);
  })();
  // ---------------------------------------------------------------- 布局探针
  const describe = (el) => {
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).slice(0, 3).join('.') : '';
    const id = el.id ? `#${el.id}` : '';
    return `${el.tagName.toLowerCase()}${id}${cls ? '.' + cls : ''}`;
  };

  /** 祖上有 overflow:hidden/auto/scroll 的，说明这块内容是被设计成裁剪的，不算溢出。 */
  const clippedByAncestor = (el) => {
    let p = el.parentElement;
    while (p && p !== document.body) {
      const s = getComputedStyle(p);
      if (s.overflowX === 'hidden' || s.overflowX === 'auto' || s.overflowX === 'scroll') return true;
      p = p.parentElement;
    }
    return false;
  };

  /** 只带结构，不带正文，避免把对话内容回传。 */
  const chainOf = (el, depth = 4) => {
    const out = [];
    let p = el.parentElement;
    for (let i = 0; i < depth && p && p !== document.documentElement; i += 1) {
      const s = getComputedStyle(p);
      const r = p.getBoundingClientRect();
      out.push({
        el: describe(p),
        rectW: Math.round(r.width),
        display: s.display,
        flexWrap: s.flexWrap,
        flexShrink: s.flexShrink,
        overflowX: s.overflowX,
        gap: s.gap,
      });
      p = p.parentElement;
    }
    return out;
  };

  const scanOverflow = () => {
    const vw = window.innerWidth;
    const found = [];
    const clipped = [];
    const nodes = document.querySelectorAll('body *');
    for (const el of nodes) {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const overRight = r.right - vw;
      const overLeft = -r.left;
      const worst = Math.max(overRight, overLeft);
      if (worst <= 1) continue;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') continue;

      const entry = {
        el: describe(el),
        over: Math.round(worst),
        dir: overRight >= overLeft ? 'right' : 'left',
        rect: { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        position: style.position,
        minWidth: style.minWidth,
        width: style.width,
        flexShrink: style.flexShrink,
        whiteSpace: style.whiteSpace,
      };

      // 左侧越界且整块在屏幕外 = 侧栏收起的正常表现，不算问题
      if (overRight <= 0) {
        clipped.push({ ...entry, why: 'offscreen-left' });
        continue;
      }
      if (clippedByAncestor(el)) {
        clipped.push({ ...entry, why: 'ancestor-clips' });
        continue;
      }
      entry.chain = chainOf(el);
      found.push(entry);
    }
    found.sort((a, b) => b.over - a.over);
    clipped.sort((a, b) => b.over - a.over);
    return {
      viewport: { w: vw, h: window.innerHeight, dpr: window.devicePixelRatio },
      mode: inWebView ? 'webview' : (standalone ? 'standalone' : 'safari'),
      scanned: nodes.length,
      overflowing: found.length,
      suppressed: clipped.length,
      worst: found.slice(0, 12),
      suppressedSample: clipped.slice(0, 8),
    };
  };

  /**
   * 专门量输入区那条工具条，不管它有没有溢出都回报。
   * 插件按钮是运行时注入的（回退/清洗面板/Hook 拦截/数据库/…），
   * 主 CSS 里查不到，只能这样拿真实结构与宽度。
   */
  const probeComposer = () => {
    const bar = document.querySelector('[class*="_trailing"]');
    if (!bar) return { found: false };
    const s = getComputedStyle(bar);
    const r = bar.getBoundingClientRect();
    const kids = Array.from(bar.children).slice(0, 14).map((c) => {
      const cr = c.getBoundingClientRect();
      const cs = getComputedStyle(c);
      return {
        el: describe(c),
        w: Math.round(cr.width),
        h: Math.round(cr.height),
        label: (c.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 12),
        display: cs.display,
        flexShrink: cs.flexShrink,
        marginLeft: cs.marginLeft,
        marginRight: cs.marginRight,
      };
    });
    const parent = bar.parentElement;
    const ps = parent ? getComputedStyle(parent) : null;
    return {
      found: true,
      el: describe(bar),
      rectW: Math.round(r.width),
      scrollW: bar.scrollWidth,
      overflowX: s.overflowX,
      flexWrap: s.flexWrap,
      flexShrink: s.flexShrink,
      gap: s.gap,
      minWidth: s.minWidth,
      parentEl: parent ? describe(parent) : null,
      parentDisplay: ps ? ps.display : null,
      parentFlexWrap: ps ? ps.flexWrap : null,
      parentRectW: parent ? Math.round(parent.getBoundingClientRect().width) : null,
      childCount: bar.children.length,
      children: kids,
      viewportW: window.innerWidth,
    };
  };

  /** 量一下安全区实际值：App 里 env() 应该有非零值，Safari 标签页里是 0。 */  const probeSafeArea = () => {
    const d = document.createElement('div');
    d.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;'
      + 'padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom);'
      + 'padding-left:env(safe-area-inset-left);padding-right:env(safe-area-inset-right);';
    document.body.appendChild(d);
    const s = getComputedStyle(d);
    const env = {
      top: s.paddingTop, bottom: s.paddingBottom, left: s.paddingLeft, right: s.paddingRight,
    };
    d.remove();
    const rootEl = document.getElementById('root');
    const rs = rootEl ? getComputedStyle(rootEl) : null;
    return {
      env,
      rootHeight: rs ? rs.height : 'n/a',
      rootPaddingBottom: rs ? rs.paddingBottom : 'n/a',
      rootPaddingTop: rs ? rs.paddingTop : 'n/a',
      standaloneFlag: root.dataset.dshmStandalone || 'none',
      webviewFlag: root.dataset.dshmWebview || 'none',
    };
  };

  /// 媒体能力快照：语音输入要求安全上下文，这里把判断依据一并上报，
  /// 免得每次靠猜「到底是 http 还是权限没给」。
  const capabilitySnapshot = () => {
    const ctx = window.AudioContext || window.webkitAudioContext;
    let ctxState = 'none';
    try {
      if (ctx) {
        const probe = new ctx();
        ctxState = probe.state;
        probe.close && probe.close();
      }
    } catch { ctxState = 'error'; }

    return {
      type: 'caps',
      jsBuild: (window.__DSHM_JS_V || 'unknown'),
      secureContext: window.isSecureContext === true,
      protocol: location.protocol,
      host: location.host,
      hasMediaDevices: !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia),
      hasAudioContext: !!ctx,
      audioContextState: ctxState,
      hasSpeechSynthesis: !!window.speechSynthesis,
      hasMediaRecorder: typeof MediaRecorder !== 'undefined',
      pttPatch: window.__BAIREN_PTT_PATCH__ || 'absent',
      pttMode: !!(window.__DSH_PTT_MODE__ && window.__DSH_PTT_MODE__.value),
      pttToggleReady: typeof window.__DSH_PTT_TOGGLE__ === 'function',
      mode: inWebView ? 'webview' : (standalone ? 'standalone' : 'safari'),
    };
  };

  const reportCapabilities = () => {
    try {
      fetch('/__m/diag', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(capabilitySnapshot()),
        credentials: 'same-origin',
      }).catch(() => {});
    } catch { /* 上报失败不影响页面 */ }
  };

  // 每次加载都报一次，成本很低，能直接看出当前通道有没有麦克风权限
  setTimeout(reportCapabilities, 1500);

  const report = () => {
    try {
      const data = scanOverflow();
      data.safeArea = probeSafeArea();
      data.composer = probeComposer();
      console.log('[dshm] overflow report', data);
      fetch('/__m/diag', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(data),
        credentials: 'same-origin',
      }).catch(() => {});
    } catch (err) {
      console.log('[dshm] probe failed', err);
    }
  };

  // 布局探针默认不自动跑：早期为了定位窄屏溢出才每次上报，
  // 问题解决后没必要长期往磁盘写。需要时在地址后加 #probe，
  // 或在 Safari 控制台里调 dshmProbe()。（confirm/alert 的上报不受影响，仍然常开）
  let fired = false;
  const schedule = () => {
    if (fired) return;
    fired = true;
    setTimeout(report, 3500);
  };
  window.dshmProbe = report;
  if (location.hash === '#probe') {
    if (document.readyState === 'complete') schedule();
    else window.addEventListener('load', schedule, { once: true });
  }
})();
