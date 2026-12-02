# Build the release handed to other players: a ready-to-run folder plus a zip of the same tree.
#
# Whitelist approach: only the files the toolbox actually needs are packed, so local state
# (locked character id, picked read region, per-account history, IDE settings) can never leak
# into a release by accident.
#
# One release per version, named after the version only so the file names stay short (the version
# already identifies the build; a timestamp made every name ~20 characters longer):
#   dist\<name>_v<version>\
#   dist\<name>_v<version>.zip
# Rebuilding the same version replaces that release in place - a retry after a fix must not leave
# two packages of the same version behind. Other versions in dist\ stay untouched.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\make-release.ps1
#   powershell ... -Version 1.1.0     # only if the notes for 1.1.0 are not written yet
#   powershell ... -NoPreview         # keep the existing preview pictures (no window opens)
#
# Before copying anything it re-captures the two README previews (tools\shot-preview.ps1, once
# with -Theme light, once with -Theme dark), so the pictures in README.md always show the UI that
# is about to ship - adding a feature and packing again is the whole update process for them. A
# capture that fails just warns: losing a preview must never fail a release.
#
# The version is the newest "## <version>" heading in CHANGELOG.md, and that same file ships in
# the package as the update notes - one place to edit, nothing to keep in sync. Because "check for
# updates" compares version numbers only, a version that was already packed and staged into
# dist\MHToolbox is compared against the new build: if the contents changed, a warning says that
# copies already on that version will never see it, and asks for a new version number.
#
# ASCII only, like the other tool scripts.
param(
    [string]$OutDir = 'dist',
    [string]$TopName = '',
    [string]$Version = '',
    [switch]$NoPreview,
    [switch]$NoCloud
)

# This script sits in tools\, so the project root is its parent folder - never the current
# working directory, or the result would depend on where it is launched from.
$root = Split-Path -Parent $PSScriptRoot

# Name the folder inside the zip after the toolbox itself, so the release is self-describing
# without hard-coding a Chinese literal here. The toolbox lives in app\ under the project root;
# pick the biggest .hta there (a stray test .hta would be far smaller).
if ($TopName -eq '') {
    $hta = Get-ChildItem -Path (Join-Path $root 'app\*.hta') -File -ErrorAction SilentlyContinue |
        Sort-Object Length -Descending | Select-Object -First 1
    if ($null -eq $hta) {
        Write-Error 'No .hta found under app\, nothing to package.'
        exit 1
    }
    $TopName = $hta.BaseName
}
if ($TopName -notmatch '^[^\\/:*?"<>|]+$') {
    Write-Error ('Base name "' + $TopName + '" contains characters that are not safe in a folder name.')
    exit 1
}

# Version: the newest section heading in CHANGELOG.md IS the current version, so the number in
# the package name can never disagree with the notes shipped inside it.
$notesFile = Join-Path $root 'CHANGELOG.md'
if ($Version -eq '') {
    if (Test-Path -LiteralPath $notesFile) {
        foreach ($line in (Get-Content -LiteralPath $notesFile -Encoding UTF8)) {
            if ($line -match '^##\s+v?([0-9][0-9A-Za-z._-]*)') { $Version = $Matches[1]; break }
        }
    }
    if ($Version -eq '') {
        Write-Error 'CHANGELOG.md is missing or has no "## <version>" section - cannot name the release.'
        exit 1
    }
} elseif (Test-Path -LiteralPath $notesFile) {
    if ($null -eq (Select-String -LiteralPath $notesFile -Pattern ('^##\s+v?' + [regex]::Escape($Version) + '(\s|$)') -ErrorAction SilentlyContinue)) {
        Write-Warning ('CHANGELOG.md has no section for ' + $Version + ' yet')
    }
}
if ($Version -notmatch '^[0-9A-Za-z._-]+$') {
    Write-Error ('Version "' + $Version + '" is not a plain number like 1.0.0.')
    exit 1
}

# ---- refresh the README previews before anything is copied -------------------
# README.md shows the window twice, day and night, and both pictures are screenshots of the window
# as it opens on this machine, taken right now: adding a feature and packing again keeps the docs
# in step without a separate step to forget. Each picture only replaces the file when the pixels
# differ, so rebuilding an unchanged UI leaves docs\preview-day.png / preview-night.png (and the
# git working tree) alone.
$preview = 'kept (capture skipped)'
if ($NoPreview) {
    $preview = 'skipped (-NoPreview)'
} else {
    $shot = Join-Path $PSScriptRoot 'shot-preview.ps1'
    if (-not (Test-Path -LiteralPath $shot)) {
        $preview = 'kept (tools\shot-preview.ps1 not found)'
    } else {
        $written = 0
        $same = 0
        $failed = @()
        foreach ($theme in @('light', 'dark')) {
            $shotOut = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass `
                -File $shot -Theme $theme
            $shotText = (@($shotOut) -join "`n")
            foreach ($l in @($shotOut)) { if ($l -ne '') { Write-Output $l } }
            if ($LASTEXITCODE -ne 0) { $failed += $theme }
            elseif ($shotText -match 'PREVIEW file  = unchanged') { $same++ }
            else { $written++ }
        }
        if ($failed.Count -eq 2) {
            $preview = 'kept (both captures failed, see PREVIEW lines above)'
        } elseif ($failed.Count -gt 0) {
            $preview = 'partial (' + ($failed -join ' + ') + ' failed, the other one is fresh)'
        } elseif ($written -eq 0) {
            $preview = 'up to date (both already match this window)'
        } elseif ($same -eq 0) {
            $preview = 'refreshed from the current window (day + night)'
        } else {
            $preview = 'refreshed (' + $written + ' rewritten, ' + $same + ' unchanged)'
        }
    }
}

# Only what a player needs: the readme (plus the screenshots it embeds), the app\ folder and the
# new ui\ folder. No .bat ships: the exe launcher is compiled below, straight into the package
# root, so opening the folder shows a program to double-click instead of a script to find.
# The developer helpers in tools\ (including this script) stay out of the release.
$patterns = @(
    '*.md',
    'docs\*.png',
    'app\*.hta',
    'app\*.html',
    'app\ocr\*.ps1',
    'app\ocr\ghost_texts.txt',
    'app\ocr_tiku.txt',
    'ui\*.html',
    'ui\*.css',
    'ui\*.js'
)
$skip = @('make-release.ps1')

$files = New-Object System.Collections.Generic.List[object]
foreach ($p in $patterns) {
    foreach ($f in @(Get-ChildItem -Path (Join-Path $root $p) -File -ErrorAction SilentlyContinue)) {
        if ($skip -contains $f.Name) { continue }
        $files.Add($f)
    }
}
if ($files.Count -eq 0) {
    Write-Error 'Nothing matched, check that you run this from the project folder.'
    exit 1
}

$dist = Join-Path $root $OutDir
if (-not (Test-Path -LiteralPath $dist)) { New-Item -ItemType Directory -Path $dist | Out-Null }

# ---- stage 0: name it after the version, replace an older build of it -----
# The version alone names the release, so folder / zip / exe all stay short. Rebuilding the same
# version wipes that release first instead of piling up "-2" copies: two packages of the same
# version cannot be told apart once they are handed out.
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$relName = $TopName + '_v' + $Version
$stage = Join-Path $dist $relName
$zipPath = Join-Path $dist ($relName + '.zip')

# Same version, different contents: the one case players never see. "Check for updates" compares
# version numbers only (UpdVerCmp in the HTA), so repacking a version that already reached the
# players changes nothing for the machines that are on it. Read the previous build of this
# version (stage 0 wipes it right below) and report the difference. Nothing is blocked: packing
# the same version again before the first upload is the normal loop, so the loud warning only
# fires when dist\MHToolbox already carries this version - i.e. it was staged for players.
$stagedZip = Join-Path (Join-Path $dist 'MHToolbox') ($relName + '.zip')
$guard = 'new version, nothing to compare'
$staleStaged = $false
$changed = @()
if (Test-Path -LiteralPath $stage) {
    $prev = @{}
    foreach ($f in @(Get-ChildItem -LiteralPath $stage -Recurse -File)) {
        $prev[$f.FullName.Substring($stage.Length + 1)] = $f.FullName
    }
    $diff = New-Object System.Collections.Generic.List[string]
    foreach ($f in $files) {
        $rel = $f.FullName.Substring($root.Length + 1)
        if (-not $prev.ContainsKey($rel)) { $diff.Add($rel + ' (new)'); continue }
        $h1 = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash
        $h2 = (Get-FileHash -LiteralPath $prev[$rel] -Algorithm SHA256).Hash
        if ($h1 -ne $h2) { $diff.Add($rel) }
    }
    $seen = @{}
    foreach ($f in $files) { $seen[$f.FullName.Substring($root.Length + 1)] = $true }
    foreach ($rel in $prev.Keys) {
        # The shell is compiled fresh on every pack (a rebuilt exe never hashes the same), so it must
        # not show up as "dropped": at the package root from 1.7.2 on, under app\shell\ before.
        if ($rel.StartsWith('app\shell\', [StringComparison]::OrdinalIgnoreCase)) { continue }
        if ($rel.IndexOf('\') -lt 0 -and $rel -match '\.(exe|dll)$') { continue }
        if (-not $seen.ContainsKey($rel)) { $diff.Add($rel + ' (dropped)') }
    }
    $changed = @($diff)
    if ($changed.Count -eq 0) {
        $guard = 'same version, rebuilt with no file change'
    } elseif (Test-Path -LiteralPath $stagedZip) {
        $staleStaged = $true
        $guard = 'same version, ' + $changed.Count + ' file(s) changed SINCE it was staged for players'
    } else {
        $guard = 'same version, ' + $changed.Count + ' file(s) changed (not staged yet)'
    }
} elseif (Test-Path -LiteralPath $stagedZip) {
    $guard = 'same version, staged before but the previous build folder is gone (cannot compare)'
}

$replaced = $false
if (Test-Path -LiteralPath $stage) {
    Remove-Item -LiteralPath $stage -Recurse -Force
    $replaced = $true
}
if (Test-Path -LiteralPath $zipPath) {
    Remove-Item -LiteralPath $zipPath -Force
    $replaced = $true
}

# ---- stage 1: the standalone folder -------------------------------------------
# Built first so the layout can be inspected and run in place (double-click the launcher);
# the zip is then produced from exactly this tree, so the two can never drift apart.
New-Item -ItemType Directory -Path $stage | Out-Null
$copied = 0
foreach ($f in $files) {
    $rel = $f.FullName.Substring($root.Length + 1)
    $target = Join-Path $stage $rel
    $targetDir = Split-Path -Parent $target
    if (-not (Test-Path -LiteralPath $targetDir)) { New-Item -ItemType Directory -Path $targetDir | Out-Null }
    Copy-Item -LiteralPath $f.FullName -Destination $target -Force
    $copied++
}

# ---- stage 1b: build the WebView2 shell into the release ---------------------
# The shell is compiled here instead of being copied, so the binary always matches the ui\ that
# ships beside it. It lands at the package root: that is the file a player double-clicks after
# unzipping, and the whole folder is one program plus its dlls. A failure only warns: the classic
# .hta in app\ still runs on its own.
$shellLine = 'skipped (tools\build-shell.ps1 not found)'
$shellExe = Join-Path $stage 'Toolbox.exe'
$buildShell = Join-Path $PSScriptRoot 'build-shell.ps1'
if (Test-Path -LiteralPath $buildShell) {
    try {
        $null = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass `
            -File $buildShell -OutDir $stage -Release
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $shellExe)) {
            $shellLine = 'FAILED (build-shell.ps1 exit ' + $LASTEXITCODE + ')'
        } else {
            $shellKB = [math]::Round((Get-Item -LiteralPath $shellExe).Length / 1KB)
            $shellLine = 'built ' + $shellKB + ' KB at the package root (3 dlls beside it)'
        }
    } catch {
        $shellLine = 'FAILED (' + $_.Exception.Message + ')'
    }
}

# ---- stage 1c: mirror the fresh shell back into the repository root ----------
# "Check for updates" downloads release\latest.zip from the repository (stage 2b), which carries
# only what is committed. The compiled shell is not committed by itself, and without a copy at the
# repository root an online update can never fill the four shell files in - it would keep saying
# "pages updated, launcher still missing". Copying the build back after stage 1b puts the same
# binaries into the next commit, so the package a player installs from is complete.
# Only a real dist\ build touches the working tree: a test build elsewhere must not change the
# repository.
# The copy must not dirty the working tree on every pack: csc stamps a new PE timestamp (and MVID)
# into each build, so two builds of the same source never hash the same. The three dlls are copied
# verbatim and compare by hash, but for Toolbox.exe the question is the one verify-release.ps1
# asks - "was this copy built from the shell sources currently in the repo" - so read its PE
# timestamp back and replace it only when a source moved after that build (or the size changed,
# which no rebuild of the same source does). A plain repack therefore ends with "nothing to
# commit" instead of four binary files in git status.
function Get-MakePeStamp($path) {
    $fs = $null
    try {
        $fs = [IO.File]::OpenRead($path)
        $br = New-Object IO.BinaryReader($fs)
        $fs.Position = 0x3C
        $pe = $br.ReadInt32()
        if ($pe -le 0 -or $pe -gt ($fs.Length - 16)) { return $null }
        $fs.Position = $pe
        if ($br.ReadUInt32() -ne 0x00004550) { return $null }
        $fs.Position = $pe + 8
        $sec = $br.ReadUInt32()
        if ($sec -eq 0) { return $null }
        return ([datetime]'1970-01-01Z').ToLocalTime().AddSeconds([double]$sec)
    } catch { return $null } finally { if ($fs -ne $null) { $fs.Dispose() } }
}
$shellNewest = $null
foreach ($rel in @('shell\ToolboxShell.cs', 'shell\ToolboxTasks.cs', 'shell\ToolboxLook.cs', 'shell\app.manifest', 'tools\icon\app.ico')) {
    $p = Join-Path $root $rel
    if (-not (Test-Path -LiteralPath $p)) { continue }
    $t = (Get-Item -LiteralPath $p).LastWriteTime
    if ($shellNewest -eq $null -or $t -gt $shellNewest) { $shellNewest = $t }
}
$repoLine = 'skipped (not building into dist)'
if ($OutDir -eq 'dist') {
    $repoNames = @('Toolbox.exe', 'WebView2Loader.dll', 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll')
    $repoDone = 0
    $repoSame = 0
    $repoBusy = @()
    foreach ($leaf in $repoNames) {
        $srcFile = Join-Path $stage $leaf
        $dstFile = Join-Path $root $leaf
        if (-not (Test-Path -LiteralPath $srcFile)) { continue }
        if (Test-Path -LiteralPath $dstFile) {
            if ($leaf -eq 'Toolbox.exe') {
                $built = Get-MakePeStamp $dstFile
                $sameSize = ((Get-Item -LiteralPath $dstFile).Length -eq (Get-Item -LiteralPath $srcFile).Length)
                if ($sameSize -and $built -ne $null -and ($shellNewest -eq $null -or $built -ge $shellNewest.AddSeconds(-2))) {
                    $repoSame++
                    continue
                }
            } elseif ((Get-FileHash -LiteralPath $srcFile -Algorithm SHA256).Hash -eq (Get-FileHash -LiteralPath $dstFile -Algorithm SHA256).Hash) {
                $repoSame++
                continue
            }
        }
        try {
            Copy-Item -LiteralPath $srcFile -Destination $dstFile -Force
            $repoDone++
        } catch {
            # A toolbox running from the repository root holds its own exe; packing still succeeded.
            $repoBusy += $leaf
        }
    }
    if ($repoBusy.Count -gt 0) {
        $repoLine = 'PARTIAL: ' + $repoDone + ' updated, ' + $repoSame + ' unchanged, could not replace ' + ($repoBusy -join ', ') + ' (close the toolbox and pack again)'
    } elseif ($repoDone -eq 0) {
        $repoLine = 'nothing to commit (' + $repoSame + ' file(s) already current, built from these sources)'
    } else {
        $repoLine = 'repository root updated (' + $repoDone + ' file(s)), commit them so the online package carries the shell'
    }
}

# ---- stage 2: zip of that folder ----------------------------------------------
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($f in (Get-ChildItem -LiteralPath $stage -Recurse -File)) {
        $rel = $f.FullName.Substring($stage.Length + 1).Replace('\', '/')
        $entry = $relName + '/' + $rel
        [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $zip, $f.FullName, $entry, [System.IO.Compression.CompressionLevel]::Optimal)
    }
} finally {
    $zip.Dispose()
}

$zipInfo = Get-Item -LiteralPath $zipPath

# ---- stage 2b: the online package lives in the repository too -------------------
# Gitee answers repository/archive/master.zip with a HTML login page to an anonymous visitor, so
# "check for updates" cannot fetch the repository the way it did on GitHub. The package built
# above is kept committed at release\latest.zip instead and downloaded through the raw endpoint,
# which needs no login. Only a real dist\ build writes into the working tree, and a repack of
# unchanged sources must not dirty it: compare the entry list and hashes with the copy already
# there, holding the launcher to its PE build time (csc stamps a new timestamp into every build -
# same reasoning as stage 1c).
function Get-PackageSig($zipPath) {
    # Every entry except the launcher, keyed by its path inside the version folder: the version
    # number itself is not compared, so a new version with identical contents still shows up as a
    # difference through CHANGELOG.md.
    $lines = New-Object System.Collections.Generic.List[string]
    $z = $null
    try {
        $z = [IO.Compression.ZipFile]::OpenRead($zipPath)
        foreach ($e in $z.Entries) {
            if ([string]::IsNullOrEmpty($e.Name)) { continue }
            $rel = $e.FullName.Replace('/', '\')
            $i = $rel.IndexOf('\')
            if ($i -ge 0) { $rel = $rel.Substring($i + 1) }
            if ($rel -eq 'Toolbox.exe') { continue }
            $s = $e.Open()
            try {
                $sha = [Security.Cryptography.SHA256]::Create()
                try { $h = ([BitConverter]::ToString($sha.ComputeHash($s))).Replace('-', '') }
                finally { $sha.Dispose() }
            } finally { $s.Dispose() }
            $lines.Add($rel + '=' + $h)
        }
    } catch { return '' } finally { if ($z -ne $null) { $z.Dispose() } }
    $arr = $lines.ToArray()
    [Array]::Sort($arr, [StringComparer]::Ordinal)
    return ($arr -join "`n")
}
function Get-ZipPeStamp($zipPath) {
    $z = $null
    try {
        $z = [IO.Compression.ZipFile]::OpenRead($zipPath)
        foreach ($e in $z.Entries) {
            if ($e.Name -ne 'Toolbox.exe') { continue }
            $ms = New-Object IO.MemoryStream
            $s = $e.Open()
            try { $s.CopyTo($ms) } finally { $s.Dispose() }
            $b = $ms.ToArray()
            $ms.Dispose()
            if ($b.Length -lt 0x40) { return $null }
            $pe = [BitConverter]::ToInt32($b, 0x3C)
            if ($pe -le 0 -or $pe -gt ($b.Length - 16)) { return $null }
            if ([BitConverter]::ToUInt32($b, $pe) -ne 0x00004550) { return $null }
            $sec = [BitConverter]::ToUInt32($b, $pe + 8)
            if ($sec -eq 0) { return $null }
            return ([datetime]'1970-01-01Z').ToLocalTime().AddSeconds([double]$sec)
        }
    } catch { return $null } finally { if ($z -ne $null) { $z.Dispose() } }
    return $null
}
$pkgLine = 'skipped (not building into dist)'
if ($OutDir -eq 'dist') {
    $repoPkg = Join-Path (Join-Path $root 'release') 'latest.zip'
    $same = $false
    if (Test-Path -LiteralPath $repoPkg) {
        $want = Get-PackageSig $zipPath
        if ($want -ne '' -and $want -eq (Get-PackageSig $repoPkg)) {
            $built = Get-ZipPeStamp $repoPkg
            $same = ($built -ne $null -and ($shellNewest -eq $null -or $built -ge $shellNewest.AddSeconds(-2)))
        }
    }
    if ($same) {
        $pkgLine = 'already current (same package as this build), nothing to commit'
    } else {
        try {
            $pkgDir = Split-Path -Parent $repoPkg
            if (-not (Test-Path -LiteralPath $pkgDir)) { New-Item -ItemType Directory -Path $pkgDir | Out-Null }
            Copy-Item -LiteralPath $zipPath -Destination $repoPkg -Force
            $pkgLine = 'release\latest.zip updated, commit it so "check for updates" can download this version'
        } catch {
            $pkgLine = 'could not write release\latest.zip (' + $_.Exception.Message + ')'
        }
    }
}
Write-Output ('Version: ' + $Version)
Write-Output ('Folder : ' + $stage)
Write-Output ('Packed : ' + $copied + ' files (update notes = CHANGELOG.md)')
Write-Output ('Shell  : ' + $shellLine)
Write-Output ('RepoSrc: ' + $repoLine)
Write-Output ('RepoPkg: ' + $pkgLine)
Write-Output ('Zip    : ' + $zipPath)
Write-Output ('Size   : ' + [math]::Round($zipInfo.Length / 1KB, 1) + ' KB')
Write-Output ('Preview: ' + $preview)
Write-Output ('Reuse  : ' + $guard)
Write-Output ('Replace: ' + $(if ($replaced) { 'yes, an older build of this version was replaced' } else { 'no, this version was not in dist yet' }))
Write-Output ('Stamp  : ' + $stamp)
Write-Output 'Other versions in dist are untouched.'

# A version that already left this machine must not be reshaped: raise the number instead. The
# list is capped so the console stays readable when many files changed at once.
if ($staleStaged) {
    $show = @($changed | Select-Object -First 8)
    $more = ''
    if ($changed.Count -gt $show.Count) { $more = ' (+' + ($changed.Count - $show.Count) + ' more)' }
    Write-Output ''
    Write-Output ('[!] ' + $relName + ' is already in ' + (Join-Path $dist 'MHToolbox') + ', so it was staged for players.')
    Write-Output ('    Different from that build: ' + ($show -join ', ') + $more)
    Write-Output '    Toolbox copies already on this version compare version numbers only: they keep saying'
    Write-Output '    "already the newest" and never download this build.'
    Write-Output '    Add a new "## x.y.z" section at the top of CHANGELOG.md and pack again, unless'
    Write-Output '    nothing ever left this machine with the old build.'
}

# ---- stage 3: publish into the cloud sync folder -------------------------------
# sync-cloud stages this release for the Baidu Pan share folder, so packing already gets the
# upload ready (the last drag into the client stays manual).
# Only the real dist\ is published: a test build in another folder must never reach players.
# A problem here never fails the release - the files are already complete in dist\.
if ($OutDir -ne 'dist') {
    Write-Output 'Cloud  : skipped (not building into dist)'
} elseif ($NoCloud) {
    Write-Output 'Cloud  : skipped (-NoCloud)'
} else {
    $sync = Join-Path $PSScriptRoot 'sync-cloud.ps1'
    if (-not (Test-Path -LiteralPath $sync)) {
        Write-Output 'Cloud  : skipped (tools\sync-cloud.ps1 not found)'
    } else {
        try {
            $syncOut = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass `
                -File $sync -DistDir $OutDir -Version $Version
            foreach ($l in @($syncOut)) { if ($l -ne '') { Write-Output $l } }
        } catch {
            Write-Output ('Cloud  : skipped (' + $_.Exception.Message + ')')
        }
    }
}
