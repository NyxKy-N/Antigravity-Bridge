<#
.SYNOPSIS
    Registers or removes a per-user Windows Scheduled Task to start Antigravity Bridge MCP on logon.
.DESCRIPTION
    Recommended for use with a permanent Cloudflare Named Tunnel (CLOUDFLARED_TUNNEL_TOKEN in .env).
#>
param(
    [switch]$Uninstall,
    [string]$TaskName = "AntigravityBridgeMCP"
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$StartScript = Join-Path $PSScriptRoot "start-tunnel.ps1"

if ($Uninstall) {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host "Removed scheduled task '$TaskName'." -ForegroundColor Green
    } else {
        Write-Host "Scheduled task '$TaskName' does not exist." -ForegroundColor Yellow
    }
    exit 0
}

if (-not (Test-Path $StartScript)) {
    throw "Could not find $StartScript"
}

$pwshExe = (Get-Command powershell.exe -ErrorAction Stop).Source
$action = New-ScheduledTaskAction `
    -Execute $pwshExe `
    -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$StartScript`"" `
    -WorkingDirectory $ProjectRoot

$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Hours 0) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Description "Starts Antigravity Bridge MCP Server and Cloudflare Tunnel on logon." `
    -Force | Out-Null

Write-Host "Registered per-user scheduled task '$TaskName' (runs on logon)." -ForegroundColor Green
Write-Host "To remove it later, run: .\scripts\install-autostart.ps1 -Uninstall" -ForegroundColor Gray
