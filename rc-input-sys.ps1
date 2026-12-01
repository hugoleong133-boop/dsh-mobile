param([string]$Queue = "")

$ErrorActionPreference = 'SilentlyContinue'
if (-not $Queue -or $Queue -eq '') { $Queue = Join-Path $PSScriptRoot 'rc-inject.queue' }
if (-not (Test-Path $Queue)) { New-Item -ItemType File -Path $Queue -Force | Out-Null }

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class InpS {
    [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint n, INPUT[] i, int cb);
    [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll", SetLastError=true)] public static extern bool SetThreadDesktop(IntPtr h);
    [DllImport("user32.dll", SetLastError=true)] public static extern bool CloseDesktop(IntPtr h);

    [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public MKH mkhi; }
    [StructLayout(LayoutKind.Explicit)] public struct MKH { [FieldOffset(0)] public MI mi; [FieldOffset(0)] public KI ki; }
    [StructLayout(LayoutKind.Sequential)] public struct MI { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] public struct KI { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr extra; }

    const uint MOVE=0x0001, LD=0x0002, LU=0x0004, RD=0x0008, RU=0x0010, WHEEL=0x0800, ABS=0x8000, KEYUP=0x0002;
    static INPUT Ms(uint f,int x,int y,int d){ INPUT i=new INPUT(); i.type=0; i.mkhi.mi.dx=x; i.mkhi.mi.dy=y; i.mkhi.mi.mouseData=(uint)d; i.mkhi.mi.dwFlags=f; return i; }

    public static void Switch(){ IntPtr h=OpenInputDesktop(0,false,0x0100); if(h!=IntPtr.Zero){ SetThreadDesktop(h); CloseDesktop(h); } }
    public static void Move(int x,int y){ Switch(); INPUT[] a={Ms(MOVE|ABS,x,y,0)}; SendInput(1,a,Marshal.SizeOf(typeof(INPUT))); }
    public static void Left(bool d){ Switch(); INPUT[] a={Ms(d?LD:LU,0,0,0)}; SendInput(1,a,Marshal.SizeOf(typeof(INPUT))); }
    public static void Right(bool d){ Switch(); INPUT[] a={Ms(d?RD:RU,0,0,0)}; SendInput(1,a,Marshal.SizeOf(typeof(INPUT))); }
    public static void Wheel(int d){ Switch(); INPUT[] a={Ms(WHEEL,0,0,d)}; SendInput(1,a,Marshal.SizeOf(typeof(INPUT))); }
    public static void Key(int vk,bool d){ Switch(); INPUT[] a=new INPUT[1]; a[0].type=1; a[0].mkhi.ki.wVk=(ushort)vk; a[0].mkhi.ki.dwFlags=d?0u:KEYUP; SendInput(1,a,Marshal.SizeOf(typeof(INPUT))); }
}
'@

$pos = 0
if (Test-Path $Queue) { $pos = (Get-Content $Queue -ErrorAction SilentlyContinue | Measure-Object).Count }

while ($true) {
    $lines = @(Get-Content $Queue -ErrorAction SilentlyContinue)
    if ($lines.Count -lt $pos) { $pos = 0 }
    for ($i = $pos; $i -lt $lines.Count; $i++) {
        $line = "$($lines[$i])".Trim()
        if ($line -eq '') { continue }
        $p = $line -split '\s+'
        switch ($p[0]) {
            'm'  { [InpS]::Move([int]$p[1], [int]$p[2]) }
            'ld' { [InpS]::Left($true) }
            'lu' { [InpS]::Left($false) }
            'rd' { [InpS]::Right($true) }
            'ru' { [InpS]::Right($false) }
            'w'  { [InpS]::Wheel([int]$p[1]) }
            'kd' { [InpS]::Key([int]$p[1], $true) }
            'ku' { [InpS]::Key([int]$p[1], $false) }
        }
    }
    $pos = $lines.Count
    if ($pos -gt 500) { Set-Content -Path $Queue -Value '' -Encoding ascii; $pos = 0 }
    Start-Sleep -Milliseconds 40
}
