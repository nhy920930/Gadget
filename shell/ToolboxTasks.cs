// Toolbox tasks: the in-process replacements for the first batch of app\ocr\*.ps1 helpers.
//
// Why this file exists: every launch used to start a hidden powershell.exe with
// "-ExecutionPolicy Bypass -WindowStyle Hidden -File ...", which is exactly the command shape
// security suites flag. The environment check, the online update check and the reminder balloon
// are now plain C# inside the shell, so the startup path starts no PowerShell at all. The .ps1
// files stay in the release as a fallback for machines where the shell is missing.
//
// Three entry points:
//   Toolbox.exe --run env  --root <toolbox> --out <file>
//   Toolbox.exe --run upd  --mode check|apply --root <toolbox> --out <file> [--no-cloud]
//                          [--cloud-only] [--version-url <u>] [--package-url <u>]
//                          [--share <s>] [--pwd <p>] [--folder <f>] [--pan-host <h>]
//   Toolbox.exe --run notify --title <t> --message <m> [--seconds <n>]
// The page reaches the same code through the "task.run" bridge command.
//
// Exit codes match app\ocr\update_toolbox.ps1 so the callers keep working unchanged:
//   0 ok / nothing to do, 3 source unreachable, 4 package older than announced, 1 exception.
//
// Keep this file ASCII (same rule as ToolboxShell.cs); all user visible text lives in the HTA
// and in ui\app.js, which translate the status / msg keys.

using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

namespace MengHuanToolbox
{
    internal static class Tasks
    {
        // ---- command line -------------------------------------------------------------

        public static bool WantsRun(string[] args)
        {
            if (args == null) { return false; }
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--run") { return true; }
            }
            return false;
        }

        // Parses "--key value" / "--flag" pairs into the same dictionary Execute understands.
        public static int Run(string[] args)
        {
            Dictionary<string, string> opt = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            string task = "";
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (!a.StartsWith("--")) { continue; }
                string key = a.Substring(2);
                bool hasValue = (i + 1 < args.Length) && !args[i + 1].StartsWith("--");
                if (key.Equals("run", StringComparison.OrdinalIgnoreCase))
                {
                    if (hasValue) { task = args[++i]; }
                    continue;
                }
                if (hasValue) { opt[key] = args[++i]; }
                else { opt[key] = "1"; }
            }
            return Execute(task, opt);
        }

        public static int Execute(string task, Dictionary<string, string> opt)
        {
            if (opt == null) { opt = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase); }
            try
            {
                if (string.Equals(task, "env", StringComparison.OrdinalIgnoreCase)) { return TaskEnv(opt); }
                if (string.Equals(task, "upd", StringComparison.OrdinalIgnoreCase)) { return TaskUpd(opt); }
                if (string.Equals(task, "notify", StringComparison.OrdinalIgnoreCase)) { return TaskNotify(opt); }
                return 5;
            }
            catch (Exception ex)
            {
                Log.Write("task-fail " + task + ": " + ex.GetType().Name + " " + ex.Message);
                return 1;
            }
        }

        internal static string Opt(Dictionary<string, string> o, string key, string fallback)
        {
            string v;
            if (o != null && o.TryGetValue(key, out v) && v != null && v != "") { return v; }
            return fallback;
        }

        internal static bool Flag(Dictionary<string, string> o, string key)
        {
            string v = Opt(o, key, "");
            if (v == "") { return false; }
            v = v.Trim().ToLowerInvariant();
            return v == "1" || v == "true" || v == "yes";
        }

        // --root defaults to the folder holding ui\index.html / app\, the same walk the shell does.
        internal static string RootOf(Dictionary<string, string> o)
        {
            string given = Opt(o, "root", "");
            if (given != "") { return Path.GetFullPath(given); }
            string dir = AppDomain.CurrentDomain.BaseDirectory;
            try
            {
                for (int i = 0; i < 4 && !string.IsNullOrEmpty(dir); i++)
                {
                    if (Directory.Exists(Path.Combine(dir, "app"))) { return Path.GetFullPath(dir); }
                    DirectoryInfo parent = Directory.GetParent(dir);
                    if (parent == null) { break; }
                    dir = parent.FullName;
                }
            }
            catch { }
            return Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory);
        }

        // ---- notify -------------------------------------------------------------------

        private static int TaskNotify(Dictionary<string, string> o)
        {
            string title = Opt(o, "title", "Reminder");
            string message = Opt(o, "message", "Time is up.");
            int seconds = 12;
            int.TryParse(Opt(o, "seconds", "12"), out seconds);
            if (seconds < 1) { seconds = 1; }
            if (seconds > 120) { seconds = 120; }
            RunSta(delegate { Balloon(title, message, seconds); });
            return 0;
        }

        private static void Balloon(string title, string message, int seconds)
        {
            NotifyIcon icon = new NotifyIcon();
            try
            {
                icon.Icon = SystemIcons.Information;
                icon.Visible = true;
                icon.ShowBalloonTip(10000, title, message, ToolTipIcon.Info);
                try { System.Media.SystemSounds.Exclamation.Play(); } catch { }
                // No message loop here (the same as the old script): keep the process alive while
                // Windows paints the balloon, then drop the icon.
                Thread.Sleep(seconds * 1000);
            }
            finally
            {
                try { icon.Visible = false; } catch { }
                try { icon.Dispose(); } catch { }
            }
        }

        // NotifyIcon is happiest on an STA thread; the bridge path arrives on the thread pool.
        private static void RunSta(ThreadStart body)
        {
            if (Thread.CurrentThread.GetApartmentState() == ApartmentState.STA) { body(); return; }
            Exception failure = null;
            Thread t = new Thread(delegate()
            {
                try { body(); }
                catch (Exception ex) { failure = ex; }
            });
            t.SetApartmentState(ApartmentState.STA);
            t.IsBackground = true;
            t.Start();
            t.Join();
            if (failure != null) { throw failure; }
        }

        // ---- environment check --------------------------------------------------------
        // Same META rows as app\ocr\env_check.ps1, so both frontends keep their parsers.

        private static int TaskEnv(Dictionary<string, string> o)
        {
            string root = RootOf(o);
            List<string> rows = new List<string>();
            AddRow(rows, "psver", WindowsPowerShellVersion());
            AddRow(rows, "psbits", Environment.Is64BitProcess ? "64" : "32");
            AddRow(rows, "mshta",
                File.Exists(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows),
                    "System32", "mshta.exe")) ? "1" : "0");

            string[] need = new string[]
            {
                "app\\ocr\\ghost_monitor.ps1",
                "app\\ocr\\ghost_texts.txt",
                "app\\ocr\\ocr_answer.ps1",
                "app\\ocr\\ocr_region.ps1",
                "app\\ocr_tiku.txt"
            };
            List<string> missing = new List<string>();
            for (int i = 0; i < need.Length; i++)
            {
                if (!File.Exists(Path.Combine(root, need[i]))) { missing.Add(need[i]); }
            }
            AddRow(rows, "files", missing.Count == 0 ? "ok" : string.Join("|", missing.ToArray()));

            AddRow(rows, "tiku", TikuCount(Path.Combine(root, "app\\ocr_tiku.txt")).ToString(CultureInfo.InvariantCulture));

            string ocrOk, ocrLang;
            ProbeOcr(out ocrOk, out ocrLang);
            AddRow(rows, "ocr", ocrOk);
            AddRow(rows, "ocrlang", ocrLang);

            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < rows.Count; i++) { sb.Append("META\t").Append(rows[i]).Append("\r\n"); }
            sb.Append("EOF\t").Append(DateTime.Now.Ticks.ToString(CultureInfo.InvariantCulture)).Append("\r\n");
            string text = sb.ToString();

            string outFile = Opt(o, "out", "");
            if (outFile != "") { WriteAllTextQuiet(outFile, text); }
            else { try { Console.Out.Write(text); } catch { } }
            return 0;
        }

        private static void AddRow(List<string> rows, string key, string value)
        {
            rows.Add(key + "\t" + value);
        }

        private static string WindowsPowerShellVersion()
        {
            try
            {
                using (RegistryKey k = Registry.LocalMachine.OpenSubKey(
                    "SOFTWARE\\Microsoft\\PowerShell\\3\\PowerShellEngine"))
                {
                    if (k != null)
                    {
                        string v = Convert.ToString(k.GetValue("PowerShellVersion"), CultureInfo.InvariantCulture);
                        if (!string.IsNullOrEmpty(v)) { return v; }
                    }
                }
            }
            catch { }
            try
            {
                using (RegistryKey k = Registry.LocalMachine.OpenSubKey(
                    "SOFTWARE\\Microsoft\\PowerShell\\1\\PowerShellEngine"))
                {
                    if (k != null)
                    {
                        string v = Convert.ToString(k.GetValue("PowerShellVersion"), CultureInfo.InvariantCulture);
                        if (!string.IsNullOrEmpty(v)) { return v; }
                    }
                }
            }
            catch { }
            return "0.0";
        }

        // Same rule as OcrRefreshTiku: skip blanks and '#' comments, count rows with a separator.
        private static int TikuCount(string path)
        {
            int n = 0;
            try
            {
                if (!File.Exists(path)) { return 0; }
                foreach (string raw in File.ReadAllLines(path, Encoding.UTF8))
                {
                    string t = raw.Trim();
                    if (t.Length == 0 || t.StartsWith("#")) { continue; }
                    if (t.IndexOf('|') >= 0 || t.IndexOf('\t') >= 0) { n++; }
                }
            }
            catch { }
            return n;
        }

        // Windows.Media.Ocr through the WinRT activation string: no Windows.winmd reference and
        // no SDK are needed, which is how the .ps1 did it as well.
        private static void ProbeOcr(out string ok, out string lang)
        {
            ok = "0";
            lang = "";
            try
            {
                Type ocr = Type.GetType("Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime");
                Type langType = Type.GetType("Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime");
                if (ocr == null || langType == null) { return; }
                MethodInfo fromLanguage = ocr.GetMethod("TryCreateFromLanguage");
                MethodInfo fromProfile = ocr.GetMethod("TryCreateFromUserProfileLanguages");
                object zh = Activator.CreateInstance(langType, new object[] { "zh-Hans-CN" });
                object engine = fromLanguage == null ? null : fromLanguage.Invoke(null, new object[] { zh });
                if (engine != null) { ok = "1"; lang = "zh-Hans"; return; }
                engine = fromProfile == null ? null : fromProfile.Invoke(null, null);
                if (engine == null) { return; }
                ok = "1";
                try
                {
                    PropertyInfo prop = engine.GetType().GetProperty("AvailableRecognizerLanguages");
                    object list = prop == null ? null : prop.GetValue(engine, null);
                    List<string> tags = new List<string>();
                    IEnumerable items = list as IEnumerable;
                    if (items != null)
                    {
                        foreach (object it in items)
                        {
                            PropertyInfo tag = it.GetType().GetProperty("LanguageTag");
                            tags.Add(tag == null ? "" : Convert.ToString(tag.GetValue(it, null), CultureInfo.InvariantCulture));
                        }
                    }
                    lang = string.Join(",", tags.ToArray());
                }
                catch { lang = "profile"; }
            }
            catch { }
        }

        // ---- update -------------------------------------------------------------------

        private static int TaskUpd(Dictionary<string, string> o)
        {
            Updater upd = new Updater(o);
            return upd.Run();
        }

        // ---- small file helpers -------------------------------------------------------

        internal static void WriteAllTextQuiet(string path, string text)
        {
            try
            {
                string dir = Path.GetDirectoryName(path);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) { Directory.CreateDirectory(dir); }
                string tmp = path + ".tmp";
                File.WriteAllText(tmp, text, new UTF8Encoding(false));
                if (File.Exists(path)) { File.Delete(path); }
                File.Move(tmp, path);
            }
            catch { }
        }

        // Unblock-File without PowerShell: the mark lives in an alternate data stream.
        internal static void Unblock(string path)
        {
            try { File.Delete(path + ":Zone.Identifier"); }
            catch { }
        }

        // The whole toolbox folder, done once per unpacked copy (marker under app\data): a zip that
        // came out of a browser marks every file as "from the internet", which makes Windows warn
        // about the scripts. Walking the tree on every start is the kind of hidden work security
        // software watches for, hence the marker.
        internal static void UnblockTree(string root)
        {
            try
            {
                if (string.IsNullOrEmpty(root) || !Directory.Exists(root)) { return; }
                string dataDir = Path.Combine(Path.Combine(root, "app"), "data");
                string marker = Path.Combine(dataDir, ".unblocked");
                if (File.Exists(marker)) { return; }
                Directory.CreateDirectory(dataDir);
                string[] files = Directory.GetFiles(root, "*", SearchOption.AllDirectories);
                int cleared = 0;
                for (int i = 0; i < files.Length; i++)
                {
                    try
                    {
                        File.Delete(files[i] + ":Zone.Identifier");
                        cleared++;
                    }
                    catch { }
                }
                WriteAllTextQuiet(marker, "");
                Log.Write("unblocked files=" + cleared + "/" + files.Length);
            }
            catch { }
        }
    }

    // One run of the updater. Ported line by line from app\ocr\update_toolbox.ps1 so the result
    // file keeps the exact protocol the HTA and ui\app.js already poll.
    internal sealed class Updater
    {
        // The repository is a mirror of the project on Gitee. Both files are read through the raw
        // endpoint: the archive endpoints (repository/archive/master.zip) answer a HTML login page
        // to an anonymous client, so the release package is kept committed at release\latest.zip
        // instead (make-release.ps1 refreshes it on every pack) and downloaded as a plain file.
        private const string DefaultVersionUrl = "https://gitee.com/V_HuaYan/Gadget/raw/master/CHANGELOG.md";
        private const string DefaultPackageUrl = "https://gitee.com/V_HuaYan/Gadget/raw/master/release/latest.zip";
        private const string DefaultShare = "1PPAo-s-AXvYV6QssWiAy7Q";
        private const string DefaultSharePwd = "ttcj";
        private const string DefaultShareFolder = "MHToolbox";
        private const string PanCommon = "&channel=chunlei&web=1&app_id=250528&clienttype=0";
        private const string PanUa = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
        private const string ToolUa = "Mozilla/5.0 (compatible; MengHuanToolbox)";
        private const int PanTimeoutSec = 12;
        private const int VersionTimeoutSec = 15;

        // Files of the new interface, each at the place a 1.7.2+ release keeps it: the pages under
        // ui\ and the shell at the toolbox root. A copy that still has the shell under app\shell\
        // (1.5.0 - 1.7.1) counts as missing on purpose - only the root copy may run --run tasks,
        // so one extra download moves the launcher there and the layout ends up as shipped.
        private static readonly string[] ShellFiles = new string[]
        {
            "ui\\index.html",
            "ui\\style.css",
            "ui\\app.js",
            "Toolbox.exe",
            "WebView2Loader.dll",
            "Microsoft.Web.WebView2.Core.dll",
            "Microsoft.Web.WebView2.WinForms.dll"
        };

        private readonly Dictionary<string, string> _opt;
        private readonly Dictionary<string, string> _s = new Dictionary<string, string>(StringComparer.Ordinal);
        private string _root;
        private string _dataDir;
        private string _outFile;
        private string _mode;
        private string _share;
        private string _sharePwd;
        private string _shareFolder;
        private string _panBase;
        private string _versionUrl;
        private string _packageUrl;
        private bool _pkgExplicit;
        private bool _urlMode;
        private bool _noCloud;
        private bool _cloudOnly;
        private string _tmpRoot;
        private string _remoteText = "";
        private CookieContainer _cookies = new CookieContainer();
        private int _gapMode;

        public Updater(Dictionary<string, string> opt)
        {
            _opt = opt;
            _s["status"] = "checking";
            _s["local"] = "";
            _s["remote"] = "";
            _s["cloud"] = "";
            _s["source"] = "";
            _s["link"] = "";
            _s["files"] = "0";
            _s["gap"] = "0";
            _s["notes"] = "";
            _s["msg"] = "";
            _s["detail"] = "";
        }

        private void Set(string key, string value)
        {
            _s[key] = value == null ? "" : value;
        }

        private string Get(string key)
        {
            string v;
            return _s.TryGetValue(key, out v) ? v : "";
        }

        // ---- result file --------------------------------------------------------------

        private void Save()
        {
            if (string.IsNullOrEmpty(_outFile)) { return; }
            StringBuilder sb = new StringBuilder();
            sb.Append("status=").Append(Get("status")).Append("\r\n");
            sb.Append("local=").Append(Get("local")).Append("\r\n");
            sb.Append("remote=").Append(Get("remote")).Append("\r\n");
            sb.Append("cloud=").Append(Get("cloud")).Append("\r\n");
            sb.Append("source=").Append(Get("source")).Append("\r\n");
            sb.Append("link=").Append(Get("link")).Append("\r\n");
            sb.Append("files=").Append(Get("files")).Append("\r\n");
            sb.Append("gap=").Append(Get("gap")).Append("\r\n");
            sb.Append("notes=").Append(Get("notes").Replace("\r\n", "\n").Replace("\n", "\\n")).Append("\r\n");
            sb.Append("msg=").Append(Regex.Replace(Get("msg"), "\r?\n", " ")).Append("\r\n");
            sb.Append("detail=").Append(Regex.Replace(Get("detail"), "\r?\n", " | ")).Append("\r\n");
            Tasks.WriteAllTextQuiet(_outFile, sb.ToString());
        }

        // ---- versions -----------------------------------------------------------------

        private static string VersionFromText(string text)
        {
            if (string.IsNullOrEmpty(text)) { return ""; }
            Match m = Regex.Match(text, "(?m)^\\s*##\\s+v?([0-9]+(\\.[0-9]+)*)");
            return m.Success ? m.Groups[1].Value : "";
        }

        private static int CompareVersion(string a, string b)
        {
            if (a == b) { return 0; }
            string[] pa = a.Split('.');
            string[] pb = b.Split('.');
            int n = Math.Max(pa.Length, pb.Length);
            for (int i = 0; i < n; i++)
            {
                int x = 0, y = 0;
                if (i < pa.Length) { int.TryParse(pa[i], NumberStyles.Integer, CultureInfo.InvariantCulture, out x); }
                if (i < pb.Length) { int.TryParse(pb[i], NumberStyles.Integer, CultureInfo.InvariantCulture, out y); }
                if (x < y) { return -1; }
                if (x > y) { return 1; }
            }
            return 0;
        }

        // Sections of the published CHANGELOG newer than the local version and not newer than the
        // announced one, joined by LF. Save() escapes that to one line for the caller.
        private static string NotesText(string text, string from, string to, int maxChars)
        {
            if (string.IsNullOrEmpty(text) || string.IsNullOrEmpty(from)) { return ""; }
            List<string> lines = new List<string>();
            bool keep = false;
            foreach (string raw in Regex.Split(text, "\r?\n"))
            {
                if (Regex.IsMatch(raw, "^\\s*##\\s+"))
                {
                    string ver = VersionFromText(raw);
                    if (ver == "") { break; }
                    if (CompareVersion(ver, from) <= 0) { break; }
                    keep = CompareVersion(ver, to) <= 0;
                    if (keep) { lines.Add(raw.Trim()); }
                    continue;
                }
                if (keep) { lines.Add(raw.TrimEnd()); }
            }
            while (lines.Count > 0 && lines[lines.Count - 1].Trim() == "") { lines.RemoveAt(lines.Count - 1); }
            string joined = string.Join("\n", lines.ToArray());
            if (joined.Length > maxChars) { joined = joined.Substring(0, maxChars); }
            return joined;
        }

        private List<string> ShellGap()
        {
            List<string> gap = new List<string>();
            for (int i = 0; i < ShellFiles.Length; i++)
            {
                if (!File.Exists(Path.Combine(_root, ShellFiles[i]))) { gap.Add(ShellFiles[i]); }
            }
            return gap;
        }

        // ---- http ---------------------------------------------------------------------

        private static void PrepareTls()
        {
            try
            {
                ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12 | SecurityProtocolType.Tls11;
            }
            catch { }
        }

        private static bool IsRemote(string url)
        {
            return Regex.IsMatch(url, "^[a-zA-Z][a-zA-Z0-9+.-]*://");
        }

        private static string GetText(string url, int timeoutSec, CookieContainer cookies, string referer, string accept, string userAgent)
        {
            PrepareTls();
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.UserAgent = userAgent;
            req.Timeout = timeoutSec * 1000;
            req.ReadWriteTimeout = timeoutSec * 1000;
            req.AllowAutoRedirect = true;
            if (cookies != null) { req.CookieContainer = cookies; }
            if (!string.IsNullOrEmpty(referer)) { req.Referer = referer; }
            if (!string.IsNullOrEmpty(accept)) { req.Accept = accept; }
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            using (Stream s = resp.GetResponseStream())
            using (MemoryStream ms = new MemoryStream())
            {
                s.CopyTo(ms);
                // Raw bytes as UTF-8: the listing and the CHANGELOG both carry Chinese and no charset.
                return Encoding.UTF8.GetString(ms.ToArray());
            }
        }

        private static string PostForm(string url, string body, int timeoutSec, CookieContainer cookies, string referer, string userAgent)
        {
            PrepareTls();
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "POST";
            req.UserAgent = userAgent;
            req.Timeout = timeoutSec * 1000;
            req.ReadWriteTimeout = timeoutSec * 1000;
            req.ContentType = "application/x-www-form-urlencoded";
            req.AllowAutoRedirect = true;
            if (cookies != null) { req.CookieContainer = cookies; }
            if (!string.IsNullOrEmpty(referer)) { req.Referer = referer; }
            byte[] data = Encoding.UTF8.GetBytes(body);
            req.ContentLength = data.Length;
            using (Stream s = req.GetRequestStream()) { s.Write(data, 0, data.Length); }
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            using (Stream s = resp.GetResponseStream())
            using (MemoryStream ms = new MemoryStream())
            {
                s.CopyTo(ms);
                return Encoding.UTF8.GetString(ms.ToArray());
            }
        }

        private static void Download(string url, string path, int timeoutSec)
        {
            if (!IsRemote(url))
            {
                File.Copy(url, path, true);
                return;
            }
            PrepareTls();
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.UserAgent = ToolUa;
            req.Timeout = timeoutSec * 1000;
            req.ReadWriteTimeout = timeoutSec * 1000;
            req.AllowAutoRedirect = true;
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            using (Stream s = resp.GetResponseStream())
            using (FileStream fs = File.Create(path))
            {
                s.CopyTo(fs);
            }
        }

        private string GetRemoteText(string url, int timeoutSec)
        {
            if (IsRemote(url)) { return GetText(url, timeoutSec, null, null, null, ToolUa); }
            return File.ReadAllText(url, Encoding.UTF8);
        }

        // ---- baidu pan share ----------------------------------------------------------

        private string PanText(string url, string referer)
        {
            return GetText(url, PanTimeoutSec, _cookies, referer, "application/json, text/plain, */*", PanUa);
        }

        private static long NowMs()
        {
            return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        }

        // The share is readable but not downloadable for an anonymous client, so its newest
        // "_v<version>.zip|exe" name is the only public fact about a release.
        private string CloudVersion(string sharePath, string pwd, string folder)
        {
            if (pwd == "")
            {
                throw new InvalidOperationException("The share needs an access code but none is configured (key pwd=).");
            }
            string referer = _panBase + "/s/" + sharePath;
            // 1. the share page itself, so the calls below run with the cookies it sets
            PanText(referer + "?pwd=" + pwd, referer);

            // 2. submit the access code; the short form drops the leading 1 of the /s/ path
            string shortPath = sharePath;
            if (shortPath.Length > 1 && shortPath.StartsWith("1")) { shortPath = shortPath.Substring(1); }
            string verifyUrl = _panBase + "/share/verify?surl=" + shortPath + "&t=" + NowMs() + PanCommon;
            string body = PostForm(verifyUrl, "pwd=" + pwd, PanTimeoutSec, _cookies, referer, PanUa);
            Dictionary<string, object> vj = ParseJson(body);
            if (vj != null && vj.ContainsKey("errno") && AsInt(vj["errno"]) != 0)
            {
                throw new InvalidOperationException("The share rejected the access code (errno=" + AsInt(vj["errno"]) + ").");
            }

            // 3. who owns the share and which id it has, both printed into the rendered page
            string html = PanText(referer, referer);
            Match mShare = Regex.Match(html, "\"shareid\"\\s*:\\s*\"?([0-9]+)");
            Match mUk = Regex.Match(html, "\"share_uk\"\\s*:\\s*\"?([0-9]+)");
            if (!mShare.Success || !mUk.Success)
            {
                throw new InvalidOperationException("The share page did not carry a share id (page layout changed?).");
            }
            string shareId = mShare.Groups[1].Value;
            string uk = mUk.Groups[1].Value;

            // 4. where the packages live: the configured folder, the paths the page prints, the root
            List<string> pageDirs = new List<string>();
            List<string> pageFiles = new List<string>();
            Match fl = Regex.Match(html, "\"file_list\":\\s*\\[(.*?)\\]\\s*,\\s*\"errortype\"", RegexOptions.Singleline);
            if (fl.Success)
            {
                foreach (Match o in Regex.Matches(fl.Groups[1].Value, "\\{[^{}]*\\}"))
                {
                    Match n = Regex.Match(o.Value, "\"server_filename\":\"([^\"]*)\"");
                    if (!n.Success) { continue; }
                    if (Regex.IsMatch(o.Value, "\"isdir\":\\s*1\\b"))
                    {
                        Match p = Regex.Match(o.Value, "\"path\":\"([^\"]*)\"");
                        if (p.Success) { pageDirs.Add(p.Groups[1].Value); }
                    }
                    else { pageFiles.Add(n.Groups[1].Value); }
                }
            }

            List<string> dirs = new List<string>();
            string wanted = "/" + folder.Trim('/');
            if (wanted != "/") { dirs.Add(wanted); }
            for (int i = 0; i < pageDirs.Count; i++) { if (!dirs.Contains(pageDirs[i])) { dirs.Add(pageDirs[i]); } }
            if (!dirs.Contains("/")) { dirs.Add("/"); }

            string best = "";
            for (int i = 0; i < pageFiles.Count; i++)
            {
                Match m = Regex.Match(pageFiles[i], "_v([0-9]+(\\.[0-9]+)*)\\.(zip|exe)$");
                if (!m.Success) { continue; }
                string v = m.Groups[1].Value;
                if (best == "" || CompareVersion(v, best) > 0) { best = v; }
            }

            string lastErr = "";
            // "listed fine, but no package inside" must not read as "the listing failed": the
            // fallback dir '/' answers errno=2 on the live service even after a good listing.
            bool listed = false;
            for (int d = 0; d < dirs.Count && best == ""; d++)
            {
                bool[] variants = dirs[d] == "/" ? new bool[] { false, true } : new bool[] { false };
                for (int vi = 0; vi < variants.Length && best == ""; vi++)
                {
                    Dictionary<string, object> json = null;
                    for (int attempt = 0; attempt < 2; attempt++)
                    {
                        try
                        {
                            json = PanList(uk, shareId, dirs[d], referer, variants[vi]);
                        }
                        catch (Exception ex)
                        {
                            json = null;
                            lastErr = "no answer for " + dirs[d] + ": " + ex.Message;
                        }
                        if (json != null && json.ContainsKey("errno") && AsInt(json["errno"]) == 0) { break; }
                        if (json != null && json.ContainsKey("errno")) { lastErr = "errno=" + AsInt(json["errno"]) + " for " + dirs[d]; }
                        if (attempt == 0) { Thread.Sleep(800); }
                    }
                    if (json == null || !json.ContainsKey("errno") || AsInt(json["errno"]) != 0) { continue; }
                    listed = true;
                    lastErr = "";
                    object listRaw;
                    if (!json.TryGetValue("list", out listRaw) || listRaw == null) { continue; }
                    IEnumerable items = listRaw as IEnumerable;
                    if (items == null) { continue; }
                    foreach (object it in items)
                    {
                        Dictionary<string, object> item = it as Dictionary<string, object>;
                        if (item == null) { continue; }
                        object isdirRaw;
                        if (item.TryGetValue("isdir", out isdirRaw) && AsInt(isdirRaw) != 0) { continue; }
                        object nameRaw;
                        if (!item.TryGetValue("server_filename", out nameRaw) || nameRaw == null) { continue; }
                        Match m = Regex.Match(Convert.ToString(nameRaw, CultureInfo.InvariantCulture),
                            "_v([0-9]+(\\.[0-9]+)*)\\.(zip|exe)$");
                        if (!m.Success) { continue; }
                        string v = m.Groups[1].Value;
                        if (best == "" || CompareVersion(v, best) > 0) { best = v; }
                    }
                }
            }
            if (best == "" && !listed) { throw new InvalidOperationException("The share listing failed: " + lastErr); }
            return best;
        }

        private Dictionary<string, object> PanList(string uk, string shareId, string dir, string referer, bool root)
        {
            string url = _panBase + "/share/list?uk=" + uk + "&shareid=" + shareId + "&order=other&desc=1" +
                "&showempty=0&page=1&num=100&dir=" + Uri.EscapeDataString(dir) + "&t=" + NowMs() +
                (root ? "&root=1" : "") + PanCommon;
            return ParseJson(PanText(url, referer));
        }

        private static Dictionary<string, object> ParseJson(string text)
        {
            if (string.IsNullOrEmpty(text)) { return null; }
            try { return new JavaScriptSerializer().DeserializeObject(text) as Dictionary<string, object>; }
            catch { return null; }
        }

        private static int AsInt(object value)
        {
            if (value == null) { return 0; }
            int n;
            if (value is int) { return (int)value; }
            if (value is long) { return (int)(long)value; }
            if (value is decimal) { return (int)(decimal)value; }
            if (value is double) { return (int)(double)value; }
            int.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture), out n);
            return n;
        }

        // ---- paths / options ----------------------------------------------------------

        private void LoadSources()
        {
            _dataDir = Path.Combine(_root, "app", "data");
            if (!Directory.Exists(_dataDir)) { Directory.CreateDirectory(_dataDir); }

            string fromFileVersion = "", fromFilePackage = "", fromFileShare = "", fromFilePwd = "", fromFileFolder = "";
            string sourceFile = Path.Combine(_dataDir, "update_source.txt");
            if (File.Exists(sourceFile))
            {
                foreach (string raw in Regex.Split(File.ReadAllText(sourceFile, Encoding.UTF8), "\r?\n"))
                {
                    string t = raw.Trim();
                    if (t == "" || t.StartsWith("#")) { continue; }
                    int eq = t.IndexOf('=');
                    if (eq <= 0) { continue; }
                    string key = t.Substring(0, eq).Trim().ToLowerInvariant();
                    string val = t.Substring(eq + 1).Trim();
                    if (key == "version") { fromFileVersion = val; }
                    else if (key == "package") { fromFilePackage = val; }
                    else if (key == "share") { fromFileShare = val; }
                    else if (key == "pwd") { fromFilePwd = val; }
                    else if (key == "folder") { fromFileFolder = val; }
                }
            }

            string cliVersion = Tasks.Opt(_opt, "version-url", "");
            string cliPackage = Tasks.Opt(_opt, "package-url", "");
            string cliShare = Tasks.Opt(_opt, "share", "");
            string cliPwd = Tasks.Opt(_opt, "pwd", "");
            string cliFolder = Tasks.Opt(_opt, "folder", "");
            _panBase = Tasks.Opt(_opt, "pan-host", "https://pan.baidu.com").TrimEnd('/');

            _versionUrl = cliVersion != "" ? cliVersion : fromFileVersion;
            _packageUrl = cliPackage != "" ? cliPackage : fromFilePackage;
            _share = cliShare != "" ? cliShare : fromFileShare;
            _sharePwd = cliPwd != "" ? cliPwd : fromFilePwd;
            _shareFolder = cliFolder != "" ? cliFolder : fromFileFolder;
            if (_share == "") { _share = DefaultShare; }
            if (_sharePwd == "")
            {
                Match m = Regex.Match(_share, "[?&]pwd=([A-Za-z0-9]+)");
                if (m.Success) { _sharePwd = m.Groups[1].Value; }
            }
            if (_sharePwd == "") { _sharePwd = DefaultSharePwd; }
            if (_shareFolder == "") { _shareFolder = DefaultShareFolder; }
            Match sm = Regex.Match(_share, "/s/([A-Za-z0-9_-]+)");
            if (sm.Success) { _share = sm.Groups[1].Value; }
            if (Regex.IsMatch(_share, "^https?://"))
            {
                throw new InvalidOperationException("Not a share path: " + _share);
            }

            _urlMode = _versionUrl != "";
            _pkgExplicit = _packageUrl != "";
            if (_versionUrl == "") { _versionUrl = DefaultVersionUrl; }
            if (_packageUrl == "") { _packageUrl = DefaultPackageUrl; }
            Set("link", _panBase + "/s/" + _share + "?pwd=" + _sharePwd);
        }

        // ---- main ---------------------------------------------------------------------

        public int Run()
        {
            _mode = Tasks.Opt(_opt, "mode", "check");
            _outFile = Tasks.Opt(_opt, "out", "");
            _noCloud = Tasks.Flag(_opt, "no-cloud");
            _cloudOnly = Tasks.Flag(_opt, "cloud-only");
            _root = Tasks.RootOf(_opt).TrimEnd('\\', '/');
            _tmpRoot = Path.Combine(_root, "app", "data", "update_tmp");

            try
            {
                LoadSources();
            }
            catch (Exception ex)
            {
                Set("status", "error");
                Set("msg", "failed");
                Set("detail", ex.Message);
                Save();
                return 3;
            }

            Set("local", LocalVersion());
            Save();

            try
            {
                return CheckAndApply();
            }
            catch (Exception ex)
            {
                Set("status", "error");
                Set("msg", "failed");
                Set("detail", ex.Message);
                Save();
                return 1;
            }
            finally
            {
                try
                {
                    if (Directory.Exists(_tmpRoot)) { Directory.Delete(_tmpRoot, true); }
                }
                catch { }
            }
        }

        private string LocalVersion()
        {
            string path = Path.Combine(_root, "CHANGELOG.md");
            if (!File.Exists(path)) { return ""; }
            try { return VersionFromText(File.ReadAllText(path, Encoding.UTF8)); }
            catch { return ""; }
        }

        private int CheckAndApply()
        {
            if (Get("local") == "")
            {
                Set("status", "error");
                Set("msg", "local_version_missing");
                Set("detail", "No version record (CHANGELOG.md) in " + _root);
                Save();
                return 3;
            }

            // ---- where is the published version? share first, the repository as the fallback
            if (_cloudOnly && !_noCloud)
            {
                try
                {
                    Set("cloud", CloudVersion(_share, _sharePwd, _shareFolder));
                    if (Get("cloud") == "") { throw new InvalidOperationException("no *_v<version>.zip or .exe in the share folder"); }
                    Set("source", "cloud");
                    Set("remote", Get("cloud"));
                }
                catch (Exception ex)
                {
                    string panErr = ex.Message;
                    Set("status", "error");
                    Set("msg", panErr.Contains("in the share folder") ? "pan_empty" : "pan_unreachable");
                    Set("detail", "Baidu Pan: " + panErr);
                    Save();
                    return 3;
                }
            }
            else if (_urlMode || _noCloud)
            {
                Set("source", _urlMode ? "url" : "gitee");
                string readErr = "";
                _remoteText = "";
                try { _remoteText = GetRemoteText(_versionUrl, VersionTimeoutSec); }
                catch (Exception ex) { readErr = ex.Message; }
                Set("remote", VersionFromText(_remoteText));
                if (Get("remote") == "")
                {
                    Set("status", "error");
                    Set("msg", "remote_unreachable");
                    Set("detail", "Version record unreadable (" + _versionUrl + "): " + readErr);
                    Save();
                    return 3;
                }
            }
            else
            {
                string panErr = "";
                try
                {
                    Set("cloud", CloudVersion(_share, _sharePwd, _shareFolder));
                    if (Get("cloud") == "") { throw new InvalidOperationException("no *_v<version>.zip or .exe in the share folder"); }
                    Set("source", "cloud");
                    Set("remote", Get("cloud"));
                }
                catch (Exception ex)
                {
                    panErr = ex.Message;
                    Set("cloud", "");
                }
                if (Get("source") == "")
                {
                    try
                    {
                        Set("remote", VersionFromText(GetRemoteText(_versionUrl, VersionTimeoutSec)));
                        if (Get("remote") == "") { throw new InvalidOperationException("no \"## x.y.z\" line in " + _versionUrl); }
                        Set("source", "gitee");
                        Set("detail", "Baidu Pan: " + panErr + " | Gitee answered instead.");
                    }
                    catch (Exception ex)
                    {
                        Set("status", "error");
                        Set("msg", panErr.Contains("in the share folder") ? "pan_empty" : "sources_unreachable");
                        Set("detail", "Baidu Pan: " + panErr + " | Gitee: " + ex.Message);
                        Save();
                        return 3;
                    }
                }
            }
            Save();

            int cmp = CompareVersion(Get("remote"), Get("local"));
            if (cmp < 0)
            {
                // Local ahead of the published one: never download, that would be a downgrade.
                Set("status", "local_newer");
                Set("msg", "up_to_date");
                Save();
                return 0;
            }
            List<string> gap = ShellGap();
            _gapMode = (cmp == 0 && gap.Count > 0) ? 1 : 0;
            if (cmp == 0 && _gapMode == 0)
            {
                Set("status", "latest");
                Set("msg", "up_to_date");
                Save();
                return 0;
            }
            if (_gapMode == 1)
            {
                Set("gap", gap.Count.ToString(CultureInfo.InvariantCulture));
                Set("msg", "shell_gap");
                Save();
            }

            // ---- what changed between the two versions
            if (_remoteText == "")
            {
                try { _remoteText = GetRemoteText(_versionUrl, 6); }
                catch { _remoteText = ""; }
            }
            Set("notes", NotesText(_remoteText, Get("local"), Get("remote"), 6000));
            Save();

            // The share can announce a version but cannot hand over the file. A gap fill always
            // downloads (the default repository package is the one carrying ui\ and the root shell).
            if (Get("source") == "cloud" && !_pkgExplicit && _gapMode == 0)
            {
                Set("status", "manual");
                Set("msg", "manual_update");
                Save();
                return 0;
            }
            if (!string.Equals(_mode, "apply", StringComparison.OrdinalIgnoreCase))
            {
                Set("status", "available");
                if (_gapMode == 0) { Set("msg", "update_available"); }
                Save();
                return 0;
            }
            return Apply();
        }

        private int Apply()
        {
            if (Directory.Exists(_tmpRoot)) { Directory.Delete(_tmpRoot, true); }
            Directory.CreateDirectory(_tmpRoot);

            Set("status", "downloading");
            Set("msg", "downloading");
            Save();
            string zipPath = Path.Combine(_tmpRoot, "package.zip");
            Download(_packageUrl, zipPath, 600);
            if (!File.Exists(zipPath)) { throw new IOException("Download produced no file: " + _packageUrl); }
            FileInfo zi = new FileInfo(zipPath);
            if (zi.Length < 50000) { throw new IOException("Downloaded file is too small to be a release (" + zi.Length + " bytes): " + _packageUrl); }

            Set("status", "extracting");
            Set("msg", "extracting");
            Save();
            string stage = Path.Combine(_tmpRoot, "stage");
            ExtractZip(zipPath, stage);

            // A packed release wraps everything in one folder (the version folder); a hand-made zip may not.
            string[] topDirs = Directory.GetDirectories(stage);
            string[] topFiles = Directory.GetFiles(stage);
            string pkgRoot;
            if (topFiles.Length == 0 && topDirs.Length == 1 && Directory.Exists(Path.Combine(topDirs[0], "app")))
            {
                pkgRoot = topDirs[0];
            }
            else if (Directory.Exists(Path.Combine(stage, "app")))
            {
                pkgRoot = stage;
            }
            else
            {
                throw new InvalidOperationException("The package does not look like a toolbox release (no app folder inside).");
            }
            if (Directory.GetFiles(Path.Combine(pkgRoot, "app"), "*.hta").Length == 0)
            {
                throw new InvalidOperationException("The package has no .hta under app\\.");
            }

            // The version came from one source and the package from another, so the package must not
            // install something older than the player was just told about.
            string pkgNotes = Path.Combine(pkgRoot, "CHANGELOG.md");
            string pkgVer = File.Exists(pkgNotes) ? VersionFromText(File.ReadAllText(pkgNotes, Encoding.UTF8)) : "";
            if (pkgVer != "" && CompareVersion(pkgVer, Get("remote")) < 0)
            {
                Set("status", "error");
                Set("msg", "package_stale");
                Set("detail", "The package source still offers " + pkgVer + " while the published version is " + Get("remote") + ".");
                Save();
                return 4;
            }
            if (pkgVer != "" && CompareVersion(pkgVer, Get("remote")) > 0) { Set("remote", pkgVer); }

            // The question bank is editable and importable, so a hand-edited copy is easy to lose.
            string tiku = Path.Combine(_root, "app\\ocr_tiku.txt");
            if (File.Exists(tiku))
            {
                try { File.Copy(tiku, Path.Combine(_dataDir, "ocr_tiku.prev.txt"), true); }
                catch { }
            }

            Set("status", "applying");
            Set("msg", "applying");
            Save();

            int copied = 0;
            List<string> failed = new List<string>();
            string[] files = Directory.GetFiles(pkgRoot, "*", SearchOption.AllDirectories);
            for (int i = 0; i < files.Length; i++)
            {
                string rel = files[i].Substring(pkgRoot.Length).TrimStart('\\', '/');
                if (!TakeFile(rel, files[i])) { continue; }
                CopyOne(pkgRoot, rel, ref copied, failed);
                Save();
            }

            Set("files", copied.ToString(CultureInfo.InvariantCulture));
            Set("status", "applied");
            if (failed.Count > 0)
            {
                Set("msg", "applied_with_warnings");
                Set("detail", "Could not replace: " + string.Join(" | ", failed.ToArray()));
            }
            else
            {
                Set("detail", "");
                if (_gapMode == 1)
                {
                    // The gap was measured before the download. A package built from the repository
                    // only carries the sources, so the compiled launcher (Toolbox.exe + the three
                    // WebView2 dlls) can still be missing: look again before claiming it is filled.
                    Set("msg", ShellGap().Count > 0 ? "shell_gap_partial" : "shell_gap_filled");
                }
                else { Set("msg", "applied"); }
            }
            Save();
            return 0;
        }

        // Whitelist, same as the script: the toolbox's own runtime files only, never app\data\.
        private static bool TakeFile(string rel, string full)
        {
            string low = rel.ToLowerInvariant();
            if (low.StartsWith("app\\data\\")) { return false; }
            if (Regex.IsMatch(rel, "^app\\\\[^\\\\]+\\.(hta|html)$", RegexOptions.IgnoreCase)) { return true; }
            if (Regex.IsMatch(rel, "^app\\\\ocr\\\\[^\\\\]+\\.ps1$", RegexOptions.IgnoreCase)) { return true; }
            if (low == "app\\ocr\\ghost_texts.txt") { return true; }
            if (low == "app\\ocr_tiku.txt") { return true; }
            if (Regex.IsMatch(rel, "^ui\\\\[^\\\\]+\\.(html|css|js)$", RegexOptions.IgnoreCase)) { return true; }
            if (Regex.IsMatch(rel, "^app\\\\shell\\\\[^\\\\]+\\.(exe|dll)$", RegexOptions.IgnoreCase)) { return true; }
            // The launcher lives at the toolbox root from 1.7.2 on, side by side with the three
            // WebView2 dlls. Only those four names: a package must not drop any other exe here.
            if (Regex.IsMatch(rel,
                "^(Toolbox\\.exe|WebView2Loader\\.dll|Microsoft\\.Web\\.WebView2\\.(Core|WinForms)\\.dll)$",
                RegexOptions.IgnoreCase)) { return true; }
            if (Regex.IsMatch(rel, "^[^\\\\]+\\.md$", RegexOptions.IgnoreCase)) { return true; }
            if (Regex.IsMatch(rel, "^[^\\\\]+\\.bat$", RegexOptions.IgnoreCase))
            {
                // The packing button marks itself with "gadget-devtool" and stays out of the payload.
                string head = "";
                try
                {
                    string[] lines = File.ReadAllLines(full, Encoding.Default);
                    head = string.Join("\n", new string[] { lines.Length > 0 ? lines[0] : "", lines.Length > 1 ? lines[1] : "" });
                }
                catch { }
                return head.IndexOf("gadget-devtool", StringComparison.OrdinalIgnoreCase) < 0;
            }
            if (low.StartsWith("docs\\") || low.StartsWith("tools\\")) { return true; }
            return false;
        }

        private void CopyOne(string pkgRoot, string rel, ref int copied, List<string> failed)
        {
            string src = Path.Combine(pkgRoot, rel);
            string dst = Path.Combine(_root, rel);
            try
            {
                string dir = Path.GetDirectoryName(dst);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) { Directory.CreateDirectory(dir); }
                File.Copy(src, dst, true);
                Tasks.Unblock(dst);
                copied++;
            }
            catch (Exception ex)
            {
                // A running exe cannot be overwritten, but Windows lets it be renamed: park the old
                // copy as .old and retry. The shell deletes leftover .old files on its next start.
                bool done = false;
                if (Regex.IsMatch(dst, "\\.(exe|dll)$", RegexOptions.IgnoreCase) && File.Exists(dst))
                {
                    string old = dst + ".old";
                    try
                    {
                        if (File.Exists(old)) { File.Delete(old); }
                        File.Move(dst, old);
                        File.Copy(src, dst, true);
                        Tasks.Unblock(dst);
                        copied++;
                        done = true;
                    }
                    catch { done = false; }
                }
                if (!done) { failed.Add(rel + ": " + ex.Message); }
            }
        }

        // Manual extraction: ZipArchive is in System.IO.Compression, and every entry is checked to
        // stay inside the target folder (old .NET versions let .. entries through).
        private static void ExtractZip(string zipPath, string target)
        {
            Directory.CreateDirectory(target);
            string full = Path.GetFullPath(target).TrimEnd('\\') + "\\";
            using (FileStream fs = File.OpenRead(zipPath))
            using (ZipArchive zip = new ZipArchive(fs, ZipArchiveMode.Read))
            {
                foreach (ZipArchiveEntry entry in zip.Entries)
                {
                    string name = entry.FullName.Replace('/', '\\');
                    if (name.EndsWith("\\")) { continue; }
                    string dest = Path.GetFullPath(Path.Combine(target, name));
                    if (!dest.StartsWith(full, StringComparison.OrdinalIgnoreCase))
                    {
                        throw new IOException("zip entry escapes the target folder: " + entry.FullName);
                    }
                    string dir = Path.GetDirectoryName(dest);
                    if (!string.IsNullOrEmpty(dir)) { Directory.CreateDirectory(dir); }
                    using (Stream input = entry.Open())
                    using (FileStream output = File.Create(dest))
                    {
                        input.CopyTo(output);
                    }
                }
            }
        }
    }

    // LAN share: a tiny read-only HTTP server so a phone on the same Wi-Fi can open the mobile
    // page without any file copying. It serves exactly one file (the biggest .html under app\)
    // plus /health: no directory listing, no writes, no PowerShell. The page shows
    // http://<lan ip>:<port>/ and a QR code for it.
    internal static class ShareServer
    {
        private const int FirstPort = 18733;
        private const int PortTries = 6;

        private static readonly object Gate = new object();
        private static TcpListener _listener;
        private static Thread _worker;
        private static string _root = "";
        private static int _port;

        public static Dictionary<string, object> Start(string root)
        {
            lock (Gate)
            {
                if (_listener == null) { Open(root); }
                return Info(true);
            }
        }

        public static Dictionary<string, object> Stop()
        {
            lock (Gate)
            {
                TcpListener l = _listener;
                _listener = null;
                _port = 0;
                if (l != null) { try { l.Stop(); } catch (Exception) { } }
                return Info(false);
            }
        }

        public static Dictionary<string, object> State()
        {
            lock (Gate) { return Info(_listener != null); }
        }

        private static Dictionary<string, object> Info(bool running)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["running"] = running;
            d["port"] = running ? _port : 0;
            d["urls"] = running ? UrlList(_port) : new List<string>();
            return d;
        }

        private static void Open(string root)
        {
            _root = root;
            Exception last = null;
            for (int i = 0; i < PortTries; i++)
            {
                int port = FirstPort + i;
                TcpListener l = null;
                try
                {
                    l = new TcpListener(IPAddress.Any, port);
                    l.Start();
                }
                catch (Exception ex)
                {
                    last = ex;
                    continue;
                }
                _listener = l;
                _port = port;
                _worker = new Thread(Loop);
                _worker.IsBackground = true;
                _worker.Name = "toolbox-share";
                _worker.Start();
                return;
            }
            throw new InvalidOperationException(
                "no free port for the phone page (" + FirstPort + "-" + (FirstPort + PortTries - 1) + ")", last);
        }

        private static void Loop()
        {
            while (true)
            {
                TcpListener l = _listener;
                if (l == null) { return; }
                TcpClient c;
                try { c = l.AcceptTcpClient(); }
                catch (Exception) { return; }
                try { Serve(c); }
                catch (Exception) { }
                finally { try { c.Close(); } catch (Exception) { } }
            }
        }

        private static void Serve(TcpClient c)
        {
            c.ReceiveTimeout = 4000;
            c.SendTimeout = 20000;
            NetworkStream ns = c.GetStream();
            string request = ReadLine(ns, 2048);
            if (request == null) { return; }
            // Read the rest of the request head before answering: closing a socket while received
            // bytes are still queued makes Windows send RST, and the browser drops the body.
            DrainHead(ns);
            string[] parts = request.Split(' ');
            if (parts.Length < 2)
            {
                Reply(ns, "400 Bad Request", "text/plain; charset=utf-8", "bad request", false);
                return;
            }
            string method = parts[0].ToUpperInvariant();
            if (method != "GET" && method != "HEAD")
            {
                Reply(ns, "405 Method Not Allowed", "text/plain; charset=utf-8", "only GET is served", method != "HEAD");
                return;
            }
            string path = parts[1];
            int q = path.IndexOf('?');
            if (q >= 0) { path = path.Substring(0, q); }
            bool body = method != "HEAD";

            if (path == "/health")
            {
                Reply(ns, "200 OK", "text/plain; charset=utf-8", "ok", body);
                return;
            }
            if (path != "/" && path != "/m" && path != "/index.html")
            {
                Reply(ns, "404 Not Found", "text/plain; charset=utf-8", "not found", body);
                return;
            }

            string page = FindPage();
            if (page == null)
            {
                Reply(ns, "503 Service Unavailable", "text/plain; charset=utf-8", "mobile page missing: app\\*.html", body);
                return;
            }
            byte[] html;
            try { html = File.ReadAllBytes(page); }
            catch (Exception ex)
            {
                Reply(ns, "500 Internal Server Error", "text/plain; charset=utf-8", ex.Message, body);
                return;
            }
            Reply(ns, "200 OK", "text/html; charset=utf-8", html, body);
        }

        // The mobile page is the biggest .html under app\ (the same rule the .hta launchers use),
        // so no Chinese file name has to appear in this ASCII source.
        private static string FindPage()
        {
            try
            {
                string appDir = Path.Combine(_root, "app");
                if (!Directory.Exists(appDir)) { return null; }
                string best = null;
                long bestSize = -1;
                string[] found = Directory.GetFiles(appDir, "*.html");
                for (int i = 0; i < found.Length; i++)
                {
                    long len = new FileInfo(found[i]).Length;
                    if (len > bestSize) { bestSize = len; best = found[i]; }
                }
                return best;
            }
            catch (Exception) { return null; }
        }

        private static List<string> UrlList(int port)
        {
            List<string> preferred = new List<string>();
            List<string> other = new List<string>();
            string suffix = ":" + port.ToString(CultureInfo.InvariantCulture) + "/";
            try
            {
                foreach (NetworkInterface ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up) { continue; }
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) { continue; }
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Tunnel) { continue; }
                    foreach (UnicastIPAddressInformation ua in ni.GetIPProperties().UnicastAddresses)
                    {
                        if (ua.Address.AddressFamily != AddressFamily.InterNetwork) { continue; }
                        string ip = ua.Address.ToString();
                        if (ip.StartsWith("127.", StringComparison.Ordinal)) { continue; }
                        if (ip.StartsWith("169.254.", StringComparison.Ordinal)) { continue; }
                        string url = "http://" + ip + suffix;
                        if (ip.StartsWith("192.168.", StringComparison.Ordinal) ||
                            ip.StartsWith("10.", StringComparison.Ordinal) ||
                            ip.StartsWith("172.", StringComparison.Ordinal)) { preferred.Add(url); }
                        else { other.Add(url); }
                    }
                }
            }
            catch (Exception) { }
            preferred.AddRange(other);
            return preferred;
        }

        private static void Reply(NetworkStream ns, string status, string type, string text, bool body)
        {
            Reply(ns, status, type, Encoding.UTF8.GetBytes(text), body);
        }

        private static void Reply(NetworkStream ns, string status, string type, byte[] payload, bool body)
        {
            string head = "HTTP/1.1 " + status + "\r\n" +
                "Content-Type: " + type + "\r\n" +
                "Content-Length: " + payload.Length.ToString(CultureInfo.InvariantCulture) + "\r\n" +
                "Cache-Control: no-store\r\n" +
                "Access-Control-Allow-Origin: *\r\n" +
                "Connection: close\r\n\r\n";
            byte[] hb = Encoding.ASCII.GetBytes(head);
            ns.Write(hb, 0, hb.Length);
            if (body && payload.Length > 0) { ns.Write(payload, 0, payload.Length); }
            ns.Flush();
        }

        // Read the remaining header lines (bounded) so nothing is left unread when we close.
        private static void DrainHead(NetworkStream ns)
        {
            for (int i = 0; i < 64; i++)
            {
                if (string.IsNullOrEmpty(ReadLine(ns, 4096))) { return; }
            }
        }

        // Single byte reads: a GET request line is tiny and this must not block waiting for a body.
        private static string ReadLine(Stream s, int max)
        {
            StringBuilder sb = new StringBuilder();
            byte[] one = new byte[1];
            while (sb.Length < max)
            {
                int n;
                try { n = s.Read(one, 0, 1); }
                catch (Exception) { return null; }
                if (n <= 0) { break; }
                if (one[0] == 10) { break; }
                if (one[0] != 13) { sb.Append((char)one[0]); }
            }
            return sb.Length == 0 ? null : sb.ToString();
        }
    }
}
