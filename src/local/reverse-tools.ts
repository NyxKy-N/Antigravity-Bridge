import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateOptionalPath } from "../agy/binary-locator.js";

function runCmd(
  cmd: string,
  args: string[],
  timeoutMs = 45_000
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
      if (stdout.length < 250_000) stdout += d;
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

function locateJadx(): string {
  const candidates = [
    process.env.JADX_BIN,
    "jadx.bat",
    "jadx",
    "C:\\jadx\\bin\\jadx.bat",
    "D:\\jadx\\bin\\jadx.bat",
    "D:\\tools\\jadx\\bin\\jadx.bat"
  ].filter((c): c is string => Boolean(c));

  for (const c of candidates) {
    if (path.isAbsolute(c) && fs.existsSync(c)) return c;
  }
  return "jadx";
}

export async function jadxDecompileClass(
  options: {
    apkPath: string;
    className: string;
    maxChars?: number;
  },
  allowedRoots: string[]
): Promise<{
  apkPath: string;
  className: string;
  decompiledFile: string;
  truncated: boolean;
  source: string;
}> {
  const resolvedApk = validateOptionalPath(options.apkPath, allowedRoots);
  if (!fs.existsSync(resolvedApk) || !fs.statSync(resolvedApk).isFile()) {
    throw new Error(`APK/DEX file not found: ${resolvedApk}`);
  }
  const className = options.className.trim();
  if (!className) throw new Error("class_name is required (e.g. com.example.MainActivity).");

  const maxChars = Math.max(1000, Math.min(100_000, Math.floor(options.maxChars ?? 36_000)));
  const outDir = path.join(os.tmpdir(), `ag-jadx-${crypto.randomBytes(5).toString("hex")}`);
  fs.mkdirSync(outDir, { recursive: true });

  try {
    const jadxBin = locateJadx();
    const res = await runCmd(
      jadxBin,
      ["--no-res", "--single-class", className, "-d", outDir, resolvedApk],
      60_000
    );

    const expectedRel = path.join("sources", ...className.split(".")) + ".java";
    let targetFile = path.join(outDir, expectedRel);
    if (!fs.existsSync(targetFile)) {
      // Search generated .java files under outDir
      const stack = [outDir];
      let found: string | undefined;
      while (stack.length > 0 && !found) {
        const dir = stack.pop()!;
        for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, d.name);
          if (d.isDirectory()) stack.push(p);
          else if (d.isFile() && d.name.endsWith(".java")) {
            found = p;
            break;
          }
        }
      }
      if (!found) {
        throw new Error(
          `jadx did not emit source for '${className}'. Exit=${res.code}. ${(res.stderr || res.stdout).trim().slice(0, 600)}`
        );
      }
      targetFile = found;
    }

    const raw = fs.readFileSync(targetFile, "utf8");
    const truncated = raw.length > maxChars;
    return {
      apkPath: resolvedApk,
      className,
      decompiledFile: path.relative(outDir, targetFile),
      truncated,
      source: truncated ? `${raw.slice(0, maxChars)}\n// ... [truncated]` : raw
    };
  } catch (err) {
    if (err instanceof Error && /ENOENT/i.test(err.message)) {
      throw new Error(
        "jadx CLI not found on PATH (or JADX_BIN). Install jadx or set JADX_BIN to use jadx_decompile."
      );
    }
    throw err;
  } finally {
    try {
      fs.rmSync(outDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export async function searchApkDexStrings(
  options: {
    apkPath: string;
    query: string;
    maxResults?: number;
  },
  allowedRoots: string[]
): Promise<{
  apkPath: string;
  query: string;
  dexCount: number;
  matchCount: number;
  matches: Array<{ dex: string; text: string }>;
}> {
  const resolvedApk = validateOptionalPath(options.apkPath, allowedRoots);
  if (!fs.existsSync(resolvedApk) || !fs.statSync(resolvedApk).isFile()) {
    throw new Error(`APK file not found: ${resolvedApk}`);
  }
  const query = options.query.trim();
  if (!query) throw new Error("query must not be empty.");
  const maxResults = Math.max(1, Math.min(200, Math.floor(options.maxResults ?? 60)));

  const psScript = `
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [System.IO.Compression.ZipFile]::OpenRead(${JSON.stringify(resolvedApk)})
try {
  $dexEntries = @($z.Entries | Where-Object { $_.FullName -like '*.dex' })
  $needle = ${JSON.stringify(query)}.ToLowerInvariant()
  $matches = New-Object System.Collections.Generic.List[object]
  foreach ($entry in $dexEntries) {
    if ($matches.Count -ge ${maxResults}) { break }
    $s = $entry.Open()
    $ms = New-Object System.IO.MemoryStream
    $s.CopyTo($ms)
    $s.Dispose()
    $bytes = $ms.ToArray()
    $ms.Dispose()
    $ascii = [System.Text.Encoding]::ASCII.GetString($bytes)
    $idx = 0
    while ($matches.Count -lt ${maxResults}) {
      $pos = $ascii.IndexOf($needle, $idx, [System.StringComparison]::OrdinalIgnoreCase)
      if ($pos -lt 0) { break }
      $start = $pos
      while ($start -gt 0 -and $start -gt ($pos - 120) -and [int][char]$ascii[$start - 1] -ge 32 -and [int][char]$ascii[$start - 1] -le 126) { $start-- }
      $end = $pos + $needle.Length
      while ($end -lt $ascii.Length -and $end -lt ($pos + 160) -and [int][char]$ascii[$end] -ge 32 -and [int][char]$ascii[$end] -le 126) { $end++ }
      $snippet = $ascii.Substring($start, $end - $start).Trim()
      if ($snippet.Length -gt 0) {
        $matches.Add([PSCustomObject]@{ dex = $entry.FullName; text = $snippet })
      }
      $idx = $end + 1
    }
  }
  [PSCustomObject]@{
    dexCount = $dexEntries.Count
    matchCount = $matches.Count
    matches = @($matches)
  } | ConvertTo-Json -Depth 4 -Compress
} finally { $z.Dispose() }
`;
  const res = await runCmd(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
    35_000
  );
  if (res.code !== 0 || !res.stdout.trim()) {
    throw new Error(res.stderr.trim() || `DEX string search failed (exit ${res.code})`);
  }
  const parsed = JSON.parse(res.stdout.trim()) as {
    dexCount: number;
    matchCount: number;
    matches: Array<{ dex: string; text: string }> | { dex: string; text: string };
  };
  const matches = Array.isArray(parsed.matches)
    ? parsed.matches
    : parsed.matches
      ? [parsed.matches]
      : [];
  return {
    apkPath: resolvedApk,
    query,
    dexCount: parsed.dexCount,
    matchCount: matches.length,
    matches
  };
}
