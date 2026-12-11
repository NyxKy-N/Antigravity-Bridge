import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { validateOptionalPath, validateWritablePath } from "../agy/binary-locator.js";

function runProcess(
  cmd: string,
  args: string[],
  timeoutMs = 60_000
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

export async function archiveManage(
  options: {
    action: "extract" | "pack" | "list";
    archivePath: string;
    targetPath?: string;
    overwrite?: boolean;
  },
  allowedRoots: string[]
): Promise<{
  action: string;
  archivePath: string;
  targetPath?: string;
  entryCount?: number;
  entries?: string[];
  sizeBytes?: number;
  output: string;
}> {
  const isTar = /\.(tar\.gz|tgz|tar\.bz2|tar\.xz|tar)$/i.test(options.archivePath);

  if (options.action === "list") {
    const resolvedArchive = validateOptionalPath(options.archivePath, allowedRoots);
    if (!fs.existsSync(resolvedArchive) || !fs.statSync(resolvedArchive).isFile()) {
      throw new Error(`Archive not found: ${resolvedArchive}`);
    }
    if (isTar) {
      const res = await runProcess("tar", ["-tf", resolvedArchive], 30_000);
      if (res.code !== 0) {
        throw new Error(res.stderr.trim() || `tar list failed (exit ${res.code})`);
      }
      const entries = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      return {
        action: "list",
        archivePath: resolvedArchive,
        entryCount: entries.length,
        entries: entries.slice(0, 200),
        output: `Listed ${entries.length} entries in ${resolvedArchive}`
      };
    }

    const ps = `
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [System.IO.Compression.ZipFile]::OpenRead(${JSON.stringify(resolvedArchive)})
try {
  $names = @($z.Entries | ForEach-Object { $_.FullName })
  [PSCustomObject]@{ count = $names.Count; entries = @($names | Select-Object -First 200) } | ConvertTo-Json -Compress
} finally { $z.Dispose() }
`;
    const res = await runProcess(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps],
      30_000
    );
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `ZIP list failed (exit ${res.code})`);
    }
    const parsed = JSON.parse(res.stdout.trim()) as { count: number; entries: string[] | string };
    const entries = Array.isArray(parsed.entries) ? parsed.entries : parsed.entries ? [parsed.entries] : [];
    return {
      action: "list",
      archivePath: resolvedArchive,
      entryCount: parsed.count,
      entries,
      output: `Listed ${parsed.count} entries in ${resolvedArchive}`
    };
  }

  if (options.action === "extract") {
    const resolvedArchive = validateOptionalPath(options.archivePath, allowedRoots);
    if (!fs.existsSync(resolvedArchive) || !fs.statSync(resolvedArchive).isFile()) {
      throw new Error(`Archive not found: ${resolvedArchive}`);
    }
    const destRaw =
      options.targetPath?.trim() ||
      path.join(path.dirname(resolvedArchive), path.basename(resolvedArchive, path.extname(resolvedArchive)));
    const resolvedDest = validateWritablePath(destRaw, allowedRoots);
    fs.mkdirSync(resolvedDest, { recursive: true });

    if (isTar) {
      const res = await runProcess("tar", ["-xf", resolvedArchive, "-C", resolvedDest], 90_000);
      if (res.code !== 0) {
        throw new Error(res.stderr.trim() || `tar extract failed (exit ${res.code})`);
      }
      return {
        action: "extract",
        archivePath: resolvedArchive,
        targetPath: resolvedDest,
        output: `Extracted ${resolvedArchive} -> ${resolvedDest}`
      };
    }

    const forceFlag = options.overwrite !== false ? "-Force" : "";
    const ps = `Expand-Archive -LiteralPath ${JSON.stringify(resolvedArchive)} -DestinationPath ${JSON.stringify(resolvedDest)} ${forceFlag}`;
    const res = await runProcess(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps],
      90_000
    );
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `ZIP extract failed (exit ${res.code})`);
    }
    return {
      action: "extract",
      archivePath: resolvedArchive,
      targetPath: resolvedDest,
      output: `Extracted ${resolvedArchive} -> ${resolvedDest}`
    };
  }

  // pack
  if (!options.targetPath?.trim()) {
    throw new Error("target_path (source file or directory to pack) is required for action='pack'.");
  }
  const resolvedSource = validateOptionalPath(options.targetPath, allowedRoots);
  if (!fs.existsSync(resolvedSource)) {
    throw new Error(`Source path not found: ${resolvedSource}`);
  }
  const resolvedArchive = validateWritablePath(options.archivePath, allowedRoots);
  fs.mkdirSync(path.dirname(resolvedArchive), { recursive: true });
  if (fs.existsSync(resolvedArchive) && options.overwrite !== false) {
    fs.rmSync(resolvedArchive, { force: true });
  }

  if (isTar) {
    const parent = path.dirname(resolvedSource);
    const base = path.basename(resolvedSource);
    const res = await runProcess("tar", ["-czf", resolvedArchive, "-C", parent, base], 90_000);
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `tar pack failed (exit ${res.code})`);
    }
  } else {
    const stat = fs.statSync(resolvedSource);
    const ps = stat.isDirectory()
      ? `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory(${JSON.stringify(resolvedSource)}, ${JSON.stringify(resolvedArchive)}, [System.IO.Compression.CompressionLevel]::Optimal, $false)`
      : `Compress-Archive -LiteralPath ${JSON.stringify(resolvedSource)} -DestinationPath ${JSON.stringify(resolvedArchive)} -Force`;
    const res = await runProcess(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps],
      90_000
    );
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `ZIP pack failed (exit ${res.code})`);
    }
  }

  const outStat = fs.statSync(resolvedArchive);
  return {
    action: "pack",
    archivePath: resolvedArchive,
    targetPath: resolvedSource,
    sizeBytes: outStat.size,
    output: `Packed ${resolvedSource} -> ${resolvedArchive} (${outStat.size} bytes)`
  };
}

export async function computeFileHash(
  options: {
    path: string;
    algorithms?: Array<"sha256" | "sha1" | "md5" | "sha512">;
  },
  allowedRoots: string[]
): Promise<{
  path: string;
  sizeBytes: number;
  hashes: Record<string, string>;
}> {
  const resolved = validateOptionalPath(options.path, allowedRoots);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`File not found: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  const algos =
    options.algorithms && options.algorithms.length > 0
      ? options.algorithms
      : (["sha256", "md5"] as const);

  const hashers = algos.map((a) => ({ algo: a, hasher: crypto.createHash(a) }));

  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(resolved);
    stream.on("data", (chunk) => {
      for (const h of hashers) h.hasher.update(chunk);
    });
    stream.on("error", reject);
    stream.on("end", () => resolve());
  });

  const hashes: Record<string, string> = {};
  for (const h of hashers) {
    hashes[h.algo] = h.hasher.digest("hex");
  }

  return {
    path: resolved,
    sizeBytes: stat.size,
    hashes
  };
}
