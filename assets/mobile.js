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


  // ---------------------------------------------------------------- 文件下载转存到手机
  //
  // 背景：DSH 生成的文件保存在运行它的电脑上。网页里的下载按钮最终是一个
  //   GET /api/file?path=...&load=<token>
  // 的请求。iOS 的 WKWebView 不会像 Safari 那样把这种响应存成文件，
  // 所以点下载没反应。
  //
  // 做法：拦下所有指向 /api/file 的点击/新窗口，在页面里用 fetch 取回字节，
  // 转 base64，通过已有的原生通道 dshmSave 交给 App，
  // App 会弹出系统分享面板 —— 可以「存储到文件」「存照片」「发微信」等。
  (() => {
    const isFileUrl = (u) => typeof u === 'string' && /\/api\/file(\?|$)/.test(u);

    const ab2b64 = (buf) => {
      const bytes = new Uint8Array(buf);
      let bin = '';
      const CH = 0x8000;
      for (let i = 0; i < bytes.length; i += CH) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
      }
      return btoa(bin);
    };

    const nameFromHeaders = (cd) => {
      if (!cd) return '';
      // 优先 filename*=UTF-8''xxx
      let m = /filename\*=UTF-8''([^;]+)/i.exec(cd);
      if (m) { try { return decodeURIComponent(m[1].trim().replace(/^"|"$/g, '')) } catch (e) {} }
      m = /filename="?([^";]+)"?/i.exec(cd);
      return m ? m[1].trim() : '';
    };

    const nameFromUrl = (u) => {
      try {
        const url = new URL(u, location.href);
        const p = url.searchParams.get('path') || url.searchParams.get('name') || '';
        const base = p.split(/[\\/]/).pop();
        if (base) return decodeURIComponent(base);
      } catch (e) {}
      return '';
    };

    const send = (name, b64) => {
      try {
        window.webkit.messageHandlers.dshmSave.postMessage({ name: name || 'download.bin', data: b64 });
        return true;
      } catch (e) { return false; }
    };

    const toast = (msg) => {
      try {
        let el = document.getElementById('dshm-dl-toast');
        if (!el) {
          el = document.createElement('div');
          el.id = 'dshm-dl-toast';
          el.style.cssText = 'position:fixed;left:50%;bottom:88px;transform:translateX(-50%);z-index:2147483000;' +
            'background:rgba(0,0,0,.82);color:#fff;font-size:13px;padding:8px 14px;border-radius:10px;' +
            'pointer-events:none;transition:opacity .25s;max-width:80vw;text-align:center';
          document.body.appendChild(el);
        }
        el.textContent = msg;
        el.style.opacity = '1';
        clearTimeout(el._t);
        el._t = setTimeout(() => { el.style.opacity = '0'; }, 2200);
      } catch (e) {}
    };

    let busy = false;
    const saveFromUrl = async (url, suggested) => {
      if (busy) return;
      busy = true;
      toast('正在取回文件…');
      try {
        const res = await fetch(url, { credentials: 'include' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const blob = await res.blob();
        const buf = await blob.arrayBuffer();
        const b64 = ab2b64(buf);
        const name = suggested || nameFromHeaders(res.headers.get('content-disposition')) || nameFromUrl(url) || 'download.bin';
        if (!send(name, b64)) throw new Error('no bridge');
        toast('已取回：' + name);
      } catch (e) {
        toast('取回失败：' + (e && e.message ? e.message : e));
      } finally {
        busy = false;
      }
    };

    // 1) 点击拦截：<a href="/api/file?...">
    document.addEventListener('click', (ev) => {
      // 新版 App 用原生 WKDownload 直接落盘（支持大文件），这里让开。
      if (window.__DSHM_NATIVE_DL__) return;
      return; // 已交给原生下载/DSH 自带按钮，JS 不再抢
      try {
        const path = ev.composedPath ? ev.composedPath() : [];
        let anchor = null;
        for (const n of path) {
          if (n && n.tagName === 'A' && n.href) { anchor = n; break; }
        }
        if (!anchor) {
          const t = ev.target;
          anchor = t && t.closest ? t.closest('a[href]') : null;
        }
        if (!anchor) return;
        const href = anchor.getAttribute('href') || anchor.href || '';
        if (!isFileUrl(anchor.href || href)) return;
        ev.preventDefault();
        ev.stopPropagation();
        saveFromUrl(anchor.href || href, anchor.getAttribute('download') || '');
      } catch (e) {}
    }, true);

    // 2) window.open 拦截
    const _open = window.open;
    window.open = function (url) {
      if (window.__DSHM_NATIVE_DL__) return _open.apply(this, arguments);
      return _open.apply(this, arguments); // 不再拦截 window.open
      try {
        if (isFileUrl(String(url))) { saveFromUrl(String(url)); return null; }
      } catch (e) {}
      return _open.apply(this, arguments);
    };

    // 暴露给后面的「每张图片/每个文件链接加保存按钮」用
    try { window.__dshmSaveUrl = saveFromUrl; window.__dshmSaveFile = (u, n) => saveFromUrl(u, n || ''); } catch (e) {}
  })();



  // ---------------------------------------------------------------- 给图片 / 文件链接加「保存」按钮
  //
  // DSH 的对话界面本身没有下载按钮：文件要么是内嵌图片，要么是 /api/file 链接。
  // 这里自动给每个这样的图片加一个 ⤓ 角标、给每个链接加一个「保存」小按钮，
  // 点了就通过原生通道把文件存到手机（分享面板）。
  (() => {
    const mark = 'data-dshm-dlbtn';

    const save = (url, name) => {
      try {
        if (typeof window.__dshmSaveUrl === 'function') { window.__dshmSaveUrl(url, name || ''); }
      } catch (e) {}
    };

    const isFileUrl = (u) => typeof u === 'string' && /\/api\/file(\?|$)/.test(u);

    const addImgBtn = (img) => {
      if (!img || img.getAttribute(mark)) return;
      const src = img.currentSrc || img.src || '';
      // 图片在 DSH 里多是 blob: 地址（预览时 createObjectURL 出来），
      // 也可能是 data: 内联。两种都要能保存，不能只认 /api/file。
      const isBlob = /^blob:/i.test(src);
      const isData = /^data:image\//i.test(src);
      if (!(isFileUrl(src) || isBlob || isData)) return;
      // 只给「真正的照片/大图」加角标：
      // 文件卡片的 WPS/Word 类型图标、菜单里的小图标都只有几十像素，
      // 之前在这些图标上也加了 ⤓，结果点下载下到的是图标本身。
      const nw = img.naturalWidth || 0;
      const nh = img.naturalHeight || 0;
      const cw = img.clientWidth || 0;
      if (nw < 200 || nh < 200 || cw < 120) return;
      img.setAttribute(mark, '1');
      let imgName = 'image.png';
      const m = /^data:image\/([a-z0-9.+-]+)/i.exec(src);
      if (m) {
        const ext = m[1].toLowerCase().replace('jpeg', 'jpg').replace('svg+xml', 'svg');
        imgName = 'image.' + ext;
      }
      const par = img.parentElement;
      if (!par) return;
      try {
        const cs = getComputedStyle(par);
        if (cs.position === 'static') par.style.position = 'relative';
      } catch (e) {}
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '⤓';
      btn.title = '保存到手机';
      btn.style.cssText = 'position:absolute;top:6px;left:6px;z-index:2147482000;width:26px;height:26px;'
        + 'border-radius:50%;border:none;background:rgba(0,0,0,.62);color:#fff;font-size:17px;line-height:30px;'
        + 'text-align:center;padding:0;box-shadow:0 1px 4px rgba(0,0,0,.4)';
      // 先拦住 pointerdown / touchstart：DSH 的图片预览是在这些阶段触发的，
      // 只拦 click 的话，点了角标仍会弹出大图。
      btn.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); }, true);
      btn.addEventListener('touchstart', (e) => { e.preventDefault(); e.stopPropagation(); }, { capture: true, passive: false });
      btn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); save(src, imgName); }, true);
      par.appendChild(btn);
    };

    const addLinkBtn = (a2) => {
      if (!a2 || a2.getAttribute(mark)) return;
      const href = a2.href || a2.getAttribute('href') || '';
      if (!isFileUrl(href)) return;
      a2.setAttribute(mark, '1');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '⤓ 保存';
      btn.title = '保存到手机';
      btn.setAttribute('data-dshm-linkbtn', '1');
      btn.style.cssText = 'margin-left:6px;padding:2px 8px;border-radius:6px;border:1px solid #4a4a4a;'
        + 'background:rgba(255,255,255,.08);color:#ddd;font-size:12px;vertical-align:middle';
      btn.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        save(href, a2.getAttribute('download') || '');
      }, true);
      try { a2.insertAdjacentElement('afterend', btn); } catch (e) { a2.parentElement && a2.parentElement.appendChild(btn); }
    };

    // 只给「href 里带 path= 且以真实文件扩展名结尾」的链接加按钮。
    // 这样文件卡片的链接会命中，菜单项/图标/图片链接不会。
    const addFileLinkBtn = (a2) => {
      if (!a2 || a2.getAttribute('data-dshm-filebtn')) return;
      let p0 = '';
      try { p0 = new URL(a2.href, location.href).searchParams.get('path') || ''; } catch (e) { return; }
      if (!/\.[A-Za-z0-9]{2,6}$/.test(p0)) return;
      // 排除纯图片链接（图片有自己的角标逻辑）
      if (/\.(png|jpe?g|gif|webp|bmp|heic)$/i.test(p0)) return;
      a2.setAttribute('data-dshm-filebtn', '1');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '⤓';
      btn.title = '下载到手机';
      btn.style.cssText = 'margin-left:8px;width:30px;height:30px;border-radius:50%;border:none;'
        + 'background:rgba(0,0,0,.62);color:#fff;font-size:17px;line-height:30px;text-align:center;padding:0;vertical-align:middle';
      btn.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); }, true);
      btn.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        const url = a2.href;
        try {
          if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.dshmDownload) {
            window.webkit.messageHandlers.dshmDownload.postMessage({ url });
          } else if (typeof window.__dshmSaveUrl === 'function') {
            window.__dshmSaveUrl(url);
          }
        } catch (err) {}
      }, true);
      try { a2.insertAdjacentElement('afterend', btn); } catch (e) {}
    };

    const enhance = () => {
      // 只给图片加保存角标；文件链接交给 DSH 自带的「下载」按钮。
      // 之前给所有 a[href] 都加按钮，导致满屏 ⤓，已去掉。
      document.querySelectorAll('button[data-dshm-linkbtn]').forEach((b) => b.remove());
      document.querySelectorAll('img').forEach(addImgBtn);
      // 清理历史遗留的「链接按钮」，避免和卡片按钮重复
      document.querySelectorAll('button[data-dshm-filebtn]').forEach((b) => b.remove());
    };

    let tmr = null;
    const schedule = () => { if (tmr) return; tmr = setTimeout(() => { tmr = null; try { enhance(); } catch (e) {} }, 300); };
    window.addEventListener('resize', schedule, { passive: true });
    let n = 0;
    const iv = setInterval(() => { schedule(); if (++n >= 20) clearInterval(iv); }, 1000);
    try { new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true }); } catch (e) {}
    schedule();
  })();


  // ---------------------------------------------------------------- 「文件」入口按钮
  //
  // 手机上没有「下载电脑文件」的入口。这里在右上角放一个很小、半透明的 📁 按钮，
  // 点一下打开代理自带的文件浏览页（/__m/files），可以逐层进目录、点文件下载。
  // 只由代理注入，电脑端完全不受影响。
  (() => {
    // 这个悬浮入口已停用：DSH 自己的文件卡片就带下载按钮，
    // 悬浮 📁 反而挡视线、还容易和 DSH 图标重叠。需要文件浏览时用 /__m/files。
    const old = document.getElementById('dshm-files-btn');
    if (old) old.remove();
    return;
    const btn = document.createElement('button');
    btn.id = 'dshm-files-btn';
    btn.type = 'button';
    btn.textContent = '📁';
    btn.title = '电脑文件（下载到手机）';
    btn.style.cssText = 'position:fixed;right:8px;top:92px;z-index:2147481900;width:38px;height:38px;'
      + 'border-radius:12px;border:1px solid rgba(255,255,255,.18);background:rgba(20,22,28,.72);'
      + 'color:#e8ece8;font-size:18px;line-height:38px;text-align:center;padding:0;'
      + 'backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);box-shadow:0 2px 8px rgba(0,0,0,.35)';
    btn.addEventListener('click', async (e) => {
      e.preventDefault(); e.stopPropagation();
      try {
        const r = await fetch('/__m/files', { credentials: 'include' });
        const ct = (r.headers.get('content-type') || '').toLowerCase();
        if (r.ok && ct.indexOf('text/html') >= 0) {
          location.href = '/__m/files';
        } else {
          alert('电脑端代理还没加载新版本。\n请双击桌面「安装后台守护(双击)」，UAC 点「是」重启一次，然后再点 📁。');
        }
      } catch (err) {
        alert('打不开文件页：' + (err && err.message ? err.message : err));
      }
    }, true);
    document.body.appendChild(btn);
  })();


  // ---------------------------------------------------------------- 文件查看器里的「下载到手机」
  //
  // DSH 打开文件后会显示一个查看器，顶部会显示完整路径（例如
  // D:\Ai\DSH\逆向模式\123.docx）。卡片本身没有下载键，
  // 这里在查看器里放一个「⤓ 下载到手机」按钮，按顶部那个路径把文件传回手机。
  (() => {
    const PATH_RE = /[A-Za-z]:\\[^\s<>"']{1,240}?\.[A-Za-z0-9]{2,6}/;

    const findHeaderPath = () => {
      const all = document.querySelectorAll('div,span,p,h1,h2,h3,a');
      for (const el of all) {
        if (!el.textContent || el.children.length > 2) continue;
        const t = el.textContent.trim();
        if (t.length > 260) continue;
        const m = PATH_RE.exec(t);
        if (!m) continue;
        const r = el.getBoundingClientRect();
        // 只认屏幕顶部（查看器标题栏）里出现的路径，聊天正文里的路径不算
        if (r.top >= 0 && r.top < 170 && r.height > 0 && r.height < 90) return m[0];
      }
      return '';
    };

    const findHeaderEl = () => {
      // 只在「文件查看器」里显示：聊天页的输入框是可见的；
      // 查看器里聊天只是被隐藏，元素还在 DOM 里 —— 必须判断"是否真的可见"。
      const composer = document.querySelector('textarea, div[contenteditable="true"]');
      if (composer) {
        const cr = composer.getBoundingClientRect();
        const visible = composer.offsetParent !== null
          && cr.width > 60 && cr.height > 12
          && cr.bottom > 0 && cr.top < window.innerHeight;
        if (visible) return null;
      }
      const all = document.querySelectorAll('div,span,p,h1,h2,h3,a');
      for (const el of all) {
        if (!el.textContent || el.children.length > 2) continue;
        const t = el.textContent.trim();
        if (t.length > 260) continue;
        const m = PATH_RE.exec(t);
        if (!m) continue;
        const r = el.getBoundingClientRect();
        if (r.top >= 0 && r.top < 170 && r.height > 0 && r.height < 90) return { el, path: m[0], rect: r };
      }
      return null;
    };

    const ensureBtn = () => {
      // 查看器里的按钮已停用：改为只保留文件卡片上的那一个，避免重复
      const oldV = document.getElementById('dshm-viewer-dl');
      if (oldV) oldV.remove();
      return;
      const existing = document.getElementById('dshm-viewer-dl');
      const hit = findHeaderEl();
      if (!hit) { if (existing) existing.remove(); return; }
      // 已有按钮时也要重新定位（SPA 路由切换、横竖屏变化都会换位置）
      const place = (el, rect) => {
        // 找这一行里最靠左的那个工具栏图标（⚠），把下载按钮放到它左边
        let leftMost = 0;
        try {
          const cands = document.querySelectorAll('svg, button, [role="button"], [role="switch"]');
          const xs = [];
          for (const c of cands) {
            if (c === el) continue;
            const r0 = c.getBoundingClientRect();
            if (r0.width < 8 || r0.height < 8) continue;
            if (r0.top < rect.top - 14 || r0.top > rect.bottom + 20) continue;
            if (r0.left < window.innerWidth * 0.45) continue;   // 只看右半边的图标
            xs.push(r0.left);
          }
          if (xs.length) leftMost = Math.min.apply(null, xs);
        } catch (e) {}
        el.style.right = '';
        if (leftMost > 0) {
          el.style.left = Math.max(8, leftMost - 80) + 'px';
        } else {
          el.style.left = '';
          el.style.right = '210px';
        }
        el.style.top = Math.max(6, rect.top + (rect.height - 30) / 2) + 'px';
      };

      if (existing) {
        existing.setAttribute('data-path', hit.path);
        try { place(existing, hit.rect); } catch (e) {}
        return;
      }

      const btn = document.createElement('button');
      btn.id = 'dshm-viewer-dl';
      btn.type = 'button';
      btn.setAttribute('data-path', hit.path);

      btn.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        const p0 = btn.getAttribute('data-path') || '';
        if (!p0) return;
        const url = new URL('/api/file?path=' + encodeURIComponent(p0), location.href).href;
        const prev = btn.textContent;
        btn.textContent = '…';
        setTimeout(() => { try { btn.textContent = prev; } catch (x) {} }, 1200);
        try {
          const h = window.webkit && window.webkit.messageHandlers;
          if (h && h.dshmDownload) {
            h.dshmDownload.postMessage({ url });
          } else if (typeof window.__dshmSaveUrl === 'function') {
            window.__dshmSaveUrl(url);
          } else {
            location.href = url;
          }
        } catch (err) {
          try { location.href = url; } catch (x) {}
        }
      }, true);
      btn.textContent = '⤓';
      btn.title = '下载到手机';
      // 默认样式：像工具条上的小图标
      btn.style.cssText = 'flex:0 0 auto;width:34px;height:34px;margin-left:6px;border-radius:8px;'
        + 'border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.06);color:#e8ece8;'
        + 'font-size:17px;line-height:32px;text-align:center;padding:0';

      // 兜底：贴在路径同一高度、右侧
      btn.style.position = 'fixed';
      place(btn, hit.rect);
      btn.style.width = '30px';
      btn.style.height = '30px';
      btn.style.lineHeight = '28px';
      btn.style.fontSize = '16px';
      btn.style.zIndex = '2147483600';
      btn.style.pointerEvents = 'auto';
      btn.style.touchAction = 'manipulation';
      btn.style.background = 'rgba(255,255,255,.10)';
      btn.style.borderColor = 'rgba(255,255,255,.22)';
      document.body.appendChild(btn);
    };;

    let t = null;
    const schedule = () => { if (t) return; t = setTimeout(() => { t = null; try { ensureBtn(); } catch (e) {} }, 250); };
    window.addEventListener('resize', schedule, { passive: true });
    let n = 0;
    const iv = setInterval(() => { schedule(); }, 1500);
    try { new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true }); } catch (e) {}
    schedule();
  })();


  // ---------------------------------------------------------------- 文件卡片下载按钮
  //
  // DSH 的文件卡片（图四那种：图标 + 123.docx + "Word 文档，正文内容为 123" + 右侧 WPS 按钮）
  // 本身没有下载键。这里在卡片右侧加一个 ⤓，点它把文件传回手机。
  // 做法：找"纯文件名"叶子节点 -> 向上找宽卡片容器 -> 从页面文字里找同名完整路径 -> /api/file。
  (() => {
    const FILE_RE = /^[^\n\r\/:*?"<>|]{1,120}\.(docx|doc|xlsx|xls|pptx|ppt|pdf|zip|rar|7z|tar\.gz|md|txt|csv|json|mp4|mov|mp3|wav|png|jpg|jpeg)$/i;

    const findPathFor = (name) => {
      const text = document.body ? document.body.innerText : '';
      const re = new RegExp('([A-Za-z]:\\\\[^\\n\\r]*?' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'i');
      const m = re.exec(text || '');
      return m ? m[1].trim() : '';
    };

    const addCardBtn = (card, name, pathText) => {
      if (!card) return;
      if (card.querySelector('button[data-dshm-cardbtn]')) return;
      card.setAttribute('data-dshm-card', '1');
      card.setAttribute('data-dshm-card', '1');
      try { const cs = getComputedStyle(card); if (cs.position === 'static') card.style.position = 'relative'; } catch (e) {}

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '⤓';
      btn.title = '下载到手机';
      btn.style.cssText = 'position:absolute;right:96px;top:50%;transform:translateY(-50%);'
        + 'width:34px;height:34px;border-radius:9px;border:1px solid rgba(255,255,255,.22);'
        + 'background:rgba(255,255,255,.10);color:#e8ece8;font-size:17px;line-height:32px;text-align:center;padding:0;z-index:5';
      btn.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        const p0 = btn.getAttribute('data-path') || pathText || findPathFor(name);
        if (!p0) { alert('没找到这个文件的完整路径'); return; }
        const url = new URL('/api/file?path=' + encodeURIComponent(p0), location.href).href;
        const prev = btn.textContent;
        btn.textContent = '…';
        setTimeout(() => { try { btn.textContent = prev; } catch (x) {} }, 1200);
        try {
          const h = window.webkit && window.webkit.messageHandlers;
          if (h && h.dshmDownload) h.dshmDownload.postMessage({ url });
          else if (typeof window.__dshmSaveUrl === 'function') window.__dshmSaveUrl(url);
          else location.href = url;
        } catch (err) { try { location.href = url; } catch (x) {} }
      }, true);
      btn.setAttribute('data-path', pathText || '');
      btn.setAttribute('data-dshm-cardbtn', '1');
      card.appendChild(btn);
    };

    const scan = () => {
      const leaves = document.querySelectorAll('div,span,p,a,strong,b');
      for (const el of leaves) {
        if (el.children.length !== 0) continue;
        const name = (el.textContent || '').trim();
        if (!FILE_RE.test(name)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 40 || r.height < 10) continue;
        // 向上找卡片：宽度超过屏幕 60%，高度 50~170
        let card = el.parentElement;
        for (let i = 0; i < 6 && card && card !== document.body; i++) {
          const cr = card.getBoundingClientRect();
          if (cr.width > window.innerWidth * 0.6 && cr.height >= 36 && cr.height <= 190) {
            addCardBtn(card, name, findPathFor(name));
            break;
          }
          card = card.parentElement;
        }
      }
    };

    let t = null;
    const schedule = () => { if (t) return; t = setTimeout(() => { t = null; try { scan(); } catch (e) {} }, 400); };
    window.addEventListener('resize', schedule, { passive: true });
    setInterval(schedule, 2000);
    // 强制清理：查看器工具栏那个旧按钮不再需要
    setInterval(() => { const e = document.getElementById('dshm-viewer-dl'); if (e) e.remove(); }, 500);
    try { new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true }); } catch (e) {}
    schedule();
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
