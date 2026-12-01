param(
    [string]$ProcName = '',
    [string]$TikuFile = '',
    [string]$OutFile = "$env:TEMP\gadget_ocr_result.txt",
    [string]$ShotFile = '',
    [int]$RelX = -1,
    [int]$RelY = -1,
    [int]$RelW = 0,
    [int]$RelH = 0,
    [double]$Scale = 2.0,
    [int]$TopN = 3,
    [int]$Watch = 0,
    [string]$StopFile = '',
    [string]$PidFile = '',
    # Realtime only: paint the recognized answer as a passthrough banner over the game client.
    # -NoOverlay keeps the plain behaviour (headless runs, checks that only want the result file).
    [switch]$NoOverlay,
    # Proof screenshot of the banner, rendered off the same paint routine (no client needed).
    [string]$OverlayShot = ''
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$cs = @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class GadgetWin
{
    public delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool at);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int n);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
    [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int i, int v);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vk);

    // Answer banner styles: topmost, click-through, never activated, no taskbar entry
    public const int GWL_EXSTYLE = -20;
    public const int WS_EX_TRANSPARENT = 0x00000020;
    public const int WS_EX_TOOLWINDOW = 0x00000080;
    public const int WS_EX_NOACTIVATE = 0x08000000;
    public const uint SWP_NOSIZE = 0x0001;
    public const uint SWP_NOMOVE = 0x0002;
    public const uint SWP_NOACTIVATE = 0x0010;
    public const uint SWP_SHOWWINDOW = 0x0040;
    public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    public static string Title(IntPtr h)
    {
        StringBuilder sb = new StringBuilder(1024);
        GetWindowTextW(h, sb, 1024);
        return sb.ToString();
    }

    // Browser windows often carry the game name in their title (searching guides), so they must never be picked
    static bool IsBrowserProcess(string pn)
    {
        if (pn == null || pn.Length == 0) return false;
        string[] bad = new string[] {
            "msedge", "chrome", "firefox", "iexplore", "opera", "brave", "vivaldi",
            "360se", "360chrome", "360se6", "qqbrowser", "sogouexplorer", "maxthon",
            "ucbrowser", "msedgewebview2", "applicationframehost"
        };
        string n = pn.ToLowerInvariant();
        for (int i = 0; i < bad.Length; i++) if (n == bad[i]) return true;
        return false;
    }

    public static IntPtr FindGame(string procName, string brand, string exclude)
    {
        IntPtr best = IntPtr.Zero, bestMin = IntPtr.Zero;
        long bestArea = 0;
        // Titles containing ONLINE (e.g. "MengHuan XiYou ONLINE - (...)") identify the game client window
        IntPtr online = IntPtr.Zero, onlineMin = IntPtr.Zero;
        long onlineArea = 0;
        EnumWindows(delegate(IntPtr h, IntPtr l)
        {
            if (!IsWindowVisible(h)) return true;
            string title = Title(h);
            if (title.Length == 0) return true;
            if (exclude.Length > 0 && title.IndexOf(exclude, StringComparison.Ordinal) >= 0) return true;
            if (brand.Length > 0 && title.IndexOf(brand, StringComparison.Ordinal) < 0) return true;
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            string pn = "";
            try { pn = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch { }
            if (procName.Length > 0)
            {
                if (!string.Equals(pn, procName, StringComparison.OrdinalIgnoreCase)) return true;
            }
            else if (IsBrowserProcess(pn)) return true;
            RECT r;
            if (!GetWindowRect(h, out r)) return true;
            long w = r.Right - r.Left;
            long hh = r.Bottom - r.Top;
            // Minimized windows report a tiny rect, so the size gate only applies to normal windows
            bool min = IsIconic(h);
            if (!min && (w < 320 || hh < 240)) return true;
            long area = w * hh;
            if (title.IndexOf("ONLINE", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                if (min) { if (onlineMin == IntPtr.Zero) onlineMin = h; }
                else if (area > onlineArea) { onlineArea = area; online = h; }
            }
            if (min) { if (bestMin == IntPtr.Zero) bestMin = h; }
            else if (area > bestArea) { bestArea = area; best = h; }
            return true;
        }, IntPtr.Zero);
        if (online != IntPtr.Zero) return online;
        if (onlineMin != IntPtr.Zero) return onlineMin;
        if (best != IntPtr.Zero) return best;
        return bestMin;
    }

    // Foreground helpers: the realtime loop only captures while the game owns the foreground,
    // so it can tell "same process" apart from "another window of the game client" (e.g. IME popup)
    public static bool SameProcess(IntPtr a, IntPtr b)
    {
        if (a == IntPtr.Zero || b == IntPtr.Zero) return false;
        if (a == b) return true;
        uint pa, pb;
        GetWindowThreadProcessId(a, out pa);
        GetWindowThreadProcessId(b, out pb);
        return pa == pb;
    }

    public static void ForceForeground(IntPtr h)
    {
        if (h == IntPtr.Zero) return;
        // Restored windows need a moment before the screen contents are stable enough to grab
        if (IsIconic(h)) { ShowWindow(h, 9); System.Threading.Thread.Sleep(180); }
        IntPtr fg = GetForegroundWindow();
        uint p1, p2;
        uint t1 = GetWindowThreadProcessId(fg, out p1);
        uint t2 = GetWindowThreadProcessId(h, out p2);
        if (t1 != t2) AttachThreadInput(t1, t2, true);
        BringWindowToTop(h);
        SetForegroundWindow(h);
        if (t1 != t2) AttachThreadInput(t1, t2, false);
    }
}

public class GadgetMatch
{
    static bool Keep(char c)
    {
        return char.IsLetterOrDigit(c) || c == '%' || c == '+' || c == '-';
    }

    public static string Norm(string s)
    {
        if (s == null) return "";
        StringBuilder sb = new StringBuilder(s.Length);
        for (int i = 0; i < s.Length; i++)
        {
            char c = s[i];
            if (Keep(c)) sb.Append(char.ToLowerInvariant(c));
        }
        return sb.ToString();
    }

    static HashSet<string> Grams(string s)
    {
        HashSet<string> set = new HashSet<string>();
        if (s.Length == 0) return set;
        if (s.Length <= 2) { set.Add(s); return set; }
        for (int i = 0; i + 1 < s.Length; i++) set.Add(s.Substring(i, 2));
        return set;
    }

    static double Dice(HashSet<string> a, HashSet<string> b)
    {
        if (a.Count == 0 || b.Count == 0) return 0.0;
        int inter = 0;
        foreach (string g in a) { if (b.Contains(g)) inter++; }
        return 2.0 * inter / (a.Count + b.Count);
    }

    static int AnswerLine(string[] normLines, string answer)
    {
        string na = Norm(answer);
        if (na.Length == 0) return -1;
        if (na.Length == 1)
        {
            char t = na[0];
            for (int i = 0; i < normLines.Length; i++)
            {
                string l = normLines[i];
                if (l.Length > 0 && l[0] == t) return i;
            }
            return -1;
        }
        for (int i = 0; i < normLines.Length; i++)
        {
            if (normLines[i].IndexOf(na, StringComparison.Ordinal) >= 0) return i;
        }
        return -1;
    }

    public static int CountTiku(string tikuText)
    {
        int c = 0;
        string[] raw = tikuText.Split(new char[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
        foreach (string r0 in raw)
        {
            string r = r0.Replace((char)0xFF5C, '|').Trim();
            if (r.Length == 0 || r[0] == '#') continue;
            int p = r.IndexOf('|');
            if (p < 0) p = r.IndexOf('\t');
            if (p <= 0) continue;
            if (Norm(r.Substring(0, p)).Length < 2) continue;
            c++;
        }
        return c;
    }

    public static string[] Run(string[] lines, string tikuText, int topN)
    {
        List<string> questions = new List<string>();
        List<string> answers = new List<string>();
        List<HashSet<string>> qgrams = new List<HashSet<string>>();

        string[] raw = tikuText.Split(new char[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
        foreach (string r0 in raw)
        {
            string r = r0.Replace((char)0xFF5C, '|').Trim();
            if (r.Length == 0 || r[0] == '#') continue;
            int p = r.IndexOf('|');
            if (p < 0) p = r.IndexOf('\t');
            if (p <= 0) continue;
            string q = r.Substring(0, p).Trim();
            string a = r.Substring(p + 1).Trim();
            string nq = Norm(q);
            if (nq.Length < 2) continue;
            questions.Add(q);
            answers.Add(a);
            qgrams.Add(Grams(nq));
        }

        int n = lines.Length;
        string[] normLines = new string[n];
        for (int i = 0; i < n; i++) normLines[i] = Norm(lines[i]);

        HashSet<string>[] single = new HashSet<string>[n];
        HashSet<string>[] pair = new HashSet<string>[n];
        for (int i = 0; i < n; i++)
        {
            single[i] = Grams(normLines[i]);
            if (i + 1 < n) pair[i] = Grams(normLines[i] + normLines[i + 1]);
            else pair[i] = single[i];
        }

        double[] scores = new double[questions.Count];
        int total = questions.Count;
        for (int k = 0; k < total; k++)
        {
            double best = 0;
            int qc = qgrams[k].Count;
            for (int i = 0; i < n; i++)
            {
                int sc = single[i].Count;
                if (sc > 0 && sc * 3 >= qc)
                {
                    double d1 = Dice(qgrams[k], single[i]);
                    if (d1 > best) best = d1;
                }
                double d2 = Dice(qgrams[k], pair[i]);
                if (d2 > best) best = d2;
                if (best >= 0.999) break;
            }
            scores[k] = best;
        }

        int[] order = new int[total];
        for (int i = 0; i < total; i++) order[i] = i;
        Array.Sort<int>(order, delegate(int x, int y) { return scores[y].CompareTo(scores[x]); });

        List<string> hits = new List<string>();
        for (int i = 0; i < order.Length && hits.Count < topN; i++)
        {
            int k = order[i];
            if (scores[k] < 0.40) break;
            int al = AnswerLine(normLines, answers[k]);
            hits.Add(scores[k].ToString("0.000") + "\t" + al + "\t" + questions[k] + "\t" + answers[k]);
        }
        return hits.ToArray();
    }
}
'@

# Cache compiled assembly: first run compiles to LocalAppData, later runs load it directly (saves ~1.6s)
$cacheDir = Join-Path $env:LOCALAPPDATA 'GadgetOcr'
if (-not (Test-Path -LiteralPath $cacheDir)) { [void](New-Item -ItemType Directory -Path $cacheDir -Force) }
$srcHash = (Get-FileHash -LiteralPath $PSCommandPath -Algorithm MD5).Hash
$dllPath = Join-Path $cacheDir ('gadget_ocr_' + $srcHash + '.dll')
$loaded = $false
if (Test-Path -LiteralPath $dllPath) {
    try { Add-Type -Path $dllPath; $loaded = $true } catch { $loaded = $false }
}
if (-not $loaded) {
    try {
        Add-Type -TypeDefinition $cs -OutputAssembly $dllPath -OutputType Library -ErrorAction Stop
        Add-Type -Path $dllPath
    } catch {
        Add-Type -TypeDefinition $cs
    }
}

$brand = -join ([char]0x68A6, [char]0x5E7B, [char]0x897F, [char]0x6E38)
$exclude = -join ([char]0x804A, [char]0x5929, [char]0x7A97, [char]0x53E3)
$meta = New-Object System.Collections.Generic.List[string]
$linesOut = New-Object System.Collections.Generic.List[string]
$hitOut = New-Object System.Collections.Generic.List[string]
$status = "ok"

# ---- realtime state (a one-shot run executes the loop body exactly once) ----
$engine = $null
$asTaskGeneric = $null
$tikuText = ""
$tikuCount = 0
$tikuLoaded = $false
$lastSig = ""
$lastLines = @()
$lastHits = @()
$lastThumb = $null
# Banner state: rank-1 score / runner-up answer survive ticks that reuse the last OCR result
$ovScore = 0
$ovAlt = ''
$runNo = 0
$swAll = $null
$swOcr = $null
$thumbSize = 24

function Write-Result {
    param([string]$Text)
    $sb = New-Object System.Text.StringBuilder
    foreach ($m in $meta) { [void]$sb.AppendLine("META`t" + $m) }
    foreach ($l in $linesOut) { [void]$sb.AppendLine("LINE`t" + $l) }
    foreach ($h in $hitOut) { [void]$sb.AppendLine("HIT`t" + $h) }
    $enc = New-Object System.Text.UTF8Encoding $false
    [System.IO.File]::WriteAllText($OutFile, $sb.ToString() + "EOF`t" + [DateTime]::Now.Ticks, $enc)
}

# 24x24 grayscale thumbnail: cheap frame signature for realtime mode (raw pixels are too noisy)
function Get-Thumb {
    param($bmp)
    $n = $thumbSize
    $small = New-Object System.Drawing.Bitmap $n, $n, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g3 = [System.Drawing.Graphics]::FromImage($small)
    $g3.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::Low
    $g3.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
    $g3.DrawImage($bmp, 0, 0, $n, $n)
    $g3.Dispose()
    # One LockBits + Marshal.Copy instead of 576 GetPixel calls: every extra tick pays this cost
    $rect = New-Object System.Drawing.Rectangle 0, 0, $n, $n
    $d = $small.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $px = New-Object byte[] ($d.Stride * $n)
    [System.Runtime.InteropServices.Marshal]::Copy($d.Scan0, $px, 0, $px.Length)
    $st = $d.Stride
    $small.UnlockBits($d)
    $small.Dispose()
    $arr = New-Object byte[] ($n * $n)
    $k = 0
    for ($y = 0; $y -lt $n; $y++) {
        $o = $y * $st
        for ($x = 0; $x -lt $n; $x++) {
            $arr[$k] = [byte][int](($px[$o] + $px[$o + 1] + $px[$o + 2]) / 3)
            $k++
            $o += 4
        }
    }
    return , $arr
}

# Compare against the frame we last OCR'd (not the previous frame), so slow drift still triggers
function Test-ThumbChanged {
    param($a, $b, [double]$minRatio)
    if ($null -eq $b -or $null -eq $a) { return $true }
    if ($b.Length -ne $a.Length) { return $true }
    $n = $a.Length
    $hit = 0
    for ($i = 0; $i -lt $n; $i++) {
        $d = [int]$a[$i] - [int]$b[$i]
        if ($d -gt 10 -or $d -lt -10) { $hit++ }
    }
    return (($hit / $n) -ge $minRatio)
}

function Await($op, $type) {
    if ($null -eq $script:asTaskGeneric) { throw "OCR_NO_LANGUAGE_PACK" }
    $asTask = $script:asTaskGeneric.MakeGenericMethod($type)
    $netTask = $asTask.Invoke($null, @($op))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
}

# Resolve the WinRT plumbing and the OCR engine once, then reuse it on every realtime tick
function Get-OcrEngine {
    if ($null -ne $script:engine) { return $script:engine }
    [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
    [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
    [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
    [Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
    [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
    $script:asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
            $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
        })[0]
    $e = $null
    try { $e = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language 'zh-Hans-CN')) } catch { }
    if ($null -eq $e) { $e = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
    if ($null -eq $e) { throw "OCR_NO_LANGUAGE_PACK" }
    $script:engine = $e
    return $e
}

$brandKey = $brand
if ($ProcName.Length -gt 0) { $brandKey = '' }
[void][GadgetWin]::SetProcessDPIAware()

# The bank only changes when the user edits it, so parse it once per process
if ($TikuFile.Length -gt 0 -and (Test-Path -LiteralPath $TikuFile)) {
    $tikuText = [System.IO.File]::ReadAllText($TikuFile, [System.Text.Encoding]::UTF8)
    $tikuCount = [GadgetMatch]::CountTiku($tikuText)
}
$tikuLoaded = $true

# A cropped answer box is static text, so a small change there is meaningful;
# the auto middle band still shows animated scenery behind the dialog, so it keeps the looser gate
$picked = ($RelW -gt 0 -and $RelH -gt 0 -and $RelX -ge 0 -and $RelY -ge 0)
$diffMin = 0.02
if ($picked) { $diffMin = 0.012 }

# No user-picked area: read only the middle band where the question dialog lives instead of the
# whole window. Measured on an 800x565 client the dialog spans 132..672 x 337..505, i.e. 16%~84%
# wide and 60%~89% high; the band below is centered and slightly more generous so other
# resolutions / UI scales still fit, while the top HUD, task panel and bottom bar stay out.
$autoL = 0.10; $autoW = 0.80; $autoT = 0.46; $autoH = 0.48

if ($Watch -gt 0 -and $PidFile.Length -gt 0) {
    try { [System.IO.File]::WriteAllText($PidFile, [string]$PID, (New-Object System.Text.UTF8Encoding $false)) } catch { }
}

# ---------------------------------------------------------------- answer banner
# Realtime mode paints the answer on a passthrough banner pinned over the game client: while a
# question is up, the answer is the only thing worth looking at. Same window recipe as
# ghost_monitor.ps1 (topmost + NOACTIVATE + TRANSPARENT + TOOLWINDOW): the watcher only captures
# while the client owns the foreground, so the banner must never take the focus or swallow a click.
$lblAnswer = -join ([char]0x7B54, [char]0x6848)     # 'answer'
$lblQuestion = -join ([char]0x9898, [char]0x76EE)   # 'question'
$lblAlt = -join ([char]0x5907, [char]0x9009)        # 'runner-up'
$lblScore = -join ([char]0x5339, [char]0x914D)      # 'match'
$colonChar = [string][char]0xFF1A
$dotChar = [string][char]0x00B7
# Waiting texts (the banner stays up while recognition runs): 'waiting for a question...', 'no bank
# match', plus the two hint lines underneath
$lblWait = -join ([char]0x7B49, [char]0x5F85, [char]0x9898, [char]0x76EE)
$lblNoMatch = -join ([char]0x672A, [char]0x5339, [char]0x914D, [char]0x5230, [char]0x9898, [char]0x5E93, [char]0x7B54, [char]0x6848)
$lblScanHint = -join ([char]0x5B9E, [char]0x65F6, [char]0x8BC6, [char]0x522B, [char]0x4E2D, [char]0xFF0C, [char]0x5207, [char]0x5230, [char]0x6E38, [char]0x620F, [char]0x7A97, [char]0x53E3, [char]0x7B54, [char]0x9898)
$lblTikuHint = -join ([char]0x8BC6, [char]0x522B, [char]0x4E2D, [char]0xFF0C, [char]0x53EF, [char]0x70B9, [char]0x7F51, [char]0x9875, [char]0x641C, [char]0x7D22, [char]0x6216, [char]0x8865, [char]0x8FDB, [char]0x9898, [char]0x5E93)

$script:ovTitle = ''
$script:ovSub = ''
$script:ovGeo = ''
$script:ovSig = ''
$script:ovShown = $false
$script:ovW = 0
$script:ovH = 0
# Placement (screen coords), the client rect the banner is pinned to, and the tiny grip that carries
# it. The banner itself stays click-through; only the grip takes the mouse.
$script:ovX = 0
$script:ovY = 0
$script:ovWx = 0
$script:ovWy = 0
$script:ovWw = 0
$script:ovWh = 0
$script:ovCx = 0
$script:ovCy = 0
$script:ovCw = 0
$script:ovCh = 0
$script:ovDx = $null      # $null = default spot; otherwise the offset the user dragged it to
$script:ovDy = $null
$script:ovClickTicks = 0
# Drag in progress: the grip reports the mouse itself, these keep the press offset and the start spot
$script:ovDrag = $false
$script:ovDragOffX = 0
$script:ovDragOffY = 0
$script:ovDragStartX = 0
$script:ovDragStartY = 0
$script:ovGrip = $null
$script:ovGripX = 0
$script:ovGripY = 0
$script:ovGripW = 22
$script:ovGripH = 22
# Size the user pulled out with the corner grip ($null = fit the text); text scales with it
$script:ovFixW = $null
$script:ovFixH = $null
$script:ovResize = $false
$script:ovRzStartW = 0
$script:ovRzStartH = 0
$script:ovRzCursorX = 0
$script:ovRzCursorY = 0
$script:ovRzPrevFixW = $null
$script:ovRzPrevFixH = $null
$script:ovRzClickTicks = 0
$script:ovRzDown = 0
$script:ovRzGrip = $null
$script:ovRzGripX = 0
$script:ovRzGripY = 0
$script:ovRzGripW = 22
$script:ovRzGripH = 22
$script:ovBg = [System.Drawing.Color]::FromArgb(22, 102, 58)
$script:ovBgMid = [System.Drawing.Color]::FromArgb(146, 100, 18)
$script:ovBgLow = [System.Drawing.Color]::FromArgb(150, 52, 44)
$script:ovBgWait = [System.Drawing.Color]::FromArgb(48, 54, 62)
# Look picked in the toolbox, stored in the same cfg file as the spot / size so it can change while
# the watcher runs: banner opacity (0.25..1) and an optional flat background ($null = score colours)
$script:ovAlpha = 0.92
$script:ovBgPick = $null
# Text colour picked in the toolbox ($null = the default white / light grey pair)
$script:ovFgPick = $null
# Extra size multiplier picked in the toolbox (0.6..2.0): 1.0 keeps the size that fits the banner
$script:ovFontScale = 1.0
# Rounded corners and the meta line under the answer are look options too
$script:ovRound = $true
$script:ovShowSub = $true
$script:ovLookTicks = 0
# Pixel units, not points: the banner keeps its geometry at any DPI (this process is DPI-aware)
$script:ovFontBig = New-Object System.Drawing.Font ('Microsoft YaHei', 26, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$script:ovFontSub = New-Object System.Drawing.Font ('Microsoft YaHei', 14, [System.Drawing.GraphicsUnit]::Pixel)
$script:ovFontTitle = $script:ovFontBig
$script:ovFontSubCur = $script:ovFontSub
# Fonts are rebuilt when the banner is resized, so keep one instance per pixel size
$script:ovFontCache = @{}
$script:ovScoreCur = 0
$script:brushTitle = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
$script:brushSub = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(230, 230, 230))
# Scratch surface for measuring strings before choosing the banner width / font
$script:measBmp = New-Object System.Drawing.Bitmap 1, 1
$script:measG = [System.Drawing.Graphics]::FromImage($script:measBmp)
$script:measG.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$script:sfTight = [System.Drawing.StringFormat]::GenericTypographic
$script:sfClip = New-Object System.Drawing.StringFormat
$script:sfClip.Trimming = [System.Drawing.StringTrimming]::EllipsisCharacter
$script:sfClip.FormatFlags = [System.Drawing.StringFormatFlags]::NoWrap
$script:sfClip.LineAlignment = [System.Drawing.StringAlignment]::Center

# Placement the user dragged to: stored as an offset inside the client (so the banner keeps following
# the game window) in app\data\ocr_overlay.txt. A missing / broken file just means "default spot".
$script:ovCfg = Join-Path (Split-Path -Parent $PSScriptRoot) 'data\ocr_overlay.txt'

# Opacity value out of the cfg (percent style numbers such as 0.55); $null when it is not a number
function ConvertTo-OverlayAlpha {
    param([string]$Raw)
    $v = 0.0
    if (-not [double]::TryParse($Raw.Trim(), [ref]$v)) { return $null }
    $v = [Math]::Round($v, 2)
    if ($v -lt 0.25) { $v = 0.25 }
    if ($v -gt 1.0) { $v = 1.0 }
    return $v
}

# Background out of the cfg as RRGGBB hex; $null when it is not 6 hex digits
function ConvertTo-OverlayColor {
    param([string]$Raw)
    $s = $Raw.Trim()
    if ($s.Length -ne 6) { return $null }
    $n = 0
    if (-not [int]::TryParse($s, [System.Globalization.NumberStyles]::HexNumber,
            [System.Globalization.CultureInfo]::InvariantCulture, [ref]$n)) { return $null }
    return [System.Drawing.Color]::FromArgb((($n -shr 16) -band 255), (($n -shr 8) -band 255), ($n -band 255))
}

# Every look key out of the cfg in one pass, so the first read and the per-tick check cannot drift
# apart. Anything missing or broken falls back to the default it replaces.
function Read-OverlayLook {
    param([string[]]$Lines)
    $r = @{ A = 0.92; Bg = $null; Fg = $null; Fs = 1.0; Round = $true; Sub = $true }
    foreach ($cl in @($Lines)) {
        $pp = ([string]$cl).Split('=')
        if ($pp.Count -ne 2) { continue }
        $k = $pp[0].Trim().ToLowerInvariant()
        $raw = $pp[1].Trim()
        if ($k -eq 'a') {
            $v = ConvertTo-OverlayAlpha $raw
            if ($null -ne $v) { $r.A = $v }
        } elseif ($k -eq 'bg') {
            $v = ConvertTo-OverlayColor $raw
            if ($null -ne $v) { $r.Bg = $v }
        } elseif ($k -eq 'fg') {
            $v = ConvertTo-OverlayColor $raw
            if ($null -ne $v) { $r.Fg = $v }
        } elseif ($k -eq 'fs') {
            $v = 0.0
            if ([double]::TryParse($raw, [ref]$v)) {
                if ($v -lt 0.6) { $v = 0.6 }
                if ($v -gt 2.0) { $v = 2.0 }
                $r.Fs = [Math]::Round($v, 2)
            }
        } elseif ($k -eq 'round') {
            $r.Round = ($raw -ne '0')
        } elseif ($k -eq 'sub') {
            $r.Sub = ($raw -ne '0')
        }
    }
    return $r
}

# Brushes follow the picked text colour; the meta line is the same hue a step dimmer
function Set-OverlayBrushes {
    if ($null -ne $script:brushTitle) { $script:brushTitle.Dispose() }
    if ($null -ne $script:brushSub) { $script:brushSub.Dispose() }
    if ($null -ne $script:ovFgPick) {
        $c = $script:ovFgPick
        $script:brushTitle = New-Object System.Drawing.SolidBrush $c
        $sr = [int]($c.R * 0.82); $sg = [int]($c.G * 0.82); $sb = [int]($c.B * 0.82)
        $script:brushSub = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb($sr, $sg, $sb))
    } else {
        $script:brushTitle = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
        $script:brushSub = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(230, 230, 230))
    }
}

if (Test-Path -LiteralPath $script:ovCfg) {
    try {
        $ovAll = [System.IO.File]::ReadAllLines($script:ovCfg)
        $ovLook = Read-OverlayLook $ovAll
        $script:ovAlpha = $ovLook.A
        $script:ovBgPick = $ovLook.Bg
        $script:ovFgPick = $ovLook.Fg
        $script:ovFontScale = $ovLook.Fs
        $script:ovRound = $ovLook.Round
        $script:ovShowSub = $ovLook.Sub
        foreach ($cl in $ovAll) {
            $pp = $cl.Split('=')
            if ($pp.Length -ne 2) { continue }
            $k = $pp[0].Trim().ToLowerInvariant()
            $raw = $pp[1].Trim()
            $v = 0
            if (-not [int]::TryParse($raw, [ref]$v)) { continue }
            if ($k -eq 'dx') { $script:ovDx = $v }
            if ($k -eq 'dy') { $script:ovDy = $v }
            if ($k -eq 'w') { $script:ovFixW = $v }
            if ($k -eq 'h') { $script:ovFixH = $v }
        }
    } catch { }
    # Both halves are needed: a lone dx is treated as "not set"
    if ($null -eq $script:ovDx -or $null -eq $script:ovDy) { $script:ovDx = $null; $script:ovDy = $null }
    if ($null -eq $script:ovFixW -or $null -eq $script:ovFixH) { $script:ovFixW = $null; $script:ovFixH = $null }
    # Remember the version already read, so the per-tick check has nothing to do until the file changes
    try { $script:ovLookTicks = [System.IO.File]::GetLastWriteTimeUtc($script:ovCfg).Ticks } catch { }
}

# A text colour saved by the toolbox wins over the default brushes built above
Set-OverlayBrushes

function Measure-TextWidth {
    param([string]$Text, $Font)
    if ($null -eq $Text -or $Text.Length -eq 0) { return 0 }
    $s = $script:measG.MeasureString($Text, $Font, (New-Object System.Drawing.SizeF 8000, 400), $script:sfTight)
    return [int][Math]::Ceiling($s.Width)
}

# Font for one pixel size, cached: a resize rebuilds the fonts on every mouse move
function Get-OverlayFont {
    param([int]$Size, [bool]$Bold)
    if ($Size -lt 8) { $Size = 8 }
    $key = [string]$Size
    if ($Bold) { $key = $key + 'b' } else { $key = $key + 'r' }
    $f = $script:ovFontCache[$key]
    if ($null -eq $f) {
        $st = [System.Drawing.FontStyle]::Regular
        if ($Bold) { $st = [System.Drawing.FontStyle]::Bold }
        $f = New-Object System.Drawing.Font ('Microsoft YaHei', $Size, $st, [System.Drawing.GraphicsUnit]::Pixel)
        $script:ovFontCache[$key] = $f
    }
    return $f
}

# Text follows the banner: 26px answer on the default 84px height, scaled by whichever side the user
# shrank first, then squeezed further until the answer actually fits the width
function Set-OverlayFonts {
    param([int]$W, [int]$H, [string]$Title)
    $sc = [Math]::Min($W / 280.0, $H / 84.0) * $script:ovFontScale
    if ($sc -lt 0.45) { $sc = 0.45 }
    if ($sc -gt 6.0) { $sc = 6.0 }
    $ts = [int][Math]::Round(26 * $sc)
    if ($ts -lt 9) { $ts = 9 }
    $pad = [int]([Math]::Max(10, $W * 0.03))
    $maxText = $W - $pad * 2
    for ($i = 0; $i -lt 4; $i++) {
        $need = Measure-TextWidth $Title (Get-OverlayFont $ts $true)
        if ($need -le $maxText -or $ts -le 9) { break }
        $ts = [int][Math]::Floor($ts * $maxText / $need)
        if ($ts -lt 9) { $ts = 9 }
    }
    $ss = [int][Math]::Round(14 * $sc)
    if ($ss -lt 8) { $ss = 8 }
    if ($ss -gt ($ts - 2)) { $ss = [Math]::Max(8, $ts - 2) }
    $script:ovFontTitle = Get-OverlayFont $ts $true
    $script:ovFontSubCur = Get-OverlayFont $ss $false
}

function Test-RectHit {
    param([int]$Ax, [int]$Ay, [int]$Aw, [int]$Ah, [int]$Bx, [int]$By, [int]$Bw, [int]$Bh)
    if ($Aw -le 0 -or $Ah -le 0 -or $Bw -le 0 -or $Bh -le 0) { return $false }
    return (($Ax -lt ($Bx + $Bw)) -and ($Bx -lt ($Ax + $Aw)) -and ($Ay -lt ($By + $Bh)) -and ($By -lt ($Ay + $Ah)))
}

# Where the banner may live: all screens together, not the game window. The spot is still stored as
# an offset inside the client so the banner keeps following the window, but the window is no longer
# a fence - parking the banner beside / above the game is the point of dragging it out.
function Get-OverlayScreenRect {
    $l = [GadgetWin]::GetSystemMetrics(76)
    $t = [GadgetWin]::GetSystemMetrics(77)
    $w = [GadgetWin]::GetSystemMetrics(78)
    $h = [GadgetWin]::GetSystemMetrics(79)
    return @{ L = $l; T = $t; R = ($l + $w); B = ($t + $h) }
}

# Default spot: centred on the client's top edge. A hand-picked read box that covers the top strip
# moves the banner to the bottom, otherwise the next capture would read the banner's own text back.
function Get-DefaultOverlayPos {
    param([int]$Wx, [int]$Wy, [int]$Ww, [int]$Wh, [int]$Ow, [int]$Oh, [int]$Cx, [int]$Cy, [int]$Cw, [int]$Ch)
    if ($Ww -le 0) { return @{ X = 40; Y = 40 } }
    $ox = $Wx + [int](($Ww - $Ow) / 2)
    $oy = $Wy + 10
    if (Test-RectHit $ox $oy $Ow $Oh $Cx $Cy $Cw $Ch) {
        $oy = $Wy + $Wh - $Oh - 10
        if ($oy -lt ($Wy + 10)) { $oy = $Wy + 10 }
    }
    return @{ X = $ox; Y = $oy }
}

# Rank-1 / rank-2 fields out of the HIT lines (rank \t score \t line \t question \t answer), so a
# tick that reuses the last OCR result can bring the banner back without re-running the match
function Get-TopHits {
    param($HitLines)
    $r = @{ Q = ''; A = ''; Score = 0; Alt = '' }
    foreach ($ln in @($HitLines)) {
        $p = ([string]$ln).Split("`t")
        if ($p.Length -lt 5) { continue }
        if ($p[0] -eq '1') {
            $r.Q = $p[3]
            $r.A = $p[4]
            $sc = 0.0
            [void][double]::TryParse($p[1], [ref]$sc)
            $r.Score = [int][Math]::Round(100 * $sc)
        } elseif ($p[0] -eq '2') {
            $r.Alt = $p[4]
        }
    }
    return $r
}

# Banner painting is shared by the live window and the proof screenshot
function Draw-AnswerBanner {
    param($g, [int]$w, [int]$h, $bg)
    if ($null -ne $bg) { $g.Clear($bg) }
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    # The answer sits in the upper part of the banner, the meta line below it; both centred in their
    # band, so a resized banner keeps looking balanced at any size
    $pad = [int]([Math]::Max(10, $w * 0.03))
    if ($script:ovShowSub -and $script:ovSub.Length -gt 0) {
        $split = [int]($h * 0.62)
        $tf = New-Object System.Drawing.RectangleF $pad, 0, ($w - $pad * 2), $split
        $sf = New-Object System.Drawing.RectangleF $pad, $split, ($w - $pad * 2), ($h - $split)
        $g.DrawString($script:ovTitle, $script:ovFontTitle, $script:brushTitle, $tf, $script:sfClip)
        $g.DrawString($script:ovSub, $script:ovFontSubCur, $script:brushSub, $sf, $script:sfClip)
    } else {
        $tf = New-Object System.Drawing.RectangleF $pad, 0, ($w - $pad * 2), $h
        $g.DrawString($script:ovTitle, $script:ovFontTitle, $script:brushTitle, $tf, $script:sfClip)
    }
}

# Corner shape: a rounded banner reads softer over a game screen, and the toolbox can switch it to
# a plain rectangle. Rebuilt only when the paint signature changes.
function Set-OverlayCorners {
    param([int]$W, [int]$H)
    if ($null -eq $script:form) { return }
    $old = $script:form.Region
    if (-not $script:ovRound) {
        $script:form.Region = $null
    } else {
        $r = [Math]::Max(6, [int]([Math]::Min($W, $H) * 0.16))
        $d = $r * 2
        if ($d -gt $W) { $d = $W }
        if ($d -gt $H) { $d = $H }
        $p = New-Object System.Drawing.Drawing2D.GraphicsPath
        $p.AddArc(0, 0, $d, $d, 180, 90)
        $p.AddArc(($W - $d), 0, $d, $d, 270, 90)
        $p.AddArc(($W - $d), ($H - $d), $d, $d, 0, 90)
        $p.AddArc(0, ($H - $d), $d, $d, 90, 90)
        $p.CloseFigure()
        $script:form.Region = New-Object System.Drawing.Region $p
        $p.Dispose()
    }
    if ($null -ne $old) { $old.Dispose() }
}

$script:form = $null
if ($Watch -gt 0 -and -not $NoOverlay) {
    $f = New-Object System.Windows.Forms.Form
    $f.FormBorderStyle = 'None'
    $f.StartPosition = 'Manual'
    $f.ShowInTaskbar = $false
    $f.TopMost = $true
    $f.Opacity = $script:ovAlpha
    $f.BackColor = $script:ovBg
    $f.Text = 'GadgetOcrAnswer'
    # DoubleBuffered is protected on Control - reach it through reflection to avoid flicker on repaint
    try {
        $f.GetType().GetProperty('DoubleBuffered', [System.Reflection.BindingFlags]'Instance,NonPublic').SetValue($f, $true, $null)
    } catch { }
    $f.Add_Paint({
            param($sender, $e)
            Draw-AnswerBanner $e.Graphics $sender.ClientRectangle.Width $sender.ClientRectangle.Height $null
        })
    # Create the handle first so the no-activate / click-through styles are in place before the
    # first paint: the banner must never steal focus from the client that is being captured
    $null = $f.Handle
    $ex = [GadgetWin]::GetWindowLong($f.Handle, [GadgetWin]::GWL_EXSTYLE)
    $ex = $ex -bor [GadgetWin]::WS_EX_NOACTIVATE -bor [GadgetWin]::WS_EX_TRANSPARENT -bor [GadgetWin]::WS_EX_TOOLWINDOW
    [void][GadgetWin]::SetWindowLong($f.Handle, [GadgetWin]::GWL_EXSTYLE, $ex)
    $script:form = $f

    # Drag grip: a 22px square in the banner's top-left corner. It is the only part that takes the
    # mouse (no TRANSPARENT); the banner itself stays click-through so the game still gets every click.
    $h = New-Object System.Windows.Forms.Form
    $h.FormBorderStyle = 'None'
    $h.StartPosition = 'Manual'
    $h.ShowInTaskbar = $false
    $h.TopMost = $true
    $h.Opacity = 0.9
    $h.BackColor = [System.Drawing.Color]::FromArgb(28, 30, 32)
    $h.Text = 'GadgetOcrGrip'
    $h.Add_Paint({
            param($sender, $e)
            $gg = $e.Graphics
            $gw = $sender.ClientRectangle.Width
            $gh = $sender.ClientRectangle.Height
            $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(225, 255, 255, 255)), 2
            $x1 = [int]($gw / 2) - 5
            $x2 = [int]($gw / 2) + 5
            $yc = [int]($gh / 2)
            $gg.DrawLine($pen, $x1, ($yc - 4), $x2, ($yc - 4))
            $gg.DrawLine($pen, $x1, $yc, $x2, $yc)
            $gg.DrawLine($pen, $x1, ($yc + 4), $x2, ($yc + 4))
            $pen.Dispose()
        })
    $null = $h.Handle
    $hx = [GadgetWin]::GetWindowLong($h.Handle, [GadgetWin]::GWL_EXSTYLE)
    $hx = $hx -bor [GadgetWin]::WS_EX_NOACTIVATE -bor [GadgetWin]::WS_EX_TOOLWINDOW
    [void][GadgetWin]::SetWindowLong($h.Handle, [GadgetWin]::GWL_EXSTYLE, $hx)
    # The grip still receives mouse messages (it is not click-through, only no-activate), so the drag
    # rides on real window events: a press that lands while OCR is busy waits in the queue instead
    # of being missed by a poll.
    $h.Add_MouseDown({
            param($sender, $e)
            if ($e.Button -ne [System.Windows.Forms.MouseButtons]::Left) { return }
            $script:ovDrag = $true
            $script:ovDragOffX = $e.X
            $script:ovDragOffY = $e.Y
            $script:ovDragStartX = $script:ovX
            $script:ovDragStartY = $script:ovY
        })
    $h.Add_MouseMove({
            param($sender, $e)
            if (-not $script:ovDrag) { return }
            $sp = $sender.PointToScreen($e.Location)
            Move-AnswerOverlay ($sp.X - $script:ovDragOffX) ($sp.Y - $script:ovDragOffY)
        })
    $h.Add_MouseUp({
            param($sender, $e)
            if ($e.Button -ne [System.Windows.Forms.MouseButtons]::Left) { return }
            End-OverlayDrag
        })
    $script:ovGrip = $h

    # Resize grip: the same recipe in the bottom-right corner, so the banner can be pulled bigger or
    # smaller; the text inside is re-scaled to the new size on every move.
    $h2 = New-Object System.Windows.Forms.Form
    $h2.FormBorderStyle = 'None'
    $h2.StartPosition = 'Manual'
    $h2.ShowInTaskbar = $false
    $h2.TopMost = $true
    $h2.Opacity = 0.9
    $h2.BackColor = [System.Drawing.Color]::FromArgb(28, 30, 32)
    $h2.Text = 'GadgetOcrResize'
    $h2.Add_Paint({
            param($sender, $e)
            $gg = $e.Graphics
            $gw = $sender.ClientRectangle.Width
            $gh = $sender.ClientRectangle.Height
            $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(225, 255, 255, 255)), 2
            $gg.DrawLine($pen, ($gw - 5), ($gh - 13), ($gw - 13), ($gh - 5))
            $gg.DrawLine($pen, ($gw - 5), ($gh - 7), ($gw - 7), ($gh - 5))
            $pen.Dispose()
        })
    $null = $h2.Handle
    $rx = [GadgetWin]::GetWindowLong($h2.Handle, [GadgetWin]::GWL_EXSTYLE)
    $rx = $rx -bor [GadgetWin]::WS_EX_NOACTIVATE -bor [GadgetWin]::WS_EX_TOOLWINDOW
    [void][GadgetWin]::SetWindowLong($h2.Handle, [GadgetWin]::GWL_EXSTYLE, $rx)
    $h2.Add_MouseDown({
            param($sender, $e)
            if ($e.Button -ne [System.Windows.Forms.MouseButtons]::Left) { return }
            $sp = $sender.PointToScreen($e.Location)
            $script:ovRzDown = $script:ovRzDown + 1
            $script:ovResize = $true
            $script:ovRzStartW = $script:ovW
            $script:ovRzStartH = $script:ovH
            $script:ovRzPrevFixW = $script:ovFixW
            $script:ovRzPrevFixH = $script:ovFixH
            $script:ovRzCursorX = $sp.X
            $script:ovRzCursorY = $sp.Y
        })
    $h2.Add_MouseMove({
            param($sender, $e)
            if (-not $script:ovResize) { return }
            $sp = $sender.PointToScreen($e.Location)
            Resize-AnswerOverlay ($script:ovRzStartW + ($sp.X - $script:ovRzCursorX)) ($script:ovRzStartH + ($sp.Y - $script:ovRzCursorY))
        })
    $h2.Add_MouseUp({
            param($sender, $e)
            if ($e.Button -ne [System.Windows.Forms.MouseButtons]::Left) { return }
            End-OverlayResize
        })
    $script:ovRzGrip = $h2
}

function Show-AnswerOverlay {
    param([string]$Title, [string]$Sub, [int]$Score,
        [int]$Wx, [int]$Wy, [int]$Ww, [int]$Wh, [int]$Cx, [int]$Cy, [int]$Cw, [int]$Ch)
    if ($null -eq $script:form) { return }
    if ($Title.Length -eq 0) { Hide-AnswerOverlay; return }

    # Colour is the confidence at a glance: solid match / unsure / probably miss / still waiting.
    # A background picked in the toolbox replaces that with one flat colour, dimmed while waiting.
    $bg = $script:ovBgLow
    if ($Score -lt 0) { $bg = $script:ovBgWait }
    elseif ($Score -ge 85) { $bg = $script:ovBg } elseif ($Score -ge 60) { $bg = $script:ovBgMid }
    if ($null -ne $script:ovBgPick) {
        $bg = $script:ovBgPick
        if ($Score -lt 0) {
            $bg = [System.Drawing.Color]::FromArgb([int]($bg.R * 0.62), [int]($bg.G * 0.62), [int]($bg.B * 0.62))
        }
    }

    # A size the user pulled out with the corner grip wins; without one the banner fits the answer
    # (a narrow client must still fit, so the auto width is capped by the client). A size the user
    # picked is only capped by the screens, because it may be drawn outside the game window.
    $scr = Get-OverlayScreenRect
    $maxW = 760
    if ($Ww -gt 0) { $maxW = [Math]::Min(900, [Math]::Max(340, $Ww - 24)) }
    $maxH = 400
    if ($Wh -gt 0) { $maxH = [Math]::Min(400, [Math]::Max(120, $Wh - 24)) }
    if ($null -ne $script:ovFixW -and $null -ne $script:ovFixH) {
        $capW = [Math]::Min(900, [Math]::Max(200, $scr.R - $scr.L))
        $capH = [Math]::Min(400, [Math]::Max(52, $scr.B - $scr.T))
        $ow = [Math]::Min($capW, [Math]::Max(200, [int]$script:ovFixW))
        $oh = [Math]::Min($capH, [Math]::Max(52, [int]$script:ovFixH))
    } else {
        $bigFont = Get-OverlayFont ([int][Math]::Max(9, [Math]::Round(26 * $script:ovFontScale))) $true
        $need = Measure-TextWidth $Title $bigFont
        $needSub = 0
        if ($script:ovShowSub) {
            $subFont = Get-OverlayFont ([int][Math]::Max(8, [Math]::Round(14 * $script:ovFontScale))) $false
            $needSub = Measure-TextWidth $Sub $subFont
        }
        # +40 on the secondary line: measure vs. draw can differ a few pixels, and an answer that fits
        # must not show up as '...' just because of that
        $ow = [Math]::Max($need + 28, [Math]::Min($needSub + 40, 640))
        $ow = [Math]::Max($ow, 280)
        if ($ow -gt $maxW) { $ow = $maxW }
        $oh = 84
    }

    $script:ovWx = $Wx; $script:ovWy = $Wy; $script:ovWw = $Ww; $script:ovWh = $Wh
    $script:ovCx = $Cx; $script:ovCy = $Cy; $script:ovCw = $Cw; $script:ovCh = $Ch
    if ($null -ne $script:ovDx -and $Ww -gt 0) {
        # Where the user dragged it to: the offset is still kept inside the client, so the banner
        # keeps following the window, but the window is not a fence any more - only the screens are.
        $ox = $Wx + $script:ovDx
        $oy = $Wy + $script:ovDy
        $ox = [Math]::Max($scr.L, [Math]::Min($ox, $scr.R - $ow))
        $oy = [Math]::Max($scr.T, [Math]::Min($oy, $scr.B - $oh))
    } else {
        $pos = Get-DefaultOverlayPos $Wx $Wy $Ww $Wh $ow $oh $Cx $Cy $Cw $Ch
        $ox = $pos.X
        $oy = $pos.Y
    }

    $fgKey = ''
    if ($null -ne $script:ovFgPick) { $fgKey = $script:ovFgPick.ToArgb().ToString() }
    $sig = $Title + '|' + $Sub + '|' + $Score + '|' + $ox + ',' + $oy + ',' + $ow + 'x' + $oh + '|' + $bg.ToArgb() +
        '|' + $script:ovAlpha + '|' + $script:ovFontScale + '|' + $script:ovShowSub + '|' + $script:ovRound + '|' + $fgKey
    if ($sig -eq $script:ovSig -and $script:ovShown) { return }
    $script:ovSig = $sig
    $script:ovTitle = $Title
    $script:ovSub = $Sub
    $script:ovScoreCur = $Score
    Set-OverlayFonts $ow $oh $Title
    try { $script:form.Opacity = $script:ovAlpha } catch { }
    if ($script:form.BackColor.ToArgb() -ne $bg.ToArgb()) { $script:form.BackColor = $bg }
    [void][GadgetWin]::SetWindowPos($script:form.Handle, [GadgetWin]::HWND_TOPMOST, $ox, $oy, $ow, $oh,
        ([GadgetWin]::SWP_NOACTIVATE -bor [GadgetWin]::SWP_SHOWWINDOW))
    Set-OverlayCorners $ow $oh
    $script:ovShown = $true
    $script:ovW = $ow
    $script:ovH = $oh
    $script:ovX = $ox
    $script:ovY = $oy
    $script:ovGeo = $ox.ToString() + ',' + $oy + ',' + $ow + ',' + $oh
    Sync-OverlayGrip
    $script:form.Invalidate()
}

function Hide-AnswerOverlay {
    if ($null -eq $script:form) { return }
    if (-not $script:ovShown) { return }
    [void][GadgetWin]::SetWindowPos($script:form.Handle, [GadgetWin]::HWND_TOPMOST, 0, 0, 0, 0,
        ([GadgetWin]::SWP_NOACTIVATE -bor [GadgetWin]::SWP_NOMOVE -bor [GadgetWin]::SWP_NOSIZE -bor 0x0080))
    if ($null -ne $script:ovGrip) {
        [void][GadgetWin]::SetWindowPos($script:ovGrip.Handle, [GadgetWin]::HWND_TOPMOST, 0, 0, 0, 0,
            ([GadgetWin]::SWP_NOACTIVATE -bor [GadgetWin]::SWP_NOMOVE -bor [GadgetWin]::SWP_NOSIZE -bor 0x0080))
    }
    if ($null -ne $script:ovRzGrip) {
        [void][GadgetWin]::SetWindowPos($script:ovRzGrip.Handle, [GadgetWin]::HWND_TOPMOST, 0, 0, 0, 0,
            ([GadgetWin]::SWP_NOACTIVATE -bor [GadgetWin]::SWP_NOMOVE -bor [GadgetWin]::SWP_NOSIZE -bor 0x0080))
    }
    $script:ovShown = $false
    $script:ovGeo = ''
}

# Keep the grips glued to the banner's corners (move: top-left, resize: bottom-right)
function Sync-OverlayGrip {
    if ($null -eq $script:ovGrip) { return }
    if (-not $script:ovShown) { return }
    $gx = $script:ovX + 4
    $gy = $script:ovY + 4
    [void][GadgetWin]::SetWindowPos($script:ovGrip.Handle, [GadgetWin]::HWND_TOPMOST, $gx, $gy, $script:ovGripW, $script:ovGripH,
        ([GadgetWin]::SWP_NOACTIVATE -bor [GadgetWin]::SWP_SHOWWINDOW))
    $script:ovGripX = $gx
    $script:ovGripY = $gy
    if ($null -ne $script:ovRzGrip) {
        $rx = $script:ovX + $script:ovW - $script:ovRzGripW - 4
        $ry = $script:ovY + $script:ovH - $script:ovRzGripH - 4
        [void][GadgetWin]::SetWindowPos($script:ovRzGrip.Handle, [GadgetWin]::HWND_TOPMOST, $rx, $ry, $script:ovRzGripW, $script:ovRzGripH,
            ([GadgetWin]::SWP_NOACTIVATE -bor [GadgetWin]::SWP_SHOWWINDOW))
        $script:ovRzGripX = $rx
        $script:ovRzGripY = $ry
    }
}

# Move the banner (and its grip) to a screen position, kept inside the screens - which is more room
# than the game window, so it can be parked beside / above the client instead of on top of it
function Move-AnswerOverlay {
    param([int]$X, [int]$Y)
    if ($null -eq $script:form -or -not $script:ovShown) { return }
    $scr = Get-OverlayScreenRect
    $ox = [Math]::Max($scr.L, [Math]::Min($X, $scr.R - $script:ovW))
    $oy = [Math]::Max($scr.T, [Math]::Min($Y, $scr.B - $script:ovH))
    $script:ovX = $ox
    $script:ovY = $oy
    [void][GadgetWin]::SetWindowPos($script:form.Handle, [GadgetWin]::HWND_TOPMOST, $ox, $oy, 0, 0,
        ([GadgetWin]::SWP_NOACTIVATE -bor [GadgetWin]::SWP_NOSIZE -bor [GadgetWin]::SWP_SHOWWINDOW))
    $script:ovGeo = $ox.ToString() + ',' + $oy + ',' + $script:ovW + ',' + $script:ovH
    Sync-OverlayGrip
}

# Apply a pixel size to the banner: window, text scale and both grips follow. Capped by the room left
# on the screens, so growing it can never push the banner past the edge it currently sits at
function Apply-OverlaySize {
    param([int]$W, [int]$H)
    if ($null -eq $script:form -or -not $script:ovShown) { return }
    $scr = Get-OverlayScreenRect
    $maxW = [Math]::Min(900, [Math]::Max(200, $scr.R - $script:ovX))
    $maxH = [Math]::Min(400, [Math]::Max(52, $scr.B - $script:ovY))
    $nw = [Math]::Min($maxW, [Math]::Max(200, $W))
    $nh = [Math]::Min($maxH, [Math]::Max(52, $H))
    $script:ovW = $nw
    $script:ovH = $nh
    Set-OverlayFonts $nw $nh $script:ovTitle
    [void][GadgetWin]::SetWindowPos($script:form.Handle, [GadgetWin]::HWND_TOPMOST, $script:ovX, $script:ovY, $nw, $nh,
        ([GadgetWin]::SWP_NOACTIVATE -bor [GadgetWin]::SWP_SHOWWINDOW))
    $script:ovGeo = $script:ovX.ToString() + ',' + $script:ovY + ',' + $nw + ',' + $nh
    Sync-OverlayGrip
    $script:form.Invalidate()
}

# Pulled out with the corner grip: apply now and remember, so every later answer keeps the size
function Resize-AnswerOverlay {
    param([int]$W, [int]$H)
    if ($null -eq $script:form -or -not $script:ovShown) { return }
    Apply-OverlaySize $W $H
    $script:ovFixW = $script:ovW
    $script:ovFixH = $script:ovH
}

# Remember what the user set up: the spot as an offset inside the client (so the banner keeps
# following the window) plus the size pulled out with the corner grip. Keys the toolbox owns
# (a / bg) are copied through untouched, and a file with nothing in it goes away.
function Write-OverlayCfg {
    $keep = New-Object System.Collections.Generic.List[string]
    try {
        if (Test-Path -LiteralPath $script:ovCfg) {
            foreach ($cl in [System.IO.File]::ReadAllLines($script:ovCfg)) {
                $pp = $cl.Split('=')
                if ($pp.Length -ne 2) { continue }
                $k = $pp[0].Trim().ToLowerInvariant()
                if ($k -eq 'dx' -or $k -eq 'dy' -or $k -eq 'w' -or $k -eq 'h') { continue }
                if ($cl.Trim().Length -gt 0) { $keep.Add($cl.Trim()) }
            }
        }
    } catch { }
    $lines = New-Object System.Collections.Generic.List[string]
    if ($null -ne $script:ovDx -and $null -ne $script:ovDy) {
        $lines.Add('dx=' + $script:ovDx)
        $lines.Add('dy=' + $script:ovDy)
    }
    if ($null -ne $script:ovFixW -and $null -ne $script:ovFixH) {
        $lines.Add('w=' + $script:ovFixW)
        $lines.Add('h=' + $script:ovFixH)
    }
    foreach ($cl in $keep) { $lines.Add($cl) }
    try {
        if ($lines.Count -eq 0) {
            if (Test-Path -LiteralPath $script:ovCfg) { Remove-Item -LiteralPath $script:ovCfg -Force }
            $script:ovLookTicks = 0
            return
        }
        $dir = Split-Path -Parent $script:ovCfg
        if (-not (Test-Path -LiteralPath $dir)) { [void](New-Item -ItemType Directory -Path $dir -Force) }
        $enc = New-Object System.Text.UTF8Encoding $false
        $body = [string]::Join("`r`n", $lines.ToArray()) + "`r`n"
        [System.IO.File]::WriteAllText($script:ovCfg, $body, $enc)
        # Our own write must not pass for a look change on the next tick
        try { $script:ovLookTicks = [System.IO.File]::GetLastWriteTimeUtc($script:ovCfg).Ticks } catch { }
    } catch { }
}

function Save-OverlayPos {
    if ($script:ovWw -gt 0) {
        $script:ovDx = $script:ovX - $script:ovWx
        $script:ovDy = $script:ovY - $script:ovWy
    }
    Write-OverlayCfg
}

# Double-tap on the move grip: back to the default spot (a size the user chose is kept)
function Reset-OverlayPos {
    $script:ovDx = $null
    $script:ovDy = $null
    $script:ovClickTicks = 0
    if ($null -ne $script:form -and $script:ovShown) {
        $pos = Get-DefaultOverlayPos $script:ovWx $script:ovWy $script:ovWw $script:ovWh $script:ovW $script:ovH $script:ovCx $script:ovCy $script:ovCw $script:ovCh
        Move-AnswerOverlay $pos.X $pos.Y
    }
    Write-OverlayCfg
}

# Repaint with the strings already on screen (used when only the size changes, outside a tick)
function Refresh-AnswerOverlay {
    if ($null -eq $script:form -or -not $script:ovShown) { return }
    Show-AnswerOverlay $script:ovTitle $script:ovSub $script:ovScoreCur $script:ovWx $script:ovWy $script:ovWw $script:ovWh $script:ovCx $script:ovCy $script:ovCw $script:ovCh
}

# Opacity / background are picked in the toolbox, which writes them into the same cfg file. A
# timestamp check per tick is all it costs while the file is untouched; a change is applied on the
# spot, so the banner does not have to be restarted to look different.
function Sync-OverlayLook {
    if ($null -eq $script:form) { return }
    $t = 0
    try {
        if (Test-Path -LiteralPath $script:ovCfg) { $t = [System.IO.File]::GetLastWriteTimeUtc($script:ovCfg).Ticks }
    } catch { return }
    if ($t -eq $script:ovLookTicks) { return }
    $script:ovLookTicks = $t
    # A file without the keys (or gone) means "back to the defaults"
    $look = @{ A = 0.92; Bg = $null; Fg = $null; Fs = 1.0; Round = $true; Sub = $true }
    try {
        if ($t -ne 0) { $look = Read-OverlayLook ([System.IO.File]::ReadAllLines($script:ovCfg)) }
    } catch { return }
    $bgSame = ($null -eq $look.Bg -and $null -eq $script:ovBgPick) -or
        ($null -ne $look.Bg -and $null -ne $script:ovBgPick -and $look.Bg.ToArgb() -eq $script:ovBgPick.ToArgb())
    $fgSame = ($null -eq $look.Fg -and $null -eq $script:ovFgPick) -or
        ($null -ne $look.Fg -and $null -ne $script:ovFgPick -and $look.Fg.ToArgb() -eq $script:ovFgPick.ToArgb())
    if ($look.A -eq $script:ovAlpha -and $bgSame -and $fgSame -and $look.Fs -eq $script:ovFontScale -and
        $look.Round -eq $script:ovRound -and $look.Sub -eq $script:ovShowSub) { return }
    $script:ovAlpha = $look.A
    $script:ovBgPick = $look.Bg
    $script:ovFgPick = $look.Fg
    $script:ovFontScale = $look.Fs
    $script:ovRound = $look.Round
    $script:ovShowSub = $look.Sub
    try { $script:form.Opacity = $script:ovAlpha } catch { }
    if (-not $fgSame) { Set-OverlayBrushes }
    Refresh-AnswerOverlay
}

# Double-tap on the corner grip: back to the size that fits the answer (the spot is kept)
function Reset-OverlaySize {
    $script:ovRzClickTicks = 0
    $script:ovFixW = $null
    $script:ovFixH = $null
    Refresh-AnswerOverlay
    Write-OverlayCfg
}

# Ends a resize: a real pull is remembered, a tap is paired with the previous one to go back to auto
function End-OverlayResize {
    if (-not $script:ovResize) { return }
    $script:ovResize = $false
    $moved = [Math]::Abs($script:ovW - $script:ovRzStartW) + [Math]::Abs($script:ovH - $script:ovRzStartH)
    if ($moved -ge 4) {
        $script:ovRzClickTicks = 0
        Save-OverlayPos
    } else {
        $script:ovFixW = $script:ovRzPrevFixW
        $script:ovFixH = $script:ovRzPrevFixH
        Apply-OverlaySize $script:ovRzStartW $script:ovRzStartH
        $now = [Environment]::TickCount
        if ($script:ovRzClickTicks -gt 0 -and (($now - $script:ovRzClickTicks) -lt 500)) {
            Reset-OverlaySize
        } else {
            $script:ovRzClickTicks = $now
        }
    }
}

# Ends a drag: a real move is remembered, a tap is paired with the previous one to reset the spot
function End-OverlayDrag {
    if (-not $script:ovDrag) { return }
    $script:ovDrag = $false
    $moved = [Math]::Abs($script:ovX - $script:ovDragStartX) + [Math]::Abs($script:ovY - $script:ovDragStartY)
    if ($moved -ge 4) {
        $script:ovClickTicks = 0
        Save-OverlayPos
    } else {
        Move-AnswerOverlay $script:ovDragStartX $script:ovDragStartY
        $now = [Environment]::TickCount
        if ($script:ovClickTicks -gt 0 -and (($now - $script:ovClickTicks) -lt 500)) {
            Reset-OverlayPos
        } else {
            $script:ovClickTicks = $now
        }
    }
}

# Message pump. Dragging and resizing are event driven on the grips; the only polling left is a
# watchdog for a drag whose mouse-up never arrived (the window was hidden mid-drag), which would
# otherwise stay stuck.
function Pump-AnswerOverlay {
    if ($null -eq $script:form) { return }
    try { [System.Windows.Forms.Application]::DoEvents() } catch { }
    if (-not $script:ovDrag -and -not $script:ovResize) { return }
    if ((([GadgetWin]::GetAsyncKeyState(0x01)) -band 0x8000) -ne 0) { return }
    if ($script:ovDrag) { End-OverlayDrag }
    if ($script:ovResize) { End-OverlayResize }
}

# Proof screenshot of the banner itself: a layered window copied off the screen depends on DWM
# timing and comes back blank when it loses, so render the same paint routine into a bitmap.
function Save-AnswerShot {
    param([string]$Path)
    if ($null -eq $script:form) { return }
    if (-not $script:ovShown) { return }
    try {
        $w = $script:ovW; $h = $script:ovH
        if ($w -lt 8 -or $h -lt 8) { return }
        $b = New-Object System.Drawing.Bitmap $w, $h
        $g = [System.Drawing.Graphics]::FromImage($b)
        Draw-AnswerBanner $g $w $h $script:form.BackColor
        $g.Dispose()
        $b.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
        $b.Dispose()
    } catch { }
}

do {
    $runNo++
    [void]$meta.Clear()
    [void]$linesOut.Clear()
    [void]$hitOut.Clear()
    $status = "ok"
    $changed = 0
    $skipped = 0
    $title = ""
    $wx = 0; $wy = 0; $ww = 0; $wh = 0
    $cx = 0; $cy = 0; $cw = 0; $ch = 0
    $imgW = 0; $imgH = 0
    $area = ""
    $prevFg = [IntPtr]::Zero
    $hitQ = ""
    $hitA = ""
    $swAll = [System.Diagnostics.Stopwatch]::StartNew()
    $swOcr = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        $hwnd = [GadgetWin]::FindGame($ProcName, $brandKey, $exclude)
        if ($hwnd -eq [IntPtr]::Zero) {
            # realtime mode keeps polling so it recovers by itself once the game is back
            if ($Watch -gt 0) { throw "__NO_WINDOW__" }
            throw "GAME_WINDOW_NOT_FOUND"
        }
        $title = [GadgetWin]::Title($hwnd)

        if ($Watch -gt 0) {
            # realtime never steals focus: only capture while the game client owns the foreground
            if ([GadgetWin]::IsIconic($hwnd)) { throw "__MINIMIZED__" }
            if (-not [GadgetWin]::SameProcess([GadgetWin]::GetForegroundWindow(), $hwnd)) { throw "__NOT_FOREGROUND__" }
        } else {
            $prevFg = [GadgetWin]::GetForegroundWindow()
            # Bring the window forward (also restores minimized windows) before reading its rect,
            # otherwise a minimized window reports a tiny placeholder size
            [GadgetWin]::ForceForeground($hwnd)
            Start-Sleep -Milliseconds 360
        }

    $r = New-Object GadgetWin+RECT
    [void][GadgetWin]::GetWindowRect($hwnd, [ref]$r)
    $wx = $r.Left; $wy = $r.Top
    $ww = $r.Right - $r.Left; $wh = $r.Bottom - $r.Top

    if ($picked) {
        $cx = $wx + $RelX; $cy = $wy + $RelY; $cw = $RelW; $ch = $RelH
        $area = "region"
    } else {
        # middle band, relative to the window rect so it follows the window around
        $cx = $wx + [int][Math]::Round($ww * $autoL)
        $cy = $wy + [int][Math]::Round($wh * $autoT)
        $cw = [int][Math]::Round($ww * $autoW)
        $ch = [int][Math]::Round($wh * $autoH)
        $area = "middle"
    }

    $vx = [GadgetWin]::GetSystemMetrics(76); $vy = [GadgetWin]::GetSystemMetrics(77)
    $vw = [GadgetWin]::GetSystemMetrics(78); $vh = [GadgetWin]::GetSystemMetrics(79)
    if ($cx -lt $vx) { $cw = $cw - ($vx - $cx); $cx = $vx }
    if ($cy -lt $vy) { $ch = $ch - ($vy - $cy); $cy = $vy }
    if ($cx + $cw -gt $vx + $vw) { $cw = $vx + $vw - $cx }
    if ($cy + $ch -gt $vy + $vh) { $ch = $vy + $vh - $cy }
    if ($cw -lt 24 -or $ch -lt 24) { throw "REGION_INVALID" }

    $bmp = New-Object System.Drawing.Bitmap $cw, $ch
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($cx, $cy, 0, 0, (New-Object System.Drawing.Size $cw, $ch))
    $g.Dispose()

    if ($prevFg -ne [IntPtr]::Zero -and $prevFg -ne $hwnd) { [GadgetWin]::ForceForeground($prevFg) }

    # Realtime pre-check: when the crop matches the frame we last OCR'd, replay that result instead
    # of paying for another OCR pass (the client repaints constantly, but the text does not change)
    $thumb = Get-Thumb $bmp
    $needOcr = $true
    if ($Watch -gt 0) { $needOcr = Test-ThumbChanged $thumb $lastThumb $diffMin }

    if (-not $needOcr) {
        $skipped = 1
        $imgW = $bmp.Width; $imgH = $bmp.Height
        $bmp.Dispose()
        foreach ($l in $lastLines) { $linesOut.Add($l) }
        foreach ($h in $lastHits) { $hitOut.Add($h) }
        # Same frame as the last OCR pass: bring the banner back from the cached hits
        $top = Get-TopHits $lastHits
        $hitQ = $top.Q; $hitA = $top.A; $ovScore = $top.Score; $ovAlt = $top.Alt
    } else {

    if ($Scale -gt 1.0) {
        $bw = [int]($cw * $Scale); $bh = [int]($ch * $Scale)
        if ($bw -le 8000 -and $bh -le 8000) {
            $big = New-Object System.Drawing.Bitmap $bw, $bh
            $g2 = [System.Drawing.Graphics]::FromImage($big)
            $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $g2.DrawImage($bmp, 0, 0, $bw, $bh)
            $g2.Dispose()
            $bmp.Dispose()
            $bmp = $big
        }
    }
    $imgW = $bmp.Width; $imgH = $bmp.Height
    # Debug aid only: saving the frame is slow (a 3230x2558 BMP takes seconds), so it happens
    # only when a caller explicitly passes -ShotFile
    if ($Watch -le 0 -and $ShotFile.Length -gt 0) {
        try { $bmp.Save($ShotFile, [System.Drawing.Imaging.ImageFormat]::Bmp) } catch { }
    }

    # Hand the pixels to WinRT without encoding them: packing the same frame as PNG cost ~3.4s
    # and even as uncompressed BMP ~3.9s, while a raw BGRA copy is a few tens of milliseconds
    $bw = $bmp.Width; $bh = $bmp.Height
    $rect = New-Object System.Drawing.Rectangle 0, 0, $bw, $bh
    $data = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $raw = New-Object byte[] ($data.Stride * $bh)
    [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $raw, 0, $raw.Length)
    $stride = $data.Stride
    $bmp.UnlockBits($data)
    $bmp.Dispose()
    if ($stride -ne ($bw * 4)) {
        # GDI+ normally hands back tightly packed rows; repack just in case it pads them
        $packed = New-Object byte[] ($bw * 4 * $bh)
        for ($y = 0; $y -lt $bh; $y++) { [Array]::Copy($raw, $y * $stride, $packed, $y * $bw * 4, $bw * 4) }
        $raw = $packed
    }

    $engine = Get-OcrEngine
    $buf = [System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]::AsBuffer($raw)
    $sbmp = [Windows.Graphics.Imaging.SoftwareBitmap]::CreateCopyFromBuffer($buf, [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, $bw, $bh)

    $swOcr.Restart()
    $res = Await ($engine.RecognizeAsync($sbmp)) ([Windows.Media.Ocr.OcrResult])
    $swOcr.Stop()
    $sbmp.Dispose()

    $texts = New-Object System.Collections.Generic.List[string]
    foreach ($ln in $res.Lines) {
        $t = $ln.Text
        if ($null -ne $t) { $t = $t.Trim() }
        if ($t -ne $null -and $t.Length -gt 0) { $texts.Add($t) }
    }
    $idx = 0
    foreach ($t in $texts) {
        $linesOut.Add(($idx.ToString() + "`t" + $t))
        $idx++
    }

    if ($tikuCount -gt 0 -and $texts.Count -gt 0) {
        $arr = $texts.ToArray()
        $hits = [GadgetMatch]::Run($arr, $tikuText, $TopN)
        $rank = 1
        foreach ($h in $hits) {
            $hitOut.Add(($rank.ToString() + "`t" + $h))
            if ($rank -eq 1) {
                $hPart = $h.Split("`t")
                if ($hPart.Length -ge 4) { $hitQ = $hPart[2]; $hitA = $hPart[3] }
            }
            $rank++
        }
        $lastHits = $hitOut.ToArray()
        $top = Get-TopHits $lastHits
        $ovScore = $top.Score
        $ovAlt = $top.Alt
    }

    # Signature of what the answer panel would show; only a real change repaints the realtime UI
    $sig = "N|"
    if ($hitA.Length -gt 0) {
        $sig = "H|" + $hitQ + "|" + $hitA
    } else {
        foreach ($t in $texts) {
            $compact = $t.Replace(" ", "")
            if ($compact.Length -gt ($sig.Length - 2)) { $sig = "N|" + $compact }
        }
    }
    if ($sig -ne $lastSig) { $changed = 1; $lastSig = $sig }
    $lastLines = $linesOut.ToArray()
    $lastThumb = $thumb

    }   # end of the OCR branch

    } catch {
        $msg = $_.Exception.Message
        if ($msg -eq "__NO_WINDOW__") {
            $status = "no_window"
        } elseif ($msg -eq "__MINIMIZED__") {
            $status = "minimized"
        } elseif ($msg -eq "__NOT_FOREGROUND__") {
            $status = "not_foreground"
        } else {
            $status = "error"
            $meta.Add("error`t" + $msg)
        }
        # Keep the last panel content so the realtime UI does not blank out while waiting
        if ($Watch -gt 0) {
            $changed = 0
            foreach ($l in $lastLines) { $linesOut.Add($l) }
            foreach ($h in $lastHits) { $hitOut.Add($h) }
        }
    }

    # Answer banner: it stays up the whole time recognition runs; a tick with a real hit shows the
    # answer, a tick without one shows what it is doing instead of blinking away. Only states where
    # nothing is being read (window gone, client minimized, player reading the toolbox) hide it.
    # The look is read from the cfg first, so a change made in the toolbox shows up on this tick.
    Sync-OverlayLook
    if ($status -eq 'ok') {
        if ($hitA.Length -gt 0) {
            $ovTitle = $lblAnswer + $colonChar + $hitA
            $ovParts = New-Object System.Collections.Generic.List[string]
            if ($ovScore -gt 0) { $ovParts.Add($lblScore + ' ' + $ovScore + '%') }
            if ($ovAlt.Length -gt 0) { $ovParts.Add($lblAlt + $colonChar + $ovAlt) }
            if ($hitQ.Length -gt 0) { $ovParts.Add($lblQuestion + $colonChar + $hitQ) }
            $ovSub = [string]::Join(' ' + $dotChar + ' ', $ovParts.ToArray())
            Show-AnswerOverlay $ovTitle $ovSub $ovScore $wx $wy $ww $wh $cx $cy $cw $ch
        } elseif ($linesOut.Count -gt 0) {
            # Something was read, but no bank entry matched it
            Show-AnswerOverlay $lblNoMatch $lblTikuHint -1 $wx $wy $ww $wh $cx $cy $cw $ch
        } else {
            Show-AnswerOverlay ($lblWait + '...') $lblScanHint -1 $wx $wy $ww $wh $cx $cy $cw $ch
        }
    } else {
        Hide-AnswerOverlay
    }

    $swAll.Stop()
    $meta.Insert(0, "status`t" + $status)
    $meta.Insert(1, "title`t" + $title)
    $meta.Add("window`t" + $wx + "," + $wy + "," + $ww + "," + $wh)
    $meta.Add("crop`t" + $cx + "," + $cy + "," + $cw + "," + $ch)
    $meta.Add("area`t" + $area)
    $meta.Add("image`t" + $imgW + "x" + $imgH)
    $meta.Add("shot`t" + $ShotFile)
    $meta.Add("tiku`t" + $tikuCount)
    $meta.Add("lines`t" + $linesOut.Count)
    $meta.Add("ms`t" + $swAll.ElapsedMilliseconds)
    $meta.Add("ms_ocr`t" + $swOcr.ElapsedMilliseconds)
    $meta.Add("run`t" + $runNo)
    $meta.Add("changed`t" + $changed)
    $meta.Add("skipped`t" + $skipped)
    # Where the banner ended up (test/debug aid: 'off' when the overlay was not created), the
    # answer font size it picked (the test proves the text follows a resize) and how often the
    # corner grip took a press (proof that resize taps arrived at all)
    $ovFontPx = 0
    if ($script:ovShown) { $ovFontPx = [int]$script:ovFontTitle.Size }
    $meta.Add("ovfont`t" + $ovFontPx)
    $meta.Add("ovrz`t" + $script:ovRzDown)
    # The look actually in use (test aid: proves a value written into the cfg was picked up)
    $meta.Add("oval`t" + $script:ovAlpha)
    $ovBgHex = ''
    if ($null -ne $script:ovBgPick) {
        $ovBgHex = $script:ovBgPick.R.ToString('X2') + $script:ovBgPick.G.ToString('X2') + $script:ovBgPick.B.ToString('X2')
    }
    $meta.Add("ovbg`t" + $ovBgHex)
    if ($null -eq $script:form) {
        $meta.Add("ov`t" + 'off')
    } elseif ($script:ovShown) {
        $meta.Add("ov`t" + 'shown ' + $script:ovGeo)
    } else {
        $meta.Add("ov`t" + 'hidden')
    }

    Write-Result

    if ($null -ne $script:form) {
        # Pump messages and let the grip start a drag (repaints happen inside)
        Pump-AnswerOverlay
        if ($OverlayShot.Length -gt 0) { Save-AnswerShot $OverlayShot }
    }

    if ($Watch -le 0) { break }
    if ($StopFile.Length -gt 0 -and (Test-Path -LiteralPath $StopFile)) { break }
    if ($null -ne $script:form) {
        # Slice the wait so a press on the grip is noticed within a frame; a drag then blocks inside
        # Pump-AnswerOverlay until the button is released (OCR pauses while the user holds the mouse)
        $swWait = [System.Diagnostics.Stopwatch]::StartNew()
        $slice = 0
        while ($swWait.ElapsedMilliseconds -lt $Watch) {
            Start-Sleep -Milliseconds 15
            Pump-AnswerOverlay
            $slice++
            if ((($slice % 8) -eq 0) -and $StopFile.Length -gt 0 -and (Test-Path -LiteralPath $StopFile)) { break }
        }
    } else {
        Start-Sleep -Milliseconds $Watch
    }
} while ($true)

if ($null -ne $script:form) {
    try { $script:form.Close() } catch { }
    try { $script:form.Dispose() } catch { }
}
if ($null -ne $script:ovGrip) {
    try { $script:ovGrip.Close() } catch { }
    try { $script:ovGrip.Dispose() } catch { }
}
if ($null -ne $script:ovRzGrip) {
    try { $script:ovRzGrip.Close() } catch { }
    try { $script:ovRzGrip.Dispose() } catch { }
}
