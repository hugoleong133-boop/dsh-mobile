# 安装 TightVNC 服务端（需要“以管理员身份运行”）
#
# 做的事：
#   1. 下载 TightVNC 2.8.84 x64 安装包
#   2. 静默安装，只装 Server 组件，设置 VNC 密码（读同目录 vnc-pass.txt）
#   3. RFB 端口 5900，允许 loopback 连接
#   4. 用防火墙规则把 5900 从外部封死（只在 127.0.0.1 上给本机代理用）
#   5. 启动服务并验证 5900 在监听
#
# 卸载/回滚：运行 revert-vnc.ps1（同样需要管理员）

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$passFile = Join-Path $here 'vnc-pass.txt'

if (-not (Test-Path $passFile)) { throw "找不到 vnc-pass.txt" }
$vncPass = (Get-Content $passFile -Raw).Trim()
if (-not $vncPass) { throw "vnc-pass.txt 为空" }

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "需要管理员权限：请右键本脚本 -> 以管理员身份运行 PowerShell"
}

Write-Host "[1/5] 下载 TightVNC..." -ForegroundColor Cyan
$msi = Join-Path $env:TEMP 'tightvnc-setup.msi'
$url = 'https://www.tightvnc.com/download/2.8.84/tightvnc-2.8.84-gpl-setup-64bit.msi'
Invoke-WebRequest -Uri $url -OutFile $msi -UseBasicParsing -TimeoutSec 180
Write-Host ("      已下载 {0:N1} MB" -f ((Get-Item $msi).Length/1MB))

Write-Host "[2/5] 静默安装..." -ForegroundColor Cyan
$args = @(
    '/i', "`"$msi`"", '/quiet', '/norestart',
    'ADDLOCAL=Server',
    'SET_USEVNCAUTHENTICATION=1', 'VALUE_OF_USEVNCAUTHENTICATION=1',
    'SET_PASSWORD=1', "VALUE_OF_PASSWORD=$vncPass",
    'SET_ALLOWLOOPBACK=1', 'VALUE_OF_ALLOWLOOPBACK=1',
    'SET_RFBPORT=1', 'VALUE_OF_RFBPORT=5900',
    'SET_RUNCONTROLINTERFACE=0'
)
$p = Start-Process -FilePath 'msiexec.exe' -ArgumentList $args -Wait -PassThru
Write-Host "      安装退出码: $($p.ExitCode)"

Write-Host "[3/5] 配置防火墙：封死 5900 的外部访问..." -ForegroundColor Cyan
Remove-NetFirewallRule -DisplayName 'Block VNC 5900 (external)' -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName 'Block VNC 5900 (external)' -Direction Inbound -Protocol TCP -LocalPort 5900 -Action Block -Profile Any | Out-Null
Write-Host "      已添加阻止规则"

Write-Host "[4/5] 启动服务..." -ForegroundColor Cyan
Set-Service -Name tvnserver -StartupType Automatic -ErrorAction SilentlyContinue
Restart-Service -Name tvnserver -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2

Write-Host "[5/5] 验证..." -ForegroundColor Cyan
$listen = Get-NetTCPConnection -State Listen -LocalPort 5900 -ErrorAction SilentlyContinue
if ($listen) {
    Write-Host "      ✅ 5900 正在监听: $($listen[0].LocalAddress):5900" -ForegroundColor Green
} else {
    Write-Host "      ⚠ 5900 未监听，请检查服务状态: Get-Service tvnserver" -ForegroundColor Yellow
}
$svc = Get-Service tvnserver -ErrorAction SilentlyContinue
Write-Host "      服务状态: $($svc.Status)"

Write-Host ""
Write-Host "完成。回到对话告诉我一声，我来接 noVNC 页面。" -ForegroundColor Green
