import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface IdeInstallation {
  exePath: string;
  cliJsPath: string;
  installDir: string;
}

function findOnPath(executableNames: string[]): string | undefined {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of executableNames) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  }
  return undefined;
}

export function locateAgyBinary(override?: string): string | undefined {
  if (override) {
    const resolved = path.resolve(override);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      return resolved;
    }
  }

  const home = process.env.USERPROFILE || os.homedir();
  const defaultExe = path.join(home, ".gemini", "bin", "agy.exe");
  if (fs.existsSync(defaultExe) && fs.statSync(defaultExe).isFile()) {
    return defaultExe;
  }

  return findOnPath(process.platform === "win32" ? ["agy.exe", "agy"] : ["agy"]);
}

export function locateAntigravityIde(overrideDir?: string): IdeInstallation | undefined {
  const candidates: string[] = [];
  if (overrideDir) {
    candidates.push(path.resolve(overrideDir));
  }
  const localAppData =
    process.env.LOCALAPPDATA ||
    path.join(process.env.USERPROFILE || os.homedir(), "AppData", "Local");
  candidates.push(path.join(localAppData, "Programs", "Antigravity IDE"));

  for (const installDir of candidates) {
    const exePath = path.join(installDir, "Antigravity IDE.exe");
    const cliJsPath = path.join(installDir, "resources", "app", "out", "cli.js");
    if (
      fs.existsSync(exePath) &&
      fs.statSync(exePath).isFile() &&
      fs.existsSync(cliJsPath) &&
      fs.statSync(cliJsPath).isFile()
    ) {
      return { exePath, cliJsPath, installDir };
    }
  }
  return undefined;
}

function isWithinRoot(targetPath: string, rootPath: string): boolean {
  const normalizedTarget =
    process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
  const normalizedRoot =
    process.platform === "win32" ? rootPath.toLowerCase() : rootPath;

  const rel = path.relative(normalizedRoot, normalizedTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function assertAllowedRoot(resolved: string, allowedRoots: string[], label: string): void {
  if (allowedRoots.length > 0) {
    const allowed = allowedRoots.some((root) => isWithinRoot(resolved, path.resolve(root)));
    if (!allowed) {
      throw new Error(
        `${label} "${resolved}" is outside ALLOWED_ROOTS (${allowedRoots.join(", ")}).`
      );
    }
  }
}

export function validateWorkingDir(dir: string, allowedRoots: string[]): string {
  if (!dir || !dir.trim()) {
    throw new Error("working_dir must not be empty.");
  }
  const resolved = path.resolve(dir.trim());
  if (!fs.existsSync(resolved)) {
    throw new Error(`working_dir does not exist: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`working_dir is not a directory: ${resolved}`);
  }

  assertAllowedRoot(resolved, allowedRoots, "working_dir");
  return resolved;
}

export function validateOptionalPath(targetPath: string, allowedRoots: string[]): string {
  if (!targetPath || !targetPath.trim()) {
    throw new Error("path must not be empty.");
  }
  const resolved = path.resolve(targetPath.trim());
  if (!fs.existsSync(resolved)) {
    throw new Error(`Target path does not exist: ${resolved}`);
  }
  assertAllowedRoot(resolved, allowedRoots, "Target path");
  return resolved;
}

export function validateWritablePath(targetPath: string, allowedRoots: string[]): string {
  if (!targetPath || !targetPath.trim()) {
    throw new Error("path must not be empty.");
  }
  const resolved = path.resolve(targetPath.trim());
  assertAllowedRoot(resolved, allowedRoots, "Target path");
  return resolved;
}
