<#
.SYNOPSIS
    Restores Antigravity 2.0's original resources\app.asar byte-for-byte from backup.

.DESCRIPTION
    Reverses install.ps1 completely by restoring resources\app.asar.bak to resources\app.asar.
    If Antigravity was already auto-updated (app.asar no longer contains the patch marker),
    uninstall.ps1 avoids overwriting the newer version with an outdated backup and safely
    removes the stale .bak file instead.

.PARAMETER InstallDir
    Optional custom Antigravity installation directory.

.PARAMETER CleanConfig
    Also removes the antigravity.themeTimer.v1 key from %APPDATA%\antigravity\app_storage.json.

.PARAMETER ForceClose
    Automatically stops running Antigravity processes targeting InstallDir before restoring.

.EXAMPLE
    .\scripts\uninstall.ps1
.EXAMPLE
    .\scripts\uninstall.ps1 -CleanConfig
#>
[CmdletBinding()]
param(
    [string]$InstallDir = '',
    [switch]$CleanConfig,
    [switch]$ForceClose
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$MARKER_START = '// === ANTIGRAVITY-THEME-TIMER-START ==='
$STORAGE_KEY  = 'antigravity.themeTimer.v1'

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

function Test-AsarPatched {
    param([string]$AsarPath)
    $fs = [System.IO.File]::OpenRead($AsarPath)
    try {
        $br = New-Object System.IO.BinaryReader($fs)
        $null = $br.ReadUInt32()
        $headerSize = $br.ReadUInt32()
        $null = $br.ReadUInt32()
        $jsonLen = $br.ReadUInt32()
        $headerJson = [System.Text.Encoding]::UTF8.GetString($br.ReadBytes($jsonLen))
        $dataOffset = [int64](8 + $headerSize)

        $rootFiles = Find-JsonObjectSpan -Json $headerJson -SearchStart 0 -SearchEnd ($headerJson.Length - 1) -KeyName 'files'
        if (-not $rootFiles) { return $false }
        $distObj = Find-JsonObjectSpan -Json $headerJson -SearchStart $rootFiles.Start -SearchEnd $rootFiles.End -KeyName 'dist'
        if (-not $distObj) { return $false }
        $distFiles = Find-JsonObjectSpan -Json $headerJson -SearchStart $distObj.Start -SearchEnd $distObj.End -KeyName 'files'
        if (-not $distFiles) { return $false }
        $preload = Find-JsonObjectSpan -Json $headerJson -SearchStart $distFiles.Start -SearchEnd $distFiles.End -KeyName 'preload.js'
        if (-not $preload) { return $false }

        $entry = $headerJson.Substring($preload.Start, $preload.End - $preload.Start + 1) | ConvertFrom-Json
        $null = $fs.Seek($dataOffset + [int64]$entry.offset, [System.IO.SeekOrigin]::Begin)
        $buf = $br.ReadBytes([int]$entry.size)
        $txt = [System.Text.Encoding]::UTF8.GetString($buf)
        return $txt.Contains($MARKER_START)
    } finally {
        $fs.Close()
    }
}

function Remove-TimerConfig {
    $storageCandidates = @(
        (Join-Path $env:APPDATA 'antigravity\app_storage.json'),
        (Join-Path $env:APPDATA 'Antigravity\app_storage.json')
    ) | Select-Object -Unique

    $cleaned = $false
    foreach ($file in $storageCandidates) {
        if (-not (Test-Path -LiteralPath $file)) { continue }
        $raw = [System.IO.File]::ReadAllText($file, [System.Text.Encoding]::UTF8)
        if (-not $raw.Trim()) { continue }
        $obj = $raw | ConvertFrom-Json
        if ($obj.PSObject.Properties[$STORAGE_KEY]) {
            $obj.PSObject.Properties.Remove($STORAGE_KEY)
            $json = $obj | ConvertTo-Json -Depth 20
            [System.IO.File]::WriteAllText($file, $json, (New-Object System.Text.UTF8Encoding($false)))
            Write-Host "[*] Removed '$STORAGE_KEY' from $file" -ForegroundColor Cyan
            $cleaned = $true
        }
    }
    if (-not $cleaned) {
        Write-Host "[*] No persisted theme-timer config found in app_storage.json." -ForegroundColor DarkGray
    }
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
try {
    $agDir    = Resolve-AntigravityDir -CustomDir $InstallDir
    $asarPath = Join-Path $agDir 'resources\app.asar'
    $bakPath  = "$asarPath.bak"

    Write-Host "[*] Antigravity directory : $agDir" -ForegroundColor Cyan
    $isPatched = Test-AsarPatched -AsarPath $asarPath

    if (Test-Path -LiteralPath $bakPath) {
        if ($isPatched) {
            Assert-AntigravityNotRunning -TargetDir $agDir -AllowClose:$ForceClose
            Write-Host "[*] Restoring original resources\app.asar from backup..." -ForegroundColor Cyan
            [System.IO.File]::Copy($bakPath, $asarPath, $true)
            Remove-Item -LiteralPath $bakPath -Force
            Write-Host "[OK] Original resources\app.asar restored byte-for-byte." -ForegroundColor Green
        } else {
            Write-Host "[*] resources\app.asar is already clean (likely replaced by an Antigravity update)." -ForegroundColor Yellow
            Write-Host "[*] Keeping current app.asar intact and removing stale backup file..." -ForegroundColor Yellow
            Remove-Item -LiteralPath $bakPath -Force
            Write-Host "[OK] Stale backup removed." -ForegroundColor Green
        }
    } elseif ($isPatched) {
        throw "resources\app.asar appears patched, but resources\app.asar.bak was not found. Reinstall Antigravity to restore the original binary."
    } else {
        Write-Host "[*] antigravity-theme-timer is not installed. Nothing to restore." -ForegroundColor Yellow
    }

    if ($CleanConfig) {
        Remove-TimerConfig
    }
} catch {
    Write-Host "[ERROR] $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
