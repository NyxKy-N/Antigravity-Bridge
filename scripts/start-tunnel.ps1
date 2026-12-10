<#
.SYNOPSIS
    Starts the Antigravity Bridge MCP HTTP server and exposes it over HTTPS via Cloudflare Tunnel.
.DESCRIPTION
    Supports both Cloudflare Quick Tunnel (default, zero-config temporary URL) and Named Tunnel
    (when CLOUDFLARED_TUNNEL_TOKEN is configured in .env or environment).
#>
param(
    [int]$Port = 0
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectRoot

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

$hostAddr = if ($env:HOST) { $env:HOST } elseif ($envMap.ContainsKey("HOST") -and $envMap["HOST"]) { $envMap["HOST"] } else { "127.0.0.1" }
$dataDir = if ($env:DATA_DIR) { $env:DATA_DIR } elseif ($envMap.ContainsKey("DATA_DIR") -and $envMap["DATA_DIR"]) { $envMap["DATA_DIR"] } else { Join-Path $ProjectRoot ".data" }
$tunnelToken = if ($env:CLOUDFLARED_TUNNEL_TOKEN) { $env:CLOUDFLARED_TUNNEL_TOKEN } elseif ($envMap.ContainsKey("CLOUDFLARED_TUNNEL_TOKEN")) { $envMap["CLOUDFLARED_TUNNEL_TOKEN"] } else { "" }
$publicUrl = if ($env:PUBLIC_URL) { $env:PUBLIC_URL } elseif ($envMap.ContainsKey("PUBLIC_URL")) { $envMap["PUBLIC_URL"] } else { "" }

$cloudflaredExe = Find-Cloudflared
if (-not $cloudflaredExe) {
    Write-Host "cloudflared is not installed." -ForegroundColor Red
    Write-Host "Run .\scripts\install-cloudflared.ps1 first." -ForegroundColor Yellow
    exit 1
}

# Build TypeScript if dist/index.js is missing or older than src/
$distEntry = Join-Path $ProjectRoot "dist\index.js"
$needsBuild = -not (Test-Path $distEntry)
if (-not $needsBuild) {
    $distTime = (Get-Item $distEntry).LastWriteTimeUtc
    $newerSrc = Get-ChildItem -Path (Join-Path $ProjectRoot "src") -Recurse -Filter "*.ts" |
        Where-Object { $_.LastWriteTimeUtc -gt $distTime } |
        Select-Object -First 1
    if ($newerSrc) { $needsBuild = $true }
}

if ($needsBuild) {
    Write-Host "Building TypeScript project..." -ForegroundColor Cyan
    & pnpm build
    if ($LASTEXITCODE -ne 0) {
        throw "pnpm build failed with exit code $LASTEXITCODE"
    }
}

$nodeCmd = (Get-Command node -ErrorAction Stop).Source
$serverOutLog = Join-Path $dataDir "server.stdout.log"
$serverErrLog = Join-Path $dataDir "server.stderr.log"
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

$env:PORT = "$Port"
$env:HOST = "$hostAddr"

$serverProc = $null
$tunnelProc = $null

try {
    Write-Host "Starting Antigravity Bridge MCP HTTP server on http://${hostAddr}:${Port} ..." -ForegroundColor Cyan
    $serverProc = Start-Process -FilePath $nodeCmd `
        -ArgumentList @($distEntry, "--transport", "http") `
        -WorkingDirectory $ProjectRoot `
        -PassThru `
        -WindowStyle Hidden `
        -RedirectStandardOutput $serverOutLog `
        -RedirectStandardError $serverErrLog

    $healthUrl = "http://${hostAddr}:${Port}/health"
    $healthy = $false
    for ($i = 0; $i -lt 40; $i++) {
        if ($serverProc.HasExited) {
            $errTail = if (Test-Path $serverErrLog) { Get-Content $serverErrLog -Tail 30 | Out-String } else { "" }
            throw "MCP HTTP server exited prematurely (code $($serverProc.ExitCode)).`n$errTail"
        }
        try {
            $resp = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
            if ($resp.status -eq "ok") {
                $healthy = $true
                break
            }
        } catch {
            Start-Sleep -Milliseconds 250
        }
    }

    if (-not $healthy) {
        throw "MCP HTTP server did not become healthy at $healthUrl"
    }

    # Read generated or configured secrets so we can print the setup banner
    $secretsPath = Join-Path $dataDir "secrets.json"
    $secrets = if (Test-Path $secretsPath) { Get-Content $secretsPath -Raw | ConvertFrom-Json } else { $null }
    $adminPass = if ($env:ADMIN_PASSPHRASE) { $env:ADMIN_PASSPHRASE } elseif ($envMap["ADMIN_PASSPHRASE"]) { $envMap["ADMIN_PASSPHRASE"] } elseif ($secrets) { $secrets.adminPassphrase } else { "(check .data/secrets.json)" }
    $bearer = if ($env:MCP_BEARER_TOKEN) { $env:MCP_BEARER_TOKEN } elseif ($envMap["MCP_BEARER_TOKEN"]) { $envMap["MCP_BEARER_TOKEN"] } elseif ($secrets) { $secrets.bearerToken } else { "(check .data/secrets.json)" }
    $oauthClientId = if ($env:OAUTH_CLIENT_ID) { $env:OAUTH_CLIENT_ID } elseif ($envMap["OAUTH_CLIENT_ID"]) { $envMap["OAUTH_CLIENT_ID"] } elseif ($secrets) { $secrets.staticOauthClientId } else { "" }
    $oauthClientSecret = if ($env:OAUTH_CLIENT_SECRET) { $env:OAUTH_CLIENT_SECRET } elseif ($envMap["OAUTH_CLIENT_SECRET"]) { $envMap["OAUTH_CLIENT_SECRET"] } elseif ($secrets) { $secrets.staticOauthClientSecret } else { "" }

    $tunnelLog = Join-Path $dataDir "cloudflared.log"
    if (Test-Path $tunnelLog) { Remove-Item $tunnelLog -Force -ErrorAction SilentlyContinue }

    if ($tunnelToken) {
        Write-Host "Starting Cloudflare Named Tunnel..." -ForegroundColor Cyan
        $tunnelProc = Start-Process -FilePath $cloudflaredExe `
            -ArgumentList @("tunnel", "--no-autoupdate", "run", "--token", $tunnelToken) `
            -WorkingDirectory $ProjectRoot `
            -PassThru `
            -WindowStyle Hidden `
            -RedirectStandardError $tunnelLog
        Start-Sleep -Seconds 3
        $baseUrl = if ($publicUrl) { $publicUrl.TrimEnd("/") } else { "https://<your-tunnel-domain>" }
    } else {
        Write-Host "Starting Cloudflare Quick Tunnel (trycloudflare.com)..." -ForegroundColor Cyan
        $tunnelProc = Start-Process -FilePath $cloudflaredExe `
            -ArgumentList @("tunnel", "--no-autoupdate", "--url", "http://${hostAddr}:${Port}") `
            -WorkingDirectory $ProjectRoot `
            -PassThru `
            -WindowStyle Hidden `
            -RedirectStandardError $tunnelLog

        $baseUrl = $null
        for ($i = 0; $i -lt 60; $i++) {
            if ($tunnelProc.HasExited) {
                $tErr = if (Test-Path $tunnelLog) { Get-Content $tunnelLog -Tail 30 | Out-String } else { "" }
                throw "cloudflared exited unexpectedly (code $($tunnelProc.ExitCode)).`n$tErr"
            }
            if (Test-Path $tunnelLog) {
                $content = Get-Content $tunnelLog -Raw -ErrorAction SilentlyContinue
                if ($content -match "https://[a-z0-9-]+\.trycloudflare\.com") {
                    $baseUrl = $Matches[0]
                    break
                }
            }
            Start-Sleep -Milliseconds 500
        }

        if (-not $baseUrl) {
            $tErr = if (Test-Path $tunnelLog) { Get-Content $tunnelLog -Tail 30 | Out-String } else { "" }
            throw "Timed out waiting for trycloudflare.com URL.`n$tErr"
        }
    }

    Write-Host ""
    Write-Host "==================================================================" -ForegroundColor Green
    Write-Host "  Antigravity Bridge MCP is LIVE" -ForegroundColor Green
    Write-Host "==================================================================" -ForegroundColor Green
    Write-Host "  MCP Server URL     : $baseUrl/mcp" -ForegroundColor White
    Write-Host "  OAuth Authorize    : $baseUrl/oauth/authorize" -ForegroundColor Gray
    Write-Host "  OAuth Token        : $baseUrl/oauth/token" -ForegroundColor Gray
    Write-Host "  OAuth Client ID    : $oauthClientId" -ForegroundColor Gray
    Write-Host "  OAuth ClientSecret : $oauthClientSecret" -ForegroundColor Gray
    Write-Host "  Admin Passphrase   : $adminPass" -ForegroundColor Yellow
    Write-Host "  Static BearerToken : $bearer" -ForegroundColor Cyan
    Write-Host "------------------------------------------------------------------" -ForegroundColor DarkGray
    Write-Host "  Official Gemini App Setup:" -ForegroundColor White
    Write-Host "  1. Open Gemini -> Settings -> Connected Apps -> Custom apps" -ForegroundColor Gray
    Write-Host "  2. Click 'Add a custom app' and paste URL: $baseUrl/mcp" -ForegroundColor Gray
    Write-Host "  3. When the consent page opens, enter Admin Passphrase above." -ForegroundColor Gray
    Write-Host "  Press Ctrl+C in this window to stop both server and tunnel." -ForegroundColor DarkGray
    Write-Host "==================================================================" -ForegroundColor Green
    Write-Host ""

    while (-not $serverProc.HasExited -and -not $tunnelProc.HasExited) {
        Start-Sleep -Seconds 1
    }
    Write-Warning "A background process exited unexpectedly. Check logs in $dataDir."
} finally {
    Write-Host "`nStopping Antigravity Bridge processes..." -ForegroundColor Yellow
    if ($tunnelProc -and -not $tunnelProc.HasExited) {
        Stop-Process -Id $tunnelProc.Id -Force -ErrorAction SilentlyContinue
    }
    if ($serverProc -and -not $serverProc.HasExited) {
        Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
    }
}
