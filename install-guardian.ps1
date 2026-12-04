# 把「代理守护」改成 SYSTEM 后台任务：彻底无窗口、注销也不停
#
# 需要管理员权限，脚本会自己请求提权。
#
# 做完之后：
#   dsh-guardian        SYSTEM / 开机启动 / 无窗口 / 注销也运行   ← 守护代理
#   dsh-mobile          用户登录时启动 DSH 本体（一次，桌面里可见）
#   dsh-mobile-resident 停用（它是以用户态跑的旧守护，就是会闪窗的那个）

$ErrorActionPreference = 'Stop'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host '需要管理员权限，正在请求提权...' -ForegroundColor Yellow
    try {
        Start-Process -FilePath 'powershell.exe' -Verb RunAs `
            -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`""
    } catch {
        Write-Host '提权被取消。请右键本脚本 → 以管理员身份运行。' -ForegroundColor Red
    }
    exit
}

$here = 'D:\Ai\DSH\腳本\dsh-mobile'
$guard = Join-Path $here 'resident-proxy.ps1'
if (-not (Test-Path $guard)) {
    Write-Host "找不到守护脚本: $guard" -ForegroundColor Red
    Read-Host '按回车关闭'; exit 1
}

Write-Host '以管理员身份运行中' -ForegroundColor Green

# --- 1) 删掉旧的同名任务（若存在）---
schtasks /Delete /TN "dsh-guardian" /F 2>$null | Out-Null

# --- 2) 创建 SYSTEM 任务：开机启动，Session 0，无窗口 ---
$tr = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $guard + '" -Port 8765'
schtasks /Create /TN "dsh-guardian" /TR $tr /SC ONSTART /RU "SYSTEM" /RL HIGHEST /F 2>&1 | ForEach-Object { "  $_" }

# --- 3) 停用会闪窗的旧守护 ---
Disable-ScheduledTask -TaskName 'dsh-mobile-resident' -ErrorAction SilentlyContinue | Out-Null
Write-Host '  已停用 dsh-mobile-resident（旧的用户态守护）'

# --- 4) 确保 DSH 本体在登录时启动（用户会话，界面可见）---
Enable-ScheduledTask -TaskName 'dsh-mobile' -ErrorAction SilentlyContinue | Out-Null
Write-Host '  已启用 dsh-mobile（登录时拉起 DSH 本体）'

# --- 5) 立刻启动守护 ---
schtasks /Run /TN "dsh-guardian" 2>&1 | ForEach-Object { "  $_" }

Start-Sleep -Seconds 12

Write-Host ''
Write-Host '=== 结果 ===' -ForegroundColor Cyan
foreach ($n in @('dsh-guardian','dsh-mobile','dsh-mobile-resident')) {
    $t = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue
    if ($t) {
        $who = $t.Principal.UserId
        Write-Host ("  {0,-20} 状态={1,-9} 身份={2}" -f $n, $t.State, $who)
    } else {
        Write-Host ("  {0,-20} 不存在" -f $n) -ForegroundColor DarkGray
    }
}
$port = Get-NetTCPConnection -State Listen -LocalPort 8765 -ErrorAction SilentlyContinue
if ($port) { Write-Host '  8765: 在听 ✅' -ForegroundColor Green } else { Write-Host '  8765: 无监听（稍等几秒再看）' -ForegroundColor Yellow }

Write-Host ''
Write-Host '完成。守护现在以 SYSTEM 身份运行，不会再有窗口，注销也不会停。' -ForegroundColor Green
Read-Host '按回车关闭'
