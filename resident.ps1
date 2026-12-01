# 常驻守护：由计划任务调用，永不退出。
#
# 为什么必须常驻而不是单次启动：
#   计划任务结束时，Windows 会关闭该任务的 Job Object，
#   该任务名下所有进程（含代理）会被一起终止。
#   所以本脚本用 while 循环把自己钉住，任务永远 Running，Job 一直开着。
#
# 为什么用「轮询端口」而不是 WaitForExit：
#   早期用 Start-Process + WaitForExit 等 start.ps1 返回，
#   但 start.ps1 会先起 node 再退出，导致判定错乱、任务被结束、实例残留。
#   改成直接探测 8765 端口最可靠：端口没了就重新拉起。
#
# 退避：连续失败时 2s→4s→8s…最多 60s，避免 DSH 未运行时疯狂空转
#   （2026-12-01 曾因此空转 2150 次，刷爆日志并拖慢整机）。

param(
    [int]$Port = 8765
)

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $here 'resident.log'
$outLog = Join-Path $here 'agent.out.log'
$errLog = Join-Path $here 'agent.err.log'
$startScript = Join-Path $here 'start.ps1'

function Write-ResidentLog([string]$message) {
    try {
        $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message
        Add-Content -Path $log -Value $line -Encoding UTF8
        $info = Get-Item $log -ErrorAction SilentlyContinue
        if ($info -and $info.Length -gt 512KB) {
            Move-Item $log (Join-Path $here 'resident.1.log') -Force -ErrorAction SilentlyContinue
        }
    } catch { }
}

function Test-ProxyPort([int]$port) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $task = $client.ConnectAsync('127.0.0.1', $port)
        if (-not $task.Wait(1500)) { return $false }
        return $client.Connected
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

if (-not (Test-Path $startScript)) {
    Write-ResidentLog "找不到 start.ps1，退出"
    exit 1
}

Write-ResidentLog "常驻守护启动，端口 $Port"

$fails = 0
while ($true) {
    if (Test-ProxyPort $Port) {
        # 代理健在，安静等待
        $fails = 0
        Start-Sleep -Seconds 10
        continue
    }

    # 端口没了：拉起一次
    Write-ResidentLog ($(if ($fails -eq 0) { "端口 $Port 无响应，启动代理" } else { "端口 $Port 仍无响应（连续第 $($fails + 1) 次），重试" }))
    try {
        $p = Start-Process -FilePath 'powershell.exe' `
            -ArgumentList '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
                          '-File', $startScript, '-Port', $Port, '-Background' `
            -WorkingDirectory $here `
            -WindowStyle Hidden `
            -RedirectStandardOutput $outLog `
            -RedirectStandardError $errLog `
            -PassThru
        # start.ps1 -Background 起完 node 就返回，这里等它退出即可
        if (-not $p.WaitForExit(30000)) { try { $p.Kill() } catch {} }
    } catch {
        Write-ResidentLog "启动异常: $($_.Exception.Message)"
    }

    Start-Sleep -Seconds 6

    if (Test-ProxyPort $Port) {
        $fails = 0
        Write-ResidentLog "已恢复，端口 $Port 开始监听"
    } else {
        $fails += 1
        $delay = [Math]::Min(60, [Math]::Pow(2, [Math]::Min($fails, 6)))
        # 只记录前 5 次和之后每 20 次，避免刷屏
        if ($fails -le 5 -or ($fails % 20) -eq 0) {
            Write-ResidentLog "仍未恢复（连续第 $fails 次），$([int]$delay) 秒后重试"
        }
        Start-Sleep -Seconds ([int]$delay)
    }
}
