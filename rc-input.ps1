# SendInput 输入助手：从 stdin 读命令，注入到 Windows
# 命令格式（每行一条）：
#   m X Y            鼠标移动到归一化坐标 X,Y (0..65535)
#   ld / lu          左键按下 / 抬起
#   rd / ru          右键按下 / 抬起
#   w N              滚轮（N>0 上滚）
#   kd VK / ku VK    按键按下 / 抬起（VK 为十进制虚拟键码）
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class Inp {
    [DllImport("user32.dll", SetLastError=true)]
    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT { public uint type; public MOUSEKEYBDHARDWAREINPUT mkhi; }
    [StructLayout(LayoutKind.Explicit)]
    public struct MOUSEKEYBDHARDWAREINPUT {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    const uint MOUSEEVENTF_MOVE = 0x0001;
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    const uint MOUSEEVENTF_LEFTUP = 0x0004;
    const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    const uint MOUSEEVENTF_WHEEL = 0x0800;
    const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    const uint KEYEVENTF_KEYUP = 0x0002;

    static INPUT Mouse(uint flags, int dx, int dy, int data) {
        INPUT i = new INPUT(); i.type = 0;
        i.mkhi.mi.dx = dx; i.mkhi.mi.dy = dy; i.mkhi.mi.mouseData = (uint)data;
        i.mkhi.mi.dwFlags = flags; return i;
    }
    public static void MoveTo(int nx, int ny) {
        INPUT[] a = new INPUT[1]; a[0] = Mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, nx, ny, 0);
        SendInput(1, a, Marshal.SizeOf(typeof(INPUT)));
    }
    public static void Left(bool down) {
        INPUT[] a = new INPUT[1]; a[0] = Mouse(down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP, 0, 0, 0);
        SendInput(1, a, Marshal.SizeOf(typeof(INPUT)));
    }
    public static void Right(bool down) {
        INPUT[] a = new INPUT[1]; a[0] = Mouse(down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP, 0, 0, 0);
        SendInput(1, a, Marshal.SizeOf(typeof(INPUT)));
    }
    public static void Wheel(int delta) {
        INPUT[] a = new INPUT[1]; a[0] = Mouse(MOUSEEVENTF_WHEEL, 0, 0, delta);
        SendInput(1, a, Marshal.SizeOf(typeof(INPUT)));
    }
    public static void Key(int vk, bool down) {
        INPUT[] a = new INPUT[1]; a[0].type = 1;
        a[0].mkhi.ki.wVk = (ushort)vk;
        a[0].mkhi.ki.dwFlags = down ? 0u : KEYEVENTF_KEYUP;
        SendInput(1, a, Marshal.SizeOf(typeof(INPUT)));
    }
}
'@

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if ($line -eq '') { continue }
    $p = $line -split '\s+'
    try {
        switch ($p[0]) {
            'm'  { [Inp]::MoveTo([int]$p[1], [int]$p[2]) }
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
