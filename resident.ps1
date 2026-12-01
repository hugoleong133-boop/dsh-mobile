# 常驻运行器：由计划任务调用，永不主动退出。
#
# 为什么是循环而不是单次启动：
#   计划任务结束时，Windows 会关闭该任务的 Job Object，里面的子进程会被一起终止。
#   如果只启动一次代理就返回，任务立刻结束，代理马上被带走。
#
# 为什么必须带退避（2026-12-01 教训）：
#   DSH 未运行时 start.ps1 会抛「找不到 DSH Web GUI 端口」，
#   原先固定 2 秒重试，结果几小时内空转 2150 次 —— 刷爆日志、白耗 CPU，
#   还让整个系统变卡。现在改成指数退避：2s→4s→8s…最多 60s，
#   代理能稳定跑满 30 秒就重置回 2 秒。
#
# 为什么用 Start-Process + 重定向而不是直接 & 调用：
#   直接 & 调用时 start.ps1 的 Write-Host 会占住一个控制台窗口；
#   本脚本常驻不退出，那个窗口就永远挂在桌面上。

param(
    [int]$Port = 8765
)

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $here 'resident.log'
$outLog = Join-Path $here 'agent.out.log'
$errLog = Join-Path $here 'agent.err.log'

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

$startScript = Join-Path $here 'start.ps1'
if (-not (Test-Path $startScript)) {
    Write-ResidentLog "找不到 start.ps1，退出"
    exit 1
}

Write-ResidentLog "常驻守护启动，端口 $Port"

$consecutiveFast = 0   # 连续「启动后很快退出」的次数
$round = 0

while ($true) {
    $round += 1
    $startedAt = Get-Date

    try {
        $proc = Start-Process -FilePath 'powershell.exe' `
            -ArgumentList '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
                          '-File', $startScript, '-Port', $Port `
            -WorkingDirectory $here `
            -WindowStyle Hidden `
            -RedirectStandardOutput $outLog `
            -RedirectStandardError $errLog `
            -PassThru

        $proc.WaitForExit()
        $lived = ((Get-Date) - $startedAt).TotalSeconds

        if ($lived -ge 30) {
            # 曾经稳定跑过，重置退避
            $consecutiveFast = 0
            Write-ResidentLog "代理运行 $([math]::Round($lived,0)) 秒后退出，重启"
            $delay = 2
        } else {
            $consecutiveFast += 1
            # 只记录前 5 次和之后每 20 次，避免刷屏
            if ($consecutiveFast -le 5 -or ($consecutiveFast % 20) -eq 0) {
                Write-ResidentLog "代理启动后 $([math]::Round($lived,0)) 秒即退出（连续第 $consecutiveFast 次），退避中"
            }
            # 2,4,8,16,32,60,60...
            $delay = [Math]::Min(60, [Math]::Pow(2, [Math]::Min($consecutiveFast, 6)))
        }
    } catch {
        $consecutiveFast += 1
        if ($consecutiveFast -le 5 -or ($consecutiveFast % 20) -eq 0) {
            Write-ResidentLog "启动异常: $($_.Exception.Message)（连续第 $consecutiveFast 次），退避中"
        }
        $delay = [Math]::Min(60, [Math]::Pow(2, [Math]::Min($consecutiveFast, 6)))
    }

    Start-Sleep -Seconds $delay
}
