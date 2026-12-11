import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { validateWorkingDir } from "../agy/binary-locator.js";

export type DiagnosticKind = "auto" | "typescript" | "csharp" | "python" | "gradle";

export interface DiagnosticItem {
  file: string;
  line: number;
  column?: number;
  severity: "error" | "warning" | "info";
  code?: string;
  message: string;
}

export interface ProjectDiagnosticsResult {
  workingDir: string;
  detectedKind: string;
  command: string;
  exitCode: number | null;
  durationMs: number;
  errorCount: number;
  warningCount: number;
  diagnostics: DiagnosticItem[];
  rawTail: string;
}

function runPowerShell(
  cwd: string,
  command: string,
  timeoutMs: number
): Promise<{ exitCode: number | null; stdout: string; stderr: string; durationMs: number }> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
      {
        cwd,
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
        reject(new Error(`Diagnostics command timed out after ${Math.round(timeoutMs / 1000)}s`));
      }
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      if (stdout.length < 200_000) stdout += d;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (d: string) => {
      if (stderr.length < 200_000) stderr += d;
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
        resolve({ exitCode: code, stdout, stderr, durationMs: Date.now() - started });
      }
    });
  });
}

function detectDiagnosticsCommand(
  cwd: string,
  requestedKind: DiagnosticKind
): { kind: string; command: string } {
  const entries = new Set(fs.readdirSync(cwd).map((f) => f.toLowerCase()));

  const resolveTs = () => {
    const localTsc = path.join(cwd, "node_modules", ".bin", "tsc.cmd");
    if (fs.existsSync(localTsc)) {
      return `& '${localTsc}' --noEmit --pretty false`;
    }
    return "npx --no-install tsc --noEmit --pretty false";
  };

  if (requestedKind === "typescript") {
    return { kind: "typescript", command: resolveTs() };
  }
  if (requestedKind === "csharp") {
    return { kind: "csharp", command: "dotnet build --no-restore -v:q" };
  }
  if (requestedKind === "gradle") {
    const gradlew = entries.has("gradlew.bat") ? ".\\gradlew.bat" : "gradle";
    return { kind: "gradle", command: `${gradlew} compileDebugKotlin --console=plain` };
  }
  if (requestedKind === "python") {
    return { kind: "python", command: "python -m compileall -q ." };
  }

  // Auto-detect
  if (entries.has("tsconfig.json")) {
    return { kind: "typescript", command: resolveTs() };
  }
  if (Array.from(entries).some((f) => f.endsWith(".csproj") || f.endsWith(".sln"))) {
    return { kind: "csharp", command: "dotnet build --no-restore -v:q" };
  }
  if (entries.has("gradlew.bat") || entries.has("build.gradle") || entries.has("build.gradle.kts")) {
    const gradlew = entries.has("gradlew.bat") ? ".\\gradlew.bat" : "gradle";
    return { kind: "gradle", command: `${gradlew} assembleDebug --console=plain` };
  }
  if (entries.has("pyproject.toml") || entries.has("requirements.txt") || entries.has("setup.py")) {
    return { kind: "python", command: "python -m compileall -q ." };
  }
  if (entries.has("package.json")) {
    return { kind: "node", command: "npm run build" };
  }

  throw new Error(
    "Could not auto-detect project type (no tsconfig.json, .csproj, gradlew.bat, pyproject.toml, or package.json). Pass a custom 'command' instead."
  );
}

export function parseDiagnosticsOutput(output: string, maxItems = 120): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];
  const seen = new Set<string>();
  const lines = output.split(/\r?\n/);

  const pushItem = (item: DiagnosticItem) => {
    if (items.length >= maxItems) return;
    const key = `${item.file}:${item.line}:${item.column ?? 0}:${item.code ?? ""}:${item.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push(item);
  };

  // 1. TypeScript / C# / MSBuild: path(line,col): error TS2339: message
  const parenRe = /^(.+?)\((\d+),(\d+)\):\s*(error|warning|info)\s+([A-Za-z0-9_-]+):\s*(.+)$/i;
  // 2. TypeScript colon format: path:line:col - error TS2339: message
  const tsColonRe = /^(.+?):(\d+):(\d+)\s*-\s*(error|warning)\s+([A-Za-z0-9_-]+):\s*(.+)$/i;
  // 3. Kotlin / Gradle: e: file:///D:/path/File.kt:12:5 message
  const kotlinRe = /^([ew]):\s*(?:file:\/\/\/)?(.+?):(\d+):(\d+)\s+(.+)$/i;
  // 4. Generic GCC/Clang/Ruff/ESLint: path:line:col: error: message
  const genericRe = /^([A-Za-z]:\\[^:]+|[^:\s][^:]*):(\d+):(?:(\d+):)?\s*(error|warning|fatal error|info)(?:\s+([A-Za-z0-9_-]+))?:\s*(.+)$/i;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    let m = line.match(parenRe);
    if (m) {
      pushItem({
        file: m[1].trim(),
        line: Number.parseInt(m[2], 10),
        column: Number.parseInt(m[3], 10),
        severity: m[4].toLowerCase() === "warning" ? "warning" : m[4].toLowerCase() === "info" ? "info" : "error",
        code: m[5],
        message: m[6].trim()
      });
      continue;
    }

    m = line.match(tsColonRe);
    if (m) {
      pushItem({
        file: m[1].trim(),
        line: Number.parseInt(m[2], 10),
        column: Number.parseInt(m[3], 10),
        severity: m[4].toLowerCase() === "warning" ? "warning" : "error",
        code: m[5],
        message: m[6].trim()
      });
      continue;
    }

    m = line.match(kotlinRe);
    if (m) {
      pushItem({
        file: m[2].trim(),
        line: Number.parseInt(m[3], 10),
        column: Number.parseInt(m[4], 10),
        severity: m[1].toLowerCase() === "w" ? "warning" : "error",
        message: m[5].trim()
      });
      continue;
    }

    m = line.match(genericRe);
    if (m) {
      const sevRaw = m[4].toLowerCase();
      pushItem({
        file: m[1].trim(),
        line: Number.parseInt(m[2], 10),
        column: m[3] ? Number.parseInt(m[3], 10) : undefined,
        severity: sevRaw === "warning" ? "warning" : sevRaw === "info" ? "info" : "error",
        code: m[5] || undefined,
        message: m[6].trim()
      });
    }
  }

  return items;
}

export async function runProjectDiagnostics(
  options: {
    workingDir: string;
    kind?: DiagnosticKind;
    command?: string;
    timeoutSeconds?: number;
  },
  allowedRoots: string[]
): Promise<ProjectDiagnosticsResult> {
  const cwd = validateWorkingDir(options.workingDir, allowedRoots);
  const detected = options.command?.trim()
    ? { kind: options.kind && options.kind !== "auto" ? options.kind : "custom", command: options.command.trim() }
    : detectDiagnosticsCommand(cwd, options.kind ?? "auto");

  const timeoutMs = Math.max(5, Math.min(300, Math.floor(options.timeoutSeconds ?? 90))) * 1000;
  const execRes = await runPowerShell(cwd, detected.command, timeoutMs);
  const combined = `${execRes.stdout}\n${execRes.stderr}`.trim();
  const diagnostics = parseDiagnosticsOutput(combined);
  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const warningCount = diagnostics.filter((d) => d.severity === "warning").length;

  return {
    workingDir: cwd,
    detectedKind: detected.kind,
    command: detected.command,
    exitCode: execRes.exitCode,
    durationMs: execRes.durationMs,
    errorCount,
    warningCount,
    diagnostics,
    rawTail: combined.slice(-6000)
  };
}
