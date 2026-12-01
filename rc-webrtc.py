# 低延迟远程桌面 —— WebRTC 版（对齐 UU 的传输层）
#   aiortc 采集主屏 → H.264 编码 → WebRTC(SRTP/UDP) → iOS 原生硬解
#   DataChannel 回传鼠标/键盘 → SendInput 注入
#
# 为什么用 WebRTC：iOS 的 WKWebView 对 WebCodecs 的 H.264 支持不稳定，
# 但 RTCPeerConnection 是系统级长期支持且走硬件解码；且 UDP + 拥塞控制，
# 抗丢包、低延迟，和 UU 远程一个架构。
import asyncio, json, ssl, hmac, hashlib, time, subprocess, sys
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
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8092

# 读取 PIN / secret
PIN = "338599"
SECRET = "rc-fallback"
try:
    st = json.loads((HERE / "state.json").read_text(encoding="utf-8"))
    SECRET = st.get("deviceSecret", SECRET)
    PIN = str(st.get("pin", PIN))
except Exception:
    pass
TOKEN = hmac.new(SECRET.encode(), b"webrtc/v1", hashlib.sha256).hexdigest()
COOKIE = "rcw"

def authed(req: web.Request) -> bool:
    return req.cookies.get(COOKIE) == TOKEN

# ---------- 输入注入 ----------
_input = None
def get_input():
    global _input
    if _input and _input.poll() is None:
        return _input
    _input = subprocess.Popen(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(HERE / "rc-input.ps1")],
        stdin=subprocess.PIPE, text=True, creationflags=0x08000000,  # CREATE_NO_WINDOW
    )
    return _input

QUEUE = HERE / "rc-inject.queue"
SYSFLAG = HERE / "rc-sys.on"

def inject(line: str):
    # 装了 SYSTEM 注入器（可操作锁屏）时走文件队列；否则退回用户会话 stdin
    if SYSFLAG.exists():
        try:
            with open(QUEUE, "a", encoding="ascii") as f:
                f.write(line + "\n")
            return
        except Exception:
            pass
    try:
        get_input().stdin.write(line + "\n"); get_input().stdin.flush()
    except Exception:
        pass

# ---------- 屏幕采集轨道 ----------
class ScreenTrack(VideoStreamTrack):
    kind = "video"
    def __init__(self, fps=30):
        super().__init__()
        self.fps = fps
        self.sct = mss.mss()
        # 主屏（monitors[1] 通常是主屏；[0] 是全部）
        self.mon = self.sct.monitors[1]
        self._next = time.time()
    async def recv(self):
        pts, tb = await self.next_timestamp()
        img = self.sct.grab(self.mon)
        arr = np.frombuffer(img.bgra, dtype=np.uint8).reshape(img.height, img.width, 4)[:, :, :3]
        arr = np.ascontiguousarray(arr[:, :, ::-1])  # BGRA -> RGB
        frame = av.VideoFrame.from_ndarray(arr, format="rgb24")
        frame.pts = pts; frame.time_base = tb
        # 按 fps 节奏
        self._next += 1.0 / self.fps
        delay = self._next - time.time()
        if delay > 0:
            await asyncio.sleep(delay)
        else:
            self._next = time.time()
        return frame

def force_h264(pc):
    cap = RTCRtpSender.getCapabilities("video")
    prefs = [c for c in cap.codecs if c.mimeType.lower() == "video/h264"]
    prefs += [c for c in cap.codecs if c.mimeType.lower() != "video/h264"]
    for tr in pc.getTransceivers():
        if tr.kind == "video":
            try: tr.setCodecPreferences(prefs)
            except Exception: pass

PAGE = """<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<title>远程桌面</title><style>
html,body{margin:0;height:100%;background:#000;overflow:hidden;touch-action:none;-webkit-user-select:none}
#v{width:100%;height:100%;object-fit:contain;background:#000;display:block;touch-action:none}
#st{position:fixed;left:8px;top:8px;color:#0f0;font:12px monospace;background:#0008;padding:4px 8px;border-radius:6px;z-index:9}
</style></head><body>
<video id="v" autoplay playsinline muted></video><div id="st">连接中…</div>
<div id="lk" style="display:none;position:fixed;left:0;right:0;top:44px;text-align:center;color:#ffb300;font:14px -apple-system;background:#000a;padding:8px;z-index:10">电脑已锁屏：请先在电脑上解锁（或用 UU 远程输入密码），锁屏状态无法点击</div>
<script>setInterval(function(){fetch("/lockstate").then(function(r){return r.json()}).then(function(j){document.getElementById("lk").style.display=j.locked?"block":"none";}).catch(function(){})},2000);</script>
<script>
var st=document.getElementById('st'), v=document.getElementById('v');
var pc=new RTCPeerConnection({iceServers:[]});
var dc=null;
pc.addTransceiver('video',{direction:'recvonly'});
try{
  var caps=RTCRtpSender.getCapabilities('video').codecs;
  var h=caps.filter(function(c){return c.mimeType.toLowerCase()==='video/h264'});
  var o=caps.filter(function(c){return c.mimeType.toLowerCase()!=='video/h264'});
  pc.getTransceivers()[0].setCodecPreferences(h.concat(o));
}catch(e){}
pc.ontrack=function(e){ v.srcObject=e.streams[0]; st.textContent='已连接'; };
pc.ondatachannel=function(e){ dc=e.channel; };
var ch=pc.createDataChannel('in'); dc=ch;
ch.onopen=function(){ st.textContent='已连接(数据通道就绪)'; };
function send(o){ if(dc&&dc.readyState==='open'){ dc.send(JSON.stringify(o)); } }
pc.onconnectionstatechange=function(){ st.textContent='状态: '+pc.connectionState; if(pc.connectionState==='failed'){setTimeout(function(){location.reload()},2000);} };
(async function(){
  var offer=await pc.createOffer();
  await pc.setLocalDescription(offer);
  await new Promise(function(r){ if(pc.iceGatheringState==='complete')return r(); pc.onicegatheringstatechange=function(){ if(pc.iceGatheringState==='complete') r(); }; setTimeout(r,1500); });
  var r=await fetch('/offer',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sdp:pc.localDescription.sdp,type:pc.localDescription.type})});
  var ans=await r.json();
  await pc.setRemoteDescription(ans);
})();
// 触摸：单指移动=鼠标移动，点=左键，双指上下=滚轮
var last=null;
function norm(t){ var r=v.getBoundingClientRect(); return {x:Math.round((t.clientX-r.left)/r.width*65535), y:Math.round((t.clientY-r.top)/r.height*65535)}; }
v.addEventListener('touchstart',function(e){ e.preventDefault(); if(e.touches.length===1){var p=norm(e.touches[0]);last=p;send({t:'m',x:p.x,y:p.y});send({t:'ld'});} else if(e.touches.length===2){ window.__ty=(e.touches[0].clientY+e.touches[1].clientY)/2; } },{passive:false});
v.addEventListener('touchmove',function(e){ e.preventDefault(); if(e.touches.length===1&&last){var p=norm(e.touches[0]);last=p;send({t:'m',x:p.x,y:p.y});} else if(e.touches.length===2){ var y=(e.touches[0].clientY+e.touches[1].clientY)/2; if(window.__ty!=null){ var d=window.__ty-y; if(Math.abs(d)>8){ send({t:'w',d:d>0?120:-120}); window.__ty=y; } } } },{passive:false});
v.addEventListener('touchend',function(e){ e.preventDefault(); if(e.touches.length===0&&last){ send({t:'lu'}); } if(e.touches.length<2) window.__ty=null; },{passive:false});
v.addEventListener('mousemove',function(e){ var p=norm(e); send({t:'m',x:p.x,y:p.y}); });
v.addEventListener('mousedown',function(){ send({t:'ld'}); });
v.addEventListener('mouseup',function(){ send({t:'lu'}); });
v.addEventListener('wheel',function(e){ e.preventDefault(); send({t:'w',d:e.deltaY>0?-120:120}); },{passive:false});
</script>
<button id="kb" style="position:fixed;right:12px;bottom:16px;z-index:30;width:48px;height:48px;border-radius:24px;border:0;background:#3b5bff;color:#fff;font-size:20px;box-shadow:0 2px 8px #0008">⌨</button>
<input id="ki" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"
 style="position:fixed;left:-1000px;top:0;width:10px;height:10px;opacity:0">
<script>
var KEYMAP={};
(function(){
  for(var c=97;c<=122;c++){ KEYMAP[String.fromCharCode(c)]={vk:c-32,s:0}; }
  for(var d=48;d<=57;d++){ KEYMAP[String.fromCharCode(d)]={vk:d,s:0}; }
  var sh={'!':49,'@':50,'#':51,'$':52,'%':53,'^':54,'&':55,'*':56,'(':57,')':48,
          '_':189,'+':187,'{':219,'}':221,'|':220,':':186,'"':222,'<':188,'>':190,'?':191,'~':192};
  for(var k in sh){ KEYMAP[k]={vk:sh[k],s:1}; }
  var plain={'`':192,'-':189,'=':187,'[':219,']':221,'\\':220,';':186,"'":222,',':188,'.':190,'/':191,' ':32};
  for(var k2 in plain){ KEYMAP[k2]={vk:plain[k2],s:0}; }
  KEYMAP['Enter']={vk:13,s:0}; KEYMAP['Backspace']={vk:8,s:0}; KEYMAP['Tab']={vk:9,s:0};
  KEYMAP['Escape']={vk:27,s:0}; KEYMAP['ArrowLeft']={vk:37,s:0}; KEYMAP['ArrowUp']={vk:38,s:0};
  KEYMAP['ArrowRight']={vk:39,s:0}; KEYMAP['ArrowDown']={vk:40,s:0}; KEYMAP['Delete']={vk:46,s:0};
})();
var ki=document.getElementById('ki');
document.getElementById('kb').addEventListener('click',function(){ ki.value=''; ki.focus(); });
ki.addEventListener('keydown',function(e){
  var m=KEYMAP[e.key];
  if(!m) return;
  e.preventDefault();
  if(m.s) send({t:'kd',vk:16});
  send({t:'kd',vk:m.vk});
  send({t:'ku',vk:m.vk});
  if(m.s) send({t:'ku',vk:16});
});
</script>
</body></html>"""

pcs = set()

async def index(request):
    if not authed(request):
        if request.query.get("k") == PIN:
            resp = web.HTTPFound("/")
            resp.set_cookie(COOKIE, TOKEN, max_age=180*86400, httponly=True, samesite="Lax", secure=True)
            return resp
        return web.Response(status=403, text="need ?k=" + PIN)
    return web.Response(text=PAGE, content_type="text/html", headers={"Cache-Control": "no-store"})

def is_locked():
    try:
        out = subprocess.run(["tasklist","/FI","IMAGENAME eq LogonUI.exe","/NH"],capture_output=True,text=True,creationflags=0x08000000).stdout
        return "LogonUI" in out
    except Exception:
        return False

async def lockstate(request):
    return web.json_response({"locked": is_locked()})

async def status(request):
    return web.json_response({"ok": True})

async def offer(request):
    if not authed(request):
        return web.Response(status=403)
    params = await request.json()
    pc = RTCPeerConnection()
    pcs.add(pc)
    pc.addTrack(ScreenTrack(30))

    @pc.on("datachannel")
    def on_dc(channel):
        @channel.on("message")
        def on_msg(message):
            try:
                m = json.loads(message)
                t = m.get("t")
                if t == "m": inject(f"m {m['x']} {m['y']}")
                elif t == "ld": inject("ld")
                elif t == "lu": inject("lu")
                elif t == "rd": inject("rd")
                elif t == "ru": inject("ru")
                elif t == "w": inject(f"w {m['d']}")
                elif t == "kd": inject(f"kd {m['vk']}")
                elif t == "ku": inject(f"ku {m['vk']}")
            except Exception:
                pass

    @pc.on("connectionstatechange")
    async def on_state():
        if pc.connectionState in ("failed", "closed"):
            await pc.close(); pcs.discard(pc)

    await pc.setRemoteDescription(RTCSessionDescription(sdp=params["sdp"], type=params["type"]))
    answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)
    return web.json_response({"sdp": pc.localDescription.sdp, "type": pc.localDescription.type})

async def on_shutdown(app):
    await asyncio.gather(*[pc.close() for pc in pcs])
    pcs.clear()

def main():
    app = web.Application()
    app.router.add_get("/", index)
    app.router.add_get("/__m/status", status)
    app.router.add_get("/lockstate", lockstate)
    app.router.add_post("/offer", offer)
    app.on_shutdown.append(on_shutdown)
    ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
    ctx.load_cert_chain(str(CERT), str(KEY))
    get_input()
    print(f"[rcw] https://0.0.0.0:{PORT}  WebRTC/H264", flush=True)
    web.run_app(app, host="0.0.0.0", port=PORT, ssl_context=ctx, print=None)

if __name__ == "__main__":
    main()
