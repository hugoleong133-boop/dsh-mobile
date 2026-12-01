# 让 TightVNC 不再隐藏桌面壁纸（需要“以管理员身份运行”）
# 原理：TightVNC 默认 RemoveWallpaper=1，客户端连上就把壁纸撤掉省带宽，
#       断开再恢复。改成 0 后壁纸始终保留。
$ErrorActionPreference = 'Continue'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host 'Need admin: right-click -> Run as administrator' -ForegroundColor Red
    exit 1
}

$keys = @('HKLM:\SOFTWARE\TightVNC\tvnserver', 'HKLM:\SOFTWARE\WOW6432Node\TightVNC\tvnserver')
foreach ($k in $keys) {
    if (-not (Test-Path $k)) { continue }
    Write-Host ("[key] " + $k) -ForegroundColor Cyan
    try {
        $cur = Get-ItemProperty $k -Name RemoveWallpaper -ErrorAction SilentlyContinue
        Write-Host ('      before RemoveWallpaper=' + $cur.RemoveWallpaper)
    } catch {}
    New-ItemProperty -Path $k -Name 'RemoveWallpaper' -Value 0 -PropertyType DWord -Force | Out-Null
    $now = Get-ItemProperty $k -Name RemoveWallpaper -ErrorAction SilentlyContinue
    Write-Host ('      after  RemoveWallpaper=' + $now.RemoveWallpaper) -ForegroundColor Green
    # 同时保留透明窗口（Aero）能力，避免合成被关
    try {
        $g = Get-ItemProperty $k -Name GrabTransparentWindows -ErrorAction SilentlyContinue
        if ($null -ne $g.GrabTransparentWindows) {
            New-ItemProperty -Path $k -Name 'GrabTransparentWindows' -Value 1 -PropertyType DWord -Force | Out-Null
            Write-Host ('      GrabTransparentWindows=1')
        }
    } catch {}
}

Write-Host '[restart] TightVNC service' -ForegroundColor Cyan
Restart-Service -Name tvnserver -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2
Write-Host ('      service: ' + (Get-Service tvnserver).Status)
Write-Host ''
Write-Host 'Done. Reconnect the remote and check the wallpaper.' -ForegroundColor Green
