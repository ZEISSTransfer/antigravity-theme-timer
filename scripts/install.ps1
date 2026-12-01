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

function Find-JsonObjectSpan {
    <#
    .SYNOPSIS
        Finds the exact [Start, End] (inclusive) of the JSON object value for a key at depth 1
        inside a JSON slice, using native .NET IndexOfAny for fast string/brace scanning.
    #>
    param(
        [string]$Json,
        [int]$SearchStart,
        [int]$SearchEnd,
        [string]$KeyName
    )

    $token = '"' + $KeyName + '"'
    $outerChars = [char[]]@('"', '{', '}')
    $strChars   = [char[]]@('\', '"')
    $i = $SearchStart
    $depth = 0

    while ($i -le $SearchEnd) {
        $next = $Json.IndexOfAny($outerChars, $i, $SearchEnd - $i + 1)
        if ($next -lt 0) { break }
        $ch = $Json[$next]
        $i = $next

        if ($ch -eq '{') {
            $depth++
            $i++
            continue
        }
        if ($ch -eq '}') {
            $depth--
            if ($depth -le 0) { break }
            $i++
            continue
        }

        # At depth 1 inside current object, check if this string token is the target key
        if ($depth -eq 1 -and ($i + $token.Length - 1) -le $SearchEnd -and
            [string]::CompareOrdinal($Json, $i, $token, 0, $token.Length) -eq 0) {
            $j = $i + $token.Length
            while ($j -le $SearchEnd -and [char]::IsWhiteSpace($Json[$j])) { $j++ }
            if ($j -le $SearchEnd -and $Json[$j] -eq ':') {
                $j++
                while ($j -le $SearchEnd -and [char]::IsWhiteSpace($Json[$j])) { $j++ }
                if ($j -le $SearchEnd -and $Json[$j] -eq '{') {
                    $objStart = $j
                    $objDepth = 1
                    $j++
                    while ($j -le $SearchEnd -and $objDepth -gt 0) {
                        $k = $Json.IndexOfAny($outerChars, $j, $SearchEnd - $j + 1)
                        if ($k -lt 0) { break }
                        $c2 = $Json[$k]
                        if ($c2 -eq '{') {
                            $objDepth++
                            $j = $k + 1
                        } elseif ($c2 -eq '}') {
                            $objDepth--
                            if ($objDepth -eq 0) {
                                return @{ Start = $objStart; End = $k }
                            }
                            $j = $k + 1
                        } else {
                            $j = $k + 1
                            while ($j -le $SearchEnd) {
                                $s = $Json.IndexOfAny($strChars, $j, $SearchEnd - $j + 1)
                                if ($s -lt 0) { $j = $SearchEnd + 1; break }
                                if ($Json[$s] -eq '\') {
                                    $j = $s + 2
                                } else {
                                    $j = $s + 1
                                    break
                                }
                            }
                        }
                    }
                    throw "Unterminated JSON object for key '$KeyName'"
                }
            }
        }

        # Skip JSON string literal
        $i++
        while ($i -le $SearchEnd) {
            $s = $Json.IndexOfAny($strChars, $i, $SearchEnd - $i + 1)
            if ($s -lt 0) { $i = $SearchEnd + 1; break }
            if ($Json[$s] -eq '\') {
                $i = $s + 2
            } else {
                $i = $s + 1
                break
            }
        }
    }

    return $null
}

function Get-PreloadEntryInfo {
    param([string]$HeaderJson)
    $rootFiles = Find-JsonObjectSpan -Json $HeaderJson -SearchStart 0 -SearchEnd ($HeaderJson.Length - 1) -KeyName 'files'
    if (-not $rootFiles) { throw "JSON key 'files' not found in ASAR header" }
    $distObj   = Find-JsonObjectSpan -Json $HeaderJson -SearchStart $rootFiles.Start -SearchEnd $rootFiles.End -KeyName 'dist'
    if (-not $distObj)   { throw "JSON key 'dist' not found in ASAR header" }
    $distFiles = Find-JsonObjectSpan -Json $HeaderJson -SearchStart $distObj.Start -SearchEnd $distObj.End -KeyName 'files'
    if (-not $distFiles) { throw "JSON key 'dist/files' not found in ASAR header" }
    $preload   = Find-JsonObjectSpan -Json $HeaderJson -SearchStart $distFiles.Start -SearchEnd $distFiles.End -KeyName 'preload.js'
    if (-not $preload)   { throw "JSON key 'dist/preload.js' not found in ASAR header" }

    $entryJson = $HeaderJson.Substring($preload.Start, $preload.End - $preload.Start + 1)
    $parsed = $entryJson | ConvertFrom-Json
    return @{
        Span         = $preload
        Size         = [int]$parsed.size
        Offset       = [int64]$parsed.offset
        HasIntegrity = ($null -ne $parsed.PSObject.Properties['integrity'])
    }
}

function Read-AsarPreloadSnapshot {
    <#
    .SYNOPSIS
        Opens an ASAR archive once to read its header metadata, dist/preload.js entry, and text.
    #>
    param([string]$AsarPath)
    $fs = [System.IO.File]::OpenRead($AsarPath)
    try {
        $br = New-Object System.IO.BinaryReader($fs)
        $p1 = $br.ReadUInt32()
        $headerSize = $br.ReadUInt32()
        $null = $br.ReadUInt32()
        $jsonLen = $br.ReadUInt32()
        if ($p1 -ne 4 -or $jsonLen -le 0 -or $headerSize -lt ($jsonLen + 8)) {
            throw "Invalid ASAR header in $AsarPath"
        }
        $jsonBytes = $br.ReadBytes($jsonLen)
        if ($jsonBytes.Length -ne $jsonLen) {
            throw "Truncated ASAR header in $AsarPath"
        }
        $headerJson = [System.Text.Encoding]::UTF8.GetString($jsonBytes)
        $dataOffset = [int64](8 + $headerSize)
        if ($dataOffset -gt $fs.Length) {
            throw "Truncated ASAR payload in $AsarPath"
        }
        $entryInfo = Get-PreloadEntryInfo -HeaderJson $headerJson
        if ($entryInfo.Offset -lt 0 -or $entryInfo.Size -lt 0 -or ($dataOffset + $entryInfo.Offset + $entryInfo.Size) -gt $fs.Length) {
            throw "Truncated or out-of-range dist/preload.js entry in $AsarPath"
        }

        $null = $fs.Seek($dataOffset + $entryInfo.Offset, [System.IO.SeekOrigin]::Begin)
        $buf = New-Object byte[] $entryInfo.Size
        $read = 0
        while ($read -lt $entryInfo.Size) {
            $n = $fs.Read($buf, $read, $entryInfo.Size - $read)
            if ($n -le 0) { break }
            $read += $n
        }
        if ($read -ne $entryInfo.Size) {
            throw "Short read while reading dist/preload.js in $AsarPath (expected $($entryInfo.Size) B, got $read B)"
        }
        $preloadText = [System.Text.Encoding]::UTF8.GetString($buf)

        return @{
            Path        = $AsarPath
            HeaderJson  = $headerJson
            DataOffset  = $dataOffset
            FileLength  = $fs.Length
            PayloadLen  = $fs.Length - $dataOffset
            Entry       = $entryInfo
            PreloadText = $preloadText
            IsPatched   = $preloadText.Contains($MARKER_START)
        }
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
        $blocks.Add('"' + $fullHash + '"')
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

function ConvertTo-JsStringLiteral {
    <#
    .SYNOPSIS
        Encodes text as a minimal valid JS double-quoted string literal, avoiding Windows
        PowerShell 5.1 ConvertTo-Json's unnecessary \u0027 / \u003c / \u003e / \u0026 bloat.
    #>
    param([string]$Text)
    $sb = New-Object System.Text.StringBuilder ($Text.Length + 64)
    $null = $sb.Append('"')
    for ($i = 0; $i -lt $Text.Length; $i++) {
        $ch = $Text[$i]
        $code = [int]$ch
        switch ($code) {
            0x5C   { $null = $sb.Append('\\') }
            0x22   { $null = $sb.Append('\"') }
            0x0A   { $null = $sb.Append('\n') }
            0x0D   { $null = $sb.Append('\r') }
            0x09   { $null = $sb.Append('\t') }
            0x08   { $null = $sb.Append('\b') }
            0x0C   { $null = $sb.Append('\f') }
            0x2028 { $null = $sb.Append('\u2028') }
            0x2029 { $null = $sb.Append('\u2029') }
            default {
                if ($code -lt 0x20) {
                    $null = $sb.Append('\u' + $code.ToString('x4'))
                } else {
                    $null = $sb.Append($ch)
                }
            }
        }
    }
    $null = $sb.Append('"')
    return $sb.ToString()
}

function Build-LoaderSnippet {
    param([string]$TimerJsContent)
    $escapedPayload = ConvertTo-JsStringLiteral -Text $TimerJsContent
    return @"

$MARKER_START
(() => {
  try {
    const _argv = Array.isArray(process?.argv) ? process.argv : [];
    if (_argv.includes('--agy-backend=ssh')) return;
    const _g = globalThis;
    const _host = _g.location?.hostname || '';
    const _proto = _g.location?.protocol || '';
    if (_g.location && (!/^https?:$/.test(_proto) || (_host !== '127.0.0.1' && _host !== 'localhost'))) return;
    if (_g.top && _g.self && _g.top !== _g.self) return;
    const _el = require('electron');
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
        [hashtable]$BaselineSnapshot,
        [string]$TargetAsar,
        [string]$TimerJsContent
    )

    $entryInfo = $BaselineSnapshot.Entry
    $preload   = $BaselineSnapshot.PreloadText

    # Strip any prior marked block defensively to guarantee idempotency
    $pattern = '(?s)\r?\n?' + [regex]::Escape($MARKER_START) + '.*?' + [regex]::Escape($MARKER_END) + '\r?\n?'
    $cleanPreload = [regex]::Replace($preload, $pattern, '')

    $snippet        = Build-LoaderSnippet -TimerJsContent $TimerJsContent
    $patchedPreload = $cleanPreload + $snippet
    $patchedBytes   = [System.Text.Encoding]::UTF8.GetBytes($patchedPreload)
    $snippetBytes   = [System.Text.Encoding]::UTF8.GetByteCount($snippet)

    # Append patched dist/preload.js at end of original payload (leaves all other offsets untouched)
    $newOffset = $BaselineSnapshot.PayloadLen
    $newEntryJson = Build-PreloadEntryJson `
        -Size $patchedBytes.Length `
        -Offset $newOffset `
        -Bytes $patchedBytes `
        -IncludeIntegrity $entryInfo.HasIntegrity

    $newHeaderJson = $BaselineSnapshot.HeaderJson.Substring(0, $entryInfo.Span.Start) +
        $newEntryJson +
        $BaselineSnapshot.HeaderJson.Substring($entryInfo.Span.End + 1)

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

            # Stream original payload directly from clean baseline ASAR
            $inFs = [System.IO.File]::OpenRead($BaselineSnapshot.Path)
            try {
                $null = $inFs.Seek($BaselineSnapshot.DataOffset, [System.IO.SeekOrigin]::Begin)
                $inFs.CopyTo($outFs)
            } finally {
                $inFs.Close()
            }

            # Append patched dist/preload.js payload
            $outFs.Write($patchedBytes, 0, $patchedBytes.Length)
        } finally {
            $outFs.Close()
        }

        # Verify temp candidate BEFORE replacing live app.asar
        $verify = Read-AsarPreloadSnapshot -AsarPath $tmpPath
        if (-not ($verify.PreloadText.Contains($MARKER_START) -and
                  $verify.PreloadText.Contains($MARKER_END) -and
                  $verify.Entry.Size -eq $patchedBytes.Length)) {
            throw "Verification failed: patched temp archive did not pass integrity check."
        }

        # Same-volume atomic replace; abort without destructive overwrite if replace fails
        [System.IO.File]::Replace($tmpPath, $TargetAsar, [NullString]::Value)

        return $snippetBytes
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

    # Inspect current app.asar once to determine fresh install / upgrade / post-update re-install
    $curSnap = Read-AsarPreloadSnapshot -AsarPath $asarPath

    if (-not $curSnap.IsPatched) {
        if (Test-Path -LiteralPath $bakPath) {
            Write-Host "[*] Detected clean app.asar (likely updated by Antigravity). Refreshing backup..." -ForegroundColor Yellow
        } else {
            Write-Host "[*] Creating byte-exact original backup: resources\app.asar.bak" -ForegroundColor Cyan
        }
        [System.IO.File]::Copy($asarPath, $bakPath, $true)
        # Reuse already-parsed metadata while reading bytes from the clean backup
        $baselineSnap = @{
            Path        = $bakPath
            HeaderJson  = $curSnap.HeaderJson
            DataOffset  = $curSnap.DataOffset
            FileLength  = $curSnap.FileLength
            PayloadLen  = $curSnap.PayloadLen
            Entry       = $curSnap.Entry
            PreloadText = $curSnap.PreloadText
            IsPatched   = $false
        }
    } else {
        if (-not (Test-Path -LiteralPath $bakPath)) {
            throw "resources\app.asar is already patched, but resources\app.asar.bak is missing. Refusing to stack another patch on top of a patched archive (which breaks reversibility). Please reinstall/repair Antigravity first."
        }
        $bakSnap = Read-AsarPreloadSnapshot -AsarPath $bakPath
        if ($bakSnap.IsPatched) {
            throw "resources\app.asar.bak contains a patch marker and is not a clean original backup. Refusing to patch to preserve reversibility. Please reinstall/repair Antigravity first."
        }
        Write-Host "[*] Existing installation detected. Re-applying cleanly from original backup (idempotent)..." -ForegroundColor Cyan
        $baselineSnap = $bakSnap
    }

    Write-Host "[*] Patching dist/preload.js inside resources\app.asar..." -ForegroundColor Cyan
    $injectedBytes = Write-PatchedAsar `
        -BaselineSnapshot $baselineSnap `
        -TargetAsar $asarPath `
        -TimerJsContent $timerJsContent

    Write-Host ""
    Write-Host "[OK] antigravity-theme-timer installed successfully! (injected: $injectedBytes B)" -ForegroundColor Green
    Write-Host "     Open Antigravity -> Settings -> Appearance to configure your schedule." -ForegroundColor Green
    Write-Host "     Backup saved at: $bakPath" -ForegroundColor DarkGray
} catch {
    Write-Host "[ERROR] $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
