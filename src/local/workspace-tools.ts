import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  validateOptionalPath,
  validateWorkingDir,
  validateWritablePath
} from "../agy/binary-locator.js";
import { computeFileDiff, type FileDiffSummary } from "./diff-utils.js";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  "__pycache__",
  ".venv",
  ".data"
]);

const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_READ_LINES = 500;
const MAX_READ_CHARS = 32_000;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;

function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function killTreeSyncOrAsync(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      shell: false,
      stdio: "ignore",
      windowsHide: true
    });
    killer.unref();
  } else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
}

export class LocalWorkspaceTools {
  constructor(private readonly allowedRoots: string[]) {}

  listDir(options: {
    dir: string;
    maxDepth?: number;
    maxEntries?: number;
  }): {
    dir: string;
    entries: Array<{ path: string; type: "file" | "dir"; size?: number }>;
    truncated: boolean;
  } {
    const root = validateWorkingDir(options.dir, this.allowedRoots);
    const maxDepth = Math.max(1, Math.min(4, Math.floor(options.maxDepth ?? 2)));
    const maxEntries = Math.max(1, Math.min(500, Math.floor(options.maxEntries ?? 200)));

    const entries: Array<{ path: string; type: "file" | "dir"; size?: number }> = [];
    let truncated = false;

    const walk = (currentDir: string, depth: number) => {
      if (truncated) return;
      const dirents = fs.readdirSync(currentDir, { withFileTypes: true });
      dirents.sort((a, b) => a.name.localeCompare(b.name));

      for (const d of dirents) {
        if (entries.length >= maxEntries) {
          truncated = true;
          return;
        }
        if (d.isDirectory() && IGNORED_DIRS.has(d.name)) {
          continue;
        }
        const full = path.join(currentDir, d.name);
        const rel = path.relative(root, full);
        if (d.isDirectory()) {
          entries.push({ path: rel, type: "dir" });
          if (depth < maxDepth) {
            walk(full, depth + 1);
          }
        } else if (d.isFile()) {
          let size: number | undefined;
          try {
            size = fs.statSync(full).size;
          } catch {
            size = undefined;
          }
          entries.push({ path: rel, type: "file", size });
        }
      }
    };

    walk(root, 1);
    return { dir: root, entries, truncated };
  }

  readFile(options: {
    path: string;
    startLine?: number;
    endLine?: number;
  }): {
    path: string;
    totalLines: number;
    startLine: number;
    endLine: number;
    truncated: boolean;
    content: string;
  } {
    const resolved = validateOptionalPath(options.path, this.allowedRoots);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new Error(`Path is not a file: ${resolved}`);
    }
    if (stat.size > MAX_READ_BYTES) {
      throw new Error(
        `File is too large (${stat.size} bytes, limit ${MAX_READ_BYTES} bytes): ${resolved}`
      );
    }

    const buf = fs.readFileSync(resolved);
    if (isBinaryBuffer(buf)) {
      throw new Error(`Refusing to read binary file: ${resolved}`);
    }

    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    const totalLines = lines.length;

    const startLine = Math.max(1, Math.min(totalLines, Math.floor(options.startLine ?? 1)));
    const requestedEnd =
      options.endLine !== undefined
        ? Math.min(totalLines, Math.max(startLine, Math.floor(options.endLine)))
        : Math.min(totalLines, startLine + MAX_READ_LINES - 1);
    const clampedEnd = Math.min(requestedEnd, startLine + MAX_READ_LINES - 1);

    const outLines: string[] = [];
    let charCount = 0;
    let actualEnd = startLine - 1;
    let truncated = clampedEnd < totalLines;

    for (let lineNum = startLine; lineNum <= clampedEnd; lineNum++) {
      const formatted = `${lineNum}: ${lines[lineNum - 1]}`;
      if (charCount + formatted.length + 1 > MAX_READ_CHARS && outLines.length > 0) {
        truncated = true;
        break;
      }
      outLines.push(formatted);
      charCount += formatted.length + 1;
      actualEnd = lineNum;
    }

    return {
      path: resolved,
      totalLines,
      startLine,
      endLine: actualEnd,
      truncated,
      content: outLines.join("\n")
    };
  }

  readRawFile(options: {
    path: string;
    maxBytes?: number;
  }): {
    path: string;
    content: string;
    bytes: number;
    totalLines: number;
  } {
    const resolved = validateOptionalPath(options.path, this.allowedRoots);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new Error(`Path is not a file: ${resolved}`);
    }
    const maxBytes = options.maxBytes ?? 512 * 1024;
    if (stat.size > maxBytes) {
      const err = new Error(
        `File exceeds ${Math.round(maxBytes / 1024)} KB editor limit (${stat.size} bytes); open in Antigravity IDE instead.`
      ) as Error & { statusCode?: number; tooLarge?: boolean };
      err.statusCode = 413;
      err.tooLarge = true;
      throw err;
    }

    const buf = fs.readFileSync(resolved);
    if (isBinaryBuffer(buf)) {
      throw new Error(`Refusing to read binary file: ${resolved}`);
    }

    const content = buf.toString("utf8");
    const totalLines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
    return {
      path: resolved,
      content,
      bytes: stat.size,
      totalLines
    };
  }

  writeFile(options: {
    path: string;
    content: string;
    createDirs?: boolean;
  }): {
    path: string;
    bytesWritten: number;
    addedLines: number;
    removedLines: number;
    isNewFile: boolean;
    diff: FileDiffSummary;
  } {
    const resolved = validateWritablePath(options.path, this.allowedRoots);
    const existed = fs.existsSync(resolved);
    if (existed && fs.statSync(resolved).isDirectory()) {
      throw new Error(`Target path is an existing directory: ${resolved}`);
    }

    let previousContent: string | null = null;
    if (existed) {
      try {
        const prevBuf = fs.readFileSync(resolved);
        if (!isBinaryBuffer(prevBuf)) {
          previousContent = prevBuf.toString("utf8");
        }
      } catch {
        previousContent = null;
      }
    }

    const parent = path.dirname(resolved);
    if (options.createDirs !== false) {
      fs.mkdirSync(parent, { recursive: true });
    } else if (!fs.existsSync(parent)) {
      throw new Error(`Parent directory does not exist: ${parent}`);
    }

    const tmpPath = `${resolved}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, options.content, "utf8");
      fs.renameSync(tmpPath, resolved);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }

    const diff = computeFileDiff(previousContent, options.content, path.basename(resolved));
    return {
      path: resolved,
      bytesWritten: Buffer.byteLength(options.content, "utf8"),
      addedLines: diff.addedLines,
      removedLines: diff.removedLines,
      isNewFile: diff.isNewFile,
      diff
    };
  }

  editFile(options: {
    path: string;
    target: string;
    replacement: string;
    replaceAll?: boolean;
  }): {
    path: string;
    replacements: number;
    addedLines: number;
    removedLines: number;
    diff: FileDiffSummary;
  } {
    if (!options.target) {
      throw new Error("target must not be empty.");
    }
    const resolved = validateOptionalPath(options.path, this.allowedRoots);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new Error(`Path is not a file: ${resolved}`);
    }

    const original = fs.readFileSync(resolved, "utf8");
    const usesCrlf = original.includes("\r\n");
    let parts = original.split(options.target);
    let count = parts.length - 1;
    let updated: string;

    if (count > 0) {
      if (count > 1 && !options.replaceAll) {
        throw new Error(
          `Target snippet matched ${count} times in ${resolved}. Provide more surrounding context or set replace_all=true.`
        );
      }
      updated = options.replaceAll
        ? parts.join(options.replacement)
        : original.replace(options.target, () => options.replacement);
    } else {
      // Fallback: normalize CRLF -> LF for matching, then restore original line endings
      const normOriginal = original.replace(/\r\n/g, "\n");
      const normTarget = options.target.replace(/\r\n/g, "\n");
      const normReplacement = options.replacement.replace(/\r\n/g, "\n");
      parts = normOriginal.split(normTarget);
      count = parts.length - 1;
      if (count === 0) {
        throw new Error(`Target snippet not found in ${resolved}.`);
      }
      if (count > 1 && !options.replaceAll) {
        throw new Error(
          `Target snippet matched ${count} times in ${resolved}. Provide more surrounding context or set replace_all=true.`
        );
      }
      const normUpdated = options.replaceAll
        ? parts.join(normReplacement)
        : normOriginal.replace(normTarget, () => normReplacement);
      updated = usesCrlf ? normUpdated.replace(/\n/g, "\r\n") : normUpdated;
    }

    const tmpPath = `${resolved}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, updated, "utf8");
      fs.renameSync(tmpPath, resolved);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }

    const diff = computeFileDiff(original, updated, path.basename(resolved));
    return {
      path: resolved,
      replacements: options.replaceAll ? count : 1,
      addedLines: diff.addedLines,
      removedLines: diff.removedLines,
      diff
    };
  }

  multiEditFile(options: {
    path: string;
    edits: Array<{
      target: string;
      replacement: string;
      replaceAll?: boolean;
    }>;
  }): {
    path: string;
    editsApplied: number;
    totalReplacements: number;
    addedLines: number;
    removedLines: number;
    diff: FileDiffSummary;
  } {
    if (!Array.isArray(options.edits) || options.edits.length === 0) {
      throw new Error("edits must be a non-empty array.");
    }
    const resolved = validateOptionalPath(options.path, this.allowedRoots);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new Error(`Path is not a file: ${resolved}`);
    }

    const original = fs.readFileSync(resolved, "utf8");
    const usesCrlf = original.includes("\r\n");
    let current = original;
    let totalReplacements = 0;

    for (let idx = 0; idx < options.edits.length; idx++) {
      const edit = options.edits[idx];
      if (!edit.target) {
        throw new Error(`Edit #${idx + 1}: target must not be empty.`);
      }

      let parts = current.split(edit.target);
      let count = parts.length - 1;
      if (count > 0) {
        if (count > 1 && !edit.replaceAll) {
          throw new Error(
            `Edit #${idx + 1}: target matched ${count} times in ${resolved}. Provide more context or set replace_all=true.`
          );
        }
        current = edit.replaceAll
          ? parts.join(edit.replacement)
          : current.replace(edit.target, () => edit.replacement);
        totalReplacements += edit.replaceAll ? count : 1;
      } else {
        const normCurrent = current.replace(/\r\n/g, "\n");
        const normTarget = edit.target.replace(/\r\n/g, "\n");
        const normReplacement = edit.replacement.replace(/\r\n/g, "\n");
        parts = normCurrent.split(normTarget);
        count = parts.length - 1;
        if (count === 0) {
          throw new Error(`Edit #${idx + 1}: target snippet not found in ${resolved}.`);
        }
        if (count > 1 && !edit.replaceAll) {
          throw new Error(
            `Edit #${idx + 1}: target matched ${count} times in ${resolved}. Provide more context or set replace_all=true.`
          );
        }
        const normUpdated = edit.replaceAll
          ? parts.join(normReplacement)
          : normCurrent.replace(normTarget, () => normReplacement);
        current = usesCrlf ? normUpdated.replace(/\n/g, "\r\n") : normUpdated;
        totalReplacements += edit.replaceAll ? count : 1;
      }
    }

    const tmpPath = `${resolved}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, current, "utf8");
      fs.renameSync(tmpPath, resolved);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }

    const diff = computeFileDiff(original, current, path.basename(resolved));
    return {
      path: resolved,
      editsApplied: options.edits.length,
      totalReplacements,
      addedLines: diff.addedLines,
      removedLines: diff.removedLines,
      diff
    };
  }

  findFiles(options: {
    workingDir: string;
    pattern: string;
    maxResults?: number;
  }): {
    workingDir: string;
    pattern: string;
    files: Array<{ path: string; fullPath: string; size?: number }>;
    truncated: boolean;
  } {
    const pattern = options.pattern.trim();
    if (!pattern) {
      throw new Error("pattern must not be empty.");
    }
    const root = validateWorkingDir(options.workingDir, this.allowedRoots);
    const maxResults = Math.max(1, Math.min(500, Math.floor(options.maxResults ?? 150)));

    // Convert glob supporting **, *, ? against normalized forward-slash relative path or filename
    const normPattern = pattern.replace(/\\/g, "/");
    const matchFullRel = normPattern.includes("/");
    const regexStr = normPattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*\//g, "(?:.*/)?")
      .replace(/\*\*/g, ".*")
      .replace(/\*/g, "[^/]*")
      .replace(/\?/g, "[^/]");
    const matcher = new RegExp(`^${regexStr}$`, "i");

    const files: Array<{ path: string; fullPath: string; size?: number }> = [];
    let truncated = false;

    const walk = (dir: string) => {
      if (truncated) return;
      let dirents: fs.Dirent[];
      try {
        dirents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const d of dirents) {
        if (truncated) return;
        if (d.isDirectory()) {
          if (!IGNORED_DIRS.has(d.name)) {
            walk(path.join(dir, d.name));
          }
          continue;
        }
        if (!d.isFile()) continue;
        const full = path.join(dir, d.name);
        const rel = path.relative(root, full).replace(/\\/g, "/");
        const candidate = matchFullRel ? rel : d.name;
        if (matcher.test(candidate) || (matchFullRel && matcher.test(d.name))) {
          let size: number | undefined;
          try {
            size = fs.statSync(full).size;
          } catch {
            size = undefined;
          }
          files.push({ path: path.relative(root, full), fullPath: full, size });
          if (files.length >= maxResults) {
            truncated = true;
            return;
          }
        }
      }
    };

    walk(root);
    return { workingDir: root, pattern, files, truncated };
  }

  moveFile(options: {
    sourcePath: string;
    destPath: string;
    overwrite?: boolean;
  }): { sourcePath: string; destPath: string; isDirectory: boolean } {
    const src = validateOptionalPath(options.sourcePath, this.allowedRoots);
    const dest = validateWritablePath(options.destPath, this.allowedRoots);
    if (!fs.existsSync(src)) {
      throw new Error(`Source path does not exist: ${src}`);
    }
    if (src.toLowerCase() === dest.toLowerCase()) {
      throw new Error("Source and destination paths are identical.");
    }
    if (fs.existsSync(dest) && !options.overwrite) {
      throw new Error(`Destination already exists: ${dest}. Set overwrite=true to replace.`);
    }

    const isDirectory = fs.statSync(src).isDirectory();
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (fs.existsSync(dest) && options.overwrite) {
      fs.rmSync(dest, { recursive: true, force: true });
    }
    try {
      fs.renameSync(src, dest);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EXDEV") {
        fs.cpSync(src, dest, { recursive: true, force: true });
        fs.rmSync(src, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
    return { sourcePath: src, destPath: dest, isDirectory };
  }

  deleteFile(options: {
    path: string;
    recursive?: boolean;
  }): { path: string; isDirectory: boolean; deleted: boolean } {
    const resolved = validateOptionalPath(options.path, this.allowedRoots);
    const parsed = path.parse(resolved);
    if (resolved.toLowerCase() === parsed.root.toLowerCase()) {
      throw new Error(`Refusing to delete drive root: ${resolved}`);
    }
    if (!fs.existsSync(resolved)) {
      throw new Error(`Path does not exist: ${resolved}`);
    }
    const stat = fs.statSync(resolved);
    const isDirectory = stat.isDirectory();
    if (isDirectory && !options.recursive) {
      throw new Error(`Path is a directory: ${resolved}. Pass recursive=true to delete directories.`);
    }
    fs.rmSync(resolved, { recursive: isDirectory, force: false });
    return { path: resolved, isDirectory, deleted: true };
  }

  searchCode(options: {
    workingDir: string;
    query: string;
    isRegex?: boolean;
    fileGlob?: string;
    maxResults?: number;
  }): {
    workingDir: string;
    matches: Array<{ file: string; line: number; text: string }>;
    truncated: boolean;
  } {
    if (!options.query) {
      throw new Error("query must not be empty.");
    }
    const root = validateWorkingDir(options.workingDir, this.allowedRoots);
    const maxResults = Math.max(1, Math.min(300, Math.floor(options.maxResults ?? 80)));
    const globRegex = options.fileGlob?.trim() ? globToRegex(options.fileGlob) : undefined;
    const regex = options.isRegex
      ? new RegExp(options.query, "i")
      : undefined;
    const lowerQuery = options.query.toLowerCase();

    const matches: Array<{ file: string; line: number; text: string }> = [];
    let truncated = false;

    const walk = (dir: string) => {
      if (truncated) return;
      const dirents = fs.readdirSync(dir, { withFileTypes: true });
      for (const d of dirents) {
        if (truncated) return;
        if (d.isDirectory()) {
          if (!IGNORED_DIRS.has(d.name)) {
            walk(path.join(dir, d.name));
          }
          continue;
        }
        if (!d.isFile()) continue;
        if (globRegex && !globRegex.test(d.name)) {
          continue;
        }

        const full = path.join(dir, d.name);
        let stat: fs.Stats;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        if (stat.size > MAX_SEARCH_FILE_BYTES) {
          continue;
        }

        let buf: Buffer;
        try {
          buf = fs.readFileSync(full);
        } catch {
          continue;
        }
        if (isBinaryBuffer(buf)) {
          continue;
        }

        const rel = path.relative(root, full);
        const lines = buf.toString("utf8").split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const lineText = lines[i];
          const matched = regex
            ? regex.test(lineText)
            : lineText.toLowerCase().includes(lowerQuery);
          if (matched) {
            matches.push({
              file: rel,
              line: i + 1,
              text: lineText.length > 300 ? `${lineText.slice(0, 300)}...` : lineText
            });
            if (matches.length >= maxResults) {
              truncated = true;
              return;
            }
          }
        }
      }
    };

    walk(root);
    return { workingDir: root, matches, truncated };
  }

  async runShellCommand(options: {
    workingDir: string;
    command: string;
    timeoutSeconds?: number;
    maxChars?: number;
    onOutput?: (chunk: string) => void;
  }): Promise<{
    workingDir: string;
    command: string;
    exitCode: number | null;
    timedOut: boolean;
    durationMs: number;
    stdout: string;
    stderr: string;
    truncated: boolean;
  }> {
    if (!options.command || !options.command.trim()) {
      throw new Error("command must not be empty.");
    }
    const cwd = validateWorkingDir(options.workingDir, this.allowedRoots);
    const timeoutMs = Math.max(1, Math.min(300, options.timeoutSeconds ?? 60)) * 1000;
    const maxChars = Math.max(1000, Math.min(60_000, options.maxChars ?? 24_000));

    const startMs = Date.now();
    const psScript = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; [Console]::InputEncoding = [System.Text.Encoding]::UTF8; ${options.command}`;

    return new Promise((resolve, reject) => {
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        {
          cwd,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          env: {
            ...process.env,
            PYTHONIOENCODING: "utf-8"
          }
        }
      );

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let truncated = false;
      let settled = false;

      const appendChunk = (existing: string, chunk: string): string => {
        if (existing.length >= maxChars) {
          truncated = true;
          return existing;
        }
        const remaining = maxChars - existing.length;
        if (chunk.length > remaining) {
          truncated = true;
          return existing + chunk.slice(0, remaining);
        }
        return existing + chunk;
      };

      const timer = setTimeout(() => {
        if (!settled) {
          timedOut = true;
          killTreeSyncOrAsync(child.pid);
        }
      }, timeoutMs);

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout = appendChunk(stdout, chunk);
        options.onOutput?.(chunk);
      });

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderr = appendChunk(stderr, chunk);
        options.onOutput?.(chunk);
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
          resolve({
            workingDir: cwd,
            command: options.command,
            exitCode: code,
            timedOut,
            durationMs: Date.now() - startMs,
            stdout: stdout.trimEnd(),
            stderr: stderr.trimEnd(),
            truncated
          });
        }
      });
    });
  }
}
