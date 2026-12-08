using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;

// 轻量守护：替代 PowerShell 版（91MB → 约 10MB）。
// 逻辑与 health-guard.ps1 完全一致：
//   TCP 探测 + 真实 HTTP GET "/"；端口在听但页面挂死连续 2 次 → 杀掉监听进程并重启 start.ps1。
// 编译为 winexe，无控制台、无窗口。
class HealthGuard
{
    static string here;
    static string logPath;
    static int port = 8765;
    static int interval = 20;
    static string dshHome = null;

    static void Log(string m)
    {
        try
        {
            File.AppendAllText(logPath,
                "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + m + "\r\n",
                new UTF8Encoding(true));
            var fi = new FileInfo(logPath);
            if (fi.Length > 512 * 1024)
            {
                try { File.Copy(logPath, Path.Combine(here, "health-guard.1.log"), true); File.Delete(logPath); } catch { }
            }
        }
        catch { }
    }

    static bool TestTcp(int p)
    {
        try
        {
            using (var c = new TcpClient())
            {
                var t = c.ConnectAsync("127.0.0.1", p);
                if (!t.Wait(1500)) return false;
                return c.Connected;
            }
        }
        catch { return false; }
    }

    static bool TestHttp(int p)
    {
        try
        {
            var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + p + "/");
            req.Method = "GET";
            req.Timeout = 5000;
            req.ReadWriteTimeout = 5000;
            req.AllowAutoRedirect = false;
            req.UserAgent = "health-guard";
            try
            {
                using (var resp = req.GetResponse()) { return true; }
            }
            catch (WebException we)
            {
                if (we.Response != null) { try { we.Response.Close(); } catch { } return true; }
                return false;
            }
        }
        catch { return false; }
    }

    static void KillListener(int p)
    {
        try
        {
            var psi = new ProcessStartInfo("netstat.exe", "-ano -p TCP")
            {
                RedirectStandardOutput = true,
                UseShellExecute = false,
                CreateNoWindow = true
            };
            using (var pr = Process.Start(psi))
            {
                string line;
                while ((line = pr.StandardOutput.ReadLine()) != null)
                {
                    var parts = line.Trim().Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
                    if (parts.Length < 5) continue;
                    if (parts[0] != "TCP") continue;
                    if (parts[3] != "LISTENING") continue;
                    var lp = parts[1];
                    int idx = lp.LastIndexOf(':');
                    if (idx < 0) continue;
                    int lpPort;
                    if (!int.TryParse(lp.Substring(idx + 1), out lpPort)) continue;
                    if (lpPort != p) continue;
                    int pid;
                    if (!int.TryParse(parts[4], out pid)) continue;
                    try { Process.GetProcessById(pid).Kill(); Log("killed PID " + pid + " holding port " + p); } catch { }
                }
                pr.WaitForExit(5000);
            }
        }
        catch (Exception e) { Log("kill err: " + e.Message); }
    }

    static void StartProxy(int p)
    {
        try
        {
            var script = Path.Combine(here, "start.ps1");
            var args = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + script + "\" -Port " + p + " -Background";
            var psi = new ProcessStartInfo("powershell.exe", args)
            {
                WorkingDirectory = here,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden
            };
            if (dshHome != null) psi.EnvironmentVariables["DSH_HOME"] = dshHome;
            var pr = Process.Start(psi);
            if (!pr.WaitForExit(30000)) { try { pr.Kill(); } catch { } }
        }
        catch (Exception e) { Log("start fail: " + e.Message); }
    }

    static string FindDshHome()
    {
        Func<string, bool> probe = h =>
        {
            if (h == null) return false;
            return File.Exists(Path.Combine(h, @"dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"));
        };
        var env = Environment.GetEnvironmentVariable("DSH_HOME");
        if (probe(env)) return env;
        var u = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".dsh");
        if (probe(u)) return u;
        try
        {
            foreach (var d in Directory.GetDirectories(@"C:\Users"))
            {
                var h = Path.Combine(d, ".dsh");
                if (probe(h)) return h;
            }
        }
        catch { }
        return null;
    }

    static int Main(string[] a)
    {
        bool once = false;
        foreach (var x in a) { if (x == "-once" || x == "/once") once = true; }
        var envPort = Environment.GetEnvironmentVariable("HG_PORT");
        if (!string.IsNullOrEmpty(envPort)) { int pp; if (int.TryParse(envPort, out pp)) port = pp; }

        here = AppDomain.CurrentDomain.BaseDirectory;
        logPath = Path.Combine(here, "health-guard.log");
        dshHome = FindDshHome();
        if (dshHome != null) Environment.SetEnvironmentVariable("DSH_HOME", dshHome);

        if (once)
        {
            bool t = TestTcp(port);
            bool h = t && TestHttp(port);
            File.WriteAllText(Path.Combine(here, "hg-once.txt"),
                "tcp=" + t + " http=" + h + " dshHome=" + dshHome, new UTF8Encoding(false));
            return 0;
        }

        bool created;
        var mutex = new Mutex(true, "dsh-mobile-health-guard-exe", out created);
        if (!created) { Log("another instance already running, exit"); return 0; }

        Log("health-guard(exe) start port=" + port + " interval=" + interval + "s dshHome=" + dshHome);
        int httpFails = 0;
        while (true)
        {
            if (!TestTcp(port))
            {
                httpFails = 0;
                Log("port " + port + " down -> start proxy");
                StartProxy(port);
                Thread.Sleep(8000);
                continue;
            }
            if (TestHttp(port))
            {
                httpFails = 0;
                Thread.Sleep(interval * 1000);
                continue;
            }
            httpFails++;
            Log("port up but HTTP unresponsive (consecutive " + httpFails + ")");
            if (httpFails >= 2)
            {
                Log("restart proxy: listening but '/' hangs");
                KillListener(port);
                Thread.Sleep(2000);
                StartProxy(port);
                httpFails = 0;
                Thread.Sleep(10000);
                continue;
            }
            Thread.Sleep(8000);
        }
    }
}
