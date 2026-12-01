// iPad 镜屏反向代理（含输入诊断）
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CERT_DIR = process.env.IPAD_CERT_DIR || path.join(HERE, 'certs.off');
const PORT = Number(process.env.IPAD_PORT || 8081);
const UPSTREAM = { host: '127.0.0.1', port: Number(process.env.IPAD_UPSTREAM_PORT || 8080) };
const DBG = path.join(HERE, 'ipad-dbg.jsonl');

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
function strip(h) { const o = {}; for (const [k,v] of Object.entries(h)) if (!HOP.has(k.toLowerCase())) o[k]=v; return o; }

const DBG_JS = `(function(){
  var post=function(o){try{fetch('/__dbg',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(o)})}catch(e){}};
  post({t:'load',ua:(navigator.userAgent||'').slice(0,90),pe:('PointerEvent' in window),mt:navigator.maxTouchPoints,secure:window.isSecureContext,vw:innerWidth,vh:innerHeight});
  var seen={};
  ['pointerdown','pointerup','click','touchstart','touchend'].forEach(function(n){
    document.addEventListener(n,function(ev){
      if(seen[n]&&seen[n]>=5)return; seen[n]=(seen[n]||0)+1;
      var pt=ev.touches&&ev.touches[0]?ev.touches[0]:ev;
      var x=pt.clientX||0,y=pt.clientY||0;
      var el=document.elementFromPoint(x,y);
      post({t:n,x:Math.round(x),y:Math.round(y),n:seen[n],
            el:el?(el.tagName+'#'+(el.id||'')+'.'+String(el.className||'').slice(0,30)):'null'});
    },true);
  });
})();`;

const server = https.createServer({ cert, key }, (req, res) => {
  const url = new URL(req.url, `https://${req.headers.host || 'x'}`);

  if (!authed(req)) {
    if (url.searchParams.get('k') === PIN) {
      res.writeHead(302, { 'set-cookie': `${COOKIE}=${TOKEN}; Path=/; Max-Age=${180*86400}; HttpOnly; SameSite=Lax; Secure`, location: url.pathname || '/' });
      res.end(); return;
    }
    res.writeHead(403, {'content-type':'text/html; charset=utf-8'});
    res.end(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><body style="background:#111;color:#ddd;font:16px -apple-system;padding:28px">需要配对：加 <code>?k=${PIN}</code></body>`);
    return;
  }

  // 让跨端同步 App 的延迟探针有响应（否则顶部一直显示「连接中…」）
  if (url.pathname === '/__m/status') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // 诊断端点
  if (url.pathname === '/__dbg' && req.method === 'POST') {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 2000) b = b.slice(0, 2000); });
    req.on('end', () => {
      try { fs.appendFileSync(DBG, JSON.stringify({ at: new Date().toISOString(), d: JSON.parse(b || '{}') }) + '\n'); } catch {}
      res.writeHead(204); res.end();
    });
    return;
  }
  if (url.pathname === '/__dbg.js') {
    res.writeHead(200, {'content-type':'application/javascript; charset=utf-8','cache-control':'no-store'});
    res.end(DBG_JS); return;
  }

  // 先把请求体完整缓冲，再用明确的 content-length 发出去。
  // 原因：pymobiledevice3 的 HTTP 服务不解析 chunked 编码；
  // 若代理把 POST 变成 Transfer-Encoding: chunked，/touch 的坐标会被丢弃，
  // 表现为「能看到画面但点不动」。
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const headers = { ...strip(req.headers), host: `${UPSTREAM.host}:${UPSTREAM.port}` };
    if (body.length || req.method === 'POST' || req.method === 'PUT') {
      headers['content-length'] = String(body.length);
    }
    const opts = {
      host: UPSTREAM.host, port: UPSTREAM.port, method: req.method, path: req.url, headers,
    };
    const up = http.request(opts, (ur) => {
      const ct = String(ur.headers['content-type'] || '');
      // 只在首页 HTML 注入诊断脚本
      if (ct.includes('text/html')) {
        const parts = [];
        ur.on('data', (c) => parts.push(c));
        ur.on('end', () => {
          let html = Buffer.concat(parts).toString('utf8');
          const tag = '<script src="/__dbg.js"></script>';
          html = html.includes('</body>') ? html.replace('</body>', tag + '</body>') : html + tag;
          const buf = Buffer.from(html, 'utf8');
          const h = strip(ur.headers);
          h['content-length'] = String(buf.length);
          res.writeHead(ur.statusCode || 200, h);
          res.end(buf);
        });
        return;
      }
      res.writeHead(ur.statusCode || 502, strip(ur.headers));
      ur.pipe(res);
    });
    up.on('error', (e) => { if (!res.headersSent) res.writeHead(502, {'content-type':'text/plain'}); res.end('upstream: ' + e.message); });
    up.end(body);
  });
});

server.on('upgrade', (req, socket, head) => {
  if (!authed(req)) { socket.destroy(); return; }
  const up = net.connect(UPSTREAM.port, UPSTREAM.host, () => {
    let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
    for (const [k,v] of Object.entries(req.headers)) raw += `${k}: ${v}\r\n`;
    up.write(raw + '\r\n');
    if (head && head.length) up.write(head);
    up.pipe(socket); socket.pipe(up);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
});
server.on('clientError', (e, s) => { try { s.destroy(); } catch {} });

server.listen(PORT, '0.0.0.0', () => console.log(`[ipad-proxy] :${PORT} -> ${UPSTREAM.host}:${UPSTREAM.port} PIN=${PIN}`));
