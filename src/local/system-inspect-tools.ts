import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { validateOptionalPath } from "../agy/binary-locator.js";

function runProcess(
  cmd: string,
  args: string[],
  timeoutMs = 25_000
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(new Error(`${cmd} timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      if (stdout.length < 200_000) stdout += d;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (d: string) => {
      if (stderr.length < 100_000) stderr += d;
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      }
    });
  });
}

function locateAapt2(): string | null {
  const sdkRoot = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
    (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Android", "Sdk") : "");
  if (sdkRoot) {
    const btDir = path.join(sdkRoot, "build-tools");
    if (fs.existsSync(btDir)) {
      const versions = fs.readdirSync(btDir).sort().reverse();
      for (const ver of versions) {
        const candidate = path.join(btDir, ver, "aapt2.exe");
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

export async function inspectApkFile(
  options: { apkPath: string; includePermissions?: boolean; includeEntries?: boolean },
  allowedRoots: string[]
): Promise<{
  apkPath: string;
  sizeBytes: number;
  toolUsed: string;
  packageName?: string;
  versionCode?: string;
  versionName?: string;
  minSdkVersion?: string;
  targetSdkVersion?: string;
  launchableActivity?: string;
  permissions?: string[];
  dexFiles?: string[];
  nativeLibs?: string[];
  entryCount?: number;
  rawSummary?: string;
}> {
  const resolved = validateOptionalPath(options.apkPath, allowedRoots);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`APK file not found: ${resolved}`);
  }
  const stat = fs.statSync(resolved);

  let packageName: string | undefined;
  let versionCode: string | undefined;
  let versionName: string | undefined;
  let minSdkVersion: string | undefined;
  let targetSdkVersion: string | undefined;
  let launchableActivity: string | undefined;
  const permissions: string[] = [];
  let toolUsed = "zip-fallback";
  let rawSummary = "";

  const aapt2Path = locateAapt2() || "aapt2";
  try {
    const badging = await runProcess(aapt2Path, ["dump", "badging", resolved], 20_000);
    if (badging.code === 0 && badging.stdout.trim()) {
      toolUsed = "aapt2";
      rawSummary = badging.stdout.slice(0, 6000);
      const pkgM = badging.stdout.match(/package:\s+name='([^']+)'\s+versionCode='([^']*)'\s+versionName='([^']*)'/);
      if (pkgM) {
        packageName = pkgM[1];
        versionCode = pkgM[2];
        versionName = pkgM[3];
      }
      const minM = badging.stdout.match(/sdkVersion:'([^']+)'/);
      if (minM) minSdkVersion = minM[1];
      const tgtM = badging.stdout.match(/targetSdkVersion:'([^']+)'/);
      if (tgtM) targetSdkVersion = tgtM[1];
      const actM = badging.stdout.match(/launchable-activity:\s+name='([^']+)'/);
      if (actM) launchableActivity = actM[1];
      for (const line of badging.stdout.split(/\r?\n/)) {
        const pm = line.match(/^uses-permission:\s+name='([^']+)'/);
        if (pm) permissions.push(pm[1]);
      }
    }
  } catch {
    // Fall back to ZIP structure inspection via PowerShell
  }

  let dexFiles: string[] | undefined;
  let nativeLibs: string[] | undefined;
  let entryCount: number | undefined;

  if (options.includeEntries !== false || toolUsed === "zip-fallback") {
    const psScript = `
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [System.IO.Compression.ZipFile]::OpenRead(${JSON.stringify(resolved)})
try {
  $names = $z.Entries | ForEach-Object { $_.FullName }
  [PSCustomObject]@{
    entryCount = $names.Count
    dexFiles = @($names | Where-Object { $_ -like '*.dex' })
    nativeLibs = @($names | Where-Object { $_ -like 'lib/*.so' } | Select-Object -First 40)
  } | ConvertTo-Json -Compress
} finally {
  $z.Dispose()
}
`;
    try {
      const zipRes = await runProcess(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
        15_000
      );
      if (zipRes.code === 0 && zipRes.stdout.trim()) {
        const parsed = JSON.parse(zipRes.stdout.trim()) as {
          entryCount?: number;
          dexFiles?: string[] | string;
          nativeLibs?: string[] | string;
        };
        entryCount = parsed.entryCount;
        dexFiles = Array.isArray(parsed.dexFiles)
          ? parsed.dexFiles
          : parsed.dexFiles
            ? [parsed.dexFiles]
            : [];
        nativeLibs = Array.isArray(parsed.nativeLibs)
          ? parsed.nativeLibs
          : parsed.nativeLibs
            ? [parsed.nativeLibs]
            : [];
      }
    } catch {
      // ignore zip inspection errors
    }
  }

  return {
    apkPath: resolved,
    sizeBytes: stat.size,
    toolUsed,
    packageName,
    versionCode,
    versionName,
    minSdkVersion,
    targetSdkVersion,
    launchableActivity,
    permissions: options.includePermissions !== false ? permissions : undefined,
    dexFiles,
    nativeLibs,
    entryCount,
    rawSummary: rawSummary || undefined
  };
}

export async function getSystemHardwareInfo(): Promise<Record<string, unknown>> {
  const psScript = `
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1 Name, NumberOfCores, NumberOfLogicalProcessors, LoadPercentage
$os = Get-CimInstance Win32_OperatingSystem | Select-Object Caption, TotalVisibleMemorySize, FreePhysicalMemory
$disks = Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object {
  [PSCustomObject]@{
    drive = $_.DeviceID
    freeGB = [Math]::Round($_.FreeSpace / 1GB, 2)
    totalGB = [Math]::Round($_.Size / 1GB, 2)
  }
}
$gpuText = ""
try {
  $gpuText = (& nvidia-smi --query-gpu=name,temperature.gpu,utilization.gpu,memory.used,memory.total --format=csv,noheader 2>$null) -join "; "
} catch {}
[PSCustomObject]@{
  os = $os.Caption
  cpu = [PSCustomObject]@{
    name = $cpu.Name
    cores = $cpu.NumberOfCores
    logicalProcessors = $cpu.NumberOfLogicalProcessors
    loadPercent = $cpu.LoadPercentage
  }
  memory = [PSCustomObject]@{
    totalGB = [Math]::Round($os.TotalVisibleMemorySize / 1MB, 2)
    freeGB = [Math]::Round($os.FreePhysicalMemory / 1MB, 2)
    usedPercent = if ($os.TotalVisibleMemorySize -gt 0) { [Math]::Round((1 - ($os.FreePhysicalMemory / $os.TotalVisibleMemorySize)) * 100, 1) } else { 0 }
  }
  disks = @($disks)
  nvidiaGpu = if ($gpuText) { $gpuText } else { $null }
} | ConvertTo-Json -Depth 4 -Compress
`;
  const res = await runProcess(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
    15_000
  );
  if (res.code !== 0 || !res.stdout.trim()) {
    throw new Error(res.stderr.trim() || `Failed to query system hardware info (exit ${res.code})`);
  }
  return JSON.parse(res.stdout.trim()) as Record<string, unknown>;
}
