# Install SYSTEM-level input injector (run as Administrator)
# Registers scheduled task rc-input-sys running as SYSTEM so it can inject
# input into the Winlogon (lock screen) desktop, like UU Remote / TightVNC.
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$script = Join-Path $here 'rc-input-sys.ps1'
$flag = Join-Path $here 'rc-sys.on'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { Write-Host 'Need admin: right-click -> Run as administrator' -ForegroundColor Red; exit 1 }
if (-not (Test-Path $script)) { Write-Host 'missing rc-input-sys.ps1' -ForegroundColor Red; exit 1 }

$tr = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $script + '"'

Write-Host '[1/3] Register scheduled task (SYSTEM)...' -ForegroundColor Cyan
schtasks /Delete /TN "rc-input-sys" /F 2>$null | Out-Null
schtasks /Create /TN "rc-input-sys" /SC ONSTART /RU SYSTEM /RL HIGHEST /TR $tr /F

Write-Host '[2/3] Start task...' -ForegroundColor Cyan
schtasks /Run /TN "rc-input-sys"
Start-Sleep -Seconds 3

Write-Host '[3/3] Enable queue mode...' -ForegroundColor Cyan
Set-Content -Path (Join-Path $here 'rc-inject.queue') -Value '' -Encoding ascii
Set-Content -Path $flag -Value 'on' -Encoding ascii

schtasks /Query /TN "rc-input-sys" /FO LIST
Write-Host ''
Write-Host 'Done. Lock screen input should now work.' -ForegroundColor Green
