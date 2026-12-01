# Smoke test the WebView2 shell and its page, without ever touching the mouse.
#
# How it works: the shell has a dev-only --eval switch that runs a js file inside the page once it
# has loaded and writes the page's return value to shell.log. This script builds the shell, starts
# it detached (through WMI, so it is not killed together with this terminal session), waits for that
# log line, and fails when the js reported any FAIL check.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\ui-smoke.ps1
#   ... -Eval tools\ui-smoke.js     # the script to run inside the page (default)
#   ... -Rebuild                    # force a fresh Toolbox.exe
#   ... -KeepOpen                   # leave the window open to look at it afterwards
#
# ASCII only, like the other tool scripts.
param(
    [string]$Eval = '',
    [int]$TimeoutSec = 60,
    [switch]$Rebuild,
    [switch]$KeepOpen
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $root '.check\shell\Toolbox.exe'
$log = Join-Path $env:LOCALAPPDATA 'MengHuanToolbox\shell.log'

if ($Eval -eq '') { $Eval = Join-Path $PSScriptRoot 'ui-smoke.js' }
if (-not [IO.Path]::IsPathRooted($Eval)) { $Eval = Join-Path $root $Eval }
if (-not (Test-Path -LiteralPath $Eval)) { throw ('no eval script: ' + $Eval) }

Get-Process -Name Toolbox -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 400

if ($Rebuild -or -not (Test-Path -LiteralPath $exe)) {
    & (Join-Path $PSScriptRoot 'build-shell.ps1') -Release | Out-Null
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $exe)) { throw 'build-shell.ps1 failed' }
}

Remove-Item -LiteralPath $log -ErrorAction SilentlyContinue

# The page reads and writes real state files (pet_run / pet history / announcement config), so the
# run happens inside a throw-away root: ui\ and CHANGELOG.md are copied to %TEMP%, app\data holds
# the seeded files, and --root points the shell at that copy. The player's own app\data is never
# opened, which is safer than backup-and-restore (a killed run used to leave the seeds behind).
$sandbox = Join-Path $env:TEMP ('gadget_smoke_' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $sandbox -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $root 'ui') -Destination $sandbox -Recurse -Force
Copy-Item -LiteralPath (Join-Path $root 'CHANGELOG.md') -Destination $sandbox -Force
$dataDir = Join-Path $sandbox 'app\data'
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
Set-Content -LiteralPath (Join-Path $dataDir 'pet_run.txt') -Value '' -NoNewline -Encoding UTF8
Set-Content -LiteralPath (Join-Path $dataDir 'pet_counts.txt') -Value 'v=2' -Encoding UTF8
Set-Content -LiteralPath (Join-Path $dataDir 'pet_cost_history.txt') -Value '' -NoNewline -Encoding UTF8
Set-Content -LiteralPath (Join-Path $dataDir 'maint_news.txt') -Value ("auto=0`r`nmin=10`r`n") -Encoding UTF8
# The OCR tab reads a question bank: seed the same fixture the checks below assert on (2 entries
# plus one comment line), so the initial count and the search box are deterministic.
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'smoke_tiku.txt') -Destination (Join-Path $sandbox 'app\ocr_tiku.txt') -Force

try {
$cmd = '"' + $exe + '" --root "' + $sandbox + '" --dev --multi --eval "' + $Eval + '"'
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }
if ($r.ReturnValue -ne 0) { throw ('Win32_Process.Create failed: ' + $r.ReturnValue) }

$deadline = (Get-Date).AddSeconds($TimeoutSec)
$line = $null
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 400
    if (-not (Test-Path -LiteralPath $log)) { continue }
    $hit = Select-String -LiteralPath $log -Pattern '\seval\s.*\s->\s' -ErrorAction SilentlyContinue |
        Select-Object -Last 1
    if ($hit) { $line = $hit.Line; break }
}

if (-not $KeepOpen) { Get-Process -Id $r.ProcessId -ErrorAction SilentlyContinue | Stop-Process -Force }

if (-not $line) {
    Write-Output 'SMOKE FAILED: the page never returned a result'
    if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log | Select-Object -Last 10 }
    exit 1
}

# The log holds  eval <file> -> "<json string>"  : the js returns a JSON object as a string.
$payload = $line.Substring($line.IndexOf('-> ') + 3).Trim()
$inner = $payload | ConvertFrom-Json
if ($inner -isnot [string]) { Write-Output 'SMOKE FAILED: unexpected eval payload'; exit 1 }
$report = $inner | ConvertFrom-Json

foreach ($c in $report.checks) { Write-Output ('  ' + $c) }
foreach ($n in $report.notes) { Write-Output ('  note ' + $n) }

if ($report.failed -gt 0) {
    Write-Output ('SMOKE FAILED: ' + $report.failed + ' check(s) failed')
    exit 1
}
Write-Output ('SMOKE OK: ' + $report.checks.Count + ' checks passed')
exit 0
} finally {
    if ($KeepOpen) {
        Write-Output ('note sandbox left in place for inspection: ' + $sandbox)
    } else {
        Remove-Item -LiteralPath $sandbox -Recurse -Force -ErrorAction SilentlyContinue
    }
}
