import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { validateWorkingDir, validateWritablePath } from "../agy/binary-locator.js";

export interface CheckpointFileEntry {
  originalPath: string;
  existed: boolean;
  backupRelPath?: string;
  bytes?: number;
}

export interface CheckpointManifest {
  checkpointId: string;
  label?: string;
  workingDir: string;
  createdAt: string;
  files: CheckpointFileEntry[];
}

const MAX_CHECKPOINT_FILES = 200;
const MAX_SINGLE_FILE_BYTES = 5 * 1024 * 1024;
const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "build", ".data", ".venv", "__pycache__"]);

export class CheckpointManager {
  private readonly rootDir: string;

  constructor(
    dataDir: string,
    private readonly allowedRoots: string[]
  ) {
    this.rootDir = path.join(dataDir, "checkpoints");
  }

  create(options: {
    workingDir: string;
    paths: string[];
    label?: string;
  }): CheckpointManifest {
    const cwd = validateWorkingDir(options.workingDir, this.allowedRoots);
    if (!Array.isArray(options.paths) || options.paths.length === 0) {
      throw new Error("paths must contain at least one file or directory path.");
    }

    const checkpointId = `chk_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const cpDir = path.join(this.rootDir, checkpointId);
    const filesDir = path.join(cpDir, "files");
    fs.mkdirSync(filesDir, { recursive: true });

    const targets: string[] = [];
    const seen = new Set<string>();

    const collectTarget = (fullPath: string) => {
      if (targets.length >= MAX_CHECKPOINT_FILES) return;
      const key = fullPath.toLowerCase();
      if (seen.has(key)) return;

      if (!fs.existsSync(fullPath)) {
        seen.add(key);
        targets.push(fullPath);
        return;
      }

      const stat = fs.statSync(fullPath);
      if (stat.isFile()) {
        seen.add(key);
        targets.push(fullPath);
      } else if (stat.isDirectory()) {
        const dirents = fs.readdirSync(fullPath, { withFileTypes: true });
        for (const d of dirents) {
          if (targets.length >= MAX_CHECKPOINT_FILES) break;
          if (d.isDirectory() && IGNORED_DIRS.has(d.name)) continue;
          collectTarget(path.join(fullPath, d.name));
        }
      }
    };

    for (const raw of options.paths) {
      const candidate = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
      const validated = validateWritablePath(candidate, this.allowedRoots);
      collectTarget(validated);
    }

    const entries: CheckpointFileEntry[] = [];
    let fileIdx = 0;

    for (const fullPath of targets) {
      if (!fs.existsSync(fullPath)) {
        entries.push({ originalPath: fullPath, existed: false });
        continue;
      }
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      if (stat.size > MAX_SINGLE_FILE_BYTES) {
        throw new Error(
          `File too large to checkpoint (${stat.size} bytes, limit ${MAX_SINGLE_FILE_BYTES}): ${fullPath}`
        );
      }

      const backupName = `${fileIdx++}_${path.basename(fullPath).replace(/[^a-zA-Z0-9._-]/g, "_")}`;
      fs.copyFileSync(fullPath, path.join(filesDir, backupName));
      entries.push({
        originalPath: fullPath,
        existed: true,
        backupRelPath: backupName,
        bytes: stat.size
      });
    }

    const manifest: CheckpointManifest = {
      checkpointId,
      label: options.label?.trim() || undefined,
      workingDir: cwd,
      createdAt: new Date().toISOString(),
      files: entries
    };

    fs.writeFileSync(path.join(cpDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
    return manifest;
  }

  /**
   * Captures a single file's pre-modification state into a turn-level checkpoint.
   * If the file was already captured in this checkpoint, its original pre-turn backup is preserved.
   */
  captureFileIntoCheckpoint(options: {
    checkpointId: string;
    workingDir: string;
    filePath: string;
    label?: string;
  }): CheckpointManifest | null {
    const safeId = options.checkpointId.trim();
    if (!/^[a-zA-Z0-9_-]+$/.test(safeId)) return null;

    const cwd = validateWorkingDir(options.workingDir, this.allowedRoots);
    const candidate = path.isAbsolute(options.filePath)
      ? options.filePath
      : path.resolve(cwd, options.filePath);
    const fullPath = validateWritablePath(candidate, this.allowedRoots);

    const cpDir = path.join(this.rootDir, safeId);
    const filesDir = path.join(cpDir, "files");
    const manifestPath = path.join(cpDir, "manifest.json");
    fs.mkdirSync(filesDir, { recursive: true });

    let manifest: CheckpointManifest;
    if (fs.existsSync(manifestPath)) {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as CheckpointManifest;
    } else {
      manifest = {
        checkpointId: safeId,
        label: options.label?.trim() || "Auto turn checkpoint",
        workingDir: cwd,
        createdAt: new Date().toISOString(),
        files: []
      };
    }

    const lower = fullPath.toLowerCase();
    if (manifest.files.some((f) => f.originalPath.toLowerCase() === lower)) {
      return manifest;
    }
    if (manifest.files.length >= MAX_CHECKPOINT_FILES) {
      return manifest;
    }

    if (!fs.existsSync(fullPath)) {
      manifest.files.push({ originalPath: fullPath, existed: false });
    } else {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile() || stat.size > MAX_SINGLE_FILE_BYTES) {
        return manifest;
      }
      const backupName = `${manifest.files.length}_${path.basename(fullPath).replace(/[^a-zA-Z0-9._-]/g, "_")}`;
      fs.copyFileSync(fullPath, path.join(filesDir, backupName));
      manifest.files.push({
        originalPath: fullPath,
        existed: true,
        backupRelPath: backupName,
        bytes: stat.size
      });
    }

    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
    return manifest;
  }

  restore(checkpointId: string): {
    checkpointId: string;
    restoredCount: number;
    removedCount: number;
    files: string[];
  } {
    const safeId = checkpointId.trim();
    if (!/^[a-zA-Z0-9_-]+$/.test(safeId)) {
      throw new Error(`Invalid checkpoint_id: ${checkpointId}`);
    }
    const cpDir = path.join(this.rootDir, safeId);
    const manifestPath = path.join(cpDir, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`Checkpoint not found: ${safeId}`);
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as CheckpointManifest;
    const filesDir = path.join(cpDir, "files");
    let restoredCount = 0;
    let removedCount = 0;
    const touched: string[] = [];

    for (const entry of manifest.files) {
      const target = validateWritablePath(entry.originalPath, this.allowedRoots);
      if (!entry.existed) {
        if (fs.existsSync(target) && fs.statSync(target).isFile()) {
          fs.unlinkSync(target);
          removedCount++;
          touched.push(target);
        }
        continue;
      }
      if (!entry.backupRelPath) continue;
      const backupFull = path.join(filesDir, entry.backupRelPath);
      if (!fs.existsSync(backupFull)) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(backupFull, target);
      restoredCount++;
      touched.push(target);
    }

    return {
      checkpointId: safeId,
      restoredCount,
      removedCount,
      files: touched
    };
  }
}
