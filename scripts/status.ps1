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
    $i = $SearchStart
    $depth = 0
    $inStr = $false
    $escaped = $false
    while ($i -le $SearchEnd) {
        $ch = $Json[$i]
        if ($inStr) {
            if ($escaped) { $escaped = $false }
            elseif ($ch -eq '\') { $escaped = $true }
            elseif ($ch -eq '"') { $inStr = $false }
            $i++; continue
        }
        if ($ch -eq '"') {
            if ($depth -eq 1 -and ($i + $token.Length) -le $SearchEnd -and $Json.Substring($i, $token.Length) -eq $token) {
                $j = $i + $token.Length
                while ($j -le $SearchEnd -and [char]::IsWhiteSpace($Json[$j])) { $j++ }
                if ($j -le $SearchEnd -and $Json[$j] -eq ':') {
                    $j++
                    while ($j -le $SearchEnd -and [char]::IsWhiteSpace($Json[$j])) { $j++ }
                    if ($j -le $SearchEnd -and $Json[$j] -eq '{') {
                        $objStart = $j; $objDepth = 0; $objStr = $false; $objEsc = $false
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
                                    if ($objDepth -eq 0) { return @{ Start = $objStart; End = $j } }
                                }
                            }
                            $j++
                        }
                    }
                }
            }
            $inStr = $true; $i++; continue
        }
        if ($ch -eq '{') { $depth++ }
        elseif ($ch -eq '}') { $depth--; if ($depth -le 0) { break } }
        $i++
    }
    return $null
}

function Read-AsarFileByPath {
    param([string]$AsarPath, [string[]]$PathSegments)
    $fs = [System.IO.File]::OpenRead($AsarPath)
    try {
        $br = New-Object System.IO.BinaryReader($fs)
        $null = $br.ReadUInt32()
        $headerSize = $br.ReadUInt32()
        $null = $br.ReadUInt32()
        $jsonLen = $br.ReadUInt32()
        $headerJson = [System.Text.Encoding]::UTF8.GetString($br.ReadBytes($jsonLen))
        $dataOffset = [int64](8 + $headerSize)

        $cur = @{ Start = 0; End = $headerJson.Length - 1 }
        foreach ($seg in $PathSegments) {
            $filesSpan = Find-JsonObjectSpan -Json $headerJson -SearchStart $cur.Start -SearchEnd $cur.End -KeyName 'files'
            if (-not $filesSpan) { return $null }
            $cur = Find-JsonObjectSpan -Json $headerJson -SearchStart $filesSpan.Start -SearchEnd $filesSpan.End -KeyName $seg
            if (-not $cur) { return $null }
        }

        $entry = $headerJson.Substring($cur.Start, $cur.End - $cur.Start + 1) | ConvertFrom-Json
        $null = $fs.Seek($dataOffset + [int64]$entry.offset, [System.IO.SeekOrigin]::Begin)
        $buf = $br.ReadBytes([int]$entry.size)
        return [System.Text.Encoding]::UTF8.GetString($buf)
    } finally {
        $fs.Close()
    }
}

try {
    $agDir    = Resolve-AntigravityDir -CustomDir $InstallDir
    $asarPath = Join-Path $agDir 'resources\app.asar'
    $bakPath  = "$asarPath.bak"
    $hasBak   = Test-Path -LiteralPath $bakPath

    # Read Antigravity version from top-level package.json inside app.asar
    $appVersion = 'unknown'
    $pkgText = Read-AsarFileByPath -AsarPath $asarPath -PathSegments @('package.json')
    if ($pkgText) {
        try { $appVersion = ($pkgText | ConvertFrom-Json).version } catch {}
    }

    # Read dist/preload.js inside app.asar
    $preloadText = Read-AsarFileByPath -AsarPath $asarPath -PathSegments @('dist', 'preload.js')
    $isPatched = $false
    if ($preloadText) {
        $isPatched = $preloadText.Contains($MARKER_START) -and $preloadText.Contains($MARKER_END)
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
