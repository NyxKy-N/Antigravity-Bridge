<#
.SYNOPSIS
    Installs cloudflared on Windows using winget (or prints manual download fallback).
#>
$ErrorActionPreference = "Stop"

function Find-Cloudflared {
    $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }

    $candidates = @(
        "$env:ProgramFiles\cloudflared\cloudflared.exe",
        "${env:ProgramFiles(x86)}\cloudflared\cloudflared.exe",
        "$env:LOCALAPPDATA\cloudflared\cloudflared.exe",
        "$env:LOCALAPPDATA\Microsoft\WinGet\Links\cloudflared.exe"
    )
    foreach ($p in $candidates) {
        if ($p -and (Test-Path $p)) {
            return $p
        }
    }
    return $null
}

$existing = Find-Cloudflared
if ($existing) {
    Write-Host "cloudflared is already installed at: $existing" -ForegroundColor Green
    & $existing --version
    exit 0
}

$winget = Get-Command winget -ErrorAction SilentlyContinue
if (-not $winget) {
    Write-Warning "winget was not found on this machine."
    Write-Host "Please download cloudflared-windows-amd64.msi or .exe manually from:" -ForegroundColor Yellow
    Write-Host "https://github.com/cloudflare/cloudflared/releases/latest"
    exit 1
}

Write-Host "Installing Cloudflare.cloudflared via winget..." -ForegroundColor Cyan
& winget install --id Cloudflare.cloudflared -e --accept-package-agreements --accept-source-agreements
if ($LASTEXITCODE -ne 0) {
    Write-Warning "winget exited with code $LASTEXITCODE."
    Write-Host "Manual download URL: https://github.com/cloudflare/cloudflared/releases/latest" -ForegroundColor Yellow
    exit $LASTEXITCODE
}

$installed = Find-Cloudflared
if ($installed) {
    Write-Host "Successfully installed cloudflared at: $installed" -ForegroundColor Green
    & $installed --version
} else {
    Write-Host "cloudflared was installed. Open a new terminal window if PATH has not refreshed yet." -ForegroundColor Yellow
}
