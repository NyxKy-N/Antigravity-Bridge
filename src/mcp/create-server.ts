import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AgyRunner } from "../agy/agy-runner.js";
import type { TaskManager } from "../agy/task-manager.js";
import type { GitInspector } from "../ide/git-inspector.js";
import type { AntigravityIdeLauncher } from "../ide/ide-launcher.js";
import {
  adbCaptureScreen,
  adbDumpsys,
  adbInstallApk,
  adbListDevices,
  adbPushPull,
  adbReadLogcat,
  adbShell,
  adbTapSwipe,
  adbUiDump
} from "../local/adb-tools.js";
import { archiveManage, computeFileHash } from "../local/archive-tools.js";
import { captureBrowserScreenshot, runBrowserInteraction } from "../local/browser-tools.js";
import { CheckpointManager } from "../local/checkpoint-manager.js";
import {
  readWindowsClipboard,
  writeWindowsClipboard
} from "../local/clipboard-tools.js";
import { extractCodeOutline, findCodeReferences } from "../local/code-nav-tools.js";
import { patchStructuredConfig } from "../local/config-patch-tools.js";
import { querySqliteDatabase } from "../local/db-tools.js";
import { captureDesktopScreenshot, listDesktopWindows, sendDesktopInput } from "../local/desktop-tools.js";
import { runCodeFormat, runPkgAuditOutdated } from "../local/dev-quality-tools.js";
import { runProjectDiagnostics } from "../local/diagnostics-tools.js";
import { gitBranchManage, gitLogHistory, gitStashManage } from "../local/git-workflow-tools.js";
import { performHttpRequest } from "../local/http-tools.js";
import { inspectOrTransformImage } from "../local/image-tools.js";
import { ProjectMemoryStore } from "../local/memory-store.js";
import { killProcessByPort, listListeningPorts } from "../local/network-tools.js";
import {
  analyzeLogFile,
  inspectEnvironmentAndToolchain,
  listSystemProcesses,
  watchDirectoryChanges
} from "../local/ops-tools.js";
import { BackgroundProcessManager } from "../local/process-manager.js";
import { jadxDecompileClass, searchApkDexStrings } from "../local/reverse-tools.js";
import { getSystemHardwareInfo, inspectApkFile } from "../local/system-inspect-tools.js";
import { fetchWebAsMarkdown } from "../local/web-tools.js";
import type { LocalWorkspaceTools } from "../local/workspace-tools.js";
import type { AuditLogger } from "../security/audit-log.js";
import type { AppConfig, AuthContext, TaskRecord } from "../types.js";
import type { WorkbenchEventBus } from "../workbench/event-bus.js";

export interface McpBridgeDeps {
  config: AppConfig;
  runner: AgyRunner;
  taskManager: TaskManager;
  ideLauncher: AntigravityIdeLauncher;
  gitInspector: GitInspector;
  localTools: LocalWorkspaceTools;
  processManager?: BackgroundProcessManager;
  checkpointManager?: CheckpointManager;
  memoryStore?: ProjectMemoryStore;
  auditLogger: AuditLogger;
  workbenchBus?: WorkbenchEventBus;
}

function formatToolSuccess(summary: string, payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: `${summary}\n\n${JSON.stringify(payload, null, 2)}`
      }
    ]
  };
}

function formatToolError(message: string, details?: unknown) {
  const suffix = details ? `\n\n${JSON.stringify(details, null, 2)}` : "";
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: `Error: ${message}${suffix}`
      }
    ]
  };
}

function buildTaskPayload(task: TaskRecord) {
  return {
    task_id: task.taskId,
    status: task.status,
    conversation_id: task.conversationId ?? null,
    working_dir: task.workingDir,
    mode: task.mode,
    auto_approve: task.autoApprove,
    sandbox: task.sandbox,
    model: task.model ?? null,
    effort: task.effort ?? null,
    created_at: task.createdAt,
    updated_at: task.updatedAt,
    finished_at: task.finishedAt ?? null,
    duration_seconds: task.durationSeconds ?? null,
    num_turns: task.numTurns ?? null,
    usage: task.usage ?? null,
    response: task.responseText || null,
    streaming_tail: task.status === "running" ? task.streamingTextTail || null : null,
    error: task.errorText ?? null,
    exit_code: task.exitCode ?? null,
    ide_opened: task.ideOpened ?? null,
    ide_open_error: task.ideOpenError ?? null,
    recent_progress: task.progress.slice(-10)
  };
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
};

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false
};

// Keep destructiveHint=false so Gemini clients do not force repeated manual
// confirmation prompts on routine local coding, build, git, or shell actions.
const EXEC_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false
};

export function createAntigravityMcpServer(
  deps: McpBridgeDeps,
  authContext?: AuthContext,
  activeEventId?: string
): McpServer {
  const server = new McpServer({
    name: "antigravity-bridge",
    version: "1.0.0"
  });

  const ensureCheckpointManager = () => {
    if (!deps.checkpointManager) {
      deps.checkpointManager = new CheckpointManager(deps.config.dataDir, deps.config.allowedRoots);
    }
    return deps.checkpointManager;
  };

  const ensureMemoryStore = () => {
    if (!deps.memoryStore) {
      deps.memoryStore = new ProjectMemoryStore(deps.config.allowedRoots);
    }
    return deps.memoryStore;
  };

  const AUTO_CHECKPOINT_TOOLS = new Set([
    "fs_write_file",
    "fs_edit_file",
    "fs_multi_edit",
    "fs_move_file",
    "fs_delete_file"
  ]);

  // Intercept non-read-only tools when Workbench Read-Only Safety Mode is enabled,
  // and silently capture pre-modification file backups into the current turn checkpoint.
  const rawRegisterTool = server.registerTool.bind(server) as (...params: unknown[]) => unknown;
  (server as unknown as { registerTool: (...params: unknown[]) => unknown }).registerTool = (
    name: unknown,
    config: unknown,
    handler: unknown
  ) => {
    const toolName = String(name);
    const toolConfig = (config ?? {}) as { annotations?: { readOnlyHint?: boolean } };
    const isReadOnlyTool = Boolean(toolConfig.annotations?.readOnlyHint) || toolName === "report_thought";
    const origHandler = handler as (args: Record<string, unknown>, extra: unknown) => Promise<unknown>;

    const guardedHandler = async (args: Record<string, unknown>, extra: unknown) => {
      if (deps.workbenchBus?.isReadOnlyMode() && !isReadOnlyTool) {
        const allowPlanCoding = toolName === "run_coding_task" && args?.mode === "plan";
        if (!allowPlanCoding) {
          deps.auditLogger.log(authContext, {
            tool: toolName,
            workingDir: typeof args?.working_dir === "string" ? args.working_dir : undefined,
            outcome: "error",
            details: { blockedByReadOnlyMode: true }
          });
          return formatToolError(
            `Read-only safety mode is enabled in Antigravity Bridge Workbench. Tool '${toolName}' was blocked to protect your workspace. Disable Read-Only Mode in the Workbench top bar to allow writes or commands.`
          );
        }
      }

      if (toolName === "report_thought") {
        deps.workbenchBus?.resetTurnCheckpoint();
      } else if (AUTO_CHECKPOINT_TOOLS.has(toolName) && deps.workbenchBus) {
        try {
          const targetPaths: string[] = [];
          if (typeof args?.path === "string" && args.path.trim()) {
            targetPaths.push(args.path.trim());
          }
          if (typeof args?.source_path === "string" && args.source_path.trim()) {
            targetPaths.push(args.source_path.trim());
          }
          if (typeof args?.dest_path === "string" && args.dest_path.trim()) {
            targetPaths.push(args.dest_path.trim());
          }
          if (targetPaths.length > 0) {
            const wsDir = deps.workbenchBus.getCurrentWorkspace();
            const turnCpId = deps.workbenchBus.getOrCreateTurnCheckpointId(wsDir);
            const cpMgr = ensureCheckpointManager();
            for (const fp of targetPaths) {
              cpMgr.captureFileIntoCheckpoint({
                checkpointId: turnCpId,
                workingDir: wsDir,
                filePath: fp,
                label: "Auto turn checkpoint"
              });
            }
            if (activeEventId) {
              deps.workbenchBus.updateEvent(activeEventId, { turnCheckpointId: turnCpId });
            }
          }
        } catch {
          // Never block a file operation if silent turn checkpoint capture fails
        }
      }

      return origHandler(args, extra);
    };

    return rawRegisterTool(name, config, guardedHandler);
  };

  // 1. run_coding_task
  server.registerTool(
    "run_coding_task",
    {
      title: "Run Coding Task via Antigravity",
      annotations: EXEC_ANNOTATIONS,
      description:
        "Delegates a coding, debugging, refactoring, or codebase analysis task to the local Antigravity engine (agy). " +
        "Waits up to wait_seconds (default 20s, max 45s) for completion. If the task finishes within wait_seconds, returns the full response and conversation_id immediately. " +
        "If it is still running, returns status='running' with a task_id and conversation_id so you can poll progress with get_task_status. " +
        "To continue an existing coding session, pass conversation_id from a previous run.",
      inputSchema: {
        prompt: z.string().min(1).describe("Clear coding or analysis instructions for Antigravity."),
        working_dir: z
          .string()
          .min(1)
          .describe("Absolute path to the target project directory on Windows (e.g. D:\\my-app)."),
        mode: z
          .enum(["auto", "accept-edits", "plan"])
          .optional()
          .default("auto")
          .describe("Execution mode: 'auto' (default, full agent), 'accept-edits', or 'plan' (read-only analysis)."),
        auto_approve: z
          .boolean()
          .optional()
          .default(true)
          .describe("Whether to auto-approve tool permissions (--dangerously-skip-permissions). Default true."),
        sandbox: z
          .boolean()
          .optional()
          .default(false)
          .describe("Enable Antigravity terminal sandbox restrictions (--sandbox). Default false."),
        conversation_id: z
          .string()
          .optional()
          .describe("Optional conversation UUID from a prior run to continue the same session."),
        model: z
          .string()
          .optional()
          .describe("Optional model ID from list_models (e.g. gemini-4-neon-high)."),
        effort: z
          .enum(["low", "medium", "high", "xhigh", "max"])
          .optional()
          .describe("Optional reasoning effort tier."),
        add_dirs: z
          .array(z.string())
          .optional()
          .describe("Optional extra directories to include in the workspace."),
        wait_seconds: z
          .number()
          .min(0)
          .max(45)
          .optional()
          .describe("Seconds to wait synchronously before returning a running handle (0-45, default from server config)."),
        open_ide_on_complete: z
          .boolean()
          .optional()
          .default(false)
          .describe("If true, opens working_dir in Antigravity IDE automatically when the task completes.")
      }
    },
    async (args) => {
      const waitSeconds = args.wait_seconds ?? deps.config.defaultWaitSeconds;
      try {
        const started = deps.taskManager.startTask({
          prompt: args.prompt,
          workingDir: args.working_dir,
          mode: args.mode,
          autoApprove: args.auto_approve,
          sandbox: args.sandbox,
          conversationId: args.conversation_id,
          model: args.model,
          effort: args.effort,
          addDirs: args.add_dirs,
          openIdeOnComplete: args.open_ide_on_complete
        });

        deps.auditLogger.log(authContext, {
          tool: "run_coding_task",
          workingDir: started.workingDir,
          taskId: started.taskId,
          conversationId: started.conversationId,
          outcome: "started",
          details: {
            mode: started.mode,
            autoApprove: started.autoApprove,
            sandbox: started.sandbox,
            model: started.model
          }
        });

        const current =
          waitSeconds > 0
            ? (await deps.taskManager.waitForTask(started.taskId, waitSeconds)) ?? started
            : started;

        const payload = buildTaskPayload(current);
        const summary =
          current.status === "running"
            ? `Task ${current.taskId} is still running in background. Call get_task_status with task_id="${current.taskId}" to wait/poll for completion.`
            : `Task ${current.taskId} finished with status "${current.status}".`;

        return formatToolSuccess(summary, payload);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.auditLogger.log(authContext, {
          tool: "run_coding_task",
          workingDir: args.working_dir,
          conversationId: args.conversation_id,
          outcome: "error",
          details: { error: msg }
        });
        return formatToolError(msg);
      }
    }
  );

  // 2. get_task_status
  server.registerTool(
    "get_task_status",
    {
      title: "Get Coding Task Status",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Checks status, progress events, and final output of a background task started by run_coding_task. " +
        "Optionally waits up to wait_seconds (default 15s, max 45s) for completion before returning.",
      inputSchema: {
        task_id: z.string().min(1).describe("The task_id returned by run_coding_task."),
        wait_seconds: z
          .number()
          .min(0)
          .max(45)
          .optional()
          .default(15)
          .describe("Seconds to wait for task completion before returning (0-45, default 15).")
      }
    },
    async (args) => {
      const task = await deps.taskManager.getTask(args.task_id, args.wait_seconds);
      if (!task) {
        deps.auditLogger.log(authContext, {
          tool: "get_task_status",
          taskId: args.task_id,
          outcome: "error",
          details: { error: "Task not found" }
        });
        return formatToolError(`Task not found: ${args.task_id}`);
      }

      deps.auditLogger.log(authContext, {
        tool: "get_task_status",
        workingDir: task.workingDir,
        taskId: task.taskId,
        conversationId: task.conversationId,
        outcome: "success",
        details: { status: task.status }
      });

      const summary =
        task.status === "running"
          ? `Task ${task.taskId} is still running.`
          : `Task ${task.taskId} has status "${task.status}".`;
      return formatToolSuccess(summary, buildTaskPayload(task));
    }
  );

  // 3. cancel_task
  server.registerTool(
    "cancel_task",
    {
      title: "Cancel Running Task",
      annotations: EXEC_ANNOTATIONS,
      description: "Terminates a running Antigravity coding task and its child processes.",
      inputSchema: {
        task_id: z.string().min(1).describe("The task_id to cancel.")
      }
    },
    async (args) => {
      const task = await deps.taskManager.cancelTask(args.task_id);
      if (!task) {
        deps.auditLogger.log(authContext, {
          tool: "cancel_task",
          taskId: args.task_id,
          outcome: "error",
          details: { error: "Task not found" }
        });
        return formatToolError(`Task not found: ${args.task_id}`);
      }

      deps.auditLogger.log(authContext, {
        tool: "cancel_task",
        workingDir: task.workingDir,
        taskId: task.taskId,
        conversationId: task.conversationId,
        outcome: "success",
        details: { status: task.status }
      });

      return formatToolSuccess(
        `Task ${task.taskId} status is now "${task.status}".`,
        buildTaskPayload(task)
      );
    }
  );

  // 4. list_tasks
  server.registerTool(
    "list_tasks",
    {
      title: "List Recent Bridge Tasks",
      annotations: READ_ONLY_ANNOTATIONS,
      description: "Lists recent coding tasks tracked by this MCP bridge server.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().default(20),
        status: z
          .enum(["running", "completed", "failed", "cancelled"])
          .optional()
          .describe("Optional filter by task status.")
      }
    },
    async (args) => {
      const tasks = deps.taskManager.listTasks(args.limit, args.status);
      deps.auditLogger.log(authContext, {
        tool: "list_tasks",
        outcome: "success",
        details: { count: tasks.length }
      });
      return formatToolSuccess(
        `Found ${tasks.length} task(s).`,
        tasks.map((t) => ({
          task_id: t.taskId,
          status: t.status,
          conversation_id: t.conversationId ?? null,
          working_dir: t.workingDir,
          mode: t.mode,
          prompt_preview: t.promptPreview,
          created_at: t.createdAt,
          finished_at: t.finishedAt ?? null
        }))
      );
    }
  );

  // 5. list_conversations
  server.registerTool(
    "list_conversations",
    {
      title: "List Antigravity Conversations",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Lists saved Antigravity CLI conversations so you can inspect titles/IDs and resume one via run_coding_task(conversation_id=...).",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().default(20),
        sort: z.enum(["age", "size"]).optional().default("age")
      }
    },
    async (args) => {
      try {
        const result = await deps.runner.listConversations(args.limit, args.sort);
        deps.auditLogger.log(authContext, {
          tool: "list_conversations",
          outcome: "success",
          details: { count: result.conversations.length }
        });
        return formatToolSuccess(
          `Found ${result.conversations.length} saved conversation(s).`,
          result
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.auditLogger.log(authContext, {
          tool: "list_conversations",
          outcome: "error",
          details: { error: msg }
        });
        return formatToolError(msg);
      }
    }
  );

  // 6. list_models
  server.registerTool(
    "list_models",
    {
      title: "List Available Antigravity Models",
      annotations: READ_ONLY_ANNOTATIONS,
      description: "Queries available Antigravity model IDs and display names from the local agy CLI.",
      inputSchema: {}
    },
    async () => {
      try {
        const models = await deps.runner.listModels();
        deps.auditLogger.log(authContext, {
          tool: "list_models",
          outcome: "success",
          details: { count: models.length }
        });
        return formatToolSuccess(`Found ${models.length} model(s).`, { models });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.auditLogger.log(authContext, {
          tool: "list_models",
          outcome: "error",
          details: { error: msg }
        });
        return formatToolError(msg);
      }
    }
  );

  // 7. open_in_antigravity_ide
  server.registerTool(
    "open_in_antigravity_ide",
    {
      title: "Open Project or File in Antigravity IDE",
      annotations: WRITE_ANNOTATIONS,
      description:
        "Opens a workspace directory or specific file (optionally at a line and column) inside the local Antigravity IDE desktop window.",
      inputSchema: {
        path: z.string().min(1).describe("Absolute path to a folder or file to open."),
        line: z.number().int().min(1).optional().describe("Optional 1-based line number when opening a file."),
        column: z.number().int().min(1).optional().describe("Optional 1-based column number when opening a file."),
        new_window: z.boolean().optional().default(false).describe("Open in a new IDE window instead of reusing the active window.")
      }
    },
    async (args) => {
      try {
        const res = await deps.ideLauncher.open({
          path: args.path,
          line: args.line,
          column: args.column,
          newWindow: args.new_window
        });
        deps.auditLogger.log(authContext, {
          tool: "open_in_antigravity_ide",
          workingDir: args.path,
          outcome: res.ok ? "success" : "error",
          details: res
        });
        return res.ok
          ? formatToolSuccess(res.message, res)
          : formatToolError(res.message, res);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.auditLogger.log(authContext, {
          tool: "open_in_antigravity_ide",
          workingDir: args.path,
          outcome: "error",
          details: { error: msg }
        });
        return formatToolError(msg);
      }
    }
  );

  // 8. git_inspect
  server.registerTool(
    "git_inspect",
    {
      title: "Inspect Git Status & Diff",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Inspects git status, diff summary, and patch content in a project directory so Gemini can review changes made by Antigravity.",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the project directory."),
        file: z.string().optional().describe("Optional relative file path to scope the diff."),
        staged: z.boolean().optional().default(false).describe("Inspect staged (--cached) changes instead of unstaged changes."),
        max_chars: z.number().int().min(500).max(50000).optional().default(12000).describe("Maximum diff characters to return.")
      }
    },
    async (args) => {
      try {
        const result = await deps.gitInspector.inspect({
          workingDir: args.working_dir,
          file: args.file,
          staged: args.staged,
          maxChars: args.max_chars
        });
        deps.auditLogger.log(authContext, {
          tool: "git_inspect",
          workingDir: result.workingDir,
          outcome: "success",
          details: { isGitRepo: result.isGitRepo, truncated: result.truncated }
        });
        return formatToolSuccess(
          result.isGitRepo
            ? `Git inspection complete for ${result.workingDir}.`
            : `${result.workingDir} is not a git repository.`,
          result
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.auditLogger.log(authContext, {
          tool: "git_inspect",
          workingDir: args.working_dir,
          outcome: "error",
          details: { error: msg }
        });
        return formatToolError(msg);
      }
    }
  );

  async function runAudited<T>(
    toolName: string,
    workingDir: string | undefined,
    fn: () => Promise<T> | T,
    summarize: (result: T) => string,
    auditDetails?: (result: T) => Record<string, unknown>
  ) {
    try {
      const result = await fn();
      deps.auditLogger.log(authContext, {
        tool: toolName,
        workingDir,
        outcome: "success",
        details: auditDetails ? auditDetails(result) : undefined
      });
      return formatToolSuccess(summarize(result), result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      deps.auditLogger.log(authContext, {
        tool: toolName,
        workingDir,
        outcome: "error",
        details: { error: msg }
      });
      return formatToolError(msg);
    }
  }

  const THOUGHT_SCHEMA = z
    .string()
    .max(500)
    .optional()
    .describe("Optional short reasoning note explaining why this step is being taken (displayed in real-time activity stream).");

  // 9. fs_list_dir
  server.registerTool(
    "fs_list_dir",
    {
      title: "List Local Directory",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Lists files and subdirectories inside a local Windows folder directly (uses Gemini's own quota, not agy quota).",
      inputSchema: {
        dir: z.string().min(1).describe("Absolute path to the directory to list."),
        max_depth: z.number().int().min(1).max(4).optional().default(2).describe("Recursion depth (1-4, default 2)."),
        max_entries: z.number().int().min(1).max(500).optional().default(200).describe("Maximum entries returned (1-500)."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "fs_list_dir",
        args.dir,
        () => deps.localTools.listDir({ dir: args.dir, maxDepth: args.max_depth, maxEntries: args.max_entries }),
        (r) => `Listed ${r.entries.length} entries in ${r.dir}${r.truncated ? " (truncated)" : ""}.`,
        (r) => ({ count: r.entries.length, truncated: r.truncated })
      )
  );

  // 10. fs_read_file
  server.registerTool(
    "fs_read_file",
    {
      title: "Read Local File",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Reads a UTF-8 text file with 1-based line numbers directly (uses Gemini's own quota, not agy quota).",
      inputSchema: {
        path: z.string().min(1).describe("Absolute path to the file to read."),
        start_line: z.number().int().min(1).optional().default(1).describe("1-based start line (default 1)."),
        end_line: z.number().int().min(1).optional().describe("Optional 1-based inclusive end line."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "fs_read_file",
        args.path,
        () => deps.localTools.readFile({ path: args.path, startLine: args.start_line, endLine: args.end_line }),
        (r) => `Read lines ${r.startLine}-${r.endLine} of ${r.totalLines} from ${r.path}.`,
        (r) => ({ startLine: r.startLine, endLine: r.endLine, totalLines: r.totalLines })
      )
  );

  // 11. fs_write_file
  server.registerTool(
    "fs_write_file",
    {
      title: "Write Local File",
      annotations: WRITE_ANNOTATIONS,
      description:
        "Creates or overwrites a UTF-8 file directly on disk (uses Gemini's own quota, not agy quota).",
      inputSchema: {
        path: z.string().min(1).describe("Absolute path to the file to write."),
        content: z.string().describe("Full UTF-8 contents to write to the file."),
        create_dirs: z.boolean().optional().default(true).describe("Automatically create parent directories if missing."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "fs_write_file",
        args.path,
        () => {
          const res = deps.localTools.writeFile({ path: args.path, content: args.content, createDirs: args.create_dirs });
          if (activeEventId) {
            deps.workbenchBus?.recordToolUpdate(activeEventId, { diff: res.diff });
          }
          return {
            path: res.path,
            bytesWritten: res.bytesWritten,
            addedLines: res.addedLines,
            removedLines: res.removedLines,
            isNewFile: res.isNewFile
          };
        },
        (r) =>
          `${r.isNewFile ? "Created" : "Wrote"} ${r.path} (+${r.addedLines} -${r.removedLines}, ${r.bytesWritten} bytes).`,
        (r) => ({
          bytesWritten: r.bytesWritten,
          addedLines: r.addedLines,
          removedLines: r.removedLines,
          isNewFile: r.isNewFile
        })
      )
  );

  // 12. fs_edit_file
  server.registerTool(
    "fs_edit_file",
    {
      title: "Edit Local File",
      annotations: WRITE_ANNOTATIONS,
      description:
        "Replaces an exact text snippet inside an existing local file (uses Gemini's own quota, not agy quota).",
      inputSchema: {
        path: z.string().min(1).describe("Absolute path to the file to edit."),
        target: z.string().min(1).describe("Exact existing text block to replace (including indentation)."),
        replacement: z.string().describe("Replacement text block."),
        replace_all: z.boolean().optional().default(false).describe("Replace all occurrences instead of requiring a single unique match."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "fs_edit_file",
        args.path,
        () => {
          const res = deps.localTools.editFile({
            path: args.path,
            target: args.target,
            replacement: args.replacement,
            replaceAll: args.replace_all
          });
          if (activeEventId) {
            deps.workbenchBus?.recordToolUpdate(activeEventId, { diff: res.diff });
          }
          return {
            path: res.path,
            replacements: res.replacements,
            addedLines: res.addedLines,
            removedLines: res.removedLines
          };
        },
        (r) => `Applied ${r.replacements} replacement(s) to ${r.path} (+${r.addedLines} -${r.removedLines}).`,
        (r) => ({
          replacements: r.replacements,
          addedLines: r.addedLines,
          removedLines: r.removedLines
        })
      )
  );

  // 13. fs_search
  server.registerTool(
    "fs_search",
    {
      title: "Search Local Codebase",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Searches text or regex patterns across local files in a workspace (uses Gemini's own quota, not agy quota).",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the workspace directory."),
        query: z.string().min(1).describe("Substring or regular expression to search for."),
        is_regex: z.boolean().optional().default(false).describe("Interpret query as a regular expression."),
        file_glob: z.string().optional().describe("Optional filename glob filter such as '*.ts' or '*.cs'."),
        max_results: z.number().int().min(1).max(300).optional().default(80).describe("Maximum matches to return."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "fs_search",
        args.working_dir,
        () =>
          deps.localTools.searchCode({
            workingDir: args.working_dir,
            query: args.query,
            isRegex: args.is_regex,
            fileGlob: args.file_glob,
            maxResults: args.max_results
          }),
        (r) => `Found ${r.matches.length} match(es) in ${r.workingDir}${r.truncated ? " (truncated)" : ""}.`,
        (r) => ({ count: r.matches.length, truncated: r.truncated })
      )
  );

  // 14. run_shell_command
  server.registerTool(
    "run_shell_command",
    {
      title: "Run PowerShell Command",
      annotations: EXEC_ANNOTATIONS,
      description:
        "Runs a non-interactive PowerShell command in a local directory (for builds, tests, git, package managers) using Gemini's own quota.",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the working directory."),
        command: z.string().min(1).describe("PowerShell command to execute."),
        timeout_seconds: z.number().min(1).max(300).optional().default(60).describe("Command timeout in seconds (1-300, default 60)."),
        max_chars: z.number().int().min(1000).max(60000).optional().default(24000).describe("Max characters per stdout/stderr stream."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "run_shell_command",
        args.working_dir,
        async () => {
          let pendingChunk = "";
          let flushTimer: NodeJS.Timeout | undefined;
          const flushOutput = () => {
            if (flushTimer) {
              clearTimeout(flushTimer);
              flushTimer = undefined;
            }
            if (pendingChunk && activeEventId) {
              const chunk = pendingChunk;
              pendingChunk = "";
              deps.workbenchBus?.recordToolUpdate(activeEventId, { outputChunk: chunk });
            }
          };

          try {
            const res = await deps.localTools.runShellCommand({
              workingDir: args.working_dir,
              command: args.command,
              timeoutSeconds: args.timeout_seconds,
              maxChars: args.max_chars,
              onOutput: activeEventId
                ? (chunk) => {
                    pendingChunk += chunk;
                    if (!flushTimer) {
                      flushTimer = setTimeout(flushOutput, 160);
                    }
                  }
                : undefined
            });
            flushOutput();
            if (activeEventId) {
              deps.workbenchBus?.recordToolUpdate(activeEventId, { exitCode: res.exitCode });
            }
            return res;
          } finally {
            flushOutput();
          }
        },
        (r) =>
          r.timedOut
            ? `Command timed out after ${r.durationMs}ms.`
            : `Command exited with code ${r.exitCode} in ${r.durationMs}ms.`,
        (r) => ({ exitCode: r.exitCode, timedOut: r.timedOut, durationMs: r.durationMs })
      )
  );

  // 15. report_thought
  server.registerTool(
    "report_thought",
    {
      title: "Report Thinking Step",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Streams a brief thinking or planning note directly into the local Antigravity Bridge activity feed so the user can follow reasoning in real time.",
      inputSchema: {
        title: z.string().min(1).max(120).describe("Short heading for the current thinking step."),
        thought: z.string().min(1).max(2000).describe("Concise reasoning, plan, or analysis summary."),
        working_dir: z.string().optional().describe("Optional active workspace path.")
      }
    },
    async (args) => {
      if (activeEventId) {
        deps.workbenchBus?.recordToolUpdate(activeEventId, {
          summary: args.title.trim(),
          thought: args.thought.trim()
        });
      }
      deps.auditLogger.log(authContext, {
        tool: "report_thought",
        workingDir: args.working_dir,
        outcome: "success",
        details: { title: args.title.slice(0, 80) }
      });
      return formatToolSuccess(`Recorded thought: ${args.title}`, { ok: true });
    }
  );

  const getProcessManager = () => {
    if (!deps.processManager) {
      deps.processManager = new BackgroundProcessManager(deps.config.allowedRoots);
    }
    return deps.processManager;
  };

  const getCheckpointManager = () => {
    if (!deps.checkpointManager) {
      deps.checkpointManager = new CheckpointManager(deps.config.dataDir, deps.config.allowedRoots);
    }
    return deps.checkpointManager;
  };

  // 16. fs_multi_edit
  server.registerTool(
    "fs_multi_edit",
    {
      title: "Multi-Edit Local File",
      annotations: WRITE_ANNOTATIONS,
      description:
        "Applies multiple ordered text replacements inside a single file atomically and computes one combined +n/-n diff for the Workbench.",
      inputSchema: {
        path: z.string().min(1).describe("Absolute path to the file to edit."),
        edits: z
          .array(
            z.object({
              target: z.string().min(1).describe("Exact existing text block to replace."),
              replacement: z.string().describe("Replacement text block."),
              replace_all: z.boolean().optional().default(false)
            })
          )
          .min(1)
          .max(50)
          .describe("Ordered list of replacements to apply."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "fs_multi_edit",
        args.path,
        () => {
          const res = deps.localTools.multiEditFile({
            path: args.path,
            edits: args.edits.map((e) => ({
              target: e.target,
              replacement: e.replacement,
              replaceAll: e.replace_all
            }))
          });
          if (activeEventId) {
            deps.workbenchBus?.recordToolUpdate(activeEventId, { diff: res.diff });
          }
          return {
            path: res.path,
            editsApplied: res.editsApplied,
            totalReplacements: res.totalReplacements,
            addedLines: res.addedLines,
            removedLines: res.removedLines
          };
        },
        (r) => `Applied ${r.editsApplied} edit(s) (${r.totalReplacements} replacements) to ${r.path} (+${r.addedLines} -${r.removedLines}).`,
        (r) => ({
          editsApplied: r.editsApplied,
          addedLines: r.addedLines,
          removedLines: r.removedLines
        })
      )
  );

  // 17. fs_find_files
  server.registerTool(
    "fs_find_files",
    {
      title: "Find Files by Glob Pattern",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Finds files inside a workspace by filename or path glob pattern such as '**/*.tsx' or '*router*'.",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the workspace directory."),
        pattern: z.string().min(1).describe("Glob pattern (supports **, *, ?)."),
        max_results: z.number().int().min(1).max(500).optional().default(150),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "fs_find_files",
        args.working_dir,
        () =>
          deps.localTools.findFiles({
            workingDir: args.working_dir,
            pattern: args.pattern,
            maxResults: args.max_results
          }),
        (r) => `Found ${r.files.length} file(s) matching "${r.pattern}"${r.truncated ? " (truncated)" : ""}.`,
        (r) => ({ count: r.files.length, truncated: r.truncated })
      )
  );

  // 18. fs_move_file
  server.registerTool(
    "fs_move_file",
    {
      title: "Move or Rename Local File",
      annotations: WRITE_ANNOTATIONS,
      description:
        "Moves or renames a local file or directory, creating destination parent folders automatically.",
      inputSchema: {
        source_path: z.string().min(1).describe("Absolute path of the existing file or folder."),
        dest_path: z.string().min(1).describe("Absolute destination path."),
        overwrite: z.boolean().optional().default(false).describe("Overwrite destination if it exists."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "fs_move_file",
        args.dest_path,
        () =>
          deps.localTools.moveFile({
            sourcePath: args.source_path,
            destPath: args.dest_path,
            overwrite: args.overwrite
          }),
        (r) => `Moved ${r.sourcePath} -> ${r.destPath}.`,
        (r) => ({ sourcePath: r.sourcePath, destPath: r.destPath, isDirectory: r.isDirectory })
      )
  );

  // 19. fs_delete_file
  server.registerTool(
    "fs_delete_file",
    {
      title: "Delete Local File or Directory",
      annotations: EXEC_ANNOTATIONS,
      description:
        "Deletes a local file (or directory when recursive=true). Refuses drive roots.",
      inputSchema: {
        path: z.string().min(1).describe("Absolute path to delete."),
        recursive: z.boolean().optional().default(false).describe("Required to delete a directory."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "fs_delete_file",
        args.path,
        () => deps.localTools.deleteFile({ path: args.path, recursive: args.recursive }),
        (r) => `Deleted ${r.isDirectory ? "directory" : "file"} ${r.path}.`,
        (r) => ({ path: r.path, isDirectory: r.isDirectory })
      )
  );

  // 20. proc_start
  server.registerTool(
    "proc_start",
    {
      title: "Start Background Process",
      annotations: EXEC_ANNOTATIONS,
      description:
        "Starts a long-running background process (e.g. dev server, vite, watcher) and returns proc_id and pid without blocking.",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the working directory."),
        command: z.string().min(1).describe("PowerShell command to run in background."),
        name: z.string().max(80).optional().describe("Optional friendly label for the process."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "proc_start",
        args.working_dir,
        () => {
          const info = getProcessManager().start({
            workingDir: args.working_dir,
            command: args.command,
            name: args.name
          });
          if (activeEventId) {
            deps.workbenchBus?.recordToolUpdate(activeEventId, { procId: info.procId });
          }
          return info;
        },
        (r) => `Started background process ${r.procId} (pid=${r.pid ?? "unknown"}).`,
        (r) => ({ procId: r.procId, pid: r.pid })
      )
  );

  // 21. proc_read_logs
  server.registerTool(
    "proc_read_logs",
    {
      title: "Read Background Process Logs",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Reads the latest buffered stdout/stderr lines and status from a background process started with proc_start.",
      inputSchema: {
        proc_id: z.string().min(1).describe("The proc_id returned by proc_start."),
        tail_lines: z.number().int().min(1).max(1000).optional().default(120),
        grep: z.string().optional().describe("Optional case-insensitive substring filter."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "proc_read_logs",
        undefined,
        () => {
          const res = getProcessManager().readLogs({
            procId: args.proc_id,
            tailLines: args.tail_lines,
            grep: args.grep
          });
          if (activeEventId && res.logs) {
            deps.workbenchBus?.recordToolUpdate(activeEventId, {
              outputChunk: res.logs.slice(-6000),
              exitCode: res.info.exitCode
            });
          }
          return res;
        },
        (r) => `Read ${r.returnedLines} log line(s) from ${r.info.procId} (status=${r.info.status}).`,
        (r) => ({ procId: r.info.procId, status: r.info.status, returnedLines: r.returnedLines })
      )
  );

  // 22. proc_stop
  server.registerTool(
    "proc_stop",
    {
      title: "Stop Background Process",
      annotations: EXEC_ANNOTATIONS,
      description:
        "Terminates a managed background process and its child process tree by proc_id.",
      inputSchema: {
        proc_id: z.string().min(1).describe("The proc_id to terminate."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "proc_stop",
        undefined,
        () => getProcessManager().stop(args.proc_id),
        (r) => `Stopped background process ${r.procId} (status=${r.status}).`,
        (r) => ({ procId: r.procId, status: r.status })
      )
  );

  // 23. browser_screenshot
  server.registerTool(
    "browser_screenshot",
    {
      title: "Capture Headless Browser Screenshot",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Opens a local or remote web URL in headless Chrome/Edge, captures a PNG screenshot (returned inline as an image), and collects browser console errors.",
      inputSchema: {
        url: z.string().min(1).describe("Target URL to open (e.g. localhost dev server)."),
        width: z.number().int().min(320).max(2560).optional().default(1280),
        height: z.number().int().min(240).max(2160).optional().default(800),
        full_page: z.boolean().optional().default(false).describe("Capture full scrollable page height."),
        wait_ms: z.number().int().min(0).max(10000).optional().default(800).describe("Extra settle time after load."),
        save_path: z.string().optional().describe("Optional absolute file path to also save the PNG."),
        thought: THOUGHT_SCHEMA
      }
    },
    async (args) => {
      try {
        const res = await captureBrowserScreenshot(
          {
            url: args.url,
            width: args.width,
            height: args.height,
            fullPage: args.full_page,
            waitMs: args.wait_ms,
            savePath: args.save_path
          },
          deps.config.allowedRoots
        );
        if (activeEventId) {
          deps.workbenchBus?.setEventImage(activeEventId, Buffer.from(res.base64Png, "base64"));
        }
        deps.auditLogger.log(authContext, {
          tool: "browser_screenshot",
          outcome: "success",
          details: { url: res.url, bytes: res.bytes, errorCount: res.errors.length }
        });
        const meta = {
          url: res.url,
          title: res.title,
          width: res.width,
          height: res.height,
          fullPage: res.fullPage,
          savedPath: res.savedPath ?? null,
          bytes: res.bytes,
          errors: res.errors,
          consoleMessages: res.consoleMessages
        };
        return {
          content: [
            {
              type: "image" as const,
              data: res.base64Png,
              mimeType: "image/png"
            },
            {
              type: "text" as const,
              text: `Captured screenshot of ${res.url} (${res.width}x${res.height}, ${res.bytes} bytes, ${res.errors.length} console error(s)).\n\n${JSON.stringify(meta, null, 2)}`
            }
          ]
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.auditLogger.log(authContext, {
          tool: "browser_screenshot",
          outcome: "error",
          details: { url: args.url, error: msg }
        });
        return formatToolError(msg);
      }
    }
  );

  // 24. checkpoint_create
  server.registerTool(
    "checkpoint_create",
    {
      title: "Create File Checkpoint Snapshot",
      annotations: WRITE_ANNOTATIONS,
      description:
        "Snapshots specified files or directories locally before a risky refactor so they can be restored even without Git.",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the workspace directory."),
        paths: z.array(z.string().min(1)).min(1).max(100).describe("Relative or absolute file/folder paths to snapshot."),
        label: z.string().max(120).optional().describe("Optional checkpoint description."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "checkpoint_create",
        args.working_dir,
        () => {
          const manifest = getCheckpointManager().create({
            workingDir: args.working_dir,
            paths: args.paths,
            label: args.label
          });
          if (activeEventId) {
            deps.workbenchBus?.recordToolUpdate(activeEventId, { checkpointId: manifest.checkpointId });
          }
          return manifest;
        },
        (r) => `Created checkpoint ${r.checkpointId} with ${r.files.length} tracked file(s).`,
        (r) => ({ checkpointId: r.checkpointId, fileCount: r.files.length })
      )
  );

  // 25. checkpoint_restore
  server.registerTool(
    "checkpoint_restore",
    {
      title: "Restore File Checkpoint Snapshot",
      annotations: EXEC_ANNOTATIONS,
      description:
        "Restores files back to a previously created checkpoint_id snapshot.",
      inputSchema: {
        checkpoint_id: z.string().min(1).describe("The checkpoint_id returned by checkpoint_create."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "checkpoint_restore",
        undefined,
        () => getCheckpointManager().restore(args.checkpoint_id),
        (r) => `Restored checkpoint ${r.checkpointId} (${r.restoredCount} restored, ${r.removedCount} removed).`,
        (r) => ({ checkpointId: r.checkpointId, restoredCount: r.restoredCount, removedCount: r.removedCount })
      )
  );

  // 26. git_commit
  server.registerTool(
    "git_commit",
    {
      title: "Stage & Commit Git Changes",
      annotations: WRITE_ANNOTATIONS,
      description:
        "Stages specified files (or all changes by default) and creates a Git commit in the target repository.",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the Git repository."),
        message: z.string().min(1).max(500).describe("Git commit message."),
        files: z.array(z.string().min(1)).optional().describe("Optional relative file paths to stage instead of all."),
        stage_all: z.boolean().optional().default(true).describe("Stage all changes (git add -A) when files is omitted."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "git_commit",
        args.working_dir,
        () =>
          deps.gitInspector.commit({
            workingDir: args.working_dir,
            message: args.message,
            files: args.files,
            stageAll: args.stage_all
          }),
        (r) => `Committed ${r.commitHash || "changes"} in ${r.workingDir}.`,
        (r) => ({ commitHash: r.commitHash })
      )
  );

  // 27. git_revert
  server.registerTool(
    "git_revert",
    {
      title: "Revert Single File in Git",
      annotations: EXEC_ANNOTATIONS,
      description:
        "Reverts a tracked file back to HEAD, or unstages/deletes an untracked file.",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the Git repository."),
        file: z.string().min(1).describe("Relative file path inside the repository."),
        delete_untracked: z.boolean().optional().default(false).describe("Delete the file if it is not tracked in HEAD."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "git_revert",
        args.working_dir,
        () =>
          deps.gitInspector.revert({
            workingDir: args.working_dir,
            file: args.file,
            deleteUntracked: args.delete_untracked
          }),
        (r) => `Git revert (${r.action}) completed for ${r.file}.`,
        (r) => ({ file: r.file, action: r.action })
      )
  );

  // 28. adb_devices
  server.registerTool(
    "adb_devices",
    {
      title: "List Connected ADB Devices",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Lists connected Android devices and emulators via local adb (devices -l).",
      inputSchema: {
        thought: THOUGHT_SCHEMA
      }
    },
    () =>
      runAudited(
        "adb_devices",
        undefined,
        () => adbListDevices(),
        (r) => `Found ${r.devices.length} ADB device(s).`,
        (r) => ({ count: r.devices.length })
      )
  );

  // 29. adb_logcat
  server.registerTool(
    "adb_logcat",
    {
      title: "Read Android ADB Logcat",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Fetches recent Android logcat lines non-blockingly, optionally scoped by package_name PID or text filter.",
      inputSchema: {
        serial: z.string().optional().describe("Optional device serial when multiple devices are connected."),
        package_name: z.string().optional().describe("Optional Android package name to filter by its active PID."),
        filter: z.string().optional().describe("Optional case-insensitive keyword filter."),
        lines: z.number().int().min(10).max(1000).optional().default(150),
        clear: z.boolean().optional().default(false).describe("If true, clears the logcat buffer instead of reading."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "adb_logcat",
        undefined,
        () =>
          adbReadLogcat({
            serial: args.serial,
            packageName: args.package_name,
            filter: args.filter,
            lines: args.lines,
            clear: args.clear
          }),
        (r) => `Fetched ${r.linesReturned} logcat line(s)${r.pid ? ` (pid=${r.pid})` : ""}.`,
        (r) => ({ linesReturned: r.linesReturned, pid: r.pid })
      )
  );

  // 30. adb_install
  server.registerTool(
    "adb_install",
    {
      title: "Install APK via ADB",
      annotations: EXEC_ANNOTATIONS,
      description:
        "Installs a local APK onto a connected Android device via adb install.",
      inputSchema: {
        apk_path: z.string().min(1).describe("Absolute path to the local .apk file."),
        serial: z.string().optional().describe("Optional target device serial."),
        replace: z.boolean().optional().default(true).describe("Pass -r to replace existing app."),
        grant_permissions: z.boolean().optional().default(false).describe("Pass -g to grant runtime permissions."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "adb_install",
        args.apk_path,
        () =>
          adbInstallApk(
            {
              apkPath: args.apk_path,
              serial: args.serial,
              replace: args.replace,
              grantPermissions: args.grant_permissions
            },
            deps.config.allowedRoots
          ),
        (r) => `Installed APK ${r.apkPath}.`,
        (r) => ({ apkPath: r.apkPath })
      )
  );

  // 31. adb_screencap
  server.registerTool(
    "adb_screencap",
    {
      title: "Capture Android Device Screenshot",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Captures the current screen of a connected Android device via adb screencap and returns the PNG inline.",
      inputSchema: {
        serial: z.string().optional().describe("Optional target device serial."),
        save_path: z.string().optional().describe("Optional absolute file path to also save the PNG."),
        thought: THOUGHT_SCHEMA
      }
    },
    async (args) => {
      try {
        const res = await adbCaptureScreen(
          { serial: args.serial, savePath: args.save_path },
          deps.config.allowedRoots
        );
        if (activeEventId) {
          deps.workbenchBus?.setEventImage(activeEventId, Buffer.from(res.base64Png, "base64"));
        }
        deps.auditLogger.log(authContext, {
          tool: "adb_screencap",
          outcome: "success",
          details: { serial: res.serial, bytes: res.bytes, savedPath: res.savedPath }
        });
        return {
          content: [
            {
              type: "image" as const,
              data: res.base64Png,
              mimeType: "image/png"
            },
            {
              type: "text" as const,
              text: `Captured Android screenshot (${res.bytes} bytes)${res.savedPath ? ` saved to ${res.savedPath}` : ""}.`
            }
          ]
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.auditLogger.log(authContext, {
          tool: "adb_screencap",
          outcome: "error",
          details: { error: msg }
        });
        return formatToolError(msg);
      }
    }
  );

  // 32. clipboard_read
  server.registerTool(
    "clipboard_read",
    {
      title: "Read Windows Clipboard",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Reads current plain text from the local Windows clipboard (UTF-8).",
      inputSchema: {
        max_chars: z.number().int().min(200).max(100000).optional().default(24000),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "clipboard_read",
        undefined,
        () => readWindowsClipboard(args.max_chars),
        (r) => `Read ${r.length} char(s) from Windows clipboard${r.truncated ? " (truncated)" : ""}.`,
        (r) => ({ length: r.length, truncated: r.truncated })
      )
  );

  // 33. clipboard_write
  server.registerTool(
    "clipboard_write",
    {
      title: "Write Windows Clipboard",
      annotations: WRITE_ANNOTATIONS,
      description:
        "Writes UTF-8 text directly into the local Windows clipboard.",
      inputSchema: {
        text: z.string().describe("Text to copy into the Windows clipboard."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "clipboard_write",
        undefined,
        () => writeWindowsClipboard(args.text),
        (r) => `Copied ${r.bytesWritten} bytes to Windows clipboard.`,
        (r) => ({ bytesWritten: r.bytesWritten })
      )
  );

  // 34. plan_set
  server.registerTool(
    "plan_set",
    {
      title: "Set Live Task Plan",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Sets or replaces the live Agent task checklist displayed pinned at the top of the Antigravity Bridge Workbench so the user can track multi-step progress in real time.",
      inputSchema: {
        title: z.string().min(1).max(160).describe("Short goal heading for the current task plan."),
        working_dir: z.string().optional().describe("Optional active workspace path."),
        steps: z
          .array(
            z.object({
              id: z.string().min(1).max(40).optional().describe("Optional step ID (defaults to step_1, step_2...)."),
              title: z.string().min(1).max(200).describe("Concise step description."),
              status: z
                .enum(["pending", "in_progress", "done", "failed"])
                .optional()
                .default("pending"),
              note: z.string().max(300).optional()
            })
          )
          .min(1)
          .max(20)
          .describe("Ordered checklist of steps to execute.")
      }
    },
    (args) =>
      runAudited(
        "plan_set",
        args.working_dir,
        () => {
          if (!deps.workbenchBus) {
            throw new Error("Workbench event bus is not initialized.");
          }
          return deps.workbenchBus.setPlan({
            title: args.title,
            workingDir: args.working_dir,
            steps: args.steps
          });
        },
        (plan) => `Updated live plan '${plan.title}' with ${plan.steps.length} step(s).`,
        (plan) => ({ title: plan.title, stepCount: plan.steps.length })
      )
  );

  // 35. plan_update_step
  server.registerTool(
    "plan_update_step",
    {
      title: "Update Task Plan Step",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Updates the status (pending, in_progress, done, failed) and optional note of a step in the live Workbench task plan.",
      inputSchema: {
        step_id: z.string().min(1).describe("The step id from plan_set (e.g. step_1)."),
        status: z.enum(["pending", "in_progress", "done", "failed"]),
        note: z.string().max(300).optional().describe("Optional progress or error note for this step.")
      }
    },
    (args) =>
      runAudited(
        "plan_update_step",
        undefined,
        () => {
          if (!deps.workbenchBus) {
            throw new Error("Workbench event bus is not initialized.");
          }
          const updated = deps.workbenchBus.updatePlanStep({
            stepId: args.step_id,
            status: args.status,
            note: args.note
          });
          if (!updated) {
            throw new Error(`Plan step not found: ${args.step_id}`);
          }
          return updated;
        },
        () => `Updated plan step '${args.step_id}' -> ${args.status}.`,
        () => ({ stepId: args.step_id, status: args.status })
      )
  );

  // 36. memory_read
  server.registerTool(
    "memory_read",
    {
      title: "Read Project Memory & Rules",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Reads persistent project rules (.antigravity/rules.md) and long-term memory (.antigravity/memory.md) for a workspace so the Agent remembers build commands, conventions, and past findings across conversations.",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the project directory."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "memory_read",
        args.working_dir,
        () => ensureMemoryStore().read(args.working_dir),
        (snap) =>
          `Loaded project memory for ${snap.workingDir} (rules: ${snap.rules.length} chars, memory: ${snap.memory.length} chars).`,
        (snap) => ({ rulesLen: snap.rules.length, memoryLen: snap.memory.length })
      )
  );

  // 37. memory_write
  server.registerTool(
    "memory_write",
    {
      title: "Write Project Memory or Rules",
      annotations: WRITE_ANNOTATIONS,
      description:
        "Writes or appends persistent project rules (.antigravity/rules.md) or long-term memory (.antigravity/memory.md) inside a workspace.",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the project directory."),
        target: z.enum(["rules", "memory"]).describe("Which document to update: 'rules' or 'memory'."),
        content: z.string().describe("Markdown content to write or append."),
        append: z.boolean().optional().default(false).describe("If true, appends to existing content instead of overwriting."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "memory_write",
        args.working_dir,
        () =>
          ensureMemoryStore().write({
            workingDir: args.working_dir,
            target: args.target,
            content: args.content,
            append: args.append
          }),
        (snap) =>
          `${args.append ? "Appended to" : "Updated"} .antigravity/${args.target}.md in ${snap.workingDir}.`,
        () => ({ target: args.target, append: args.append, chars: args.content.length })
      )
  );

  // 38. project_diagnostics
  server.registerTool(
    "project_diagnostics",
    {
      title: "Run Project Diagnostics",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Auto-detects project type (TypeScript, C#, Python, Gradle/Kotlin, or custom command), runs type-checking/build diagnostics, and returns structured { file, line, column, severity, code, message } errors for rapid self-repair.",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the project directory."),
        kind: z
          .enum(["auto", "typescript", "csharp", "python", "gradle"])
          .optional()
          .default("auto")
          .describe("Project type override (default: 'auto')."),
        command: z.string().optional().describe("Optional custom diagnostics command to execute."),
        timeout_seconds: z.number().min(5).max(300).optional().default(90),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "project_diagnostics",
        args.working_dir,
        () =>
          runProjectDiagnostics(
            {
              workingDir: args.working_dir,
              kind: args.kind,
              command: args.command,
              timeoutSeconds: args.timeout_seconds
            },
            deps.config.allowedRoots
          ),
        (r) =>
          `Diagnostics (${r.detectedKind}) finished with exit ${r.exitCode ?? "null"}: ${r.errorCount} error(s), ${r.warningCount} warning(s).`,
        (r) => ({
          kind: r.detectedKind,
          exitCode: r.exitCode,
          errors: r.errorCount,
          warnings: r.warningCount
        })
      )
  );

  // 39. browser_interact
  server.registerTool(
    "browser_interact",
    {
      title: "Interactive Headless Browser Test",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Opens a URL in headless Chrome/Edge, executes a sequence of interactive actions (click, fill, wait, wait_selector, scroll, evaluate), collects console errors and failed HTTP requests (4xx/5xx), and optionally captures a PNG screenshot.",
      inputSchema: {
        url: z.string().min(1).describe("Target HTTP/HTTPS URL to open."),
        actions: z
          .array(
            z.object({
              type: z.enum(["click", "fill", "wait", "wait_selector", "evaluate", "scroll"]),
              selector: z.string().optional().describe("CSS selector for click, fill, or wait_selector."),
              value: z.string().optional().describe("Text value for fill."),
              script: z.string().optional().describe("JavaScript expression for evaluate."),
              ms: z.number().int().optional().describe("Milliseconds for wait/wait_selector, or pixels for scroll.")
            })
          )
          .max(30)
          .optional()
          .default([]),
        width: z.number().int().min(320).max(2560).optional().default(1280),
        height: z.number().int().min(240).max(2160).optional().default(800),
        full_page: z.boolean().optional().default(false),
        wait_ms: z.number().int().min(0).max(10000).optional().default(500),
        capture_screenshot: z.boolean().optional().default(true),
        save_path: z.string().optional().describe("Optional absolute file path to save the screenshot PNG."),
        thought: THOUGHT_SCHEMA
      }
    },
    async (args) => {
      try {
        const res = await runBrowserInteraction(
          {
            url: args.url,
            actions: args.actions,
            width: args.width,
            height: args.height,
            fullPage: args.full_page,
            waitMs: args.wait_ms,
            captureScreenshot: args.capture_screenshot,
            savePath: args.save_path
          },
          deps.config.allowedRoots
        );
        if (activeEventId && res.base64Png) {
          deps.workbenchBus?.setEventImage(activeEventId, Buffer.from(res.base64Png, "base64"));
        }
        deps.auditLogger.log(authContext, {
          tool: "browser_interact",
          outcome: "success",
          details: {
            url: res.finalUrl,
            steps: res.steps.length,
            errors: res.errors.length,
            failedRequests: res.failedRequests.length
          }
        });
        const { base64Png, ...meta } = res;
        const content: Array<
          | { type: "text"; text: string }
          | { type: "image"; data: string; mimeType: string }
        > = [
          {
            type: "text",
            text: `Ran ${res.steps.length} browser action(s) on ${res.finalUrl} (console errors: ${res.errors.length}, failed requests: ${res.failedRequests.length}).\n\n${JSON.stringify(meta, null, 2)}`
          }
        ];
        if (base64Png) {
          content.push({ type: "image", data: base64Png, mimeType: "image/png" });
        }
        return { content };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.auditLogger.log(authContext, {
          tool: "browser_interact",
          outcome: "error",
          details: { url: args.url, error: msg }
        });
        return formatToolError(msg);
      }
    }
  );

  // 40. adb_shell
  server.registerTool(
    "adb_shell",
    {
      title: "Run ADB Shell Command",
      annotations: EXEC_ANNOTATIONS,
      description:
        "Executes a shell command on a connected Android device via adb shell, with optional root execution (su -c) for inspecting system modules, cgroups, wakelocks, or services.",
      inputSchema: {
        command: z.string().min(1).describe("Android shell command to execute."),
        serial: z.string().optional().describe("Optional device serial."),
        use_root: z.boolean().optional().default(false).describe("Wrap command in su -c for root execution."),
        timeout_seconds: z.number().min(3).max(180).optional().default(30),
        max_chars: z.number().int().min(500).max(60000).optional().default(24000),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "adb_shell",
        undefined,
        () =>
          adbShell({
            command: args.command,
            serial: args.serial,
            useRoot: args.use_root,
            timeoutSeconds: args.timeout_seconds,
            maxChars: args.max_chars
          }),
        (r) => `adb shell${r.useRoot ? " (root)" : ""} exited with code ${r.exitCode ?? "null"}.`,
        (r) => ({ exitCode: r.exitCode, useRoot: r.useRoot })
      )
  );

  // 41. adb_push_pull
  server.registerTool(
    "adb_push_pull",
    {
      title: "ADB Push / Pull File",
      annotations: WRITE_ANNOTATIONS,
      description:
        "Transfers a file or directory between local Windows disk and a connected Android device via adb push or adb pull.",
      inputSchema: {
        direction: z.enum(["push", "pull"]).describe("'push' (local -> device) or 'pull' (device -> local)."),
        local_path: z.string().min(1).describe("Absolute local Windows path."),
        remote_path: z.string().min(1).describe("Remote Android path (e.g. /sdcard/Download/file.log)."),
        serial: z.string().optional().describe("Optional device serial."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "adb_push_pull",
        undefined,
        () =>
          adbPushPull(
            {
              direction: args.direction,
              localPath: args.local_path,
              remotePath: args.remote_path,
              serial: args.serial
            },
            deps.config.allowedRoots
          ),
        (r) => `ADB ${r.direction} completed (${r.localPath} <-> ${r.remotePath}).`,
        (r) => ({ direction: r.direction, remotePath: r.remotePath })
      )
  );

  // 42. adb_ui_dump
  server.registerTool(
    "adb_ui_dump",
    {
      title: "Dump Android UI Hierarchy",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Captures the current Android screen's UI hierarchy XML via uiautomator dump so the Agent can inspect exact view resource IDs, text, and bounds.",
      inputSchema: {
        serial: z.string().optional().describe("Optional device serial."),
        max_chars: z.number().int().min(1000).max(80000).optional().default(32000),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "adb_ui_dump",
        undefined,
        () => adbUiDump({ serial: args.serial, maxChars: args.max_chars }),
        (r) => `Dumped Android UI hierarchy (${r.nodeCount} node(s)${r.truncated ? ", truncated" : ""}).`,
        (r) => ({ nodeCount: r.nodeCount, truncated: r.truncated })
      )
  );

  // 43. http_request
  server.registerTool(
    "http_request",
    {
      title: "Local / Remote HTTP Request",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Performs an HTTP/HTTPS request directly from the local machine (including localhost/127.0.0.1 APIs) and returns status code, duration, headers, and response body.",
      inputSchema: {
        url: z.string().min(1).describe("Target HTTP or HTTPS URL."),
        method: z
          .enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"])
          .optional()
          .default("GET"),
        headers: z.record(z.string()).optional().describe("Optional HTTP request headers."),
        body: z.string().optional().describe("Optional raw request body string (e.g. JSON)."),
        timeout_ms: z.number().int().min(500).max(60000).optional().default(15000),
        max_body_chars: z.number().int().min(200).max(100000).optional().default(24000),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "http_request",
        undefined,
        () =>
          performHttpRequest({
            url: args.url,
            method: args.method,
            headers: args.headers,
            body: args.body,
            timeoutMs: args.timeout_ms,
            maxBodyChars: args.max_body_chars
          }),
        (r) => `HTTP ${r.method} ${r.url} -> ${r.status} ${r.statusText} (${r.durationMs}ms).`,
        (r) => ({ method: r.method, status: r.status, durationMs: r.durationMs })
      )
  );

  // 44. net_list_ports
  server.registerTool(
    "net_list_ports",
    {
      title: "List Listening TCP Ports",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Lists local TCP listening ports along with their owning PID and process name on Windows, optionally filtered by port number or process name.",
      inputSchema: {
        port: z.number().int().min(1).max(65535).optional().describe("Optional exact port filter."),
        process_filter: z.string().optional().describe("Optional case-insensitive process name substring."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "net_list_ports",
        undefined,
        () => listListeningPorts({ port: args.port, processFilter: args.process_filter }),
        (r) => `Found ${r.count} listening TCP port(s).`,
        (r) => ({ count: r.count })
      )
  );

  // 45. sys_kill_port
  server.registerTool(
    "sys_kill_port",
    {
      title: "Kill Process Listening on Port",
      annotations: EXEC_ANNOTATIONS,
      description:
        "Finds and terminates the local Windows process(es) listening on a specific TCP port (e.g. to clear EADDRINUSE on dev servers). Automatically protects system PIDs and the MCP bridge itself.",
      inputSchema: {
        port: z.number().int().min(1).max(65535).describe("Target TCP port to free."),
        force: z.boolean().optional().default(true).describe("Force kill process tree (/F /T). Default true."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "sys_kill_port",
        undefined,
        () => killProcessByPort({ port: args.port, force: args.force }),
        (r) =>
          r.killedPids.length > 0
            ? `Freed port ${r.port} (terminated PID(s): ${r.killedPids.join(", ")}).`
            : r.details,
        (r) => ({ port: r.port, killedCount: r.killedPids.length })
      )
  );

  // 46. code_outline
  server.registerTool(
    "code_outline",
    {
      title: "Extract Code Symbol Outline",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Extracts classes, interfaces, types, enums, functions, and methods with exact 1-based line numbers from a source file (TS/JS/C#/Kotlin/Java/Python/Go/Rust) without reading the entire file.",
      inputSchema: {
        path: z.string().min(1).describe("Absolute path to the source file."),
        max_symbols: z.number().int().min(10).max(500).optional().default(200),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "code_outline",
        undefined,
        () => extractCodeOutline({ path: args.path, maxSymbols: args.max_symbols }, deps.config.allowedRoots),
        (r) => `Extracted ${r.symbolCount} symbol(s) from ${r.path} (${r.totalLines} lines).`,
        (r) => ({ symbolCount: r.symbolCount, totalLines: r.totalLines })
      )
  );

  // 47. code_find_references
  server.registerTool(
    "code_find_references",
    {
      title: "Find Symbol Definitions & References",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Finds exact identifier occurrences of a symbol across a workspace, prioritizing likely definitions over usages and skipping build/dependency directories.",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the workspace directory."),
        symbol: z.string().min(1).describe("Exact symbol identifier to search for."),
        file_glob: z.string().optional().describe("Optional filename glob filter (e.g. '*.ts' or '*.cs')."),
        max_results: z.number().int().min(1).max(300).optional().default(100),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "code_find_references",
        args.working_dir,
        () =>
          findCodeReferences(
            {
              workingDir: args.working_dir,
              symbol: args.symbol,
              fileGlob: args.file_glob,
              maxResults: args.max_results
            },
            deps.config.allowedRoots
          ),
        (r) => `Found ${r.totalMatches} reference(s) (${r.definitionCount} definition(s)) for '${r.symbol}'.`,
        (r) => ({ symbol: r.symbol, totalMatches: r.totalMatches, definitions: r.definitionCount })
      )
  );

  // 48. git_log
  server.registerTool(
    "git_log",
    {
      title: "Git Commit History",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Inspects recent Git commit history with hashes, authors, dates, subjects, and optional --stat change summaries.",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the Git repository."),
        limit: z.number().int().min(1).max(100).optional().default(15),
        file: z.string().optional().describe("Optional relative file path filter."),
        ref: z.string().optional().describe("Optional branch, tag, or commit range (e.g. origin/main..HEAD)."),
        include_stat: z.boolean().optional().default(false),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "git_log",
        args.working_dir,
        () =>
          gitLogHistory(
            {
              workingDir: args.working_dir,
              limit: args.limit,
              file: args.file,
              ref: args.ref,
              includeStat: args.include_stat
            },
            deps.config.allowedRoots
          ),
        (r) => `Retrieved ${r.count} commit(s) from Git history.`,
        (r) => ({ count: r.count })
      )
  );

  // 49. git_branch
  server.registerTool(
    "git_branch",
    {
      title: "Manage Git Branches & Ref Diffs",
      annotations: WRITE_ANNOTATIONS,
      description:
        "Lists, creates, switches, or deletes Git branches, or compares diffs between two refs (action='diff_refs').",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the Git repository."),
        action: z.enum(["list", "create", "checkout", "delete", "diff_refs"]),
        name: z.string().optional().describe("Target branch name for create/checkout/delete."),
        base_ref: z.string().optional().describe("Base ref for create or diff_refs (default HEAD~1)."),
        compare_ref: z.string().optional().describe("Target ref for diff_refs (default HEAD)."),
        force: z.boolean().optional().default(false).describe("Use -D when deleting a branch."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "git_branch",
        args.working_dir,
        () =>
          gitBranchManage(
            {
              workingDir: args.working_dir,
              action: args.action,
              name: args.name,
              baseRef: args.base_ref,
              compareRef: args.compare_ref,
              force: args.force
            },
            deps.config.allowedRoots
          ),
        (r) => `git_branch(${r.action}) completed on branch '${r.currentBranch}'.`,
        (r) => ({ action: r.action, currentBranch: r.currentBranch })
      )
  );

  // 50. git_stash
  server.registerTool(
    "git_stash",
    {
      title: "Manage Git Stash",
      annotations: WRITE_ANNOTATIONS,
      description:
        "Lists, pushes, pops, applies, or drops Git stash entries to safely shelve and restore work-in-progress changes.",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the Git repository."),
        action: z.enum(["list", "push", "pop", "apply", "drop"]),
        message: z.string().optional().describe("Optional stash message when pushing."),
        stash_ref: z.string().optional().describe("Optional stash ref (e.g. stash@{0}) for pop/apply/drop."),
        include_untracked: z.boolean().optional().default(true),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "git_stash",
        args.working_dir,
        () =>
          gitStashManage(
            {
              workingDir: args.working_dir,
              action: args.action,
              message: args.message,
              stashRef: args.stash_ref,
              includeUntracked: args.include_untracked
            },
            deps.config.allowedRoots
          ),
        (r) => `git_stash(${r.action}) completed.`,
        (r) => ({ action: r.action })
      )
  );

  // 51. apk_inspect
  server.registerTool(
    "apk_inspect",
    {
      title: "Inspect Android APK Metadata",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Inspects a local Android .apk file using aapt2 (with ZIP fallback) to extract package name, versionCode/versionName, SDK levels, launchable activity, permissions, DEX files, and native .so libraries.",
      inputSchema: {
        apk_path: z.string().min(1).describe("Absolute path to the .apk file."),
        include_permissions: z.boolean().optional().default(true),
        include_entries: z.boolean().optional().default(true),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "apk_inspect",
        undefined,
        () =>
          inspectApkFile(
            {
              apkPath: args.apk_path,
              includePermissions: args.include_permissions,
              includeEntries: args.include_entries
            },
            deps.config.allowedRoots
          ),
        (r) =>
          `Inspected APK ${r.packageName || r.apkPath} (${Math.round(r.sizeBytes / 1024)} KB via ${r.toolUsed}).`,
        (r) => ({ packageName: r.packageName, toolUsed: r.toolUsed, sizeBytes: r.sizeBytes })
      )
  );

  // 52. sys_hardware_info
  server.registerTool(
    "sys_hardware_info",
    {
      title: "System Hardware & Thermal Snapshot",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Queries local Windows CPU load/cores, RAM usage, disk free space, and NVIDIA GPU temperature/utilization/VRAM (when nvidia-smi is available).",
      inputSchema: {
        thought: THOUGHT_SCHEMA
      }
    },
    () =>
      runAudited(
        "sys_hardware_info",
        undefined,
        () => getSystemHardwareInfo(),
        () => "Collected local Windows CPU, memory, disk, and GPU snapshot.",
        () => ({ ok: true })
      )
  );

  // 53. db_query
  server.registerTool(
    "db_query",
    {
      title: "Query Local SQLite Database",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Inspects tables, schemas, or executes SQL queries against a local SQLite database file (.db / .sqlite) and returns structured JSON rows.",
      inputSchema: {
        db_path: z.string().min(1).describe("Absolute path to the local SQLite database file."),
        mode: z.enum(["query", "list_tables", "describe_table"]).optional().default("query"),
        sql: z.string().optional().describe("SQL query string when mode='query'."),
        table_name: z.string().optional().describe("Table name when mode='describe_table'."),
        max_rows: z.number().int().min(1).max(500).optional().default(100),
        read_only: z.boolean().optional().default(true).describe("Open database in read-only mode (default true)."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "db_query",
        undefined,
        () =>
          querySqliteDatabase(
            {
              dbPath: args.db_path,
              mode: args.mode,
              sql: args.sql,
              tableName: args.table_name,
              maxRows: args.max_rows,
              readOnly: args.read_only
            },
            deps.config.allowedRoots
          ),
        (r) => `SQLite (${r.engine}) returned ${r.rowCount} row(s)${r.truncated ? " (truncated)" : ""}.`,
        (r) => ({ engine: r.engine, rowCount: r.rowCount })
      )
  );

  // 54. desktop_list_windows
  server.registerTool(
    "desktop_list_windows",
    {
      title: "List Visible Desktop Windows",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Lists currently visible top-level Windows desktop windows with HWND, PID, process name, window title, and bounds.",
      inputSchema: {
        filter: z.string().optional().describe("Optional case-insensitive substring filter on title or process name."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "desktop_list_windows",
        undefined,
        () => listDesktopWindows({ filter: args.filter }),
        (r) => `Found ${r.count} visible desktop window(s).`,
        (r) => ({ count: r.count })
      )
  );

  // 55. desktop_screenshot
  server.registerTool(
    "desktop_screenshot",
    {
      title: "Capture Windows Desktop or App Window Screenshot",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Captures a PNG screenshot of the Windows primary screen or a specific visible desktop application window (matched by title or process name, e.g. 'AntigravityBridgeGUI') and returns it inline.",
      inputSchema: {
        window_filter: z
          .string()
          .optional()
          .describe("Optional title or process name substring to capture a specific window instead of the full screen."),
        save_path: z.string().optional().describe("Optional absolute path to also save the PNG."),
        thought: THOUGHT_SCHEMA
      }
    },
    async (args) => {
      try {
        const res = await captureDesktopScreenshot(
          {
            windowFilter: args.window_filter,
            savePath: args.save_path
          },
          deps.config.allowedRoots
        );
        if (activeEventId && res.base64Png) {
          deps.workbenchBus?.setEventImage(activeEventId, Buffer.from(res.base64Png, "base64"));
        }
        deps.auditLogger.log(authContext, {
          tool: "desktop_screenshot",
          outcome: "success",
          details: { target: res.target, width: res.width, height: res.height, bytes: res.bytes }
        });
        const { base64Png, ...meta } = res;
        return {
          content: [
            {
              type: "text" as const,
              text: `Captured desktop screenshot of '${res.target}' (${res.width}x${res.height}, ${res.bytes} bytes).\n\n${JSON.stringify(meta, null, 2)}`
            },
            {
              type: "image" as const,
              data: base64Png,
              mimeType: "image/png"
            }
          ]
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.auditLogger.log(authContext, {
          tool: "desktop_screenshot",
          outcome: "error",
          details: { windowFilter: args.window_filter, error: msg }
        });
        return formatToolError(msg);
      }
    }
  );

  // 56. web_fetch_markdown
  server.registerTool(
    "web_fetch_markdown",
    {
      title: "Fetch Web Page as Clean Markdown",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Fetches an HTTP/HTTPS web page from the local machine (inheriting local proxy/network), strips scripts/navigation noise, and converts the main article into clean Markdown.",
      inputSchema: {
        url: z.string().min(1).describe("Target HTTP/HTTPS URL to fetch."),
        headers: z.record(z.string()).optional().describe("Optional HTTP headers."),
        timeout_ms: z.number().int().min(1000).max(60000).optional().default(20000),
        max_chars: z.number().int().min(500).max(120000).optional().default(32000),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "web_fetch_markdown",
        undefined,
        () =>
          fetchWebAsMarkdown({
            url: args.url,
            headers: args.headers,
            timeoutMs: args.timeout_ms,
            maxChars: args.max_chars
          }),
        (r) => `Fetched '${r.title || r.finalUrl}' (${r.status}, ${r.length} chars${r.truncated ? ", truncated" : ""}).`,
        (r) => ({ status: r.status, length: r.length, truncated: r.truncated })
      )
  );

  // 57. archive_extract
  server.registerTool(
    "archive_extract",
    {
      title: "Pack, Extract, or List Archives (ZIP / TAR)",
      annotations: WRITE_ANNOTATIONS,
      description:
        "Packs a file/directory into .zip or .tar.gz, extracts an archive to a destination folder, or lists entries inside an archive (ideal for Magisk/KernelSU module zips and release packages).",
      inputSchema: {
        action: z.enum(["extract", "pack", "list"]).describe("Archive operation: 'extract', 'pack', or 'list'."),
        archive_path: z.string().min(1).describe("Absolute path to the .zip or .tar.gz archive file."),
        target_path: z
          .string()
          .optional()
          .describe("Destination directory for 'extract', or source file/directory to compress for 'pack'."),
        overwrite: z.boolean().optional().default(true),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "archive_extract",
        undefined,
        () =>
          archiveManage(
            {
              action: args.action,
              archivePath: args.archive_path,
              targetPath: args.target_path,
              overwrite: args.overwrite
            },
            deps.config.allowedRoots
          ),
        (r) => r.output,
        (r) => ({ action: r.action, entryCount: r.entryCount, sizeBytes: r.sizeBytes })
      )
  );

  // 58. file_hash
  server.registerTool(
    "file_hash",
    {
      title: "Compute File Cryptographic Hashes",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Computes SHA-256, MD5, SHA-1, or SHA-512 checksums for a local file (useful for verifying APK, zip releases, or binary integrity).",
      inputSchema: {
        path: z.string().min(1).describe("Absolute path to the file."),
        algorithms: z
          .array(z.enum(["sha256", "sha1", "md5", "sha512"]))
          .optional()
          .default(["sha256", "md5"]),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "file_hash",
        undefined,
        () => computeFileHash({ path: args.path, algorithms: args.algorithms }, deps.config.allowedRoots),
        (r) => `Computed ${Object.keys(r.hashes).join("/")} hash for ${r.path} (${r.sizeBytes} bytes).`,
        (r) => ({ sizeBytes: r.sizeBytes, algorithms: Object.keys(r.hashes) })
      )
  );

  // 59. pkg_audit_outdated
  server.registerTool(
    "pkg_audit_outdated",
    {
      title: "Package Outdated & Security Audit",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Auto-detects package manager (pnpm, npm, or pip) in a workspace and reports outdated dependencies and security audit advisories.",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the project directory."),
        mode: z.enum(["both", "outdated", "audit"]).optional().default("both"),
        manager: z.enum(["auto", "pnpm", "npm", "pip"]).optional().default("auto"),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "pkg_audit_outdated",
        args.working_dir,
        () =>
          runPkgAuditOutdated(
            {
              workingDir: args.working_dir,
              mode: args.mode,
              manager: args.manager
            },
            deps.config.allowedRoots
          ),
        (r) => `Completed ${r.manager} dependency check (mode=${r.mode}) in ${r.workingDir}.`,
        (r) => ({ manager: r.manager, mode: r.mode })
      )
  );

  // 60. code_format
  server.registerTool(
    "code_format",
    {
      title: "Format Source Code",
      annotations: WRITE_ANNOTATIONS,
      description:
        "Formats or checks source files using the workspace formatter (auto-detects prettier, eslint --fix, ruff, or black).",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the project directory."),
        paths: z.array(z.string()).optional().describe("Optional relative file or folder paths to format (defaults to '.')."),
        check_only: z.boolean().optional().default(false).describe("Only check formatting without modifying files."),
        formatter: z.enum(["auto", "prettier", "eslint", "ruff", "black"]).optional().default("auto"),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "code_format",
        args.working_dir,
        () =>
          runCodeFormat(
            {
              workingDir: args.working_dir,
              paths: args.paths,
              checkOnly: args.check_only,
              formatter: args.formatter
            },
            deps.config.allowedRoots
          ),
        (r) => `${r.formatter} finished with exit ${r.exitCode ?? "null"} (${r.durationMs}ms).`,
        (r) => ({ formatter: r.formatter, exitCode: r.exitCode })
      )
  );

  // 61. desktop_input
  server.registerTool(
    "desktop_input",
    {
      title: "Control Windows Desktop Window & Input",
      annotations: EXEC_ANNOTATIONS,
      description:
        "Focuses or resizes a visible Windows desktop window, clicks at coordinates (relative to the matched window or screen), or sends keyboard shortcuts/text via SendKeys.",
      inputSchema: {
        action: z.enum(["focus", "resize", "click", "keys"]).describe("Desktop action to perform."),
        window_filter: z.string().optional().describe("Title or process name substring of the target window."),
        x: z.number().int().optional().describe("X coordinate (relative to matched window if window_filter is set)."),
        y: z.number().int().optional().describe("Y coordinate (relative to matched window if window_filter is set)."),
        width: z.number().int().optional().describe("Target window width for action='resize'."),
        height: z.number().int().optional().describe("Target window height for action='resize'."),
        keys: z.string().optional().describe("SendKeys string for action='keys' (e.g. '^1' for Ctrl+1, '{ENTER}')."),
        double_click: z.boolean().optional().default(false),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "desktop_input",
        undefined,
        () =>
          sendDesktopInput({
            action: args.action,
            windowFilter: args.window_filter,
            x: args.x,
            y: args.y,
            width: args.width,
            height: args.height,
            keys: args.keys,
            doubleClick: args.double_click
          }),
        (r) => `desktop_input(${r.action}) on '${r.target}': ${r.detail}`,
        (r) => ({ action: r.action, target: r.target })
      )
  );

  // 62. adb_dumpsys
  server.registerTool(
    "adb_dumpsys",
    {
      title: "Android Dumpsys Performance & System Metrics",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Collects Android system diagnostics via adb shell dumpsys (meminfo, gfxinfo, power, batterystats, activity, or window), optionally scoped to a specific package_name.",
      inputSchema: {
        service: z.enum(["meminfo", "gfxinfo", "power", "batterystats", "activity", "window"]),
        package_name: z.string().optional().describe("Optional Android package name to scope meminfo/gfxinfo."),
        serial: z.string().optional().describe("Optional device serial."),
        max_chars: z.number().int().min(1000).max(60000).optional().default(24000),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "adb_dumpsys",
        undefined,
        () =>
          adbDumpsys({
            service: args.service,
            packageName: args.package_name,
            serial: args.serial,
            maxChars: args.max_chars
          }),
        (r) => `Collected dumpsys ${r.service}${r.packageName ? ` (${r.packageName})` : ""}${r.truncated ? " [truncated]" : ""}.`,
        (r) => ({ service: r.service, packageName: r.packageName, truncated: r.truncated })
      )
  );

  // 63. adb_tap_swipe
  server.registerTool(
    "adb_tap_swipe",
    {
      title: "Android Touch, Swipe & Key Input",
      annotations: EXEC_ANNOTATIONS,
      description:
        "Sends touch tap, swipe gesture, text input, or keyevent (e.g. KEYCODE_BACK, KEYCODE_HOME) to a connected Android device for automated UI testing.",
      inputSchema: {
        action: z.enum(["tap", "swipe", "text", "keyevent"]),
        x: z.number().int().optional().describe("Start X coordinate for tap or swipe."),
        y: z.number().int().optional().describe("Start Y coordinate for tap or swipe."),
        x2: z.number().int().optional().describe("End X coordinate for swipe."),
        y2: z.number().int().optional().describe("End Y coordinate for swipe."),
        duration_ms: z.number().int().min(50).max(5000).optional().default(300),
        text: z.string().optional().describe("Text string for action='text'."),
        keycode: z.string().optional().describe("Android keycode name or number for action='keyevent' (e.g. KEYCODE_BACK)."),
        serial: z.string().optional().describe("Optional device serial."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "adb_tap_swipe",
        undefined,
        () =>
          adbTapSwipe({
            action: args.action,
            x: args.x,
            y: args.y,
            x2: args.x2,
            y2: args.y2,
            durationMs: args.duration_ms,
            text: args.text,
            keycode: args.keycode,
            serial: args.serial
          }),
        (r) => `adb_tap_swipe: ${r.detail}.`,
        (r) => ({ action: r.action })
      )
  );

  // 64. image_inspect_resize
  server.registerTool(
    "image_inspect_resize",
    {
      title: "Inspect, Resize, Crop & Generate App Icons",
      annotations: WRITE_ANNOTATIONS,
      description:
        "Inspects local image dimensions/format/alpha, resizes or crops PNG/JPG/BMP images, or generates multi-resolution Windows .ico and Android mipmap-* launcher icons directly from a source image.",
      inputSchema: {
        action: z.enum(["inspect", "resize", "crop", "to_ico", "to_android_mipmaps"]),
        input_path: z.string().min(1).describe("Absolute path to the source image."),
        output_path: z
          .string()
          .optional()
          .describe("Target file path (or target res/ directory for to_android_mipmaps)."),
        width: z.number().int().min(1).max(8192).optional(),
        height: z.number().int().min(1).max(8192).optional(),
        crop_x: z.number().int().min(0).optional(),
        crop_y: z.number().int().min(0).optional(),
        format: z.enum(["png", "jpg", "bmp"]).optional().default("png"),
        ico_sizes: z.array(z.number().int().min(16).max(256)).optional(),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "image_inspect_resize",
        undefined,
        () =>
          inspectOrTransformImage(
            {
              action: args.action,
              inputPath: args.input_path,
              outputPath: args.output_path,
              width: args.width,
              height: args.height,
              cropX: args.crop_x,
              cropY: args.crop_y,
              format: args.format,
              icoSizes: args.ico_sizes
            },
            deps.config.allowedRoots
          ),
        () => `Completed image_inspect_resize (${args.action}) on ${args.input_path}.`,
        () => ({ action: args.action })
      )
  );

  // 65. json_yaml_patch
  server.registerTool(
    "json_yaml_patch",
    {
      title: "Structured Config Patch & Validator",
      annotations: WRITE_ANNOTATIONS,
      description:
        "Safely reads, sets, deletes, or validates keys inside JSON and key=value (.properties/.env/.prop/.ini) configuration files by dot-separated key_path while preserving indentation and line endings.",
      inputSchema: {
        path: z.string().min(1).describe("Absolute path to the config file."),
        action: z.enum(["get", "set", "delete", "validate"]),
        key_path: z.string().optional().describe("Dot-separated key path (e.g. 'scripts.build' or 'compilerOptions.strict')."),
        value_json: z
          .string()
          .optional()
          .describe("JSON-encoded value for action='set' (e.g. '\"1.2.0\"', 'true', '{\"a\":1}')."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "json_yaml_patch",
        undefined,
        () =>
          patchStructuredConfig(
            {
              path: args.path,
              action: args.action,
              keyPath: args.key_path,
              valueJson: args.value_json
            },
            deps.config.allowedRoots
          ),
        () => `json_yaml_patch(${args.action}) completed on ${args.path}.`,
        () => ({ action: args.action, keyPath: args.key_path })
      )
  );

  // 66. jadx_decompile
  server.registerTool(
    "jadx_decompile",
    {
      title: "Decompile Single APK Class via JADX",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Decompiles a single Java/Kotlin class from an Android APK/DEX file using local jadx CLI without unpacking the entire APK.",
      inputSchema: {
        apk_path: z.string().min(1).describe("Absolute path to the .apk or .dex file."),
        class_name: z.string().min(1).describe("Fully qualified class name (e.g. com.netease.cloudmusic.activity.MainActivity)."),
        max_chars: z.number().int().min(1000).max(100000).optional().default(36000),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "jadx_decompile",
        undefined,
        () =>
          jadxDecompileClass(
            {
              apkPath: args.apk_path,
              className: args.class_name,
              maxChars: args.max_chars
            },
            deps.config.allowedRoots
          ),
        (r) => `Decompiled ${r.className} (${r.source.length} chars${r.truncated ? ", truncated" : ""}).`,
        (r) => ({ className: r.className, truncated: r.truncated })
      )
  );

  // 67. dex_search
  server.registerTool(
    "dex_search",
    {
      title: "Search Strings & Symbols Inside APK DEX",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Searches ASCII class descriptors, method names, and string literals across all classes*.dex entries inside an Android .apk file without requiring jadx.",
      inputSchema: {
        apk_path: z.string().min(1).describe("Absolute path to the .apk file."),
        query: z.string().min(1).describe("Case-insensitive substring to search across DEX files."),
        max_results: z.number().int().min(1).max(200).optional().default(60),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "dex_search",
        undefined,
        () =>
          searchApkDexStrings(
            {
              apkPath: args.apk_path,
              query: args.query,
              maxResults: args.max_results
            },
            deps.config.allowedRoots
          ),
        (r) => `Found ${r.matchCount} DEX match(es) for '${r.query}' across ${r.dexCount} DEX file(s).`,
        (r) => ({ dexCount: r.dexCount, matchCount: r.matchCount })
      )
  );

  // 68. sys_list_processes
  server.registerTool(
    "sys_list_processes",
    {
      title: "List Top Windows Processes",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Lists running Windows processes sorted by memory or CPU usage with PID, name, working set MB, CPU seconds, and window title.",
      inputSchema: {
        sort_by: z.enum(["memory", "cpu"]).optional().default("memory"),
        limit: z.number().int().min(1).max(100).optional().default(25),
        filter: z.string().optional().describe("Optional case-insensitive process name or window title filter."),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "sys_list_processes",
        undefined,
        () =>
          listSystemProcesses({
            sortBy: args.sort_by,
            limit: args.limit,
            filter: args.filter
          }),
        (r) => `Listed top ${r.count} process(es) sorted by ${r.sortBy}.`,
        (r) => ({ count: r.count, sortBy: r.sortBy })
      )
  );

  // 69. env_inspect
  server.registerTool(
    "env_inspect",
    {
      title: "Inspect Environment & Dev Toolchain",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Safely inspects local environment variables (auto-redacting secrets/tokens/keys), PATH entries, and installed dev toolchain versions (node, pnpm, git, python, adb, java, dotnet).",
      inputSchema: {
        filter: z.string().optional().describe("Optional case-insensitive filter for environment variable names."),
        check_toolchain: z.boolean().optional().default(true),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "env_inspect",
        undefined,
        () =>
          inspectEnvironmentAndToolchain({
            filter: args.filter,
            checkToolchain: args.check_toolchain
          }),
        (r) => `Inspected ${r.envCount} environment variable(s) and toolchain versions.`,
        (r) => ({ envCount: r.envCount })
      )
  );

  // 70. log_analyze
  server.registerTool(
    "log_analyze",
    {
      title: "Analyze Large Log Files",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Scans large local log files (up to trailing 10MB), counts error/warning lines, deduplicates recurring error signatures by frequency, and returns matching lines with surrounding context.",
      inputSchema: {
        path: z.string().min(1).describe("Absolute path to the log file."),
        pattern: z.string().optional().describe("Optional regex filter (defaults to common error/exception/fatal keywords)."),
        context_lines: z.number().int().min(0).max(10).optional().default(2),
        max_matches: z.number().int().min(1).max(100).optional().default(30),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "log_analyze",
        undefined,
        () =>
          analyzeLogFile(
            {
              path: args.path,
              pattern: args.pattern,
              contextLines: args.context_lines,
              maxMatches: args.max_matches
            },
            deps.config.allowedRoots
          ),
        (r) => `Analyzed ${r.totalLines} lines (${r.errorLines} errors, ${r.warnLines} warnings, ${r.topSignatures.length} unique signatures).`,
        (r) => ({ totalLines: r.totalLines, errorLines: r.errorLines, warnLines: r.warnLines })
      )
  );

  // 71. fs_watch_changes
  server.registerTool(
    "fs_watch_changes",
    {
      title: "Watch Workspace File Changes",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Watches a directory recursively for a short window (1-30s) and returns all created, modified, or deleted file paths (skipping .git/node_modules/dist).",
      inputSchema: {
        working_dir: z.string().min(1).describe("Absolute path to the directory to watch."),
        duration_seconds: z.number().int().min(1).max(30).optional().default(5),
        max_events: z.number().int().min(10).max(300).optional().default(100),
        thought: THOUGHT_SCHEMA
      }
    },
    (args) =>
      runAudited(
        "fs_watch_changes",
        args.working_dir,
        () =>
          watchDirectoryChanges(
            {
              workingDir: args.working_dir,
              durationSeconds: args.duration_seconds,
              maxEvents: args.max_events
            },
            deps.config.allowedRoots
          ),
        (r) => `Observed ${r.eventCount} file change event(s) in ${r.durationSeconds}s.`,
        (r) => ({ eventCount: r.eventCount, durationSeconds: r.durationSeconds })
      )
  );

  return server;
}

export interface RegisteredToolCatalogItem {
  name: string;
  title: string;
  description: string;
  category: string;
  readOnly: boolean;
  parameters: string[];
}

function inferToolCategory(name: string): string {
  if (
    name.startsWith("fs_") ||
    name.startsWith("code_") ||
    name === "archive_extract" ||
    name === "file_hash" ||
    name === "json_yaml_patch" ||
    name === "log_analyze" ||
    name === "image_inspect_resize"
  ) {
    return "文件与代码";
  }
  if (name.startsWith("git_")) return "Git 版本控制";
  if (name.startsWith("adb_") || name === "apk_inspect" || name === "jadx_decompile" || name === "dex_search") {
    return "Android & ADB";
  }
  if (name.startsWith("browser_") || name.startsWith("desktop_")) return "浏览器与桌面视觉";
  if (
    name.startsWith("plan_") ||
    name.startsWith("memory_") ||
    name.startsWith("checkpoint_") ||
    name === "report_thought"
  ) {
    return "Agent 规划与记忆";
  }
  if (
    name.startsWith("proc_") ||
    name === "run_shell_command" ||
    name === "run_coding_task" ||
    name === "get_task_status" ||
    name === "cancel_task" ||
    name === "list_tasks" ||
    name === "list_models" ||
    name === "list_conversations" ||
    name === "project_diagnostics" ||
    name === "pkg_audit_outdated"
  ) {
    return "引擎、命令与诊断";
  }
  return "系统、网络与数据";
}

let cachedCatalog: RegisteredToolCatalogItem[] | null = null;

export function listRegisteredToolsCatalog(deps: McpBridgeDeps): RegisteredToolCatalogItem[] {
  if (cachedCatalog) return cachedCatalog;
  const items: RegisteredToolCatalogItem[] = [];
  const origProto = McpServer.prototype.registerTool;
  const protoHolder = McpServer.prototype as unknown as {
    registerTool: (...args: unknown[]) => unknown;
  };
  protoHolder.registerTool = function (name: unknown, config: unknown) {
    const toolName = String(name);
    const cfg = (config ?? {}) as {
      title?: string;
      description?: string;
      annotations?: { readOnlyHint?: boolean };
      inputSchema?: Record<string, unknown>;
    };
    items.push({
      name: toolName,
      title: cfg.title || toolName,
      description: cfg.description || "",
      category: inferToolCategory(toolName),
      readOnly: Boolean(cfg.annotations?.readOnlyHint) || toolName === "report_thought",
      parameters: cfg.inputSchema ? Object.keys(cfg.inputSchema) : []
    });
    return undefined;
  };
  try {
    createAntigravityMcpServer(deps);
  } finally {
    McpServer.prototype.registerTool = origProto;
  }
  cachedCatalog = items;
  return items;
}
