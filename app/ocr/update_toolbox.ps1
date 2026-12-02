# In-place update for the toolbox: compare the newest published version with the local one, and
# download + replace files only when the published one is actually newer.
#
# Called by the "check for updates" button in the .hta, two modes:
#   check - read the published version, compare with <root>\CHANGELOG.md, report only.
#   apply - repeat that comparison first; if the published version is not newer, stop right there
#           (no download). Otherwise fetch the release zip, unpack it and copy the toolbox
#           files over this folder. app\data is never touched, so the locked character, the
#           picked read region, the self-check signature and the pet history survive, and the
#           bank of questions is backed up to app\data\ocr_tiku.prev.txt before it is replaced
#           by the one from the package (the question bank can be edited in the toolbox, so a
#           hand-edited copy would otherwise be lost without trace).
#
# Where the version comes from (default: the Baidu Pan share first, the Gitee repository as the
# fallback):
#   The release folder shared on Baidu Pan is asked first. That folder is readable without
#   logging in - submit the access code, take the cookie it sets, then ask for the listing - so
#   the newest "_v<version>.zip" (or ".exe") name in it IS the published version, and it answers
#   in a second or two instead of depending on the repository being reachable. Baidu gives an
#   anonymous client no download link (sharedownload answers errno=118 "illegal operation"), so a
#   version found only there is reported as status=manual: the caller shows the share link and
#   offers the repository route as a button, which is exactly -NoCloud.
#   The repository carries both the version record (raw CHANGELOG.md) and the package
#   (release\latest.zip, fetched raw as well: Gitee hands out source archives only to a logged-in
#   visitor, which a player is not), so it is asked whenever the share cannot be read, and it is
#   the only side that can hand the package over. A package= override (or -PackageUrl) is still
#   fetched when only the share knows a version.
#   When only one of the two is readable the other one is simply skipped, never fatal.
#
# -NoCloud skips the share entirely (repository only: the HTA auto-update button, the offline
# test), -CloudOnly does the opposite (share only), -VersionUrl/-PackageUrl pin plain url mode.
#
# app\data\update_source.txt can move or pin the sources, one key=value per line:
#   share=<share path or https://pan.baidu.com/s/xxxx>  default 1PPAo-s-AXvYV6QssWiAy7Q
#   pwd=<access code of that share>                     default ttcj
#   folder=<folder inside the share>                    default MHToolbox
#   version=<url or path of CHANGELOG.md>               read the version from here only
#   package=<url or path of the release zip>            override the download source
# A version= line switches the whole check to plain url mode (used by the offline test).
#
# Progress goes to -OutFile as plain key=value lines, rewritten in full after every step, so
# the caller can show "downloading..." and then pick up the final status without a protocol:
#   status=checking|downloading|extracting|applying|available|manual|latest|local_newer|applied|error
#   local=1.2.2  remote=1.2.3  cloud=1.2.3  source=gitee|cloud|url  files=13  msg=...  detail=...
#   link=https://pan.baidu.com/s/<share>?pwd=<code>   (handed to the player when manual)
# Every value sits on its own line and is only ever written by a whole-file replace, so the
# reader never sees a half-written file.
#
# ASCII only, like the other scripts under app\ocr - keep it that way.
param(
    [ValidateSet('check', 'apply')][string]$Mode = 'check',
    [string]$Root = '',
    [string]$OutFile = '',
    [string]$VersionUrl = '',
    [string]$PackageUrl = '',
    [string]$Share = '',
    [string]$SharePwd = '',
    [string]$ShareFolder = '',
    [string]$PanHost = '',
    [switch]$NoCloud,
    [switch]$CloudOnly
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.IO.Compression.FileSystem

# Windows PowerShell 5.1 still offers TLS 1.0 first, and the hosts refuse that handshake.
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor `
        [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls11
} catch { }

# The repository is a mirror of the project on Gitee. Both files are read through the raw
# endpoint: the archive endpoints (repository/archive/master.zip) answer a HTML login page to an
# anonymous client, so the release package is kept committed at release\latest.zip instead
# (make-release.ps1 refreshes it on every pack) and downloaded as a plain file.
$defaultVersionUrl = 'https://gitee.com/V_HuaYan/Gadget/raw/master/CHANGELOG.md'
$defaultPackageUrl = 'https://gitee.com/V_HuaYan/Gadget/raw/master/release/latest.zip'
$defaultShare = '1PPAo-s-AXvYV6QssWiAy7Q'
$defaultSharePwd = 'ttcj'
$defaultShareFolder = 'MHToolbox'
# Baidu Pan answers the listing to a client that only knows the access code; everything goes
# through pan.baidu.com with the same app_id the web page uses. -PanHost points the same code at
# a local stand-in during tests, so the share path can be exercised without the live service.
# (The parameter cannot be called -PanBase: PowerShell variable names are case-insensitive, so
# $PanBase and $panBase below would be the same variable and the default would win.)
$panBase = 'https://pan.baidu.com'
if ($PanHost -ne '') { $panBase = $PanHost.TrimEnd('/') }
$panCommon = '&channel=chunlei&web=1&app_id=250528&clienttype=0'
$panUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
# Baidu Pan answers in one or two seconds when it answers at all. 12 s keeps a dead network from
# eating the whole budget: the share is asked first and the HTA gives up after 120 s.
$panTimeoutSec = 12
# The repository is only the fallback now, so it gets 15 s: if it has not answered by then the
# check fails instead of making the player wait on a hung connection. The same 15 s covers the
# auto-update path (-NoCloud), where the repository is the only source.
$versionTimeoutSec = 15

# ---------------------------------------------------------------- result file

$S = @{
    status = 'checking'
    local  = ''
    remote = ''
    cloud  = ''
    source = ''
    link   = ''
    files  = 0
    # >0: the local version is already the published one, but this many new-interface files are
    # missing (the previous update ran an older copy of this script and could not copy them).
    gap    = 0
    # Markdown of the sections between the local and the announced version, escaped to one line:
    # the caller shows "what changed" before asking whether to update.
    notes  = ''
    msg    = ''
    detail = ''
}

function Save-State {
    if ($OutFile -eq '') { return }
    $text = 'status=' + $S.status + "`r`n" +
            'local=' + $S.local + "`r`n" +
            'remote=' + $S.remote + "`r`n" +
            'cloud=' + $S.cloud + "`r`n" +
            'source=' + $S.source + "`r`n" +
            'link=' + $S.link + "`r`n" +
            'files=' + $S.files + "`r`n" +
            'gap=' + $S.gap + "`r`n" +
            'notes=' + (('' + $S.notes -replace "`r`n", "`n") -replace "`n", '\n') + "`r`n" +
            'msg=' + ('' + $S.msg -replace "`r?`n", ' ') + "`r`n" +
            'detail=' + ('' + $S.detail -replace "`r?`n", ' | ') + "`r`n"
    $tmp = $OutFile + '.tmp'
    [IO.File]::WriteAllText($tmp, $text, (New-Object Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $tmp -Destination $OutFile -Force
}

# ---------------------------------------------------------------- versions

function Get-VersionFromText {
    param([string]$Text)
    if ($Text -eq '') { return '' }
    foreach ($line in ($Text -split "`r?`n")) {
        $m = [regex]::Match($line, '^\s*##\s+v?([0-9]+(\.[0-9]+)*)')
        if ($m.Success) { return $m.Groups[1].Value }
    }
    return ''
}

function Compare-VersionText {
    param([string]$A, [string]$B)
    if ($A -eq $B) { return 0 }
    $pa = $A.Split('.')
    $pb = $B.Split('.')
    $n = [Math]::Max($pa.Length, $pb.Length)
    for ($i = 0; $i -lt $n; $i++) {
        $x = 0
        $y = 0
        if ($i -lt $pa.Length) { [void][int]::TryParse($pa[$i], [ref]$x) }
        if ($i -lt $pb.Length) { [void][int]::TryParse($pb[$i], [ref]$y) }
        if ($x -lt $y) { return -1 }
        if ($x -gt $y) { return 1 }
    }
    return 0
}

# The sections of a CHANGELOG newer than $From (the local version) and not newer than $To (the
# published one), as raw markdown lines joined by LF. Save-State turns that into one line.
function Get-NotesText {
    param([string]$Text, [string]$From, [string]$To, [int]$MaxChars = 6000)
    if ($Text -eq '' -or $From -eq '') { return '' }
    $lines = New-Object System.Collections.Generic.List[string]
    $keep = $false
    foreach ($line in ($Text -split "`r?`n")) {
        if ($line -match '^\s*##\s+') {
            $ver = Get-VersionFromText $line
            if ($ver -eq '') { break }
            # Sections are newest first: once one is not newer than the local version, stop.
            if ((Compare-VersionText $ver $From) -le 0) { break }
            $keep = ((Compare-VersionText $ver $To) -le 0)
            if ($keep) { $lines.Add($line.Trim()) }
            continue
        }
        if ($keep) { $lines.Add($line.TrimEnd()) }
    }
    while ($lines.Count -gt 0 -and $lines[$lines.Count - 1].Trim() -eq '') {
        $lines.RemoveAt($lines.Count - 1)
    }
    $text = ($lines -join "`n")
    if ($text.Length -gt $MaxChars) { $text = $text.Substring(0, $MaxChars) }
    return $text
}

# ---------------------------------------------------------------- new interface files

# The new interface is the WebView2 shell plus the pages it shows. A toolbox whose last update ran
# an older copy of this script has the new version number but none of these files: that copy's
# list did not know about ui\ and the shell, so it only replaced the .hta and the scripts. The
# version comparison would then answer "up to date" forever, so the gap is measured here and one
# more download fills it in, even though nothing about the version changes.
#
# Every entry is the place a 1.7.2+ release keeps it: the pages under ui\ and the shell at the
# toolbox root. A copy that still has the shell under app\shell\ (1.5.0 - 1.7.1) counts as
# missing on purpose - the root is the only place the .hta may run --run tasks from, so one
# extra download moves the launcher there and the layout ends up as shipped.
$shellFiles = @(
    'ui\index.html'
    'ui\style.css'
    'ui\app.js'
    'Toolbox.exe'
    'WebView2Loader.dll'
    'Microsoft.Web.WebView2.Core.dll'
    'Microsoft.Web.WebView2.WinForms.dll'
)

function Get-ShellGap {
    param([string]$Base)
    $gap = New-Object System.Collections.Generic.List[string]
    foreach ($rel in $shellFiles) {
        if (-not (Test-Path -LiteralPath (Join-Path $Base $rel))) { $gap.Add($rel) }
    }
    return $gap
}

# ---------------------------------------------------------------- baidu pan share

function Get-PanText {
    param([string]$Url, $Sess, [string]$SharePath)
    $hdr = @{
        Accept = 'application/json, text/plain, */*'
        'Accept-Language' = 'zh-CN,zh;q=0.9'
        Referer = $panBase + '/s/' + $SharePath
    }
    if ($null -eq $Sess) {
        $resp = Invoke-WebRequest -Uri $Url -Headers $hdr -UserAgent $panUa -UseBasicParsing -TimeoutSec $panTimeoutSec
    } else {
        $resp = Invoke-WebRequest -Uri $Url -Headers $hdr -UserAgent $panUa -WebSession $Sess `
            -UseBasicParsing -TimeoutSec $panTimeoutSec
    }
    # Raw bytes decoded as UTF-8: the listing carries Chinese file names and promises no charset.
    return [Text.Encoding]::UTF8.GetString($resp.RawContentStream.ToArray())
}

function Get-PanList {
    param([string]$Uk, [string]$ShareId, [string]$Dir, $Sess, [string]$SharePath, [switch]$Root)
    $t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    # root=1 lists the shared folder itself; a plain dir=/ listing of such a share answers errno=2.
    $extra = ''
    if ($Root) { $extra = '&root=1' }
    $Url = $panBase + '/share/list?uk=' + $Uk + '&shareid=' + $ShareId + '&order=other&desc=1' +
        '&showempty=0&page=1&num=100&dir=' + [Uri]::EscapeDataString($Dir) + '&t=' + $t + $extra + $panCommon
    return ((Get-PanText $Url $Sess $SharePath) | ConvertFrom-Json)
}

# The share is readable but not downloadable for an anonymous client, so the only public fact
# about a release is its name. The folder holds "<name>_v<version>.zip" plus the matching exe;
# the highest version in either name is the published one.
function Get-CloudVersion {
    param([string]$SharePath, [string]$Pwd, [string]$Folder)
    if ($Pwd -eq '') {
        throw 'The share needs an access code but none is configured (key pwd=).'
    }
    $Sess = New-Object Microsoft.PowerShell.Commands.WebRequestSession

    # 1. the share page itself, so the calls below run with the cookies it sets
    $null = Invoke-WebRequest -Uri ($panBase + '/s/' + $SharePath + '?pwd=' + $Pwd) -UseBasicParsing `
        -UserAgent $panUa -WebSession $Sess -TimeoutSec $panTimeoutSec

    # 2. submit the access code; the short form drops the leading 1 of the /s/ path
    $short = $SharePath
    if ($short.Length -gt 1 -and $short.StartsWith('1')) { $short = $short.Substring(1) }
    $t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $verifyUrl = $panBase + '/share/verify?surl=' + $short + '&t=' + $t + $panCommon
    $vr = Invoke-WebRequest -Uri $verifyUrl -Method POST -Body ('pwd=' + $Pwd) `
        -ContentType 'application/x-www-form-urlencoded' -Headers @{ Referer = $panBase + '/s/' + $SharePath } `
        -UserAgent $panUa -WebSession $Sess -UseBasicParsing -TimeoutSec $panTimeoutSec
    $vj = ([Text.Encoding]::UTF8.GetString($vr.RawContentStream.ToArray())) | ConvertFrom-Json
    if ($vj.errno -ne 0) {
        throw ('The share rejected the access code (errno=' + $vj.errno + ').')
    }

    # 3. who owns the share and which id it has, both printed into the rendered page
    $html = Get-PanText ($panBase + '/s/' + $SharePath) $Sess $SharePath
    $mShare = [regex]::Match($html, '"shareid"\s*:\s*"?([0-9]+)')
    $mUk = [regex]::Match($html, '"share_uk"\s*:\s*"?([0-9]+)')
    if (-not $mShare.Success -or -not $mUk.Success) {
        throw 'The share page did not carry a share id (page layout changed?).'
    }
    $shareId = $mShare.Groups[1].Value
    $uk = $mUk.Groups[1].Value

    # 4. where the packages live. Candidates, in order: the folder named by -ShareFolder, the
    #    paths the share page itself prints, the share root. The page list matters because a
    #    "multi file" share keeps its entries under a pseudo root "/sharelink<uk>-<shareid>/<name>",
    #    and that path is the only way to list inside the shared folder (dir=/<name> answers
    #    errno=2 on such a share).
    $pageDirs = New-Object System.Collections.Generic.List[string]
    $pageFiles = New-Object System.Collections.Generic.List[string]
    $fl = [regex]::Match($html, '"file_list":\s*\[(.*?)\]\s*,\s*"errortype"',
        [Text.RegularExpressions.RegexOptions]::Singleline)
    if ($fl.Success) {
        foreach ($o in [regex]::Matches($fl.Groups[1].Value, '\{[^{}]*\}')) {
            $n = [regex]::Match($o.Value, '"server_filename":"([^"]*)"')
            if (-not $n.Success) { continue }
            if ($o.Value -match '"isdir":\s*1\b') {
                $p = [regex]::Match($o.Value, '"path":"([^"]*)"')
                if ($p.Success) { $pageDirs.Add($p.Groups[1].Value) }
            } else {
                $pageFiles.Add($n.Groups[1].Value)
            }
        }
    }
    $dirs = New-Object System.Collections.Generic.List[string]
    $wantedDir = '/' + $Folder.Trim('/')
    if ($wantedDir -ne '/') { $dirs.Add($wantedDir) }
    foreach ($pd in $pageDirs) { if (-not $dirs.Contains($pd)) { $dirs.Add($pd) } }
    if (-not $dirs.Contains('/')) { $dirs.Add('/') }
    $best = ''
    # Files the page listed itself count too: a share of plain files has no folder to list.
    foreach ($n in $pageFiles) {
        $m = [regex]::Match($n, '_v([0-9]+(\.[0-9]+)*)\.(zip|exe)$')
        if (-not $m.Success) { continue }
        $v = $m.Groups[1].Value
        if ($best -eq '' -or (Compare-VersionText $v $best) -gt 0) { $best = $v }
    }
    $lastErr = ''
    # "listed fine, but no package inside" must not be reported as "the listing failed": the
    # fallback dir '/' answers errno=2 on the live service even when the real folder was just
    # read, so remember whether any dir answered at all.
    $listed = $false
    foreach ($dir in $dirs) {
        # A share that points AT the release folder (instead of at its parent) answers the plain
        # dir=/ listing with errno=2 ("the link is broken"); the same listing with root=1 walks the
        # shared folder and returns its contents, so try both before giving up on '/'.
        $variants = @($false)
        if ($dir -eq '/') { $variants = @($false, $true) }
        foreach ($useRoot in $variants) {
            # The listing endpoint now and then answers errno=2 to a burst of requests (risk
            # control); one short retry is enough, and it keeps "the folder is empty"
            # distinguishable from "the API refused".
            $json = $null
            for ($attempt = 0; $attempt -lt 2; $attempt++) {
                try {
                    $json = Get-PanList $uk $shareId $dir $Sess $SharePath -Root:$useRoot
                } catch {
                    $json = $null
                    $lastErr = 'no answer for ' + $dir + ': ' + $_.Exception.Message
                }
                if ($null -ne $json -and [string]$json.errno -eq '0') { break }
                if ($null -ne $json) { $lastErr = 'errno=' + $json.errno + ' for ' + $dir }
                if ($attempt -eq 0) { Start-Sleep -Milliseconds 800 }
            }
            if ($null -eq $json -or [string]$json.errno -ne '0') { continue }
            $listed = $true
            $lastErr = ''
            foreach ($it in @($json.list)) {
                if ($null -eq $it) { continue }
                if ($it.isdir -ne 0) { continue }
                $m = [regex]::Match($it.server_filename, '_v([0-9]+(\.[0-9]+)*)\.(zip|exe)$')
                if (-not $m.Success) { continue }
                $v = $m.Groups[1].Value
                if ($best -eq '' -or (Compare-VersionText $v $best) -gt 0) { $best = $v }
            }
            if ($best -ne '') { break }
        }
        if ($best -ne '') { break }
    }
    if ($best -eq '' -and -not $listed) { throw ('The share listing failed: ' + $lastErr) }
    return $best
}

# ---------------------------------------------------------------- fetch

function Test-RemoteUrl {
    param([string]$Url)
    return ($Url -match '^[a-zA-Z][a-zA-Z0-9+.-]*://')
}

function Get-RemoteText {
    param([string]$Url, [int]$TimeoutSec = 25)
    if (Test-RemoteUrl $Url) {
        $resp = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec $TimeoutSec `
            -UserAgent 'Mozilla/5.0 (compatible; MengHuanToolbox)'
        # Decode the raw bytes as UTF-8: a response without a charset header would otherwise be
        # read as Latin-1 and turn the Chinese notes into noise (irrelevant for the version
        # line, but the whole file is parsed).
        return [Text.Encoding]::UTF8.GetString($resp.RawContentStream.ToArray())
    }
    return [IO.File]::ReadAllText($Url, [Text.Encoding]::UTF8)
}

function Save-RemoteFile {
    param([string]$Url, [string]$Path)
    if (Test-RemoteUrl $Url) {
        Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 600 `
            -UserAgent 'Mozilla/5.0 (compatible; MengHuanToolbox)' -OutFile $Path
    } else {
        Copy-Item -LiteralPath $Url -Destination $Path -Force
    }
}

# ---------------------------------------------------------------- paths

if ($Root -eq '') {
    # <root>\app\ocr\update_toolbox.ps1 -> <root>
    $Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
}
$Root = $Root.TrimEnd('\', '/')
if (-not (Test-Path -LiteralPath $Root)) {
    throw ('Toolbox folder not found: ' + $Root)
}
$Root = (Resolve-Path -LiteralPath $Root).Path
$dataDir = Join-Path $Root 'app\data'
if (-not (Test-Path -LiteralPath $dataDir)) {
    New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
}

# update_source.txt first, then an explicit switch on top of it, then the built-in defaults, so
# a mirror can be configured once and still be overridden when testing.
$fromFileVersion = ''
$fromFilePackage = ''
$fromFileShare = ''
$fromFilePwd = ''
$fromFileFolder = ''
$sourceFile = Join-Path $dataDir 'update_source.txt'
if (Test-Path -LiteralPath $sourceFile) {
    foreach ($line in ([IO.File]::ReadAllText($sourceFile, [Text.Encoding]::UTF8) -split "`r?`n")) {
        $t = $line.Trim()
        if ($t -eq '' -or $t.StartsWith('#')) { continue }
        $eq = $t.IndexOf('=')
        if ($eq -le 0) { continue }
        $key = $t.Substring(0, $eq).Trim().ToLower()
        $val = $t.Substring($eq + 1).Trim()
        if ($key -eq 'version') { $fromFileVersion = $val }
        if ($key -eq 'package') { $fromFilePackage = $val }
        if ($key -eq 'share') { $fromFileShare = $val }
        if ($key -eq 'pwd') { $fromFilePwd = $val }
        if ($key -eq 'folder') { $fromFileFolder = $val }
    }
}
if ($VersionUrl -eq '') { $VersionUrl = $fromFileVersion }
if ($PackageUrl -eq '') { $PackageUrl = $fromFilePackage }
if ($Share -eq '') { $Share = $fromFileShare }
if ($SharePwd -eq '') { $SharePwd = $fromFilePwd }
if ($ShareFolder -eq '') { $ShareFolder = $fromFileFolder }
if ($Share -eq '') { $Share = $defaultShare }
# The link may carry the code along as ?pwd=, which is used when nothing else sets it.
if ($Share -match '[?&]pwd=([A-Za-z0-9]+)' -and $SharePwd -eq '') { $SharePwd = $Matches[1] }
if ($SharePwd -eq '') { $SharePwd = $defaultSharePwd }
if ($ShareFolder -eq '') { $ShareFolder = $defaultShareFolder }
# Either the bare share path or the whole link is accepted for share=.
if ($Share -match '/s/([A-Za-z0-9_-]+)') { $Share = $Matches[1] }
if ($Share -match '^https?://') { throw ('Not a share path: ' + $Share) }

# A version= line (file or switch) means plain url mode: the share is then never touched.
$urlMode = ($VersionUrl -ne '')
# A package that was named explicitly is not the default repository one, so it can still be
# fetched when only the share knows a version (a mirror, or the offline test, looks just so).
$pkgExplicit = ($PackageUrl -ne '')
if ($VersionUrl -eq '') { $VersionUrl = $defaultVersionUrl }
if ($PackageUrl -eq '') { $PackageUrl = $defaultPackageUrl }
# The share page itself, so a manual download needs no link hard-coded in the caller.
$S.link = $panBase + '/s/' + $Share + '?pwd=' + $SharePwd

$S.local = ''
$localChangeLog = Join-Path $Root 'CHANGELOG.md'
if (Test-Path -LiteralPath $localChangeLog) {
    $S.local = Get-VersionFromText ([IO.File]::ReadAllText($localChangeLog, [Text.Encoding]::UTF8))
}
Save-State

# ---------------------------------------------------------------- main

$tmpRoot = Join-Path $dataDir 'update_tmp'
$pkgRoot = $null
$zipPath = $null
# The published CHANGELOG as it was read on the way (the notes below come from it).
$remoteText = ''

try {
    if ($S.local -eq '') {
        $S.status = 'error'
        $S.msg = 'local_version_missing'
        $S.detail = 'No version record (CHANGELOG.md) in ' + $Root
        Save-State
        exit 3
    }

    # ---- where is the published version?
    # The share first: it answers in a second or two and does not depend on the repository being
    # reachable. The repository is the fallback, and the only side that can hand the package over.
    if ($CloudOnly -and -not $NoCloud) {
        # Test hook: the share only, so a release-side problem can be shown without a mirror.
        try {
            $S.cloud = Get-CloudVersion $Share $SharePwd $ShareFolder
            if ($S.cloud -eq '') { throw 'no *_v<version>.zip or .exe in the share folder' }
            $S.source = 'cloud'
            $S.remote = $S.cloud
        } catch {
            $panErr = $_.Exception.Message
            $S.status = 'error'
            # An empty share folder is a release-side problem, not a network one: keep it apart so
            # the dialog can say "try again later" instead of blaming the player's network.
            if ($panErr.Contains('in the share folder')) { $S.msg = 'pan_empty' } else { $S.msg = 'pan_unreachable' }
            $S.detail = 'Baidu Pan: ' + $panErr
            Save-State
            exit 3
        }
    } elseif ($urlMode -or $NoCloud) {
        $S.source = $(if ($urlMode) { 'url' } else { 'gitee' })
        $readErr = ''
        $remoteText = ''
        try {
            $remoteText = Get-RemoteText $VersionUrl $versionTimeoutSec
        } catch {
            $readErr = $_.Exception.Message
        }
        $S.remote = Get-VersionFromText $remoteText
        if ($S.remote -eq '') {
            $S.status = 'error'
            $S.msg = 'remote_unreachable'
            $S.detail = 'Version record unreadable (' + $VersionUrl + '): ' + $readErr
            Save-State
            exit 3
        }
    } else {
        $panErr = ''
        try {
            $S.cloud = Get-CloudVersion $Share $SharePwd $ShareFolder
            if ($S.cloud -eq '') { throw 'no *_v<version>.zip or .exe in the share folder' }
            $S.source = 'cloud'
            $S.remote = $S.cloud
        } catch {
            $panErr = $_.Exception.Message
            $S.cloud = ''
        }
        if ($S.source -eq '') {
            try {
                $S.remote = Get-VersionFromText (Get-RemoteText $VersionUrl $versionTimeoutSec)
                if ($S.remote -eq '') { throw ('no "## x.y.z" line in ' + $VersionUrl) }
                $S.source = 'gitee'
                $S.detail = 'Baidu Pan: ' + $panErr + ' | Gitee answered instead.'
            } catch {
                $S.status = 'error'
                # An empty share folder is a release-side problem, not a network one: keep it apart
                # so the dialog can say "try again later" instead of blaming the player's network.
                if ($panErr.Contains('in the share folder')) { $S.msg = 'pan_empty' } else { $S.msg = 'sources_unreachable' }
                $S.detail = 'Baidu Pan: ' + $panErr + ' | Gitee: ' + $_.Exception.Message
                Save-State
                exit 3
            }
        }
    }
    Save-State

    $cmp = Compare-VersionText $S.remote $S.local
    if ($cmp -lt 0) {
        # Local ahead of the published one: never download, that would be a downgrade.
        $S.status = 'local_newer'
        $S.msg = 'up_to_date'
        Save-State
        exit 0
    }
    # Same version normally means "nothing to do", but a missing new interface still needs one
    # download (see $shellFiles above). Only the equal case qualifies: a local folder that is
    # ahead of the published one must never be replaced by an older package.
    $shellGap = @(Get-ShellGap $Root)
    $gapMode = ($cmp -eq 0 -and $shellGap.Count -gt 0)
    if ($cmp -eq 0 -and -not $gapMode) {
        $S.status = 'latest'
        $S.msg = 'up_to_date'
        Save-State
        exit 0
    }
    if ($gapMode) {
        $S.gap = $shellGap.Count
        $S.msg = 'shell_gap'
        Save-State
    }

    # ---- what changed between the two versions
    # The dialog shows this before asking whether to update. The share only announces a version,
    # so on that path the notes need one short extra read: a slow or blocked repository costs
    # the notes, never the check itself.
    if ($remoteText -eq '') {
        try { $remoteText = Get-RemoteText $VersionUrl 6 } catch { $remoteText = '' }
    }
    $S.notes = Get-NotesText $remoteText $S.local $S.remote
    Save-State

    # The share can announce a version but cannot hand over the file: unless a package source
    # was named explicitly there is nothing to download, so say so and let the caller offer the
    # share link. Never pretend the update happened.
    # A gap fill always has to download, so it is not handed over to the manual path even when
    # only the share answered: the default repository package is the one that carries ui\ and the
    # root shell as well. A package that is still older is caught by the package_stale check below.
    if ($S.source -eq 'cloud' -and -not $pkgExplicit -and -not $gapMode) {
        $S.status = 'manual'
        $S.msg = 'manual_update'
        Save-State
        exit 0
    }

    if ($Mode -eq 'check') {
        $S.status = 'available'
        if (-not $gapMode) { $S.msg = 'update_available' }
        Save-State
        exit 0
    }

    # ---- apply

    if (Test-Path -LiteralPath $tmpRoot) {
        Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
    New-Item -ItemType Directory -Path $tmpRoot -Force | Out-Null

    $S.status = 'downloading'
    $S.msg = 'downloading'
    Save-State
    $zipPath = Join-Path $tmpRoot 'package.zip'
    Save-RemoteFile $PackageUrl $zipPath
    if (-not (Test-Path -LiteralPath $zipPath)) {
        throw ('Download produced no file: ' + $PackageUrl)
    }
    $zipInfo = Get-Item -LiteralPath $zipPath
    if ($zipInfo.Length -lt 50000) {
        throw ('Downloaded file is too small to be a release (' + $zipInfo.Length + ' bytes): ' + $PackageUrl)
    }

    $S.status = 'extracting'
    $S.msg = 'extracting'
    Save-State
    $stage = Join-Path $tmpRoot 'stage'
    # ZipFile refuses entries that point outside the target folder (zip slip) on .NET 4.6.1+.
    [IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $stage)

    # A packed release wraps everything in one folder (the version folder), a hand-made zip may not.
    $topDirs = @(Get-ChildItem -LiteralPath $stage -Directory)
    $topFiles = @(Get-ChildItem -LiteralPath $stage -File)
    if ($topFiles.Count -eq 0 -and $topDirs.Count -eq 1 -and
        (Test-Path -LiteralPath (Join-Path $topDirs[0].FullName 'app'))) {
        $pkgRoot = $topDirs[0].FullName
    } elseif (Test-Path -LiteralPath (Join-Path $stage 'app')) {
        $pkgRoot = $stage
    } else {
        throw 'The package does not look like a toolbox release (no app folder inside).'
    }
    $pkgHta = @(Get-ChildItem -LiteralPath (Join-Path $pkgRoot 'app') -Filter *.hta -File)
    if ($pkgHta.Count -eq 0) {
        throw 'The package has no .hta under app\.'
    }

    # The version came from one source (the share) and the package from another (Gitee), so the
    # package must not be allowed to install something older than the user was just told about:
    # that would look like a downgrade and leave the cloud copy ahead of the installed one.
    $pkgNotes = Join-Path $pkgRoot 'CHANGELOG.md'
    $pkgVer = ''
    if (Test-Path -LiteralPath $pkgNotes) {
        $pkgVer = Get-VersionFromText ([IO.File]::ReadAllText($pkgNotes, [Text.Encoding]::UTF8))
    }
    if ($pkgVer -ne '' -and (Compare-VersionText $pkgVer $S.remote) -lt 0) {
        $S.status = 'error'
        $S.msg = 'package_stale'
        $S.detail = 'The package source still offers ' + $pkgVer + ' while the published version is ' + $S.remote + '.'
        Save-State
        exit 4
    }
    # A package ahead of the announcement is fine and worth installing: report what it really is.
    if ($pkgVer -ne '' -and (Compare-VersionText $pkgVer $S.remote) -gt 0) { $S.remote = $pkgVer }

    # The question bank is editable and importable from the toolbox, so a hand-edited copy is
    # easy to lose: keep one before the package version takes its place.
    $tiku = Join-Path $Root 'app\ocr_tiku.txt'
    if (Test-Path -LiteralPath $tiku) {
        try {
            Copy-Item -LiteralPath $tiku -Destination (Join-Path $dataDir 'ocr_tiku.prev.txt') -Force
        } catch { }
    }

    $S.status = 'applying'
    $S.msg = 'applying'
    Save-State

    $copied = 0
    $failed = New-Object Collections.ArrayList
    function Copy-One {
        param([string]$Rel)
        $src = Join-Path $pkgRoot $Rel
        $dst = Join-Path $Root $Rel
        $dir = Split-Path -Parent $dst
        try {
            if (-not (Test-Path -LiteralPath $dir)) {
                New-Item -ItemType Directory -Path $dir -Force | Out-Null
            }
            Copy-Item -LiteralPath $src -Destination $dst -Force
            try { Unblock-File -LiteralPath $dst -ErrorAction SilentlyContinue } catch { }
            $script:copied = $script:copied + 1
        } catch {
            $err = $_
            # The WebView2 shell exe cannot be overwritten while it runs, but Windows lets a
            # running binary be renamed: park the old copy as .old and retry. The shell deletes
            # leftover .old files the next time it starts.
            $done = $false
            if ($dst -match '\.(exe|dll)$' -and (Test-Path -LiteralPath $dst)) {
                $old = $dst + '.old'
                try {
                    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue }
                    Move-Item -LiteralPath $dst -Destination $old -Force
                    Copy-Item -LiteralPath $src -Destination $dst -Force
                    try { Unblock-File -LiteralPath $dst -ErrorAction SilentlyContinue } catch { }
                    $script:copied = $script:copied + 1
                    $done = $true
                } catch { $done = $false }
            }
            if (-not $done) { [void]$failed.Add($Rel + ': ' + $err.Exception.Message) }
        }
    }

    foreach ($f in (Get-ChildItem -LiteralPath $pkgRoot -Recurse -File)) {
        $rel = $f.FullName.Substring($pkgRoot.Length).TrimStart('\', '/')
        $low = $rel.ToLower()
        # Never touch the player's own state, wherever it sits.
        if ($low.StartsWith('app\data\')) { continue }
        $take = $false
        if ($rel -match '^app\\[^\\]+\.(hta|html)$') { $take = $true }
        elseif ($rel -match '^app\\ocr\\[^\\]+\.ps1$') { $take = $true }
        elseif ($low -eq 'app\ocr\ghost_texts.txt') { $take = $true }
        elseif ($low -eq 'app\ocr_tiku.txt') { $take = $true }
        # New interface: the pages the WebView2 shell shows and the shell itself.
        elseif ($rel -match '^ui\\[^\\]+\.(html|css|js)$') { $take = $true }
        elseif ($rel -match '^app\\shell\\[^\\]+\.(exe|dll)$') { $take = $true }
        # The launcher moved to the toolbox root in 1.7.2; only its own four names, never any
        # other exe a package might carry at that level.
        elseif ($rel -match '^(Toolbox\.exe|WebView2Loader\.dll|Microsoft\.Web\.WebView2\.(Core|WinForms)\.dll)$') { $take = $true }
        elseif ($rel -match '^[^\\]+\.md$') { $take = $true }
        elseif ($rel -match '^[^\\]+\.bat$') {
            # The packing button is a development tool and stays out of the payload; it marks
            # itself with "gadget-devtool" on its first lines.
            $head = ''
            try { $head = (@(Get-Content -LiteralPath $f.FullName -TotalCount 2 -Encoding Default) -join "`n") } catch { }
            if ($head -notmatch 'gadget-devtool') { $take = $true }
        }
        elseif ($low.StartsWith('docs\') -or $low.StartsWith('tools\')) { $take = $true }
        if ($take) { Copy-One $rel }
        Save-State
    }

    $S.files = $copied
    if ($failed.Count -gt 0) {
        $S.status = 'applied'
        $S.msg = 'applied_with_warnings'
        $S.detail = 'Could not replace: ' + ($failed -join ' | ')
    } else {
        $S.status = 'applied'
        $S.detail = ''
        if ($gapMode) {
            # The gap was measured before the download. A package built from the repository only
            # carries the sources: the compiled launcher (Toolbox.exe + the three WebView2 dlls)
            # is not inside it, so those four may still be missing once everything else is
            # replaced. Look again instead of answering "filled" without checking.
            $still = @(Get-ShellGap $Root)
            if ($still.Count -gt 0) {
                $S.msg = 'shell_gap_partial'
            } else {
                $S.msg = 'shell_gap_filled'
            }
        } else {
            $S.msg = 'applied'
        }
    }
    Save-State
    exit 0
} catch {
    $S.status = 'error'
    $S.msg = 'failed'
    $S.detail = $_.Exception.Message
    Save-State
    exit 1
} finally {
    if (Test-Path -LiteralPath $tmpRoot) {
        Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
