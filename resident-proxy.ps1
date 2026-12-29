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

# Tailscale 自检：现有守护只管 8765，不管 Tailscale。
# 出现“显示已连接但实际不通”（BackendState 异常 / Self.Online=false / 在线设备 ping 全失败）时，
# 自动重启 Tailscale 服务。守护以 SYSTEM 运行，有权限。
$script:tsCheckedAt = [datetime]::MinValue
function Ensure-TailscaleHealth {
    if (((Get-Date) - $script:tsCheckedAt).TotalSeconds -lt 300) { return }
    $script:tsCheckedAt = Get-Date
    try {
        $svc = Get-Service Tailscale -ErrorAction SilentlyContinue
        if (-not $svc) { return }
        if ($svc.Status -ne 'Running') {
            Start-Service Tailscale -ErrorAction SilentlyContinue
            Write-Log "Tailscale 服务未运行，已尝试启动"
            Start-Sleep -Seconds 10
        }

        $raw = & tailscale status --json 2>$null
        if (-not $raw) {
            Restart-Service Tailscale -Force -ErrorAction SilentlyContinue
            Write-Log "Tailscale status 无输出，已重启服务"
            return
        }
        $j = $raw | ConvertFrom-Json
        $bad = $null
        if ($j.BackendState -ne 'Running') { $bad = "BackendState=$($j.BackendState)" }
        elseif ($j.Self.Online -eq $false) { $bad = 'Self.Online=false' }

        if (-not $bad) {
            $peers = @()
            foreach ($pp in $j.Peer.PSObject.Properties) {
                $v = $pp.Value
                if ($v.Online -and $v.TailscaleIPs -and $v.TailscaleIPs.Count -gt 0) { $peers += $v.TailscaleIPs[0] }
                if ($peers.Count -ge 2) { break }
            }
            if ($peers.Count -gt 0) {
                $ok = $false
                foreach ($ip in $peers) {
                    $r = & tailscale ping --c 1 --timeout 3s $ip 2>&1
                    if ($LASTEXITCODE -eq 0 -and ($r -match 'pong')) { $ok = $true; break }
                }
                if (-not $ok) { $bad = "ping 在线设备全部失败" }
            }
        }

        if ($bad) {
            Write-Log "Tailscale 异常($bad)，重启服务"
            Restart-Service Tailscale -Force -ErrorAction SilentlyContinue
            Start-Sleep -Seconds 12
            Write-Log "Tailscale 已重启"
        }
    } catch { Write-Log "Tailscale 自检失败: $($_.Exception.Message)" }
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
$script:serverMtime = $null
while ($true) {
    Ensure-Firewall
    Ensure-TailscaleHealth
    # server.mjs 被改过（git pull / 别的会话改代码）→ 自动重启代理加载新代码
    try {
        $sm = Get-Item (Join-Path $here 'server.mjs') -ErrorAction SilentlyContinue
        if ($sm) {
            if ($null -ne $script:serverMtime -and $sm.LastWriteTimeUtc -ne $script:serverMtime) {
                Write-Log "server.mjs 已更新 → 重启代理加载新代码"
                $ccs = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
                foreach ($ccx in $ccs) { try { Stop-Process -Id $ccx.OwningProcess -Force -ErrorAction Stop } catch {} }
                # 8765 可能被多个 node 进程 SO_REUSEPORT 共享：杀光所有 node，避免旧进程继续占着
                Get-Process node -ErrorAction SilentlyContinue | ForEach-Object { try { Stop-Process -Id $_.Id -Force -ErrorAction Stop } catch {} }
                Start-Sleep -Seconds 2
            }
            $script:serverMtime = $sm.LastWriteTimeUtc
        }
    } catch {}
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
