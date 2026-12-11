import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { validateOptionalPath, validateWorkingDir } from "../agy/binary-locator.js";

function runPs(
  script: string,
  timeoutMs = 20_000
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      }
    );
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
        reject(new Error(`PowerShell timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (d: string) => {
      stderr += d;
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

export async function listSystemProcesses(options?: {
  sortBy?: "memory" | "cpu";
  limit?: number;
  filter?: string;
}): Promise<{
  count: number;
  sortBy: string;
  processes: Array<{
    pid: number;
    name: string;
    memoryMB: number;
    cpuSeconds: number;
    title: string;
  }>;
}> {
  const sortBy = options?.sortBy === "cpu" ? "cpu" : "memory";
  const limit = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 25)));
  const filter = options?.filter?.trim() || "";
  const sortExpr = sortBy === "cpu" ? "CPU" : "WorkingSet64";

  const script = `
$filter = ${JSON.stringify(filter)}.ToLowerInvariant()
$list = Get-Process -ErrorAction SilentlyContinue | Where-Object {
  if ([string]::IsNullOrEmpty($filter)) { $true }
  else { $_.ProcessName.ToLowerInvariant().Contains($filter) -or ($_.MainWindowTitle -and $_.MainWindowTitle.ToLowerInvariant().Contains($filter)) }
} | Sort-Object -Property ${sortExpr} -Descending | Select-Object -First ${limit} | ForEach-Object {
  [PSCustomObject]@{
    pid = [int]$_.Id
    name = [string]$_.ProcessName
    memoryMB = [Math]::Round($_.WorkingSet64 / 1MB, 1)
    cpuSeconds = if ($null -ne $_.CPU) { [Math]::Round($_.CPU, 1) } else { 0 }
    title = [string]$_.MainWindowTitle
  }
}
@($list) | ConvertTo-Json -Compress
`;
  const res = await runPs(script);
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || `Failed to list processes (exit ${res.code})`);
  }
  const trimmed = res.stdout.trim();
  const parsed = trimmed ? JSON.parse(trimmed) : [];
  const processes = Array.isArray(parsed) ? parsed : [parsed];
  return { count: processes.length, sortBy, processes };
}

const SENSITIVE_ENV_RE = /(token|secret|password|passphrase|key|auth|cookie|credential)/i;

export async function inspectEnvironmentAndToolchain(options?: {
  filter?: string;
  checkToolchain?: boolean;
}): Promise<{
  nodeVersion: string;
  platform: string;
  arch: string;
  envCount: number;
  env: Record<string, string>;
  pathEntries: string[];
  toolchain?: Record<string, string | null>;
}> {
  const filter = options?.filter?.trim().toLowerCase() || "";
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (filter && !k.toLowerCase().includes(filter)) continue;
    env[k] = SENSITIVE_ENV_RE.test(k) ? "[REDACTED]" : v.length > 300 ? `${v.slice(0, 300)}...` : v;
  }

  const pathEntries = (process.env.PATH || process.env.Path || "")
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean)
    .slice(0, 40);

  let toolchain: Record<string, string | null> | undefined;
  if (options?.checkToolchain !== false) {
    const script = `
function Get-Ver($cmd, $arg) {
  try {
    $out = (& $cmd $arg 2>&1 | Select-Object -First 1)
    if ($out) { return $out.ToString().Trim() }
  } catch {}
  return $null
}
[PSCustomObject]@{
  node = Get-Ver "node" "-v"
  pnpm = Get-Ver "pnpm" "-v"
  git = Get-Ver "git" "--version"
  python = Get-Ver "python" "--version"
  adb = Get-Ver "adb" "version"
  java = Get-Ver "java" "-version"
  dotnet = Get-Ver "dotnet" "--version"
} | ConvertTo-Json -Compress
`;
    try {
      const res = await runPs(script, 15_000);
      if (res.code === 0 && res.stdout.trim()) {
        toolchain = JSON.parse(res.stdout.trim()) as Record<string, string | null>;
      }
    } catch {
      // ignore toolchain probe failure
    }
  }

  return {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    envCount: Object.keys(env).length,
    env,
    pathEntries,
    toolchain
  };
}

export function analyzeLogFile(
  options: {
    path: string;
    pattern?: string;
    contextLines?: number;
    maxMatches?: number;
  },
  allowedRoots: string[]
): {
  path: string;
  sizeBytes: number;
  totalLines: number;
  errorLines: number;
  warnLines: number;
  topSignatures: Array<{ signature: string; count: number; firstLine: number }>;
  matches: Array<{ line: number; text: string; context: string[] }>;
} {
  const fullPath = validateOptionalPath(options.path, allowedRoots);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    throw new Error(`Log file not found: ${fullPath}`);
  }
  const stat = fs.statSync(fullPath);
  const maxReadBytes = 10 * 1024 * 1024;
  let content: string;
  if (stat.size > maxReadBytes) {
    const fd = fs.openSync(fullPath, "r");
    try {
      const buf = Buffer.alloc(maxReadBytes);
      fs.readSync(fd, buf, 0, maxReadBytes, stat.size - maxReadBytes);
      content = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } else {
    content = fs.readFileSync(fullPath, "utf8");
  }

  const lines = content.split(/\r?\n/);
  const ctxN = Math.max(0, Math.min(10, Math.floor(options.contextLines ?? 2)));
  const maxMatches = Math.max(1, Math.min(100, Math.floor(options.maxMatches ?? 30)));
  const customRe = options.pattern?.trim() ? new RegExp(options.pattern.trim(), "i") : null;
  const errRe = /\b(error|exception|fatal|crash|traceback|panic|failed|err)\b/i;
  const warnRe = /\b(warn|warning)\b/i;

  let errorLines = 0;
  let warnLines = 0;
  const sigMap = new Map<string, { count: number; firstLine: number }>();
  const matches: Array<{ line: number; text: string; context: string[] }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const isErr = errRe.test(line);
    const isWarn = !isErr && warnRe.test(line);
    if (isErr) errorLines++;
    if (isWarn) warnLines++;

    const hit = customRe ? customRe.test(line) : isErr;
    if (hit) {
      const normalizedSig = line
        .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?Z?/g, "<TS>")
        .replace(/\b0x[0-9a-f]+\b/gi, "<HEX>")
        .replace(/\b\d+\b/g, "<N>")
        .trim()
        .slice(0, 140);
      const prev = sigMap.get(normalizedSig);
      if (prev) prev.count++;
      else sigMap.set(normalizedSig, { count: 1, firstLine: i + 1 });

      if (matches.length < maxMatches) {
        const start = Math.max(0, i - ctxN);
        const end = Math.min(lines.length - 1, i + ctxN);
        const context: string[] = [];
        for (let k = start; k <= end; k++) {
          context.push(`${k + 1}: ${lines[k].slice(0, 260)}`);
        }
        matches.push({ line: i + 1, text: line.slice(0, 300), context });
      }
    }
  }

  const topSignatures = Array.from(sigMap.entries())
    .map(([signature, info]) => ({ signature, count: info.count, firstLine: info.firstLine }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  return {
    path: fullPath,
    sizeBytes: stat.size,
    totalLines: lines.length,
    errorLines,
    warnLines,
    topSignatures,
    matches
  };
}

export async function watchDirectoryChanges(
  options: {
    workingDir: string;
    durationSeconds?: number;
    maxEvents?: number;
  },
  allowedRoots: string[]
): Promise<{
  workingDir: string;
  durationSeconds: number;
  eventCount: number;
  events: Array<{ timestamp: string; eventType: string; path: string }>;
}> {
  const cwd = validateWorkingDir(options.workingDir, allowedRoots);
  const durationSeconds = Math.max(1, Math.min(30, Math.floor(options.durationSeconds ?? 5)));
  const maxEvents = Math.max(10, Math.min(300, Math.floor(options.maxEvents ?? 100)));
  const ignoredRe = /(^|[\\/])(\.git|node_modules|dist|build|\.data|\.venv|__pycache__)([\\/]|$)/i;

  const events: Array<{ timestamp: string; eventType: string; path: string }> = [];

  await new Promise<void>((resolve) => {
    let watcher: fs.FSWatcher | undefined;
    const finish = () => {
      try {
        watcher?.close();
      } catch {
        // ignore
      }
      resolve();
    };

    const timer = setTimeout(finish, durationSeconds * 1000);
    try {
      watcher = fs.watch(cwd, { recursive: true }, (eventType, filename) => {
        if (!filename) return;
        const rel = String(filename);
        if (ignoredRe.test(rel)) return;
        events.push({
          timestamp: new Date().toISOString(),
          eventType: String(eventType),
          path: rel
        });
        if (events.length >= maxEvents) {
          clearTimeout(timer);
          finish();
        }
      });
      watcher.on("error", () => {
        clearTimeout(timer);
        finish();
      });
    } catch {
      clearTimeout(timer);
      finish();
    }
  });

  return {
    workingDir: cwd,
    durationSeconds,
    eventCount: events.length,
    events
  };
}
