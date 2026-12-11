<#
.SYNOPSIS
    Compiles gui\AntigravityBridgeGui.cs into AntigravityBridgeGUI.exe using Windows built-in csc.exe.
#>
param(
    [switch]$CreateDesktopShortcut,
    [switch]$Restart,
    [switch]$Detached
)

$ErrorActionPreference = "Stop"

if ($Detached) {
    $scriptPath = $MyInvocation.MyCommand.Path
    $argParts = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "Start-Sleep -Milliseconds 700; & '$scriptPath' -Restart")
    if ($CreateDesktopShortcut) {
        $argParts[4] += " -CreateDesktopShortcut"
    }
    Start-Process -FilePath "powershell.exe" -ArgumentList $argParts -WindowStyle Hidden
    Write-Host "Scheduled detached GUI rebuild & restart in background." -ForegroundColor Cyan
    exit 0
}

if ($Restart) {
    $running = Get-Process -Name "AntigravityBridgeGUI" -ErrorAction SilentlyContinue
    if ($running) {
        Write-Host "Stopping running AntigravityBridgeGUI.exe before rebuild ..." -ForegroundColor Yellow
        $running | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 500
    }
}
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$SourceFile = Join-Path $ProjectRoot "gui\AntigravityBridgeGui.cs"
$BuildInfoFile = Join-Path $ProjectRoot "gui\BuildInfo.g.cs"
$LibDir = Join-Path $ProjectRoot "gui\lib"
$WebViewCoreDll = Join-Path $LibDir "Microsoft.Web.WebView2.Core.dll"
$WebViewWinFormsDll = Join-Path $LibDir "Microsoft.Web.WebView2.WinForms.dll"
$WebViewLoaderDll = Join-Path $LibDir "WebView2Loader.dll"
$IconGenerator = Join-Path $PSScriptRoot "generate-icon.ps1"
$IconFile = Join-Path $ProjectRoot "gui\app-icon.ico"
$OutExe = Join-Path $ProjectRoot "AntigravityBridgeGUI.exe"
$CscExe = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$FxDir = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319"

if (-not (Test-Path $CscExe)) {
    throw "Could not find C# compiler at $CscExe"
}
if (-not (Test-Path $SourceFile)) {
    throw "Could not find GUI source at $SourceFile"
}
if (-not ((Test-Path $WebViewCoreDll) -and (Test-Path $WebViewWinFormsDll) -and (Test-Path $WebViewLoaderDll))) {
    Write-Host "Downloading Microsoft.Web.WebView2 (1.0.4370.26) into $LibDir ..." -ForegroundColor Cyan
    New-Item -ItemType Directory -Path $LibDir -Force | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $tmpPkg = Join-Path $env:TEMP ("Microsoft.Web.WebView2.1.0.4370.26-" + [Guid]::NewGuid().ToString("N") + ".nupkg")
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -UseBasicParsing -Uri "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.4370.26/microsoft.web.webview2.1.0.4370.26.nupkg" -OutFile $tmpPkg
        $zip = [System.IO.Compression.ZipFile]::OpenRead($tmpPkg)
        try {
            $extractMap = @{
                "lib/net462/Microsoft.Web.WebView2.Core.dll" = $WebViewCoreDll
                "lib/net462/Microsoft.Web.WebView2.WinForms.dll" = $WebViewWinFormsDll
                "runtimes/win-x64/native/WebView2Loader.dll" = $WebViewLoaderDll
            }
            foreach ($entryName in $extractMap.Keys) {
                $entry = $zip.GetEntry($entryName)
                if (-not $entry) {
                    throw "Package missing entry: $entryName"
                }
                [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $extractMap[$entryName], $true)
            }
        }
        finally {
            $zip.Dispose()
        }
    }
    finally {
        if (Test-Path $tmpPkg) { Remove-Item $tmpPkg -Force -ErrorAction SilentlyContinue }
    }
}
if (-not (Test-Path $IconFile)) {
    if (-not (Test-Path $IconGenerator)) {
        throw "Could not find icon generator at $IconGenerator"
    }
    Write-Host "Generating application icon $IconFile ..." -ForegroundColor Cyan
    & $IconGenerator -OutPath $IconFile
}

$escapedRoot = $ProjectRoot.Replace('"', '""')
$buildInfoSource = @"
namespace AntigravityBridgeGui
{
    internal static class BuildInfo
    {
        internal const string DefaultProjectRoot = @"$escapedRoot";
    }
}
"@
[System.IO.File]::WriteAllText($BuildInfoFile, $buildInfoSource, [System.Text.Encoding]::UTF8)

$refs = @(
    "$FxDir\System.dll",
    "$FxDir\System.Core.dll",
    "$FxDir\System.Drawing.dll",
    "$FxDir\System.Net.Http.dll",
    "$FxDir\System.Web.Extensions.dll",
    "$FxDir\System.Windows.Forms.dll",
    $WebViewCoreDll,
    $WebViewWinFormsDll
)

$argsList = @(
    "/nologo",
    "/target:winexe",
    "/optimize+",
    "/utf8output",
    "/win32icon:$IconFile",
    "/out:$OutExe"
)
foreach ($r in $refs) {
    $argsList += "/reference:$r"
}
$argsList += $SourceFile
$argsList += $BuildInfoFile

Write-Host "Compiling $OutExe ..." -ForegroundColor Cyan
& $CscExe @argsList
if ($LASTEXITCODE -ne 0) {
    throw "csc.exe failed with exit code $LASTEXITCODE"
}

Write-Host "Built GUI executable: $OutExe" -ForegroundColor Green

if ($CreateDesktopShortcut) {
    $desktop = [Environment]::GetFolderPath("Desktop")
    $shortcutPath = Join-Path $desktop "Antigravity Bridge MCP.lnk"
    $wsh = New-Object -ComObject WScript.Shell
    $sc = $wsh.CreateShortcut($shortcutPath)
    $sc.TargetPath = $OutExe
    $sc.WorkingDirectory = $ProjectRoot
    $sc.IconLocation = "$OutExe,0"
    $sc.Description = "Antigravity Bridge MCP Desktop Launcher"
    $sc.Save()
    Write-Host "Created desktop shortcut: $shortcutPath" -ForegroundColor Green
}

if ($Restart) {
    Write-Host "Launching rebuilt $OutExe ..." -ForegroundColor Cyan
    Start-Process -FilePath $OutExe -WorkingDirectory $ProjectRoot
}
