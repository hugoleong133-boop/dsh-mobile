# 仅守护「代理」的常驻脚本（不含 DSH 本体启动）
#
# 为什么单独拆出来：
#   要把守护变成真正无窗口，必须让它以 SYSTEM 身份在 Session 0 运行。
#   Session 0 没有桌面 —— 如果它还负责启动 DSH 界面，DSH 会跑在没有桌面的会话里，
#   用户就看不到界面了。
#   所以：DSH 本体仍然由登录时的任务在用户会话里启动；本脚本只管代理端口。
#
# 代理端口(8765)是纯后台服务，不需要桌面，放 Session 0 完全没问题。

param(
    [int]$Port = 8765
)

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $here 'guardian.log'
$outLog = Join-Path $here 'agent.out.log'
$errLog = Join-Path $here 'agent.err.log'
$startScript = Join-Path $here 'start.ps1'

function Write-Log([string]$m) {
    try {
        Add-Content -Path $log -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8
        $i = Get-Item $log -ErrorAction SilentlyContinue
        if ($i -and $i.Length -gt 512KB) { Move-Item $log (Join-Path $here 'guardian.1.log') -Force -ErrorAction SilentlyContinue }
    } catch {}
}

function Test-Port([int]$p) {
    $c = New-Object System.Net.Sockets.TcpClient
    try { $t = $c.ConnectAsync('127.0.0.1', $p); if (-not $t.Wait(1500)) { return $false }; return $c.Connected }
    catch { return $false } finally { $c.Close() }
}

# 解析 DSH_HOME
# SYSTEM 身份下 $env:USERPROFILE 指向 systemprofile，start.ps1 会因此找不到 node。
# 这里扫一遍 C:\Users\*\\.dsh 找到真正带 dsh 运行时的那份，通过环境变量传给子进程。
$dshHome = $null
$probe = {
    param($h)
    $h -and (Test-Path (Join-Path $h 'dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'))
}
if ($env:DSH_HOME -and (& $probe $env:DSH_HOME)) { $dshHome = $env:DSH_HOME }
if (-not $dshHome) {
    $uHome = Join-Path $env:USERPROFILE '.dsh'
    if (& $probe $uHome) { $dshHome = $uHome }
}
if (-not $dshHome) {
    foreach ($u in (Get-ChildItem 'C:\Users' -Directory -ErrorAction SilentlyContinue)) {
        $h = Join-Path $u.FullName '.dsh'
        if (& $probe $h) { $dshHome = $h; break }
    }
}
if ($dshHome) {
    $env:DSH_HOME = $dshHome
    Write-Log "DSH_HOME=$dshHome"
} else {
    Write-Log "警告: 没找到 DSH 运行时目录，start.ps1 可能起不来"
}

Write-Log "守护(SYSTEM)启动，端口 $Port"

$fails = 0
while ($true) {
    Ensure-Firewall
    if (Test-Port $Port) {
        $fails = 0
        Start-Sleep -Seconds 10
        continue
    }

    Write-Log ("端口 $Port 无响应，启动代理" + $(if ($fails -gt 0) { "（连续第 $($fails + 1) 次）" } else { "" }))
    try {
        $p = Start-Process -FilePath 'powershell.exe' `
            -ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass',
                          '-File',$startScript,'-Port',$Port,'-Background' `
            -WorkingDirectory $here -WindowStyle Hidden `
            -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru
        if (-not $p.WaitForExit(30000)) { try { $p.Kill() } catch {} }
    } catch { Write-Log "启动异常: $($_.Exception.Message)" }

    Start-Sleep -Seconds 6
    if (Test-Port $Port) {
        $fails = 0
        Write-Log "已恢复，端口 $Port 开始监听"
    } else {
        $fails++
        $delay = [Math]::Min(60, [Math]::Pow(2, [Math]::Min($fails, 6)))
        Start-Sleep -Seconds ([int]$delay)
    }
}
