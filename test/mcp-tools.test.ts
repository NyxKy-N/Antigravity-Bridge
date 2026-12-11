import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgyRunner } from "../src/agy/agy-runner.js";
import { TaskManager } from "../src/agy/task-manager.js";
import { loadConfig } from "../src/config.js";
import { GitInspector } from "../src/ide/git-inspector.js";
import { AntigravityIdeLauncher } from "../src/ide/ide-launcher.js";
import { LocalWorkspaceTools } from "../src/local/workspace-tools.js";
import { createHttpApp } from "../src/mcp/http-entry.js";
import { AuditLogger } from "../src/security/audit-log.js";

describe("MCP 8-tool suite integration", () => {
  const dirs: string[] = [];
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("registers all 8 tools and executes mocked + git_inspect workflows via MCP Client", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-tools-data-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-tools-repo-"));
    dirs.push(dataDir, repoDir);

    // Initialize a real git repo for git_inspect
    execFileSync("git", ["init"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "hello.txt"), "initial\n", "utf8");
    execFileSync("git", ["add", "hello.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "hello.txt"), "modified\n", "utf8");

    const config = loadConfig({
      baseDir: dataDir,
      loadEnvFile: false,
      env: {
        PORT: "0",
        HOST: "127.0.0.1",
        DATA_DIR: dataDir,
        MCP_BEARER_TOKEN: "tools-test-token"
      }
    });

    const runner: AgyRunner = {
      isAvailable: () => true,
      getBinaryPath: () => "agy.exe",
      listModels: async () => [
        { id: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)" }
      ],
      listConversations: async () => ({
        conversations: [
          {
            id: "373d7215-f93a-4f31-bc8e-293d6e6b1fb7",
            size: "100 KB",
            modified: "2026-12-02 18:00",
            status: "idle",
            title: "Sample convo"
          }
        ],
        rawOutput: "sample"
      }),
      spawnTask(opts) {
        setTimeout(() => {
          opts.onEvent({
            type: "init",
            conversationId: "conv-tools-1",
            model: opts.model || "gemini-4-neon-high",
            raw: {}
          });
          opts.onEvent({
            type: "result",
            conversationId: "conv-tools-1",
            status: "SUCCESS",
            response: "Completed task",
            raw: {}
          });
          opts.onExit(0, null);
        }, 15);
        return { pid: 1001, kill: async () => {} };
      }
    };

    const ideLauncher = new AntigravityIdeLauncher([]);
    vi.spyOn(ideLauncher, "open").mockResolvedValue({
      ok: true,
      message: `Opened ${repoDir} in Antigravity IDE.`
    });

    const taskManager = new TaskManager(dataDir, runner, [], ideLauncher);
    const gitInspector = new GitInspector([]);
    const localTools = new LocalWorkspaceTools([]);
    const auditLogger = new AuditLogger(dataDir);

    const { app } = createHttpApp({
      config,
      runner,
      taskManager,
      ideLauncher,
      gitInspector,
      localTools,
      auditLogger
    });

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    servers.push(server);
    const port = (server.address() as { port: number }).port;

    const client = new Client({ name: "vitest-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/mcp`),
      {
        requestInit: {
          headers: {
            Authorization: "Bearer tools-test-token"
          }
        }
      }
    );

    await client.connect(transport);

    const toolsList = await client.listTools();
    const names = toolsList.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "adb_devices",
      "adb_dumpsys",
      "adb_install",
      "adb_logcat",
      "adb_push_pull",
      "adb_screencap",
      "adb_shell",
      "adb_tap_swipe",
      "adb_ui_dump",
      "apk_inspect",
      "archive_extract",
      "browser_interact",
      "browser_screenshot",
      "cancel_task",
      "checkpoint_create",
      "checkpoint_restore",
      "clipboard_read",
      "clipboard_write",
      "code_find_references",
      "code_format",
      "code_outline",
      "db_query",
      "desktop_input",
      "desktop_list_windows",
      "desktop_screenshot",
      "dex_search",
      "env_inspect",
      "file_hash",
      "fs_delete_file",
      "fs_edit_file",
      "fs_find_files",
      "fs_list_dir",
      "fs_move_file",
      "fs_multi_edit",
      "fs_read_file",
      "fs_search",
      "fs_watch_changes",
      "fs_write_file",
      "get_task_status",
      "git_branch",
      "git_commit",
      "git_inspect",
      "git_log",
      "git_revert",
      "git_stash",
      "http_request",
      "image_inspect_resize",
      "jadx_decompile",
      "json_yaml_patch",
      "list_conversations",
      "list_models",
      "list_tasks",
      "log_analyze",
      "memory_read",
      "memory_write",
      "net_list_ports",
      "open_in_antigravity_ide",
      "pkg_audit_outdated",
      "plan_set",
      "plan_update_step",
      "proc_read_logs",
      "proc_start",
      "proc_stop",
      "project_diagnostics",
      "report_thought",
      "run_coding_task",
      "run_shell_command",
      "sys_hardware_info",
      "sys_kill_port",
      "sys_list_processes",
      "web_fetch_markdown"
    ]);

    const byName = new Map(toolsList.tools.map((t) => [t.name, t]));
    expect(byName.get("fs_read_file")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("git_inspect")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("run_shell_command")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("run_shell_command")?.annotations?.destructiveHint).toBe(false);

    // Test direct local workspace tools (100% Gemini quota workflow)
    const newFile = path.join(repoDir, "src", "demo.ts");
    const writeRes = await client.callTool({
      name: "fs_write_file",
      arguments: {
        path: newFile,
        content: "export const greeting = 'hello';\nexport const version = 1;\n"
      }
    });
    expect(JSON.stringify(writeRes)).toContain("bytesWritten");

    const listRes = await client.callTool({
      name: "fs_list_dir",
      arguments: { dir: repoDir, max_depth: 3 }
    });
    expect(JSON.stringify(listRes)).toContain("demo.ts");

    const searchRes = await client.callTool({
      name: "fs_search",
      arguments: { working_dir: repoDir, query: "greeting", file_glob: "*.ts" }
    });
    expect(JSON.stringify(searchRes)).toContain("demo.ts");

    const editRes = await client.callTool({
      name: "fs_edit_file",
      arguments: {
        path: newFile,
        target: "export const version = 1;",
        replacement: "export const version = 2;"
      }
    });
    expect(JSON.stringify(editRes)).toContain("replacements");

    const readRes = await client.callTool({
      name: "fs_read_file",
      arguments: { path: newFile, start_line: 1, end_line: 10 }
    });
    expect(JSON.stringify(readRes)).toContain("export const version = 2;");

    const shellRes = await client.callTool({
      name: "run_shell_command",
      arguments: { working_dir: repoDir, command: "Write-Output 'SHELL_OK'" }
    });
    expect(JSON.stringify(shellRes)).toContain("SHELL_OK");

    const modelsRes = await client.callTool({ name: "list_models", arguments: {} });
    expect(JSON.stringify(modelsRes)).toContain("gemini-4-neon-high");

    const convRes = await client.callTool({
      name: "list_conversations",
      arguments: { limit: 5, sort: "age" }
    });
    expect(JSON.stringify(convRes)).toContain("373d7215-f93a-4f31-bc8e-293d6e6b1fb7");

    const gitRes = await client.callTool({
      name: "git_inspect",
      arguments: { working_dir: repoDir }
    });
    expect(JSON.stringify(gitRes)).toContain("hello.txt");
    expect(JSON.stringify(gitRes)).toContain("+modified");

    const ideRes = await client.callTool({
      name: "open_in_antigravity_ide",
      arguments: { path: repoDir }
    });
    expect(JSON.stringify(ideRes)).toContain("Opened");

    const runRes = await client.callTool({
      name: "run_coding_task",
      arguments: {
        prompt: "Update hello.txt",
        working_dir: repoDir,
        wait_seconds: 5
      }
    });
    expect(JSON.stringify(runRes)).toContain("Completed task");

    const tasksRes = await client.callTool({
      name: "list_tasks",
      arguments: { limit: 10 }
    });
    expect(JSON.stringify(tasksRes)).toContain("conv-tools-1");

    // Verify audit log recorded entries
    const auditLines = fs
      .readFileSync(path.join(dataDir, "audit.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/);
    expect(auditLines.length).toBeGreaterThanOrEqual(6);

    await client.close();
  });
});
