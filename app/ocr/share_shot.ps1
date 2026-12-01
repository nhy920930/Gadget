param(
    [Parameter(Mandatory = $true)][string]$Html,
    [Parameter(Mandatory = $true)][string]$Png,
    [Parameter(Mandatory = $true)][string]$OutFile,
    [int]$Width = 900
)
# Renders one saved announcement page with the IE engine off screen and puts the whole article on the
# clipboard as a single long image (so it can be pasted into a chat in one go).
# The caller writes the page (already extracted, with <base href> and a utf-8 meta) and reads the result
# file back: status=ok|error, w, h, clip, png, msg. ASCII only -- PowerShell 5.1 reads a BOM-less script
# as ANSI, so no Chinese literal may appear here; every message is turned into Chinese by the HTA.
$status = 'error'
$msg = ''
$imgW = 0
$imgH = 0
$clipped = 0
$clip = 0

# The new shell runs this script from the toolbox folder and passes paths relative to it. IE needs
# a real file URL: file:///app/data/x.html is read as a network host and the page never arrives, so
# every path is resolved against the current directory first. The classic HTA already passes absolute
# paths, for which GetFullPath is a no-op.
try {
    $Html = [IO.Path]::GetFullPath($Html)
    $Png = [IO.Path]::GetFullPath($Png)
    $OutFile = [IO.Path]::GetFullPath($OutFile)
    $pngDir = [IO.Path]::GetDirectoryName($Png)
    if ($pngDir -and -not (Test-Path -LiteralPath $pngDir)) {
        New-Item -ItemType Directory -Path $pngDir -Force | Out-Null
    }
} catch {
    $msg = 'cannot resolve paths: ' + $_.Exception.Message
}

try {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("3050f669-98b5-11cf-bb82-00aa00bdce0b")]
public interface IHTMLElementRender {
    void DrawToDC(IntPtr hDC);
    void SetDocumentPrinter(string bstrPrinterName, IntPtr hDC);
}
public class GadgetHtmlShot {
    // A __ComObject cannot be cast to a custom ComImport interface from PowerShell; C# does that
    // cast as a QueryInterface, which is what IHTMLElementRender needs.
    public static void Draw(object element, IntPtr hdc) {
        IHTMLElementRender render = (IHTMLElementRender)element;
        render.DrawToDC(hdc);
    }
}
"@ -ErrorAction Stop

    $form = New-Object Windows.Forms.Form
    $form.FormBorderStyle = 'None'
    $form.ShowInTaskbar = $false
    $form.StartPosition = 'Manual'
    $form.Location = New-Object Drawing.Point (-3000, -3000)
    $form.Size = New-Object Drawing.Size (($Width + 40), 1200)
    $wc = New-Object Windows.Forms.WebBrowser
    $wc.ScriptErrorsSuppressed = $true
    $wc.ScrollBarsEnabled = $false
    $wc.Width = $Width
    $wc.Height = 1000
    $form.Controls.Add($wc)
    $form.Show()

    $wc.Navigate('file:///' + ($Html -replace '\\', '/'))
    $deadline = (Get-Date).AddSeconds(30)
    while ($wc.ReadyState -ne 'Complete' -and (Get-Date) -lt $deadline) {
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 100
    }
    if ($wc.ReadyState -ne 'Complete') { throw 'page did not finish loading' }

    # Images load asynchronously and every one of them grows the page: wait until the body height
    # has not moved for about a second, so the picture does not come out with holes in it.
    $lastH = -1
    $stable = 0
    for ($i = 0; $i -lt 250; $i++) {
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 100
        $doc = $wc.Document
        if ($null -eq $doc) { continue }
        $h = [int]$doc.Body.ScrollRectangle.Height
        if ($h -eq $lastH) { $stable++ } else { $stable = 0; $lastH = $h }
        if ($stable -ge 12 -and $h -gt 100) { break }
    }
    $doc = $wc.Document
    if ($null -eq $doc) { throw 'no document' }
    $h = [int]$doc.Body.ScrollRectangle.Height
    if ($h -lt 100) { throw 'page rendered empty' }
    if ($h -gt 30000) { $h = 30000; $clipped = 1 }

    # Lay the page out at its full height before drawing: the renderer paints what the layout says
    $wc.Height = $h
    [Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 500
    $h2 = [int]$doc.Body.ScrollRectangle.Height
    if ($h2 -gt $h -and $h -lt 30000) {
        $h = [Math]::Min($h2, 30000)
        $wc.Height = $h
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 500
        $h = [int]$doc.Body.ScrollRectangle.Height
        if ($h -gt 30000) { $h = 30000; $clipped = 1 }
    }

    $bmp = New-Object Drawing.Bitmap $Width, $h
    $g = [Drawing.Graphics]::FromImage($bmp)
    $g.Clear([Drawing.Color]::White)
    $hdc = $g.GetHdc()
    try {
        [GadgetHtmlShot]::Draw($doc.Body.DomElement, $hdc)
    } finally {
        $g.ReleaseHdc($hdc)
        $g.Dispose()
    }
    $imgW = $bmp.Width
    $imgH = $bmp.Height
    $bmp.Save($Png, [Drawing.Imaging.ImageFormat]::Png)

    # Clipboard needs STA (the HTA passes -STA). It can be locked by another process for a moment.
    for ($i = 0; $i -lt 6; $i++) {
        try {
            [Windows.Forms.Clipboard]::SetImage($bmp)
            $clip = 1
            break
        } catch {
            Start-Sleep -Milliseconds 200
        }
    }
    $bmp.Dispose()
    $form.Close()
    $form.Dispose()
    $status = 'ok'
} catch {
    $msg = $_.Exception.Message
    if ($null -eq $msg) { $msg = 'unknown error' }
    $msg = ($msg -replace '[\r\n]+', ' ').Trim()
} finally {
    # Parenthesise every element: ',' binds tighter than '+', so a bare "'w=' + $imgW," line would
    # collapse the whole list into one space-joined string and the caller could never parse it.
    $lines = @(
        ('status=' + $status),
        ('w=' + $imgW),
        ('h=' + $imgH),
        ('clip=' + $clip),
        ('clipped=' + $clipped),
        ('msg=' + $msg)
    )
    [IO.File]::WriteAllLines($OutFile, [string[]]$lines, (New-Object Text.UTF8Encoding($false)))
}
