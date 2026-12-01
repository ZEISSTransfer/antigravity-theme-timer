<#
.SYNOPSIS
    Installs (or cleanly re-applies) antigravity-theme-timer into Antigravity 2.0 Desktop on Windows.

.DESCRIPTION
    Locates the Antigravity 2.0 installation dynamically via environment variables, verifies no
    running Antigravity process locks app.asar, creates a byte-exact app.asar.bak backup, and
    idempotently patches dist/preload.js inside resources\app.asar using pure PowerShell/.NET
    with zero external dependencies (no Node.js, Python, or asar CLI required).

.PARAMETER InstallDir
    Optional custom Antigravity installation directory. Defaults to automatic discovery
    starting at $env:LOCALAPPDATA\Programs\antigravity.

.PARAMETER ForceClose
    Automatically stops running Antigravity processes targeting InstallDir before patching.

.EXAMPLE
    .\scripts\install.ps1
.EXAMPLE
    .\scripts\install.ps1 -ForceClose
#>
[CmdletBinding()]
param(
    [string]$InstallDir = '',
    [switch]$ForceClose
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$MARKER_START = '// === ANTIGRAVITY-THEME-TIMER-START ==='
$MARKER_END   = '// === ANTIGRAVITY-THEME-TIMER-END ==='
$BLOCK_SIZE   = 4194304 # 4 MiB standard ASAR integrity block size

function Resolve-AntigravityDir {
    param([string]$CustomDir)
    if ($CustomDir) {
        $resolved = (Resolve-Path -LiteralPath $CustomDir -ErrorAction Stop).Path
        if (-not (Test-Path -LiteralPath (Join-Path $resolved 'resources\app.asar'))) {
            throw "resources\app.asar not found under specified directory: $resolved"
        }
        return $resolved
    }

    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\antigravity'),
        (Join-Path $env:LOCALAPPDATA 'Programs\Antigravity'),
        (Join-Path $env:ProgramFiles 'Antigravity'),
        (Join-Path $env:ProgramFiles 'antigravity')
    ) | Select-Object -Unique

    foreach ($dir in $candidates) {
        if ($dir -and (Test-Path -LiteralPath (Join-Path $dir 'resources\app.asar'))) {
            return $dir
        }
    }

    # Fallback: check Windows Uninstall registry entries
    $regPaths = @(
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    foreach ($rp in $regPaths) {
        $items = Get-ItemProperty -Path $rp -ErrorAction SilentlyContinue |
            Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -match '^Antigravity\b' }
        foreach ($item in $items) {
            $loc = $null
            if ($item.PSObject.Properties['InstallLocation'] -and $item.InstallLocation) {
                $loc = $item.InstallLocation.Trim('"')
            } elseif ($item.PSObject.Properties['DisplayIcon'] -and $item.DisplayIcon) {
                $loc = Split-Path -Path ($item.DisplayIcon.Trim('"') -replace ',.*$', '') -Parent
            }
            if ($loc -and (Test-Path -LiteralPath (Join-Path $loc 'resources\app.asar'))) {
                return $loc
            }
        }
    }

    throw "Could not locate Antigravity 2.0 installation. Please pass -InstallDir <path>."
}

function Assert-AntigravityNotRunning {
    param([string]$TargetDir, [switch]$AllowClose)

    $running = @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue | Where-Object {
        try {
            $p = $_.Path
            if (-not $p) { return $true }
            return $p.StartsWith($TargetDir, [System.StringComparison]::OrdinalIgnoreCase)
        } catch {
            return $true
        }
    })

    if ($running.Count -eq 0) {
        return
    }

    if ($AllowClose) {
        Write-Host "[*] Stopping running Antigravity process(es)..." -ForegroundColor Yellow
        $running | Stop-Process -Force
        Start-Sleep -Milliseconds 1200
        return
    }

    throw "Antigravity is currently running ($($running.Count) process(es)). Please close Antigravity completely first, or re-run with -ForceClose."
}

function Read-AsarHeader {
    param([string]$AsarPath)
    $fs = [System.IO.File]::OpenRead($AsarPath)
    try {
        $br = New-Object System.IO.BinaryReader($fs)
        $p1 = $br.ReadUInt32()
        $headerSize = $br.ReadUInt32()
        $p3 = $br.ReadUInt32()
        $jsonLen = $br.ReadUInt32()
        if ($p1 -ne 4 -or $jsonLen -le 0 -or $headerSize -lt ($jsonLen + 8)) {
            throw "Invalid ASAR header in $AsarPath"
        }
        $jsonBytes = $br.ReadBytes($jsonLen)
        $dataOffset = [int64](8 + $headerSize)
        return @{
            HeaderJson = [System.Text.Encoding]::UTF8.GetString($jsonBytes)
            DataOffset = $dataOffset
            FileLength = $fs.Length
            PayloadLen = $fs.Length - $dataOffset
        }
    } finally {
        $fs.Close()
    }
}

function Find-JsonObjectSpan {
    <#
    .SYNOPSIS
        Finds the exact [startIndex, endIndex] (inclusive) of the JSON object value for a given
        property name inside a JSON slice, respecting strings and escape sequences.
    #>
    param(
        [string]$Json,
        [int]$SearchStart,
        [int]$SearchEnd,
        [string]$KeyName
    )

    $token = '"' + $KeyName + '"'
    $i = $SearchStart
    $depth = 0
    $inStr = $false
    $escaped = $false

    while ($i -le $SearchEnd) {
        $ch = $Json[$i]
        if ($inStr) {
            if ($escaped) {
                $escaped = $false
            } elseif ($ch -eq '\') {
                $escaped = $true
            } elseif ($ch -eq '"') {
                $inStr = $false
            }
            $i++
            continue
        }

        if ($ch -eq '"') {
            # At depth 1 inside current object, check if this key matches
            if ($depth -eq 1 -and ($i + $token.Length) -le $SearchEnd) {
                if ($Json.Substring($i, $token.Length) -eq $token) {
                    $j = $i + $token.Length
                    while ($j -le $SearchEnd -and [char]::IsWhiteSpace($Json[$j])) { $j++ }
                    if ($j -le $SearchEnd -and $Json[$j] -eq ':') {
                        $j++
                        while ($j -le $SearchEnd -and [char]::IsWhiteSpace($Json[$j])) { $j++ }
                        if ($j -le $SearchEnd -and $Json[$j] -eq '{') {
                            $objStart = $j
                            $objDepth = 0
                            $objStr = $false
                            $objEsc = $false
                            while ($j -le $SearchEnd) {
                                $c2 = $Json[$j]
                                if ($objStr) {
                                    if ($objEsc) { $objEsc = $false }
                                    elseif ($c2 -eq '\') { $objEsc = $true }
                                    elseif ($c2 -eq '"') { $objStr = $false }
                                } else {
                                    if ($c2 -eq '"') { $objStr = $true }
                                    elseif ($c2 -eq '{') { $objDepth++ }
                                    elseif ($c2 -eq '}') {
                                        $objDepth--
                                        if ($objDepth -eq 0) {
                                            return @{ Start = $objStart; End = $j }
                                        }
                                    }
                                }
                                $j++
                            }
                            throw "Unterminated JSON object for key '$KeyName'"
                        }
                    }
                }
            }
            $inStr = $true
            $i++
            continue
        }

        if ($ch -eq '{') { $depth++ }
        elseif ($ch -eq '}') {
            $depth--
            if ($depth -le 0) { break }
        }
        $i++
    }

    throw "JSON key '$KeyName' not found in ASAR header"
}

function Get-PreloadEntryInfo {
    param([string]$HeaderJson)
    $rootFiles = Find-JsonObjectSpan -Json $HeaderJson -SearchStart 0 -SearchEnd ($HeaderJson.Length - 1) -KeyName 'files'
    $distObj   = Find-JsonObjectSpan -Json $HeaderJson -SearchStart $rootFiles.Start -SearchEnd $rootFiles.End -KeyName 'dist'
    $distFiles = Find-JsonObjectSpan -Json $HeaderJson -SearchStart $distObj.Start -SearchEnd $distObj.End -KeyName 'files'
    $preload   = Find-JsonObjectSpan -Json $HeaderJson -SearchStart $distFiles.Start -SearchEnd $distFiles.End -KeyName 'preload.js'

    $entryJson = $HeaderJson.Substring($preload.Start, $preload.End - $preload.Start + 1)
    $parsed = $entryJson | ConvertFrom-Json
    return @{
        Span   = $preload
        Size   = [int]$parsed.size
        Offset = [int64]$parsed.offset
        HasIntegrity = ($null -ne $parsed.PSObject.Properties['integrity'])
    }
}

function Read-PreloadText {
    param([string]$AsarPath, [hashtable]$AsarInfo, [hashtable]$EntryInfo)
    $fs = [System.IO.File]::OpenRead($AsarPath)
    try {
        $null = $fs.Seek($AsarInfo.DataOffset + $EntryInfo.Offset, [System.IO.SeekOrigin]::Begin)
        $buf = New-Object byte[] $EntryInfo.Size
        $read = 0
        while ($read -lt $EntryInfo.Size) {
            $n = $fs.Read($buf, $read, $EntryInfo.Size - $read)
            if ($n -le 0) { break }
            $read += $n
        }
        return [System.Text.Encoding]::UTF8.GetString($buf)
    } finally {
        $fs.Close()
    }
}

function Get-Sha256Hex {
    param([byte[]]$Bytes, [int]$Offset = 0, [int]$Count = -1)
    if ($Count -lt 0) { $Count = $Bytes.Length - $Offset }
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $hash = $sha.ComputeHash($Bytes, $Offset, $Count)
        return ([System.BitConverter]::ToString($hash) -replace '-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function Build-PreloadEntryJson {
    param([int]$Size, [int64]$Offset, [byte[]]$Bytes, [bool]$IncludeIntegrity)
    if (-not $IncludeIntegrity) {
        return "{`"size`":$Size,`"offset`":`"$Offset`"}"
    }
    $fullHash = Get-Sha256Hex -Bytes $Bytes
    $blocks = New-Object System.Collections.Generic.List[string]
    if ($Bytes.Length -eq 0) {
        $blocks.Add($fullHash)
    } else {
        $pos = 0
        while ($pos -lt $Bytes.Length) {
            $chunkLen = [Math]::Min($BLOCK_SIZE, $Bytes.Length - $pos)
            $blocks.Add('"' + (Get-Sha256Hex -Bytes $Bytes -Offset $pos -Count $chunkLen) + '"')
            $pos += $chunkLen
        }
    }
    $blocksJson = '[' + ($blocks -join ',') + ']'
    return "{`"size`":$Size,`"offset`":`"$Offset`",`"integrity`":{`"algorithm`":`"SHA256`",`"hash`":`"$fullHash`",`"blockSize`":$BLOCK_SIZE,`"blocks`":$blocksJson}}"
}

function Build-LoaderSnippet {
    param([string]$TimerJsContent)
    # ConvertTo-Json produces a valid double-quoted JS string literal for the runtime payload
    $escapedPayload = $TimerJsContent | ConvertTo-Json -Compress
    return @"

$MARKER_START
(() => {
  try {
    const _el = require('electron');
    const _argv = Array.isArray(process?.argv) ? process.argv : [];
    if (_argv.includes('--agy-backend=ssh')) return;
    const _g = globalThis;
    const _host = _g.location?.hostname || '';
    const _proto = _g.location?.protocol || '';
    if (_g.location && (!/^https?:$/.test(_proto) || (_host !== '127.0.0.1' && _host !== 'localhost'))) return;
    if (_g.top && _g.self && _g.top !== _g.self) return;
    const _src = $escapedPayload;
    const _run = () => {
      try {
        void Promise.resolve(_el.webFrame.executeJavaScript(_src, false)).catch(() => {});
      } catch (_) {}
    };
    if (_g.document && _g.document.readyState !== 'loading') {
      _run();
    } else if (_g.document) {
      _g.document.addEventListener('DOMContentLoaded', _run, { once: true });
    } else {
      _run();
    }
  } catch (_) {}
})();
$MARKER_END
"@
}

function Write-PatchedAsar {
    param(
        [string]$SourceCleanAsar,
        [string]$TargetAsar,
        [string]$TimerJsContent
    )

    $asarInfo  = Read-AsarHeader -AsarPath $SourceCleanAsar
    $entryInfo = Get-PreloadEntryInfo -HeaderJson $asarInfo.HeaderJson
    $preload   = Read-PreloadText -AsarPath $SourceCleanAsar -AsarInfo $asarInfo -EntryInfo $entryInfo

    # Strip any prior marked block defensively to guarantee idempotency
    $pattern = '(?s)\r?\n?' + [regex]::Escape($MARKER_START) + '.*?' + [regex]::Escape($MARKER_END) + '\r?\n?'
    $cleanPreload = [regex]::Replace($preload, $pattern, '')

    $patchedPreload = $cleanPreload + (Build-LoaderSnippet -TimerJsContent $TimerJsContent)
    $patchedBytes   = [System.Text.Encoding]::UTF8.GetBytes($patchedPreload)

    # Append patched dist/preload.js at end of original payload (leaves all other offsets untouched)
    $newOffset = $asarInfo.PayloadLen
    $newEntryJson = Build-PreloadEntryJson `
        -Size $patchedBytes.Length `
        -Offset $newOffset `
        -Bytes $patchedBytes `
        -IncludeIntegrity $entryInfo.HasIntegrity

    $newHeaderJson = $asarInfo.HeaderJson.Substring(0, $entryInfo.Span.Start) +
        $newEntryJson +
        $asarInfo.HeaderJson.Substring($entryInfo.Span.End + 1)

    $newHeaderBytes = [System.Text.Encoding]::UTF8.GetBytes($newHeaderJson)
    $padLen         = (4 - ($newHeaderBytes.Length % 4)) % 4
    $alignedJsonLen = $newHeaderBytes.Length + $padLen
    $headerSize     = 8 + $alignedJsonLen

    $tmpPath = "$TargetAsar.tmp.$([System.Guid]::NewGuid().ToString('N'))"
    try {
        $outFs = [System.IO.File]::Create($tmpPath)
        try {
            $bw = New-Object System.IO.BinaryWriter($outFs)
            $bw.Write([uint32]4)
            $bw.Write([uint32]$headerSize)
            $bw.Write([uint32]($headerSize - 4))
            $bw.Write([uint32]$newHeaderBytes.Length)
            $bw.Write($newHeaderBytes)
            if ($padLen -gt 0) {
                $bw.Write((New-Object byte[] $padLen))
            }
            $bw.Flush()

            # Stream original payload directly from clean source ASAR
            $inFs = [System.IO.File]::OpenRead($SourceCleanAsar)
            try {
                $null = $inFs.Seek($asarInfo.DataOffset, [System.IO.SeekOrigin]::Begin)
                $inFs.CopyTo($outFs)
            } finally {
                $inFs.Close()
            }

            # Append patched dist/preload.js payload
            $outFs.Write($patchedBytes, 0, $patchedBytes.Length)
        } finally {
            $outFs.Close()
        }

        [System.IO.File]::Copy($tmpPath, $TargetAsar, $true)
    } finally {
        if (Test-Path -LiteralPath $tmpPath) {
            Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue
        }
    }
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
try {
    $repoRoot = Split-Path -Path $PSScriptRoot -Parent
    $timerJsPath = Join-Path $repoRoot 'src\theme-timer.js'
    if (-not (Test-Path -LiteralPath $timerJsPath)) {
        throw "Core runtime not found: $timerJsPath"
    }
    $timerJsContent = [System.IO.File]::ReadAllText($timerJsPath, [System.Text.Encoding]::UTF8)

    $agDir    = Resolve-AntigravityDir -CustomDir $InstallDir
    $asarPath = Join-Path $agDir 'resources\app.asar'
    $bakPath  = "$asarPath.bak"

    Write-Host "[*] Antigravity directory : $agDir" -ForegroundColor Cyan
    Assert-AntigravityNotRunning -TargetDir $agDir -AllowClose:$ForceClose

    # Inspect current app.asar to determine fresh install / upgrade / post-update re-install
    $curInfo   = Read-AsarHeader -AsarPath $asarPath
    $curEntry  = Get-PreloadEntryInfo -HeaderJson $curInfo.HeaderJson
    $curText   = Read-PreloadText -AsarPath $asarPath -AsarInfo $curInfo -EntryInfo $curEntry
    $isPatched = $curText.Contains($MARKER_START)

    if (-not $isPatched) {
        if (Test-Path -LiteralPath $bakPath) {
            Write-Host "[*] Detected clean app.asar (likely updated by Antigravity). Refreshing backup..." -ForegroundColor Yellow
        } else {
            Write-Host "[*] Creating byte-exact original backup: resources\app.asar.bak" -ForegroundColor Cyan
        }
        [System.IO.File]::Copy($asarPath, $bakPath, $true)
    } else {
        if (-not (Test-Path -LiteralPath $bakPath)) {
            Write-Host "[!] app.asar is already patched, but app.asar.bak is missing. Re-patching cleanly in place." -ForegroundColor Yellow
        } else {
            # Verify backup is clean before using it as baseline
            $bakInfo  = Read-AsarHeader -AsarPath $bakPath
            $bakEntry = Get-PreloadEntryInfo -HeaderJson $bakInfo.HeaderJson
            $bakText  = Read-PreloadText -AsarPath $bakPath -AsarInfo $bakInfo -EntryInfo $bakEntry
            if ($bakText.Contains($MARKER_START)) {
                Write-Host "[!] Backup contains patch marker; rebuilding cleanly from current file." -ForegroundColor Yellow
            } else {
                Write-Host "[*] Existing installation detected. Re-applying cleanly from original backup (idempotent)..." -ForegroundColor Cyan
            }
        }
    }

    $baselineAsar = if ((Test-Path -LiteralPath $bakPath) -and -not (Read-PreloadText -AsarPath $bakPath -AsarInfo (Read-AsarHeader -AsarPath $bakPath) -EntryInfo (Get-PreloadEntryInfo -HeaderJson (Read-AsarHeader -AsarPath $bakPath).HeaderJson)).Contains($MARKER_START)) {
        $bakPath
    } else {
        $asarPath
    }

    Write-Host "[*] Patching dist/preload.js inside resources\app.asar..." -ForegroundColor Cyan
    Write-PatchedAsar -SourceCleanAsar $baselineAsar -TargetAsar $asarPath -TimerJsContent $timerJsContent

    # Verify patch landed cleanly
    $verifyInfo  = Read-AsarHeader -AsarPath $asarPath
    $verifyEntry = Get-PreloadEntryInfo -HeaderJson $verifyInfo.HeaderJson
    $verifyText  = Read-PreloadText -AsarPath $asarPath -AsarInfo $verifyInfo -EntryInfo $verifyEntry
    if (-not ($verifyText.Contains($MARKER_START) -and $verifyText.Contains($MARKER_END))) {
        throw "Verification failed: injection markers not found after patching."
    }

    Write-Host ""
    Write-Host "[OK] antigravity-theme-timer installed successfully!" -ForegroundColor Green
    Write-Host "     Open Antigravity -> Settings -> Appearance to configure your schedule." -ForegroundColor Green
    Write-Host "     Backup saved at: $bakPath" -ForegroundColor DarkGray
} catch {
    Write-Host "[ERROR] $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
