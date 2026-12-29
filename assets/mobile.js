window.__DSHM_JS_V = 'rb-20261206-2';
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

  // 只标记「键盘是否弹起」，不再用 visualViewport 高度去控制布局。
  // 之前用 --dshm-viewport-height 驱动容器高度：键盘弹出 / 从后台恢复时
  // vv.height 会先给一个过时的小值，导致输入框被顶到屏幕上方、下方留大片空白。
  // 高度统一交给 CSS 的 100dvh（系统会正确跟随键盘），这里只维护一个状态属性。
  const vv = window.visualViewport;
  if (vv) {
    let suppressUntil = 0;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') suppressUntil = Date.now() + 500;
    }, { passive: true });

    const sync = () => {
      if (Date.now() < suppressUntil) return;
      const shrunk = vv.height + 80 < window.innerHeight;
      if (shrunk) root.dataset.dshmKeyboard = '1';
      else delete root.dataset.dshmKeyboard;
    };
    vv.addEventListener('resize', sync, { passive: true });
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

  // ---------------------------------------------------------------- 文件卡片下载按钮 v3
  //
  // 目标（按用户要求）：
  //   · 只在「聊天里的文件卡片」内部出现一个 ⤓（嵌在卡片里，绝对定位，不随滚动漂移）
  //   · 点击 → 直接弹系统分享面板保存到手机
  //   · 绝不跳转文件查看器
  //
  // 实现要点：
  //   1) 按钮 absolute 塞进卡片内部 → 不移动
  //   2) document 捕获阶段拦截 pointerdown/touchstart/click，
  //      命中按钮就 stopImmediatePropagation → DSH 的卡片点击拿不到事件
  //   3) 下载通道：原生 dshmDownload → 否则 fetch+base64 → dshmSave；失败只 alert，不导航
  //   4) 卡片判定：必须含图标(svg/img)、高 56~190、含「文档/文件…」、不含盘符路径；每卡最多一个
  (() => {
    const FILE_RE = /^[^\n\r\/:*?"<>|]{1,120}\.[A-Za-z0-9]{1,12}$/;
    const BTN = 'button[data-dshm-carddl]';

    const b64 = (buf) => {
      const bytes = new Uint8Array(buf);
      let bin = '';
      const CH = 0x8000;
      for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
      return btoa(bin);
    };

    const pathFor = (name) => {
      try {
        const text = document.body ? document.body.innerText : '';
        const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp('([A-Za-z]:\\\\[^\\n\\r]*?' + esc + ')', 'i');
        const m = re.exec(text || '');
        return m ? m[1].trim() : '';
      } catch (e) { return ''; }
    };

    // 从页面元素自身的 href/src/data-* 里找 /api/file?path=...（比正文文字可靠）
    const findApiUrl = (name) => {
      const want = (name || '').toLowerCase();
      const docs = [document];
      try {
        document.querySelectorAll('iframe').forEach((f) => { try { if (f.contentDocument) docs.push(f.contentDocument); } catch (e) {} });
      } catch (e) {}
      for (const d of docs) {
        let els = [];
        try {
          els = d.querySelectorAll('a[href],iframe[src],img[src],object[data],[data-href],[data-url],[data-path]');
        } catch (e) { continue; }
        for (const el of els) {
          const cands = [el.getAttribute('href'), el.getAttribute('src'), el.getAttribute('data'),
                         el.getAttribute('data-href'), el.getAttribute('data-url'), el.getAttribute('data-path')];
          for (const c of cands) {
            if (!c) continue;
            try {
              const u = new URL(c, location.href);
              if (u.pathname.indexOf('/api/file') < 0) continue;
              const pth = u.searchParams.get('path') || '';
              if (pth && pth.toLowerCase().endsWith(want)) return u.href;
            } catch (e) {}
          }
        }
      }
      return '';
    };

    // 轻量本地预取：只在卡片子树里找 /api/file 链接（零网络请求）
    const findApiUrlScoped = (root, name) => {
      try {
        const want = (name || '').toLowerCase();
        const els = root.querySelectorAll('a[href],iframe[src],img[src],object[data],[data-href],[data-url],[data-path]');
        for (const el of els) {
          const cands = [el.getAttribute('href'), el.getAttribute('src'), el.getAttribute('data'),
                         el.getAttribute('data-href'), el.getAttribute('data-url'), el.getAttribute('data-path')];
          for (const c of cands) {
            if (!c) continue;
            try {
              const u = new URL(c, location.href);
              if (u.pathname.indexOf('/api/file') < 0) continue;
              const pth = u.searchParams.get('path') || '';
              if (pth && pth.toLowerCase().endsWith(want)) return u.href;
            } catch (e) {}
          }
        }
      } catch (e) {}
      return '';
    };

    // 下载进度浮层（纯本地 DOM，无网络开销）
    let _dlToast = null;
    const dlToast = (text) => {
      try {
        if (!_dlToast) {
          _dlToast = document.createElement('div');
          _dlToast.id = 'dshm-dl-toast';
          _dlToast.style.cssText = 'position:fixed;left:50%;bottom:80px;transform:translateX(-50%);'
            + 'background:rgba(0,0,0,.78);color:#fff;padding:8px 16px;border-radius:16px;font-size:13px;'
            + 'z-index:2147483000;pointer-events:none';
          document.body.appendChild(_dlToast);
        }
        _dlToast.textContent = text;
        _dlToast.style.display = '';
      } catch (e) {}
    };
    window.__dshmDlProgress = (p) => { try { dlToast('下载中 ' + Math.round(p * 100) + '%'); } catch (e) {} };
    window.__dshmDlDone = (err) => {
      try {
        dlToast(err ? '下载失败' : '已下载，正在打开…');
        setTimeout(() => { try { if (_dlToast) _dlToast.style.display = 'none'; } catch (e) {} }, 1800);
      } catch (e) {}
    };

    const report = (payload) => {
      try {
        fetch('/__m/diag', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload), credentials: 'same-origin' }).catch(() => {});
      } catch (e) {}
    };

    const runDownload = async (btn) => {
      const _h = window.webkit && window.webkit.messageHandlers;
      report({ type: 'cardbtntap', name: btn.getAttribute('data-name') || '',
        nativeFlag: !!window.__DSHM_NATIVE_DL__, hasDl: !!(_h && _h.dshmDownload),
        hasSave: !!(_h && _h.dshmSave),
        path: btn.getAttribute('data-path') || pathFor(btn.getAttribute('data-name') || ''),
        href: location.href, ts: Date.now() });
      const name = btn.getAttribute('data-name') || '';
      let url = btn.getAttribute('data-url') || findApiUrl(name);
      if (!url) {
        const p0 = btn.getAttribute('data-path') || pathFor(name)
          || (window.__dshmPathOf ? window.__dshmPathOf(name) : '');
        if (p0) {
          url = new URL('/api/file?path=' + encodeURIComponent(p0), location.href).href;
        } else {
          // 页面里取不到：让电脑端按文件名搜真实路径
          try {
            const r = await fetch('/__m/find?name=' + encodeURIComponent(name), { credentials: 'include' });
            const j = await r.json();
            const hit = j && j.results && j.results[0];
            if (hit && hit.path) {
              url = new URL('/api/file?path=' + encodeURIComponent(hit.path), location.href).href;
            }
          } catch (e) {}
          if (!url) { report({ type: 'cardbtnerr', name, reason: 'no-url', ts: Date.now() }); alert('没找到「' + name + '」的文件地址'); return; }
        }
      }
      report({ type: 'cardbtnurl', name, url: url.slice(0, 300), cached: (window.__dshmPathOf ? window.__dshmPathOf(name) : ''), ts: Date.now() });
      const prev = btn.textContent;
      btn.textContent = '…';
      try { dlToast('开始下载…'); } catch (e) {}
      try {
        const h = window.webkit && window.webkit.messageHandlers;
        if (window.__DSHM_NATIVE_DL__ && h && h.dshmDownload) {
          h.dshmDownload.postMessage({ url, name });
        } else if (h && h.dshmSave) {
          const res = await fetch(url, { credentials: 'include' });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          h.dshmSave.postMessage({ name, data: b64(await res.arrayBuffer()) });
          try { window.__dshmDlDone && window.__dshmDlDone(); } catch (e) {}
        } else {
          throw new Error('App 未提供保存通道');
        }
      } catch (err) {
        alert('下载失败：' + (err && err.message ? err.message : err));
      } finally {
        setTimeout(() => { try { btn.textContent = prev; } catch (x) {} }, 900);
      }
    };

    // —— 捕获阶段拦截，抢在 DSH 的卡片点击之前 ——
    const hitBtn = (e) => {
      try {
        const path = e.composedPath ? e.composedPath() : [];
        for (const n of path) {
          if (n && n.getAttribute && n.getAttribute('data-dshm-carddl')) return n;
        }
      } catch (x) {}
      let t = e.target;
      if (t && t.nodeType === 3) t = t.parentElement;
      return t && t.closest ? t.closest(BTN) : null;
    };
    // 关键：在 pointerdown / touchstart 阶段就直接执行下载，并 preventDefault。
    // preventDefault 会取消后续 click —— 而那正是 DSH 打开查看器的触发点，
    // 所以这样既不会跳查看器，也不需要再等 click。
    const trigger = (e) => {
      const b = hitBtn(e);
      if (!b) return;
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      report({ type: 'btnhit', name: b.getAttribute('data-name') || '', ts: Date.now() });
      if (Date.now() - (b.__lastTap || 0) < 900) return;
      b.__lastTap = Date.now();
      runDownload(b);
    };
    window.addEventListener('pointerdown', trigger, { capture: true, passive: false });
    window.addEventListener('touchstart', trigger, { capture: true, passive: false });
    ['pointerup', 'touchend', 'click'].forEach((type) => {
      window.addEventListener(type, (e) => {
        if (!hitBtn(e)) return;
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      }, { capture: true, passive: false });
    });

    // 诊断：把用户点到的「非我们按钮」的 HTML 上报，用来确认 DSH 自带按钮的结构
    window.addEventListener('pointerdown', (e) => {
      try {
        let t = e.target;
        if (t && t.nodeType === 3) t = t.parentElement;
        const b = t && t.closest ? t.closest('button,[role="button"],a') : null;
        if (!b) return;
        if (b.getAttribute && b.getAttribute('data-dshm-carddl')) return;
        const now = Date.now();
        if (now - (window.__tapInfoLast || 0) < 1200) return;
        window.__tapInfoLast = now;
        report({ type: 'tapinfo',
          html: (b.outerHTML || '').slice(0, 400),
          aria: b.getAttribute('aria-label') || '',
          title: b.getAttribute('title') || '',
          cls: String(b.className || '').slice(0, 100),
          ts: now });
      } catch (x) {}
    }, { capture: true, passive: true });

    // ---- 方案A 辅助：找卡片的「外层按钮行」，以及判断按钮该不该显示 ----
    const pickRow = (card) => {
      try {
        const cr = card.getBoundingClientRect();
        if (cr.width < 40) return null;
        const cands = [];
        const walk = (el, depth) => {
          if (!el || depth > 3) return;
          for (const ch of el.children) {
            const r = ch.getBoundingClientRect();
            const cs = getComputedStyle(ch);
            const isFlex = cs.display.indexOf('flex') >= 0;
            if (isFlex && r.width >= cr.width * 0.85 && r.height >= 30 && r.height <= 190) {
              cands.push({ el: ch, area: r.width * r.height });
            }
            walk(ch, depth + 1);
          }
        };
        walk(card, 0);
        // 取面积最小（最内层）的那一行，避免选到整页容器
        cands.sort((a, b) => a.area - b.area);
        return cands.length ? cands[0].el : null;
      } catch (e) { return null; }
    };

    // 文档预览面板是否正盖在聊天上
    const previewOpen = () => {
      try {
        const sel = '[class*="documentPreview"],[class*="document-preview"],[class*="previewPanel"],[class*="preview-panel"],[data-testid*="document-preview"]';
        const list = document.querySelectorAll(sel);
        for (const el of list) {
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          if (r.width > innerWidth * 0.5 && r.height > innerHeight * 0.5
              && cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0') return true;
        }
      } catch (e) {}
      return false;
    };

    // 当前选中的标签页如果是文件（标题以扩展名结尾），说明在文档预览页 → 一律隐藏
    const activeTabIsFile = () => {
      try {
        const tabs = document.querySelectorAll('[role="tab"][aria-selected="true"],[role="tab"][data-state="active"]');
        for (const tab of tabs) {
          const txt = (tab.textContent || '').trim();
          if (/\.(pdf|docx?|xlsx?|pptx?|txt|md|csv|zip|png|jpe?g|gif|webp|mp4|mov|mp3|wav)$/i.test(txt)) return true;
        }
      } catch (e) {}
      return false;
    };

    let envCache = { hide: false, at: 0 };
    const envHide = () => {
      const now = (window.performance && performance.now) ? performance.now() : Date.now();
      if (now - envCache.at < 500) return envCache.hide;
      let hide = false;
      try { hide = previewOpen() || activeTabIsFile(); } catch (e) {}
      envCache = { hide, at: now };
      return hide;
    };

    // 编辑框面板的上沿（只要按钮进到这个区域以下就隐藏，避免“浮”在编辑框上）
    const composerTop = () => {
      try {
        const inputs = document.querySelectorAll('textarea, div[contenteditable="true"]');
        let top = innerHeight;
        for (const el of inputs) {
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || r.width < 40 || r.height < 10) continue;
          let node = el, best = r.top;
          for (let i = 0; i < 6 && node && node !== document.body; i++) {
            const pr = node.getBoundingClientRect();
            if (pr.width > innerWidth * 0.5 && pr.height > 30) best = Math.min(best, pr.top);
            node = node.parentElement;
          }
          top = Math.min(top, best);
        }
        return top;
      } catch (e) { return innerHeight; }
    };

    const shouldShow = (card) => {
      try {
        if (!card || !document.body.contains(card)) return false;
        const r = card.getBoundingClientRect();
        // 虚拟列表的占位/离屏卡片：尺寸异常或不在视口，全部隐藏
        if (r.width < innerWidth * 0.5 || r.height < 40) return false;
        if (r.bottom <= 0 || r.top >= innerHeight) return false;
        if (previewOpen()) return false;
        if (activeTabIsFile()) return false;
        return true;
      } catch (e) { return false; }
    };

    // 兜底B：fixed 按钮用 rAF 每帧跟随
    let rafOn = false;
    const startRaf = () => {
      if (rafOn) return;
      rafOn = true;
      const loop = () => {
        try {
          const hide = envHide();
          const list = document.querySelectorAll(BTN);
          for (const b of list) {
            if (b.getAttribute('data-mode') !== 'fixed') continue;
            if (hide) { b.style.display = 'none'; continue; }
            if (b.__place) b.__place();
          }
        } catch (e) {}
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    };

    const probeOverlay = () => {
      try {
        const seen = window.__ovSeen || (window.__ovSeen = {});
        const vw = innerWidth, vh = innerHeight;
        const all = document.querySelectorAll('div,section,aside,main');
        for (const el of all) {
          const r = el.getBoundingClientRect();
          if (r.width < vw * 0.6 || r.height < vh * 0.6) continue;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
          const cls = String(el.className || '');
          const z = parseInt(cs.zIndex || '0', 10) || 0;
          const key = cls.slice(0, 80) + '|' + cs.position + '|' + z;
          if (seen[key]) continue;
          seen[key] = 1;
          report({ type: 'overlay', tag: el.tagName, cls: cls.slice(0, 120),
            pos: cs.position, z, w: Math.round(r.width), h: Math.round(r.height),
            href: location.href, ts: Date.now() });
        }
      } catch (e) {}
    };
    setInterval(() => { if (!document.hidden) probeOverlay(); }, 2500);

    const refreshAll = () => {
      const hide = envHide();
      document.querySelectorAll(BTN).forEach((b) => {
        const card = b.__card;
        if (!card || !document.body.contains(card)) { b.remove(); return; }
        b.style.display = hide ? 'none' : '';
      });
    };

    const add = (card, name) => {
      if (card.querySelector(BTN)) return;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('data-dshm-carddl', '1');
      btn.setAttribute('data-name', name);
      try { const lu = findApiUrlScoped(card, name); if (lu) btn.setAttribute('data-url', lu); } catch (e) {}
      btn.textContent = '⤓';
      btn.title = '保存到手机';
      // ---- 绝对定位在卡片内部（卡片强制 relative）----
      // 已验证：absolute 随内容滚动，不会像 fixed 那样漂移。
      try { card.style.position = 'relative'; } catch (err) {}
      btn.style.cssText = 'position:absolute;left:12px;right:auto;top:50%;transform:translateY(-50%);'
        + 'width:36px;height:36px;border-radius:10px;border:1px solid rgba(255,255,255,.25);'
        + 'background:rgba(255,255,255,.10);color:#e8ece8;font-size:18px;line-height:34px;'
        + 'text-align:center;padding:0;z-index:1';
      card.appendChild(btn);
      btn.setAttribute('data-mode', 'abs');
      btn.__card = card;
      btn.__place = () => {
        if (envHide()) { btn.style.display = 'none'; return; }
        let r;
        try { r = card.getBoundingClientRect(); } catch (e) { btn.style.display = 'none'; return; }
        if (r.width < innerWidth * 0.5 || r.height < 40) { btn.style.display = 'none'; return; }
        if (r.bottom > composerTop() - 8) { btn.style.display = 'none'; return; }
        btn.style.display = '';
        // 固定在卡片最左侧（参考图位置）。只改自身 left，不动布局。
        if (btn.style.left !== '12px') btn.style.left = '12px';
        if (btn.style.right !== 'auto') btn.style.right = 'auto';
      };

      report({ type: 'cardbtn', action: 'add', name, mode: btn.getAttribute('data-mode') || '?', href: location.href, ts: Date.now() });
      try {
        const list = [];
        card.querySelectorAll('button').forEach((b) => {
          if (b.getAttribute('data-dshm-carddl')) return;
          list.push({ html: (b.outerHTML || '').slice(0, 220),
            aria: b.getAttribute('aria-label') || '', title: b.getAttribute('title') || '',
            cls: String(b.className || '').slice(0, 80) });
        });
        report({ type: 'cardbtnlist', name, buttons: list, href: location.href, ts: Date.now() });
      } catch (e) {}
    };

    // 清理旧版遗留按钮（v2 的 fixed 按钮会跟着滚动乱飞）
    try {
      document.querySelectorAll('button[data-dshm-cardbtn], button[data-dshm-cardbtn2]').forEach((b) => b.remove());
    } catch (e) {}

    const scan = () => {
      // 只在「聊天页」生效：聊天页底部输入框可见；文件查看器里输入框不可见。
      const composer = document.querySelector('textarea, div[contenteditable="true"]');
      if (composer) {
        const cr = composer.getBoundingClientRect();
        const visible = composer.offsetParent !== null && cr.width > 60 && cr.height > 12
          && cr.bottom > 0 && cr.top < window.innerHeight;
        if (!visible) return;   // 查看器里不加按钮
      }

      let added = 0;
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
          if (cr.width > window.innerWidth * 0.6 && cr.height >= 56 && cr.height <= 190) {
            const ct = card.textContent || '';
            if (/[A-Za-z]:[\\/]/.test(ct)) break;                       // 查看器标题栏
            if (!card.querySelector('svg,img')) break;                   // 必须有图标，排除纯文字行
            if (card.querySelector(BTN)) break;                          // 每卡一个
            add(card, name); added++;
            break;
          }
          card = card.parentElement;
        }
      }
    };

    let tmr = null;
    const schedule = () => { if (tmr) return; tmr = setTimeout(() => { tmr = null; try { scan(); } catch (e) {} }, 300); };
    window.addEventListener('resize', schedule, { passive: true });
    setInterval(() => { if (!document.hidden) { scan(); refreshAll(); } }, 8000);
    setInterval(() => { if (!document.hidden) refreshAll(); }, 600);
    window.addEventListener('scroll', () => refreshAll(), { capture: true, passive: true });
    try { new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true }); } catch (e) {}
    scan();
  })();

  // ---------------------------------------------------------------- 文件名→真实路径 收集器
  //
  // 聊天列表是虚拟化的，滚出视口的消息 DOM 会被回收，正文里的「路径：D:\...」取不到。
  // 但文件在查看器里打开时，标题栏一定显示完整路径。
  // 所以：任何页面只要出现「盘符:\...\文件名.ext」，就把 文件名→路径 记到 localStorage，
  // 之后在聊天里点 ⤓ 直接查缓存，不再依赖当前 DOM。
  (() => {
    const KEY = 'dshm.paths.v1';
    const load = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch (e) { return {}; } };
    const save = (m) => { try { localStorage.setItem(KEY, JSON.stringify(m)); } catch (e) {} };

    const harvest = () => {
      try {
        const txt = document.body ? (document.body.textContent || '') : '';
        if (!txt || txt.indexOf(':') < 0) return 0;
        const re = /([A-Za-z]:\\[^\n\r"<>|]*?\.([A-Za-z0-9]{2,8}))(?![A-Za-z0-9])/g;
        const map = load();
        let m, n = 0;
        while ((m = re.exec(txt)) !== null) {
          const full = m[1].trim().replace(/[.,;，。；]+$/, '');
          const base = full.split(/[\\/]/).pop();
          if (!base || base.length > 120) continue;
          const k = base.toLowerCase();
          if (!map[k] || map[k].path !== full) { map[k] = { path: full, ts: Date.now() }; n++; }
        }
        if (n) save(map);
        return n;
      } catch (e) { return 0; }
    };

    window.__dshmPathOf = (name) => {
      const map = load();
      const hit = map[(name || '').toLowerCase()];
      return hit ? hit.path : '';
    };

    setInterval(() => { if (!document.hidden) harvest(); }, 6000);
    harvest();
  })();

  // ---------------------------------------------------------------- 录音结束通知
  //
  // 原生侧只有在网页真正请求麦克风时才把音频会话切到 playAndRecord，
  // 录音结束必须切回 playback —— 否则蓝牙会一直停在 HFP 窄带，
  // 之后播放 TTS 就会「炸音」。
  // 这里包装 getUserMedia，在音轨 ended 或被 stop() 时通知原生。
  (() => {
    // 2026-12-26：连续两次录音之间不要立刻把 AVAudioSession 切回 playback。
    // 第一次 stop() 立刻 post dshmMicEnd → 原生 applyPlayback() 把会话切 .playback；
    // 紧接着第二次 getUserMedia 时 WKUIDelegate 往往不再回调 beginRecording()，
    // 会话停在 .playback → 第二次录到静音 → 「未识别到语音」。
    // 改成延迟 12 秒再 post；这 12 秒内又有新的 getUserMedia 就取消这次切换。
    let endTimer = 0;
    const postNow = () => {
      endTimer = 0;
      try {
        if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.dshmMicEnd) {
          window.webkit.messageHandlers.dshmMicEnd.postMessage(1);
        }
      } catch (e) { /* 非 App 环境忽略 */ }
    };
    const post = () => {
      try {
        if (endTimer) clearTimeout(endTimer);
        endTimer = setTimeout(postNow, 12000);
      } catch (e) { postNow(); }
    };
    const cancelEnd = () => {
      try { if (endTimer) { clearTimeout(endTimer); endTimer = 0; } } catch (e) {}
    };

    const md = navigator.mediaDevices;
    if (md && typeof md.getUserMedia === 'function') {
      const orig = md.getUserMedia.bind(md);
      md.getUserMedia = function (constraints) {
        cancelEnd();
        return orig(constraints).then((stream) => {
          cancelEnd();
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
    setInterval(tick, 5000);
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

// ---------- iOS composer 重排（2026-12-16 晚，按用户要求） ----------
// 需求：隐藏 白刃破甲v2(图一) 和 UNIT-02模型选择(图二)；Hook 拦截 移到 UNIT-02 原位；
// 回退/清洗面板(图四) + 46%上下文表/发送键(图五) 移到第二行空余处。
// 只改 iOS 的 mobile.js（Android 用 mobile-android.js，不受影响）。
(function () {
  function tx(e) { return (e.textContent || '').replace(/\s+/g, ' ').trim(); }
  function rootFromEditable() {
    var ta = document.querySelector('[contenteditable="true"]');
    if (!ta) return null;
    var e = ta;
    for (var i = 0; i < 10 && e; i++) {
      var c = String(e.className || '');
      if (c.indexOf('_root') >= 0 && e.querySelector && e.querySelector('[class*="_tools"]')) return e;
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
      var mic = null;
      try {
        var _bs = root.querySelectorAll('button[aria-label]');
        for (var _i = 0; _i < _bs.length; _i++) {
          var _al = _bs[_i].getAttribute('aria-label') || '';
          if (/语音|語音|录音|錄音/.test(_al)) { mic = _bs[_i]; break; }
        }
      } catch (e) {}
      if (mic) { try { mic.setAttribute('data-dshm-mic', '1'); } catch (e) {} }
      var model = root.querySelector('[class*="_9r0rkG_root"]');
      var tts = root.querySelector('.dsh-tts-auto-pill');
      var addBtn = root.querySelector('[class*="_add"]');
      var shot = root.querySelector('.dsh-shot-root');
      var photo = root.querySelector('.dsh-photo-root');

      // 2026-12-26：不再搬动 React 自己的节点（搬走会在发送/插话重渲染时抛 removeChild 异常 → 编辑框消失）。
      // 改为 CSS display:contents 把 tools/trailing 拍平到 row，再用 order 排序；只插入我们自己的换行占位。
      var rowEl = root.querySelector('[class*="_row"]');
      if (rowEl && !root.querySelector('[data-dshm-break]')) {
        try {
          var brk = document.createElement('i');
          brk.setAttribute('data-dshm-break', '1');
          brk.style.cssText = 'flex-basis:100%;width:0;height:0;margin:0;padding:0;pointer-events:none;';
          rowEl.appendChild(brk);
        } catch (e) {}
      }
      var _tr = root.querySelector('[class*="_trailing"]');
      if (_tr) { try { _tr.style.marginBottom = '-20px'; _tr.setAttribute('data-dshm-trailing', '1'); } catch (e) {} }
      var _act = root.querySelector('[class*="_activity"]');
      if (_act) { try { _act.setAttribute('data-dshm-activity', '1'); } catch (e) {} }
      try {
        if (rowEl) rowEl.setAttribute('data-dshm-row', '1');
        if (tools) tools.setAttribute('data-dshm-tools', '1');
        if (std) std.setAttribute('data-dshm-std', '1');
        if (addBtn) addBtn.setAttribute('data-dshm-add', '1');
        if (shot) shot.setAttribute('data-dshm-shot', '1');
        if (photo) photo.setAttribute('data-dshm-photo', '1');
        if (modes) modes.setAttribute('data-dshm-modes', '1');
        if (tts) tts.setAttribute('data-dshm-tts', '1');
        if (model) model.setAttribute('data-dshm-model', '1');
        var _prs = Array.from(root.querySelectorAll('[class*="_primary"]'));
        if (_prs.length) {
          _prs.forEach(function (pr, i) {
            if (i === _prs.length - 1) { pr.setAttribute('data-dshm-send', '1'); pr.removeAttribute('data-dshm-primary-extra'); }
            else { pr.setAttribute('data-dshm-primary-extra', '1'); pr.removeAttribute('data-dshm-send'); }
          });
          try {
            if (_prs.length > 1) _prs[_prs.length - 1].style.setProperty('margin-left', '4px', 'important');
            else _prs[_prs.length - 1].style.removeProperty('margin-left');
          } catch (e) {}
        } else if (send) send.setAttribute('data-dshm-send', '1');
      } catch (e) {}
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
          if (qa) {
            qa.setAttribute('data-dshm-qa', '1');
            // 紧凑：隐藏「模糊时/复杂时/每次…」状态文字，只留「提问引导」
            Array.from(qa.querySelectorAll('span')).forEach(function (s) {
              var st = tx(s);
              if (st && st !== '提问引导' && st.length <= 4) { try { s.style.display = 'none'; } catch (e) {} }
            });
          }
          [addBtn, shot, photo, hook, qa, modes, rewind, clean, mic, tts, model, send].forEach(function (el) {
            if (el && el.style && el.style.order) { try { el.style.order = ''; } catch (e) {} }
          });
        } catch (e) {}
      }
    } catch (e) {}
  }
  // 立刻响应 React 重渲染（生成中/录音中结构会变），不必等 1.2s 轮询
  try {
    if (!window.__dshmComposerMO) {
      var _mo = new MutationObserver(function () {
        if (_mo._t) clearTimeout(_mo._t);
        _mo._t = setTimeout(apply, 80);
      });
      _mo.observe(document.body, { childList: true, subtree: true });
      window.__dshmComposerMO = _mo;
    }
  } catch (e) {}
  setInterval(apply, 400);
  setTimeout(apply, 300);
})();

// ---------- iOS composer 重排后位置探针 v3 ----------
(function () {
  if (sessionStorage.getItem('_iosComposerProbe3')) return;
  setTimeout(function () {
    try {
      var ta = document.querySelector('[contenteditable="true"]');
      if (!ta) return;
      var root = ta;
      for (var i = 0; i < 8 && root; i++) { if (String(root.className || '').indexOf('GRgSLq_root') >= 0) break; root = root.parentElement; }
      if (!root) return;
      var tools = root.querySelector('[class*="_tools"]');
      var out = [];
      if (tools) {
        Array.from(tools.children).forEach(function (el) {
          var r = el.getBoundingClientRect();
          out.push({ tag: el.tagName, c: String(el.className || '').slice(0, 60), t: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 18), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
        });
      }
      fetch('/__m/diag', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'iosprobe', v1: 3, vw: innerWidth, vh: innerHeight, toolsChildren: out }),
        credentials: 'same-origin' }).catch(function () {});
      sessionStorage.setItem('_iosComposerProbe3', '1');
    } catch (e) {}
  }, 4200);
})();

// ---------- iOS composer 重排后全树探针 v4（含 aria） ----------
(function () {
  if (sessionStorage.getItem('_iosComposerProbe4')) return;
  setTimeout(function () {
    try {
      var ta = document.querySelector('[contenteditable="true"]');
      if (!ta) return;
      var root = ta;
      for (var i = 0; i < 8 && root; i++) { if (String(root.className || '').indexOf('GRgSLq_root') >= 0) break; root = root.parentElement; }
      if (!root) return;
      var out = []; var seen = 0;
      function walk(el, d) {
        if (seen > 140 || d > 7) return;
        seen++;
        var r = el.getBoundingClientRect();
        out.push({ d: d, tag: el.tagName, c: String(el.className || '').slice(0, 70), a: (el.getAttribute && (el.getAttribute('aria-label') || '')) || '', t: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 18), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
        for (var j = 0; j < el.children.length; j++) walk(el.children[j], d + 1);
      }
      walk(root, 0);
      fetch('/__m/diag', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'iosprobe', v1: 4, vw: innerWidth, vh: innerHeight, items: out }),
        credentials: 'same-origin' }).catch(function () {});
      sessionStorage.setItem('_iosComposerProbe4', '1');
    } catch (e) {}
  }, 4200);
})();
// ---------- iOS composer 重排后全树探针 v5（含 aria） ----------
(function () {
  if (sessionStorage.getItem('_iosComposerProbe5')) return;
  setTimeout(function () {
    try {
      var ta = document.querySelector('[contenteditable="true"]');
      if (!ta) return;
      var root = ta;
      for (var i = 0; i < 8 && root; i++) { if (String(root.className || '').indexOf('GRgSLq_root') >= 0) break; root = root.parentElement; }
      if (!root) return;
      var out = []; var seen = 0;
      function walk(el, d) {
        if (seen > 140 || d > 7) return;
        seen++;
        var r = el.getBoundingClientRect();
        out.push({ d: d, tag: el.tagName, c: String(el.className || '').slice(0, 70), a: (el.getAttribute && (el.getAttribute('aria-label') || '')) || '', t: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 18), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
        for (var j = 0; j < el.children.length; j++) walk(el.children[j], d + 1);
      }
      walk(root, 0);
      fetch('/__m/diag', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'iosprobe', v1: 5, vw: innerWidth, vh: innerHeight, items: out }),
        credentials: 'same-origin' }).catch(function () {});
      sessionStorage.setItem('_iosComposerProbe5', '1');
    } catch (e) {}
  }, 4200);
})();
// ---------- iOS composer 重排后全树探针 v5（含 aria） ----------
(function () {
  if (sessionStorage.getItem('_iosComposerProbe6')) return;
  setTimeout(function () {
    try {
      var ta = document.querySelector('[contenteditable="true"]');
      if (!ta) return;
      var root = ta;
      for (var i = 0; i < 8 && root; i++) { if (String(root.className || '').indexOf('GRgSLq_root') >= 0) break; root = root.parentElement; }
      if (!root) return;
      var out = []; var seen = 0;
      function walk(el, d) {
        if (seen > 140 || d > 7) return;
        seen++;
        var r = el.getBoundingClientRect();
        out.push({ d: d, tag: el.tagName, c: String(el.className || '').slice(0, 70), a: (el.getAttribute && (el.getAttribute('aria-label') || '')) || '', t: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 18), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
        for (var j = 0; j < el.children.length; j++) walk(el.children[j], d + 1);
      }
      walk(root, 0);
      fetch('/__m/diag', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'iosprobe', v1: 6, vw: innerWidth, vh: innerHeight, items: out }),
        credentials: 'same-origin' }).catch(function () {});
      sessionStorage.setItem('_iosComposerProbe6', '1');
    } catch (e) {}
  }, 4200);
})();

// ---------- iOS composer 重排后全树探针 v5（含 aria） ----------
(function () {
  if (sessionStorage.getItem('_iosComposerProbe9')) return;
  setTimeout(function () {
    try {
      var ta = document.querySelector('[contenteditable="true"]');
      if (!ta) return;
      var root = ta;
      for (var i = 0; i < 8 && root; i++) { if (String(root.className || '').indexOf('GRgSLq_root') >= 0) break; root = root.parentElement; }
      if (!root) return;
      var out = []; var seen = 0;
      function walk(el, d) {
        if (seen > 140 || d > 7) return;
        seen++;
        var r = el.getBoundingClientRect();
        out.push({ d: d, tag: el.tagName, c: String(el.className || '').slice(0, 70), a: (el.getAttribute && (el.getAttribute('aria-label') || '')) || '', t: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 18), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
        for (var j = 0; j < el.children.length; j++) walk(el.children[j], d + 1);
      }
      walk(root, 0);
      fetch('/__m/diag', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'iosprobe', v1: 9, vw: innerWidth, vh: innerHeight, items: out }),
        credentials: 'same-origin' }).catch(function () {});
      sessionStorage.setItem('_iosComposerProbe9', '1');
    } catch (e) {}
  }, 4200);
})();

// ---------- path-from-title 2026-12-23: 从卡片预览按钮的 title/aria-label 取完整路径 ----------
// 卡片里那个 K5rwea_cardPreview 按钮的 title 就是 "D:\Data\天機系統-iOS.ipa"。
// 有它就能直接拼 /api/file?path=...；没有就得等 /__m/find 扫盘（deadline 1.5s，实测约 2 秒）。
(function () {
  function scan() {
    try {
      var btns = document.querySelectorAll('button[data-dshm-carddl]');
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (b.getAttribute('data-path')) continue;
        var nm = b.getAttribute('data-name') || '';
        if (!nm) continue;
        var all = document.querySelectorAll('[title],[aria-label]');
        for (var j = 0; j < all.length; j++) {
          var v = (all[j].getAttribute('title') || '') + '\n' + (all[j].getAttribute('aria-label') || '');
          if (v.indexOf(nm) >= 0 && /[A-Za-z]:[\\/]/.test(v)) {
            var m = v.match(/[A-Za-z]:[\\/][^\n\r]*/);
            if (m && m[0].trim().toLowerCase().slice(-nm.length) === nm.toLowerCase()) {
              b.setAttribute('data-path', m[0].trim());
              break;
            }
          }
        }
      }
    } catch (e) {}
  }
  setInterval(scan, 800);
  scan();
})();

// ---------- mac-screenshot 2026-12-23: Mac App 里点「截图」用 macOS 自带截图 ----------
// dsh-screenshot 插件默认 POST /dsh-screenshot/region，让 DSH Host（Windows 那台）冻结桌面开框选。
// Mac App 有原生通道 dshmScreenshot 时，截住这次点击，改成 macOS 的 screencapture -i。
(function () {
  var H = window.webkit && window.webkit.messageHandlers;
  window.__dshmShotDeliver = function (b64, name) {
    try {
      var bin = atob(b64);
      var arr = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      var blob = new Blob([arr], { type: 'image/png' });
      var file = new File([blob], name || 'screenshot.png', { type: 'image/png' });
      var transfer = new DataTransfer();
      transfer.items.add(file);
      var ev = null;
      try { ev = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }); } catch (e) { ev = null; }
      if (ev === null || ev.dataTransfer !== transfer) {
        ev = new Event('drop', { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'dataTransfer', { value: transfer, configurable: true });
      }
      var card = document.querySelector('[data-composer-card]');
      var target = card instanceof Element ? card : document.body;
      target.dispatchEvent(ev);
    } catch (e) { try { alert('截图失败: ' + e); } catch (x) {} }
  };
  if (!(H && H.dshmScreenshot)) return;
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var b = t.closest('.dsh-shot-button');
    if (!b) return;
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    try { H.dshmScreenshot.postMessage({ shift: !!e.shiftKey }); } catch (x) {}
  }, true);
})();

// ---------- iOS composer 重排后全树探针 v5（含 aria） ----------
(function () {
  if (sessionStorage.getItem('_iosComposerProbe10')) return;
  setTimeout(function () {
    try {
      var ta = document.querySelector('[contenteditable="true"]');
      if (!ta) return;
      var root = ta;
      for (var i = 0; i < 8 && root; i++) { if (String(root.className || '').indexOf('GRgSLq_root') >= 0) break; root = root.parentElement; }
      if (!root) return;
      var out = []; var seen = 0;
      function walk(el, d) {
        if (seen > 140 || d > 7) return;
        seen++;
        var r = el.getBoundingClientRect();
        out.push({ d: d, tag: el.tagName, c: String(el.className || '').slice(0, 70), a: (el.getAttribute && (el.getAttribute('aria-label') || '')) || '', t: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 18), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
        for (var j = 0; j < el.children.length; j++) walk(el.children[j], d + 1);
      }
      walk(root, 0);
      fetch('/__m/diag', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'iosprobe', v1: 10, vw: innerWidth, vh: innerHeight, items: out }),
        credentials: 'same-origin' }).catch(function () {});
      sessionStorage.setItem('_iosComposerProbe10', '1');
    } catch (e) {}
  }, 4200);
})();

// ---------- path-from-title 2026-12-23: 从卡片预览按钮的 title/aria-label 取完整路径 ----------
// 卡片里那个 K5rwea_cardPreview 按钮的 title 就是 "D:\Data\天機系統-iOS.ipa"。
// 有它就能直接拼 /api/file?path=...；没有就得等 /__m/find 扫盘（deadline 1.5s，实测约 2 秒）。
(function () {
  function scan() {
    try {
      var btns = document.querySelectorAll('button[data-dshm-carddl]');
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (b.getAttribute('data-path')) continue;
        var nm = b.getAttribute('data-name') || '';
        if (!nm) continue;
        var all = document.querySelectorAll('[title],[aria-label]');
        for (var j = 0; j < all.length; j++) {
          var v = (all[j].getAttribute('title') || '') + '\n' + (all[j].getAttribute('aria-label') || '');
          if (v.indexOf(nm) >= 0 && /[A-Za-z]:[\\/]/.test(v)) {
            var m = v.match(/[A-Za-z]:[\\/][^\n\r]*/);
            if (m && m[0].trim().toLowerCase().slice(-nm.length) === nm.toLowerCase()) {
              b.setAttribute('data-path', m[0].trim());
              break;
            }
          }
        }
      }
    } catch (e) {}
  }
  setInterval(scan, 800);
  scan();
})();

// ---------- mac-screenshot 2026-12-23: Mac App 里点「截图」用 macOS 自带截图 ----------
// dsh-screenshot 插件默认 POST /dsh-screenshot/region，让 DSH Host（Windows 那台）冻结桌面开框选。
// Mac App 有原生通道 dshmScreenshot 时，截住这次点击，改成 macOS 的 screencapture -i。
(function () {
  var H = window.webkit && window.webkit.messageHandlers;
  window.__dshmShotDeliver = function (b64, name) {
    try {
      var bin = atob(b64);
      var arr = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      var blob = new Blob([arr], { type: 'image/png' });
      var file = new File([blob], name || 'screenshot.png', { type: 'image/png' });
      var transfer = new DataTransfer();
      transfer.items.add(file);
      var ev = null;
      try { ev = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }); } catch (e) { ev = null; }
      if (ev === null || ev.dataTransfer !== transfer) {
        ev = new Event('drop', { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'dataTransfer', { value: transfer, configurable: true });
      }
      var card = document.querySelector('[data-composer-card]');
      var target = card instanceof Element ? card : document.body;
      target.dispatchEvent(ev);
    } catch (e) { try { alert('截图失败: ' + e); } catch (x) {} }
  };
  if (!(H && H.dshmScreenshot)) return;
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var b = t.closest('.dsh-shot-button');
    if (!b) return;
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    try { H.dshmScreenshot.postMessage({ shift: !!e.shiftKey }); } catch (x) {}
  }, true);
})();

// ---------- iOS composer 重排后全树探针 v5（含 aria） ----------
(function () {
  if (sessionStorage.getItem('_iosComposerProbe11')) return;
  setTimeout(function () {
    try {
      var ta = document.querySelector('[contenteditable="true"]');
      if (!ta) return;
      var root = ta;
      for (var i = 0; i < 8 && root; i++) { if (String(root.className || '').indexOf('GRgSLq_root') >= 0) break; root = root.parentElement; }
      if (!root) return;
      var out = []; var seen = 0;
      function walk(el, d) {
        if (seen > 140 || d > 7) return;
        seen++;
        var r = el.getBoundingClientRect();
        out.push({ d: d, tag: el.tagName, c: String(el.className || '').slice(0, 70), a: (el.getAttribute && (el.getAttribute('aria-label') || '')) || '', t: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 18), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
        for (var j = 0; j < el.children.length; j++) walk(el.children[j], d + 1);
      }
      walk(root, 0);
      fetch('/__m/diag', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'iosprobe', v1: 11, vw: innerWidth, vh: innerHeight, items: out }),
        credentials: 'same-origin' }).catch(function () {});
      sessionStorage.setItem('_iosComposerProbe11', '1');
    } catch (e) {}
  }, 4200);
})();

// ---------- path-from-title 2026-12-23: 从卡片预览按钮的 title/aria-label 取完整路径 ----------
// 卡片里那个 K5rwea_cardPreview 按钮的 title 就是 "D:\Data\天機系統-iOS.ipa"。
// 有它就能直接拼 /api/file?path=...；没有就得等 /__m/find 扫盘（deadline 1.5s，实测约 2 秒）。
(function () {
  function scan() {
    try {
      var btns = document.querySelectorAll('button[data-dshm-carddl]');
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (b.getAttribute('data-path')) continue;
        var nm = b.getAttribute('data-name') || '';
        if (!nm) continue;
        var all = document.querySelectorAll('[title],[aria-label]');
        for (var j = 0; j < all.length; j++) {
          var v = (all[j].getAttribute('title') || '') + '\n' + (all[j].getAttribute('aria-label') || '');
          if (v.indexOf(nm) >= 0 && /[A-Za-z]:[\\/]/.test(v)) {
            var m = v.match(/[A-Za-z]:[\\/][^\n\r]*/);
            if (m && m[0].trim().toLowerCase().slice(-nm.length) === nm.toLowerCase()) {
              b.setAttribute('data-path', m[0].trim());
              break;
            }
          }
        }
      }
    } catch (e) {}
  }
  setInterval(scan, 800);
  scan();
})();

// ---------- mac-screenshot 2026-12-23: Mac App 里点「截图」用 macOS 自带截图 ----------
// dsh-screenshot 插件默认 POST /dsh-screenshot/region，让 DSH Host（Windows 那台）冻结桌面开框选。
// Mac App 有原生通道 dshmScreenshot 时，截住这次点击，改成 macOS 的 screencapture -i。
(function () {
  var H = window.webkit && window.webkit.messageHandlers;
  window.__dshmShotDeliver = function (b64, name) {
    try {
      var bin = atob(b64);
      var arr = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      var blob = new Blob([arr], { type: 'image/png' });
      var file = new File([blob], name || 'screenshot.png', { type: 'image/png' });
      var transfer = new DataTransfer();
      transfer.items.add(file);
      var ev = null;
      try { ev = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }); } catch (e) { ev = null; }
      if (ev === null || ev.dataTransfer !== transfer) {
        ev = new Event('drop', { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'dataTransfer', { value: transfer, configurable: true });
      }
      var card = document.querySelector('[data-composer-card]');
      var target = card instanceof Element ? card : document.body;
      target.dispatchEvent(ev);
    } catch (e) { try { alert('截图失败: ' + e); } catch (x) {} }
  };
  if (!(H && H.dshmScreenshot)) return;
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var b = t.closest('.dsh-shot-button');
    if (!b) return;
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    try { H.dshmScreenshot.postMessage({ shift: !!e.shiftKey }); } catch (x) {}
  }, true);
})();

// ---------- iOS composer 重排后全树探针 v5（含 aria） ----------
(function () {
  if (sessionStorage.getItem('_iosComposerProbe12')) return;
  setTimeout(function () {
    try {
      var ta = document.querySelector('[contenteditable="true"]');
      if (!ta) return;
      var root = ta;
      for (var i = 0; i < 8 && root; i++) { if (String(root.className || '').indexOf('GRgSLq_root') >= 0) break; root = root.parentElement; }
      if (!root) return;
      var out = []; var seen = 0;
      function walk(el, d) {
        if (seen > 140 || d > 7) return;
        seen++;
        var r = el.getBoundingClientRect();
        out.push({ d: d, tag: el.tagName, c: String(el.className || '').slice(0, 70), a: (el.getAttribute && (el.getAttribute('aria-label') || '')) || '', t: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 18), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
        for (var j = 0; j < el.children.length; j++) walk(el.children[j], d + 1);
      }
      walk(root, 0);
      fetch('/__m/diag', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'iosprobe', v1: 12, vw: innerWidth, vh: innerHeight, items: out }),
        credentials: 'same-origin' }).catch(function () {});
      sessionStorage.setItem('_iosComposerProbe12', '1');
    } catch (e) {}
  }, 4200);
})();

// ---------- path-from-title 2026-12-23: 从卡片预览按钮的 title/aria-label 取完整路径 ----------
// 卡片里那个 K5rwea_cardPreview 按钮的 title 就是 "D:\Data\天機系統-iOS.ipa"。
// 有它就能直接拼 /api/file?path=...；没有就得等 /__m/find 扫盘（deadline 1.5s，实测约 2 秒）。
(function () {
  function scan() {
    try {
      var btns = document.querySelectorAll('button[data-dshm-carddl]');
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (b.getAttribute('data-path')) continue;
        var nm = b.getAttribute('data-name') || '';
        if (!nm) continue;
        var all = document.querySelectorAll('[title],[aria-label]');
        for (var j = 0; j < all.length; j++) {
          var v = (all[j].getAttribute('title') || '') + '\n' + (all[j].getAttribute('aria-label') || '');
          if (v.indexOf(nm) >= 0 && /[A-Za-z]:[\\/]/.test(v)) {
            var m = v.match(/[A-Za-z]:[\\/][^\n\r]*/);
            if (m && m[0].trim().toLowerCase().slice(-nm.length) === nm.toLowerCase()) {
              b.setAttribute('data-path', m[0].trim());
              break;
            }
          }
        }
      }
    } catch (e) {}
  }
  setInterval(scan, 800);
  scan();
})();

// ---------- mac-screenshot 2026-12-23: Mac App 里点「截图」用 macOS 自带截图 ----------
// dsh-screenshot 插件默认 POST /dsh-screenshot/region，让 DSH Host（Windows 那台）冻结桌面开框选。
// Mac App 有原生通道 dshmScreenshot 时，截住这次点击，改成 macOS 的 screencapture -i。
(function () {
  var H = window.webkit && window.webkit.messageHandlers;
  window.__dshmShotDeliver = function (b64, name) {
    try {
      var bin = atob(b64);
      var arr = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      var blob = new Blob([arr], { type: 'image/png' });
      var file = new File([blob], name || 'screenshot.png', { type: 'image/png' });
      var transfer = new DataTransfer();
      transfer.items.add(file);
      var ev = null;
      try { ev = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }); } catch (e) { ev = null; }
      if (ev === null || ev.dataTransfer !== transfer) {
        ev = new Event('drop', { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'dataTransfer', { value: transfer, configurable: true });
      }
      var card = document.querySelector('[data-composer-card]');
      var target = card instanceof Element ? card : document.body;
      target.dispatchEvent(ev);
    } catch (e) { try { alert('截图失败: ' + e); } catch (x) {} }
  };
  if (!(H && H.dshmScreenshot)) return;
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var b = t.closest('.dsh-shot-button');
    if (!b) return;
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    try { H.dshmScreenshot.postMessage({ shift: !!e.shiftKey }); } catch (x) {}
  }, true);
})();

// ---------- iOS composer 重排后全树探针 v5（含 aria） ----------
(function () {
  if (sessionStorage.getItem('_iosComposerProbe13')) return;
  setTimeout(function () {
    try {
      var ta = document.querySelector('[contenteditable="true"]');
      if (!ta) return;
      var root = ta;
      for (var i = 0; i < 8 && root; i++) { if (String(root.className || '').indexOf('GRgSLq_root') >= 0) break; root = root.parentElement; }
      if (!root) return;
      var out = []; var seen = 0;
      function walk(el, d) {
        if (seen > 140 || d > 7) return;
        seen++;
        var r = el.getBoundingClientRect();
        out.push({ d: d, tag: el.tagName, c: String(el.className || '').slice(0, 70), a: (el.getAttribute && (el.getAttribute('aria-label') || '')) || '', t: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 18), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
        for (var j = 0; j < el.children.length; j++) walk(el.children[j], d + 1);
      }
      walk(root, 0);
      fetch('/__m/diag', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'iosprobe', v1: 13, vw: innerWidth, vh: innerHeight, items: out }),
        credentials: 'same-origin' }).catch(function () {});
      sessionStorage.setItem('_iosComposerProbe13', '1');
    } catch (e) {}
  }, 4200);
})();

// ---------- path-from-title 2026-12-23: 从卡片预览按钮的 title/aria-label 取完整路径 ----------
// 卡片里那个 K5rwea_cardPreview 按钮的 title 就是 "D:\Data\天機系統-iOS.ipa"。
// 有它就能直接拼 /api/file?path=...；没有就得等 /__m/find 扫盘（deadline 1.5s，实测约 2 秒）。
(function () {
  function scan() {
    try {
      var btns = document.querySelectorAll('button[data-dshm-carddl]');
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (b.getAttribute('data-path')) continue;
        var nm = b.getAttribute('data-name') || '';
        if (!nm) continue;
        var all = document.querySelectorAll('[title],[aria-label]');
        for (var j = 0; j < all.length; j++) {
          var v = (all[j].getAttribute('title') || '') + '\n' + (all[j].getAttribute('aria-label') || '');
          if (v.indexOf(nm) >= 0 && /[A-Za-z]:[\\/]/.test(v)) {
            var m = v.match(/[A-Za-z]:[\\/][^\n\r]*/);
            if (m && m[0].trim().toLowerCase().slice(-nm.length) === nm.toLowerCase()) {
              b.setAttribute('data-path', m[0].trim());
              break;
            }
          }
        }
      }
    } catch (e) {}
  }
  setInterval(scan, 800);
  scan();
})();

// ---------- mac-screenshot 2026-12-23: Mac App 里点「截图」用 macOS 自带截图 ----------
// dsh-screenshot 插件默认 POST /dsh-screenshot/region，让 DSH Host（Windows 那台）冻结桌面开框选。
// Mac App 有原生通道 dshmScreenshot 时，截住这次点击，改成 macOS 的 screencapture -i。
(function () {
  var H = window.webkit && window.webkit.messageHandlers;
  window.__dshmShotDeliver = function (b64, name) {
    try {
      var bin = atob(b64);
      var arr = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      var blob = new Blob([arr], { type: 'image/png' });
      var file = new File([blob], name || 'screenshot.png', { type: 'image/png' });
      var transfer = new DataTransfer();
      transfer.items.add(file);
      var ev = null;
      try { ev = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }); } catch (e) { ev = null; }
      if (ev === null || ev.dataTransfer !== transfer) {
        ev = new Event('drop', { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'dataTransfer', { value: transfer, configurable: true });
      }
      var card = document.querySelector('[data-composer-card]');
      var target = card instanceof Element ? card : document.body;
      target.dispatchEvent(ev);
    } catch (e) { try { alert('截图失败: ' + e); } catch (x) {} }
  };
  if (!(H && H.dshmScreenshot)) return;
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var b = t.closest('.dsh-shot-button');
    if (!b) return;
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    try { H.dshmScreenshot.postMessage({ shift: !!e.shiftKey }); } catch (x) {}
  }, true);
})();

// ---------- dshm-upload-chunk: Funnel 单请求体 ~256KB 上限 → 分片上传（2026-12-27） ----------
(function () {
  var CHUNK = 180 * 1024;
  function report(msg) {
    try {
      fetch('/__m/diag', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'upload', msg: String(msg) }), credentials: 'same-origin' }).catch(function () {});
    } catch (e) {}
  }
  function chunkUpload(url, init) {
    var body = init && init.body;
    if (!(body instanceof Blob) || body.size <= CHUNK) return fetch(url, init);
    if (String(url).charAt(0) !== '/') url = '/' + url;
    return (async function () {
      // tailnet 直连：没有 Funnel 的 ~256KB 限制 → 先整份一次过；失败(502/413)再回退分片
      try {
        var rd = await fetch(url, init);
        if (rd && rd.ok) { report('direct ok size=' + body.size); return rd; }
        report('direct fail HTTP ' + (rd && rd.status) + ' -> chunk fallback');
      } catch (e) { report('direct err ' + (e && e.message) + ' -> chunk fallback'); }
      var sid = Math.random().toString(36).slice(2) + Date.now().toString(36);
      var total = Math.ceil(body.size / CHUNK);
      var headers = (init && init.headers) || {};
      var ctype = headers['content-type'] || headers['Content-Type'] || 'application/octet-stream';
      report('start size=' + body.size + ' chunks=' + total + ' target=' + String(url).slice(0, 60));
      for (var i = 0; i < total; i++) {
        var slice = body.slice(i * CHUNK, Math.min(body.size, (i + 1) * CHUNK));
        var q = '/__m/upload?sid=' + sid + '&i=' + i + '&total=' + total
          + '&target=' + encodeURIComponent(url) + '&ctype=' + encodeURIComponent(ctype)
          + (i === total - 1 ? '&done=1' : '');
        var r = await fetch(q, { method: 'POST', body: slice, credentials: 'include',
          headers: { 'content-type': 'application/octet-stream' } });
        if (!r.ok) { report('fail chunk ' + i + ' HTTP ' + r.status); throw new Error('chunk upload failed HTTP ' + r.status); }
        if (i === total - 1) {
          var text = await r.text();
          report('done status=' + r.status + ' len=' + text.length + ' head=' + text.slice(0, 160).replace(/\s+/g, ' '));
          try {
            var jo = JSON.parse(text);
            var im = jo && jo.value && jo.value.image;
            report('json ok=' + (jo && jo.ok) + ' hasValue=' + !!(jo && jo.value) + ' image=' + (im ? Object.keys(im).join('/') : '-') + ' mt=' + (im && im.mediaType) + ' dim=' + (im && im.width) + 'x' + (im && im.height));
          } catch (e) { report('json parse fail: ' + e.message); }
          return new Response(text, { status: r.status, headers: { 'content-type': 'application/json' } });
        }
      }
    })();
  }

  try {
    if (!window.__DSH_FILE_UPLOAD__) {
      window.__DSH_FILE_UPLOAD__ = {
        fetch: function (url, init) {
          try {
            var pr = chunkUpload(url, init);
            if (pr && pr.catch) pr.catch(function (e) { report('ERR ' + (e && e.message ? e.message : e)); });
            return pr;
          } catch (e) { report('ERRsync ' + (e && e.message ? e.message : e)); return fetch(url, init); }
        }
      };
    }
  } catch (e) {}

  // Worker fallback：插件若已选择 workerTransport（在 Worker 里用 XMLHttpRequest 发 uploadFileBinary），
  // 则包一层 Worker 注入分片 XHR shim。
  function __dshmWorkerPreamble() {
    var CHUNK = 180 * 1024;
    function Ctor() {
      this.upload = {};
      this._h = {};
      this.status = 0;
      this.responseText = '';
    }
    Ctor.prototype.open = function (m, u) { this._m = m; this._u = u; };
    Ctor.prototype.setRequestHeader = function (k, v) { this._h[k] = v; };
    Ctor.prototype.abort = function () {};
    Ctor.prototype.send = function (body) {
      var x = this;
      (async function () {
        try {
          if (!(body instanceof Blob) || body.size <= CHUNK) {
            var r = await fetch(x._u, { method: x._m, headers: x._h, body: body, credentials: 'include' });
            x.status = r.status;
            x.responseText = await r.text();
            if (x.upload && x.upload.onprogress) x.upload.onprogress({ lengthComputable: true, loaded: body.size, total: body.size });
            if (x.onload) x.onload();
            return;
          }
          var sid = Math.random().toString(36).slice(2) + Date.now().toString(36);
          var total = Math.ceil(body.size / CHUNK);
          var ctype = x._h['content-type'] || x._h['Content-Type'] || 'application/octet-stream';
          var last = null;
          for (var i = 0; i < total; i++) {
            var slice = body.slice(i * CHUNK, Math.min(body.size, (i + 1) * CHUNK));
            var q = '/__m/upload?sid=' + sid + '&i=' + i + '&total=' + total
              + '&target=' + encodeURIComponent(x._u) + '&ctype=' + encodeURIComponent(ctype)
              + (i === total - 1 ? '&done=1' : '');
            var rr = await fetch(q, { method: 'POST', body: slice, credentials: 'include',
              headers: { 'content-type': 'application/octet-stream' } });
            if (!rr.ok) throw new Error('chunk HTTP ' + rr.status);
            if (i === total - 1) last = rr;
            if (x.upload && x.upload.onprogress) x.upload.onprogress({ lengthComputable: true, loaded: Math.min(body.size, (i + 1) * CHUNK), total: body.size });
          }
          x.status = last.status;
          x.responseText = await last.text();
          if (x.onload) x.onload();
        } catch (e) {
          if (x.onerror) x.onerror();
        }
      })();
    };
    self.__dshmXHR = Ctor;
  }
  try {
    var OW = window.Worker;
    if (OW && !window.__dshmWorkerWrap) {
      window.__dshmWorkerWrap = 1;
      var WrappedWorker = function (url, opts) {
        try {
          if (opts && opts.name === 'dsh-file-upload' && typeof url === 'string' && url.indexOf('blob:') === 0) {
            var x = new XMLHttpRequest();
            x.open('GET', url, false);
            x.send();
            var src = x.responseText || '';
            if (src.indexOf('uploadFileBinary') >= 0) {
              src = src.replace(/new XMLHttpRequest/g, 'new (self.__dshmXHR||XMLHttpRequest)');
              var pre = '(' + __dshmWorkerPreamble.toString() + ')();\n';
              var b = new Blob([pre + src], { type: 'text/javascript' });
              var u2 = URL.createObjectURL(b);
              var w = new OW(u2, opts);
              setTimeout(function () { try { URL.revokeObjectURL(u2); } catch (e) {} }, 5000);
              return w;
            }
          }
        } catch (e) {}
        return new OW(url, opts);
      };
      WrappedWorker.prototype = OW.prototype;
      window.Worker = WrappedWorker;
    }
  } catch (e) {}
})();


// ---------- dshm-lat-probe: 把 /__m/status fetch 的实际耗时（latency badge 的来源）报进 diag ----------
(function () {
  try {
    setInterval(function () {
      try {
        var es = performance.getEntriesByType('resource').filter(function (e) {
          return e.name.indexOf('/__m/status') >= 0;
        });
        if (!es.length) return;
        var max = 0;
        es.slice(-30).forEach(function (e) { if ((e.duration || 0) > max) max = e.duration || 0; });
        if (max > 800) {
          var top = es.slice(-5).map(function (e) { return Math.round(e.duration); }).join(',');
          var all = performance.getEntriesByType('resource').slice(-200).map(function (e) { return { n: (e.name || '').split('/').pop().slice(0, 40), d: Math.round(e.duration || 0) }; });
          all.sort(function (a, b) { return b.d - a.d; });
          var worst = all.slice(0, 5).map(function (x) { return x.n + '=' + x.d; }).join(' | ');
          fetch('/__m/diag', { method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
            body: JSON.stringify({ type: 'lat', max: Math.round(max), last: top, worst: worst, vis: document.visibilityState }) }).catch(function () {});
        }
      } catch (e) {}
    }, 15000);
  } catch (e) {}
})();


// ---------- dshm-jserr: 页面 JS 异常上报（排查 15:36 重载后页面静默死掉） ----------
(function () {
  function postX(o) {
    try {
      fetch('/__m/diag', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(o), credentials: 'same-origin' }).catch(function () {});
    } catch (e) {}
  }
  try {
    window.addEventListener('error', function (e) {
      postX({ type: 'jserr', m: String(e.message || ''), s: String(e.filename || '') + ':' + e.lineno + ':' + e.colno,
        st: e.error && e.error.stack ? String(e.error.stack).slice(0, 600) : '' });
    });
    window.addEventListener('unhandledrejection', function (e) {
      var r = e.reason;
      postX({ type: 'jserr', m: 'unhandledrejection: ' + String(r && r.message ? r.message : r),
        st: r && r.stack ? String(r.stack).slice(0, 600) : '' });
    });
  } catch (e) {}
})();


// ---------- dshm-poll-gate: 页面刚打开时先压住轮询，别让 6 条连接被它们先占满 ----------
// 轮询接口（提问引导 pending/session-prefs、tts notify、genn/scope、modlens/paste）每秒都在打；
// 页面刚加载时它们会抢先占满 WKWebView 的 6 条连接 → 开场动画素材、session/list、编辑框全部排队。
// 门开之前（load 后 2s / 触摸 / 最长 20s）把这些 fetch 挂住不发。
(function () {
  try {
    if (window.__dshmPollGate) return;
    var POLLS = ['/dsh-help-me-to-ask/pending', '/dsh-help-me-to-ask/session-prefs', '/dsh-tts-api/notify', '/genn/scope', '/modlens/paste'];
    window.__dshmPollGate = { open: false };
    function openGate() { window.__dshmPollGate.open = true; }
    setTimeout(openGate, 20000);
    window.addEventListener('load', function () { setTimeout(openGate, 2000); });
    window.addEventListener('touchstart', openGate, { once: true, passive: true });
    var of = window.fetch;
    window.fetch = function (input, init) {
      try {
        var u = (typeof input === 'string') ? input : (input && input.url) || '';
        var path = u.split('?')[0].replace(/^https?:\/\/[^/]+/, '');
        if (!window.__dshmPollGate.open && POLLS.indexOf(path) >= 0) {
          return new Promise(function (resolve) {
            var n = 0;
            var t = setInterval(function () {
              if (window.__dshmPollGate.open || ++n > 150) { clearInterval(t); resolve(of.call(window, input, init)); }
            }, 200);
          });
        }
      } catch (e) {}
      return of.apply(window, arguments);
    };
  } catch (e) {}
})();


// ---------- dshm-resume-reload: 手机回桌面再回来，DSH 的 WebSocket 已断 → 界面停在「重新连接中」→ 自动重载 ----------
(function () {
  try {
    var hiddenAt = 0;
    document.addEventListener('visibilitychange', function () {
      try {
        if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
        if (document.visibilityState === 'visible' && hiddenAt && Date.now() - hiddenAt > 10000) {
          setTimeout(function () {
            try {
              var s = (document.body && document.body.innerText) || '';
              if (s.indexOf('重新连接') >= 0 || s.indexOf('重新連接') >= 0 || s.indexOf('正在自动重新连接') >= 0) {
                location.reload();
              }
            } catch (e) {}
          }, 1500);
        }
        hiddenAt = 0;
      } catch (e) {}
    });
  } catch (e) {}
})();
