param(
    [int]$Port = 8765,
    [int]$IntervalSec = 20,
    [switch]$Once
)

# health-guard: watchdog for the dsh-mobile proxy on -Port.
# Checks TCP + a real HTTP GET on "/" (not just the port), because the
# failure mode we hit was: port LISTENING but every request hangs forever.
# If TCP is up but "/" stops answering twice in a row, kill the listener and
# relaunch start.ps1. If the port is down, relaunch directly.

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $here 'health-guard.log'
$startScript = Join-Path $here 'start.ps1'
$outLog = Join-Path $here 'agent.out.log'
$errLog = Join-Path $here 'agent.err.log'

function Log([string]$m) {
    try {
        Add-Content -Path $log -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8
        $i = Get-Item $log -ErrorAction SilentlyContinue
        if ($i -and $i.Length -gt 512KB) { Move-Item $log (Join-Path $here 'health-guard.1.log') -Force -ErrorAction SilentlyContinue }
    } catch {}
}

# locate DSH_HOME (start.ps1 needs node.exe under it; SYSTEM/USERPROFILE may differ)
$probe = { param($h) $h -and (Test-Path (Join-Path $h 'dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe')) }
$dshHome = $null
if ($env:DSH_HOME -and (& $probe $env:DSH_HOME)) { $dshHome = $env:DSH_HOME }
if (-not $dshHome) { $u = Join-Path $env:USERPROFILE '.dsh'; if (& $probe $u) { $dshHome = $u } }
if (-not $dshHome) {
    foreach ($u in (Get-ChildItem 'C:\Users' -Directory -ErrorAction SilentlyContinue)) {
        $h = Join-Path $u.FullName '.dsh'
        if (& $probe $h) { $dshHome = $h; break }
    }
}
if ($dshHome) { $env:DSH_HOME = $dshHome }

function Test-Tcp([int]$p) {
    $c = New-Object System.Net.Sockets.TcpClient
    try { $t = $c.ConnectAsync('127.0.0.1', $p); if (-not $t.Wait(1500)) { return $false }; return $c.Connected }
    catch { return $false } finally { $c.Close() }
}

function Test-Http([int]$p) {
    try {
        $req = [System.Net.HttpWebRequest]::Create("http://127.0.0.1:$p/")
        $req.Method = 'GET'
        $req.Timeout = 5000
        $req.ReadWriteTimeout = 5000
        $req.AllowAutoRedirect = $false
        $req.UserAgent = 'health-guard'
        try { $resp = $req.GetResponse() }
        catch [System.Net.WebException] {
            if ($_.Exception.Response) { $resp = $_.Exception.Response } else { return $false }
        }
        if ($resp) {
            $code = [int]$resp.StatusCode
            try { $resp.Close() } catch {}
            return ($code -ge 100 -and $code -lt 600)
        }
        return $false
    } catch { return $false }
}

function Stop-ProxyOnPort([int]$p) {
    $conns = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
    foreach ($c in $conns) {
        try {
            Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
            Log "killed PID $($c.OwningProcess) holding port $p"
        } catch {}
    }
}

function Start-Proxy([int]$p) {
    try {
        $proc = Start-Process -FilePath 'powershell.exe' `
            -ArgumentList '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
                          '-File', $startScript, '-Port', $p, '-Background' `
            -WorkingDirectory $here -WindowStyle Hidden `
            -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru
        if (-not $proc.WaitForExit(30000)) { try { $proc.Kill() } catch {} }
    } catch { Log "start failed: $($_.Exception.Message)" }
}

if ($Once) {
    $t = Test-Tcp $Port
    $h = $false
    if ($t) { $h = Test-Http $Port }
    Write-Output ("tcp={0} http={1} dshHome={2}" -f $t, $h, $dshHome)
    exit 0
}

# single instance guard
$mutex = New-Object System.Threading.Mutex($false, 'Global\dsh-mobile-health-guard')
if (-not $mutex.WaitOne(0)) { Log 'another instance already running, exit'; exit 0 }

Log "health-guard start port=$Port interval=${IntervalSec}s"
$httpFails = 0
while ($true) {
    if (-not (Test-Tcp $Port)) {
        $httpFails = 0
        Log "port $Port down -> start proxy"
        Start-Proxy $Port
        Start-Sleep -Seconds 8
        continue
    }
    if (Test-Http $Port) {
        $httpFails = 0
        Start-Sleep -Seconds $IntervalSec
        continue
    }
    $httpFails++
    Log "port up but HTTP unresponsive (consecutive $httpFails)"
    if ($httpFails -ge 2) {
        Log "restart proxy: listening but '/' hangs"
        Stop-ProxyOnPort $Port
        Start-Sleep -Seconds 2
        Start-Proxy $Port
        $httpFails = 0
        Start-Sleep -Seconds 10
        continue
    }
    Start-Sleep -Seconds 8
}
