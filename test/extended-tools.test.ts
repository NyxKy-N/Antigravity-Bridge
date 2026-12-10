import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CheckpointManager } from "../src/local/checkpoint-manager.js";
import { BackgroundProcessManager } from "../src/local/process-manager.js";
import { LocalWorkspaceTools } from "../src/local/workspace-tools.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe("Extended local tools", () => {
  it("supports fs_multi_edit, fs_find_files, fs_move_file, and fs_delete_file", () => {
    const root = makeTempDir("ag-ext-fs-");
    const tools = new LocalWorkspaceTools([]);

    const fileA = path.join(root, "src", "router.ts");
    tools.writeFile({
      path: fileA,
      content: "const host = 'old';\nconst port = 3000;\nconst debug = false;\n"
    });

    const multi = tools.multiEditFile({
      path: fileA,
      edits: [
        { target: "const host = 'old';", replacement: "const host = 'new';" },
        { target: "const port = 3000;", replacement: "const port = 8080;\nconst secure = true;" }
      ]
    });
    expect(multi.editsApplied).toBe(2);
    expect(multi.addedLines).toBe(3);
    expect(multi.removedLines).toBe(2);
    expect(multi.diff.diffSnippet).toContain("+const secure = true;");

    const found = tools.findFiles({ workingDir: root, pattern: "*router*" });
    expect(found.files.length).toBe(1);
    expect(found.files[0].path).toContain("router.ts");

    const fileB = path.join(root, "src", "http-router.ts");
    const moved = tools.moveFile({ sourcePath: fileA, destPath: fileB });
    expect(moved.destPath).toBe(fileB);
    expect(fs.existsSync(fileA)).toBe(false);
    expect(fs.existsSync(fileB)).toBe(true);

    const del = tools.deleteFile({ path: fileB });
    expect(del.deleted).toBe(true);
    expect(fs.existsSync(fileB)).toBe(false);
  });

  it("creates and restores file checkpoints including removing newly created files", () => {
    const root = makeTempDir("ag-ext-cp-");
    const dataDir = makeTempDir("ag-ext-cp-data-");
    const manager = new CheckpointManager(dataDir, []);

    const existingFile = path.join(root, "app.ts");
    const newFile = path.join(root, "extra.ts");
    fs.writeFileSync(existingFile, "v1\n", "utf8");

    const cp = manager.create({
      workingDir: root,
      paths: ["app.ts", "extra.ts"],
      label: "before refactor"
    });
    expect(cp.files.length).toBe(2);

    fs.writeFileSync(existingFile, "v2 broken\n", "utf8");
    fs.writeFileSync(newFile, "temporary file\n", "utf8");

    const restored = manager.restore(cp.checkpointId);
    expect(restored.restoredCount).toBe(1);
    expect(restored.removedCount).toBe(1);
    expect(fs.readFileSync(existingFile, "utf8")).toBe("v1\n");
    expect(fs.existsSync(newFile)).toBe(false);
  });

  it("starts, reads logs from, and stops a background process", async () => {
    const root = makeTempDir("ag-ext-proc-");
    const pm = new BackgroundProcessManager([]);

    const started = pm.start({
      workingDir: root,
      command: "Write-Output 'BG_READY'; Start-Sleep -Seconds 20",
      name: "test-bg"
    });
    expect(started.status).toBe("running");

    // Wait briefly for stdout to flush
    let logs = "";
    for (let i = 0; i < 20; i++) {
      const res = pm.readLogs({ procId: started.procId, tailLines: 20 });
      logs = res.logs;
      if (logs.includes("BG_READY")) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(logs).toContain("BG_READY");

    const stopped = await pm.stop(started.procId);
    expect(stopped.status).toBe("stopped");
  });
});
