// iPad 镜屏反向代理：画面透传 + 把触摸/按键转成 pymobiledevice3 的 HID 命令
//
// 背景：serve-web 自带的 /touch、/button 在本机实测是「哑接口」——
// 服务端一律回 ok，但设备毫无反应（连按 Home 都不动）。
// 而 pymobiledevice3 的 CLI 输入通道是好的：
//   developer core-device universal-hid-service tap/drag  （坐标 0..65535）
//   developer core-device hid button home
// 所以这里不把 /touch 转发给上游，而是翻译成 CLI 调用。
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CERT_DIR = process.env.IPAD_CERT_DIR || path.join(HERE, 'certs.off');
const PORT = Number(process.env.IPAD_PORT || 8081);
const UPSTREAM = { host: '127.0.0.1', port: Number(process.env.IPAD_UPSTREAM_PORT || 8080) };
const DBG = path.join(HERE, 'ipad-dbg.jsonl');
const NOVNC_DIR = path.join(HERE, 'novnc');
const TVNSERVER = 'C:\\Program Files\\TightVNC\\tvnserver.exe';
const PYTHON = 'C:\\Users\\14299\\AppData\\Local\\Programs\\Python\\Python312\\python.exe';
const DESK_KEY = path.join(HERE, 'desk-key.py');
let VNC_PASS = '';
try { VNC_PASS = fs.readFileSync(path.join(HERE, 'vnc-pass.txt'), 'utf8').trim(); } catch {}
const PYMOBILEDEVICE3 = process.env.PYMOBILEDEVICE3 ||
  'C:\\Users\\14299\\AppData\\Local\\Programs\\Python\\Python312\\Scripts\\pymobiledevice3.exe';

const cert = fs.readFileSync(path.join(CERT_DIR, 'server.crt'));
const key = fs.readFileSync(path.join(CERT_DIR, 'server.key'));

let secret = 'ipad-fallback';
let PIN = process.env.IPAD_PIN || '338599';
try {
  const st = JSON.parse(fs.readFileSync(path.join(HERE, 'state.json'), 'utf8'));
  if (st.deviceSecret) secret = st.deviceSecret;
  if (!process.env.IPAD_PIN && st.pin) PIN = String(st.pin);
} catch {}

const COOKIE = 'ipadm';
const TOKEN = crypto.createHmac('sha256', secret).update('ipad-mirror/v1').digest('hex');

function readCookie(h, n) {
  if (!h) return undefined;
  for (const s of h.split(';')) { const i = s.indexOf('='); if (i < 0) continue; if (s.slice(0, i).trim() === n) return s.slice(i + 1).trim(); }
  return undefined;
}
const authed = (req) => readCookie(req.headers.cookie, COOKIE) === TOKEN;

const HOP = new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailers','transfer-encoding','upgrade','host']);
function strip(h) { const o = {}; for (const [k, v] of Object.entries(h)) if (!HOP.has(k.toLowerCase())) o[k] = v; return o; }
const MIME = { '.html':'text/html; charset=utf-8', '.js':'application/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.png':'image/png', '.svg':'image/svg+xml', '.woff2':'font/woff2', '.woff':'font/woff', '.json':'application/json', '.ico':'image/x-icon' };
function wsFrame(op, payload) {
  const len = payload.length;
  let header;
  if (len < 126) { header = Buffer.from([0x80 | op, len]); }
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | op; header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x80 | op; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, payload]);
}
function dbg(obj) { try { fs.appendFileSync(DBG, JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n'); } catch {} }

// HID 命令串行执行，避免多个隧道互相干扰
let cliQueue = Promise.resolve();
function runHid(args) {
  cliQueue = cliQueue.then(() => new Promise((resolve) => {
    const started = Date.now();
    let p;
    try { p = spawn(PYMOBILEDEVICE3, args, { windowsHide: true, stdio: 'ignore' }); }
    catch (e) { dbg({ hid: { args, err: String(e) } }); resolve(); return; }
    p.on('error', (e) => { dbg({ hid: { args, err: String(e) } }); resolve(); });
    p.on('exit', (code) => { dbg({ hid: { args, code, ms: Date.now() - started } }); resolve(); });
  }));
  return cliQueue;
}

// 常驻 session：媒体流只开一次，之后每次手势只写一行，延迟从 ~2.5s 降到毫秒级
let sessionProc = null;
function ensureSession() {
  if (sessionProc && !sessionProc.killed && sessionProc.exitCode === null) return sessionProc;
  const p = spawn(
    PYMOBILEDEVICE3,
    ['developer', 'core-device', 'universal-hid-service', 'session'],
    { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] }
  );
  p.on('exit', (code) => { dbg({ session: { exit: code } }); if (sessionProc === p) sessionProc = null; });
  p.on('error', (e) => { dbg({ session: { err: String(e) } }); if (sessionProc === p) sessionProc = null; });
  sessionProc = p;
  dbg({ session: { start: true } });
  return p;
}
let lastGestureAt = 0;
let idleTimer = null;
let lastGestureLine = null;
let lastGestureAt2 = 0;
function sendGesture(line) {
  const now = Date.now();
  // 去重：页面一次点击常同时派发 pointerup / touchend / click，
  // 会产生多条重复手势；若全部排队执行，就会像「点一下等 30 秒」。
  if (line === lastGestureLine && (now - lastGestureAt2) < 1500) return;
  if ((now - lastGestureAt2) < 350) return;
  lastGestureLine = line;
  lastGestureAt2 = now;
  // 一次性 CLI：每次手势独立建流，用完即释放，
  // 不会与 serve-web 的视频流争抢媒体流通道（常驻 session 会抢，导致预览卡住/失效）。
  const parts = line.trim().split(/\s+/);
  const started = Date.now();
  if (parts[0] === 'tap') {
    runHid(['developer','core-device','universal-hid-service','tap', parts[1], parts[2]]);
  } else if (parts[0] === 'drag' || parts[0] === 'swipe') {
    const cmd = parts[0] === 'drag' ? 'drag' : 'swipe';
    runHid(['developer','core-device','universal-hid-service', cmd, parts[1], parts[2], parts[3], parts[4]]);
  }
  dbg({ gesture: { line, mode: 'oneshot' } });
}

const DBG_JS = `(function(){
  var post=function(o){try{fetch('/__dbg',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(o)})}catch(e){}};
  post({t:'load',pe:('PointerEvent' in window),mt:navigator.maxTouchPoints,secure:window.isSecureContext,vw:innerWidth,vh:innerHeight});
  var seen={};
  ['pointerdown','pointerup','click','touchstart'].forEach(function(n){
    document.addEventListener(n,function(ev){
      if(seen[n]&&seen[n]>=3)return; seen[n]=(seen[n]||0)+1;
      var pt=ev.touches&&ev.touches[0]?ev.touches[0]:ev;
      var el=document.elementFromPoint(pt.clientX||0,pt.clientY||0);
      post({t:n,x:Math.round(pt.clientX||0),y:Math.round(pt.clientY||0),n:seen[n],el:el?el.tagName:'null'});
    },true);
  });
})();`;

// 手势状态
let gesture = null;

const server = https.createServer({ cert, key }, (req, res) => {
  const url = new URL(req.url, `https://${req.headers.host || 'x'}`);

  if (!authed(req)) {
    if (url.searchParams.get('k') === PIN) {
      res.writeHead(302, { 'set-cookie': `${COOKIE}=${TOKEN}; Path=/; Max-Age=${180 * 86400}; HttpOnly; SameSite=Lax; Secure`, location: url.pathname || '/' });
      res.end(); return;
    }
    res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><body style="background:#111;color:#ddd;font:16px -apple-system;padding:28px">需要配对：加 <code>?k=${PIN}</code></body>`);
    return;
  }

  if (url.pathname === '/__m/status') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true })); return;
  }
  if (url.pathname === '/__dbg' && req.method === 'POST') {
    let b = ''; req.on('data', (c) => { b += c; if (b.length > 2000) b = b.slice(0, 2000); });
    req.on('end', () => { try { dbg({ d: JSON.parse(b || '{}') }); } catch {} res.writeHead(204); res.end(); });
    return;
  }
  if (url.pathname === '/__dbg.js') {
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
    res.end(DBG_JS); return;
  }

  // —— VNC（Windows 桌面）——
  if (url.pathname === '/vnc') { res.writeHead(302, { location: '/vnc/' }); res.end(); return; }

  // 切换共享哪块屏：mode=full|primary|display&n=索引
  if (url.pathname === '/vnc/select') {
    const mode = url.searchParams.get('mode') || 'primary';
    const n = url.searchParams.get('n');
    let a;
    if (mode === 'full') a = ['-controlservice', '-sharefull'];
    else if (mode === 'display') a = ['-controlservice', '-sharedisplay', String(n === null ? 0 : n)];
    else a = ['-controlservice', '-shareprimary'];
    try {
      const cp = spawn(TVNSERVER, a, { windowsHide: true, stdio: 'ignore' });
      cp.on('exit', (code) => dbg({ vncShare: { a, code } }));
    } catch (e) { dbg({ vncShare: { a, err: String(e) } }); }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, mode, n }));
    return;
  }

  if (url.pathname === '/vnc/') {
    const q = new URLSearchParams({
      autoconnect: '1', resize: 'scale', encrypt: '1', show_dot: '0',
      quality: (url.searchParams.get('q') || '4'),
      compression: (url.searchParams.get('c') || '9'),
      reconnect: '1', reconnect_delay: '1000', path: 'vnc/ws', password: VNC_PASS,
    });
    const src = '/vnc/vnc.html?' + q.toString();
    const curSvg = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="26" height="26" viewBox="0 0 24 24"><path d="M4 2 L4 20 L9 15 L12.5 22 L15 21 L11.5 14 L18 14 Z" fill="#ffffff" stroke="#000000" stroke-width="1.4" stroke-linejoin="round"/></svg>');
    const html = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<title>电脑桌面</title><style>
html,body{margin:0;height:100%;background:#111;font:14px -apple-system,sans-serif;overflow:hidden;
  -webkit-user-select:none;user-select:none;touch-action:none}
#bar{display:flex;gap:6px;padding:8px;background:#1b1b1f;overflow-x:auto;-webkit-overflow-scrolling:touch;position:relative;z-index:10}
#bar button{flex:0 0 auto;padding:8px 13px;border-radius:8px;border:1px solid #3a3a42;background:#2a2a30;color:#ddd;font-size:14px}
#bar button.on{background:#3b5bff;border-color:#3b5bff;color:#fff;font-weight:600}
#bar button.mode.on{background:#e0552b;border-color:#e0552b}
#wrap{position:absolute;top:53px;left:0;right:0;bottom:0;overflow:hidden;background:#000;touch-action:none}
#view{position:absolute;left:0;top:0;width:100%;height:100%;border:0}
#grab{position:absolute;left:0;top:0;right:0;bottom:0;display:none;touch-action:none}
body.zoom #grab{display:block}
#kbwrap{position:absolute;left:0;right:0;bottom:0;display:none;background:#1b1b1f;padding:6px;z-index:20}
body.kb #kbwrap{display:block}
#kbin{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #3a3a42;background:#111;color:#eee;font-size:16px;outline:none}
#kbkeys{display:flex;gap:6px;margin-top:6px;overflow-x:auto}
#kbkeys button{flex:0 0 auto;padding:8px 12px;border-radius:8px;border:1px solid #3a3a42;background:#2a2a30;color:#ddd;font-size:14px}
#cur{position:absolute;left:-100px;top:-100px;width:26px;height:26px;pointer-events:none;z-index:99999;
     background:url("${curSvg}") no-repeat;background-size:26px 26px;display:none}
</style></head><body class="zoom">
<div id="bar">
<button data-m="full">全部</button>
<button data-m="primary">主屏</button>
<button data-m="display" data-n="0">屏1</button>
<button data-m="display" data-n="1">屏2</button>
<button data-m="display" data-n="2">屏3</button>
<button id="modeBtn" class="mode on">👆 缩放模式</button>
<button id="fitBtn" class="mode">⤢ 适配</button>
<button id="kbBtn" class="mode">⌨ 键盘</button>
</div>
<div id="wrap">
  <iframe id="view" src="${src}"></iframe>
  <div id="grab"></div>
  <div id="cur"></div>
<div id="kbwrap"><textarea id="kbin" rows="1" placeholder="在此输入，回车/退格同步到远端"></textarea><div id="kbkeys"><button data-k="ENTER">↵ 回车</button><button data-k="BACKSPACE">⌫ 退格</button><button data-k="TAB">⇥ Tab</button><button data-k="ESC">Esc</button><button data-k="LEFT">←</button><button data-k="UP">↑</button><button data-k="DOWN">↓</button><button data-k="RIGHT">→</button></div></div>
</div>
<script>
var base = ${JSON.stringify(src)};
var fv = document.getElementById('view');
var wrap = document.getElementById('wrap');
var grab = document.getElementById('grab');
var cur = document.getElementById('cur');
var bar = document.getElementById('bar');
var modeBtn = document.getElementById('modeBtn');

bar.addEventListener('click', function (e) {
  var b = e.target.closest('button'); if (!b || !b.getAttribute('data-m')) return;
  Array.prototype.forEach.call(bar.querySelectorAll('button[data-m]'), function (x) { x.classList.remove('on'); });
  b.classList.add('on');
  var m = b.getAttribute('data-m'), n = b.getAttribute('data-n');
  fetch('/vnc/select?mode=' + m + (n !== null ? '&n=' + n : '')).then(function () {
    fv.src = base + '&_=' + Date.now();
  });
});

// 缩放：直接改 iframe 元素尺寸（不用 transform），保证 noVNC 点击坐标精确
var sc = 1, tx = 0, ty = 0;
var startDist = 0, startScale = 1, startT = null;
function apply() {
  var bw = wrap.clientWidth, bh = wrap.clientHeight;
  fv.style.width = (bw * sc) + 'px';
  fv.style.height = (bh * sc) + 'px';
  fv.style.left = tx + 'px';
  fv.style.top = ty + 'px';
}
function clamp() {
  sc = Math.max(0.6, Math.min(6, sc));
  var bw = wrap.clientWidth, bh = wrap.clientHeight;
  var w = bw * sc, h = bh * sc;
  tx = Math.min(0, Math.max(bw - w, tx));
  ty = Math.min(0, Math.max(bh - h, ty));
  if (w <= bw) tx = (bw - w) / 2;
  if (h <= bh) ty = (bh - h) / 2;
}
function dist(a, b) { var dx = a.clientX - b.clientX, dy = a.clientY - b.clientY; return Math.sqrt(dx*dx+dy*dy); }
function mid(a, b) { return { x:(a.clientX+b.clientX)/2, y:(a.clientY+b.clientY)/2 }; }

grab.addEventListener('touchstart', function (e) {
  e.preventDefault();
  if (e.touches.length >= 2) { startDist = dist(e.touches[0], e.touches[1]); startScale = sc; }
  else if (e.touches.length === 1) { startT = { x:e.touches[0].clientX, y:e.touches[0].clientY, tx:tx, ty:ty }; }
}, { passive:false });

grab.addEventListener('touchmove', function (e) {
  e.preventDefault();
  if (e.touches.length >= 2 && startDist > 0) {
    var d = dist(e.touches[0], e.touches[1]);
    var rect = wrap.getBoundingClientRect();
    var m = mid(e.touches[0], e.touches[1]);
    var px = m.x - rect.left, py = m.y - rect.top;
    var old = sc;
    sc = startScale * (d / startDist);
    tx = px - (px - tx) * (sc / old);
    ty = py - (py - ty) * (sc / old);
    clamp(); apply();
  } else if (e.touches.length === 1 && startT) {
    tx = startT.tx + (e.touches[0].clientX - startT.x);
    ty = startT.ty + (e.touches[0].clientY - startT.y);
    clamp(); apply();
  }
}, { passive:false });

grab.addEventListener('touchend', function (e) { if (e.touches.length === 0) { startDist = 0; startT = null; } }, { passive:false });
// 双击缩放
var lastTap = 0;
grab.addEventListener('click', function (e) {
  var now = Date.now();
  if (now - lastTap < 300) {
    if (sc < 1.5) { sc = 2.5; } else { sc = 1; tx = 0; ty = 0; }
    clamp(); apply();
  }
  lastTap = now;
});

function setZoom(on) {
  document.body.classList.toggle('zoom', on);
  document.body.classList.toggle('mouse', !on);
  modeBtn.textContent = on ? '👆 缩放模式' : '🖱 鼠标模式';
  modeBtn.classList.toggle('on', on);
  if (on) cur.style.display = 'none'; else { cur.style.display = 'block'; }
}
modeBtn.addEventListener('click', function () { setZoom(!document.body.classList.contains('zoom')); });
document.getElementById('fitBtn').addEventListener('click', function () { sc = 1; tx = 0; ty = 0; apply(); });

function moveCur(x, y) {
  // 箭头大小随 iframe 实际显示宽度自适应：整屏缩小时变小，放大时变大
  var fw = fv.clientWidth || 1;
  var s = Math.max(11, Math.min(30, fw * 0.028));
  var hx = s * 4 / 24, hy = s * 2 / 24;   // SVG 箭头尖在 (4,2)/24
  cur.style.width = s + 'px';
  cur.style.height = s + 'px';
  cur.style.backgroundSize = s + 'px ' + s + 'px';
  cur.style.left = (x - hx) + 'px';
  cur.style.top = (y - hy) + 'px';
  cur.style.display = 'block';
}
function bindCur() {
  try {
    var d = fv.contentDocument; if (!d) return;
    if (!d.getElementById('dsh-cur')) {
      var st = d.createElement('style'); st.id = 'dsh-cur';
      st.textContent = 'html,body,canvas,#screen{cursor:none !important}';
      d.head.appendChild(st);
    }
    if (d.__dshBound) return; d.__dshBound = 1;
    ['pointermove','pointerdown','pointerup','touchstart','touchmove'].forEach(function (n) {
      d.addEventListener(n, function (ev) {
        if (document.body.classList.contains('zoom')) return;
        var t = ev.touches && ev.touches[0] ? ev.touches[0] : ev;
        var fr = fv.getBoundingClientRect(), wr = wrap.getBoundingClientRect();
        moveCur((t.clientX || 0) + (fr.left - wr.left), (t.clientY || 0) + (fr.top - wr.top));
      }, true);
    });
  } catch (e) {}
}
fv.addEventListener('load', function () { bindCur(); apply(); });
setInterval(bindCur, 1200);
apply();
document.getElementById('kbBtn').addEventListener('click', function () {
  var on = !document.body.classList.contains('kb');
  document.body.classList.toggle('kb', on);
  if (on) { setTimeout(function () { document.getElementById('kbin').focus(); }, 30); }
});
var kbin = document.getElementById('kbin');
var prevLen = 0;
function sendK(mode, arg) {
  var body = mode === 'text' ? { text: arg } : { key: arg };
  fetch('/vnc/key', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body) }).catch(function () {});
}
kbin.addEventListener('input', function () {
  var v = kbin.value;
  if (v.length > prevLen) { sendK('text', v.slice(prevLen)); }
  else if (v.length < prevLen) { for (var i = 0; i < prevLen - v.length; i++) sendK('key', 'BACKSPACE'); }
  prevLen = v.length;
});
document.getElementById('kbkeys').addEventListener('click', function (e) {
  var b = e.target.closest('button'); if (!b) return;
  sendK('key', b.getAttribute('data-k'));
  document.getElementById('kbin').focus();
});
</script></body></html>`;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html); return;
  }

  if (url.pathname === '/vnc/key' && req.method === 'POST') {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => {
      let j = {};
      try { j = JSON.parse(Buffer.concat(parts).toString() || '{}'); } catch {}
      let a = null;
      if (typeof j.text === 'string' && j.text.length) a = ['text', j.text];
      else if (typeof j.key === 'string' && j.key.length) a = ['key', j.key];
      if (a) {
        try {
          const cp = spawn(PYTHON, [DESK_KEY, a[0], a[1]], { windowsHide: true, stdio: 'ignore' });
          cp.on('exit', (code) => dbg({ deskKey: { mode: a[0], code } }));
        } catch (e) { dbg({ deskKey: { err: String(e) } }); }
      }
      res.writeHead(204); res.end();
    });
    return;
  }

  if (url.pathname.startsWith('/vnc/') && url.pathname !== '/vnc/ws' && url.pathname !== '/vnc/select') {
    let rel = decodeURIComponent(url.pathname.slice('/vnc/'.length));
    if (!rel || rel.endsWith('/')) rel += 'vnc.html';
    const full = path.normalize(path.join(NOVNC_DIR, rel));
    if (!full.startsWith(path.normalize(NOVNC_DIR))) { res.writeHead(403); res.end('forbidden'); return; }
    fs.readFile(full, (err, buf) => {
      if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
      const ext = path.extname(full).toLowerCase();
      res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(buf);
    });
    return;
  }

  // —— 输入翻译：不转发给上游，直接调 HID 命令 ——
  if (req.method === 'POST' && (url.pathname === '/touch' || url.pathname === '/button')) {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => {
      let j = {};
      try { j = JSON.parse(Buffer.concat(parts).toString() || '{}'); } catch {}
      dbg({ in: url.pathname, type: j.type || j.name || null, x: j.x, y: j.y, cl: req.headers['content-length'] || null, te: req.headers['transfer-encoding'] || null, nbytes: Buffer.concat(parts).length });
      if (url.pathname === '/touch') {
        if (j.type === 'contact') {
          if (!gesture) gesture = { x: j.x, y: j.y, lx: j.x, ly: j.y };
          else { gesture.lx = j.x; gesture.ly = j.y; }
        } else if (j.type === 'release') {
          if (gesture) {
            const dx = gesture.lx - gesture.x;
            const dy = gesture.ly - gesture.y;
            const dist = Math.sqrt(dx * dx + dy * dy);
            if (dist < 2500) {
              sendGesture(`tap ${gesture.x} ${gesture.y}`);
            } else {
              sendGesture(`drag ${gesture.x} ${gesture.y} ${gesture.lx} ${gesture.ly}`);
            }
            gesture = null;
          }
        }
      } else {
        if (j.state !== 'down') {
          runHid(['developer', 'core-device', 'hid', 'button', String(j.name || 'home')]);
        }
      }
      res.writeHead(204); res.end();
    });
    return;
  }

  // —— 其余请求透传到 pymobiledevice3（画面流、静态资源等） ——
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const headers = { ...strip(req.headers), host: `${UPSTREAM.host}:${UPSTREAM.port}` };
    if (body.length || req.method === 'POST' || req.method === 'PUT') headers['content-length'] = String(body.length);

    const up = http.request({ host: UPSTREAM.host, port: UPSTREAM.port, method: req.method, path: req.url, headers }, (ur) => {
      const ct = String(ur.headers['content-type'] || '');
      if (ct.includes('text/html')) {
        const parts = [];
        ur.on('data', (c) => parts.push(c));
        ur.on('end', () => {
          let html = Buffer.concat(parts).toString('utf8');
          const tag = '<script src="/__dbg.js"></script>';
          html = html.includes('</body>') ? html.replace('</body>', tag + '</body>') : html + tag;
          const buf = Buffer.from(html, 'utf8');
          const h = strip(ur.headers); h['content-length'] = String(buf.length);
          res.writeHead(ur.statusCode || 200, h); res.end(buf);
        });
        return;
      }
      res.writeHead(ur.statusCode || 502, strip(ur.headers));
      ur.pipe(res);
    });
    up.on('error', (e) => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' }); res.end('upstream: ' + e.message); });
    up.end(body);
  });
});

server.on('upgrade', (req, socket, head) => {
  dbg({ ws: { url: req.url, hasCookie: !!req.headers.cookie, auth: authed(req) } });
  if (!authed(req)) { socket.destroy(); return; }
  if (req.url && req.url.indexOf('/vnc/ws') === 0) {
    // 自己实现最小 WebSocket 服务端：VNC 是 RFB 原始字节流，
    // 不能把 HTTP Upgrade 转发给它，必须在这里完成握手并拆装 WS 帧。
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    // 只有客户端主动请求了子协议才回显；noVNC 默认不请求，
    // 若服务端擅自返回 Sec-WebSocket-Protocol，浏览器会判定握手失败。
    let resp = 'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n';
    const offered = req.headers['sec-websocket-protocol'];
    if (offered) resp += 'Sec-WebSocket-Protocol: ' + String(offered).split(',')[0].trim() + '\r\n';
    resp += '\r\n';
    socket.write(resp);

    const vnc = net.connect(5900, '127.0.0.1');
    let buf = Buffer.alloc(0);

    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) break;
        const op = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        let maskKey = null;
        if (masked) { if (buf.length < off + 4) break; maskKey = buf.slice(off, off + 4); off += 4; }
        if (buf.length < off + len) break;
        let payload = Buffer.from(buf.slice(off, off + len));
        if (masked) { for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4]; }
        buf = buf.slice(off + len);
        if (op === 0x8) { try { vnc.end(); } catch {} try { socket.end(); } catch {} return; }
        if (op === 0x9) { socket.write(wsFrame(0xA, payload)); continue; }
        if (op === 0x1 || op === 0x2 || op === 0x0) { try { vnc.write(payload); } catch {} }
      }
    });

    vnc.on('data', (d) => { try { socket.write(wsFrame(0x2, d)); } catch {} });
    vnc.on('close', () => { try { socket.end(); } catch {} });
    vnc.on('error', () => { try { socket.destroy(); } catch {} });
    socket.on('close', () => { try { vnc.destroy(); } catch {} });
    socket.on('error', () => { try { vnc.destroy(); } catch {} });
    return;
  }
  const up = net.connect(UPSTREAM.port, UPSTREAM.host, () => {
    let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
    for (const [k, v] of Object.entries(req.headers)) raw += `${k}: ${v}\r\n`;
    up.write(raw + '\r\n');
    if (head && head.length) up.write(head);
    up.pipe(socket); socket.pipe(up);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
});
server.on('clientError', (e, s) => { try { s.destroy(); } catch {} });

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[ipad-proxy] :${PORT} -> ${UPSTREAM.host}:${UPSTREAM.port} PIN=${PIN}`);
  // 预热常驻 session，避免第一次点击还要等隧道建立
  try { ensureSession(); } catch {}
});
