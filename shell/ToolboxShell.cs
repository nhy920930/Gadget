// Toolbox shell: a WebView2 (Chromium) host for the toolbox UI.
//
// Replaces mshta: the page under ui\ is plain HTML/CSS/JS, so the UI can use anything a modern
// browser supports (CSS variables, flex gap, grid, sticky, transitions, custom title bar). The
// OCR / answer banner / taskbar reader / long screenshot stay in app\ocr\*.ps1; the launch-time
// helpers (environment check, online update, reminder balloon) live in ToolboxTasks.cs and run
// inside this exe, so opening the toolbox starts no PowerShell at all.
//
// What the shell takes over from the old HTA:
//   FileSystemObject / ADODB.Stream -> fs.read / fs.write / fs.exists / fs.delete  (System.IO, rooted in the toolbox)
//   WScript.Shell                   -> ps.run                    (hidden powershell.exe, waits for exit)
//   WScript.Shell.Run               -> ps.spawn                  (same launch, returns the pid at once)
//   app\ocr helper scripts          -> task.run                  (env / upd / notify, in process)
//   WMI process probes              -> ps.alive / ps.kill       (only pids this shell started)
//   GhostWin.ListGames              -> win.list                  (visible game windows, desktop order)
//   MSXML2.XMLHTTP                  -> http.get                  (HttpClient, no same-origin limit)
//   window.clipboardData            -> clip.text / clip.image    (WinForms Clipboard)
//   hta:application singleinstance  -> one Mutex per user session
//   window.resizeTo                 -> win.fit                   (resize to the page's own height)
//   custom title bar                -> win.drag / win.resize / win.minimize / win.max / win.close
//
// Built with the .NET Framework csc.exe that ships with Windows (C# 5 only: no string
// interpolation, no ?., no expression bodied members). Keep this file ASCII.
//
//   ToolboxShell.exe [--root <toolbox folder>] [--dev] [--multi] [--eval <js file>]
//   ToolboxShell.exe --run env|upd|notify ...   (headless task, see ToolboxTasks.cs)
//
// --root   folder holding ui\ and app\ (default: the nearest folder above the exe that has
//          ui\index.html; a release puts this exe at the toolbox root, older ones in app\shell\)
// --dev    devtools + context menu + a console for the page's own log()
// --multi  skip the single instance mutex (smoke tests)
// --eval   run a js file inside the page once it has loaded, then log the result (dev smoke tests)

using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

// This exe is what a player double-clicks now that it sits at the package root, so its Properties
// page must not read "0.0.0.0 / no description": that is one more "unknown binary" trait for a
// security product to flag. The real version is still read from CHANGELOG.md at run time (title
// bar / updater); the file version is a stable placeholder.
[assembly: AssemblyTitle("MengHuan Toolbox")]
[assembly: AssemblyDescription("MengHuan CS toolbox shell (WebView2 host)")]
[assembly: AssemblyProduct("MengHuan Toolbox")]
[assembly: AssemblyCompany("MengHuan Toolbox")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace MengHuanToolbox
{
    internal static class Native
    {
        [DllImport("user32.dll")]
        public static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

        [DllImport("dwmapi.dll")]
        public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

        // Monitor dpi (120 = 125%). WinForms' own DeviceDpi reports 96 here even though Chromium
        // renders at 1.25, and this is the number the page's css viewport follows.
        [DllImport("user32.dll")]
        public static extern IntPtr MonitorFromWindow(IntPtr hwnd, int flags);

        [DllImport("shcore.dll")]
        public static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint dpiX, out uint dpiY);

        public const int MDT_EFFECTIVE_DPI = 0;
        public const int MONITOR_DEFAULTTONEAREST = 2;

        // ---- game window enumeration (the multi-open picker) --------------------

        public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hwnd);

        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hwnd);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowTextW(IntPtr hwnd, StringBuilder text, int max);

        [DllImport("user32.dll")]
        public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        public static string WindowTitle(IntPtr hwnd)
        {
            StringBuilder sb = new StringBuilder(1024);
            GetWindowTextW(hwnd, sb, 1024);
            return sb.ToString();
        }

        public const int WM_NCLBUTTONDOWN = 0xA1;
        public const int HTCAPTION = 2;
        // DWMWA_WINDOW_CORNER_PREFERENCE / DWMWCP_ROUND: Windows 11 rounds borderless windows.
        public const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        public const int DWMWCP_ROUND = 2;
    }

    internal static class Log
    {
        private static readonly object Gate = new object();

        // One log file per user, next to the WebView2 profile: a winexe has no console, so this is
        // the only way to see why the shell died on a player machine.
        public static void Write(string msg)
        {
            try
            {
                string dir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "MengHuanToolbox");
                Directory.CreateDirectory(dir);
                lock (Gate)
                {
                    File.AppendAllText(Path.Combine(dir, "shell.log"),
                        DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture) +
                        "  " + msg + Environment.NewLine, Encoding.UTF8);
                }
            }
            catch { }
        }
    }

    // Launch screen shown until the page is ready to paint. Starting WebView2 costs a few seconds
    // (its renderer process has to come up first), and a dark rectangle with one line of text looks
    // frozen; a gradient band sweeping along a dim track reads as "still loading" at a glance.
    // Own control instead of a Label so the band can be drawn and animated.
    internal sealed class SplashScreen : Control
    {
        private const int PhaseMax = 120;
        private const string SplashText = "\u6b63\u5728\u52a0\u8f7d\u754c\u9762\u2026";

        private static readonly Color BackTop = Color.FromArgb(0x1d, 0x22, 0x2c);
        private static readonly Color BackBottom = Color.FromArgb(0x12, 0x15, 0x1b);
        private static readonly Color TextColor = Color.FromArgb(0x9a, 0xa3, 0xb8);
        private static readonly Color TrackColor = Color.FromArgb(0x27, 0x2d, 0x39);
        private static readonly Color AccentColor = Color.FromArgb(0x8c, 0xa6, 0xff);

        private readonly System.Windows.Forms.Timer _timer;
        private readonly Font _font;
        private int _phase;

        public SplashScreen()
        {
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer |
                ControlStyles.UserPaint | ControlStyles.ResizeRedraw, true);
            BackColor = BackTop;
            _font = new Font("Microsoft YaHei UI", 11F, FontStyle.Regular);
            _timer = new System.Windows.Forms.Timer();
            _timer.Interval = 33;
            _timer.Tick += delegate(object s, EventArgs e)
            {
                _phase = (_phase + 2) % PhaseMax;
                // Only the middle strip (text + bar) changes; repainting the whole window 30 times
                // a second would burn a core for nothing.
                int cy = ClientSize.Height / 2;
                Invalidate(new Rectangle(0, cy - 90, ClientSize.Width, 160));
            };
            _timer.Start();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _timer.Stop();
                _timer.Dispose();
                _font.Dispose();
            }
            base.Dispose(disposing);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;

            float scale = g.DpiX / 96f;
            if (scale < 1f) { scale = 1f; }
            int cx = ClientSize.Width / 2;
            int cy = ClientSize.Height / 2;

            using (LinearGradientBrush bg = new LinearGradientBrush(ClientRectangle, BackTop, BackBottom,
                LinearGradientMode.Vertical))
            {
                g.FillRectangle(bg, ClientRectangle);
            }

            TextFormatFlags flags = TextFormatFlags.NoPadding | TextFormatFlags.SingleLine |
                TextFormatFlags.HorizontalCenter;
            Size textSize = TextRenderer.MeasureText(g, SplashText, _font, Size.Empty, flags);
            TextRenderer.DrawText(g, SplashText, _font,
                new Rectangle(0, cy - (int)(34 * scale), ClientSize.Width, textSize.Height),
                TextColor, flags);

            int barW = (int)(240 * scale);
            if (barW > ClientSize.Width - 80) { barW = ClientSize.Width - 80; }
            if (barW < 120) { barW = 120; }
            int barH = (int)(5 * scale);
            if (barH < 3) { barH = 3; }
            RectangleF track = new RectangleF(cx - barW / 2f, cy + 16 * scale, barW, barH);

            using (GraphicsPath path = Rounded(track))
            {
                using (SolidBrush tb = new SolidBrush(TrackColor)) { g.FillPath(tb, path); }

                // The highlight runs left to right, leaves the track, then starts over.
                float bandW = track.Width * 0.55f;
                float bx = track.X - bandW + (track.Width + bandW) * _phase / PhaseMax;
                RectangleF band = RectangleF.Inflate(new RectangleF(bx, track.Y, bandW, track.Height), 1f, 1f);
                GraphicsState state = g.Save();
                g.SetClip(path);
                using (LinearGradientBrush lb = new LinearGradientBrush(band, Color.Transparent,
                    Color.Transparent, LinearGradientMode.Horizontal))
                {
                    ColorBlend blend = new ColorBlend(3);
                    blend.Colors = new Color[]
                    {
                        Color.FromArgb(0, AccentColor),
                        Color.FromArgb(235, AccentColor),
                        Color.FromArgb(0, AccentColor)
                    };
                    blend.Positions = new float[] { 0f, 0.5f, 1f };
                    lb.InterpolationColors = blend;
                    g.FillRectangle(lb, band);
                }
                g.Restore(state);
            }
        }

        // A track this flat only needs its two ends rounded.
        private static GraphicsPath Rounded(RectangleF r)
        {
            GraphicsPath p = new GraphicsPath();
            float d = r.Height;
            p.AddArc(r.X, r.Y, d, d, 90f, 180f);
            p.AddArc(r.Right - d, r.Y, d, d, 270f, 180f);
            p.CloseFigure();
            return p;
        }
    }

    internal sealed class ShellForm : Form
    {
        private const string VirtualHost = "toolbox.local";
        private const int ResizeGrip = 6;

        private readonly string _root;
        private readonly string _uiDir;
        private readonly bool _dev;
        private readonly string _evalPath;
        private WebView2 _web;
        private SplashScreen _splash;
        private bool _uiShown;
        private string _version;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        // One click can queue several fs commands at once: Dispatch runs on the thread pool, so file
        // reads and writes go through this lock instead of racing on the same .tmp file.
        private static readonly object FileGate = new object();
        // pid -> script name for the long running loops this shell started. Only those pids may be
        // probed or killed, so a stale pid from the page can never take down an unrelated process.
        private static readonly object ProcGate = new object();
        private readonly Dictionary<int, string> _spawned = new Dictionary<int, string>();
        private readonly HttpClient _http;
        private bool _restoredbounds;
        private int _grip;

        // Set when the window could not start (no WebView2 runtime), so the launcher that started
        // this exe can fall back to the classic .hta instead of leaving the user with nothing.
        internal bool StartupFailed;

        public ShellForm(string root, bool dev, string evalPath)
        {
            _root = Path.GetFullPath(root);
            _uiDir = Path.Combine(_root, "ui");
            _dev = dev;
            _evalPath = string.IsNullOrEmpty(evalPath) ? null : Path.GetFullPath(evalPath);
            _version = ReadVersion();
            _http = CreateHttp();

            Text = "\u68a6\u5e7b\u5de5\u5177\u7bb1";
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.None;
            MinimumSize = new Size(560, 400);
            Size = new Size(980, 760);
            BackColor = Color.FromArgb(0x20, 0x23, 0x2a);
            KeyPreview = true;
            // The exe ships with the chest icon; a player who picked their own picture in the
            // appearance dialog gets that one instead (the file itself keeps the chest).
            ApplyLookIcon();
            LoadWindowBounds();

            // Splash first, page later. Launching WebView2 costs one to three seconds before the
            // page can paint anything (the renderer process has to start), and until then the
            // window used to be an empty dark rectangle - which reads as "the toolbox did not
            // start". A plain label answers the double-click at once; the moving gradient makes a
            // slow start look busy instead of frozen.
            _splash = new SplashScreen();
            _splash.Dock = DockStyle.Fill;
            Controls.Add(_splash);
            Log.Write("form-create ms=" + Program.Clock.ElapsedMilliseconds);
        }

        // The guide sites (3DM, ali213) answer with gzip when the client asks for it, and they
        // reject the TLS 1.0 handshake that older .NET builds still default to. Both are settled
        // here so the page always receives plain utf-8 text.
        private static HttpClient CreateHttp()
        {
            try { ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12; }
            catch { }
            HttpClientHandler handler = new HttpClientHandler();
            handler.AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate;
            HttpClient http = new HttpClient(handler);
            http.Timeout = TimeSpan.FromSeconds(20);
            return http;
        }

        // AggregateException's own message is the useless "one or more errors occurred", and the
        // page shows the text it gets: hand it the reason the request actually failed.
        private static Exception Innermost(Exception ex)
        {
            AggregateException agg = ex as AggregateException;
            if (agg != null && agg.InnerExceptions.Count > 0) { return Innermost(agg.InnerExceptions[0]); }
            while (ex.InnerException != null) { ex = ex.InnerException; }
            return ex;
        }

        private static string StateDir
        {
            get
            {
                return Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "MengHuanToolbox");
            }
        }

        private static string WindowStateFile
        {
            get { return Path.Combine(StateDir, "window.txt"); }
        }

        // The player's own window size wins over the default, as long as the saved rectangle still
        // lands on a monitor that exists now (unplugged second screen, resolution change).
        private void LoadWindowBounds()
        {
            try
            {
                if (!File.Exists(WindowStateFile)) { return; }
                string[] parts = File.ReadAllText(WindowStateFile).Trim().Split(',');
                if (parts.Length != 4) { return; }
                int[] v = new int[4];
                for (int i = 0; i < 4; i++)
                {
                    if (!int.TryParse(parts[i], NumberStyles.Integer, CultureInfo.InvariantCulture, out v[i])) { return; }
                }
                Rectangle r = new Rectangle(v[0], v[1], v[2], v[3]);
                if (r.Width < MinimumSize.Width || r.Height < MinimumSize.Height) { return; }
                bool visible = false;
                foreach (Screen s in Screen.AllScreens)
                {
                    if (s.WorkingArea.IntersectsWith(r)) { visible = true; break; }
                }
                if (!visible) { return; }
                StartPosition = FormStartPosition.Manual;
                Bounds = r;
                _restoredbounds = true;
            }
            catch { }
        }

        private void SaveWindowBounds()
        {
            try
            {
                Rectangle r = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
                if (r.Width <= 0 || r.Height <= 0) { return; }
                Directory.CreateDirectory(StateDir);
                File.WriteAllText(WindowStateFile, string.Format(CultureInfo.InvariantCulture,
                    "{0},{1},{2},{3}", r.X, r.Y, r.Width, r.Height));
            }
            catch { }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ClassStyle |= 0x20000; // CS_DROPSHADOW
                return cp;
            }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            Log.Write("form-closing");
            SaveWindowBounds();
            // A monitor loop sleeps between OCR passes and would never notice the page is gone, so it
            // is shut down with the window instead of being left behind to keep screenshotting.
            KillSpawnedLoops();
            // The LAN share only exists while the toolbox is open: closing the window stops it, so
            // nothing keeps listening on the network behind the player's back.
            ShareServer.Stop();
            base.OnFormClosing(e);
        }

        private void KillSpawnedLoops()
        {
            List<int> pids = new List<int>();
            lock (ProcGate)
            {
                foreach (KeyValuePair<int, string> kv in _spawned) { pids.Add(kv.Key); }
                _spawned.Clear();
            }
            for (int i = 0; i < pids.Count; i++)
            {
                try
                {
                    using (Process p = Process.GetProcessById(pids[i]))
                    {
                        if (!p.HasExited) { p.Kill(); }
                    }
                }
                catch { }
            }
            if (pids.Count > 0) { Log.Write("closing loops=" + pids.Count); }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            try
            {
                int pref = Native.DWMWCP_ROUND;
                Native.DwmSetWindowAttribute(Handle, Native.DWMWA_WINDOW_CORNER_PREFERENCE, ref pref, sizeof(int));
            }
            catch { }
            ScaleChrome();
        }

        // The default size is written for 96 dpi. On a 150% display a 980 device pixel window is only
        // 653 css pixels wide, and the page then looks zoomed in and cramped - so the default size,
        // the minimum size and the resize grip are all derived from the actual dpi.
        private void ScaleChrome()
        {
            int dpi = DeviceDpi;
            uint dpiX, dpiY;
            if (Native.GetDpiForMonitor(Native.MonitorFromWindow(Handle, Native.MONITOR_DEFAULTTONEAREST),
                    Native.MDT_EFFECTIVE_DPI, out dpiX, out dpiY) == 0 && dpiX > 0)
            {
                dpi = (int)dpiX;
            }
            if (dpi <= 0) { dpi = 96; }
            double f = dpi / 96.0;
            Log.Write("scale dpi=" + dpi + " deviceDpi=" + DeviceDpi + " restored=" + _restoredbounds +
                " size=" + Size.Width + "x" + Size.Height);
            _grip = Math.Max(4, (int)Math.Round(ResizeGrip * f));
            MinimumSize = new Size(
                Math.Max(320, (int)Math.Round(560 * f)),
                Math.Max(240, (int)Math.Round(400 * f)));
            if (_restoredbounds) { return; }
            Size = new Size((int)Math.Round(980 * f), (int)Math.Round(760 * f));
            Rectangle work = Screen.FromControl(this).WorkingArea;
            Location = new Point(
                work.Left + Math.Max(0, (work.Width - Width) / 2),
                work.Top + Math.Max(0, (work.Height - Height) / 2));
        }

        // Borderless window: report the window edges as standard resize handles so the user can drag
        // any edge, and let the rest of the client area receive normal mouse input.
        protected override void WndProc(ref Message m)
        {
            const int WM_NCHITTEST = 0x84;
            // A maximized window has no edges to drag: report the default hit so the user cannot
            // resize it out of the taskbar.
            if (m.Msg == WM_NCHITTEST && WindowState == FormWindowState.Normal)
            {
                Point p = PointToClient(new Point(m.LParam.ToInt32() & 0xFFFF, (m.LParam.ToInt32() >> 16) & 0xFFFF));
                bool left = p.X <= _grip;
                bool right = p.X >= ClientSize.Width - _grip;
                bool top = p.Y <= _grip;
                bool bottom = p.Y >= ClientSize.Height - _grip;
                if (top && left) { m.Result = (IntPtr)13; return; }      // HTTOPLEFT
                if (top && right) { m.Result = (IntPtr)14; return; }     // HTTOPRIGHT
                if (bottom && left) { m.Result = (IntPtr)16; return; }   // HTBOTTOMLEFT
                if (bottom && right) { m.Result = (IntPtr)17; return; }  // HTBOTTOMRIGHT
                if (left) { m.Result = (IntPtr)10; return; }             // HTLEFT
                if (right) { m.Result = (IntPtr)11; return; }            // HTRIGHT
                if (top) { m.Result = (IntPtr)12; return; }              // HTTOP
                if (bottom) { m.Result = (IntPtr)15; return; }           // HTBOTTOM
            }
            base.WndProc(ref m);
        }

        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            Log.Write("form-load ui=" + _uiDir);
            if (!Directory.Exists(_uiDir))
            {
                MessageBox.Show("Missing ui folder next to the exe:\r\n" + _uiDir, "Toolbox",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                Close();
            }
        }

        // WebView2 is only touched once the window is on screen: the splash answers the click at
        // once, and the renderer start-up that used to leave an empty window happens behind it.
        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            Log.Write("form-shown ms=" + Program.Clock.ElapsedMilliseconds);
            if (!Directory.Exists(_uiDir)) { return; }
            InitWebView();
        }

        private async void InitWebView()
        {
            _web = new WebView2();
            _web.Dock = DockStyle.Fill;
            // Same colour as the page base: no white flash between creation and first paint.
            _web.DefaultBackgroundColor = Color.FromArgb(0x16, 0x19, 0x1f);
            // Hidden until the page has booted (ShowUi): a half built page looks worse than the
            // splash that is on screen right now.
            _web.Visible = false;
            Controls.Add(_web);
            // WebView2's own surface is opaque and can sit above a sibling label; keep the splash
            // in front until the page is ready.
            if (_splash != null) { _splash.BringToFront(); }
            try
            {
                // Program.Main started this before the window existed, so most of it is already
                // done; the fallback covers a start that could not be kicked off there.
                Task<CoreWebView2Environment> pending = Program.EnvTask;
                CoreWebView2Environment env = pending != null
                    ? await pending
                    : await CoreWebView2Environment.CreateAsync(null, Program.ProfileDir, null);
                Log.Write("webview-env ms=" + Program.Clock.ElapsedMilliseconds);
                await _web.EnsureCoreWebView2Async(env);
                Log.Write("webview-core ms=" + Program.Clock.ElapsedMilliseconds);
                if (!_uiShown && _splash != null) { _splash.BringToFront(); }
            }
            catch (Exception ex)
            {
                Log.Write("webview-init-fail: " + ex);
                // The classic .hta needs no WebView2, so offer it first: a player without the
                // runtime still gets a working toolbox instead of just a download link.
                DialogResult r = MessageBox.Show(
                    "\u672c\u5de5\u5177\u7bb1\u9700\u8981 Microsoft Edge WebView2 \u8fd0\u884c\u65f6\uff0c" +
                    "\u8fd9\u53f0\u673a\u5668\u4e0a\u6ca1\u627e\u5230\u3002\r\n\r\n" +
                    "\u73b0\u5728\u6539\u7528\u7ecf\u5178\u7248\u754c\u9762\u6253\u5f00\u5417\uff1f\uff08\u529f\u80fd\u4e00\u6837\u90fd\u5728\uff09\r\n" +
                    "\u60f3\u5148\u88c5\u8fd0\u884c\u65f6\u7684\u8bdd\u70b9\u300c\u5426\u300d\uff0c\u4f1a\u6253\u5f00\u4e0b\u8f7d\u9875\u3002",
                    "\u7f3a\u5c11 WebView2 \u8fd0\u884c\u65f6",
                    MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
                StartupFailed = true;
                if (r == DialogResult.Yes)
                {
                    try { OpenClassic(); } catch (Exception openEx) { Log.Write("classic-fail: " + openEx.Message); }
                }
                else
                {
                    try { Process.Start("https://go.microsoft.com/fwlink/p/?LinkId=2124703"); } catch { }
                }
                Close();
                return;
            }

            CoreWebView2 core = _web.CoreWebView2;
            core.Settings.AreDefaultContextMenusEnabled = _dev;
            core.Settings.AreDevToolsEnabled = _dev;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = _dev;
            core.SetVirtualHostNameToFolderMapping(VirtualHost, _uiDir, CoreWebView2HostResourceAccessKind.DenyCors);
            // app\data holds the player's background picture. The page itself lives under ui\, so
            // without this second mapping a css url() could not reach it (file:// pages may not read
            // across folders from a https origin).
            try
            {
                core.SetVirtualHostNameToFolderMapping(Look.DataHost, Look.EnsureDataDir(_root),
                    CoreWebView2HostResourceAccessKind.DenyCors);
            }
            catch (Exception ex) { Log.Write("data-host-fail: " + ex.Message); }
            core.WebMessageReceived += OnWebMessage;
            // The page reports a finished boot with app.info (see Dispatch); the DOM event covers a
            // page whose script broke, and NavigationCompleted the rest. First one wins.
            core.DOMContentLoaded += delegate(object s, CoreWebView2DOMContentLoadedEventArgs ev) { ShowUi("dcl"); };
            core.NavigationCompleted += delegate(object s, CoreWebView2NavigationCompletedEventArgs ev)
            {
                Log.Write("navigated ok=" + ev.IsSuccess + " status=" + ev.HttpStatusCode +
                    " ms=" + Program.Clock.ElapsedMilliseconds);
                ShowUi("navigated");
                if (ev.IsSuccess && _evalPath != null) { RunDevEval(); }
            };
            core.ProcessFailed += delegate(object s, CoreWebView2ProcessFailedEventArgs ev)
            {
                Log.Write("process-failed: " + ev.ProcessFailedKind + " " + ev.Reason);
            };
            try
            {
                core.Navigate("https://" + VirtualHost + "/index.html");
            }
            catch (Exception ex)
            {
                Log.Write("navigate-fail: " + ex);
            }
        }

        // Takes the splash away and lets the page show. Called from the page's boot() (app.info),
        // from its DOM being ready and from the end of the navigation - whichever comes first, the
        // later calls are no-ops.
        private void ShowUi(string why)
        {
            if (_uiShown) { return; }
            _uiShown = true;
            Log.Write("ui-shown " + why + " ms=" + Program.Clock.ElapsedMilliseconds);
            try
            {
                if (_web != null) { _web.Visible = true; _web.BringToFront(); }
                if (_splash != null) { Controls.Remove(_splash); _splash.Dispose(); _splash = null; }
            }
            catch { }
        }

        // Bridge commands run on the thread pool; the controls may only be touched on the UI thread.
        private void ShowUiAsync(string why)
        {
            try { BeginInvoke((Action)delegate { ShowUi(why); }); }
            catch { }
        }

        // Dev only: drive the page from the outside without touching the mouse. The page's own
        // return value lands in the log, so a smoke test can assert on it.
        private async void RunDevEval()
        {
            try
            {
                if (!File.Exists(_evalPath)) { Log.Write("eval-missing: " + _evalPath); return; }
                // The page kicks off its own app.info round trip in boot(); give it a moment so a
                // smoke test sees the same state a player would.
                await Task.Delay(700);
                string js = File.ReadAllText(_evalPath, Encoding.UTF8);
                string result = await _web.CoreWebView2.ExecuteScriptAsync(js);
                Log.Write("eval " + Path.GetFileName(_evalPath) + " -> " + result);
            }
            catch (Exception ex)
            {
                Log.Write("eval-fail: " + ex.Message);
            }
        }

        private void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            string raw = e.WebMessageAsJson;
            Dictionary<string, object> msg;
            try { msg = _json.Deserialize<Dictionary<string, object>>(raw); }
            catch { return; }
            if (msg == null) { return; }

            object idObj;
            msg.TryGetValue("id", out idObj);
            string id = idObj == null ? "" : Convert.ToString(idObj, CultureInfo.InvariantCulture);
            string cmd = GetString(msg, "cmd");
            Dictionary<string, object> args = null;
            object a;
            if (msg.TryGetValue("args", out a)) { args = a as Dictionary<string, object>; }

            Task.Factory.StartNew(delegate
            {
                Dictionary<string, object> reply = new Dictionary<string, object>();
                reply["id"] = id;
                try
                {
                    reply["ok"] = true;
                    reply["data"] = Dispatch(cmd, args);
                }
                catch (Exception ex)
                {
                    Exception reason = Innermost(ex);
                    reply["ok"] = false;
                    reply["error"] = reason.Message;
                    Log.Write("cmd-fail " + cmd + ": " + reason.GetType().Name + " " + reason.Message);
                }
                string outJson = _json.Serialize(reply);
                try { BeginInvoke((Action)delegate { Post(outJson); }); }
                catch { }
            });
        }

        private void Post(string json)
        {
            try { if (_web != null && _web.CoreWebView2 != null) { _web.CoreWebView2.PostWebMessageAsJson(json); } }
            catch { }
        }

        private object Dispatch(string cmd, Dictionary<string, object> args)
        {
            switch (cmd)
            {
                case "app.info":
                    // boot() ends with this call, so the page on screen is the finished one.
                    ShowUiAsync("app.info");
                    return AppInfo();
                case "fs.read":
                    return ReadText(Arg(args, "path"));
                case "fs.write":
                    WriteText(Arg(args, "path"), Arg(args, "text"));
                    return null;
                case "fs.exists":
                    return File.Exists(ResolvePath(Arg(args, "path")));
                case "fs.delete":
                    DeleteFile(Arg(args, "path"));
                    return null;
                case "ps.run":
                    return RunPowerShell(args);
                case "task.run":
                    return RunTask(args);
                case "ps.spawn":
                    return SpawnPowerShell(args);
                case "ps.alive":
                    return ProcessAlive(args);
                case "ps.kill":
                    return KillProcess(args);
                case "win.list":
                    return ListGameWindows(args);
                case "http.get":
                    return HttpGet(Arg(args, "url"), ArgInt(args, "timeoutMs", 15000), args);
                case "clip.text":
                    SetClipboardText(Arg(args, "text"));
                    return null;
                case "clip.image":
                    SetClipboardImage(Arg(args, "path"));
                    return null;
                case "win.drag":
                    BeginInvoke((Action)StartDrag);
                    return null;
                case "win.resize":
                    // The page draws its own 5px edge strips (the WebView2 child swallows the
                    // window's hit test in the middle of the window), so the drag starts here.
                    int resizeHit = ArgInt(args, "hit", 0);
                    if (resizeHit < 10 || resizeHit > 17) { throw new ArgumentException("bad hit: " + resizeHit); }
                    BeginInvoke((Action)delegate { StartResize(resizeHit); });
                    return null;
                case "win.minimize":
                    BeginInvoke((Action)delegate { WindowState = FormWindowState.Minimized; });
                    return null;
                case "win.max":
                    return ToggleMaximize();
                case "win.state":
                    return WindowStateInfo();
                case "win.close":
                    BeginInvoke((Action)Close);
                    return null;
                case "win.fit":
                    int fitW = ArgInt(args, "width", 0);
                    int fitH = ArgInt(args, "height", 0);
                    Log.Write("win.fit " + fitW + "x" + fitH);
                    BeginInvoke((Action)delegate { FitToContent(fitW, fitH); });
                    return null;
                case "shell.open":
                    Process.Start(Arg(args, "target"));
                    return null;
                case "app.classic":
                    return OpenClassic();
                case "look.get":
                    return Look.State(_root);
                case "look.pick":
                    return LookPick(Arg(args, "what"));
                case "look.clear":
                    return LookClear(Arg(args, "what"));
                case "look.reset":
                    return LookReset();
                case "look.shortcut":
                    return Look.MakeShortcut(_root);
                case "share.start":
                    return ShareServer.Start(_root);
                case "share.stop":
                    return ShareServer.Stop();
                case "share.state":
                    return ShareServer.State();
                default:
                    throw new InvalidOperationException("unknown command: " + cmd);
            }
        }

        // The page reaches the same in-process tasks the "--run" command line uses, so the new
        // interface never has to start powershell.exe for these.
        private object RunTask(Dictionary<string, object> args)
        {
            string task = Arg(args, "task");
            if (task == "") { throw new ArgumentException("task is empty"); }
            Dictionary<string, string> opt = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (args != null)
            {
                foreach (KeyValuePair<string, object> kv in args)
                {
                    if (kv.Key == "task") { continue; }
                    opt[kv.Key] = Convert.ToString(kv.Value, CultureInfo.InvariantCulture);
                }
            }
            if (!opt.ContainsKey("root") || opt["root"] == "") { opt["root"] = _root; }
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["exit"] = Tasks.Execute(task, opt);
            return reply;
        }

        private Dictionary<string, object> AppInfo()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["version"] = _version;
            d["root"] = _root;
            d["dataDir"] = Path.Combine(_root, "app", "data");
            d["dev"] = _dev;
            return d;
        }

        // ---- helpers ----------------------------------------------------------------

        private static string GetString(Dictionary<string, object> dict, string key)
        {
            object v;
            if (dict == null || !dict.TryGetValue(key, out v) || v == null) { return ""; }
            return Convert.ToString(v, CultureInfo.InvariantCulture);
        }

        private static string Arg(Dictionary<string, object> args, string key)
        {
            return GetString(args, key);
        }

        private static int ArgInt(Dictionary<string, object> args, string key, int fallback)
        {
            string s = GetString(args, key);
            int n;
            if (int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out n)) { return n; }
            return fallback;
        }

        // Pages pass booleans as "true" / "1"; everything else counts as false.
        private static bool ArgFlag(Dictionary<string, object> args, string key)
        {
            string s = GetString(args, key).Trim().ToLowerInvariant();
            return s == "true" || s == "1" || s == "yes";
        }

        // Every page path is relative to the toolbox folder and may not escape it.
        private string ResolvePath(string rel)
        {
            if (string.IsNullOrEmpty(rel)) { throw new ArgumentException("path is empty"); }
            string full = Path.GetFullPath(Path.Combine(_root, rel.Replace('/', '\\')));
            string rootWithSep = _root.TrimEnd('\\') + "\\";
            if (!full.StartsWith(rootWithSep, StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(full, _root, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("path escapes the toolbox folder: " + rel);
            }
            return full;
        }

        private string ReadText(string rel)
        {
            string p = ResolvePath(rel);
            lock (FileGate)
            {
                if (!File.Exists(p)) { return null; }
                using (StreamReader sr = new StreamReader(p, Encoding.UTF8, true))
                {
                    return sr.ReadToEnd();
                }
            }
        }

        private void WriteText(string rel, string text)
        {
            string p = ResolvePath(rel);
            string dir = Path.GetDirectoryName(p);
            lock (FileGate)
            {
                if (!string.IsNullOrEmpty(dir)) { Directory.CreateDirectory(dir); }
                // Whole-file replace through a temp copy, so a half written file is never read back.
                string tmp = p + ".tmp";
                using (StreamWriter sw = new StreamWriter(tmp, false, new UTF8Encoding(false)))
                {
                    sw.Write(text);
                }
                if (File.Exists(p)) { File.Delete(p); }
                File.Move(tmp, p);
            }
        }

        // Builds the hidden powershell.exe argument line shared by ps.run and ps.spawn.
        private string ScriptCommandLine(string scriptPath, Dictionary<string, object> args)
        {
            StringBuilder cmd = new StringBuilder();
            cmd.Append("-NoProfile -NonInteractive -ExecutionPolicy Bypass");
            // The region picker hosts WinForms drag handling, which needs an STA thread.
            // -STA has to sit before -File, otherwise PowerShell hands it to the script as text.
            if (ArgFlag(args, "sta")) { cmd.Append(" -STA"); }
            cmd.Append(" -WindowStyle Hidden -File \"");
            cmd.Append(scriptPath);
            cmd.Append('"');
            // JavaScriptSerializer can hand arrays back as object[] or as ArrayList depending on how
            // it was deserialized, so accept any non-string list instead of one concrete type: an
            // object[] test silently dropped every argument (the script ran with its defaults).
            object rawArgs;
            if (args != null && args.TryGetValue("args", out rawArgs) && rawArgs != null && !(rawArgs is string))
            {
                IEnumerable items = rawArgs as IEnumerable;
                if (items != null)
                {
                    foreach (object o in items)
                    {
                        cmd.Append(' ');
                        cmd.Append(Quote(Convert.ToString(o, CultureInfo.InvariantCulture)));
                    }
                }
            }
            return cmd.ToString();
        }

        private Dictionary<string, object> RunPowerShell(Dictionary<string, object> args)
        {
            string script = Arg(args, "script");
            string scriptPath = ResolvePath(script);
            if (!File.Exists(scriptPath)) { throw new FileNotFoundException("script not found: " + script); }

            ProcessStartInfo psi = new ProcessStartInfo("powershell.exe", ScriptCommandLine(scriptPath, args));
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.WorkingDirectory = _root;

            string stdout = "";
            string stderr = "";
            int code = -1;
            using (Process p = Process.Start(psi))
            {
                stdout = p.StandardOutput.ReadToEnd();
                stderr = p.StandardError.ReadToEnd();
                if (!p.WaitForExit(ArgInt(args, "timeoutMs", 120000)))
                {
                    try { p.Kill(); } catch { }
                    throw new TimeoutException("script timed out: " + script);
                }
                code = p.ExitCode;
            }
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["code"] = code;
            r["stdout"] = stdout;
            r["stderr"] = stderr;
            return r;
        }

        // A stop file is what ends a monitor loop; the page has to remove it again before the next
        // start, otherwise the fresh loop would quit on its first tick.
        private void DeleteFile(string rel)
        {
            string p = ResolvePath(rel);
            lock (FileGate)
            {
                if (File.Exists(p)) { File.Delete(p); }
            }
        }

        private Dictionary<string, object> SpawnPowerShell(Dictionary<string, object> args)
        {
            string script = Arg(args, "script");
            string scriptPath = ResolvePath(script);
            if (!File.Exists(scriptPath)) { throw new FileNotFoundException("script not found: " + script); }

            ProcessStartInfo psi = new ProcessStartInfo("powershell.exe", ScriptCommandLine(scriptPath, args));
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            // No redirection on purpose: a loop that prints nothing must not be able to block on a
            // full pipe nobody drains.
            psi.RedirectStandardOutput = false;
            psi.RedirectStandardError = false;
            psi.WorkingDirectory = _root;

            int pid;
            using (Process p = Process.Start(psi))
            {
                pid = p.Id;
            }
            lock (ProcGate) { _spawned[pid] = Path.GetFileName(scriptPath); }
            Log.Write("ps.spawn " + pid + " " + script);
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["pid"] = pid;
            return r;
        }

        // A pid counts as alive only while it is still the process this shell started and the script
        // name still matches, so a recycled pid can never pass for the running loop.
        private bool OwnSpawnAlive(int pid, string scriptName)
        {
            if (pid <= 0) { return false; }
            lock (ProcGate)
            {
                string known;
                if (!_spawned.TryGetValue(pid, out known)) { return false; }
                if (!string.IsNullOrEmpty(scriptName) &&
                    !string.Equals(known, Path.GetFileName(scriptName), StringComparison.OrdinalIgnoreCase))
                {
                    return false;
                }
            }
            try
            {
                using (Process p = Process.GetProcessById(pid)) { return !p.HasExited; }
            }
            catch { return false; }
        }

        private Dictionary<string, object> ProcessAlive(Dictionary<string, object> args)
        {
            int pid = ArgInt(args, "pid", 0);
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["pid"] = pid;
            r["alive"] = OwnSpawnAlive(pid, Arg(args, "script"));
            return r;
        }

        // Last resort stop: the page writes the stop file first and only calls this when the loop is
        // still running seconds later.
        private Dictionary<string, object> KillProcess(Dictionary<string, object> args)
        {
            int pid = ArgInt(args, "pid", 0);
            bool killed = false;
            if (OwnSpawnAlive(pid, Arg(args, "script")))
            {
                try
                {
                    using (Process p = Process.GetProcessById(pid))
                    {
                        if (!p.HasExited) { p.Kill(); killed = true; }
                    }
                }
                catch { }
            }
            lock (ProcGate) { _spawned.Remove(pid); }
            Log.Write("ps.kill " + pid + " " + (killed ? "ok" : "skip"));
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["pid"] = pid;
            r["killed"] = killed;
            return r;
        }

        private static readonly string[] BrowserProcesses = new string[]
        {
            "msedge", "chrome", "firefox", "iexplore", "opera", "brave", "vivaldi",
            "360se", "360chrome", "360se6", "qqbrowser", "sogouexplorer", "maxthon",
            "ucbrowser", "msedgewebview2", "applicationframehost"
        };

        // Browsers often carry the game name in their titles (searching guides), so they never count
        // as a game client.
        private static bool IsBrowserProcess(string name)
        {
            if (string.IsNullOrEmpty(name)) { return false; }
            string n = name.ToLowerInvariant();
            for (int i = 0; i < BrowserProcesses.Length; i++)
            {
                if (n == BrowserProcesses[i]) { return true; }
            }
            return false;
        }

        private sealed class WindowRow
        {
            public int Top;
            public int Left;
            public long Handle;
            public int Pid;
            public string Title;
            public string Label;
            public string Key;
            public string Size;
            public bool Min;
        }

        // The multi-open picker: every visible client window, in desktop order (top-left first) so
        // the list reads like the windows tiled on screen. The character id sits in brackets
        // ('... - name[12345]') and is what can be pinned; a client that prints no id can still be
        // watched but not pinned.
        private Dictionary<string, object> ListGameWindows(Dictionary<string, object> args)
        {
            string brand = Arg(args, "brand");
            if (string.IsNullOrEmpty(brand)) { brand = "\u68a6\u5e7b\u897f\u6e38"; }
            string exclude = Arg(args, "exclude");
            if (string.IsNullOrEmpty(exclude)) { exclude = "\u804a\u5929\u7a97\u53e3"; }

            List<WindowRow> rows = new List<WindowRow>();
            Native.EnumWindows(delegate(IntPtr h, IntPtr l)
            {
                if (!Native.IsWindowVisible(h)) { return true; }
                string title = Native.WindowTitle(h);
                if (title.Length == 0) { return true; }
                if (exclude.Length > 0 && title.IndexOf(exclude, StringComparison.Ordinal) >= 0) { return true; }
                if (brand.Length > 0 && title.IndexOf(brand, StringComparison.Ordinal) < 0) { return true; }
                uint pid;
                Native.GetWindowThreadProcessId(h, out pid);
                string proc = "";
                try { proc = Process.GetProcessById((int)pid).ProcessName; } catch { }
                if (IsBrowserProcess(proc)) { return true; }
                Native.RECT rect;
                if (!Native.GetWindowRect(h, out rect)) { return true; }
                int w = rect.Right - rect.Left;
                int hh = rect.Bottom - rect.Top;
                bool min = Native.IsIconic(h);
                if (!min && (w < 320 || hh < 240)) { return true; }
                WindowRow row = new WindowRow();
                row.Top = rect.Top;
                row.Left = rect.Left;
                row.Handle = h.ToInt64();
                row.Pid = (int)pid;
                row.Title = title;
                row.Min = min;
                row.Size = w + "x" + hh;
                Match idm = Regex.Match(title, "\\[(\\d{3,})\\]");
                Match lm = Regex.Match(title, "-\\s*([^-\\[]+?)\\s*\\[(\\d{3,})\\]");
                row.Key = idm.Success ? idm.Groups[1].Value : "";
                row.Label = lm.Success ? lm.Groups[1].Value + "[" + lm.Groups[2].Value + "]" : title;
                rows.Add(row);
                return true;
            }, IntPtr.Zero);
            rows.Sort(delegate(WindowRow a, WindowRow b)
            {
                int c = a.Top.CompareTo(b.Top);
                if (c != 0) { return c; }
                return a.Left.CompareTo(b.Left);
            });

            List<Dictionary<string, object>> list = new List<Dictionary<string, object>>();
            for (int i = 0; i < rows.Count; i++)
            {
                Dictionary<string, object> item = new Dictionary<string, object>();
                item["key"] = rows[i].Key;
                item["label"] = rows[i].Label;
                item["title"] = rows[i].Title;
                item["size"] = rows[i].Size;
                item["min"] = rows[i].Min;
                item["pid"] = rows[i].Pid;
                item["handle"] = rows[i].Handle;
                list.Add(item);
            }
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["count"] = list.Count;
            r["list"] = list;
            return r;
        }

        private static string Quote(string s)
        {
            if (s == null) { return "\"\""; }
            return "\"" + s.Replace("\"", "\\\"") + "\"";
        }

        private string HttpGet(string url, int timeoutMs, Dictionary<string, object> args)
        {
            if (string.IsNullOrEmpty(url)) { throw new ArgumentException("url is empty"); }
            using (CancellationTokenSource cts = new CancellationTokenSource(timeoutMs))
            {
                HttpRequestMessage req = new HttpRequestMessage(HttpMethod.Get, url);
                // The announcement list sits behind a CDN: without a browser user agent and
                // Cache-Control: no-cache it can hand back a list from hours ago, so the page is
                // allowed to pass its own request headers.
                object rawHeaders;
                if (args != null && args.TryGetValue("headers", out rawHeaders) && rawHeaders != null && !(rawHeaders is string))
                {
                    Dictionary<string, object> headers = rawHeaders as Dictionary<string, object>;
                    if (headers != null)
                    {
                        foreach (KeyValuePair<string, object> kv in headers)
                        {
                            if (string.IsNullOrEmpty(kv.Key) || kv.Value == null) { continue; }
                            req.Headers.TryAddWithoutValidation(kv.Key, Convert.ToString(kv.Value, CultureInfo.InvariantCulture));
                        }
                    }
                }
                Task<HttpResponseMessage> t = _http.SendAsync(req, cts.Token);
                t.Wait();
                using (HttpResponseMessage resp = t.Result)
                {
                    resp.EnsureSuccessStatusCode();
                    Task<byte[]> b = resp.Content.ReadAsByteArrayAsync();
                    b.Wait();
                    // Decode as UTF-8: the pan/announcement pages carry Chinese names and promise no charset.
                    return Encoding.UTF8.GetString(b.Result);
                }
            }
        }

        private void SetClipboardText(string text)
        {
            if (string.IsNullOrEmpty(text)) { return; }
            Invoke((Action)delegate { Clipboard.SetText(text); });
        }

        private void SetClipboardImage(string rel)
        {
            string p = ResolvePath(rel);
            using (Image img = Image.FromFile(p))
            {
                Invoke((Action)delegate { Clipboard.SetImage(img); });
            }
        }

        // The classic .hta still owns the modules this page has not taken over yet (OCR and the
        // coordinate monitor), so the new UI keeps a door to it.
        private bool OpenClassic()
        {
            string appDir = Path.Combine(_root, "app");
            if (!Directory.Exists(appDir)) { return false; }
            string best = null;
            long bestSize = -1;
            string[] found = Directory.GetFiles(appDir, "*.hta");
            for (int i = 0; i < found.Length; i++)
            {
                long len = new FileInfo(found[i]).Length;
                if (len > bestSize) { bestSize = len; best = found[i]; }
            }
            if (best == null) { return false; }
            ProcessStartInfo psi = new ProcessStartInfo(
                Path.Combine(Environment.SystemDirectory, "mshta.exe"), "\"" + best + "\"");
            psi.UseShellExecute = true;
            psi.WorkingDirectory = appDir;
            Process.Start(psi);
            Log.Write("app.classic " + best);
            return true;
        }

        // ---- appearance: own background / window icon -------------------------------

        // UI thread only: Form.Icon talks to the window handle.
        private void ApplyLookIcon()
        {
            string custom = null;
            try { custom = Look.IconPath(_root); } catch { }
            try
            {
                if (custom != null) { Icon = new Icon(custom, 32, 32); }
                else { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); }
            }
            catch (Exception ex) { Log.Write("look-icon-fail: " + ex.Message); }
        }

        private void ApplyLookIconAsync()
        {
            try { Invoke((Action)ApplyLookIcon); } catch { }
        }

        // Dispatch runs on the thread pool and OpenFileDialog needs the UI thread. Closing the
        // dialog without picking anything is not an error: the bridge simply answers null.
        private string AskLookFile(string title, string filter)
        {
            string chosen = null;
            Invoke((Action)delegate
            {
                using (OpenFileDialog dlg = new OpenFileDialog())
                {
                    dlg.Title = title;
                    dlg.Filter = filter;
                    dlg.CheckFileExists = true;
                    dlg.Multiselect = false;
                    if (dlg.ShowDialog(this) == DialogResult.OK) { chosen = dlg.FileName; }
                }
            });
            return chosen;
        }

        private object LookPick(string what)
        {
            if (what == "icon")
            {
                string f = AskLookFile("\u9009\u62e9\u7a97\u53e3\u56fe\u6807", Look.IconFilter);
                if (f == null) { return null; }
                Dictionary<string, object> state = Look.PickIcon(_root, f);
                ApplyLookIconAsync();
                return state;
            }
            if (what == "bg")
            {
                string f = AskLookFile("\u9009\u62e9\u80cc\u666f\u56fe\u7247", Look.BackgroundFilter);
                return f == null ? null : Look.PickBackground(_root, f);
            }
            throw new ArgumentException("bad look target: " + what);
        }

        private object LookClear(string what)
        {
            if (what == "icon")
            {
                Dictionary<string, object> state = Look.ClearIcon(_root);
                ApplyLookIconAsync();
                return state;
            }
            if (what == "bg") { return Look.ClearBackground(_root); }
            throw new ArgumentException("bad look target: " + what);
        }

        // "Restore defaults" on the appearance modal: picture + icon in one step.
        private object LookReset()
        {
            Dictionary<string, object> state = Look.Reset(_root);
            ApplyLookIconAsync();
            return state;
        }

        private void StartDrag()
        {
            Native.ReleaseCapture();
            Native.SendMessage(Handle, Native.WM_NCLBUTTONDOWN, (IntPtr)Native.HTCAPTION, IntPtr.Zero);
        }

        // Same trick as StartDrag, but with one of the eight resize borders (HTLEFT = 10 ...
        // HTBOTTOMRIGHT = 17), so the system runs its own modal resize loop.
        private void StartResize(int hit)
        {
            if (WindowState != FormWindowState.Normal) { return; }
            Native.ReleaseCapture();
            Native.SendMessage(Handle, Native.WM_NCLBUTTONDOWN, (IntPtr)hit, IntPtr.Zero);
            Log.Write("win.resize " + hit + " -> " + Size.Width + "x" + Size.Height);
        }

        // The page loses its mouseup when the system takes over the drag, so after a native
        // maximize / restore it re-reads the state here and repaints its caption buttons.
        private Dictionary<string, object> WindowStateInfo()
        {
            bool max = false;
            int w = 0;
            int h = 0;
            Invoke((Action)delegate
            {
                max = WindowState == FormWindowState.Maximized;
                w = ClientSize.Width;
                h = ClientSize.Height;
            });
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["max"] = max;
            d["w"] = w;
            d["h"] = h;
            return d;
        }

        // The page owns the title bar, so maximize / restore comes through the bridge and the new
        // state goes back to the page (it swaps the button glyph). A borderless window would
        // otherwise cover the taskbar, hence the per-monitor MaximizedBounds.
        private bool ToggleMaximize()
        {
            bool maximized = false;
            Invoke((Action)delegate
            {
                if (WindowState == FormWindowState.Maximized)
                {
                    WindowState = FormWindowState.Normal;
                }
                else
                {
                    MaximizedBounds = Screen.FromControl(this).WorkingArea;
                    WindowState = FormWindowState.Maximized;
                }
                maximized = WindowState == FormWindowState.Maximized;
            });
            Log.Write("win.max " + maximized);
            return maximized;
        }

        // The page owns the layout, so it reports its own natural size. Width stays where the user
        // put it unless the page asks for one; height is clamped to the work area.
        private void FitToContent(int width, int height)
        {
            if (height <= 0 && width <= 0) { return; }
            Rectangle work = Screen.FromControl(this).WorkingArea;
            int w = width > 0 ? Math.Min(width, work.Width) : Width;
            int h = height > 0 ? Math.Min(height, work.Height) : Height;
            if (h < MinimumSize.Height) { h = MinimumSize.Height; }
            Size s = new Size(w, h);
            if (s != Size)
            {
                // Keep the top edge still: growing downward is what a content-fitted window should do.
                Location = new Point(Left, Top);
                Size = s;
            }
        }

        private string ReadVersion()
        {
            try
            {
                string cl = Path.Combine(_root, "CHANGELOG.md");
                if (!File.Exists(cl)) { return "0.0.0"; }
                foreach (string line in File.ReadAllLines(cl, Encoding.UTF8))
                {
                    string t = line.TrimStart();
                    if (!t.StartsWith("## ")) { continue; }
                    string v = t.Substring(3).Trim().Split(' ')[0];
                    Version parsed;
                    if (Version.TryParse(v, out parsed)) { return v; }
                }
            }
            catch { }
            return "0.0.0";
        }
    }

    internal static class Program
    {
        // Startup timing: the launch path writes a few "... ms=<since main>" lines to shell.log so
        // the 3-4 second wait before the window answers can be split into its parts.
        internal static readonly Stopwatch Clock = new Stopwatch();

        // One WebView2 profile per user rather than per toolbox copy, so several unpacked versions
        // share one cached renderer.
        internal static readonly string ProfileDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "MengHuanToolbox", "WebView2");

        // Created before the window exists so WebView2's start-up overlaps the form's own creation.
        internal static Task<CoreWebView2Environment> EnvTask;

        [STAThread]
        private static void Main(string[] args)
        {
            Clock.Start();
            // Headless task mode ("--run env|upd|notify"): the same code the page calls through the
            // task.run bridge, used by the classic .hta and by the offline tests. No window, no mutex.
            if (Tasks.WantsRun(args)) { Environment.Exit(Tasks.Run(args)); }
            CleanOldBinaries();
            string root = ResolveRoot(AppDomain.CurrentDomain.BaseDirectory);
            bool dev = false;
            bool multi = false;
            string evalPath = null;
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--root" && i + 1 < args.Length) { root = args[++i]; }
                else if (args[i] == "--dev") { dev = true; }
                else if (args[i] == "--multi") { multi = true; }
                else if (args[i] == "--eval" && i + 1 < args.Length) { evalPath = args[++i]; }
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.ThreadException += delegate(object s, ThreadExceptionEventArgs e)
            {
                Log.Write("ui-exception: " + e.Exception);
            };
            AppDomain.CurrentDomain.UnhandledException += delegate(object s, UnhandledExceptionEventArgs e)
            {
                Log.Write("fatal: " + e.ExceptionObject);
            };
            Log.Write("start root=" + root + " dev=" + dev + " multi=" + multi);

            if (!multi)
            {
                // One toolbox per user session: a second start surfaces the running window instead.
                bool created;
                using (Mutex m = new Mutex(true, "Local\\MengHuanToolboxShell", out created))
                {
                    // A second start just exits, like the old hta:application singleinstance did.
                    if (!created) { return; }
                    Run(root, dev, evalPath);
                    GC.KeepAlive(m);
                    return;
                }
            }
            Run(root, dev, evalPath);
        }

        private static void Run(string root, bool dev, string evalPath)
        {
            // A zip that came out of a browser marks every file as "downloaded from the internet",
            // which makes Windows warn about the scripts. The exe launcher replaced the old .bat,
            // so this is now the only place that clears the mark.
            Tasks.UnblockTree(root);
            StartEnvironment();
            ShellForm form = new ShellForm(root, dev, evalPath);
            Application.Run(form);
            if (form.StartupFailed) { Environment.ExitCode = 2; }
        }

        // WebView2's own start costs a few hundred milliseconds; doing it before the form exists
        // lets it run while the window is being built, with the splash covering what is left.
        private static void StartEnvironment()
        {
            if (EnvTask != null) { return; }
            try
            {
                Directory.CreateDirectory(ProfileDir);
                EnvTask = CoreWebView2Environment.CreateAsync(null, ProfileDir, null);
            }
            catch (Exception ex)
            {
                Log.Write("env-start-fail: " + ex);
            }
        }

        // The in-toolbox updater cannot overwrite a running exe, so it renames the old copy to
        // *.old; this start is the first moment the leftover can be removed.
        private static void CleanOldBinaries()
        {
            try
            {
                string dir = Path.GetDirectoryName(Application.ExecutablePath);
                if (string.IsNullOrEmpty(dir)) { return; }
                string[] stale = Directory.GetFiles(dir, "*.old");
                for (int i = 0; i < stale.Length; i++)
                {
                    try { File.Delete(stale[i]); } catch { }
                }
            }
            catch { }
        }

        // The shell usually sits at the toolbox root (a release puts Toolbox.exe next to ui\ and
        // app\), and older packages kept it under app\shell\: walk up until the folder holding
        // ui\index.html is found, which covers both.
        private static string ResolveRoot(string start)
        {
            try
            {
                string dir = Path.GetFullPath(start);
                for (int i = 0; i < 4 && !string.IsNullOrEmpty(dir); i++)
                {
                    if (File.Exists(Path.Combine(dir, "ui", "index.html"))) { return dir; }
                    DirectoryInfo parent = Directory.GetParent(dir);
                    if (parent == null) { break; }
                    dir = parent.FullName;
                }
            }
            catch { }
            return start;
        }
    }
}
