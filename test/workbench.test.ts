import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgyRunner } from "../src/agy/agy-runner.js";
import { TaskManager } from "../src/agy/task-manager.js";
import { loadConfig } from "../src/config.js";
import { GitInspector } from "../src/ide/git-inspector.js";
import { AntigravityIdeLauncher } from "../src/ide/ide-launcher.js";
import { LocalWorkspaceTools } from "../src/local/workspace-tools.js";
import { createHttpApp } from "../src/mcp/http-entry.js";
import { AuditLogger } from "../src/security/audit-log.js";
import { WorkbenchEventBus } from "../src/workbench/event-bus.js";

const mockRunner: AgyRunner = {
  isAvailable: () => true,
  getBinaryPath: () => "mock-agy.exe",
  spawnTask: () => ({ pid: 1234, kill: async () => {} }),
  listModels: async () => [],
  listConversations: async () => ({ conversations: [], rawOutput: "" })
};

describe("Antigravity Visual Companion Workbench", () => {
  const servers: http.Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      s.closeAllConnections?.();
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function setupHarness() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-wb-data-"));
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-wb-work-"));
    tempDirs.push(dataDir, workDir);

    const config = loadConfig({
      baseDir: dataDir,
      loadEnvFile: false,
      env: {
        PORT: "0",
        DATA_DIR: dataDir,
        ALLOWED_ROOTS: workDir,
        MCP_BEARER_TOKEN: "wb-test-bearer-token"
      }
    });

    const localTools = new LocalWorkspaceTools(config.allowedRoots);
    const workbenchBus = new WorkbenchEventBus(workDir);
    const { app, oauthStore } = createHttpApp({
      config,
      runner: mockRunner,
      taskManager: new TaskManager(dataDir, mockRunner, config.allowedRoots),
      ideLauncher: new AntigravityIdeLauncher(config.allowedRoots),
      gitInspector: new GitInspector(config.allowedRoots),
      localTools,
      auditLogger: new AuditLogger(dataDir),
      workbenchBus
    });

    return { dataDir, workDir, config, localTools, workbenchBus, app, oauthStore };
  }

  async function listenLocal(app: ReturnType<typeof createHttpApp>["app"]): Promise<string> {
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    servers.push(server);
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    return `http://localhost:${port}`;
  }

  it("enforces Origin/CSRF gates, serves full raw files up to 512KB, and preserves $ in editFile", async () => {
    const { workDir, localTools, app } = setupHarness();

    // 1. CRLF preservation & literal $-tokens in editFile
    const crlfFile = path.join(workDir, "sample.ts");
    fs.writeFileSync(crlfFile, "const a = 1;\r\nconst b = 2;\r\n", "utf8");
    const editRes = localTools.editFile({
      path: crlfFile,
      target: "const a = 1;\nconst b = 2;",
      replacement: "const price = '$1 $& $$';\nconst b = 20;"
    });
    expect(editRes.replacements).toBe(1);
    expect(fs.readFileSync(crlfFile, "utf8")).toBe("const price = '$1 $& $$';\r\nconst b = 20;\r\n");

    // 2. 600-line file & >512 KB file
    const longFile = path.join(workDir, "long.txt");
    const lines = Array.from({ length: 600 }, (_, i) => `line-${i + 1}`);
    fs.writeFileSync(longFile, lines.join("\n"), "utf8");

    const hugeFile = path.join(workDir, "huge.txt");
    fs.writeFileSync(hugeFile, "x".repeat(600 * 1024), "utf8");

    const baseUrl = await listenLocal(app);

    // 3. Extract CSRF token from /ui
    const uiRes = await fetch(`${baseUrl}/ui`);
    expect(uiRes.status).toBe(200);
    const uiHtml = await uiRes.text();
    expect(uiHtml).toContain("Antigravity Bridge Workbench");
    const tokenMatch = uiHtml.match(/<meta\s+name="wb-token"\s+content="([^"]+)"/i);
    expect(tokenMatch).toBeTruthy();
    const csrfToken = tokenMatch![1];

    // 4. Cross-origin / missing CSRF token / proxied requests must be blocked with 403
    const evilOriginRes = await fetch(`${baseUrl}/api/workbench/terminal`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
        "X-Workbench-Token": csrfToken
      },
      body: JSON.stringify({ dir: workDir, command: "Write-Output BAD" })
    });
    expect(evilOriginRes.status).toBe(403);
    expect(evilOriginRes.headers.get("access-control-allow-origin")).toBeNull();

    const missingTokenRes = await fetch(`${baseUrl}/api/workbench/file`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: crlfFile, content: "pwned" })
    });
    expect(missingTokenRes.status).toBe(403);

    const proxiedRes = await fetch(`${baseUrl}/api/workbench/state`, {
      headers: { "X-Forwarded-For": "203.0.113.42" }
    });
    expect(proxiedRes.status).toBe(403);

    // 5. Valid CSRF token succeeds for workspace switch & file write
    const saveRes = await fetch(`${baseUrl}/api/workbench/file`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workbench-Token": csrfToken
      },
      body: JSON.stringify({ path: crlfFile, content: "// saved ok\r\n" })
    });
    expect(saveRes.status).toBe(200);
    expect(fs.readFileSync(crlfFile, "utf8")).toBe("// saved ok\r\n");

    // 6. Full raw file reads all 600 lines and blocks >512 KB with 413
    const rawOk = await fetch(`${baseUrl}/api/workbench/file-raw?path=${encodeURIComponent(longFile)}`);
    expect(rawOk.status).toBe(200);
    const rawOkJson = (await rawOk.json()) as { content: string; totalLines: number };
    expect(rawOkJson.totalLines).toBe(600);
    expect(rawOkJson.content).toContain("line-600");

    const rawTooBig = await fetch(`${baseUrl}/api/workbench/file-raw?path=${encodeURIComponent(hugeFile)}`);
    expect(rawTooBig.status).toBe(413);
    const hugeJson = (await rawTooBig.json()) as { tooLarge: boolean };
    expect(hugeJson.tooLarge).toBe(true);
  });

  it("tracks MCP isError tool failures accurately, supports OAuth revocation, and handles CJK Git stage/revert", async () => {
    const { dataDir, workDir, app, oauthStore } = setupHarness();
    const baseUrl = await listenLocal(app);

    // 1. Trigger an MCP tool call returning isError: true
    const errCallRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer wb-test-bearer-token"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "fs_read_file",
          arguments: { path: path.join(workDir, "does-not-exist.ts") }
        }
      })
    });
    expect(errCallRes.status).toBe(200);

    // Wait a tick for response close cleanup
    await new Promise((r) => setTimeout(r, 30));

    const stateRes = await fetch(`${baseUrl}/api/workbench/state`);
    const stateJson = (await stateRes.json()) as {
      csrfToken: string;
      events: Array<{ tool: string; status: string; error?: string }>;
    };
    const errEvent = stateJson.events.find((e) => e.tool === "fs_read_file");
    expect(errEvent).toBeTruthy();
    expect(errEvent!.status).toBe("error");
    expect(errEvent!.error).toBeTruthy();

    // Ensure workbench calls are NOT logged into http.log while /mcp IS logged
    const httpLog = fs.readFileSync(path.join(dataDir, "http.log"), "utf8");
    expect(httpLog).toContain('"/mcp"');
    expect(httpLog).not.toContain('"/api/workbench/state"');

    // 2. OAuth summary + revoke flow
    const { client } = oauthStore.registerClient({
      clientName: "Gemini Workbench Test",
      redirectUris: ["https://oauth-redirect.googleusercontent.com/r/wb"]
    });
    oauthStore.issueTokenPair({ clientId: client.clientId, scopes: ["mcp:tools"] });

    const oauthRes = await fetch(`${baseUrl}/api/workbench/oauth`);
    expect(oauthRes.status).toBe(200);
    const oauthJson = (await oauthRes.json()) as {
      oauth: {
        clients: Array<{ clientId: string }>;
        accessTokens: Array<{ tokenId: string; neverExpires?: boolean }>;
        refreshTokens: Array<{ tokenId: string; neverExpires?: boolean }>;
      };
    };
    expect(oauthJson.oauth.clients.length).toBe(1);
    expect(oauthJson.oauth.accessTokens.length).toBe(1);
    expect(oauthJson.oauth.accessTokens[0].neverExpires).toBe(true);
    expect(oauthJson.oauth.refreshTokens[0].neverExpires).toBe(true);

    const revokeRes = await fetch(`${baseUrl}/api/workbench/oauth/revoke`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workbench-Token": stateJson.csrfToken
      },
      body: JSON.stringify({ tokenId: oauthJson.oauth.accessTokens[0].tokenId })
    });
    expect(revokeRes.status).toBe(200);
    expect(((await revokeRes.json()) as { revoked: boolean }).revoked).toBe(true);
    expect(oauthStore.getSummary().accessTokens.length).toBe(0);

    const revokeAllRes = await fetch(`${baseUrl}/api/workbench/oauth/revoke-all`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workbench-Token": stateJson.csrfToken
      },
      body: JSON.stringify({})
    });
    expect(revokeAllRes.status).toBe(200);
    expect(((await revokeAllRes.json()) as { revokedCount: number }).revokedCount).toBe(1);
    expect(oauthStore.getSummary().refreshTokens.length).toBe(0);

    // 2b. Workspace persistence across WorkbenchEventBus reload
    const subDir = path.join(workDir, "sub-repo");
    fs.mkdirSync(subDir, { recursive: true });
    const busWithPersist = new WorkbenchEventBus(workDir, dataDir);
    busWithPersist.setWorkspace(subDir);
    const reloadedBus = new WorkbenchEventBus(workDir, dataDir);
    expect(reloadedBus.getCurrentWorkspace().toLowerCase()).toBe(subDir.toLowerCase());

    // 3. CJK filename Git status, diff, stage, stage-all, commit, and staged-new revert
    execFileSync("git", ["init"], { cwd: workDir, stdio: "ignore" });
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: workDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: workDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: workDir, stdio: "ignore" });
    const trackedCjk = path.join(workDir, "中文文件.txt");
    fs.writeFileSync(trackedCjk, "第一行\n", "utf8");
    execFileSync("git", ["add", "--", "中文文件.txt"], { cwd: workDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: workDir, stdio: "ignore" });

    // Modify tracked CJK file & create staged new CJK file
    fs.writeFileSync(trackedCjk, "第一行\n第二行\n", "utf8");
    const newCjk = path.join(workDir, "新增文档.txt");
    fs.writeFileSync(newCjk, "新内容\n", "utf8");

    const gitListRes = await fetch(`${baseUrl}/api/workbench/git?dir=${encodeURIComponent(workDir)}`);
    expect(gitListRes.status).toBe(200);
    const gitList = (await gitListRes.json()) as {
      isGitRepo: boolean;
      files: Array<{ path: string }>;
    };
    expect(gitList.isGitRepo).toBe(true);
    expect(gitList.files.some((f) => f.path === "中文文件.txt")).toBe(true);

    const stageNewRes = await fetch(`${baseUrl}/api/workbench/git/stage`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workbench-Token": stateJson.csrfToken
      },
      body: JSON.stringify({ dir: workDir, file: "新增文档.txt", unstage: false })
    });
    expect(stageNewRes.status).toBe(200);

    // Revert staged new file cleanly unstages it instead of throwing on git checkout
    const revertNewRes = await fetch(`${baseUrl}/api/workbench/git/revert`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workbench-Token": stateJson.csrfToken
      },
      body: JSON.stringify({ dir: workDir, file: "新增文档.txt", untracked: false })
    });
    expect(revertNewRes.status).toBe(200);

    // Revert modified tracked CJK file restores original content
    const revertTrackedRes = await fetch(`${baseUrl}/api/workbench/git/revert`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workbench-Token": stateJson.csrfToken
      },
      body: JSON.stringify({ dir: workDir, file: "中文文件.txt", untracked: false })
    });
    expect(revertTrackedRes.status).toBe(200);
    expect(fs.readFileSync(trackedCjk, "utf8")).toBe("第一行\n");

    // Stage-all + commit flow
    fs.writeFileSync(trackedCjk, "已提交更新\n", "utf8");
    const stageAllRes = await fetch(`${baseUrl}/api/workbench/git/stage-all`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workbench-Token": stateJson.csrfToken
      },
      body: JSON.stringify({ dir: workDir })
    });
    expect(stageAllRes.status).toBe(200);

    const commitRes = await fetch(`${baseUrl}/api/workbench/git/commit`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workbench-Token": stateJson.csrfToken
      },
      body: JSON.stringify({ dir: workDir, message: "test commit" })
    });
    expect(commitRes.status).toBe(200);
  });

  it("enforces read-only safety mode on write tools, exposes audit summary, and stops all background processes", async () => {
    const { config, workDir, app } = setupHarness();
    const baseUrl = await listenLocal(app);

    const stateRes = await fetch(`${baseUrl}/api/workbench/state`);
    const stateJson = (await stateRes.json()) as { csrfToken: string; readOnlyMode: boolean };
    expect(stateJson.readOnlyMode).toBe(false);

    // Enable read-only mode
    const roOnRes = await fetch(`${baseUrl}/api/workbench/read-only`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workbench-Token": stateJson.csrfToken
      },
      body: JSON.stringify({ enabled: true })
    });
    expect(roOnRes.status).toBe(200);
    expect(((await roOnRes.json()) as { readOnlyMode: boolean }).readOnlyMode).toBe(true);

    // Write tool should be blocked while read-only mode is active
    const blockedWriteRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${config.secrets.bearerToken}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "fs_write_file",
          arguments: { path: path.join(workDir, "blocked.txt"), content: "nope" }
        }
      })
    });
    expect(blockedWriteRes.status).toBe(200);
    const blockedJson = (await blockedWriteRes.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    expect(blockedJson.result?.isError).toBe(true);
    expect(blockedJson.result?.content?.[0]?.text ?? "").toContain("Read-only safety mode");
    expect(fs.existsSync(path.join(workDir, "blocked.txt"))).toBe(false);

    // Read-only tool should still succeed
    const allowedListRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${config.secrets.bearerToken}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "fs_list_dir",
          arguments: { dir: workDir }
        }
      })
    });
    expect(allowedListRes.status).toBe(200);
    const allowedJson = (await allowedListRes.json()) as { result?: { isError?: boolean } };
    expect(allowedJson.result?.isError).not.toBe(true);

    // Audit summary should report both the blocked write and the successful read
    const auditRes = await fetch(`${baseUrl}/api/workbench/audit`);
    expect(auditRes.status).toBe(200);
    const auditJson = (await auditRes.json()) as {
      totalCalls: number;
      successCount: number;
      errorCount: number;
      byTool: Array<{ tool: string; total: number; error: number }>;
    };
    expect(auditJson.totalCalls).toBeGreaterThanOrEqual(2);
    expect(auditJson.errorCount).toBeGreaterThanOrEqual(1);
    expect(auditJson.byTool.some((t) => t.tool === "fs_write_file" && t.error >= 1)).toBe(true);

    // Stop-all processes endpoint works cleanly even with zero running processes
    const stopAllRes = await fetch(`${baseUrl}/api/workbench/processes/stop-all`, {
      method: "POST",
      headers: { "X-Workbench-Token": stateJson.csrfToken }
    });
    expect(stopAllRes.status).toBe(200);
    expect(((await stopAllRes.json()) as { ok: boolean; stoppedCount: number }).ok).toBe(true);
  });

  it("supports live task plan, persistent project memory, and turn-level auto-checkpoint rollback", async () => {
    const { config, workDir, app } = setupHarness();
    const baseUrl = await listenLocal(app);

    const stateRes = await fetch(`${baseUrl}/api/workbench/state`);
    const stateJson = (await stateRes.json()) as { csrfToken: string };
    const authHeaders = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${config.secrets.bearerToken}`
    };

    // 1. Live task plan set & step update
    const planSetRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "plan_set",
          arguments: {
            title: "Agent Refactor",
            working_dir: workDir,
            steps: [
              { id: "s1", title: "Inspect files", status: "in_progress" },
              { id: "s2", title: "Apply patch", status: "pending" }
            ]
          }
        }
      })
    });
    expect(planSetRes.status).toBe(200);

    const planUpdateRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: {
          name: "plan_update_step",
          arguments: { step_id: "s1", status: "done", note: "All clear" }
        }
      })
    });
    expect(planUpdateRes.status).toBe(200);

    const stateAfterPlan = (await (await fetch(`${baseUrl}/api/workbench/state`)).json()) as {
      plan?: { title: string; steps: Array<{ id: string; status: string; note?: string }> } | null;
    };
    expect(stateAfterPlan.plan?.title).toBe("Agent Refactor");
    expect(stateAfterPlan.plan?.steps[0]).toMatchObject({ id: "s1", status: "done", note: "All clear" });

    // 2. Persistent project memory & rules via MCP and Workbench API
    const memWriteRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 23,
        method: "tools/call",
        params: {
          name: "memory_write",
          arguments: {
            working_dir: workDir,
            target: "rules",
            content: "Always use pnpm and pure black AMOLED UI."
          }
        }
      })
    });
    expect(memWriteRes.status).toBe(200);

    const memApiRes = await fetch(`${baseUrl}/api/workbench/memory?dir=${encodeURIComponent(workDir)}`);
    expect(memApiRes.status).toBe(200);
    const memSnap = (await memApiRes.json()) as { rules: string; rulesExists: boolean };
    expect(memSnap.rulesExists).toBe(true);
    expect(memSnap.rules).toContain("AMOLED");

    // 3. Turn-level auto-checkpoint silently backs up pre-turn state & restores cleanly
    const existingFile = path.join(workDir, "keep.txt");
    const newFile = path.join(workDir, "created-in-turn.txt");
    fs.writeFileSync(existingFile, "original-content\n", "utf8");

    await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 24,
        method: "tools/call",
        params: {
          name: "fs_write_file",
          arguments: { path: existingFile, content: "mutated-v1\n" }
        }
      })
    });
    await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 25,
        method: "tools/call",
        params: {
          name: "fs_write_file",
          arguments: { path: existingFile, content: "mutated-v2\n" }
        }
      })
    });
    await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 26,
        method: "tools/call",
        params: {
          name: "fs_write_file",
          arguments: { path: newFile, content: "brand-new\n" }
        }
      })
    });

    const stateAfterEdits = (await (await fetch(`${baseUrl}/api/workbench/state`)).json()) as {
      events: Array<{ tool: string; turnCheckpointId?: string }>;
    };
    const turnCpId = stateAfterEdits.events.find((e) => e.turnCheckpointId)?.turnCheckpointId;
    expect(turnCpId).toBeTruthy();

    const restoreRes = await fetch(
      `${baseUrl}/api/workbench/checkpoints/${encodeURIComponent(turnCpId!)}/restore`,
      {
        method: "POST",
        headers: { "X-Workbench-Token": stateJson.csrfToken }
      }
    );
    expect(restoreRes.status).toBe(200);
    expect(fs.readFileSync(existingFile, "utf8")).toBe("original-content\n");
    expect(fs.existsSync(newFile)).toBe(false);

    // Clear plan
    const clearPlanRes = await fetch(`${baseUrl}/api/workbench/plan/clear`, {
      method: "POST",
      headers: { "X-Workbench-Token": stateJson.csrfToken }
    });
    expect(clearPlanRes.status).toBe(200);

    // Tools catalog endpoint lists all 55 registered tools with usage stats
    const toolsRes = await fetch(`${baseUrl}/api/workbench/tools`);
    expect(toolsRes.status).toBe(200);
    const toolsJson = (await toolsRes.json()) as {
      total: number;
      tools: Array<{ name: string; category: string; readOnly: boolean; calls: number }>;
    };
    expect(toolsJson.total).toBe(63);
    expect(toolsJson.tools.some((t) => t.name === "plan_set" && t.calls >= 1)).toBe(true);
  });
});
