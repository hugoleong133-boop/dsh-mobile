$ErrorActionPreference = 'SilentlyContinue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$py = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe'
if (-not (Test-Path $py)) { exit }
$c = New-Object System.Net.Sockets.TcpClient
$ok = $false
try { $t=$c.ConnectAsync('127.0.0.1',8092); if($t.Wait(1200)){ $ok=$c.Connected } } catch {}
$c.Close()
if (-not $ok) {
  $env:RC_SCALE='1.0'; $env:RC_FPS='12'
  Start-Process -FilePath $py -ArgumentList (Join-Path $here 'rc-webrtc.py'),'8092' -WorkingDirectory $here -WindowStyle Hidden -RedirectStandardOutput (Join-Path $here 'rcw.log') -RedirectStandardError (Join-Path $here 'rcw.err')
}

# 8095 微信窗口服务
$c2 = New-Object System.Net.Sockets.TcpClient
$ok2 = $false
try { $t2=$c2.ConnectAsync('127.0.0.1',8095); if($t2.Wait(1200)){ $ok2=$c2.Connected } } catch {}
$c2.Close()
if (-not $ok2) {
  $env:RC_SCALE='1.0'; $env:RC_FPS='15'
  Start-Process -FilePath $py -ArgumentList (Join-Path $here 'rc-wechat.py'),'8095' -WorkingDirectory $here -WindowStyle Hidden -RedirectStandardOutput (Join-Path $here 'rcwechat.log') -RedirectStandardError (Join-Path $here 'rcwechat.err')
}
