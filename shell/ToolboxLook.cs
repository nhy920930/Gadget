// Player-chosen background picture and window icon.
//
// Everything lands in app\data, next to the other state files, and the classic .hta reads the same
// config to paint the same background, so switching once changes both interfaces. The file is line
// based like the rest of app\data:
//
//   bg=ui_bg.jpg        file name inside app\data (never a path)
//   icon=ui_icon.ico
//
// Only the bare file name is stored: a hand edited config still cannot point the UI at a picture
// somewhere else on the disk. The page reaches the two files through a second virtual host mapping
// (toolbox-data.local -> app\data, see ShellForm.InitializeWebView), which is why the shell has to
// hand it a url instead of a path.
//
// The window icon is written as a real multi size .ico (same frames as tools\make-icon.ps1), so the
// taskbar, Alt+Tab and a desktop shortcut all stay sharp. The icon inside Toolbox.exe itself is a
// build time thing and does not change here.
//
// Keep this file ASCII (csc reads a BOM-less UTF-8 file as ANSI).

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace MengHuanToolbox
{
    internal static class Look
    {
        // Served by the shell's second virtual host mapping; a plain <img> / css background does not
        // need CORS, so the page can show a file that lives outside its own folder.
        internal const string DataHost = "toolbox-data.local";

        internal const string BackgroundFilter =
            "\u56fe\u7247\u6587\u4ef6|*.png;*.jpg;*.jpeg;*.bmp;*.gif|" +
            "\u6240\u6709\u6587\u4ef6|*.*";

        internal const string IconFilter =
            "\u56fe\u7247\u6587\u4ef6|*.png;*.jpg;*.jpeg;*.bmp;*.gif;*.ico|" +
            "\u6240\u6709\u6587\u4ef6|*.*";

        private const string ConfigName = "ui_look.txt";
        private const string BgStem = "ui_bg";
        private const string IconName = "ui_icon.ico";

        // Both interfaces have to be able to show the picture, and the classic .hta renders through
        // IE7: no webp / avif there, so only the formats both understand are accepted.
        private static readonly string[] BgExtensions = new string[] { ".png", ".jpg", ".jpeg", ".bmp", ".gif" };
        private static readonly string[] IconExtensions = new string[] { ".png", ".jpg", ".jpeg", ".bmp", ".gif", ".ico" };

        // Same list as tools\make-icon.ps1. 256 goes in as a PNG frame, the rest as 32bpp DIBs.
        private static readonly int[] IconSizes = new int[] { 16, 20, 24, 32, 40, 48, 64, 96, 128, 256 };

        internal static string DataDir(string root) { return Path.Combine(root, "app", "data"); }

        // The mapping and the file dialogs both need the folder to exist; a fresh install has no
        // app\data until something writes there.
        internal static string EnsureDataDir(string root)
        {
            string dir = DataDir(root);
            Directory.CreateDirectory(dir);
            return dir;
        }

        private static string ConfigPath(string root) { return Path.Combine(DataDir(root), ConfigName); }

        // ---- config ----------------------------------------------------------------

        private static Dictionary<string, string> ReadConfig(string root)
        {
            Dictionary<string, string> cfg = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                string p = ConfigPath(root);
                if (!File.Exists(p)) { return cfg; }
                foreach (string raw in File.ReadAllLines(p))
                {
                    string line = raw.Trim();
                    if (line.Length == 0 || line.StartsWith("#")) { continue; }
                    int eq = line.IndexOf('=');
                    if (eq <= 0) { continue; }
                    cfg[line.Substring(0, eq).Trim()] = line.Substring(eq + 1).Trim();
                }
            }
            catch { }
            return cfg;
        }

        private static void WriteConfig(string root, Dictionary<string, string> cfg)
        {
            EnsureDataDir(root);
            string bg = Get(cfg, "bg");
            string icon = Get(cfg, "icon");
            List<string> lines = new List<string>();
            if (bg != "") { lines.Add("bg=" + bg); }
            if (icon != "") { lines.Add("icon=" + icon); }
            // Rewritten through a temp file for the same reason the page's fs.write does it: a half
            // written config would look like "no background" on the next start. Nothing configured
            // means no file at all, so "default look" is a clean state.
            string p = ConfigPath(root);
            string tmp = p + ".tmp";
            if (lines.Count == 0)
            {
                if (File.Exists(p)) { File.Delete(p); }
                return;
            }
            File.WriteAllText(tmp, string.Join("\r\n", lines.ToArray()) + "\r\n");
            if (File.Exists(p)) { File.Delete(p); }
            File.Move(tmp, p);
        }

        private static string Get(Dictionary<string, string> cfg, string key)
        {
            string v;
            return cfg.TryGetValue(key, out v) && v != null ? v.Trim() : "";
        }

        // A config value is a bare file name; anything that could walk out of app\data is dropped.
        private static string SafeName(string name)
        {
            string n = (name == null ? "" : name.Trim());
            if (n == "" || n == "." || n == "..") { return ""; }
            if (n.IndexOf('\\') >= 0 || n.IndexOf('/') >= 0 || n.IndexOf(':') >= 0) { return ""; }
            return n;
        }

        private static string ExistingFile(string root, string name)
        {
            string n = SafeName(name);
            if (n == "") { return null; }
            string p = Path.Combine(DataDir(root), n);
            return File.Exists(p) ? p : null;
        }

        internal static string BackgroundPath(string root) { return ExistingFile(root, Get(ReadConfig(root), "bg")); }

        internal static string IconPath(string root) { return ExistingFile(root, Get(ReadConfig(root), "icon")); }

        // ---- state handed to the page ----------------------------------------------

        // { bg, bgUrl, icon }: names for the dialog text and a cache busting url for the background
        // (the file keeps its name when the player swaps the picture, so the url needs the stamp).
        internal static Dictionary<string, object> State(string root)
        {
            Dictionary<string, string> cfg = ReadConfig(root);
            string bgName = Get(cfg, "bg");
            string iconName = Get(cfg, "icon");
            string bgPath = ExistingFile(root, bgName);
            string iconPath = ExistingFile(root, iconName);

            Dictionary<string, object> d = new Dictionary<string, object>();
            d["bg"] = bgPath == null ? "" : bgName;
            d["bgUrl"] = bgPath == null ? "" : "https://" + DataHost + "/" + Uri.EscapeDataString(bgName) +
                "?v=" + File.GetLastWriteTimeUtc(bgPath).Ticks.ToString(CultureInfo.InvariantCulture);
            d["icon"] = iconPath == null ? "" : iconName;
            return d;
        }

        // ---- picking ---------------------------------------------------------------

        // Copies the picture into app\data under a fixed stem: the old one is removed first so a
        // png -> jpg swap does not leave a file nobody references behind.
        internal static Dictionary<string, object> PickBackground(string root, string source)
        {
            string ext = Path.GetExtension(source).ToLowerInvariant();
            if (Array.IndexOf(BgExtensions, ext) < 0) { throw new InvalidOperationException(BadPicture); }

            string dir = EnsureDataDir(root);
            foreach (string old in Directory.GetFiles(dir, BgStem + ".*"))
            {
                try { File.Delete(old); } catch { }
            }
            string name = BgStem + ext;
            File.Copy(source, Path.Combine(dir, name), true);

            Dictionary<string, string> cfg = ReadConfig(root);
            cfg["bg"] = name;
            WriteConfig(root, cfg);
            return State(root);
        }

        internal static Dictionary<string, object> ClearBackground(string root)
        {
            Dictionary<string, string> cfg = ReadConfig(root);
            cfg.Remove("bg");
            WriteConfig(root, cfg);
            foreach (string old in Directory.GetFiles(EnsureDataDir(root), BgStem + ".*"))
            {
                try { File.Delete(old); } catch { }
            }
            return State(root);
        }

        internal static Dictionary<string, object> PickIcon(string root, string source)
        {
            string ext = Path.GetExtension(source).ToLowerInvariant();
            if (Array.IndexOf(IconExtensions, ext) < 0) { throw new InvalidOperationException(BadPicture); }

            string dest = Path.Combine(EnsureDataDir(root), IconName);
            if (ext == ".ico")
            {
                // Already an icon: keep its own frames, they are at least as good as a rebuild from
                // whatever single size this class would pick.
                using (Icon probe = new Icon(source)) { }
                File.WriteAllBytes(dest, File.ReadAllBytes(source));
            }
            else
            {
                File.WriteAllBytes(dest, BuildIco(source));
            }

            Dictionary<string, string> cfg = ReadConfig(root);
            cfg["icon"] = IconName;
            WriteConfig(root, cfg);
            RefreshShortcut(root);
            return State(root);
        }

        internal static Dictionary<string, object> ClearIcon(string root)
        {
            Dictionary<string, string> cfg = ReadConfig(root);
            cfg.Remove("icon");
            WriteConfig(root, cfg);
            try { File.Delete(Path.Combine(DataDir(root), IconName)); } catch { }
            RefreshShortcut(root);
            return State(root);
        }

        // Both settings at once: the modal's "restore defaults" ends in the same state as a fresh
        // install (default gradient, stock chest icon, shortcut icon back to the exe).
        internal static Dictionary<string, object> Reset(string root)
        {
            Dictionary<string, string> cfg = ReadConfig(root);
            cfg.Remove("bg");
            cfg.Remove("icon");
            WriteConfig(root, cfg);
            foreach (string old in Directory.GetFiles(EnsureDataDir(root), BgStem + ".*"))
            {
                try { File.Delete(old); } catch { }
            }
            try { File.Delete(Path.Combine(DataDir(root), IconName)); } catch { }
            RefreshShortcut(root);
            return State(root);
        }

        private const string BadPicture = "\u8fd9\u5f20\u56fe\u7247\u8bfb\u4e0d\u51fa\u6765\uff0c\u6362\u4e00\u5f20\u8bd5\u8bd5";

        // ---- desktop shortcut ------------------------------------------------------

        internal static string ShortcutPath()
        {
            string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            if (string.IsNullOrEmpty(desktop)) { return null; }
            return Path.Combine(desktop, "\u68a6\u5e7b\u5de5\u5177\u7bb1.lnk");
        }

        // A shortcut made while a custom icon was set keeps pointing at the ico; after a clear that
        // file is gone, so rewrite it and let Windows fall back to the exe icon.
        private static void RefreshShortcut(string root)
        {
            try
            {
                string lnk = ShortcutPath();
                if (lnk != null && File.Exists(lnk)) { MakeShortcut(root); }
            }
            catch { }
        }

        // WScript.Shell through late binding: the shell exe stays free of a COM interop assembly.
        internal static string MakeShortcut(string root)
        {
            string lnk = ShortcutPath();
            if (lnk == null) { throw new InvalidOperationException("no desktop folder"); }
            string icon = IconPath(root);
            if (icon == null) { icon = Application.ExecutablePath; }

            Type type = Type.GetTypeFromProgID("WScript.Shell");
            if (type == null) { throw new InvalidOperationException("WScript.Shell unavailable"); }
            object shell = null;
            object sc = null;
            try
            {
                shell = Activator.CreateInstance(type);
                sc = type.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnk });
                Type com = sc.GetType();
                com.InvokeMember("TargetPath", BindingFlags.SetProperty, null, sc, new object[] { Application.ExecutablePath });
                com.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, sc, new object[] { root });
                com.InvokeMember("IconLocation", BindingFlags.SetProperty, null, sc, new object[] { icon + ",0" });
                com.InvokeMember("Description", BindingFlags.SetProperty, null, sc,
                    new object[] { "\u68a6\u5e7b\u5de5\u5177\u7bb1\u5feb\u6377\u65b9\u5f0f" });
                com.InvokeMember("Save", BindingFlags.InvokeMethod, null, sc, null);
            }
            finally
            {
                if (sc != null) { Marshal.ReleaseComObject(sc); }
                if (shell != null) { Marshal.ReleaseComObject(shell); }
            }
            return lnk;
        }

        // ---- png/jpg -> ico --------------------------------------------------------

        private static byte[] BuildIco(string source)
        {
            Bitmap master = null;
            try
            {
                using (Bitmap raw = new Bitmap(source))
                {
                    master = Square(raw);
                }
            }
            catch (Exception)
            {
                throw new InvalidOperationException(BadPicture);
            }

            try
            {
                List<byte[]> frames = new List<byte[]>(IconSizes.Length);
                for (int i = 0; i < IconSizes.Length; i++)
                {
                    frames.Add(Frame(master, IconSizes[i]));
                }

                int count = frames.Count;
                int offset = 6 + 16 * count;
                using (MemoryStream ms = new MemoryStream())
                {
                    using (BinaryWriter bw = new BinaryWriter(ms))
                    {
                        bw.Write((short)0);
                        bw.Write((short)1);
                        bw.Write((short)count);
                        for (int i = 0; i < count; i++)
                        {
                            // 256 does not fit a byte and is stored as 0 (the convention the format
                            // uses for "the big one").
                            byte dim = IconSizes[i] >= 256 ? (byte)0 : (byte)IconSizes[i];
                            bw.Write(dim);
                            bw.Write(dim);
                            bw.Write((byte)0);
                            bw.Write((byte)0);
                            bw.Write((short)1);
                            bw.Write((short)32);
                            bw.Write(frames[i].Length);
                            bw.Write(offset);
                            offset += frames[i].Length;
                        }
                        for (int i = 0; i < count; i++)
                        {
                            bw.Write(frames[i], 0, frames[i].Length);
                        }
                        bw.Flush();
                    }
                    return ms.ToArray();
                }
            }
            finally
            {
                master.Dispose();
            }
        }

        // An icon is square: crop the middle of the picture instead of squashing a photo.
        private static Bitmap Square(Bitmap raw)
        {
            int side = Math.Min(raw.Width, raw.Height);
            Rectangle src = new Rectangle((raw.Width - side) / 2, (raw.Height - side) / 2, side, side);
            Bitmap master = new Bitmap(1024, 1024, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(master))
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.CompositingQuality = CompositingQuality.HighQuality;
                g.DrawImage(raw, new Rectangle(0, 0, 1024, 1024), src, GraphicsUnit.Pixel);
            }
            return master;
        }

        private static byte[] Frame(Bitmap master, int size)
        {
            using (Bitmap bmp = new Bitmap(size, size, PixelFormat.Format32bppArgb))
            {
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    // SourceCopy: a plain draw would blend the transparent border into the pixels
                    // around it and leave a halo once the icon sits on a dark taskbar.
                    g.CompositingMode = CompositingMode.SourceCopy;
                    g.DrawImage(master, 0, 0, size, size);
                }
                if (size >= 256)
                {
                    using (MemoryStream ms = new MemoryStream())
                    {
                        bmp.Save(ms, ImageFormat.Png);
                        return ms.ToArray();
                    }
                }
                return Dib(bmp);
            }
        }

        // A DIB frame: 40 byte header with the height doubled, the 32bpp rows bottom up, then a 1bpp
        // AND mask of zeros (the alpha channel does the shaping).
        private static byte[] Dib(Bitmap bmp)
        {
            int w = bmp.Width;
            int h = bmp.Height;
            BitmapData data = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            byte[] pixels = new byte[data.Stride * h];
            Marshal.Copy(data.Scan0, pixels, 0, pixels.Length);
            bmp.UnlockBits(data);

            int maskRow = ((w + 31) / 32) * 4;
            int xorSize = w * h * 4;
            int andSize = maskRow * h;

            using (MemoryStream ms = new MemoryStream())
            {
                using (BinaryWriter bw = new BinaryWriter(ms))
                {
                    bw.Write(40);
                    bw.Write(w);
                    bw.Write(h * 2);
                    bw.Write((short)1);
                    bw.Write((short)32);
                    bw.Write(0);
                    bw.Write(xorSize + andSize);
                    bw.Write(0);
                    bw.Write(0);
                    bw.Write(0);
                    bw.Write(0);
                    for (int y = h - 1; y >= 0; y--)
                    {
                        bw.Write(pixels, y * data.Stride, w * 4);
                    }
                    bw.Write(new byte[andSize]);
                    bw.Flush();
                }
                return ms.ToArray();
            }
        }
    }
}
