# 常驻守护：同时看管 DSH 代理(8765) 与 iPad 镜屏代理(8081)
#
# 为什么常驻：计划任务结束时 Windows 会关闭其 Job Object，子进程（代理）会被一起杀掉。
# 所以用 while 循环把自己钉住，任务永远 Running。
#
# 为什么轮询端口：比 WaitForExit 可靠，start.ps1 起完进程就返回，判定容易错乱。
# 退避：连续失败 2s→4s→8s…最多 60s，避免目标服务不在时疯狂空转。

param(
    [int]$Port = 8765,
    [int]$IpadPort = 8081
)

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $here 'resident.log'
$node = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
if (-not (Test-Path $node)) { $node = 'node' }

function Write-ResidentLog([string]$m) {
    try {
        Add-Content -Path $log -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8
        $i = Get-Item $log -ErrorAction SilentlyContinue
        if ($i -and $i.Length -gt 512KB) { Move-Item $log (Join-Path $here 'resident.1.log') -Force -ErrorAction SilentlyContinue }
    } catch {}
}

function Test-Port([int]$p) {
    $c = New-Object System.Net.Sockets.TcpClient
    try { $t = $c.ConnectAsync('127.0.0.1', $p); if (-not $t.Wait(1500)) { return $false }; return $c.Connected }
    catch { return $false } finally { $c.Close() }
}

# 确保 DSH 代理
function Ensure-DshExe {
    # 开机后 DSH 本体可能还没起来；代理没有上游就无法工作。
    # 以前靠 dsh-mobile 计划任务（每次都会闪一个黑框）来拉 DSH，
    # 现在并进这里：常驻进程内部启动，完全无窗口。
    $procs = @(Get-Process 'DeepSeek Harness' -ErrorAction SilentlyContinue)
    if ($procs.Count -gt 0) { return $true }
    $cands = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'),
        'C:\Program Files\DeepSeek Harness\DeepSeek Harness.exe',
        'D:\Deepseek\DeepSeek Harness.exe'
    )
    foreach ($c in $cands) {
        if ($c -and (Test-Path $c)) {
            try {
                Start-Process -FilePath $c | Out-Null
                Write-ResidentLog "启动 DSH 本体: $c"
                Start-Sleep -Seconds 8
                return $true
            } catch { Write-ResidentLog "启动 DSH 失败: $($_.Exception.Message)" }
        }
    }
    Write-ResidentLog "没找到 DSH 可执行文件，跳过"
    return $false
}

function Ensure-Dsh {
    if (Test-Port $Port) { return $true }
    Write-ResidentLog "端口 $Port 无响应，启动 DSH 代理"
    try {
        $p = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',(Join-Path $here 'start.ps1'),'-Port',$Port,'-Background' `
            -WorkingDirectory $here -WindowStyle Hidden -RedirectStandardOutput (Join-Path $here 'agent.out.log') -RedirectStandardError (Join-Path $here 'agent.err.log') -PassThru
        if (-not $p.WaitForExit(30000)) { try { $p.Kill() } catch {} }
    } catch { Write-ResidentLog "DSH 代理启动异常: $($_.Exception.Message)" }
    Start-Sleep -Seconds 5
    if (Test-Port $Port) { Write-ResidentLog "DSH 代理已恢复（$Port）"; return $true }
    return $false
}

# 确保 iPad 镜屏代理
function Ensure-Ipad {
    if (Test-Port $IpadPort) { return $true }
    $script = Join-Path $here 'ipad-proxy.mjs'
    if (-not (Test-Path $script)) { return $true }   # 没有该组件就跳过
    Write-ResidentLog "端口 $IpadPort 无响应，启动 iPad 镜屏代理"
    try {
        Start-Process -FilePath $node -ArgumentList $script -WorkingDirectory $here -WindowStyle Hidden `
            -RedirectStandardOutput (Join-Path $here 'ipad-proxy.log') -RedirectStandardError (Join-Path $here 'ipad-proxy.err') | Out-Null
    } catch { Write-ResidentLog "iPad 代理启动异常: $($_.Exception.Message)" }
    Start-Sleep -Seconds 5
    if (Test-Port $IpadPort) { Write-ResidentLog "iPad 镜屏代理已恢复（$IpadPort）"; return $true }
    return $false
}


function Ensure-Rc {
    if (Test-Port 8092) { return $true }
    $py = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe'
    if (-not (Test-Path $py)) { return $true }
    $script = Join-Path $here 'rc-webrtc.py'
    if (-not (Test-Path $script)) { return $true }
    Write-ResidentLog '端口 8092 无响应，启动文件/远程服务'
    $env:RC_SCALE='1.0'; $env:RC_FPS='12'
    try { Start-Process -FilePath $py -ArgumentList $script,'8092' -WorkingDirectory $here -WindowStyle Hidden -RedirectStandardOutput (Join-Path $here 'rcw.log') -RedirectStandardError (Join-Path $here 'rcw.err') | Out-Null } catch {}
    Start-Sleep -Seconds 5
    if (Test-Port 8092) { Write-ResidentLog '文件/远程服务已恢复(8092)'; return $true }
    return $false
}

Write-ResidentLog "常驻守护启动：DSH=$Port  iPad=$IpadPort"

$failsDsh = 0
$failsIpad = 0
$failsRc = 0
while ($true) {
    Ensure-DshExe | Out-Null
    if (Ensure-Dsh) { $failsDsh = 0 } else { $failsDsh++ }
    if (Ensure-Ipad) { $failsIpad = 0 } else { $failsIpad++ }
    if (Ensure-Rc) { $failsRc = 0 } else { $failsRc++ }

    if ($failsDsh -gt 0 -or $failsIpad -gt 0 -or $failsRc -gt 0) {
        $f = [Math]::Max([Math]::Max($failsDsh, $failsIpad), $failsRc)
        $delay = [Math]::Min(60, [Math]::Pow(2, [Math]::Min($f, 6)))
        if ($f -le 5 -or ($f % 20) -eq 0) { Write-ResidentLog "仍未完全恢复（DSH失败=$failsDsh iPad失败=$failsIpad），$([int]$delay) 秒后重试" }
        Start-Sleep -Seconds ([int]$delay)
    } else {
        Start-Sleep -Seconds 10
    }
}
