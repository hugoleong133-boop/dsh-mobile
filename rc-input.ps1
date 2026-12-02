param([string]$Queue = "")
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class Inp {
    [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll", SetLastError=true)] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll", SetLastError=true)] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr h, int t, out uint x, out uint y);
    [DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(POINT p, uint f);

    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public MOUSEKEYBDHARDWAREINPUT mkhi; }
    [StructLayout(LayoutKind.Explicit)] public struct MOUSEKEYBDHARDWAREINPUT { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    const uint MOUSEEVENTF_MOVE = 0x0001;
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    const uint MOUSEEVENTF_LEFTUP = 0x0004;
    const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    const uint MOUSEEVENTF_WHEEL = 0x0800;
    const uint KEYEVENTF_KEYUP = 0x0002;

    public static void Dpi() { try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { try { SetProcessDPIAware(); } catch {} } }
    public static string Pos() { POINT p; GetCursorPos(out p); return p.X + "," + p.Y; }

    static int CurDpi() {
        POINT p; GetCursorPos(out p);
        IntPtr h = MonitorFromPoint(p, 2);
        uint dx = 96, dy = 96;
        try { GetDpiForMonitor(h, 0, out dx, out dy); } catch {}
        if (dx == 0) dx = 96;
        return (int)dx;
    }

    static void Rel(int dx, int dy) {
        INPUT[] a = new INPUT[1]; a[0].type = 0;
        a[0].mkhi.mi.dx = dx; a[0].mkhi.mi.dy = dy;
        a[0].mkhi.mi.dwFlags = MOUSEEVENTF_MOVE;
        SendInput(1, a, Marshal.SizeOf(typeof(INPUT)));
    }

    // 闭环相对移动：分段靠近目标，最后用 1px 微调收敛
    public static string MoveToPx(int tx, int ty) {
        POINT p;
        for (int i = 0; i < 900; i++) {
            if (!GetCursorPos(out p)) break;
            int dx = tx - p.X, dy = ty - p.Y;
            if (Math.Abs(dx) <= 1 && Math.Abs(dy) <= 1) return "ok " + p.X + "," + p.Y;
            // 大位移先走大步，接近时走小步，避免加速导致的过冲
            int stepx = dx, stepy = dy;
            double f = 1.0; if (f < 0.5 || f > 4) f = 1.0;
            int far = Math.Max(Math.Abs(dx), Math.Abs(dy));
            int cap = far > 400 ? 60 : (far > 40 ? 15 : 2);
            cap = Math.Max(1, (int)Math.Round(cap / f));
            if (stepx > cap) stepx = cap; if (stepx < -cap) stepx = -cap;
            if (stepy > cap) stepy = cap; if (stepy < -cap) stepy = -cap;
            stepx = (int)Math.Round(stepx / f); stepy = (int)Math.Round(stepy / f);
            if (stepx == 0 && dx != 0) stepx = dx > 0 ? 1 : -1;
            if (stepy == 0 && dy != 0) stepy = dy > 0 ? 1 : -1;
            Rel(stepx, stepy);
            System.Threading.Thread.Sleep(3);
        }
        GetCursorPos(out p);
        return "last " + p.X + "," + p.Y;
    }

    static INPUT Mouse(uint flags, int data) { INPUT i = new INPUT(); i.type = 0; i.mkhi.mi.dwFlags = flags; i.mkhi.mi.mouseData = (uint)data; return i; }
    public static void Left(bool down) { INPUT[] a = new INPUT[1]; a[0] = Mouse(down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP, 0); SendInput(1, a, Marshal.SizeOf(typeof(INPUT))); }
    public static void Right(bool down) { INPUT[] a = new INPUT[1]; a[0] = Mouse(down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP, 0); SendInput(1, a, Marshal.SizeOf(typeof(INPUT))); }
    public static void Wheel(int delta) { INPUT[] a = new INPUT[1]; a[0] = Mouse(MOUSEEVENTF_WHEEL, delta); SendInput(1, a, Marshal.SizeOf(typeof(INPUT))); }
    public static void Key(int vk, bool down) { INPUT[] a = new INPUT[1]; a[0].type = 1; a[0].mkhi.ki.wVk = (ushort)vk; a[0].mkhi.ki.dwFlags = down ? 0u : KEYEVENTF_KEYUP; SendInput(1, a, Marshal.SizeOf(typeof(INPUT))); }
}
'@
try { [Inp]::Dpi() } catch {}

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if ($line -eq '') { continue }
    $p = $line -split '\s+'
    try {
        switch ($p[0]) {
            'r'  { $r=[Inp]::MoveToPx([int]$p[1],[int]$p[2]); [Console]::Error.WriteLine("mv $line -> $r") }
            'g'  { [Console]::Out.WriteLine([Inp]::Pos()) }
            'p'  { [Inp]::SetCursorPos([int]$p[1],[int]$p[2]) | Out-Null }
            'ld' { [Inp]::Left($true) }
            'lu' { [Inp]::Left($false) }
            'rd' { [Inp]::Right($true) }
            'ru' { [Inp]::Right($false) }
            'w'  { [Inp]::Wheel([int]$p[1]) }
            'kd' { [Inp]::Key([int]$p[1], $true) }
            'ku' { [Inp]::Key([int]$p[1], $false) }
        }
    } catch {}
}
