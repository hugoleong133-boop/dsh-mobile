# 让计划任务完全无窗口（需要管理员，脚本会自己提权）
#
# 背景：任务以「当前用户已登录」方式运行时，即使加 -WindowStyle Hidden，
# Windows 也会先给 conhost 建一个控制台窗口再隐藏 —— 看起来就是「闪一下黑框」。
# 改成以 SYSTEM 身份运行（Session 0，无桌面），就彻底没有窗口。
#
# 只影响这两个每周期执行的任务；常驻代理 dsh-mobile-resident 不动。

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

Write-Host '以管理员身份运行中' -ForegroundColor Green
Write-Host ''

$targets = @('rc-svc', 'dsh-mobile-watchdog')
foreach ($name in $targets) {
    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if (-not $task) {
        Write-Host "  跳过（不存在）: $name" -ForegroundColor DarkGray
        continue
    }
    try {
        # 改为 SYSTEM：Session 0 运行，不产生任何可见窗口
        $task.Principal.UserId = 'SYSTEM'
        $task.Principal.LogonType = 'ServiceAccount'
        $task.Principal.RunLevel = 'Highest'
        Set-ScheduledTask -TaskName $name -Principal $task.Principal | Out-Null
        Write-Host "  ✅ $name 已改为 SYSTEM（无窗口）" -ForegroundColor Green
    } catch {
        Write-Host "  ❌ $name 修改失败: $($_.Exception.Message)" -ForegroundColor Red
    }
}

Write-Host ''
Write-Host '=== 结果 ===' -ForegroundColor Cyan
foreach ($name in $targets) {
    $t = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($t) {
        Write-Host ("  {0}: 身份={1} 状态={2}" -f $name, $t.Principal.UserId, $t.State)
    }
}
Write-Host ''
Write-Host '完成后这两个任务不会再闪窗。' -ForegroundColor Green
Read-Host '按回车关闭'
