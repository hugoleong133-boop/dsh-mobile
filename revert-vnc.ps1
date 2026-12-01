# 回滚 VNC（需要以管理员身份运行）
$ErrorActionPreference = 'Continue'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host 'Need admin: right-click -> Run as administrator' -ForegroundColor Red
    exit 1
}

Write-Host '[1/3] stop TightVNC service'
Stop-Service -Name tvnserver -Force -ErrorAction SilentlyContinue
Set-Service -Name tvnserver -StartupType Disabled -ErrorAction SilentlyContinue
$svc = Get-Service tvnserver -ErrorAction SilentlyContinue
if ($svc) { Write-Host ('      status: ' + $svc.Status) }

Write-Host '[2/3] remove firewall rule'
Remove-NetFirewallRule -DisplayName 'Block VNC 5900 (external)' -ErrorAction SilentlyContinue
Write-Host '      done'

Write-Host '[3/3] check port 5900'
$l = Get-NetTCPConnection -State Listen -LocalPort 5900 -ErrorAction SilentlyContinue
if ($l) {
    Write-Host '      still listening' -ForegroundColor Yellow
} else {
    Write-Host '      closed' -ForegroundColor Green
}

Write-Host ''
Write-Host 'To fully uninstall: Settings -> Apps -> TightVNC -> Uninstall'
