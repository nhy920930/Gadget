# Build the WebView2 shell: shell\ToolboxShell.cs -> <OutDir>\Toolbox.exe
#
# The compiler is the .NET Framework csc.exe that ships with Windows, so no Visual Studio and no
# build system is needed. C# 5 only (that csc has no newer language version).
#
# The exe needs its three WebView2 dlls next to it, so they are copied along:
#   Microsoft.Web.WebView2.Core.dll      managed API
#   Microsoft.Web.WebView2.WinForms.dll  the WinForms control
#   WebView2Loader.dll                   native loader (x64)
# They come from the official NuGet package, unpacked into tools\vendor\webview2 and kept in the
# repo so a fresh clone can build offline. To refresh them:
#
#   Invoke-WebRequest https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2 -OutFile $env:TEMP\wv2.zip
#   Expand-Archive $env:TEMP\wv2.zip $env:TEMP\wv2 -Force
#   # copy these four out of $env:TEMP\wv2:
#   #   lib_manual\Microsoft.Web.WebView2.Core.dll
#   #   lib_manual\Microsoft.Web.WebView2.WinForms.dll
#   #   runtimes\win-x64\native\WebView2Loader.dll
#   #   Microsoft.Web.WebView2.nuspec (records the version)
#
# The .nupkg itself is not committed: it is ~10 MB against ~1 MB for the four files.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\build-shell.ps1
#   ... -OutDir .check\shell        # where Toolbox.exe and the dlls land (default)
#   ... -Release                    # no console output spam, only the final line
#
# ASCII only, like the other tool scripts.
param(
    [string]$OutDir = '.check\shell',
    [switch]$Release
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
if ([IO.Path]::IsPathRooted($OutDir)) { $out = $OutDir } else { $out = Join-Path $root $OutDir }

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) { throw 'csc.exe not found (needs .NET Framework 4.x)' }

$src = Join-Path $root 'shell\ToolboxShell.cs'
$manifest = Join-Path $root 'shell\app.manifest'
# The chest icon made by tools\make-icon.ps1. Optional: without it the exe keeps the generic
# .NET icon instead of failing the build.
$icon = Join-Path $root 'tools\icon\app.ico'
# ToolboxTasks.cs holds the in-process replacements for the old app\ocr helper scripts (env check,
# online update, reminder balloon), so one csc call produces the whole toolbox. ToolboxLook.cs is the
# player's own background picture / window icon (app\data\ui_look.txt).
$srcs = @($src, (Join-Path $root 'shell\ToolboxTasks.cs'), (Join-Path $root 'shell\ToolboxLook.cs'))
$vendor = Join-Path $root 'tools\vendor\webview2'
$dlls = @(
    'Microsoft.Web.WebView2.Core.dll',
    'Microsoft.Web.WebView2.WinForms.dll',
    'WebView2Loader.dll'
)
foreach ($d in @($src, $manifest)) {
    if (-not (Test-Path -LiteralPath $d)) { throw ('missing ' + $d) }
}
foreach ($d in $srcs) {
    if (-not (Test-Path -LiteralPath $d)) { throw ('missing ' + $d) }
}
foreach ($d in $dlls) {
    if (-not (Test-Path -LiteralPath (Join-Path $vendor $d))) { throw ('missing tools\vendor\webview2\' + $d) }
}

New-Item -ItemType Directory -Force -Path $out | Out-Null
$exe = Join-Path $out 'Toolbox.exe'

$refs = @(
    '/r:System.dll',
    '/r:System.Core.dll',
    '/r:System.Drawing.dll',
    '/r:System.Windows.Forms.dll',
    '/r:System.Web.Extensions.dll',
    '/r:System.Net.Http.dll',
    # ZipArchive for the in-toolbox updater (both live in the framework folder next to csc).
    '/r:System.IO.Compression.dll',
    ('/r:' + (Join-Path $vendor 'Microsoft.Web.WebView2.Core.dll')),
    ('/r:' + (Join-Path $vendor 'Microsoft.Web.WebView2.WinForms.dll'))
)

# The exe reads its version from CHANGELOG.md and shows it in the title bar, so a plain 1.0.0.0
# file version is enough here.
$ver = '1.0.0.0'
$cl = Join-Path $root 'CHANGELOG.md'
if (Test-Path -LiteralPath $cl) {
    $m = [regex]::Match([IO.File]::ReadAllText($cl, [Text.Encoding]::UTF8), '(?m)^##\s+(\d+\.\d+\.\d+)')
    if ($m.Success) { $ver = $m.Groups[1].Value + '.0' }
}

$cscArgs = @(
    '/nologo',
    '/target:winexe',
    '/platform:x64',
    '/optimize+',
    '/warn:1',
    ('/out:' + $exe),
    ('/win32manifest:' + $manifest)
)
if (Test-Path -LiteralPath $icon) { $cscArgs += ('/win32icon:' + $icon) }
$cscArgs += $refs
$cscArgs += $srcs

if (-not $Release) { Write-Output ('csc ' + ($cscArgs -join ' ')) }
$outText = & $csc $cscArgs 2>&1
if ($LASTEXITCODE -ne 0) {
    $outText | ForEach-Object { Write-Output $_ }
    throw ('csc failed with exit code ' + $LASTEXITCODE)
}
if ($outText) { $outText | ForEach-Object { Write-Output $_ } }

foreach ($d in $dlls) {
    Copy-Item -LiteralPath (Join-Path $vendor $d) -Destination (Join-Path $out $d) -Force
}

$info = Get-Item $exe
Write-Output ('BUILT ' + $info.FullName + ' (' + [Math]::Round($info.Length / 1024) + ' KB, version ' + $ver + $(if (Test-Path -LiteralPath $icon) { ', icon' } else { '' }) + ')')
