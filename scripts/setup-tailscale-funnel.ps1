<#
.SYNOPSIS
    Installs Tailscale if missing and configures a permanent Tailscale Funnel HTTPS endpoint for Antigravity Bridge MCP.
#>
param(
    [int]$Port = 0
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot

function Read-DotEnv {
    param([string]$EnvFile)
    $map = @{}
    if (-not (Test-Path $EnvFile)) { return $map }
    foreach ($rawLine in Get-Content -Path $EnvFile -Encoding UTF8) {
        $line = $rawLine.Trim()
        if (-not $line -or $line.StartsWith("#")) { continue }
        $eq = $line.IndexOf("=")
        if ($eq -le 0) { continue }
        $k = $line.Substring(0, $eq).Trim()
        $v = $line.Substring($eq + 1).Trim()
        if (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'"))) {
            $v = $v.Substring(1, $v.Length - 2)
        }
        $map[$k] = $v
    }
    return $map
}

function Find-Tailscale {
    $cmd = Get-Command tailscale -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }

    $candidates = @(
        "$env:ProgramFiles\Tailscale\tailscale.exe",
        "${env:ProgramFiles(x86)}\Tailscale\tailscale.exe",
        "$env:LOCALAPPDATA\Tailscale\tailscale.exe"
    )
    foreach ($p in $candidates) {
        if ($p -and (Test-Path $p)) {
            return $p
        }
    }
    return $null
}

$envMap = Read-DotEnv (Join-Path $ProjectRoot ".env")
if ($Port -le 0) {
    if ($env:PORT) {
        $Port = [int]$env:PORT
    } elseif ($envMap.ContainsKey("PORT") -and $envMap["PORT"]) {
        $Port = [int]$envMap["PORT"]
    } else {
        $Port = 3847
    }
}

$tailscaleExe = Find-Tailscale
if (-not $tailscaleExe) {
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if (-not $winget) {
        Write-Warning "winget was not found. Please install Tailscale manually from: https://tailscale.com/download/windows"
        exit 1
    }
    Write-Host "Installing Tailscale via winget..." -ForegroundColor Cyan
    & winget install --id Tailscale.Tailscale -e --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "winget exited with code $LASTEXITCODE. You can install Tailscale manually from https://tailscale.com/download/windows"
        exit $LASTEXITCODE
    }
    $tailscaleExe = Find-Tailscale
    if (-not $tailscaleExe) {
        Write-Host "Tailscale installed. Please open a new terminal or launch Tailscale from the Start Menu." -ForegroundColor Yellow
        exit 0
    }
}

Write-Host "Found tailscale at: $tailscaleExe" -ForegroundColor Green

$statusJsonRaw = (& $tailscaleExe status --json 2>&1 | Out-String)
$statusObj = $null
try {
    $statusObj = $statusJsonRaw | ConvertFrom-Json
} catch {
    $statusObj = $null
}

if (-not $statusObj -or $statusObj.BackendState -ne "Running") {
    Write-Host "Tailscale is not logged in yet (BackendState: $(if ($statusObj) { $statusObj.BackendState } else { 'unknown' }))." -ForegroundColor Yellow
    Write-Host "Opening Tailscale login in your browser..." -ForegroundColor Cyan
    & $tailscaleExe up
    $statusJsonRaw = (& $tailscaleExe status --json 2>&1 | Out-String)
    $statusObj = $statusJsonRaw | ConvertFrom-Json
    if (-not $statusObj -or $statusObj.BackendState -ne "Running") {
        Write-Warning "Tailscale is still not running. Complete login in Tailscale and re-run this script."
        exit 1
    }
}

$dnsName = ""
if ($statusObj.Self -and $statusObj.Self.DNSName) {
    $dnsName = $statusObj.Self.DNSName.TrimEnd(".")
}

Write-Host "Enabling Tailscale Funnel on port $Port ..." -ForegroundColor Cyan
$funnelOut = (& $tailscaleExe funnel --bg $Port 2>&1 | Out-String)
$funnelCode = $LASTEXITCODE
Write-Host $funnelOut

if ($funnelOut -match "https://login\.tailscale\.com/[^\s]+") {
    $enableUrl = $Matches[0]
    Write-Host "ACTION REQUIRED: Open this URL once in your browser to enable Funnel on your Tailnet:" -ForegroundColor Yellow
    Write-Host $enableUrl -ForegroundColor White
    exit 2
}

if ($funnelCode -ne 0) {
    Write-Warning "tailscale funnel exited with code $funnelCode"
    exit $funnelCode
}

if ($dnsName) {
    Write-Host ""
    Write-Host "Permanent Tailscale Funnel MCP URL:" -ForegroundColor Green
    Write-Host "https://$dnsName/mcp" -ForegroundColor White
}
