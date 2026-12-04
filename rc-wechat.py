# 低延迟远程桌面 —— WebRTC 版（支持双指缩放 / 多屏切换 / 键盘）
import asyncio, json, ssl, hmac, hashlib, time, subprocess, sys, os
from pathlib import Path
import numpy as np
import mss
from aiohttp import web
from aiortc import RTCPeerConnection, RTCSessionDescription, VideoStreamTrack
from aiortc.rtcrtpsender import RTCRtpSender
import av

HERE = Path(__file__).resolve().parent
CERT = HERE / "certs.off" / "server.crt"
KEY = HERE / "certs.off" / "server.key"
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8095

PIN = "338599"; SECRET = "rc-fallback"
try:
    st = json.loads((HERE / "state.json").read_text(encoding="utf-8"))
    SECRET = st.get("deviceSecret", SECRET); PIN = str(st.get("pin", PIN))
except Exception: pass
TOKEN = hmac.new(SECRET.encode(), b"webrtc/v1", hashlib.sha256).hexdigest()
COOKIE = "rcw"

# 当前显示的显示器索引（mss.monitors: 0=全部, 1..N=各屏）
CUR_MON = 1

MON_RECT = {"left": 0, "top": 0, "width": 1920, "height": 1080}
VIRT_RECT = {"left": 0, "top": 0, "width": 1920, "height": 1080}

def refresh_rects():
    global MON_RECT, VIRT_RECT
    try:
        mm = mss.mss().monitors
        v = mm[0]
        VIRT_RECT = {"left": v["left"], "top": v["top"], "width": v["width"], "height": v["height"]}
        idx = CUR_MON if 0 <= CUR_MON < len(mm) else 1
        c = mm[idx]
        MON_RECT = {"left": c["left"], "top": c["top"], "width": c["width"], "height": c["height"]}
    except Exception:
        pass



# ---------- 微信窗口 ----------
import ctypes
_u32 = ctypes.windll.user32
_dwm = ctypes.windll.dwmapi

class _RECT(ctypes.Structure):
    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                ("right", ctypes.c_long), ("bottom", ctypes.c_long)]

def find_wechat():
    for t in ("微信", "WeChat"):
        try:
            h = _u32.FindWindowW(None, t)
            if h: return h
        except Exception: pass
    # 退而求其次：找 Weixin.exe 的可见主窗口
    try:
        import subprocess, json as _j
        out = subprocess.check_output(["powershell","-NoProfile","-Command",
            "$p=Get-Process Weixin -ErrorAction SilentlyContinue|Where-Object{$_.MainWindowHandle -ne 0}|Select-Object -First 1; if($p){$p.MainWindowHandle}"],
            text=True, timeout=6, creationflags=0x08000000).strip()
        if out.isdigit(): return int(out)
    except Exception: pass
    return 0

def window_rect(h):
    if not h: return None
    r = _RECT()
    try:
        if _dwm.DwmGetWindowAttribute(h, 9, ctypes.byref(r), ctypes.sizeof(r)) == 0:
            w = r.right - r.left; hh = r.bottom - r.top
            if w > 50 and hh > 50: return (r.left, r.top, w, hh)
    except Exception: pass
    try:
        if _u32.GetWindowRect(h, ctypes.byref(r)):
            return (r.left, r.top, r.right - r.left, r.bottom - r.top)
    except Exception: pass
    return None

def ensure_front(h):
    try:
        if not h: return
        if _u32.IsIconic(h): _u32.ShowWindow(h, 9)
        if _u32.GetForegroundWindow() != h: _u32.SetForegroundWindow(h)
    except Exception: pass

WECHAT_HWND = 0
_last_front = 0.0
WECHAT_RECT = (0, 0, 1280, 800)

def authed(req):
    if req.cookies.get(COOKIE) == TOKEN: return True
    if req.query.get('k') == PIN: return True
    return False

# ---------- 输入 ----------
_input = None
def get_input():
    global _input
    if _input and _input.poll() is None: return _input
    _input = subprocess.Popen(["powershell","-NoProfile","-ExecutionPolicy","Bypass","-File",str(HERE/"rc-input.ps1")],
                              stdin=subprocess.PIPE, text=True, creationflags=0x08000000)
    return _input
def inject(line):
    try:
        p=get_input(); p.stdin.write(line+"\n"); p.stdin.flush()
    except Exception: pass

# ---------- 采集 ----------
SCALE = float(__import__("os").environ.get("RC_SCALE", "1.0"))
FPSV = int(__import__("os").environ.get("RC_FPS", "12"))

class ScreenTrack(VideoStreamTrack):
    kind = "video"
    def __init__(self, fps=None):
        super().__init__(); self.fps=fps or FPSV; self.sct=mss.mss(); self._next=time.time()
    async def recv(self):
        global WECHAT_HWND, _last_front, WECHAT_RECT
        pts, tb = await self.next_timestamp()
        now = time.time()
        if now - _last_front > 2.0:
            WECHAT_HWND = find_wechat()
            ensure_front(WECHAT_HWND)
            _last_front = now
        rc = window_rect(WECHAT_HWND)
        if not rc or rc[2] < 80 or rc[3] < 80:
            # 兜底：主屏
            mons = self.sct.monitors
            idx = CUR_MON if 0 <= CUR_MON < len(mons) else 1
            m = mons[idx]
            rc = (m["left"], m["top"], m["width"], m["height"])
        WECHAT_RECT = rc
        img = self.sct.grab({"left": rc[0], "top": rc[1], "width": rc[2], "height": rc[3]})
        # 直接用 BGRA，由 av 在 C 层转 YUV，省掉 Python 的通道翻转
        arr = np.frombuffer(img.bgra, dtype=np.uint8).reshape(img.height, img.width, 4)
        if SCALE < 0.99:
            step = int(round(1.0 / SCALE))
            if step < 2: step = 2
            arr = np.ascontiguousarray(arr[::step, ::step])
        frame = av.VideoFrame.from_ndarray(arr, format="bgra")
        frame.pts = pts; frame.time_base = tb
        self._next += 1.0/self.fps
        d = self._next - time.time()
        if d > 0: await asyncio.sleep(d)
        else: self._next = time.time()
        return frame

PAGE = r"""<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<title>远程桌面</title><style>
html,body{margin:0;height:100%;background:#111;overflow:hidden;touch-action:none;-webkit-user-select:none;font:13px -apple-system,sans-serif}
#bar{display:flex;gap:6px;padding:7px;background:#1b1b1f;overflow-x:auto;align-items:center}
#bar button{flex:0 0 auto;padding:7px 12px;border-radius:8px;border:1px solid #3a3a42;background:#2a2a30;color:#ddd;font-size:13px}
#bar button.on{background:#3b5bff;border-color:#3b5bff;color:#fff;font-weight:600}
#bar button.mode.on{background:#e0552b;border-color:#e0552b}
#wrap{position:absolute;top:47px;left:0;right:0;bottom:0;overflow:hidden;background:#000;touch-action:none}
#v{position:absolute;left:0;top:0;width:100%;height:100%;object-fit:contain;background:#000;transform-origin:0 0;will-change:transform}
#grab{position:absolute;left:0;top:0;right:0;bottom:0;display:none;touch-action:none}
body.zoom #grab{display:block}
#st{position:absolute;left:8px;top:6px;color:#0f0;font:11px monospace;background:#0008;padding:3px 7px;border-radius:5px;z-index:9}
#kb{position:fixed;right:12px;bottom:16px;z-index:30;width:46px;height:46px;border-radius:23px;border:0;background:#3b5bff;color:#fff;font-size:19px}
#ki{position:fixed;left:-1000px;width:10px;height:10px;opacity:0}
#lk{display:none;position:absolute;left:0;right:0;top:47px;text-align:center;color:#ffb300;background:#000a;padding:7px;z-index:10}
</style></head><body class="zoom">
<div id="bar"><span id="monbtn"></span>
<button id="modeBtn" class="mode on">👆 缩放模式</button>
<button id="fitBtn">⤢ 适配</button></div>
<div id="wrap">
  <video id="v" autoplay playsinline muted></video>
  <div id="grab"></div>
  <div id="st">连接中…</div>
</div>
<div id="lk">电脑已锁屏：请先在电脑上解锁（或 UU 远程输入密码）</div>
<button id="kb">⌨</button>
<input id="ki" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">
<script>
var st=document.getElementById('st'), v=document.getElementById('v'), wrap=document.getElementById('wrap'), grab=document.getElementById('grab');
var pc=new RTCPeerConnection({iceServers:[]}), dc=null;
pc.addTransceiver('video',{direction:'recvonly'});
try{var caps=RTCRtpSender.getCapabilities('video').codecs;
 var h=caps.filter(function(c){return c.mimeType.toLowerCase()==='video/h264'});
 var o=caps.filter(function(c){return c.mimeType.toLowerCase()!=='video/h264'});
 pc.getTransceivers()[0].setCodecPreferences(h.concat(o));}catch(e){}
pc.ontrack=function(e){v.srcObject=e.streams[0];st.textContent='已连接';};
var ch=pc.createDataChannel('in'); dc=ch;
ch.onopen=function(){st.textContent='已连接';};
function send(o){if(dc&&dc.readyState==='open'){dc.send(JSON.stringify(o));}}
pc.onconnectionstatechange=function(){if(pc.connectionState==='failed'){st.textContent='连接失败，重试…';setTimeout(function(){location.reload()},2000);}};
(async function(){var offer=await pc.createOffer();await pc.setLocalDescription(offer);
 await new Promise(function(r){if(pc.iceGatheringState==='complete')return r();pc.onicegatheringstatechange=function(){if(pc.iceGatheringState==='complete')r();};setTimeout(r,1500);});
 var r=await fetch('/offer',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sdp:pc.localDescription.sdp,type:pc.localDescription.type})});
 var ans=await r.json();await pc.setRemoteDescription(ans);})();

// ==== 缩放/平移 ====
var sc=1,tx=0,ty=0,startDist=0,startScale=1,startT=null;
function apply(){v.style.transform='translate('+tx+'px,'+ty+'px) scale('+sc+')';}
function clamp(){sc=Math.max(1,Math.min(6,sc));var bw=wrap.clientWidth,bh=wrap.clientHeight,w=bw*sc,h=bh*sc;
 tx=Math.min(0,Math.max(bw-w,tx));ty=Math.min(0,Math.max(bh-h,ty));if(w<=bw)tx=(bw-w)/2;if(h<=bh)ty=(bh-h)/2;}
function dist(a,b){var dx=a.clientX-b.clientX,dy=a.clientY-b.clientY;return Math.sqrt(dx*dx+dy*dy);}
function mid(a,b){return {x:(a.clientX+b.clientX)/2,y:(a.clientY+b.clientY)/2};}
var tapS=null, tapMoved=false;
grab.addEventListener('touchstart',function(e){e.preventDefault();
 if(e.touches.length>=2){startDist=dist(e.touches[0],e.touches[1]);startScale=sc;tapS=null;}
 else if(e.touches.length===1){startT={x:e.touches[0].clientX,y:e.touches[0].clientY,tx:tx,ty:ty};tapS={x:e.touches[0].clientX,y:e.touches[0].clientY,t:Date.now()};tapMoved=false;}},{passive:false});
grab.addEventListener('touchmove',function(e){e.preventDefault();
 if(e.touches.length>=2&&startDist>0){var d=dist(e.touches[0],e.touches[1]);var r=wrap.getBoundingClientRect();var m=mid(e.touches[0],e.touches[1]);
  var px=m.x-r.left,py=m.y-r.top,old=sc;sc=startScale*(d/startDist);tx=px-(px-tx)*(sc/old);ty=py-(py-ty)*(sc/old);clamp();apply();}
 else if(e.touches.length===1&&startT){var dx=e.touches[0].clientX-startT.x,dy=e.touches[0].clientY-startT.y;
  if(Math.abs(dx)+Math.abs(dy)>10)tapMoved=true;
  tx=startT.tx+dx;ty=startT.ty+dy;clamp();apply();}},{passive:false});
grab.addEventListener('touchend',function(e){e.preventDefault();
 if(e.touches.length===0){ if(tapS&&!tapMoved&&(Date.now()-tapS.t)<400){ clickAt({clientX:tapS.x,clientY:tapS.y}); } tapS=null;startDist=0;startT=null; }},{passive:false});
var lastTap=0;
grab.addEventListener('click',function(){var n=Date.now();if(n-lastTap<300){if(sc<1.5)sc=2.5;else{sc=1;tx=0;ty=0;}clamp();apply();}lastTap=n;});

function setZoom(on){document.body.classList.toggle('zoom',on);document.getElementById('modeBtn').textContent=on?'👆 缩放模式':'🖱 鼠标模式';
 document.getElementById('modeBtn').classList.toggle('on',on);if(on){sc=1;tx=0;ty=0;apply();}}
document.getElementById('modeBtn').onclick=function(){setZoom(!document.body.classList.contains('zoom'));};
document.getElementById('fitBtn').onclick=function(){sc=1;tx=0;ty=0;apply();};

// ==== 输入（鼠标模式）====
// ==== 坐标换算：按视频真实显示区域（object-fit: contain 会留黑边）====
function contentRect(){
  var er=v.getBoundingClientRect();
  var vw=v.videoWidth||16, vh=v.videoHeight||9;
  var s=Math.min(er.width/vw, er.height/vh);
  var w=vw*s, h=vh*s;
  return {left:er.left+(er.width-w)/2, top:er.top+(er.height-h)/2, width:w, height:h};
}
function norm(t){var r=contentRect();
  var x=(t.clientX-r.left)/r.width, y=(t.clientY-r.top)/r.height;
  x=Math.max(0,Math.min(1,x)); y=Math.max(0,Math.min(1,y));
  return {x:Math.round(x*65535), y:Math.round(y*65535)};
}
function clickAt(t){var p=norm(t);send({t:'m',x:p.x,y:p.y});send({t:'ld'});setTimeout(function(){send({t:'lu'});},60);}
var last=null;
v.addEventListener('touchstart',function(e){if(document.body.classList.contains('zoom'))return;e.preventDefault();
 if(e.touches.length===1){var p=norm(e.touches[0]);last=p;send({t:'m',x:p.x,y:p.y});send({t:'ld'});}
 else if(e.touches.length===2){window.__ty=(e.touches[0].clientY+e.touches[1].clientY)/2;}},{passive:false});
v.addEventListener('touchmove',function(e){if(document.body.classList.contains('zoom'))return;e.preventDefault();
 if(e.touches.length===1&&last){var p=norm(e.touches[0]);last=p;send({t:'m',x:p.x,y:p.y});}
 else if(e.touches.length===2){var y=(e.touches[0].clientY+e.touches[1].clientY)/2;if(window.__ty!=null){var d=window.__ty-y;if(Math.abs(d)>8){send({t:'w',d:d>0?120:-120});window.__ty=y;}}}},{passive:false});
v.addEventListener('touchend',function(e){if(document.body.classList.contains('zoom'))return;e.preventDefault();if(e.touches.length===0&&last)send({t:'lu'});if(e.touches.length<2)window.__ty=null;},{passive:false});
v.addEventListener('mousemove',function(e){if(document.body.classList.contains('zoom'))return;var p=norm(e);send({t:'m',x:p.x,y:p.y});});
v.addEventListener('mousedown',function(){if(document.body.classList.contains('zoom'))return;send({t:'ld'});});
v.addEventListener('mouseup',function(){if(document.body.classList.contains('zoom'))return;send({t:'lu'});});
v.addEventListener('wheel',function(e){e.preventDefault();send({t:'w',d:e.deltaY>0?-120:120});},{passive:false});

// ==== 键盘 ====
var KEYMAP={};
(function(){for(var c=97;c<=122;c++)KEYMAP[String.fromCharCode(c)]={vk:c-32,s:0};for(var d=48;d<=57;d++)KEYMAP[String.fromCharCode(d)]={vk:d,s:0};
 var sh={'!':49,'@':50,'#':51,'$':52,'%':53,'^':54,'&':55,'*':56,'(':57,')':48,'_':189,'+':187,'{':219,'}':221,'|':220,':':186,'"':222,'<':188,'>':190,'?':191,'~':192};
 for(var k in sh)KEYMAP[k]={vk:sh[k],s:1};
 var pl={'`':192,'-':189,'=':187,'[':219,']':221,'\\':220,';':186,"'":222,',':188,'.':190,'/':191,' ':32};
 for(var k2 in pl)KEYMAP[k2]={vk:pl[k2],s:0};
 KEYMAP['Enter']={vk:13,s:0};KEYMAP['Backspace']={vk:8,s:0};KEYMAP['Tab']={vk:9,s:0};KEYMAP['Escape']={vk:27,s:0};
 KEYMAP['ArrowLeft']={vk:37,s:0};KEYMAP['ArrowUp']={vk:38,s:0};KEYMAP['ArrowRight']={vk:39,s:0};KEYMAP['ArrowDown']={vk:40,s:0};KEYMAP['Delete']={vk:46,s:0};})();
var ki=document.getElementById('ki');
document.getElementById('kb').onclick=function(){ki.value='';ki.focus();};
ki.addEventListener('keydown',function(e){var m=KEYMAP[e.key];if(!m)return;e.preventDefault();
 if(m.s)send({t:'kd',vk:16});send({t:'kd',vk:m.vk});send({t:'ku',vk:m.vk});if(m.s)send({t:'ku',vk:16});});

// ==== 显示器切换 ====
function buildMons(list){var box=document.getElementById('monbtn');box.innerHTML='';
 list.forEach(function(m,i){var b=document.createElement('button');b.textContent=m.label;if(m.i===m.cur)b.className='on';
  b.onclick=function(){fetch('/select?i='+m.i).then(function(){Array.prototype.forEach.call(box.children,function(x){x.classList.remove('on')});b.className='on';});};
  box.appendChild(b);});}
fetch('/monitors').then(function(r){return r.json();}).then(buildMons).catch(function(){});
setInterval(function(){fetch('/lockstate').then(function(r){return r.json();}).then(function(j){document.getElementById('lk').style.display=j.locked?'block':'none';}).catch(function(){});},2000);
</script></body></html>"""


# --- 让 aiortc 的 H.264 编码器用最省 CPU 的参数 ---
try:
    import aiortc.codecs.h264 as _h264
    _orig_init = _h264.H264Encoder.__init__
    def _fast_init(self, *a, **k):
        _orig_init(self, *a, **k)
        try:
            self.codec.options = {"preset": "ultrafast", "tune": "zerolatency", "bf": "0", "g": "30"}
        except Exception:
            pass
    _h264.H264Encoder.__init__ = _fast_init
except Exception:
    pass


FILES_PAGE = """<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>文件传输</title><style>
*{box-sizing:border-box}
body{margin:0;background:#f2f3f5;color:#222;font:15px -apple-system,sans-serif}
.top{background:#fff;padding:12px 14px;display:flex;align-items:center;gap:8px}
.top input{flex:1;padding:9px;border-radius:8px;border:1px solid #dcdfe6;background:#f7f8fa;font-size:14px}
.top button{padding:9px 12px;border:0;border-radius:8px;background:#3478f6;color:#fff}
.grid{background:#fff;display:flex;justify-content:space-around;padding:20px 8px 22px;margin-top:1px}
.act{text-align:center;color:#333;font-size:13px;width:33%}
.act .ic{width:64px;height:64px;border-radius:50%;margin:0 auto 8px;display:flex;align-items:center;justify-content:center;font-size:30px;color:#fff}
.c1{background:linear-gradient(135deg,#ff8a65,#ff5e62)}
.c2{background:linear-gradient(135deg,#4facfe,#00c6fb)}
.c3{background:linear-gradient(135deg,#7b8cff,#4a5cff)}
.sec{background:#fff;margin-top:10px;padding:6px 14px 4px}
.sec .hd{display:flex;justify-content:space-between;align-items:center;padding:10px 0;font-weight:600;color:#333}
.sec .hd span.clr{font-weight:400;font-size:13px;color:#909399}
.item{display:flex;align-items:center;padding:12px 0;border-top:1px solid #f0f0f0;font-size:14px}
.item .nm{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.item .sz{color:#909399;font-size:12px;margin-left:8px}
.item .ok{color:#07c160;margin-right:6px}
.item a{color:#3478f6;text-decoration:none;margin-left:8px}
.empty{color:#c0c4cc;text-align:center;padding:14px 0;font-size:13px}
#list{max-height:34vh;overflow:auto}
.bar{height:4px;background:#eef;border-radius:2px;margin-top:4px;overflow:hidden;display:none}
.bar i{display:block;height:100%;width:0;background:#3478f6}
</style></head><body>
<div class="top">
  <input id="path" value="D:\\Data\\遠程文件">
  <button onclick="ls()">查看</button>
</div>
<div class="grid">
  <label class="act"><div class="ic c1">📷</div>发送照片 &amp; 视频<input type="file" id="f1" accept="image/*,video/*" multiple hidden></label>
  <label class="act"><div class="ic c2">📁</div>发送文件<input type="file" id="f2" multiple hidden></label>
  <div class="act" onclick="dlFiles()"><div class="ic c3">⬇️</div>从电脑下载<br>文件到手机</div>
</div>
<div class="sec"><div class="hd"><span>电脑上的文件（点可下载）</span><span style="font-weight:400;font-size:12px;color:#909399" id="curdir"></span></div>
  <div id="list"><div class="empty">点上方「查看」加载目录</div></div></div>
<div class="sec"><div class="hd"><span>传输中 (<span id="nprog">0</span>)</span></div><div id="prog"></div></div>
<div class="sec"><div class="hd"><span>已接收 (<span id="nrecv">0</span>)</span><span class="clr" onclick="clr('recv')">清空记录</span></div><div id="recv"></div></div>
<div class="sec"><div class="hd"><span>已发送 (<span id="nsent">0</span>)</span><span class="clr" onclick="clr('sent')">清空记录</span></div><div id="sent"></div></div>
<script>
var LS={get:function(k){try{return JSON.parse(localStorage.getItem('rd_'+k)||'[]')}catch(e){return[]}},set:function(k,v){localStorage.setItem('rd_'+k,JSON.stringify(v))}};
function esc(s){return s.replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function fmt(n){if(n<1024)return n+' B';if(n<1048576)return (n/1024).toFixed(1)+' KB';return (n/1048576).toFixed(1)+' MB'}
function render(){
  ['recv','sent'].forEach(function(k){
    var arr=LS.get(k); var box=document.getElementById(k); box.innerHTML='';
    if(!arr.length){box.innerHTML='<div class="empty">暂无</div>'}else{
      arr.slice().reverse().forEach(function(it){var d=document.createElement('div');d.className='item';
        d.innerHTML='<span class="ok">✔</span><span class="nm">'+esc(it.n)+'</span><span class="sz">'+it.sz+'</span>';
        box.appendChild(d);});}
    document.getElementById(k==='recv'?'nrecv':'nsent').textContent=arr.length;
  });
}
function addRec(k,name,size){var a=LS.get(k);a.push({n:name,sz:size,t:Date.now()});if(a.length>200)a=a.slice(-200);LS.set(k,a);render();}
function clr(k){LS.set(k,[]);render();}
function base(){return document.getElementById('path').value.trim()||'D:\\\\Data\\\\遠程文件'}
async function ls(){
  var p=base(); var r=await fetch('/fs/list?path='+encodeURIComponent(p)); var j=await r.json();
  var box=document.getElementById('list'); box.innerHTML='';
  if(j.error){box.innerHTML='<div class="empty">'+esc(j.error)+'</div>';return;}
  document.getElementById('curdir').textContent=p;
  (j.dirs||[]).forEach(function(d){var el=document.createElement('div');el.className='item';
    el.innerHTML='<span style="margin-right:6px">📁</span><span class="nm">'+esc(d)+'</span>';
    el.onclick=function(){document.getElementById('path').value=p.replace(/\\\\$/,'')+'\\\\'+d;ls();};box.appendChild(el);});
  (j.files||[]).forEach(function(f){var el=document.createElement('div');el.className='item';
    el.innerHTML='<span style="margin-right:6px">📄</span><span class="nm">'+esc(f)+'</span><a href="/download?path='+encodeURIComponent(p.replace(/\\\\$/,'')+'\\\\'+f)+'">下载</a>';
    el.querySelector('a').onclick=function(){addRec('sent',f,'');};box.appendChild(el);});
  if(!(j.dirs||[]).length && !(j.files||[]).length) box.innerHTML='<div class="empty">空目录</div>';
}
function dlFiles(){ls();document.getElementById('list').scrollIntoView({behavior:'smooth'});}
function upload(files){
  if(!files||!files.length)return;
  var p=base();
  for(var i=0;i<files.length;i++){ (function(file){
    var id='p'+Math.random().toString(36).slice(2);
    var row=document.createElement('div');row.className='item';row.id=id;
    row.innerHTML='<span class="nm">'+esc(file.name)+'</span><span class="sz" id="'+id+'_s">0%</span><div class="bar" id="'+id+'_b" style="display:block"><i></i></div>';
    document.getElementById('prog').appendChild(row);
    document.getElementById('nprog').textContent=document.querySelectorAll('#prog .item').length;
    var fd=new FormData();fd.append('f',file);
    var xhr=new XMLHttpRequest();xhr.open('POST','/upload?path='+encodeURIComponent(p));
    xhr.upload.onprogress=function(e){if(e.lengthComputable){var pc=Math.round(e.loaded/e.total*100);document.getElementById(id+'_s').textContent=pc+'%';document.querySelector('#'+id+'_b i').style.width=pc+'%';}};
    xhr.onload=function(){try{var j=JSON.parse(xhr.responseText);if(j.ok){document.getElementById(id+'_s').textContent='完成';addRec('recv',file.name,fmt(file.size));}else{document.getElementById(id+'_s').textContent='失败';}}catch(e){document.getElementById(id+'_s').textContent='失败';}
      setTimeout(function(){row.remove();document.getElementById('nprog').textContent=document.querySelectorAll('#prog .item').length;},1200);};
    xhr.onerror=function(){document.getElementById(id+'_s').textContent='网络错误'};
    xhr.send(fd);
  })(files[i]); }
}
document.getElementById('f1').onchange=function(){upload(this.files)};
document.getElementById('f2').onchange=function(){upload(this.files)};
render();ls();
</script></body></html>"""

async def files_page(request):
    if not authed(request):
        if request.query.get("k")==PIN:
            r=web.HTTPFound("/files"); r.set_cookie(COOKIE,TOKEN,max_age=180*86400,httponly=True,samesite="Lax",secure=True); return r
        return web.Response(status=403,text="need ?k="+PIN)
    return web.Response(text=FILES_PAGE,content_type="text/html",headers={"Cache-Control":"no-store"})

async def fs_list(request):
    if not authed(request): return web.Response(status=403)
    p = request.query.get("path","D:\\Data\\遠程文件")
    try:
        if not os.path.isdir(p): os.makedirs(p, exist_ok=True)
        dirs=[]; files=[]
        for n in os.listdir(p):
            full=os.path.join(p,n)
            if os.path.isdir(full): dirs.append(n)
            else: files.append(n)
        return web.json_response({"path":p,"dirs":dirs[:200],"files":files[:200]})
    except Exception as e:
        return web.json_response({"error":str(e)})

async def upload(request):
    if not authed(request): return web.Response(status=403)
    p = request.query.get("path","D:\\Data\\遠程文件")
    try: os.makedirs(p, exist_ok=True)
    except Exception as e: return web.json_response({"ok":False,"error":str(e)})
    saved=[]
    try:
        reader = await request.multipart()
        while True:
            part = await reader.next()
            if part is None: break
            if part.name != "f": continue
            name = os.path.basename(part.filename or "file")
            dest = _unique_dest(p, name)
            with open(dest,"wb") as fh:
                while True:
                    chunk = await part.read_chunk()
                    if not chunk: break
                    fh.write(chunk)
            saved.append(os.path.basename(dest))
        return web.json_response({"ok":True,"path":p,"saved":saved})
    except Exception as e:
        return web.json_response({"ok":False,"error":str(e)})

pcs=set()

async def index(request):
    if not authed(request):
        if request.query.get("k")==PIN:
            r=web.HTTPFound("/"); r.set_cookie(COOKIE,TOKEN,max_age=180*86400,httponly=True,samesite="Lax",secure=True); return r
        return web.Response(status=403,text="need ?k="+PIN)
    return web.Response(text=PAGE,content_type="text/html",headers={"Cache-Control":"no-store"})

async def status(request): return web.json_response({"ok":True})
def is_locked():
    try:
        out=subprocess.run(["tasklist","/FI","IMAGENAME eq LogonUI.exe","/NH"],capture_output=True,text=True,creationflags=0x08000000).stdout
        return "LogonUI" in out
    except Exception: return False
async def lockstate(request): return web.json_response({"locked":is_locked()})


async def wechat_info(request):
    h = find_wechat() or WECHAT_HWND
    rc = window_rect(h)
    return web.json_response({"hwnd": h, "rect": rc, "title": "微信", "running": bool(h)})

async def monitors(request):
    global CUR_MON
    s=mss.mss(); out=[]
    for i,m in enumerate(s.monitors):
        if i==0: label="全部"
        else: label="屏%d"%i
        out.append({"i":i,"label":label,"w":m["width"],"h":m["height"],"cur":CUR_MON})
    return web.json_response(out)

async def select(request):
    global CUR_MON
    try: CUR_MON=int(request.query.get("i","1"))
    except Exception: CUR_MON=1
    refresh_rects()
    return web.json_response({"ok":True,"cur":CUR_MON})

async def offer(request):
    if not authed(request): return web.Response(status=403)
    params=await request.json()
    pc=RTCPeerConnection(); pcs.add(pc); pc.addTrack(ScreenTrack())
    @pc.on("datachannel")
    def on_dc(channel):
        @channel.on("message")
        def on_msg(message):
            try:
                m=json.loads(message); t=m.get("t")
                if t=="m":
                    ux = m["x"] / 65535.0; uy = m["y"] / 65535.0
                    px = int(round(MON_RECT["left"] + ux * MON_RECT["width"]))
                    py = int(round(MON_RECT["top"]  + uy * MON_RECT["height"]))
                    inject("r %d %d" % (px, py))
                elif t=="ld": inject("ld")
                elif t=="lu": inject("lu")
                elif t=="rd": inject("rd")
                elif t=="ru": inject("ru")
                elif t=="w": inject("w %d"%m["d"])
                elif t=="kd": inject("kd %d"%m["vk"])
                elif t=="ku": inject("ku %d"%m["vk"])
            except Exception: pass
    @pc.on("connectionstatechange")
    async def st():
        if pc.connectionState in ("failed","closed"):
            await pc.close(); pcs.discard(pc)
    await pc.setRemoteDescription(RTCSessionDescription(sdp=params["sdp"],type=params["type"]))
    ans=await pc.createAnswer(); await pc.setLocalDescription(ans)
    return web.json_response({"sdp":pc.localDescription.sdp,"type":pc.localDescription.type})



def _unique_dest(d, name):
    """同名文件自动加时间戳/序号，绝不覆盖。"""
    import time as _t
    base, ext = os.path.splitext(name)
    dest = os.path.join(d, name)
    if not os.path.exists(dest):
        return dest
    stamp = _t.strftime("%Y%m%d_%H%M%S")
    cand = os.path.join(d, base + "_" + stamp + ext)
    if not os.path.exists(cand):
        return cand
    i = 1
    while True:
        cand = os.path.join(d, base + "_" + stamp + "_" + str(i) + ext)
        if not os.path.exists(cand):
            return cand
        i += 1

async def download(request):
    if not authed(request): return web.Response(status=403)
    p = request.query.get("path","")
    real = os.path.abspath(p)
    if not os.path.isfile(real):
        return web.Response(status=404, text="not found")
    fn = os.path.basename(real)
    return web.FileResponse(real, headers={"Content-Disposition": 'attachment; filename="%s"' % fn})


async def put_file(request):
    if not authed(request): return web.Response(status=403)
    p = request.query.get("path","D:\\Data\\遠程文件")
    name = os.path.basename(request.query.get("name","file"))
    try: os.makedirs(p, exist_ok=True)
    except Exception as e: return web.json_response({"ok":False,"error":str(e)})
    dest = _unique_dest(p, name)
    try:
        with open(dest,"wb") as fh:
            while True:
                chunk = await request.content.read(65536)
                if not chunk: break
                fh.write(chunk)
        return web.json_response({"ok":True,"path":dest,"name":os.path.basename(dest)})
    except Exception as e:
        return web.json_response({"ok":False,"error":str(e)})

async def get_file(request):
    if not authed(request): return web.Response(status=403)
    p = os.path.abspath(request.query.get("path",""))
    if not os.path.isfile(p): return web.Response(status=404,text="not found")
    return web.FileResponse(p, headers={"Content-Disposition":'attachment; filename="%s"'%os.path.basename(p)})

async def on_shutdown(app):
    await asyncio.gather(*[pc.close() for pc in pcs]); pcs.clear()

def main():
    app=web.Application()
    app.router.add_get("/",index); app.router.add_get("/__m/status",status)
    app.router.add_get("/lockstate",lockstate); app.router.add_get("/monitors",monitors); app.router.add_get("/wechat",wechat_info)
    app.router.add_get("/select",select); app.router.add_post("/offer",offer)
    app.router.add_get("/files",files_page); app.router.add_get("/fs/list",fs_list); app.router.add_post("/upload",upload); app.router.add_get("/download",download); app.router.add_post("/put",put_file); app.router.add_get("/get",get_file)
    app.on_shutdown.append(on_shutdown)
    ctx=ssl.create_default_context(ssl.Purpose.CLIENT_AUTH); ctx.load_cert_chain(str(CERT),str(KEY))
    get_input()
    refresh_rects()
    print("[rc-wechat] https://0.0.0.0:%d WebRTC 微信窗口"%PORT,flush=True)
    web.run_app(app,host="0.0.0.0",port=PORT,ssl_context=ctx,print=None)

if __name__=="__main__": main()
