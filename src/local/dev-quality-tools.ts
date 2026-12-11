import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { validateWorkingDir } from "../agy/binary-locator.js";

function runPs(
  cwd: string,
  command: string,
  timeoutMs = 90_000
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
        reject(new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s`));
      }
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      if (stdout.length < 150_000) stdout += d;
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
        resolve({ exitCode: code, stdout, stderr, durationMs: Date.now() - started });
      }
    });
  });
}

export async function runPkgAuditOutdated(
  options: {
    workingDir: string;
    mode?: "both" | "outdated" | "audit";
    manager?: "auto" | "pnpm" | "npm" | "pip";
  },
  allowedRoots: string[]
): Promise<{
  workingDir: string;
  manager: string;
  mode: string;
  outdated?: { exitCode: number | null; output: string };
  audit?: { exitCode: number | null; output: string };
}> {
  const cwd = validateWorkingDir(options.workingDir, allowedRoots);
  const mode = options.mode ?? "both";

  let manager = options.manager ?? "auto";
  if (manager === "auto") {
    if (fs.existsSync(path.join(cwd, "pnpm-lock.yaml"))) manager = "pnpm";
    else if (fs.existsSync(path.join(cwd, "package.json"))) manager = "npm";
    else if (
      fs.existsSync(path.join(cwd, "requirements.txt")) ||
      fs.existsSync(path.join(cwd, "pyproject.toml"))
    ) {
      manager = "pip";
    } else {
      throw new Error("Could not auto-detect package manager (pnpm-lock.yaml, package.json, or pyproject.toml/requirements.txt).");
    }
  }

  let outdated: { exitCode: number | null; output: string } | undefined;
  let audit: { exitCode: number | null; output: string } | undefined;

  if (mode === "both" || mode === "outdated") {
    const cmd =
      manager === "pnpm"
        ? "pnpm outdated"
        : manager === "npm"
          ? "npm outdated"
          : "python -m pip list --outdated";
    const res = await runPs(cwd, cmd, 60_000);
    outdated = {
      exitCode: res.exitCode,
      output: `${res.stdout}\n${res.stderr}`.trim().slice(0, 12_000) || "(all packages up to date)"
    };
  }

  if (mode === "both" || mode === "audit") {
    const cmd =
      manager === "pnpm"
        ? "pnpm audit --audit-level=moderate"
        : manager === "npm"
          ? "npm audit --audit-level=moderate"
          : "python -m pip check";
    const res = await runPs(cwd, cmd, 60_000);
    audit = {
      exitCode: res.exitCode,
      output: `${res.stdout}\n${res.stderr}`.trim().slice(0, 12_000) || "(no issues reported)"
    };
  }

  return { workingDir: cwd, manager, mode, outdated, audit };
}

export async function runCodeFormat(
  options: {
    workingDir: string;
    paths?: string[];
    checkOnly?: boolean;
    formatter?: "auto" | "prettier" | "eslint" | "ruff" | "black";
  },
  allowedRoots: string[]
): Promise<{
  workingDir: string;
  formatter: string;
  command: string;
  exitCode: number | null;
  durationMs: number;
  output: string;
}> {
  const cwd = validateWorkingDir(options.workingDir, allowedRoots);
  const checkOnly = Boolean(options.checkOnly);
  const targets =
    options.paths && options.paths.length > 0
      ? options.paths.map((p) => JSON.stringify(p)).join(" ")
      : ".";

  let formatter = options.formatter ?? "auto";
  if (formatter === "auto") {
    const binDir = path.join(cwd, "node_modules", ".bin");
    if (fs.existsSync(path.join(binDir, "prettier.cmd"))) formatter = "prettier";
    else if (fs.existsSync(path.join(binDir, "eslint.cmd"))) formatter = "eslint";
    else if (fs.existsSync(path.join(cwd, "pyproject.toml"))) formatter = "ruff";
    else formatter = "prettier";
  }

  let command: string;
  if (formatter === "prettier") {
    const flag = checkOnly ? "--check" : "--write";
    const localBin = path.join(cwd, "node_modules", ".bin", "prettier.cmd");
    command = fs.existsSync(localBin)
      ? `& '${localBin}' ${flag} ${targets}`
      : `npx prettier ${flag} ${targets}`;
  } else if (formatter === "eslint") {
    const flag = checkOnly ? "" : "--fix";
    const localBin = path.join(cwd, "node_modules", ".bin", "eslint.cmd");
    command = fs.existsSync(localBin)
      ? `& '${localBin}' ${flag} ${targets}`.trim()
      : `npx eslint ${flag} ${targets}`.trim();
  } else if (formatter === "ruff") {
    command = checkOnly ? `ruff format --check ${targets}` : `ruff format ${targets}`;
  } else {
    command = checkOnly ? `black --check ${targets}` : `black ${targets}`;
  }

  const res = await runPs(cwd, command, 90_000);
  return {
    workingDir: cwd,
    formatter,
    command,
    exitCode: res.exitCode,
    durationMs: res.durationMs,
    output: `${res.stdout}\n${res.stderr}`.trim().slice(0, 12_000) || "(completed cleanly)"
  };
}
