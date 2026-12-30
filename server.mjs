#!/usr/bin/env node
/**
 * dsh-mobile — 把本机 DSH Web GUI 暴露到局域网/隧道，给 iPhone 当"豆包工作模式"用。
 *
 * 设计约束（来自 DSH 0.2.2-rc.1 实际实现）：
 *  - dsh-host-webserver 只肯绑具体 IP 字面量，`--host 0.0.0.0` 被拒；绑定非回环地址后
 *    client-connection 的 Host/Origin 围栏要求 Host ∈ {loopback, bind IP, trustedHosts}。
 *  - /api 与 Gateway WebSocket 需要已认证的 browser Peer：`GET /?token=` 换 HttpOnly cookie，
 *    cookie 值 = v1.<b64url(payload)>.<HMAC-SHA256(secret, body)>，secret 持久化在
 *    $DSH_HOME/.credentials.yaml 的 client-connection/browser-session 记录里。
 *
 * 因此这里不起第二个 Host，也不碰 DSH 配置：本进程把请求的 Host/Origin 重写回
 * 127.0.0.1:<port>，并用同一份 secret 现场铸造合法 DSH cookie 注入。DSH 侧全程以为
 * 请求来自本机浏览器，围栏与认证都照常生效，无需 patch 任何 DSH 文件。
 *
 * 额外给手机端注入：viewport-fit=cover、apple-mobile-web-app-capable、safe-area 修正 CSS。
 * 入口本身有 PIN 门禁，因为 DSH 的 owner Peer 权限是全量（含 pwsh danger-full-access）。
 */

import http from 'node:http';
import https from 'node:https';
import { execFileSync, execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { readFileSync, existsSync, writeFileSync, mkdirSync, appendFileSync, statSync, renameSync, readdirSync, createReadStream, createWriteStream, unlinkSync } from 'node:fs';
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.USERPROFILE || process.env.HOME || '';
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh');

// ---------------------------------------------------------------- args

function parseArgs(argv) {
  const out = {
    listen: '0.0.0.0',
    port: 8765,
    upstreamHost: '127.0.0.1',
    upstreamPort: 55514,
    credentials: path.join(DSH_HOME, '.credentials.yaml'),
    stateFile: path.join(HERE, 'state.json'),
    assets: path.join(HERE, 'assets'),
    tlsCert: null,
    tlsKey: null,
    publicUrl: null,
    pin: null,
    cookieDays: 30,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`missing value for ${a}`);
      i += 1;
      return v;
    };
    switch (a) {
      case '--listen': out.listen = next(); break;
      case '--port': out.port = Number(next()); break;
      case '--upstream-host': out.upstreamHost = next(); break;
      case '--upstream-port': out.upstreamPort = Number(next()); break;
      case '--credentials': out.credentials = next(); break;
      case '--state': out.stateFile = next(); break;
      case '--tls-cert': out.tlsCert = next(); break;
      case '--tls-key': out.tlsKey = next(); break;
      case '--public-url': out.publicUrl = next(); break;
      case '--pin': out.pin = next(); break;
      case '--cookie-days': out.cookieDays = Number(next()); break;
      case '--help':
      case '-h':
        process.stdout.write(readFileSync(path.join(HERE, 'server.mjs'), 'utf8').split('*/')[0] + '\n');
        process.exit(0);
        break;
      default:
        throw new Error(`unknown argument: ${a}`);
    }
  }
  return out;
}

const ARGS = parseArgs(process.argv.slice(2));

/**
 * 上游端口是活的：DSH 重启/升级后会换端口（本机实测 55514 → 53212）。
 * 0 表示交给自动发现；发现失败就退回最后一次已知端口。
 */
const UP = {
  host: ARGS.upstreamHost,
  port: ARGS.upstreamPort > 0 ? ARGS.upstreamPort : 0,
  lastGood: ARGS.upstreamPort > 0 ? ARGS.upstreamPort : 0,
  lastProbe: 0,
  lastProbeResult: 0,
}

/* 与上游保持长连接：原来 agent:false 每次都新建 TCP，连接数一多就积累 TIME_WAIT。 */
const UP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 128, keepAliveMsecs: 15000 });

/* 解压上游响应（注入 HTML 用） */
function decodeBody(buf, encoding) {
  const e = String(encoding || '').toLowerCase();
  try {
    if (e === 'gzip') return zlib.gunzipSync(buf);
    if (e === 'deflate') return zlib.inflateSync(buf);
    if (e === 'br') return zlib.brotliDecompressSync(buf);
  } catch {
    return null;
  }
  return buf;
}

/* 按客户端能力压缩（HTML 注入后回写） */
function encodeBody(buf, acceptEncoding) {
  const a = String(acceptEncoding || '');
  if (/\bbr\b/.test(a)) {
    try { return { body: zlib.brotliCompressSync(buf), encoding: 'br' }; } catch {}
  }
  if (/\bgzip\b/.test(a)) {
    try { return { body: zlib.gzipSync(buf), encoding: 'gzip' }; } catch {}
  }
  return { body: buf, encoding: null };
}
;

const autoUpstream = ARGS.upstreamPort <= 0;

function upAuthority() {
  return `${UP.host}:${UP.port}`;
}

function upOrigin() {
  return `http://${upAuthority()}`;
}

// ---------------------------------------------------------------- upstream discovery

const DSH_PROCESS = 'DeepSeek Harness.exe';
const PROBE_COOLDOWN_MS = 3000;
const PROBE_MAX_AGE_MS = 30000;

/** 正在跑的 DSH 进程 PID 列表。tasklist 是 Windows 自带，不需要管理员。 */
function dshPids() {
  try {
    const out = execFileSync(
      'tasklist',
      ['/FI', `IMAGENAME eq ${DSH_PROCESS}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true, timeout: 8000 },
    );
    const pids = [];
    for (const line of out.split(/\r?\n/)) {
      const m = /^"([^"]+)","(\d+)"/.exec(line.trim());
      if (m && m[1].toLowerCase() === DSH_PROCESS.toLowerCase()) pids.push(Number(m[2]));
    }
    return pids;
  } catch {
    return [];
  }
}

/** 这些 PID 正在 LISTEN 的回环端口。 */
function listenerPorts(pids) {
  try {
    const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    const ports = [];
    for (const line of out.split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 5 || cols[0] !== 'TCP') continue;
      if (cols[3] !== 'LISTENING') continue;
      if (!pids.includes(Number(cols[4]))) continue;
      const port = Number(cols[1].slice(cols[1].lastIndexOf(':') + 1));
      if (port > 0) ports.push(port);
    }
    return ports.sort((a, b) => a - b);
  } catch {
    return [];
  }
}

/**
 * 重新发现上游端口。带冷却，避免每个失败请求都 fork 两个进程。
 * 优先沿用上次成功的端口，这样多窗口并存时不会来回跳。
 * @returns 找到的端口，0 表示没找到
 */
/* /__m/status 原先每次都同步跑 tasklist + netstat（Windows 上各 100~200ms），
   而 execFileSync 会阻塞整个事件循环 —— 手机每 5 秒轮询，凡撞上探针就要等 200ms+，
   看起来就是「延迟 300ms」。
   现在改成：
     - 探针全程异步（execFile + Promise），不阻塞事件循环；
     - 请求永远读缓存立即返回（~1ms）；
     - 缓存过期时后台异步刷新，请求端完全无感。 */
let __statusCache = { at: 0, pids: [], ports: [] };
const __STATUS_TTL_MS = 30000;
let __statusRefreshing = false;

function dshPidsAsync() {
  return new Promise((resolve) => {
    execFile(
      'tasklist',
      ['/FI', `IMAGENAME eq ${DSH_PROCESS}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true, timeout: 8000 },
      (err, stdout) => {
        if (err || !stdout) return resolve([]);
        const pids = [];
        for (const line of String(stdout).split(/\r?\n/)) {
          const m = /^"([^"]+)","(\d+)"/.exec(line.trim());
          if (m && m[1].toLowerCase() === DSH_PROCESS.toLowerCase()) pids.push(Number(m[2]));
        }
        resolve(pids);
      },
    );
  });
}

function listenerPortsAsync(pids) {
  return new Promise((resolve) => {
    execFile(
      'netstat',
      ['-ano', '-p', 'TCP'],
      { encoding: 'utf8', windowsHide: true, timeout: 8000 },
      (err, stdout) => {
        if (err || !stdout) return resolve([]);
        const ports = [];
        for (const line of String(stdout).split(/\r?\n/)) {
          const cols = line.trim().split(/\s+/);
          if (cols.length < 5 || cols[0] !== 'TCP') continue;
          if (cols[3] !== 'LISTENING') continue;
          if (!pids.includes(Number(cols[4]))) continue;
          const port = Number(cols[1].slice(cols[1].lastIndexOf(':') + 1));
          if (port > 0) ports.push(port);
        }
        resolve(ports.sort((a, b) => a - b));
      },
    );
  });
}

/**
 * DSH 会同时监听好几个端口（例如 56360/56376/56396/58628），
 * 其中只有一个是真的 Web GUI（HTTP），其余可能是 TLS 或内部服务。
 * 早期按"最小端口"选，结果挑到非 HTTP 端口，代理就报
 *   Parse Error: Expected HTTP/, RTSP/ or ICE/
 * 这里对每个候选端口发一次 GET /，只接受能返回 HTTP 响应的那个。
 * 401/403 也算（说明是 HTTP，只是要鉴权，代理会补 cookie）。
 */
function probeOneHttpPort(port) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => { if (!done) { done = true; resolve(ok) } };
    try {
      const req = http.request(
        { host: '127.0.0.1', port, method: 'GET', path: '/', timeout: 1200,
          headers: { 'user-agent': 'dsh-mobile-probe' } },
        (res) => {
          const ct = String(res.headers['content-type'] || '');
          res.resume();
          // 2026-12-27: SenseVoice 语音 worker 也是 127.0.0.1 上的 HTTP 服务、也是 DeepSeek Harness.exe
          // 的子进程，会被算进候选端口；它对任何请求都回 401 + application/json {"error":"Unauthorized"}。
          // 早期「所有 /api 401 {"error":"Unauthorized"}」「语音识别尚未就绪」就是探测选中了它。
          // 真 Web GUI 的 401 是 text/plain。把 JSON 响应排除掉。
          if (ct.includes('application/json')) { finish(false); return; }
          // 只要能返回 HTTP 状态码就说明是 HTTP 服务
          const goodStatus = [200, 201, 204, 301, 302, 303, 307, 308, 401, 403].includes(res.statusCode || 0);
          const isHtml = ct.includes('text/html');
          // 明确排除纯 404（多为别的 API 服务）
          if (goodStatus || isHtml) finish(true);
          else if (res.statusCode === 404) finish(false);
          else finish(true);
        },
      );
      req.on('timeout', () => { try { req.destroy() } catch {} ; finish(false) });
      req.on('error', () => finish(false));
      req.end();
    } catch (e) { finish(false) }
  });
}

async function pickHttpPortAsync(ports) {
  if (!ports || ports.length === 0) return 0;
  if (ports.length === 1) return ports[0];
  // 并发探测，但要按原顺序取第一个通过的（低端口优先无意义，这里按端口升序）
  const sorted = ports.slice().sort((a, b) => a - b);
  const results = await Promise.all(sorted.map((p) => probeOneHttpPort(p)));
  for (let i = 0; i < sorted.length; i++) {
    if (results[i]) return sorted[i];
  }
  return 0;
}

async function statusProbeRefreshAsync() {
  if (__statusRefreshing) return;
  __statusRefreshing = true;
  try {
    const pids = await dshPidsAsync();
    const ports = pids.length ? await listenerPortsAsync(pids) : [];
    const httpPort = ports.length ? await pickHttpPortAsync(ports) : 0;
    __statusCache = { at: Date.now(), pids, ports, httpPort };
    // 探测确认了「真正讲 HTTP」的端口之后，立刻把上游切过去。
    // 启动瞬间缓存还是空的，只能先按最小端口兜底；这里做一次纠正，
    // 否则会一直把请求发到非 HTTP 端口，报 Parse Error。
    try {
      if (httpPort && httpPort !== UP.port && ports.includes(httpPort)) {
        const from = UP.port || 'auto';
        UP.port = httpPort;
        UP.lastGood = httpPort;
        UP.lastProbeResult = httpPort;
        console.log(`[upstream] ${from} -> ${httpPort} (http)`);
      }
    } catch {}
  } catch {
    /* 忽略，保留旧缓存 */
  } finally {
    __statusRefreshing = false;
  }
}

function statusProbeCached() {
  return __statusCache;
}

function statusProbeInvalidate() {
  __statusCache = { at: 0, pids: [], ports: [] };
}

/* 启动即预热一次，并每 8 秒后台刷新，保证请求路径永远是热缓存 */
setTimeout(() => { statusProbeRefreshAsync(); }, 1500);
let __statusWarmTimer = setInterval(() => { statusProbeRefreshAsync(); }, 30000);
if (__statusWarmTimer.unref) __statusWarmTimer.unref();

function discoverUpstream(force = false, allowSync = false) {
  const now = Date.now();
  if (!force && now - UP.lastProbe < PROBE_COOLDOWN_MS) return UP.lastProbeResult;
  UP.lastProbe = now;

  /* 关键：这里绝不能调用同步的 tasklist / netstat。
     它们是 execFileSync，会把 Node 的事件循环卡住 1~8 秒；
     手机任何一个请求撞上就超时（-1001），表现就是「时好时坏」。
     改用后台异步探针（statusProbeRefreshAsync）维护的缓存值。 */
  const probe = statusProbeCached();
  let pids = (probe && probe.pids) || [];
  let ports = (probe && probe.ports) || [];

  if (pids.length === 0) {
    if (allowSync) {
      // 只在启动那一刻允许同步探一次，保证首屏可用
      pids = dshPids();
      ports = pids.length ? listenerPorts(pids) : [];
      if (pids.length) __statusCache = { at: Date.now(), pids, ports };
    } else {
      // 缓存为空：发起后台刷新，本次直接返回 0，不阻塞
      statusProbeRefreshAsync();
      UP.lastProbeResult = 0;
      return 0;
    }
  } else if (force) {
    // 有缓存但被要求强制重探：后台刷新，本次仍用缓存值
    statusProbeRefreshAsync();
  }

  if (pids.length === 0 || ports.length === 0) {
    UP.lastProbeResult = 0;
    return 0;
  }

  const httpPort = (probe && probe.httpPort) || 0;
  let chosen;
  if (httpPort && ports.includes(httpPort)) chosen = httpPort;
  else if (UP.lastGood && ports.includes(UP.lastGood)) chosen = UP.lastGood;
  else chosen = ports[0];
  UP.lastProbeResult = chosen;
  if (chosen !== UP.port) {
    const from = UP.port || 'auto';
    UP.port = chosen;
    UP.lastGood = chosen;
    console.log(`[upstream] ${from} -> ${chosen}`);
  }
  return chosen;
}

if (autoUpstream) {
  const found = discoverUpstream(true, true);
  if (found === 0) {
    console.error('[upstream] 现在没发现监听的 DeepSeek Harness；代理继续跑，收到请求时会再探。');
  }
  // 没有流量时也定期校准一次，别等到用户点开页面才发现端口变了
  setInterval(() => {
    try {
      discoverUpstream(false);
    } catch {
      /* 探测失败不影响服务 */
    }
  }, 30_000).unref();
}



// ---------------------------------------------------------------- DSH cookie

const B64URL = /^[A-Za-z0-9_-]*$/;

function b64u(buf) {
  return Buffer.from(buf).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function unb64u(text) {
  if (!B64URL.test(text)) return undefined;
  const padded = text.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const buf = Buffer.from(padded, 'base64');
  return b64u(buf) === text ? buf : undefined;
}

/**
 * 从 .credentials.yaml 里取 browser-session 的 32 字节签名密钥。
 * 文件是 YAML，但结构固定且我们只需要一个字段：定位记录键后取它下面第一个 secret。
 * 解析失败一律抛错——绝不用随机密钥兜底，否则会静默产生永远 401 的 cookie。
 */
function readBrowserSecret(file) {
  const text = readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  const keyAt = lines.findIndex((line) => /^\s*["']?client-connection\/browser-session["']?\s*:/.test(line));
  if (keyAt === -1) throw new Error(`browser-session record not found in ${file}`);
  const baseIndent = lines[keyAt].search(/\S/);
  for (let i = keyAt + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = line.search(/\S/);
    if (indent <= baseIndent) break;
    const m = /^\s*secret\s*:\s*["']?([A-Za-z0-9_-]{43})["']?\s*$/.exec(line);
    if (m) {
      const secret = unb64u(m[1]);
      if (secret === undefined || secret.byteLength !== 32) throw new Error('browser-session secret is not 32 base64url bytes');
      return secret;
    }
  }
  throw new Error('browser-session secret not found');
}

function cookieNameFor(authority) {
  return 'dsh-auth-' + b64u(createHash('sha256').update(authority).digest());
}

function mintDshCookie(secret, days, authority) {
  const now = Date.now();
  const payload = { version: 1, authority, issuedAt: now, expiresAt: now + days * 86400_000 };
  const body = b64u(Buffer.from(JSON.stringify(payload), 'utf8'));
  const sig = b64u(createHmac('sha256', secret).update(body).digest());
  return `${cookieNameFor(authority)}=v1.${body}.${sig}`;
}

let SECRET = readBrowserSecret(ARGS.credentials);
let secretMtime = 0;
try { secretMtime = statSync(ARGS.credentials).mtimeMs; } catch {}

// DSH 更新/重启后会重写 .credentials.yaml 并轮换 browser-session secret。
// 代理长期运行若仍用旧 secret 铸 cookie，DSH 会回 401 Unauthorized。
// 每次取 cookie 前检查文件 mtime，变了就重读并清缓存。
function refreshSecretIfChanged() {
  try {
    const st = statSync(ARGS.credentials);
    if (st.mtimeMs !== secretMtime) {
      SECRET = readBrowserSecret(ARGS.credentials);
      secretMtime = st.mtimeMs;
      cookieCache = { port: 0, value: '' };
    }
  } catch {}
}

// cookie 绑 authority（= host:port），上游换端口就得重铸，按端口缓存
let cookieCache = { port: 0, value: '' };

function dshCookie() {
  refreshSecretIfChanged();
  if (cookieCache.port !== UP.port) {
    cookieCache = { port: UP.port, value: mintDshCookie(SECRET, ARGS.cookieDays, upAuthority()) };
  }
  return cookieCache.value;
}

// ---------------------------------------------------------------- local state

function loadState() {
  if (existsSync(ARGS.stateFile)) {
    try {
      const parsed = JSON.parse(readFileSync(ARGS.stateFile, 'utf8'));
      if (typeof parsed.deviceSecret === 'string' && /^[0-9a-f]{64}$/.test(parsed.deviceSecret)) {
        return parsed;
      }
    } catch {
      /* fallthrough: rewrite */
    }
  }
  const state = {
    deviceSecret: randomBytes(32).toString('hex'),
    pin: String(randomInt(100000, 1000000)),
    createdAt: new Date().toISOString(),
  };
  mkdirSync(path.dirname(ARGS.stateFile), { recursive: true });
  writeFileSync(ARGS.stateFile, JSON.stringify(state, null, 2), 'utf8');
  return state;
}

const STATE = loadState();
if (ARGS.pin) {
  STATE.pin = String(ARGS.pin);
  writeFileSync(ARGS.stateFile, JSON.stringify(STATE, null, 2), 'utf8');
}

const DEVICE = Buffer.from(STATE.deviceSecret, 'hex');
const GATE_NAME = 'dshm';
const GATE_VALUE = createHmac('sha256', DEVICE).update('dsh-mobile/v1').digest('hex');

function safeEqual(a, b) {
  const x = Buffer.from(String(a), 'utf8');
  const y = Buffer.from(String(b), 'utf8');
  return x.byteLength === y.byteLength && timingSafeEqual(x, y);
}

function readCookie(header, name) {
  if (!header) return undefined;
  for (const segment of header.split(';')) {
    const at = segment.indexOf('=');
    if (at === -1) continue;
    if (segment.slice(0, at).trim() === name) return segment.slice(at + 1).trim();
  }
  return undefined;
}

function isAuthed(req) {
  const value = readCookie(req.headers.cookie, GATE_NAME);
  return value !== undefined && safeEqual(value, GATE_VALUE);
}

/**
 * 客户端 IP。经 nginx 反代时 socket 是 127.0.0.1，
 * 必须看 X-Forwarded-For 的第一个地址，否则限速会把所有人当成同一个 IP。
 * 只有本机反代才会设置这个头，外部直连伪造不了（代理只信任来自回环的转发）。
 */
function clientIp(req) {
  const remote = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded && (remote === '127.0.0.1' || remote === '::1')) {
    const first = String(forwarded).split(',')[0].trim().replace(/^::ffff:/, '');
    if (first) return first;
  }
  return remote;
}

// ---------------------------------------------------------------- PIN 限速

/**
 * 6 位 PIN 只有一百万种可能，没有限速就是可爆破的。
 * 暴露到公网后这一层必须有：单 IP 一分钟 5 次，连错 5 次锁 15 分钟。
 */
const PIN_WINDOW_MS = 60_000;
const PIN_MAX_ATTEMPTS = 5;
const PIN_LOCK_MS = 15 * 60_000;
const pinAttempts = new Map();

function pinGuard(ip) {
  const now = Date.now();
  let rec = pinAttempts.get(ip);
  if (rec === undefined) {
    rec = { count: 0, windowStart: now, lockedUntil: 0 };
    pinAttempts.set(ip, rec);
  }
  if (rec.lockedUntil > now) {
    return { allowed: false, retryAfter: Math.ceil((rec.lockedUntil - now) / 1000) };
  }
  if (now - rec.windowStart > PIN_WINDOW_MS) {
    rec.count = 0;
    rec.windowStart = now;
  }
  return { allowed: rec.count < PIN_MAX_ATTEMPTS, retryAfter: rec.lockedUntil > now ? 1 : 0 };
}

function pinFailure(ip) {
  const rec = pinAttempts.get(ip);
  if (rec === undefined) return;
  rec.count += 1;
  if (rec.count >= PIN_MAX_ATTEMPTS) {
    rec.lockedUntil = Date.now() + PIN_LOCK_MS;
    console.log(`[pin] ${ip} 连续失败 ${rec.count} 次，锁定 15 分钟`);
  }
}

function pinSuccess(ip) {
  pinAttempts.delete(ip);
}

// 定期清理过期记录，避免长期运行内存增长
setInterval(() => {
  const now = Date.now();
  for (const [ip, rec] of pinAttempts) {
    if (rec.lockedUntil < now && now - rec.windowStart > PIN_WINDOW_MS * 5) pinAttempts.delete(ip);
  }
}, 60_000).unref();

// ---------------------------------------------------------------- static assets

const STATIC = new Map([
  ['/__m/mobile.css', { file: 'mobile.css', type: 'text/css; charset=utf-8' }],
  ['/__m/mobile.js', { file: 'mobile.js', type: 'text/javascript; charset=utf-8' }],
  ['/__m/icon-180.png', { file: 'icon-180.png', type: 'image/png' }],
  ['/__m/icon-512.png', { file: 'icon-512.png', type: 'image/png' }],
  ['/__m/mobile-android.css', { file: 'mobile-android.css', type: 'text/css; charset=utf-8' }],
  ['/__m/mobile-android.js', { file: 'mobile-android.js', type: 'text/javascript; charset=utf-8' }],
]);

function sendStatic(req, res, entry) {
  let body;
  try {
    body = readFileSync(path.join(ARGS.assets, entry.file));
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('missing asset');
    return;
  }
  res.writeHead(200, {
    'content-type': entry.type,
    'content-length': body.byteLength,
    // 调试期间不要缓存：改了 css/js 要能立刻在手机上看到效果
    'cache-control': 'no-cache, no-store, must-revalidate',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

// ---------------------------------------------------------------- pairing page

function pairingPage(reason, target) {
  const reasonText = reason === 'bad-pin'
    ? 'PIN 不对，重新输入。'
    : reason === 'locked'
      ? '尝试次数过多，请 15 分钟后再试。'
      : '这台设备还没配对上。';
  const action = target && target !== '/' ? `?next=${encodeURIComponent(target)}` : '';
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="DSH">
<meta name="apple-touch-icon" href="/__m/icon-180.png">
<meta name="theme-color" content="#151517">
<title>配对 DSH</title>
<style>
*{box-sizing:border-box}
html,body{margin:0;height:100%}
body{background:#151517;color:#e8e8ea;font:16px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;
 display:flex;align-items:center;justify-content:center;padding:max(24px,env(safe-area-inset-top)) 20px max(24px,env(safe-area-inset-bottom))}
.card{width:100%;max-width:420px}
.logo{width:64px;height:64px;border-radius:16px;background:linear-gradient(140deg,#4b6bff,#8a4bff);margin-bottom:20px}
h1{font-size:22px;margin:0 0 6px}
p{color:#9a9aa2;margin:0 0 22px;font-size:14px}
input{width:100%;font-size:28px;letter-spacing:.3em;text-align:center;padding:14px;border-radius:14px;
 border:1px solid #33333a;background:#1d1d21;color:#fff;font-family:ui-monospace,SFMono-Regular,monospace}
input:focus{outline:2px solid #4b6bff;border-color:transparent}
button{width:100%;margin-top:14px;padding:15px;border:0;border-radius:14px;background:#4b6bff;color:#fff;font-size:17px;font-weight:600}
button:active{opacity:.85}
.err{color:#ff7a7a;font-size:14px;margin-top:14px;min-height:20px}
.hint{margin-top:26px;font-size:13px;color:#71717a;line-height:1.7}
code{background:#26262b;padding:1px 6px;border-radius:5px;font-size:12px}
</style></head>
<body><div class="card">
  <div class="logo"></div>
  <h1>配对这台 iPhone</h1>
  <p>${reasonText}输入电脑上 <code>start.ps1</code> 打印的 6 位 PIN。</p>
  <form method="POST" action="/__m/pin${action}">
    <input name="pin" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" autofocus placeholder="------">
    <button type="submit">连接</button>
  </form>
  <div class="err">${reason === 'bad-pin' ? 'PIN 校验失败' : reason === 'locked' ? '已锁定' : ''}</div>
  <div class="hint">配对成功后：Safari 分享按钮 → 「添加到主屏幕」，
  之后从主屏幕图标进入就是全屏 App，和电脑上看到的是同一个会话。</div>
</div></body></html>`;
}

// ---------------------------------------------------------------- HTML injection

function injectHead(html, ua) {
  const isAndroid = /DSHMobileAndroid/i.test(ua || '');
  const cssFile = isAndroid ? '/__m/mobile-android.css' : '/__m/mobile.css';
  const jsFile = isAndroid ? '/__m/mobile-android.js' : '/__m/mobile.js';
  const extras = [
    '<meta name="apple-mobile-web-app-capable" content="yes">',
    '<meta name="mobile-web-app-capable" content="yes">',
    '<meta name="apple-mobile-web-app-status-bar-style" content="default">',
    '<meta name="apple-mobile-web-app-title" content="DSH">',
    '<meta name="format-detection" content="telephone=no">',
    '<link rel="apple-touch-icon" href="/__m/icon-180.png">',
    '<link rel="stylesheet" href="' + cssFile + '?v=' + Date.now() + '">',
    '<script src="' + jsFile + '?v=' + Date.now() + '" defer></script>',
  ].join('');

  const viewport = '<meta name="viewport" content="width=device-width, initial-scale=1, '
    + 'viewport-fit=cover, interactive-widget=resizes-content" />';
  const out = html.replace(/<meta\s+name=["']viewport["'][^>]*>/i, viewport);

  if (/<\/head>/i.test(out)) return out.replace(/<\/head>/i, extras + '</head>');
  return out + extras;
}

// ---------------------------------------------------------------- upstream proxy

function proxyHeaders(req) {
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v !== undefined) headers[k] = v;
  }
  headers.host = upAuthority();
  if (headers.origin) headers.origin = upOrigin();
  if (headers.referer) headers.referer = String(headers.referer).replace(/^https?:\/\/[^/]+/i, upOrigin());
  headers.cookie = dshCookie();
  // 保留客户端的 accept-encoding：压缩/图片等非 HTML 响应直接原样透传，省带宽
  // （HTML 会在注入时自行解压再压缩，见 handleProxy）
  headers['x-forwarded-for'] = clientIp(req);
  headers['x-forwarded-host'] = req.headers.host || '';
  headers['x-forwarded-proto'] = ARGS.tlsCert ? 'https' : 'http';
  return headers;
}

function wantsHtml(req) {
  return req.method === 'GET' || req.method === 'HEAD';
}

function handleProxy(req, res, attempt = 1) {
  const bodyless = req.method === 'GET' || req.method === 'HEAD';
  const canRetry = attempt <= 8 && bodyless && autoUpstream;

  if (UP.port === 0) {
    if (discoverUpstream(true) === 0) {
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('dsh-mobile: 没有发现正在监听的 DeepSeek Harness，先在这台电脑上打开 DSH。\n');
      return;
    }
  }

  const options = {
    host: UP.host,
    port: UP.port,
    method: req.method,
    path: req.url,
    headers: proxyHeaders(req),
    agent: false,
    timeout: 20000,
  };

  const upstream = http.request(options, (upRes) => {
    const type = String(upRes.headers['content-type'] || '');
    const isHtml = type.includes('text/html');
    const upStatus = upRes.statusCode || 502;

    if (!isHtml) {
      // 诊断：把 /api 的非 2xx 响应记到 proxy.log（含前 600 字节 body）
      if (upStatus >= 400 && typeof req.url === 'string' && req.url.startsWith('/api/')) {
        const dbgChunks = [];
        let dbgTotal = 0;
        upRes.on('data', (c) => { if (dbgTotal < 4096) { dbgChunks.push(c); dbgTotal += c.length; } });
        upRes.on('end', () => {
          try {
            const body = Buffer.concat(dbgChunks).toString('utf8').slice(0, 600).replace(/\s+/g, ' ');
            appendFileSync(path.join(HERE, 'proxy.log'),
              new Date().toISOString() + ' ' + req.method + ' ' + String(req.url).split('?')[0] +
              ' -> ' + upStatus + ' len=' + String(upRes.headers['content-length'] || '?') + ' ' + body + '\n');
          } catch {}
        });
      }
      res.writeHead(upStatus, upRes.headers);
      upRes.pipe(res);
      return;
    }

    const chunks = [];
    upRes.on('data', (c) => chunks.push(c));
    upRes.on('end', () => {
      const raw = Buffer.concat(chunks);
      const decoded = decodeBody(raw, upRes.headers['content-encoding']);
      if (decoded === null) {
        // 解压失败：原样返回，避免吐出半截内容
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        res.end(raw);
        return;
      }
      let html = decoded.toString('utf8');
      html = injectHead(html, req.headers['user-agent'] || '');
      const packed = encodeBody(Buffer.from(html, 'utf8'), req.headers['accept-encoding']);
      const body = packed.body;
      const headers = { ...upRes.headers };
      if (packed.encoding) headers['content-encoding'] = packed.encoding;
      else delete headers['content-encoding'];
      delete headers['content-length'];
      // 上游是 chunked；注入后我们给出确切长度，两者不能同时出现
      delete headers['transfer-encoding'];
      delete headers.etag;
      headers['content-length'] = body.byteLength;
      headers['cache-control'] = 'no-store';
      res.writeHead(upRes.statusCode || 200, headers);
      res.end(req.method === 'HEAD' ? undefined : body);
    });
  });

  upstream.on('error', async (err) => {
    try {
      appendFileSync(path.join(HERE, 'proxy.log'),
        new Date().toISOString() + ' ERR ' + req.method + ' ' + String(req.url).split('?')[0] +
        ' ' + String(err && err.code) + ' ' + String(err && err.message) + '\n');
    } catch {}
    if (res.headersSent) {
      res.destroy();
      return;
    }

    // DSH 重启换了端口时，老端口是 ECONNREFUSED。GET/HEAD 无副作用，重探一次再打。
    if (canRetry && (err.code === 'ECONNREFUSED' || err.code === 'EHOSTUNREACH' || err.code === 'ECONNRESET' || err.code === 'HPE_INVALID_CONSTANT' || err.code === 'EPROTO')) {
      const before = UP.port;
      // 异步重探（约 200ms，不阻塞事件循环），拿到新端口再重试一次
      try { await statusProbeRefreshAsync(); } catch {}
      const probe = statusProbeCached();
      const ports = (probe && probe.ports) || [];
      // 优先换成探测确认过的 HTTP 端口，其次换下一个候选
      const hp = (probe && probe.httpPort) || 0;
      let chosen = 0;
      if (hp && ports.includes(hp)) chosen = hp;
      else {
        const idx = ports.indexOf(before);
        chosen = ports[(idx + 1) % ports.length] || 0;
      }
      if (chosen > 0 && chosen !== before) {
        UP.port = chosen;
        UP.lastGood = chosen;
        handleProxy(req, res, attempt + 1);
        return;
      }
    }

    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`dsh-mobile: upstream ${upAuthority()} failed — ${err.message}\n`);
  });

  if (bodyless) upstream.end();
  else req.pipe(upstream);
}

// ---------------------------------------------------------------- HTTP entry

function __rpcRewriteBody(buf, rid) {
  // 缓存命中时返回的是「上一次」的响应，里面的 rpcId 是旧的。
  // DSH client-connection 会校验 full.rpcId === 本次请求的 rpcId，否则抛
  // `rpcId mismatch for ...: sent X, got Y` → UI 拿不到数据。
  // → 命中缓存时把响应里的 rpcId 改成本次请求的 rpcId。
  try {
    if (!rid) return buf;
    const s = buf.toString('utf8');
    if (s.indexOf('"rpcId"') < 0) return buf;
    return Buffer.from(s.replace(/"rpcId":"[^"]*"/, '"rpcId":' + JSON.stringify(rid)), 'utf8');
  } catch (e) { return buf; }
}

function handle(req, res) {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'dsh.local'}`);
  } catch {
    res.writeHead(400).end();
    return;
  }
  const pathname = url.pathname;
  // 发送消息后清掉 session/list 的软缓存：旧响应里的 running:true 会让 UI 把主按钮卡在「停止」
  if (pathname === '/api/session/prompt') {
    try {
      const sc = globalThis.__dshmSoftCache;
      if (sc) for (const k of Array.from(sc.keys())) if (k.indexOf('/api/session/list|') === 0) sc.delete(k);
    } catch {}
  }
  // 临时访问日志：排查「手机打开微信条目却显示别的页面」
  // 临时访问日志：排查「手机打开微信条目却显示别的页面」
  try {
    const __t0 = Date.now();
    res.on('finish', () => {
      const __ms = Date.now() - __t0;
      if (__ms >= 1000) { try { appendFileSync(path.join(HERE, 'perf.log'), new Date().toISOString() + ' ' + __ms + 'ms ' + req.method + ' ' + pathname + '\n'); } catch {} }
    });
    const __accPath = path.join(HERE, 'access.log');
    if (existsSync(__accPath) && statSync(__accPath).size > 4 * 1024 * 1024) {
      try { renameSync(__accPath, path.join(HERE, 'access.1.log')); } catch {}
    }
    appendFileSync(
      __accPath,
      new Date().toISOString() + ' ' + req.method + ' ' + pathname +
      (url.search ? '?k=' + url.searchParams.get('k') : '') +
      ' ua=' + String(req.headers['user-agent'] || '').slice(0, 40) + '\n'
    );
  } catch (e) {}

  const staticEntry = STATIC.get(pathname);
  if (staticEntry) {
    sendStatic(req, res, staticEntry);
    return;
  }

  // 布局探针回收端：mobile.js 扫出越界元素后 POST 上来，落到 diag.jsonl 供排查。
  // 只接受已配对设备，避免任何路过的人往磁盘写东西。
  // 自签 CA 下载：手机装一次并信任后，局域网走 HTTPS 才成为安全上下文，
  // 语音输入（getUserMedia）才有得用。
  if (pathname === '/__m/ca.cer' || pathname === '/__m/ca.crt') {
    try {
      const der = readFileSync(path.join(HERE, 'certs', 'ca.cer'));
      res.writeHead(200, {
        'content-type': 'application/x-x509-ca-cert',
        'content-length': der.byteLength,
        'content-disposition': 'attachment; filename="dsh-ca.cer"',
        'cache-control': 'no-store',
      });
      res.end(der);
    } catch (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`dsh-mobile: 没有找到 CA 证书（certs/ca.cer）— ${err.message}\n`);
    }
    return;
  }

  // ---------------------------------------------------------------- 微信桥
  // 把 /__m/wx/... 转发到本机 wechat-bridge（127.0.0.1:8770）。
  // 为什么不直接开 8770 给手机：8765 已经对手机放行，且带配对鉴权；
  // 新增端口需要管理员权限加防火墙规则，走这里可完全避免。
  // ---------------------------------------------------------------- 手机浏览 / 下载电脑文件
  //
  // 手机端 App 里只有 DSH 自己在对话里渲染出来的附件才有「下载」按钮；
  // 电脑上随便一个文件（包括就地生成的产物、桌面上的 ipa）没有入口。
  // 这里加两个端点：
  //   GET /__m/files?path=<目录>   列出目录（手机友好的 HTML）
  //   GET /__m/dl?path=<文件>      以附件形式下载
  // 只为已配对的人开放（cookie 或 ?k=PIN），并且限制在允许的根目录内。
  const SHARE_ROOTS = (() => {
    const env = process.env.DSHM_SHARE_ROOT;
    if (env) return env.split(';').map((s) => s.trim()).filter(Boolean).map((s) => path.resolve(s));
    const roots = ['D:' + path.sep, 'C:' + path.sep + 'Users' + path.sep + '14299'];
    return roots.map((s) => path.resolve(s));
  })();

  function shareAllowed(p0) {
    let abs;
    try { abs = path.resolve(p0); } catch { return false; }
    const low = abs.toLowerCase();
    return SHARE_ROOTS.some((r) => {
      const rl = r.toLowerCase();
      return low === rl || low.startsWith(rl.endsWith(path.sep) ? rl : rl + path.sep);
    });
  }

  function authedOrPin(req2, url2) {
    if (isAuthed(req2)) return true;
    const k = url2.searchParams.get('k');
    return !!(k && STATE.pin && safeEqual(String(k), String(STATE.pin)));
  }

  // 按文件名在常见目录里搜真实路径（供页面在 DOM 里取不到地址时兜底）
  const FIND_ROOTS = (() => {
    const env = process.env.DSHM_FIND_ROOT;
    if (env) return env.split(';').map((x) => x.trim()).filter(Boolean).map((x) => path.resolve(x));
    return ['D:' + path.sep + 'Ai' + path.sep + 'DSH' + path.sep + '腳本',
            'D:' + path.sep + 'Ai' + path.sep + 'DSH', 'D:' + path.sep + 'Data',
            'C:' + path.sep + 'Users' + path.sep + '14299' + path.sep + 'Downloads'].map((x) => path.resolve(x));
  })();

  // 名字→路径 内存表：命中过就不再扫盘（最多 200 条）
  const FIND_MEMO = new Map();

  if (pathname === '/__m/find') {
    if (!authedOrPin(req, url)) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('pair first\n');
      return;
    }
    const name = (url.searchParams.get('name') || '').trim();
    if (!name) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{"ok":false,"error":"name required"}');
      return;
    }
    const want = name.toLowerCase();

    const memoPath = FIND_MEMO.get(want);
    if (memoPath) {
      try {
        const st = statSync(memoPath);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: true, name, memo: true, results: [{ path: memoPath, size: st.size, mtime: st.mtimeMs }] }));
        return;
      } catch { FIND_MEMO.delete(want); }
    }
    const skip = new Set(['node_modules', '.git', '$Recycle.Bin', 'System Volume Information',
      'Windows', 'Program Files', 'Program Files (x86)', 'AppData', '.cache', 'dist', 'build']);
    const found = [];
    const deadline = Date.now() + 1500;
    // 逐层（BFS）：先扫根目录的直接文件，再下一层，保证工作目录里的文件很快命中
    let queue = FIND_ROOTS.map((r) => ({ dir: r, depth: 0 }));
    while (queue.length && Date.now() < deadline && found.length < 10) {
      const next = [];
      for (const item of queue) {
        if (Date.now() > deadline || found.length >= 10) break;
        if (item.depth > 4) continue;
        let ents = [];
        try { ents = readdirSync(item.dir, { withFileTypes: true }); } catch { continue; }
        for (const e of ents) {
          if (Date.now() > deadline || found.length >= 10) break;
          const full = path.join(item.dir, e.name);
          if (e.isDirectory()) {
            if (skip.has(e.name) || e.name.startsWith('.')) continue;
            next.push({ dir: full, depth: item.depth + 1 });
          } else if (e.name.toLowerCase() === want) {
            try { const st = statSync(full); found.push({ path: full, size: st.size, mtime: st.mtimeMs }); } catch {}
          }
        }
      }
      queue = next;
    }
    found.sort((a, b) => b.mtime - a.mtime);
    if (found.length && found[0]) {
      try { if (FIND_MEMO.size > 200) FIND_MEMO.clear(); FIND_MEMO.set(want, found[0].path); } catch {}
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true, name, root: FIND_ROOTS, results: found.slice(0, 5) }));
    return;
  }

  if (pathname === '/__m/files') {
    if (!authedOrPin(req, url)) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('pair first\n');
      return;
    }
    let dir = url.searchParams.get('path') || SHARE_ROOTS[0];
    try { dir = path.resolve(dir); } catch { }
    if (!shareAllowed(dir)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('forbidden\n');
      return;
    }
    let names = [];
    try { names = readdirSync(dir); } catch (e) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('目录读取失败: ' + e.message + '\n');
      return;
    }
    const entries = [];
    for (const name of names) {
      const full = path.join(dir, name);
      let st; try { st = statSync(full); } catch { continue; }
      entries.push({ name, isDir: st.isDirectory(), size: st.size });
    }
    entries.sort((a, b) => (a.isDir === b.isDir) ? a.name.localeCompare(b.name) : (a.isDir ? -1 : 1));
    const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const fmt = (n) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1073741824).toFixed(2) + ' GB';
    const kq = encodeURIComponent(STATE.pin);
    const rows = entries.map((e2) => {
      const full = path.join(dir, e2.name);
      const href = '/__m/' + (e2.isDir ? 'files' : 'dl') + '?path=' + encodeURIComponent(full) + '&k=' + kq;
      return '<a class="row" data-dl="1" href="' + href + '"><span class="ico">' + (e2.isDir ? '📁' : '📄') + '</span>'
        + '<span class="nm">' + esc(e2.name) + '</span><span class="sz">' + (e2.isDir ? '' : fmt(e2.size)) + '</span></a>';
    }).join('');
    const parent = path.dirname(dir);
    const up = (shareAllowed(parent) && parent !== dir)
      ? '<a class="row" href="/__m/files?path=' + encodeURIComponent(parent) + '&k=' + kq + '"><span class="ico">⬆️</span><span class="nm">上一级</span><span class="sz"></span></a>'
      : '';
    const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<title>电脑文件</title><style>'
      + 'body{margin:0;background:#111;color:#eee;font:15px/1.4 -apple-system,system-ui,sans-serif}'
      + 'header{position:sticky;top:0;background:#1a1a1a;padding:14px 16px;border-bottom:1px solid #2a2a2a}'
      + 'header h1{margin:0;font-size:15px;font-weight:600;color:#9ad0a8}header p{margin:4px 0 0;font-size:12px;color:#888;word-break:break-all}'
      + 'main{padding:8px 10px 40px}'
      + '.row{display:flex;align-items:center;gap:10px;padding:12px 10px;border-radius:10px;text-decoration:none;color:#eee}'
      + '.row:active{background:#222}.ico{width:22px;text-align:center}.nm{flex:1;word-break:break-all}.sz{color:#777;font-size:12px}'
      + '.empty{color:#777;text-align:center;padding:40px}'
      + '</style></head><body><header><h1>电脑文件</h1><p>' + esc(dir) + '</p></header><main>'
      + up + (rows || '<p class="empty">空目录</p>') + '</main>'
      + '<script>document.addEventListener("click",function(e){'
      + 'var a=e.target.closest&&e.target.closest("a[data-dl]");if(!a)return;'
      + 'if((a.getAttribute("href")||"").indexOf("/__m/files")>=0)return;'
      + 'try{if(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.dshmDownload){e.preventDefault();window.webkit.messageHandlers.dshmDownload.postMessage({url:a.href});}}catch(err){}'
      + '},true);</script>'
      + '</body></html>';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
    return;
  }

  if (pathname === '/__m/raw') {
    // 内嵌显示（不强制下载）：图片/PDF 等直接渲染，手机可长按「存储到照片」。
    // 这条不依赖 App 是否为支持 WKDownload 的新版，任何版本都能用。
    if (!authedOrPin(req, url)) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('pair first\n');
      return;
    }
    let file = url.searchParams.get('path') || '';
    try { file = path.resolve(file); } catch { }
    if (!file || !shareAllowed(file)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('forbidden\n');
      return;
    }
    let st; try { st = statSync(file); } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found\n');
      return;
    }
    if (!st.isFile()) { res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }); res.end('not a file\n'); return; }
    const ext = path.extname(file).toLowerCase();
    const MIME = {
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
      '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.heic': 'image/heic',
      '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8',
      '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
    };
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'content-length': st.size,
      'content-disposition': 'inline',
      'cache-control': 'no-store',
    });
    createReadStream(file).on('error', () => { try { res.destroy(); } catch { } }).pipe(res);
    return;
  }

  // ---- fast path: /api/file?path=... 直接从磁盘流式返回 ----
  // DSH 0.3.0-rc.5 的 /api/file 用 fs.readBytes 把整个文件读进内存再 new Response(bytes)：
  // 13MB 的 IPA TTFB 要 4~18 秒（旧版本是流式，很快）。
  // 文件就在本机，已认证请求直接 createReadStream → 毫秒级。
  if (pathname === '/api/file' && (req.method === 'GET' || req.method === 'HEAD') && isAuthed(req)) {
    try {
      const fp = path.resolve(url.searchParams.get('path') || '');
      if (shareAllowed(fp)) {
        let st; try { st = statSync(fp); } catch {}
        if (st && st.isFile()) {
          const ext = path.extname(fp).toLowerCase();
          const MIME = {
            '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
            '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.heic': 'image/heic',
            '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8',
            '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
            '.ipa': 'application/octet-stream', '.apk': 'application/octet-stream',
            '.exe': 'application/octet-stream', '.dmg': 'application/octet-stream',
          };
          res.writeHead(200, {
            'content-type': MIME[ext] || 'application/octet-stream',
            'content-length': st.size,
            'cache-control': 'private, max-age=31536000, immutable',
          });
          if (req.method === 'HEAD') { res.end(); return; }
          createReadStream(fp).on('error', () => { try { res.destroy(); } catch {} }).pipe(res);
          return;
        }
      }
    } catch {}
  }

  if (pathname === '/__m/dl') {
    if (!authedOrPin(req, url)) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('pair first\n');
      return;
    }
    let file = url.searchParams.get('path') || '';
    try { file = path.resolve(file); } catch { }
    if (!file || !shareAllowed(file)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('forbidden\n');
      return;
    }
    let st; try { st = statSync(file); } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found\n');
      return;
    }
    if (!st.isFile()) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not a file\n');
      return;
    }
    const name = path.basename(file);
    const ascii = name.replace(/[^\x20-\x7E]/g, '_');
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': st.size,
      'content-disposition': 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(name),
      'cache-control': 'no-store',
    });
    createReadStream(file).on('error', () => { try { res.destroy(); } catch { } }).pipe(res);
    return;
  }

  if (pathname === '/__m/wx' || pathname.startsWith('/__m/wx/')) {
    const sub = pathname.replace(/^\/__m\/wx/, '') || '/';
    const targetPath = (sub.startsWith('/') ? sub : '/' + sub) + (url.search || '');
    const upstream = http.request(
      {
        host: '127.0.0.1',
        port: 8770,
        path: targetPath,
        method: req.method,
        headers: Object.assign({}, req.headers, { host: '127.0.0.1:8770' }),
      },
      (up) => {
        // MJPEG 是持续流，必须逐块转发，不能缓冲
        res.writeHead(up.statusCode || 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on('timeout', () => { try { upstream.destroy(new Error('ETIMEDOUT')); } catch {} });

  upstream.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      }
      res.end(`wechat-bridge 未响应：${err.message}\n`);
    });
    req.pipe(upstream);
    return;
  }

  if (pathname === '/__m/diag' && req.method === 'POST') {
    if (!isAuthed(req)) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('pair first\n');
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 262144) {
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const record = {
          at: new Date().toISOString(),
          from: clientIp(req),
          ua: String(req.headers['user-agent'] || ''),
          report: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        };
        const diagPath = path.join(HERE, 'diag.jsonl');
        // 长期运行会一直写，超过 2 MB 就轮转一份，避免无限增长
        try {
          if (existsSync(diagPath) && statSync(diagPath).size > 2 * 1024 * 1024) {
            renameSync(diagPath, path.join(HERE, 'diag.1.jsonl'));
          }
        } catch { /* 轮转失败就继续追加 */ }
        appendFileSync(diagPath, JSON.stringify(record) + '\n', 'utf8');
      } catch (err) {
        console.log(`[diag] write failed: ${err.message}`);
      }
      res.writeHead(204);
      res.end();
    });
    return;
  }

  // Funnel 单请求体上限 ~256KB：手机把大文件切成 <200KB 小片 POST 到这里，
  // 代理落盘拼接，最后一片(done=1)时流式转给上游 /api/session/uploadFileBinary。
  if (pathname === '/__m/upload' && req.method === 'POST') {
    if (!isAuthed(req)) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('pair first\n');
      return;
    }
    const sid = String(url.searchParams.get('sid') || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 48);
    const idx = Number(url.searchParams.get('i') || 0);
    const total = Number(url.searchParams.get('total') || 0);
    const targetRaw = String(url.searchParams.get('target') || '');
    let target = targetRaw;
    try {
      const tu = new URL(targetRaw, 'http://dsh.local');
      target = tu.pathname + tu.search;
    } catch {}
    const ctype = String(url.searchParams.get('ctype') || 'application/octet-stream');
    const done = url.searchParams.get('done') === '1';
    if (!sid || !Number.isFinite(idx) || idx < 0 || !target.startsWith('/api/session/uploadFileBinary')) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('bad upload request\n');
      return;
    }
    const dir = path.join(HERE, 'tmp', 'uploads');
    try { mkdirSync(dir, { recursive: true }); } catch {}
    const part = path.join(dir, sid + '.part');
    const ws = createWriteStream(part, { flags: idx === 0 ? 'w' : 'a' });
    ws.on('error', () => {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('chunk write failed\n');
    });
    ws.on('finish', () => {
      if (!done) {
        res.writeHead(204);
        res.end();
        return;
      }
      let size = 0;
      try { size = statSync(part).size; } catch {}
      const headers = { ...proxyHeaders(req) };
      headers['content-type'] = ctype;
      headers['content-length'] = String(size);
      delete headers['content-encoding'];
      delete headers['transfer-encoding'];
      const options = {
        host: UP.host,
        port: UP.port,
        method: 'POST',
        path: target,
        headers,
        agent: false,
        timeout: 300000,
      };
      const up = http.request(options, (upRes) => {
        const chunks = [];
        upRes.on('data', (c) => chunks.push(c));
        upRes.on('end', () => {
          try { unlinkSync(part); } catch {}
          let body = Buffer.concat(chunks);
          const enc = String(upRes.headers['content-encoding'] || '').toLowerCase();
          if (enc.includes('gzip')) { try { body = zlib.gunzipSync(body); } catch {} }
          else if (enc.includes('br')) { try { body = zlib.brotliDecompressSync(body); } catch {} }
          else if (enc.includes('deflate')) { try { body = zlib.inflateSync(body); } catch {} }
          const h = { ...upRes.headers };
          delete h['content-encoding'];
          delete h['transfer-encoding'];
          h['content-length'] = String(body.byteLength);
          res.writeHead(upRes.statusCode || 502, h);
          res.end(body);
        });
      });
      up.on('error', (err) => {
        try { unlinkSync(part); } catch {}
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('dsh-mobile: upload upstream failed — ' + err.message + '\n');
        } else {
          res.destroy();
        }
      });
      up.on('timeout', () => { try { up.destroy(new Error('timeout')); } catch {} });
      createReadStream(part).on('error', () => { try { up.destroy(new Error('read part failed')); } catch {} }).pipe(up);
    });
    req.pipe(ws);
    return;
  }

  // 免认证的自检端点：人在外网时用来判断到底是代理挂了还是 DSH 挂了。
  // 只暴露端口与进程计数，不含 PIN、不含 cookie、不含密钥。
  if (pathname === '/__m/status') {    // 只读缓存，绝不在请求路径里做同步进程调用
    let probe = statusProbeCached();
    let pids = probe.pids;
    let ports = probe.ports;
    // 缓存过期就后台刷新，本次仍用旧值立即返回
    if (Date.now() - probe.at > __STATUS_TTL_MS) {
      statusProbeRefreshAsync();
    }
    // 只有缓存里明确「有 DSH 在跑，但不是当前上游端口」时才触发自愈
    if (UP.port !== 0 && ports.length > 0 && !ports.includes(UP.port)) {
      discoverUpstream(true);
      statusProbeRefreshAsync();
      probe = statusProbeCached();
      pids = probe.pids;
      ports = probe.ports;
    }
    const payload = {
      ok: ports.length > 0 && ports.includes(UP.port),
      proxy: { port: ARGS.port, listen: ARGS.listen, tls: Boolean(ARGS.tlsCert) },
      upstream: {
        authority: upAuthority(),
        port: UP.port,
        auto: autoUpstream,
        dshProcesses: pids.length,
        dshListening: ports,
      },
      uptimeSeconds: Math.round(process.uptime()),
    };
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(payload, null, 2));
    return;
  }

  if (pathname === '/__m/pin' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const ip = clientIp(req);
      const guard = pinGuard(ip);
      if (!guard.allowed) {
        res.writeHead(429, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'retry-after': String(Math.max(1, guard.retryAfter)),
        });
        res.end(pairingPage('locked', '/'));
        return;
      }

      const body = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const pin = String(body.get('pin') || '').trim();
      const next = String(body.get('next') || url.searchParams.get('next') || '/');
      const dest = next.startsWith('/') && !next.startsWith('//') ? next : '/';
      if (!safeEqual(pin, STATE.pin)) {
        pinFailure(ip);
        console.log(`[pin] ${ip} 失败`);
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(pairingPage('bad-pin', dest));
        return;
      }
      pinSuccess(ip);
      const attrs = [
        `${GATE_NAME}=${GATE_VALUE}`,
        `Max-Age=${String(180 * 86400)}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
      ];
      if (ARGS.tlsCert) attrs.push('Secure');
      console.log(`[pair] ${ip} -> ${dest}`);
      res.writeHead(303, { 'set-cookie': attrs.join('; '), location: dest });
      res.end();
    });
    return;
  }

  // 允许直接用 ?k=<pin> 配对（二维码/手输链接）
  const queryPin = url.searchParams.get('k');
  if (queryPin !== null) {
    const ip = clientIp(req);
    const guard = pinGuard(ip);
    if (!guard.allowed) {
      res.writeHead(429, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': String(Math.max(1, guard.retryAfter)),
      });
      res.end(pairingPage('locked', '/'));
      return;
    }
    if (safeEqual(queryPin, STATE.pin)) {
      pinSuccess(ip);
      const attrs = [`${GATE_NAME}=${GATE_VALUE}`, `Max-Age=${String(180 * 86400)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
      if (ARGS.tlsCert) attrs.push('Secure');
      url.searchParams.delete('k');
      const dest = url.pathname + (url.searchParams.toString() ? `?${url.searchParams.toString()}` : '');
      res.writeHead(303, { 'set-cookie': attrs.join('; '), location: dest });
      res.end();
      return;
    }
    pinFailure(ip);
  }

  if (!isAuthed(req)) {
    const accept = String(req.headers.accept || '');
    if (wantsHtml(req) && accept.includes('text/html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : pairingPage('none', pathname));
      return;
    }
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('dsh-mobile: pairable device required\n');
    return;
  }

  // ---- /api/models/catalog 内存缓存 + 过期后后台刷新（stale-while-revalidate）----
  // DSH 0.3.0-rc.5 起 buildModelCatalog 逐 provider 走 listModels/resolveModelInfo → 一次 3s+；
  // 页面被 llm/adapters-updated 事件驱动每秒重发 → 占满 WKWebView 同域 6 条连接 → 其它请求全排队。
  // 缓存 TTL 5 分钟；过期后仍立即回旧缓存，同时后台刷一次（不阻塞任何请求）。
  if (pathname === '/api/models/catalog' && req.method === 'POST') {
    const cc0 = [];
    req.on('data', (c) => cc0.push(c));
    req.on('end', () => {
      const bodyIn = Buffer.concat(cc0);
      const cached = globalThis.__dshmCatalogCache;
      const CATALOG_TTL = 300000;

      const doUpstream = (cb) => {
        const headers = proxyHeaders(req);
        headers['content-length'] = String(bodyIn.byteLength);
        headers['accept-encoding'] = 'identity';
        const up = http.request({ host: UP.host, port: UP.port, method: 'POST', path: req.url, headers, agent: false, timeout: 60000 }, (upRes) => {
          const cc = [];
          upRes.on('data', (c) => cc.push(c));
          upRes.on('end', () => {
            const b = Buffer.concat(cc);
            if ((upRes.statusCode || 0) === 200) globalThis.__dshmCatalogCache = { at: Date.now(), body: b };
            cb(upRes.statusCode || 502, b);
          });
        });
        up.on('error', () => cb(502, null));
        up.on('timeout', () => { try { up.destroy(new Error('timeout')); } catch {} });
        up.end(bodyIn);
      };

      if (cached) {
        let __rid0 = ''; try { __rid0 = JSON.parse(bodyIn.toString('utf8')).rpcId || ''; } catch {}
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(__rpcRewriteBody(cached.body, __rid0));
        if (Date.now() - cached.at > CATALOG_TTL && !globalThis.__dshmCatalogRefreshing) {
          globalThis.__dshmCatalogRefreshing = true;
          doUpstream(() => { globalThis.__dshmCatalogRefreshing = false; });
        }
        return;
      }

      let st = globalThis.__dshmCatalogState;
      if (!st) st = globalThis.__dshmCatalogState = { waiters: [], busy: false };
      let __ridw = ''; try { __ridw = JSON.parse(bodyIn.toString('utf8')).rpcId || ''; } catch {}
      st.waiters.push({ res, rid: __ridw });
      if (st.busy) return;
      st.busy = true;
      doUpstream((status, b) => {
        const ws = st.waiters; st.waiters = []; st.busy = false;
        for (const w of ws) {
          try {
            if (status === 200) {
              w.res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
              w.res.end(__rpcRewriteBody(b, w.rid));
            } else {
              w.res.writeHead(status || 502, { 'content-type': 'text/plain; charset=utf-8' });
              w.res.end('catalog upstream failed\n');
            }
          } catch {}
        }
      });
    });
    return;
  }

  // ---- 页面刚打开时的 burst 读接口软缓存 60s ----
  // DSH 0.3.0 这些启动 RPC 各自 3~9 秒（session/list 9s、account/getBalance 7.7s、getNotifications 7.5s、
  // pluginInventory/list 5s…），页面一开同时发 → 6 条连接被占满 → 延迟胶囊 15~23 秒。
  // 60 秒内同 payload 的重复调用直接回缓存。key 去掉每次不同的 rpcId。
  const SOFT_PATHS = [
    '/api/session/list', '/api/account/getBalance', '/api/account/getNotifications', '/api/account/getProfile',
    '/api/pluginInventory/list', '/api/dynamicCordisRunner/inventory', '/api/dynamicCordisRunner/syncInspectManifest',
    '/api/permissionPresets/catalog', '/api/remoteConnection/status', '/api/settings/describe',
    '/api/credentials/describe', '/api/web/listProviders', '/api/agentPresets/list',
    '/api/commands/list', '/api/skills/list', '/api/sessionStatus/mark',
    '/api/deviceHub/reportBrowserDetails', '/api/deviceHub/reportRecognition',
    '/api/cuaAccess/systemStatus', '/api/cuaAccess/applications', '/api/cuaAccess/applicationIcons',
    '/api/cuaAccess/systemInputConfiguration', '/api/cuaAccess/previewAvailable', '/api/cuaAccess/animationsAvailable',
    '/api/schedule/catalog', '/open-in-app/apps',
    '/api/llm/listProviders', '/api/llm/listConfigurableProviders'
  ];
  if (req.method === 'POST' && SOFT_PATHS.indexOf(pathname) >= 0) {
    const cc1 = [];
    req.on('data', (c) => cc1.push(c));
    req.on('end', () => {
      const bodyIn = Buffer.concat(cc1);
      try {
        (globalThis.__dshmSoftBodies || (globalThis.__dshmSoftBodies = {}))[pathname] = bodyIn;
        globalThis.__dshmSoftLastAct = Date.now();
      } catch {}
      const key = pathname + '|' + bodyIn.toString('utf8').replace(/"rpcId":"[^"]*"/, '"rpcId":""');
      const store = globalThis.__dshmSoftCache || (globalThis.__dshmSoftCache = new Map());
      const hit = store.get(key);
      // session/list 的缓存若还写着 running:true（当时正在跑）：不能直接回 ——
      // turn 结束后 UI 会仍以为在跑 → 一直显示「思考中」。这种就穿透重取。
      const hitRunning = pathname === '/api/session/list' && hit && hit.body.indexOf('"running":true') >= 0;
      // 同理：缓存里 active 提问（userQuestions.active 非空）还挂着 → submit 之后页面回读旧快照 → 提问卡反复弹
      let hitQuestion = false;
      try { hitQuestion = pathname === '/api/session/list' && !!hit && /"userQuestions":\{"active":\s*\[[^\]]/.test(hit.body.toString('utf8')); } catch {}
      if (hit && Date.now() - hit.at < 300000 && !hitRunning && !hitQuestion) {
        let __rids = ''; try { __rids = JSON.parse(bodyIn.toString('utf8')).rpcId || ''; } catch {}
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(__rpcRewriteBody(hit.body, __rids));
        return;
      }
      const headers = proxyHeaders(req);
      headers['content-length'] = String(bodyIn.byteLength);
      headers['accept-encoding'] = 'identity';
      const up = http.request({ host: UP.host, port: UP.port, method: 'POST', path: req.url, headers, agent: false, timeout: 60000 }, (upRes) => {
        const cc = [];
        upRes.on('data', (c) => cc.push(c));
        upRes.on('end', () => {
          const b = Buffer.concat(cc);
          if ((upRes.statusCode || 0) === 200) store.set(key, { at: Date.now(), body: b });
          const h = { ...upRes.headers };
          delete h['content-encoding']; delete h['transfer-encoding'];
          h['content-length'] = String(b.byteLength);
          h['cache-control'] = 'no-store';
          res.writeHead(upRes.statusCode || 502, h);
          res.end(b);
        });
      });
      up.on('error', (err) => {
        if (!res.headersSent) { res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }); res.end('softcache upstream failed: ' + err.message + '\n'); }
      });
      up.on('timeout', () => { try { up.destroy(new Error('timeout')); } catch {} });
      up.end(bodyIn);
    });
    return;
  }

  // ---- 轮询 GET 接口 2.5s 微缓存 ----
  // 页面每秒打 dsh-help-me-to-ask/pending|session-prefs、dsh-tts-api/notify、genn/scope、modlens/paste
  // 一大堆；DSH 0.3.0 每个都要 1~2 秒 → 6 条连接坐满，整个页面都慢（含 intro 素材、编辑框）。
  // 2.5 秒内同 URL 直接回缓存。轮询型状态 2.5s 的陈旧无感。
  const POLL_GET = ['/dsh-help-me-to-ask/pending', '/dsh-help-me-to-ask/session-prefs', '/dsh-tts-api/notify', '/genn/scope', '/modlens/paste'];
  if (req.method === 'GET' && POLL_GET.indexOf(pathname) >= 0) {
    const pk = pathname + (url.search || '');
    const pst = globalThis.__dshmPollCache || (globalThis.__dshmPollCache = new Map());
    const phit = pst.get(pk);
    if (phit && Date.now() - phit.at < 60000) {
      res.writeHead(200, { 'content-type': phit.ct || 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(phit.body);
      return;
    }
    const headers = proxyHeaders(req);
    headers['accept-encoding'] = 'identity';
    const up = http.request({ host: UP.host, port: UP.port, method: 'GET', path: req.url, headers, agent: false, timeout: 30000 }, (upRes) => {
      const cc = [];
      upRes.on('data', (c) => cc.push(c));
      upRes.on('end', () => {
        const b = Buffer.concat(cc);
        const ct = String(upRes.headers['content-type'] || 'application/json; charset=utf-8');
        if ((upRes.statusCode || 0) === 200) pst.set(pk, { at: Date.now(), body: b, ct });
        const h = { ...upRes.headers };
        delete h['content-encoding']; delete h['transfer-encoding'];
        h['content-length'] = String(b.byteLength);
        h['cache-control'] = 'no-store';
        res.writeHead(upRes.statusCode || 502, h);
        res.end(b);
      });
    });
    up.on('error', (err) => { if (!res.headersSent) { res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }); res.end('poll cache upstream failed: ' + err.message + '\n'); } });
    up.on('timeout', () => { try { up.destroy(new Error('timeout')); } catch {} });
    up.end();
    return;
  }

  // ---- 静态资源（开场动画素材等）内存缓存 1 小时 ----
  // DSH 0.3.0 每个请求都 1~2s（服务端慢）→ intro 的几十个素材（three.js、png、wav…）要 20 秒才加载完
  // →「等很久才到启动画面」+ 配音素材晚到 → 没声音。静态文件不会变，缓存一次后面 reload 全 0ms。
  if (req.method === 'GET' && (
        pathname.indexOf('/unit02-intro/') === 0 || pathname.indexOf('/rei-intro/') === 0 ||
        pathname.indexOf('/shinji-intro/') === 0 || pathname.indexOf('/mari-intro/') === 0 ||
        pathname.indexOf('/assets/') === 0 || pathname.indexOf('/plugins/') === 0)) {
    const sk = req.url;
    const sst = globalThis.__dshmStaticCache || (globalThis.__dshmStaticCache = new Map());
    const shit = sst.get(sk);
    if (shit) {
      res.writeHead(200, { 'content-type': shit.ct, 'content-length': String(shit.body.byteLength), 'cache-control': 'public, max-age=31536000, immutable' });
      res.end(shit.body);
      return;
    }
    const headers = proxyHeaders(req);
    headers['accept-encoding'] = 'identity';
    const up = http.request({ host: UP.host, port: UP.port, method: 'GET', path: req.url, headers, agent: false, timeout: 60000 }, (upRes) => {
      const cc = [];
      upRes.on('data', (c) => cc.push(c));
      upRes.on('end', () => {
        const b = Buffer.concat(cc);
        const ct = String(upRes.headers['content-type'] || 'application/octet-stream');
        if ((upRes.statusCode || 0) === 200 && b.byteLength <= 8 * 1024 * 1024) sst.set(sk, { body: b, ct });
        const h = { ...upRes.headers };
        delete h['content-encoding']; delete h['transfer-encoding'];
        h['content-length'] = String(b.byteLength);
        h['cache-control'] = 'no-store';
        res.writeHead(upRes.statusCode || 502, h);
        res.end(b);
      });
    });
    up.on('error', (err) => { if (!res.headersSent) { res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }); res.end('static cache upstream failed: ' + err.message + '\n'); } });
    up.on('timeout', () => { try { up.destroy(new Error('timeout')); } catch {} });
    up.end();
    return;
  }

  // ---- $events/result 审计日志（排查「选了模型 → 重新连接中 → 又弹同一个问题」）----
  // 这条是「回答提问」的 RPC。服务端 gateway 会校验 clientId 属于活着的 $events 流；
  // 流断了（ws reconnect）→ "identifies no active event stream" → 回答被丢 → 问题还在 → 反复弹。
  if (pathname === '/api/$events/result' && req.method === 'POST') {
    const ccq = [];
    req.on('data', (c) => ccq.push(c));
    req.on('end', () => {
      const b0 = Buffer.concat(ccq);
      const headers = proxyHeaders(req);
      headers['content-length'] = String(b0.byteLength);
      headers['accept-encoding'] = 'identity';
      const up = http.request({ host: UP.host, port: UP.port, method: 'POST', path: req.url, headers, agent: false, timeout: 60000 }, (upRes) => {
        const cc2 = [];
        upRes.on('data', (c) => cc2.push(c));
        upRes.on('end', () => {
          const b = Buffer.concat(cc2);
          try { appendFileSync(path.join(HERE, 'evresult.log'), new Date().toISOString() + ' ' + b0.toString('utf8').slice(0, 300) + ' => ' + upRes.statusCode + ' ' + b.toString('utf8').slice(0, 500) + '\n'); } catch {}
          const h = { ...upRes.headers };
          delete h['content-encoding']; delete h['transfer-encoding'];
          h['content-length'] = String(b.byteLength);
          res.writeHead(upRes.statusCode || 502, h);
          res.end(b);
        });
      });
      up.on('error', () => { if (!res.headersSent) { res.writeHead(502, { 'content-type': 'text/plain' }); res.end('events/result upstream failed\n'); } });
      up.on('timeout', () => { try { up.destroy(new Error('timeout')); } catch {} });
      up.end(b0);
    });
    return;
  }

  handleProxy(req, res);
}

// ---------------------------------------------------------------- WebSocket upgrade

function serializeHandshake(res) {
  const lines = [`HTTP/1.1 ${res.statusCode} ${res.statusMessage || 'Switching Protocols'}`];
  for (const [k, v] of Object.entries(res.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const item of v) lines.push(`${k}: ${item}`);
    else lines.push(`${k}: ${v}`);
  }
  return lines.join('\r\n') + '\r\n\r\n';
}

function handleUpgrade(req, clientSocket, head) {
  clientSocket.on('error', () => clientSocket.destroy());
  try { appendFileSync(path.join(HERE, 'ws.log'), new Date().toISOString() + ' OPEN ' + (req.url || '') + '\n'); } catch {}

  if (!isAuthed(req)) {
    clientSocket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return;
  }

  const upstream = http.request({
    host: ARGS.upstreamHost,
    port: UP.port,
    method: req.method,
    path: req.url,
    headers: proxyHeaders(req),
    agent: false,
  });

  upstream.on('upgrade', (upRes, upSocket, upHead) => {
    clientSocket.write(serializeHandshake(upRes));
    if (upHead && upHead.length) clientSocket.write(upHead);
    upSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upSocket.destroy());
    upSocket.pipe(clientSocket);
    clientSocket.pipe(upSocket);
    try {
      appendFileSync(path.join(HERE, 'ws.log'), new Date().toISOString() + ' UPGRADED ' + (req.url || '') + '\n');
      upSocket.on('close', () => { try { appendFileSync(path.join(HERE, 'ws.log'), new Date().toISOString() + ' CLOSE(up) ' + (req.url || '') + '\n'); } catch {} });
      clientSocket.on('close', () => { try { appendFileSync(path.join(HERE, 'ws.log'), new Date().toISOString() + ' CLOSE(client) ' + (req.url || '') + '\n'); } catch {} });
    } catch {}
  });

  upstream.on('response', (upRes) => {
    clientSocket.write(serializeHandshake(upRes));
    upRes.pipe(clientSocket);
  });

  upstream.on('error', (err) => {
    console.log(`[ws] upstream error: ${err.message}`);
    clientSocket.destroy();
  });

  if (head && head.length) upstream.write(head);
  upstream.end();
}

// ---------------------------------------------------------------- boot

function localAddresses() {
  const out = [];
  const interfaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(interfaces)) {
    for (const addr of addrs || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      out.push({ name, address: addr.address });
    }
  }
  return out;
}

function banner(protocol) {
  const lines = [];
  lines.push('');
  lines.push('  DSH Mobile  ·  手机 ↔ 这台电脑的同一个会话');
  lines.push('  ' + '─'.repeat(58));
  const urls = [];
  if (ARGS.publicUrl) urls.push(ARGS.publicUrl);
  for (const { name, address } of localAddresses()) {
    urls.push(`${protocol}//${address}:${ARGS.port}/?k=${STATE.pin}`);
    lines.push(`  ${name.padEnd(14)} ${protocol}//${address}:${ARGS.port}/?k=${STATE.pin}`);
  }
  lines.push(`  本机            ${protocol}://127.0.0.1:${ARGS.port}/?k=${STATE.pin}`);
  lines.push('  ' + '─'.repeat(58));
  lines.push(`  PIN             ${STATE.pin}`);
  lines.push(`  上游            ${upAuthority()}`);
  lines.push(`  状态文件        ${ARGS.stateFile}`);
  lines.push('');
  lines.push('  iPhone：Safari 打开上面任一手机地址 → 分享 → 添加到主屏幕');
  lines.push('');
  writeFileSync(path.join(HERE, 'pair-url.txt'), urls.join('\n') + '\n', 'utf8');
  process.stdout.write(lines.join('\n') + '\n');
}

const server = ARGS.tlsCert
  ? https.createServer(
    { cert: readFileSync(ARGS.tlsCert), key: readFileSync(ARGS.tlsKey) },
    handle,
  )
  : http.createServer(handle);

// 网络栈被重置时（开/关 VPN、网卡重启、休眠唤醒）监听 socket 会报错。
// 没有这个处理器时，Node 会抛出未处理的 'error' 事件，server 停止监听 ——
// 进程还在，但端口没了，手机端表现为「连不上」。
// 这里接住错误并在稍后重新绑定，让代理自己扛过去，不必依赖外部看门狗。
// 大文件上传/下载：放开 Node 默认的超时限制。
// Node 18+ 的 server.requestTimeout 默认 300 秒；用 Funnel 走公网上传 1GB
// 很容易超过 5 分钟，会被直接 408 掐断。这里关掉请求总时长限制，
// 只保留一个宽松的头部超时，避免慢速连接无限挂起。
server.requestTimeout = 0;
server.timeout = 0;
server.keepAliveTimeout = 65000;
try { server.headersTimeout = 120000; } catch {}

server.on('error', (err) => {
  const code = (err && err.code) || '';
  console.error([server]  );
  if (['EADDRNOTAVAIL', 'ENETDOWN', 'EINVAL', 'EADDRINUSE', 'ENETRESET'].includes(code)) {
    setTimeout(() => {
      try { server.close(); } catch {}
      setTimeout(() => {
        try {
server.listen(ARGS.port, ARGS.listen, () => {
            console.error('[server] 重新绑定成功，端口', ARGS.port);
          });
        } catch (e) {
          console.error('[server] 重绑失败', e && e.message);
        }
      }, 1200);
    }, 600);
  }
});

server.on('upgrade', handleUpgrade);
server.on('connection', (socket) => {
  // 手机切网络、锁屏都会半路中止连接；未监听的 'error' 会直接杀死整个守护进程
  socket.on('error', () => {});
});
server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});
process.on('uncaughtException', (err) => {
  console.error(`[fatal] ${err && err.stack ? err.stack : err}`);
});

async function __bootThenListen() {
  if (autoUpstream) {
    try {
      await statusProbeRefreshAsync();
      const hp = (__statusCache && __statusCache.httpPort) || 0;
      if (hp) { UP.port = hp; UP.lastGood = hp; UP.lastProbeResult = hp; }
    } catch {}
  }
  server.listen(ARGS.port, ARGS.listen, () => {
    banner(ARGS.tlsCert ? 'https' : 'http');
  });
}
__bootThenListen();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  });
}

// ---- idle 预热：空闲时把 soft 接口的缓存先刷热，下次打开 App 直接吃热缓存（不用等 7~14s 启动 burst）----
setInterval(() => {
  try {
    const bodies = globalThis.__dshmSoftBodies || {};
    const keys = Object.keys(bodies);
    if (!keys.length) return;
    if (Date.now() - (globalThis.__dshmSoftLastAct || 0) < 45000) return;
    if (globalThis.__dshmSoftWarming) return;
    globalThis.__dshmSoftWarming = true;
    let left = keys.length;
    const oneDone = () => { left -= 1; if (left <= 0) globalThis.__dshmSoftWarming = false; };
    for (const pk of keys) {
      const bin = bodies[pk];
      const k = pk + '|' + bin.toString('utf8').replace(/"rpcId":"[^"]*"/, '"rpcId":""');
      const cur = globalThis.__dshmSoftCache && globalThis.__dshmSoftCache.get(k);
      if (cur && Date.now() - cur.at < 60000) { oneDone(); continue; }
      try {
        const h = { host: upAuthority(), origin: upOrigin(), 'content-type': 'application/json',
          'content-length': String(bin.byteLength), 'accept-encoding': 'identity', cookie: dshCookie() };
        const up = http.request({ host: UP.host, port: UP.port, method: 'POST', path: pk, headers: h, agent: false, timeout: 60000 }, (upRes) => {
          const cc = [];
          upRes.on('data', (c) => cc.push(c));
          upRes.on('end', () => {
            if ((upRes.statusCode || 0) === 200) {
              const b = Buffer.concat(cc);
              const store = globalThis.__dshmSoftCache || (globalThis.__dshmSoftCache = new Map());
              store.set(k, { at: Date.now(), body: b });
            }
            oneDone();
          });
        });
        up.on('error', oneDone);
        up.on('timeout', () => { try { up.destroy(new Error('timeout')); } catch {} oneDone(); });
        up.end(bin);
      } catch { oneDone(); }
    }
  } catch { try { globalThis.__dshmSoftWarming = false; } catch {} }
}, 20000).unref();
