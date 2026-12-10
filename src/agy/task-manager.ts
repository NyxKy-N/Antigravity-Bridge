import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createLogger } from "../logger.js";
import type {
  ExecutionMode,
  ParsedAgyEvent,
  TaskProgressEntry,
  TaskRecord,
  TaskStatus
} from "../types.js";
import type { AgyRunner, AgyTaskHandle } from "./agy-runner.js";
import { validateWorkingDir } from "./binary-locator.js";

const log = createLogger("task-manager");

const MAX_PERSISTED_TASKS = 200;
const MAX_PROGRESS_ENTRIES = 40;
const MAX_STREAMING_TAIL_CHARS = 8_000;

export interface StartTaskParams {
  prompt: string;
  workingDir: string;
  mode?: ExecutionMode;
  autoApprove?: boolean;
  sandbox?: boolean;
  conversationId?: string;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  addDirs?: string[];
  openIdeOnComplete?: boolean;
}

export interface IdeOpener {
  open(options: {
    path: string;
    line?: number;
    column?: number;
    newWindow?: boolean;
  }): Promise<{ ok: boolean; message: string }>;
}

interface ActiveTaskState {
  handle: AgyTaskHandle;
  stderrLines: string[];
  waiters: Set<() => void>;
}

export class TaskManager {
  private readonly tasksFile: string;
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly active = new Map<string, ActiveTaskState>();

  constructor(
    private readonly dataDir: string,
    private readonly runner: AgyRunner,
    private readonly allowedRoots: string[],
    private readonly ideOpener?: IdeOpener
  ) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.tasksFile = path.join(dataDir, "tasks.json");
    this.loadPersistedTasks();
  }

  private loadPersistedTasks(): void {
    if (!fs.existsSync(this.tasksFile)) {
      return;
    }
    try {
      const raw = fs.readFileSync(this.tasksFile, "utf8");
      const list = JSON.parse(raw) as TaskRecord[];
      if (!Array.isArray(list)) {
        return;
      }
      for (const item of list) {
        if (!item || typeof item.taskId !== "string") {
          continue;
        }
        // Any task that was "running" in a previous server process is no longer alive.
        if (item.status === "running") {
          item.status = "failed";
          item.errorText = item.errorText || "Server restarted before task completed.";
          item.finishedAt = item.finishedAt || new Date().toISOString();
        }
        this.tasks.set(item.taskId, item);
      }
    } catch (err) {
      log.warn("Failed to load persisted tasks.json", {
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  private persistTasks(): void {
    const sorted = Array.from(this.tasks.values())
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, MAX_PERSISTED_TASKS);

    // Keep in-memory map bounded as well (without dropping running tasks)
    if (this.tasks.size > MAX_PERSISTED_TASKS) {
      const keepIds = new Set(sorted.map((t) => t.taskId));
      for (const [id, rec] of this.tasks.entries()) {
        if (!keepIds.has(id) && rec.status !== "running") {
          this.tasks.delete(id);
        }
      }
    }

    try {
      const tmpPath = `${this.tasksFile}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(sorted, null, 2), "utf8");
      fs.renameSync(tmpPath, this.tasksFile);
    } catch (err) {
      log.warn("Failed to persist tasks.json", {
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  private pushProgress(record: TaskRecord, entry: TaskProgressEntry): void {
    record.progress.push(entry);
    if (record.progress.length > MAX_PROGRESS_ENTRIES) {
      record.progress.splice(0, record.progress.length - MAX_PROGRESS_ENTRIES);
    }
    record.updatedAt = entry.timestamp;
  }

  private appendStreamingTail(record: TaskRecord, delta: string): void {
    if (!delta) {
      return;
    }
    const combined = record.streamingTextTail + delta;
    record.streamingTextTail =
      combined.length > MAX_STREAMING_TAIL_CHARS
        ? combined.slice(combined.length - MAX_STREAMING_TAIL_CHARS)
        : combined;
  }

  private notifyWaiters(taskId: string): void {
    const state = this.active.get(taskId);
    if (!state) {
      return;
    }
    for (const resolve of state.waiters) {
      resolve();
    }
    state.waiters.clear();
  }

  startTask(params: StartTaskParams): TaskRecord {
    const workingDir = validateWorkingDir(params.workingDir, this.allowedRoots);
    const validatedAddDirs = params.addDirs?.map((dir) =>
      validateWorkingDir(dir, this.allowedRoots)
    );

    const mode: ExecutionMode = params.mode ?? "auto";
    const autoApprove = params.autoApprove ?? true;
    const sandbox = params.sandbox ?? false;

    const taskId = `task_${crypto.randomBytes(6).toString("hex")}`;
    const now = new Date().toISOString();

    const record: TaskRecord = {
      taskId,
      status: "running",
      workingDir,
      promptPreview:
        params.prompt.length > 200
          ? `${params.prompt.slice(0, 200)}...`
          : params.prompt,
      mode,
      autoApprove,
      sandbox,
      model: params.model,
      effort: params.effort,
      conversationId: params.conversationId,
      createdAt: now,
      updatedAt: now,
      responseText: "",
      streamingTextTail: "",
      progress: [
        {
          timestamp: now,
          state: "STARTING",
          message: `Launching agy in ${workingDir}`
        }
      ]
    };

    const state: ActiveTaskState = {
      handle: { kill: async () => {} },
      stderrLines: [],
      waiters: new Set()
    };

    this.tasks.set(taskId, record);
    this.active.set(taskId, state);

    const handleEvent = (event: ParsedAgyEvent): void => {
      const ts = new Date().toISOString();
      if (event.type === "init") {
        if (event.conversationId) {
          record.conversationId = event.conversationId;
        }
        if (event.model) {
          record.model = event.model;
        }
        this.pushProgress(record, {
          timestamp: ts,
          stepType: "init",
          state: "ACTIVE",
          message: `Session ${record.conversationId || "(pending)"} initialized (${record.model || "default"})`
        });
        this.persistTasks();
        return;
      }

      if (event.type === "step_update") {
        if (event.conversationId && !record.conversationId) {
          record.conversationId = event.conversationId;
        }
        if (event.textDelta) {
          this.appendStreamingTail(record, event.textDelta);
        }
        if (event.usage) {
          record.usage = event.usage;
        }
        const last = record.progress[record.progress.length - 1];
        const isDuplicateActiveDelta =
          last &&
          last.stepIndex === event.stepIndex &&
          last.stepType === event.stepType &&
          last.state === "ACTIVE" &&
          event.state === "ACTIVE";
        if (!isDuplicateActiveDelta) {
          this.pushProgress(record, {
            timestamp: ts,
            stepIndex: event.stepIndex,
            stepType: event.stepType,
            state: event.state,
            message: event.textDelta
              ? event.textDelta.slice(0, 140).trim()
              : undefined
          });
        } else {
          record.updatedAt = ts;
        }
        return;
      }

      if (event.type === "result") {
        if (event.conversationId) {
          record.conversationId = event.conversationId;
        }
        record.responseText = event.response || record.streamingTextTail;
        record.durationSeconds = event.durationSeconds;
        record.numTurns = event.numTurns;
        record.usage = event.usage ?? record.usage;
        if (event.status === "ERROR" || event.error) {
          record.errorText = event.error || "agy reported an error result.";
        }
        this.pushProgress(record, {
          timestamp: ts,
          stepType: "result",
          state: event.status,
          message: event.error ? event.error.slice(0, 180) : "Result received"
        });
        return;
      }

      if (event.line) {
        this.pushProgress(record, {
          timestamp: ts,
          stepType: "stdout",
          message: event.line.slice(0, 200)
        });
      }
    };

    const finalize = async (
      status: TaskStatus,
      exitCode: number | null,
      extraError?: string
    ): Promise<void> => {
      if (record.status !== "running") {
        // Already finalized (e.g. cancelled)
        this.notifyWaiters(taskId);
        this.active.delete(taskId);
        return;
      }

      const finishedAt = new Date().toISOString();
      record.status = status;
      record.exitCode = exitCode;
      record.finishedAt = finishedAt;
      record.updatedAt = finishedAt;
      if (!record.responseText && record.streamingTextTail) {
        record.responseText = record.streamingTextTail;
      }
      if (extraError) {
        record.errorText = record.errorText
          ? `${record.errorText}\n${extraError}`
          : extraError;
      }
      if (status === "failed" && !record.errorText && state.stderrLines.length > 0) {
        record.errorText = state.stderrLines.slice(-15).join("\n");
      }

      if (status === "completed" && params.openIdeOnComplete && this.ideOpener) {
        try {
          const ideResult = await this.ideOpener.open({ path: workingDir });
          record.ideOpened = ideResult.ok;
          if (!ideResult.ok) {
            record.ideOpenError = ideResult.message;
          }
        } catch (err) {
          record.ideOpened = false;
          record.ideOpenError = err instanceof Error ? err.message : String(err);
        }
      }

      this.persistTasks();
      this.notifyWaiters(taskId);
      this.active.delete(taskId);
    };

    try {
      const handle = this.runner.spawnTask({
        prompt: params.prompt,
        workingDir,
        mode,
        autoApprove,
        sandbox,
        conversationId: params.conversationId,
        model: params.model,
        effort: params.effort,
        addDirs: validatedAddDirs,
        onEvent: handleEvent,
        onStderr: (line) => {
          state.stderrLines.push(line);
          if (state.stderrLines.length > 50) {
            state.stderrLines.shift();
          }
        },
        onExit: (code) => {
          const ok = code === 0 && !record.errorText;
          void finalize(ok ? "completed" : "failed", code);
        },
        onError: (err) => {
          void finalize("failed", null, err.message);
        }
      });

      state.handle = handle;
      record.pid = handle.pid;
      this.persistTasks();
      return this.snapshot(record);
    } catch (err) {
      this.active.delete(taskId);
      this.tasks.delete(taskId);
      throw err;
    }
  }

  async waitForTask(taskId: string, waitSeconds: number): Promise<TaskRecord | undefined> {
    const existing = this.tasks.get(taskId);
    if (!existing) {
      return undefined;
    }
    if (existing.status !== "running" || waitSeconds <= 0) {
      return this.snapshot(existing);
    }

    const state = this.active.get(taskId);
    if (!state) {
      return this.snapshot(existing);
    }

    const clampedMs = Math.min(45_000, Math.max(0, Math.floor(waitSeconds * 1000)));
    await new Promise<void>((resolve) => {
      let settled = false;
      const onDone = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          state.waiters.delete(onDone);
          resolve();
        }
      };
      const timer = setTimeout(onDone, clampedMs);
      state.waiters.add(onDone);

      // Re-check in case task completed between check and waiter registration
      if (existing.status !== "running") {
        onDone();
      }
    });

    return this.snapshot(existing);
  }

  async getTask(taskId: string, waitSeconds = 0): Promise<TaskRecord | undefined> {
    if (waitSeconds > 0) {
      return this.waitForTask(taskId, waitSeconds);
    }
    const existing = this.tasks.get(taskId);
    return existing ? this.snapshot(existing) : undefined;
  }

  async cancelTask(taskId: string): Promise<TaskRecord | undefined> {
    const record = this.tasks.get(taskId);
    if (!record) {
      return undefined;
    }
    if (record.status !== "running") {
      return this.snapshot(record);
    }

    const state = this.active.get(taskId);
    const finishedAt = new Date().toISOString();
    record.status = "cancelled";
    record.finishedAt = finishedAt;
    record.updatedAt = finishedAt;
    record.errorText = "Cancelled by user/MCP client.";
    this.pushProgress(record, {
      timestamp: finishedAt,
      stepType: "cancelled",
      state: "CANCELLED",
      message: "Task cancelled"
    });

    if (state) {
      try {
        await state.handle.kill();
      } catch (err) {
        log.warn("Error killing task process", {
          taskId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
      this.notifyWaiters(taskId);
      this.active.delete(taskId);
    }

    this.persistTasks();
    return this.snapshot(record);
  }

  listTasks(limit = 20, statusFilter?: TaskStatus): TaskRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    return Array.from(this.tasks.values())
      .filter((t) => (!statusFilter ? true : t.status === statusFilter))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, safeLimit)
      .map((t) => this.snapshot(t));
  }

  getActiveTaskCount(): number {
    return this.active.size;
  }

  async shutdownAll(): Promise<void> {
    const activeIds = Array.from(this.active.keys());
    await Promise.all(activeIds.map((id) => this.cancelTask(id)));
  }

  private snapshot(record: TaskRecord): TaskRecord {
    return {
      ...record,
      progress: record.progress.slice(),
      usage: record.usage ? { ...record.usage } : undefined
    };
  }
}
