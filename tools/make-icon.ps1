# Build the application icon: tools\icon\app-icon.png (1024 master) and tools\icon\app.ico
# (16..256, PNG compressed frame for 256 so the file stays small).
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\make-icon.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\make-icon.ps1 -Source C:\path\raw.png
# Without -Source it only rebuilds the .ico from the existing master PNG. With -Source it first
# re-crops a 1024 master: the artwork comes with white rounded corners, and a white corner would
# show up on the dark taskbar, so -Inset trims that border off and the icon becomes full-bleed.
param(
    [string]$Source = '',
    [string]$PngOut = 'tools\icon\app-icon.png',
    [string]$IcoOut = 'tools\icon\app.ico',
    [double]$Inset = 0.098
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
$pngPath = if ([IO.Path]::IsPathRooted($PngOut)) { $PngOut } else { Join-Path $root $PngOut }
$icoPath = if ([IO.Path]::IsPathRooted($IcoOut)) { $IcoOut } else { Join-Path $root $IcoOut }

# ICO wants each frame as a DIB: a 40 byte header with height doubled, the 32 bpp pixels bottom
# up, then a 1 bpp AND mask (all zero, alpha in the pixels does the shaping).
function Get-DibBytes($bmp) {
    $w = $bmp.Width
    $h = $bmp.Height
    $rect = New-Object System.Drawing.Rectangle -ArgumentList 0, 0, $w, $h
    $data = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly,
        [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $stride = $data.Stride
    $pixels = New-Object byte[] ($stride * $h)
    [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $pixels, 0, $pixels.Length)
    $bmp.UnlockBits($data)

    $maskRow = [int]([math]::Ceiling($w / 32.0) * 4)
    $xorSize = $w * $h * 4
    $andSize = $maskRow * $h

    $ms = New-Object System.IO.MemoryStream
    $bw = New-Object System.IO.BinaryWriter($ms)
    $bw.Write([int32]40)
    $bw.Write([int32]$w)
    $bw.Write([int32]($h * 2))
    $bw.Write([int16]1)
    $bw.Write([int16]32)
    $bw.Write([int32]0)
    $bw.Write([int32]($xorSize + $andSize))
    $bw.Write([int32]0)
    $bw.Write([int32]0)
    $bw.Write([int32]0)
    $bw.Write([int32]0)
    for ($y = $h - 1; $y -ge 0; $y--) {
        $bw.Write($pixels, $y * $stride, $w * 4)
    }
    $bw.Write((New-Object byte[] $andSize))
    $bw.Flush()
    $out = $ms.ToArray()
    $bw.Dispose()
    $ms.Dispose()
    return ,$out
}

function Get-Frame($master, [int]$size) {
    $bmp = New-Object System.Drawing.Bitmap -ArgumentList $size, $size,
        ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy
    $g.DrawImage($master, 0, 0, $size, $size)
    $g.Dispose()
    if ($size -ge 256) {
        # 256 as PNG: the shell and Explorer both accept it, and a 256 DIB alone is 256 KB.
        $ms = New-Object System.IO.MemoryStream
        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $bytes = $ms.ToArray()
        $ms.Dispose()
    } else {
        $bytes = Get-DibBytes $bmp
    }
    $bmp.Dispose()
    return ,$bytes
}

$master = $null
if ($Source -ne '') {
    $srcPath = if ([IO.Path]::IsPathRooted($Source)) { $Source } else { Join-Path (Get-Location) $Source }
    if (-not (Test-Path -LiteralPath $srcPath)) { Write-Error ('artwork not found: ' + $srcPath); exit 1 }
    $src = [System.Drawing.Image]::FromFile($srcPath)
    $side = [math]::Min($src.Width, $src.Height)
    $pad = [int][math]::Round($side * $Inset)
    $srcRect = New-Object System.Drawing.Rectangle -ArgumentList $pad, $pad, ($side - 2 * $pad), ($side - 2 * $pad)
    $master = New-Object System.Drawing.Bitmap -ArgumentList 1024, 1024,
        ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($master)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $dest = New-Object System.Drawing.Rectangle -ArgumentList 0, 0, 1024, 1024
    $g.DrawImage($src, $dest, $srcRect, [System.Drawing.GraphicsUnit]::Pixel)
    $g.Dispose()
    $src.Dispose()
    $dir = Split-Path -Parent $pngPath
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
    $master.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)
    Write-Output ('Master : ' + $pngPath + ' (1024, cropped ' + [math]::Round($Inset * 100) + '%)')
} else {
    if (-not (Test-Path -LiteralPath $pngPath)) {
        Write-Error ('no master artwork: pass -Source <png> once to create ' + $pngPath)
        exit 1
    }
    $master = New-Object System.Drawing.Bitmap -ArgumentList $pngPath
}

$sizes = @(16, 20, 24, 32, 40, 48, 64, 96, 128, 256)
$frames = @()
foreach ($s in $sizes) {
    $frames += ,@{ Size = $s; Bytes = (Get-Frame $master $s) }
}

$count = $frames.Count
$ms = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($ms)
$bw.Write([int16]0)
$bw.Write([int16]1)
$bw.Write([int16]$count)
$offset = 6 + 16 * $count
foreach ($f in $frames) {
    $dim = [byte]0
    if ($f.Size -lt 256) { $dim = [byte]$f.Size }
    $bw.Write($dim)
    $bw.Write($dim)
    $bw.Write([byte]0)
    $bw.Write([byte]0)
    $bw.Write([int16]1)
    $bw.Write([int16]32)
    $bw.Write([int32]$f.Bytes.Length)
    $bw.Write([int32]$offset)
    $offset += $f.Bytes.Length
}
foreach ($f in $frames) { $bw.Write($f.Bytes, 0, $f.Bytes.Length) }
$bw.Flush()
[System.IO.File]::WriteAllBytes($icoPath, $ms.ToArray())
$bw.Dispose()
$ms.Dispose()

$icoInfo = Get-Item -LiteralPath $icoPath
Write-Output ('Ico    : ' + $icoPath)
Write-Output ('Frames : ' + ($sizes -join ', ') + ' (' + $count + ' sizes)')
Write-Output ('Size   : ' + [math]::Round($icoInfo.Length / 1KB, 1) + ' KB')
Write-Output 'Used by tools\build-shell.ps1 (shell exe) and tools\make-exe.ps1 (single-file launcher).'
