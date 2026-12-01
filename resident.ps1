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

Write-ResidentLog "常驻守护启动：DSH=$Port  iPad=$IpadPort"

$failsDsh = 0
$failsIpad = 0
while ($true) {
    if (Ensure-Dsh) { $failsDsh = 0 } else { $failsDsh++ }
    if (Ensure-Ipad) { $failsIpad = 0 } else { $failsIpad++ }

    if ($failsDsh -gt 0 -or $failsIpad -gt 0) {
        $f = [Math]::Max($failsDsh, $failsIpad)
        $delay = [Math]::Min(60, [Math]::Pow(2, [Math]::Min($f, 6)))
        if ($f -le 5 -or ($f % 20) -eq 0) { Write-ResidentLog "仍未完全恢复（DSH失败=$failsDsh iPad失败=$failsIpad），$([int]$delay) 秒后重试" }
        Start-Sleep -Seconds ([int]$delay)
    } else {
        Start-Sleep -Seconds 10
    }
}
