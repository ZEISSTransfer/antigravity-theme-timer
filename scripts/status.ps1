<#
.SYNOPSIS
    Checks the current installation status of antigravity-theme-timer.

.DESCRIPTION
    Inspects resources\app.asar and resources\app.asar.bak (read-only) to report whether
    antigravity-theme-timer is:
      - INSTALLED (active in dist/preload.js)
      - OVERWRITTEN BY UPDATE (backup exists, but app.asar was replaced by an Antigravity update)
      - NOT INSTALLED (clean Antigravity binary, no backup)

.PARAMETER InstallDir
    Optional custom Antigravity installation directory.

.EXAMPLE
    .\scripts\status.ps1
#>
[CmdletBinding()]
param(
    [string]$InstallDir = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$MARKER_START = '// === ANTIGRAVITY-THEME-TIMER-START ==='
$MARKER_END   = '// === ANTIGRAVITY-THEME-TIMER-END ==='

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

    throw "Could not locate Antigravity 2.0 installation. Please pass -InstallDir <path>."
}

function Find-JsonObjectSpan {
    param([string]$Json, [int]$SearchStart, [int]$SearchEnd, [string]$KeyName)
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

        if ($ch -eq '{') { $depth++; $i++; continue }
        if ($ch -eq '}') { $depth--; if ($depth -le 0) { break }; $i++; continue }

        if ($depth -eq 1 -and ($i + $token.Length - 1) -le $SearchEnd -and
            [string]::CompareOrdinal($Json, $i, $token, 0, $token.Length) -eq 0) {
            $j = $i + $token.Length
            while ($j -le $SearchEnd -and [char]::IsWhiteSpace($Json[$j])) { $j++ }
            if ($j -le $SearchEnd -and $Json[$j] -eq ':') {
                $j++
                while ($j -le $SearchEnd -and [char]::IsWhiteSpace($Json[$j])) { $j++ }
                if ($j -le $SearchEnd -and $Json[$j] -eq '{') {
                    $objStart = $j; $objDepth = 1; $j++
                    while ($j -le $SearchEnd -and $objDepth -gt 0) {
                        $k = $Json.IndexOfAny($outerChars, $j, $SearchEnd - $j + 1)
                        if ($k -lt 0) { break }
                        $c2 = $Json[$k]
                        if ($c2 -eq '{') { $objDepth++; $j = $k + 1 }
                        elseif ($c2 -eq '}') {
                            $objDepth--
                            if ($objDepth -eq 0) { return @{ Start = $objStart; End = $k } }
                            $j = $k + 1
                        } else {
                            $j = $k + 1
                            while ($j -le $SearchEnd) {
                                $s = $Json.IndexOfAny($strChars, $j, $SearchEnd - $j + 1)
                                if ($s -lt 0) { $j = $SearchEnd + 1; break }
                                if ($Json[$s] -eq '\') { $j = $s + 2 } else { $j = $s + 1; break }
                            }
                        }
                    }
                }
            }
        }

        $i++
        while ($i -le $SearchEnd) {
            $s = $Json.IndexOfAny($strChars, $i, $SearchEnd - $i + 1)
            if ($s -lt 0) { $i = $SearchEnd + 1; break }
            if ($Json[$s] -eq '\') { $i = $s + 2 } else { $i = $s + 1; break }
        }
    }
    return $null
}

function Read-AsarEntries {
    <#
    .SYNOPSIS
        Opens an ASAR archive once and reads multiple path entries sharing the same parsed header.
    #>
    param([string]$AsarPath, [hashtable]$NamedPaths)
    $results = @{}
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
        $rootFiles = Find-JsonObjectSpan -Json $headerJson -SearchStart 0 -SearchEnd ($headerJson.Length - 1) -KeyName 'files'

        foreach ($name in $NamedPaths.Keys) {
            $segments = $NamedPaths[$name]
            if (-not $rootFiles -or $segments.Count -eq 0) {
                $results[$name] = $null
                continue
            }
            $cur = $rootFiles
            $found = $true
            for ($idx = 0; $idx -lt $segments.Count; $idx++) {
                if ($idx -gt 0) {
                    $cur = Find-JsonObjectSpan -Json $headerJson -SearchStart $cur.Start -SearchEnd $cur.End -KeyName 'files'
                    if (-not $cur) { $found = $false; break }
                }
                $cur = Find-JsonObjectSpan -Json $headerJson -SearchStart $cur.Start -SearchEnd $cur.End -KeyName $segments[$idx]
                if (-not $cur) { $found = $false; break }
            }
            if (-not $found) {
                $results[$name] = $null
                continue
            }
            $entry = $headerJson.Substring($cur.Start, $cur.End - $cur.Start + 1) | ConvertFrom-Json
            $offset = [int64]$entry.offset
            $size   = [int]$entry.size
            if ($offset -lt 0 -or $size -lt 0 -or ($dataOffset + $offset + $size) -gt $fs.Length) {
                throw "Truncated or out-of-range entry '$($segments -join '/')' in $AsarPath"
            }
            $null = $fs.Seek($dataOffset + $offset, [System.IO.SeekOrigin]::Begin)
            $buf = $br.ReadBytes($size)
            if ($buf.Length -ne $size) {
                throw "Short read on entry '$($segments -join '/')' in $AsarPath"
            }
            $results[$name] = [System.Text.Encoding]::UTF8.GetString($buf)
        }
        return $results
    } finally {
        $fs.Close()
    }
}

try {
    $agDir    = Resolve-AntigravityDir -CustomDir $InstallDir
    $asarPath = Join-Path $agDir 'resources\app.asar'
    $bakPath  = "$asarPath.bak"
    $hasBak   = Test-Path -LiteralPath $bakPath

    $entries = Read-AsarEntries -AsarPath $asarPath -NamedPaths @{
        pkg     = @('package.json')
        preload = @('dist', 'preload.js')
    }

    $appVersion = 'unknown'
    if ($entries.pkg) {
        try { $appVersion = ($entries.pkg | ConvertFrom-Json).version } catch {}
    }

    $isPatched = $false
    if ($entries.preload) {
        $isPatched = $entries.preload.Contains($MARKER_START) -and $entries.preload.Contains($MARKER_END)
    }

    Write-Host "Antigravity Directory : $agDir"
    Write-Host "Antigravity Version   : $appVersion"
    Write-Host "Backup (.bak) Present : $(if ($hasBak) { 'Yes' } else { 'No' })"

    if ($isPatched) {
        Write-Host "Status                : INSTALLED (active)" -ForegroundColor Green
        exit 0
    } elseif ($hasBak) {
        Write-Host "Status                : OVERWRITTEN BY UPDATE" -ForegroundColor Yellow
        Write-Host "Action                : Re-run .\scripts\install.ps1 to re-apply cleanly." -ForegroundColor Yellow
        exit 2
    } else {
        Write-Host "Status                : NOT INSTALLED" -ForegroundColor Cyan
        exit 1
    }
} catch {
    Write-Host "[ERROR] $($_.Exception.Message)" -ForegroundColor Red
    exit 3
}
