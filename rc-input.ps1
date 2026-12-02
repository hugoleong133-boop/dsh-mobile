param([string]$Queue = "")
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class Inp {
    [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint n, INPUT[] i, int cb);
    [DllImport("user32.dll", SetLastError=true)] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public MKH mkhi; }
    [StructLayout(LayoutKind.Explicit)] public struct MKH { [FieldOffset(0)] public MI mi; [FieldOffset(0)] public KI ki; }
    [StructLayout(LayoutKind.Sequential)] public struct MI { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] public struct KI { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr extra; }

    const uint MOVE=0x0001, LD=0x0002, LU=0x0004, RD=0x0008, RU=0x0010, WHEEL=0x0800, KEYUP=0x0002;

    public static void Dpi(){ try{SetProcessDpiAwarenessContext(new IntPtr(-4));}catch{try{SetProcessDPIAware();}catch{}} }
    public static string Pos(){ POINT p; GetCursorPos(out p); return p.X+","+p.Y; }
    static void Rel(int dx,int dy){ INPUT[] a=new INPUT[1]; a[0].type=0; a[0].mkhi.mi.dx=dx; a[0].mkhi.mi.dy=dy; a[0].mkhi.mi.dwFlags=MOVE; SendInput(1,a,Marshal.SizeOf(typeof(INPUT))); }

    public static string MoveFast(int tx,int ty){
        POINT p;
        for(int i=0;i<220;i++){
            if(!GetCursorPos(out p)) break;
            int dx=tx-p.X, dy=ty-p.Y;
            if(Math.Abs(dx)<=1 && Math.Abs(dy)<=1) return "ok "+p.X+","+p.Y;
            int far=Math.Max(Math.Abs(dx),Math.Abs(dy));
            int cap = far>400?60:(far>40?15:2);
            int sx=dx, sy=dy;
            if(sx>cap)sx=cap; if(sx<-cap)sx=-cap;
            if(sy>cap)sy=cap; if(sy<-cap)sy=-cap;
            Rel(sx,sy);
            System.Threading.Thread.Sleep(3);
        }
        GetCursorPos(out p);
        return "last "+p.X+","+p.Y;
    }

    static INPUT Ms(uint f,int d){ INPUT i=new INPUT(); i.type=0; i.mkhi.mi.dwFlags=f; i.mkhi.mi.mouseData=(uint)d; return i; }
    public static void Left(bool down){ INPUT[] a=new INPUT[1]; a[0]=Ms(down?LD:LU,0); SendInput(1,a,Marshal.SizeOf(typeof(INPUT))); }
    public static void Right(bool down){ INPUT[] a=new INPUT[1]; a[0]=Ms(down?RD:RU,0); SendInput(1,a,Marshal.SizeOf(typeof(INPUT))); }
    public static void Wheel(int d){ INPUT[] a=new INPUT[1]; a[0]=Ms(WHEEL,d); SendInput(1,a,Marshal.SizeOf(typeof(INPUT))); }
    public static void Key(int vk,bool down){ INPUT[] a=new INPUT[1]; a[0].type=1; a[0].mkhi.ki.wVk=(ushort)vk; a[0].mkhi.ki.dwFlags=down?0u:KEYUP; SendInput(1,a,Marshal.SizeOf(typeof(INPUT))); }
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
            'r'  { [Inp]::MoveFast([int]$p[1],[int]$p[2]) | Out-Null }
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
