// 低延迟远程桌面（Phase 1）
//   ffmpeg(硬件 H.264 编码) → Annex-B 解析 → WebSocket → 浏览器 WebCodecs 硬解 → canvas
//   浏览器输入 → WebSocket → SendInput 助手注入
//
// 为什么比 VNC 快：硬件编码 + 浏览器硬解 + 只传 H.264 视频流（不是 GDI 逐块比对）。
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CERT_DIR = path.join(HERE, 'certs.off');
const PORT = Number(process.env.RC_PORT || 8091);
const FFMPEG = process.env.FFMPEG || 'C:\\\\Users\\\\14299\\\\AppData\\\\Local\\\\Microsoft\\\\WinGet\\\\Packages\\\\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\\\\ffmpeg-9.0.2-full_build\\\\bin\\\\ffmpeg.exe';
const W = Number(process.env.RC_W || 1600);
const H = Number(process.env.RC_H || 900);
const FPS = Number(process.env.RC_FPS || 30);
const BITRATE = process.env.RC_BR || '5M';

let secret = 'rc-fallback';
let PIN = process.env.RC_PIN || '338599';
try {
  const st = JSON.parse(fs.readFileSync(path.join(HERE, 'state.json'), 'utf8'));
  if (st.deviceSecret) secret = st.deviceSecret;
  if (!process.env.RC_PIN && st.pin) PIN = String(st.pin);
} catch {}

const COOKIE = 'rcpin';
const TOKEN = crypto.createHmac('sha256', secret).update('rc/v1').digest('hex');
const authed = (req) => {
  const h = req.headers.cookie; if (!h) return false;
  for (const s of h.split(';')) { const i = s.indexOf('='); if (i < 0) continue; if (s.slice(0, i).trim() === COOKIE) return s.slice(i + 1).trim() === TOKEN; }
  return false;
};

const cert = fs.readFileSync(path.join(CERT_DIR, 'server.crt'));
const key = fs.readFileSync(path.join(CERT_DIR, 'server.key'));

// ---------- 输入助手 ----------
let inputProc = null;
function ensureInput() {
  if (inputProc && inputProc.exitCode === null) return inputProc;
  inputProc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(HERE, 'rc-input.ps1')],
    { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  inputProc.on('exit', () => { inputProc = null; });
  return inputProc;
}
function sendInput(line) { try { ensureInput().stdin.write(line + '\n'); } catch {} }

// ---------- ffmpeg 采集 + 编码 ----------
let ff = null;
let client = null;             // 当前 WS socket
let cfgSent = false;
let sps = null, pps = null, codecStr = null;
let auBuf = [];                // 当前访问单元 NAL 列表
let frameTs = 0;

function buildAvcC(s, p) {
  const parts = [Buffer.from([0x01, s[1], s[2], s[3], 0xff, 0xe1, (s.length >> 8) & 0xff, s.length & 0xff]), s,
                 Buffer.from([0x01, (p.length >> 8) & 0xff, p.length & 0xff]), p];
  return Buffer.concat(parts);
}
function codecFromSps(s) { return 'avc1.' + [s[1], s[2], s[3]].map(b => b.toString(16).padStart(2, '0')).join(''); }

function flushAU(isKey) {
  if (!auBuf.length) return;
  const data = Buffer.concat(auBuf); auBuf = [];
  if (!client) return;
  const head = Buffer.from([isKey ? 1 : 0]);
  sendWsBin(Buffer.concat([head, data]));
  frameTs = (frameTs + Math.round(1000000 / FPS)) % 0x7fffffff;
}

// 解析 Annex-B，按 AUD 切访问单元
let acc = Buffer.alloc(0);
let pendingKey = false;
function parseChunk(chunk) {
  acc = Buffer.concat([acc, chunk]);
  let start = -1, i = 0;
  const starts = [];
  while (i + 4 <= acc.length) {
    if (acc[i] === 0 && acc[i + 1] === 0 && acc[i + 2] === 1) { starts.push({ at: i, len: 3 }); i += 3; }
    else if (i + 5 <= acc.length && acc[i] === 0 && acc[i + 1] === 0 && acc[i + 2] === 0 && acc[i + 3] === 1) { starts.push({ at: i, len: 4 }); i += 4; }
    else i++;
  }
  if (starts.length < 2) return;
  const consumeTo = starts[starts.length - 1].at;
  for (let k = 0; k < starts.length - 1; k++) {
    const s = starts[k].at + starts[k].len, e = starts[k + 1].at;
    const nal = acc.slice(s, e);
    if (!nal.length) continue;
    const t = nal[0] & 0x1f;
    if (t === 9) { flushAU(pendingKey); pendingKey = false; }
    else if (t === 7) { sps = nal; if (sps && pps) sendCfg(); }
    else if (t === 8) { pps = nal; if (sps && pps) sendCfg(); }
    else if (t === 1 || t === 5) { if (t === 5) pendingKey = true; auBuf.push(Buffer.from([0,0,0,1])); auBuf.push(nal); }
    else { auBuf.push(Buffer.from([0,0,0,1])); auBuf.push(nal); }
  }
  acc = acc.slice(consumeTo);
}

function sendCfg() {
  if (!client || cfgSent || !sps || !pps) return;
  codecStr = codecFromSps(sps);
  const avcc = buildAvcC(sps, pps);
  sendWsTxt(JSON.stringify({ type: 'cfg', codec: codecStr, desc: avcc.toString('base64'), w: W, h: H }));
  cfgSent = true;
}

function startFfmpeg() {
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-probesize', '10M',
    '-f', 'gdigrab', '-framerate', String(FPS),
    '-offset_x', String(Number(process.env.RC_SX || 0)), '-offset_y', String(Number(process.env.RC_SY || 0)),
    '-video_size', `${Number(process.env.RC_SW || 1920)}x${Number(process.env.RC_SH || 1080)}`,
    '-i', 'desktop',
    '-vf', `scale=${W}:-2,format=yuv420p`,
    // 无 B 帧 + 零延迟：Safari 的 WebCodecs 对带 B 帧的流会报 Decoder failure
    '-c:v', 'libx264',
    '-preset', 'ultrafast', '-tune', 'zerolatency',
    '-profile:v', 'baseline',
    '-x264-params', `aud=1:repeat-headers=1:bframes=0:keyint=${FPS}:scenecut=0`,
    '-b:v', BITRATE, '-g', String(FPS),
    '-f', 'h264', 'pipe:1',
  ];
  ff = spawn(FFMPEG, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  ff.stdout.on('data', parseChunk);
  ff.stderr.on('data', (d) => { try { fs.appendFileSync(path.join(HERE, 'rc-ff.log'), d); } catch {} });
  ff.on('error', (e) => { try { fs.appendFileSync(path.join(HERE, 'rc-ff.log'), 'SPAWN ERROR ' + e + '\n'); } catch {} });
  ff.on('exit', (code) => { try { fs.appendFileSync(path.join(HERE, 'rc-ff.log'), 'EXIT ' + code + '\n'); } catch {} ff = null; setTimeout(() => { if (!ff) startFfmpeg(); }, 1500); });
}

// ---------- 极简 WebSocket ----------
function wsFrame(op, payload) {
  const len = payload.length;
  let h;
  if (len < 126) h = Buffer.from([0x80 | op, len]);
  else if (len < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(len, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([h, payload]);
}
function sendWsTxt(s) { if (client) try { client.write(wsFrame(0x1, Buffer.from(s))); } catch {} }
function sendWsBin(b) { if (client) try { client.write(wsFrame(0x2, b)); } catch {} }

const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<title>远程桌面</title><style>
html,body{margin:0;height:100%;background:#000;overflow:hidden;touch-action:none;-webkit-user-select:none}
#c{display:block;width:100%;height:100%;object-fit:contain;background:#000;touch-action:none}
#st{position:fixed;left:8px;top:8px;color:#0f0;font:12px monospace;background:#0008;padding:4px 8px;border-radius:6px;z-index:9}
</style></head><body>
<canvas id="c"></canvas><div id="st">连接中…</div>
<script>
var stx=document.getElementById('st');
var cv=document.getElementById('c'), ctx=cv.getContext('2d');
var dec=null, configured=false;
var ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws');
ws.binaryType='arraybuffer';
ws.onopen=function(){ stx.textContent='已连接'; };
ws.onclose=function(){ stx.textContent='已断开'; setTimeout(function(){location.reload()},2000); };
ws.onmessage=function(ev){
  if(typeof ev.data==='string'){
    var m=JSON.parse(ev.data);
    if(m.type==='cfg'){
      var desc=Uint8Array.from(atob(m.desc),function(c){return c.charCodeAt(0)});
      var fc=0, fellback=false;
      function useMjpeg(msg){
        if(fellback) return; fellback=true;
        stx.textContent=(msg||'')+'  → 切换兼容模式(MJPEG)';
        var img=document.createElement('img');
        img.src='/mjpeg';
        img.style.cssText='position:fixed;left:0;top:0;width:100%;height:100%;object-fit:contain;background:#000;z-index:5';
        document.body.appendChild(img);
        cv.style.display='none';
      }
      dec=new VideoDecoder({output:function(f){
        try{ var w=f.displayWidth||f.codedWidth, h=f.displayHeight||f.codedHeight;
             if(cv.width!==w){cv.width=w;cv.height=h;} ctx.drawImage(f,0,0); fc++;
             stx.textContent='播放中 '+fc+' 帧  '+w+'x'+h; }catch(e){ stx.textContent='绘制错误 '+e; }
        f.close(); },
        error:function(e){ useMjpeg('解码错误: '+(e&&e.message?e.message:e)); }});
      var cands=[
        {codec:m.codec, description:desc, optimizeForLatency:true, codedWidth:m.w, codedHeight:m.h},
        {codec:m.codec, description:desc},
        {codec:m.codec, avc:{format:'annexb'}},
        {codec:'avc1.42E01E', avc:{format:'annexb'}}
      ];
      var ok=false,lastErr='';
      for(var i=0;i<cands.length;i++){
        try{ dec.configure(cands[i]); ok=true; stx.textContent='解码器就绪(配置'+i+')，等关键帧…'; break; }
        catch(e){ lastErr=(e&&e.message?e.message:e)+''; }
      }
      if(!ok){ useMjpeg('配置失败: '+lastErr); }
      configured=ok;
    }
    return;
  }
  var buf=new Uint8Array(ev.data);
  var key=buf[0]===1;
  var data=buf.slice(1);
  if(!configured||!dec) return;
  try{ dec.decode(new EncodedVideoChunk({type:key?'key':'delta', timestamp:performance.now()*1000, data:data})); }catch(e){}
};
// 输入：单指移动=鼠标移动；单指点击=左键；双指上下=滚轮
var last=null, moved=false, twoY=null;
function norm(t){ var r=cv.getBoundingClientRect(); return {x:Math.round((t.clientX-r.left)/r.width*65535), y:Math.round((t.clientY-r.top)/r.height*65535)}; }
function send(o){ if(ws.readyState===1) ws.send(JSON.stringify(o)); }
cv.addEventListener('touchstart',function(e){
  e.preventDefault();
  if(e.touches.length===1){ var p=norm(e.touches[0]); last=p; moved=false; send({t:'m',x:p.x,y:p.y}); send({t:'ld'}); }
  else if(e.touches.length===2){ twoY=(e.touches[0].clientY+e.touches[1].clientY)/2; }
},{passive:false});
cv.addEventListener('touchmove',function(e){
  e.preventDefault();
  if(e.touches.length===1&&last){ var p=norm(e.touches[0]); if(Math.abs(p.x-last.x)+Math.abs(p.y-last.y)>60) moved=true; last=p; send({t:'m',x:p.x,y:p.y}); }
  else if(e.touches.length===2){ var y=(e.touches[0].clientY+e.touches[1].clientY)/2; if(twoY!==null){ var d=twoY-y; if(Math.abs(d)>8){ send({t:'w',d:d>0?120:-120}); twoY=y; } } }
},{passive:false});
cv.addEventListener('touchend',function(e){ e.preventDefault(); if(e.touches.length===0&&last){ send({t:'lu'}); } if(e.touches.length<2){ twoY=null; } },{passive:false});
// 桌面鼠标
cv.addEventListener('mousemove',function(e){ var p=norm(e); send({t:'m',x:p.x,y:p.y}); });
cv.addEventListener('mousedown',function(e){ send({t:'ld'}); });
cv.addEventListener('mouseup',function(e){ send({t:'lu'}); });
cv.addEventListener('wheel',function(e){ e.preventDefault(); send({t:'w',d:e.deltaY>0?-120:120}); },{passive:false});
</script></body></html>`;

const server = https.createServer({ cert, key }, (req, res) => {
  const url = new URL(req.url, `https://${req.headers.host || 'x'}`);
  try { console.log(`[req] ${req.method} ${url.pathname} ua=${String(req.headers['user-agent'] || '').slice(0, 40)} auth=${authed(req)}`); } catch {}
  // 跨端同步 App 的延迟探针：必须有，否则一直「连接中」
  if (url.pathname === '/__m/status') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true })); return;
  }
  if (url.pathname === '/mjpeg') {
    if (!authed(req)) { res.writeHead(403); res.end('auth'); return; }
    res.writeHead(200, { 'content-type': 'multipart/x-mixed-replace; boundary=frame', 'cache-control': 'no-store' });
    const ff2 = spawn(FFMPEG, ['-hide_banner','-loglevel','error','-probesize','10M',
      '-f','gdigrab','-framerate','15','-i','desktop',
      '-vf','scale=1100:-2','-c:v','mjpeg','-q:v','6','-f','mpjpeg','-'],
      { windowsHide: true, stdio: ['ignore','pipe','ignore'] });
    ff2.stdout.pipe(res);
    req.on('close', () => { try { ff2.kill(); } catch {} });
    return;
  }

  if (url.pathname === '/') {
    if (!authed(req)) {
      if (url.searchParams.get('k') === PIN) {
        res.writeHead(302, { 'set-cookie': `${COOKIE}=${TOKEN}; Path=/; Max-Age=${180*86400}; HttpOnly; SameSite=Lax; Secure`, location: '/' });
        res.end(); return;
      }
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); res.end('need ?k=' + PIN); return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(PAGE); return;
  }
  res.writeHead(404); res.end();
});

server.on('upgrade', (req, socket) => {
  if (!authed(req) || !req.url.startsWith('/ws')) { socket.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  let resp = 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n';
  const offered = req.headers['sec-websocket-protocol'];
  if (offered) resp += 'Sec-WebSocket-Protocol: ' + String(offered).split(',')[0].trim() + '\r\n';
  socket.write(resp + '\r\n');
  client = socket; cfgSent = false;
  if (sps && pps) sendCfg();
  if (!ff) startFfmpeg();
  socket.on('data', (d) => {
    let buf = d;
    // 只处理文本帧（输入指令）
    for (;;) {
      if (buf.length < 2) break;
      const op = buf[0] & 0x0f; const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      let mk = null; if (masked) { if (buf.length < off + 4) break; mk = buf.slice(off, off + 4); off += 4; }
      if (buf.length < off + len) break;
      let pl = Buffer.from(buf.slice(off, off + len));
      if (masked) for (let i = 0; i < pl.length; i++) pl[i] ^= mk[i % 4];
      buf = buf.slice(off + len);
      if (op === 0x8) { socket.end(); return; }
      if (op === 0x1) {
        try {
          const m = JSON.parse(pl.toString());
          if (m.t === 'm') sendInput(`m ${m.x} ${m.y}`);
          else if (m.t === 'ld') sendInput('ld');
          else if (m.t === 'lu') sendInput('lu');
          else if (m.t === 'rd') sendInput('rd');
          else if (m.t === 'ru') sendInput('ru');
          else if (m.t === 'w') sendInput(`w ${m.d}`);
          else if (m.t === 'kd') sendInput(`kd ${m.vk}`);
          else if (m.t === 'ku') sendInput(`ku ${m.vk}`);
        } catch {}
      }
    }
  });
  socket.on('close', () => { client = null; });
  socket.on('error', () => { client = null; try { socket.destroy(); } catch {} });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[rc] https://0.0.0.0:${PORT}  ${W}x?-${FPS}fps ${BITRATE}`);
  ensureInput();
  startFfmpeg();
});
