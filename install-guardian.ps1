# 把「代理守护」改成 SYSTEM 后台任务：彻底无窗口、注销也不停
#
# 由同目录的 run-install.cmd 以管理员身份调用。
# 全过程写入 install-guardian.log，出错也不会闪退。

$ErrorActionPreference = 'Continue'
$here = 'D:\Ai\DSH\腳本\dsh-mobile'
$log = Join-Path $here 'install-guardian.log'

function Log($m) {
    $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
    Write-Host $line
    try { Add-Content -Path $log -Value $line -Encoding UTF8 } catch {}
}

Log "==== 开始安装后台守护 ===="

# --- 权限检查 ---
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
Log "当前是否管理员: $isAdmin"
if (-not $isAdmin) {
    Log "不是管理员，退出。请通过 run-install.cmd 启动。"
    Read-Host '按回车关闭'
    exit 1
}

$guard = Join-Path $here 'resident-proxy.ps1'
Log "守护脚本: $guard 存在=$(Test-Path $guard)"
if (-not (Test-Path $guard)) {
    Log "找不到 resident-proxy.ps1，终止"
    Read-Host '按回车关闭'
    exit 1
}

try {
    # 1) 删除同名旧任务
    Log "删除旧 dsh-guardian（如存在）"
    & schtasks /Delete /TN "dsh-guardian" /F *>&1 | ForEach-Object { Log "  $_" }

    # 2) 创建 SYSTEM 任务
    $tr = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $guard + '" -Port 8765'
    Log "创建 SYSTEM 任务: $tr"
    & schtasks /Create /TN "dsh-guardian" /TR $tr /SC ONSTART /RU "SYSTEM" /RL HIGHEST /F *>&1 | ForEach-Object { Log "  $_" }

    $created = Get-ScheduledTask -TaskName 'dsh-guardian' -ErrorAction SilentlyContinue
    Log "dsh-guardian 创建结果: $(if ($created) { '成功' } else { '失败' })"

    # 3) 停用旧的用户态守护
    Disable-ScheduledTask -TaskName 'dsh-mobile-resident' -ErrorAction SilentlyContinue | Out-Null
    Log "已停用 dsh-mobile-resident"

    # 4) 启用 DSH 本体登录自启
    Enable-ScheduledTask -TaskName 'dsh-mobile' -ErrorAction SilentlyContinue | Out-Null
    Log "已启用 dsh-mobile"

    # 4.5) 结束占用 8765 的旧进程（否则新任务起来后发现端口被占，直接退出，新代码永远不生效）
    try {
        & schtasks /End /TN "dsh-guardian" *>&1 | ForEach-Object { Log "  $_" }
        Start-Sleep -Seconds 2
        $conns = Get-NetTCPConnection -State Listen -LocalPort 8765 -ErrorAction SilentlyContinue
        foreach ($c in $conns) {
            try {
                Log "  结束占用 8765 的进程 PID=$($c.OwningProcess)"
                Stop-Process -Id $c.OwningProcess -Force -ErrorAction Stop
            } catch { Log "  结束失败: $($_.Exception.Message)" }
        }
        # 端口可能被多个旧 node 进程 SO_REUSEPORT 共享：杀掉 8765 的 owner 后会换另一个旧进程接管
        # → 新代码永远不生效。把全部 node.exe 一并结束。
        Get-Process node -ErrorAction SilentlyContinue | ForEach-Object {
            try { Log "  额外结束 node 进程 PID=$($_.Id)"; Stop-Process -Id $_.Id -Force -ErrorAction Stop } catch {}
        }
        Start-Sleep -Seconds 2
    } catch { Log "结束旧进程阶段异常: $($_.Exception.Message)" }

    # 4.6) 防火墙：让 8765 对所有网络配置放行（否则“公用网络”下手机必超时）
    try {
        $fw = Get-NetFirewallRule -DisplayName "DSH Mobile (8765)" -ErrorAction SilentlyContinue
        if ($fw) {
            Set-NetFirewallRule -DisplayName "DSH Mobile (8765)" -Profile Any -ErrorAction SilentlyContinue
            Log "已把 8765 防火墙规则改为 Profile=Any"
        } else {
            New-NetFirewallRule -DisplayName "DSH Mobile (8765)" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8765 -Profile Any -ErrorAction SilentlyContinue | Out-Null
            Log "已创建 8765 防火墙规则 (Profile=Any)"
        }
    } catch { Log "防火墙处理失败: $($_.Exception.Message)" }

    # 5) 启动守护
    & schtasks /Run /TN "dsh-guardian" *>&1 | ForEach-Object { Log "  $_" }

    Start-Sleep -Seconds 12

    Log "=== 结果 ==="
    foreach ($n in @('dsh-guardian', 'dsh-mobile', 'dsh-mobile-resident')) {
        $t = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue
        if ($t) { Log ("  {0,-20} 状态={1,-9} 身份={2}" -f $n, $t.State, $t.Principal.UserId) }
        else { Log ("  {0,-20} 不存在" -f $n) }
    }
    $p = Get-NetTCPConnection -State Listen -LocalPort 8765 -ErrorAction SilentlyContinue
    Log ("  8765: " + $(if ($p) { '在听 OK' } else { '无监听' }))
    Log "==== 安装结束 ===="
} catch {
    Log "发生异常: $($_.Exception.Message)"
    Log $_.ScriptStackTrace
}

Read-Host '完成，按回车关闭此窗口'
