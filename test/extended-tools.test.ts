import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CheckpointManager } from "../src/local/checkpoint-manager.js";
import { archiveManage, computeFileHash } from "../src/local/archive-tools.js";
import { extractCodeOutline, findCodeReferences } from "../src/local/code-nav-tools.js";
import { patchStructuredConfig } from "../src/local/config-patch-tools.js";
import { parseDiagnosticsOutput } from "../src/local/diagnostics-tools.js";
import { gitBranchManage, gitLogHistory, gitStashManage } from "../src/local/git-workflow-tools.js";
import { performHttpRequest } from "../src/local/http-tools.js";
import { listListeningPorts } from "../src/local/network-tools.js";
import {
  analyzeLogFile,
  inspectEnvironmentAndToolchain,
  watchDirectoryChanges
} from "../src/local/ops-tools.js";
import { BackgroundProcessManager } from "../src/local/process-manager.js";
import { htmlToCleanMarkdown } from "../src/local/web-tools.js";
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

  it("parses TypeScript/C#/Kotlin diagnostics, probes local HTTP endpoints, and lists listening ports", async () => {
    const sampleOutput = [
      "src/index.ts(12,5): error TS2339: Property 'foo' does not exist on type 'Bar'.",
      "gui/Main.cs(88,14): warning CS0168: The variable 'ex' is declared but never used",
      "e: file:///D:/app/Main.kt:42:9 Unresolved reference: baz"
    ].join("\n");
    const parsed = parseDiagnosticsOutput(sampleOutput);
    expect(parsed.length).toBe(3);
    expect(parsed[0]).toMatchObject({ file: "src/index.ts", line: 12, column: 5, severity: "error", code: "TS2339" });
    expect(parsed[1]).toMatchObject({ severity: "warning", code: "CS0168" });
    expect(parsed[2]).toMatchObject({ file: "D:/app/Main.kt", line: 42, column: 9, severity: "error" });

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, pong: "hello" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "localhost", () => resolve()));
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const probeUrl = ["http", "://localhost:", String(port), "/ping"].join("");
      const httpRes = await performHttpRequest({ url: probeUrl, method: "GET" });
      expect(httpRes.status).toBe(200);
      expect(httpRes.ok).toBe(true);
      expect(httpRes.body).toContain("hello");

      const portsRes = await listListeningPorts({ port });
      expect(portsRes.count).toBeGreaterThanOrEqual(1);
      expect(portsRes.ports.some((p) => p.port === port)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("extracts code outline, finds symbol references, and manages git log/branch/stash", async () => {
    const root = makeTempDir("ag-ext-nav-");
    const srcDir = path.join(root, "src");
    fs.mkdirSync(srcDir, { recursive: true });

    const serviceFile = path.join(srcDir, "service.ts");
    const callerFile = path.join(srcDir, "caller.ts");
    fs.writeFileSync(
      serviceFile,
      [
        "export interface UserProfile { id: string; }",
        "export class AuthService {",
        "  verifyToken(token: string): boolean {",
        "    return token.length > 0;",
        "  }",
        "}",
        "export function helperFn(x: number) { return x + 1; }"
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      callerFile,
      "import { AuthService } from './service';\nconst svc = new AuthService();\nsvc.verifyToken('abc');\n",
      "utf8"
    );

    const outline = extractCodeOutline({ path: serviceFile }, []);
    expect(outline.symbols.map((s) => s.name)).toEqual(
      expect.arrayContaining(["UserProfile", "AuthService", "verifyToken", "helperFn"])
    );

    const refs = findCodeReferences({ workingDir: root, symbol: "AuthService" }, []);
    expect(refs.totalMatches).toBeGreaterThanOrEqual(3);
    expect(refs.definitionCount).toBeGreaterThanOrEqual(1);
    expect(refs.references[0].isDefinition).toBe(true);

    // Git log / branch / stash
    execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["add", "-A"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial commit"], { cwd: root, stdio: "ignore" });

    const logRes = await gitLogHistory({ workingDir: root, limit: 5, includeStat: true }, []);
    expect(logRes.count).toBe(1);
    expect(logRes.commits[0].subject).toBe("initial commit");

    const brCreate = await gitBranchManage({ workingDir: root, action: "create", name: "feat/demo" }, []);
    expect(brCreate.currentBranch).toBe("feat/demo");

    fs.writeFileSync(path.join(root, "wip.txt"), "draft\n", "utf8");
    const stashPush = await gitStashManage({ workingDir: root, action: "push", message: "wip draft" }, []);
    expect(stashPush.action).toBe("push");
    expect(fs.existsSync(path.join(root, "wip.txt"))).toBe(false);

    const stashList = await gitStashManage({ workingDir: root, action: "list" }, []);
    expect(stashList.entries?.length).toBe(1);

    await gitStashManage({ workingDir: root, action: "pop" }, []);
    expect(fs.existsSync(path.join(root, "wip.txt"))).toBe(true);
  });

  it("converts HTML to clean Markdown, packs/lists/extracts ZIP archives, and hashes files", async () => {
    const html = `
      <html><head><title>Doc Page</title><script>alert(1)</script></head>
      <body><nav>menu</nav><main><h1>Hello</h1><p>Use <code>pnpm test</code> now.</p></main></body></html>
    `;
    const mdRes = htmlToCleanMarkdown(html);
    expect(mdRes.title).toBe("Doc Page");
    expect(mdRes.markdown).toContain("# Hello");
    expect(mdRes.markdown).toContain("`pnpm test`");
    expect(mdRes.markdown).not.toContain("alert(1)");

    const root = makeTempDir("ag-ext-arc-");
    const srcFolder = path.join(root, "pkg");
    fs.mkdirSync(srcFolder, { recursive: true });
    const filePath = path.join(srcFolder, "module.prop");
    fs.writeFileSync(filePath, "id=demo\nversion=1.0\n", "utf8");

    const hashRes = await computeFileHash({ path: filePath, algorithms: ["sha256", "md5"] }, []);
    expect(hashRes.hashes.sha256).toHaveLength(64);
    expect(hashRes.hashes.md5).toHaveLength(32);

    const zipPath = path.join(root, "release.zip");
    const packed = await archiveManage({ action: "pack", archivePath: zipPath, targetPath: srcFolder }, []);
    expect(packed.sizeBytes).toBeGreaterThan(0);

    const listed = await archiveManage({ action: "list", archivePath: zipPath }, []);
    expect(listed.entryCount).toBe(1);
    expect(listed.entries?.[0]).toContain("module.prop");

    const outDir = path.join(root, "unpacked");
    await archiveManage({ action: "extract", archivePath: zipPath, targetPath: outDir }, []);
    expect(fs.readFileSync(path.join(outDir, "module.prop"), "utf8")).toBe("id=demo\nversion=1.0\n");
  });

  it("patches JSON/properties configs, analyzes logs, inspects env safely, and watches file changes", async () => {
    const root = makeTempDir("ag-ext-ops-");

    // 1. json_yaml_patch
    const jsonPath = path.join(root, "package.json");
    fs.writeFileSync(jsonPath, JSON.stringify({ name: "demo", scripts: { test: "vitest" } }, null, 2) + "\n", "utf8");
    patchStructuredConfig({ path: jsonPath, action: "set", keyPath: "scripts.build", valueJson: "\"tsc\"" }, []);
    const got = patchStructuredConfig({ path: jsonPath, action: "get", keyPath: "scripts.build" }, []);
    expect(got.value).toBe("tsc");

    const propPath = path.join(root, "module.prop");
    fs.writeFileSync(propPath, "id=demo\nversionCode=1\n", "utf8");
    patchStructuredConfig({ path: propPath, action: "set", keyPath: "versionCode", valueJson: "2" }, []);
    const gotProp = patchStructuredConfig({ path: propPath, action: "get", keyPath: "versionCode" }, []);
    expect(gotProp.value).toBe("2");

    // 2. log_analyze
    const logPath = path.join(root, "app.log");
    fs.writeFileSync(
      logPath,
      [
        "2026-12-11T10:00:01Z INFO boot",
        "2026-12-11T10:00:02Z ERROR timeout on port 3847",
        "2026-12-11T10:00:03Z WARN retrying",
        "2026-12-11T10:00:04Z ERROR timeout on port 3848"
      ].join("\n"),
      "utf8"
    );
    const analysis = analyzeLogFile({ path: logPath, contextLines: 1 }, []);
    expect(analysis.errorLines).toBe(2);
    expect(analysis.warnLines).toBe(1);
    expect(analysis.topSignatures[0].count).toBe(2);

    // 3. env_inspect (without spawning external toolchain checks for speed)
    const envRes = await inspectEnvironmentAndToolchain({ checkToolchain: false });
    expect(envRes.nodeVersion).toBe(process.version);
    expect(envRes.pathEntries.length).toBeGreaterThan(0);

    // 4. fs_watch_changes
    const watchPromise = watchDirectoryChanges({ workingDir: root, durationSeconds: 2, maxEvents: 10 }, []);
    setTimeout(() => {
      fs.writeFileSync(path.join(root, "watched-new.txt"), "hello\n", "utf8");
    }, 250);
    const watchRes = await watchPromise;
    expect(watchRes.eventCount).toBeGreaterThanOrEqual(1);
    expect(watchRes.events.some((e) => e.path.includes("watched-new.txt"))).toBe(true);
  });
});
