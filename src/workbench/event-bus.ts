import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type WorkbenchToolStatus = "running" | "success" | "error";
export type WorkbenchPlanStepStatus = "pending" | "in_progress" | "done" | "failed";

export interface WorkbenchPlanStep {
  id: string;
  title: string;
  status: WorkbenchPlanStepStatus;
  note?: string;
}

export interface WorkbenchTaskPlan {
  title: string;
  workingDir?: string;
  updatedAt: string;
  steps: WorkbenchPlanStep[];
}

export interface WorkbenchEventDiff {
  addedLines: number;
  removedLines: number;
  isNewFile?: boolean;
  diffSnippet?: string;
  truncated?: boolean;
}

export interface WorkbenchToolEvent {
  id: string;
  timestamp: string;
  tool: string;
  status: WorkbenchToolStatus;
  summary: string;
  thought?: string;
  workingDir?: string;
  filePath?: string;
  durationMs?: number;
  argsPreview?: Record<string, unknown>;
  resultPreview?: string;
  outputStream?: string;
  exitCode?: number | null;
  diff?: WorkbenchEventDiff;
  hasImage?: boolean;
  checkpointId?: string;
  turnCheckpointId?: string;
  procId?: string;
  error?: string;
}

export type WorkbenchStreamMessage =
  | { type: "tool_start"; event: WorkbenchToolEvent }
  | { type: "tool_update"; event: WorkbenchToolEvent }
  | { type: "tool_end"; event: WorkbenchToolEvent }
  | { type: "workspace_changed"; workspace: string; recentWorkspaces: string[] }
  | { type: "read_only_changed"; readOnlyMode: boolean }
  | { type: "plan_updated"; plan: WorkbenchTaskPlan | null }
  | {
      type: "file_changed";
      filePath: string;
      workingDir?: string;
      tool: string;
      addedLines?: number;
      removedLines?: number;
      isNewFile?: boolean;
    };

type StreamListener = (msg: WorkbenchStreamMessage) => void;

const MAX_EVENTS = 200;
const MAX_PERSISTED_EVENTS = 100;
const MAX_EVENT_IMAGES = 16;
const MAX_RECENT_WORKSPACES = 12;
const MAX_OUTPUT_STREAM_CHARS = 12_000;

function sanitizePreviewValue(value: unknown, depth = 0): unknown {
  if (depth > 2 || value === null || value === undefined) return value;
  if (typeof value === "string") {
    return value.length > 260 ? `${value.slice(0, 260)}...` : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 10).map((item) => sanitizePreviewValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/token|secret|password|passphrase|authorization/i.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizePreviewValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export class WorkbenchEventBus {
  private readonly events: WorkbenchToolEvent[] = [];
  private readonly eventImages = new Map<string, Buffer>();
  private readonly listeners = new Set<StreamListener>();
  private readonly statePath?: string;
  private readonly historyPath?: string;
  private persistHistoryTimer?: NodeJS.Timeout;
  private currentWorkspace: string;
  private recentWorkspaces: string[] = [];
  private readOnlyMode = false;
  private currentPlan: WorkbenchTaskPlan | null = null;
  private activeTurnCheckpoint: { checkpointId: string; workingDir: string; lastTs: number } | null = null;

  constructor(initialWorkspace?: string, dataDir?: string) {
    const fallback = initialWorkspace ? path.resolve(initialWorkspace) : process.cwd();
    this.currentWorkspace = fallback;
    this.recentWorkspaces = [fallback];
    if (dataDir) {
      this.statePath = path.join(dataDir, "workbench-state.json");
      this.historyPath = path.join(dataDir, "activity-history.json");
      this.loadPersistedWorkspaces();
      this.loadPersistedHistory();
    }
  }

  private loadPersistedWorkspaces(): void {
    if (!this.statePath || !fs.existsSync(this.statePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, "utf8")) as {
        currentWorkspace?: unknown;
        recentWorkspaces?: unknown;
        readOnlyMode?: unknown;
        currentPlan?: unknown;
      };
      if (typeof parsed.readOnlyMode === "boolean") {
        this.readOnlyMode = parsed.readOnlyMode;
      }
      if (
        parsed.currentPlan &&
        typeof parsed.currentPlan === "object" &&
        typeof (parsed.currentPlan as WorkbenchTaskPlan).title === "string" &&
        Array.isArray((parsed.currentPlan as WorkbenchTaskPlan).steps)
      ) {
        this.currentPlan = parsed.currentPlan as WorkbenchTaskPlan;
      }
      const validRecent: string[] = [];
      if (Array.isArray(parsed.recentWorkspaces)) {
        for (const item of parsed.recentWorkspaces) {
          if (typeof item === "string" && item.trim()) {
            const resolved = path.resolve(item.trim());
            if (
              fs.existsSync(resolved) &&
              fs.statSync(resolved).isDirectory() &&
              !validRecent.some((w) => w.toLowerCase() === resolved.toLowerCase())
            ) {
              validRecent.push(resolved);
            }
          }
        }
      }
      if (typeof parsed.currentWorkspace === "string" && parsed.currentWorkspace.trim()) {
        const curResolved = path.resolve(parsed.currentWorkspace.trim());
        if (fs.existsSync(curResolved) && fs.statSync(curResolved).isDirectory()) {
          this.currentWorkspace = curResolved;
          if (!validRecent.some((w) => w.toLowerCase() === curResolved.toLowerCase())) {
            validRecent.unshift(curResolved);
          }
        }
      }
      if (validRecent.length > 0) {
        this.recentWorkspaces = validRecent.slice(0, MAX_RECENT_WORKSPACES);
      }
    } catch {
      // Ignore malformed workbench-state.json
    }
  }

  private loadPersistedHistory(): void {
    if (!this.historyPath || !fs.existsSync(this.historyPath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.historyPath, "utf8")) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed.slice(-MAX_PERSISTED_EVENTS)) {
        if (item && typeof item === "object" && typeof (item as WorkbenchToolEvent).id === "string") {
          const evt = { ...(item as WorkbenchToolEvent) };
          // In-memory screenshot buffers do not survive process restarts
          if (evt.hasImage) evt.hasImage = false;
          if (evt.status === "running") evt.status = "error";
          this.events.push(evt);
        }
      }
    } catch {
      // Ignore malformed activity-history.json
    }
  }

  private schedulePersistHistory(): void {
    if (!this.historyPath) return;
    if (this.persistHistoryTimer) {
      clearTimeout(this.persistHistoryTimer);
    }
    this.persistHistoryTimer = setTimeout(() => {
      this.persistHistoryTimer = undefined;
      this.persistHistoryNow();
    }, 350);
    this.persistHistoryTimer.unref?.();
  }

  private persistHistoryNow(): void {
    if (!this.historyPath) return;
    try {
      fs.mkdirSync(path.dirname(this.historyPath), { recursive: true });
      const snapshot = this.events.slice(-MAX_PERSISTED_EVENTS).map((e) => ({
        ...e,
        hasImage: false
      }));
      const tmp = `${this.historyPath}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(snapshot), "utf8");
      fs.renameSync(tmp, this.historyPath);
    } catch {
      // Ignore persistence failures
    }
  }

  private persistWorkspaces(): void {
    if (!this.statePath) return;
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify(
          {
            currentWorkspace: this.currentWorkspace,
            recentWorkspaces: this.recentWorkspaces,
            readOnlyMode: this.readOnlyMode,
            currentPlan: this.currentPlan
          },
          null,
          2
        ),
        "utf8"
      );
      fs.renameSync(tmp, this.statePath);
    } catch {
      // Ignore persistence failures
    }
  }

  getCurrentWorkspace(): string {
    return this.currentWorkspace;
  }

  getRecentWorkspaces(): string[] {
    return [...this.recentWorkspaces];
  }

  isReadOnlyMode(): boolean {
    return this.readOnlyMode;
  }

  setReadOnlyMode(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.readOnlyMode === next) return;
    this.readOnlyMode = next;
    this.persistWorkspaces();
    this.broadcast({
      type: "read_only_changed",
      readOnlyMode: this.readOnlyMode
    });
  }

  getPlan(): WorkbenchTaskPlan | null {
    return this.currentPlan
      ? {
          ...this.currentPlan,
          steps: this.currentPlan.steps.map((s) => ({ ...s }))
        }
      : null;
  }

  setPlan(options: {
    title: string;
    workingDir?: string;
    steps: Array<{ id?: string; title: string; status?: WorkbenchPlanStepStatus; note?: string }>;
  }): WorkbenchTaskPlan {
    const steps: WorkbenchPlanStep[] = options.steps.map((s, idx) => ({
      id: (s.id && s.id.trim()) || `step_${idx + 1}`,
      title: s.title.trim(),
      status: s.status ?? "pending",
      note: s.note?.trim() || undefined
    }));
    this.currentPlan = {
      title: options.title.trim() || "当前任务计划",
      workingDir: options.workingDir ? path.resolve(options.workingDir) : this.currentWorkspace,
      updatedAt: new Date().toISOString(),
      steps
    };
    this.persistWorkspaces();
    this.broadcast({ type: "plan_updated", plan: this.getPlan() });
    return this.getPlan()!;
  }

  updatePlanStep(options: {
    stepId: string;
    status: WorkbenchPlanStepStatus;
    note?: string;
  }): WorkbenchTaskPlan | null {
    if (!this.currentPlan) return null;
    const step = this.currentPlan.steps.find((s) => s.id === options.stepId);
    if (!step) return null;
    step.status = options.status;
    if (options.note !== undefined) {
      step.note = options.note.trim() || undefined;
    }
    this.currentPlan.updatedAt = new Date().toISOString();
    this.persistWorkspaces();
    this.broadcast({ type: "plan_updated", plan: this.getPlan() });
    return this.getPlan();
  }

  clearPlan(): void {
    this.currentPlan = null;
    this.persistWorkspaces();
    this.broadcast({ type: "plan_updated", plan: null });
  }

  resetTurnCheckpoint(): void {
    this.activeTurnCheckpoint = null;
  }

  getOrCreateTurnCheckpointId(workingDir: string): string {
    const resolved = path.resolve(workingDir);
    const now = Date.now();
    const IDLE_NEW_TURN_MS = 90_000;
    if (
      this.activeTurnCheckpoint &&
      this.activeTurnCheckpoint.workingDir.toLowerCase() === resolved.toLowerCase() &&
      now - this.activeTurnCheckpoint.lastTs < IDLE_NEW_TURN_MS
    ) {
      this.activeTurnCheckpoint.lastTs = now;
      return this.activeTurnCheckpoint.checkpointId;
    }
    const checkpointId = `turn_${now.toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    this.activeTurnCheckpoint = {
      checkpointId,
      workingDir: resolved,
      lastTs: now
    };
    return checkpointId;
  }

  setWorkspace(dir: string): void {
    const resolved = path.resolve(dir);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return;
    }
    const prev = this.currentWorkspace;
    this.currentWorkspace = resolved;
    this.recentWorkspaces = [
      resolved,
      ...this.recentWorkspaces.filter((w) => w.toLowerCase() !== resolved.toLowerCase())
    ].slice(0, MAX_RECENT_WORKSPACES);
    this.persistWorkspaces();

    if (prev.toLowerCase() !== resolved.toLowerCase()) {
      this.broadcast({
        type: "workspace_changed",
        workspace: this.currentWorkspace,
        recentWorkspaces: this.getRecentWorkspaces()
      });
    }
  }

  getEvents(limit = 120): WorkbenchToolEvent[] {
    const safeLimit = Math.max(1, Math.min(MAX_EVENTS, limit));
    return this.events.slice(-safeLimit);
  }

  clearEvents(): void {
    this.events.length = 0;
    this.eventImages.clear();
    this.persistHistoryNow();
  }

  setEventImage(eventId: string, pngBuffer: Buffer): void {
    const event = this.events.find((e) => e.id === eventId);
    if (!event) return;
    this.eventImages.set(eventId, pngBuffer);
    if (this.eventImages.size > MAX_EVENT_IMAGES) {
      const oldestKey = this.eventImages.keys().next().value;
      if (oldestKey) {
        this.eventImages.delete(oldestKey);
      }
    }
    event.hasImage = true;
    this.broadcast({ type: "tool_update", event });
  }

  getEventImage(eventId: string): Buffer | undefined {
    return this.eventImages.get(eventId);
  }

  updateEvent(eventId: string, patch: Partial<WorkbenchToolEvent>): void {
    const event = this.events.find((e) => e.id === eventId);
    if (!event) return;
    Object.assign(event, patch);
    this.broadcast({ type: "tool_update", event });
    this.schedulePersistHistory();
  }

  subscribe(listener: StreamListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private broadcast(msg: WorkbenchStreamMessage): void {
    for (const listener of this.listeners) {
      try {
        listener(msg);
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  recordToolStart(params: {
    tool: string;
    summary: string;
    thought?: string;
    workingDir?: string;
    filePath?: string;
    args?: Record<string, unknown>;
  }): WorkbenchToolEvent {
    const event: WorkbenchToolEvent = {
      id: `evt_${crypto.randomBytes(6).toString("hex")}`,
      timestamp: new Date().toISOString(),
      tool: params.tool,
      status: "running",
      summary: params.summary,
      thought: params.thought?.trim() || undefined,
      workingDir: params.workingDir,
      filePath: params.filePath,
      argsPreview: params.args
        ? (sanitizePreviewValue(params.args) as Record<string, unknown>)
        : undefined
    };

    this.events.push(event);
    if (this.events.length > MAX_EVENTS) {
      const removed = this.events.splice(0, this.events.length - MAX_EVENTS);
      for (const r of removed) {
        this.eventImages.delete(r.id);
      }
    }

    if (params.workingDir) {
      this.setWorkspace(params.workingDir);
    }

    this.broadcast({ type: "tool_start", event });
    return event;
  }

  recordToolUpdate(
    id: string,
    update: {
      summary?: string;
      thought?: string;
      diff?: WorkbenchEventDiff;
      outputChunk?: string;
      exitCode?: number | null;
      checkpointId?: string;
      procId?: string;
    }
  ): void {
    const event = this.events.find((e) => e.id === id);
    if (!event) return;

    if (update.summary !== undefined) {
      event.summary = update.summary;
    }
    if (update.thought !== undefined && update.thought.trim()) {
      event.thought = update.thought.trim();
    }
    if (update.diff !== undefined) {
      event.diff = update.diff;
    }
    if (update.exitCode !== undefined) {
      event.exitCode = update.exitCode;
    }
    if (update.checkpointId !== undefined) {
      event.checkpointId = update.checkpointId;
    }
    if (update.procId !== undefined) {
      event.procId = update.procId;
    }
    if (update.outputChunk) {
      const next = (event.outputStream ?? "") + update.outputChunk;
      event.outputStream =
        next.length > MAX_OUTPUT_STREAM_CHARS
          ? next.slice(next.length - MAX_OUTPUT_STREAM_CHARS)
          : next;
    }

    this.broadcast({ type: "tool_update", event });
  }

  recordToolEnd(
    id: string,
    update: {
      status: "success" | "error";
      durationMs: number;
      resultPreview?: string;
      diff?: WorkbenchEventDiff;
      exitCode?: number | null;
      error?: string;
    }
  ): void {
    const event = this.events.find((e) => e.id === id);
    if (!event) return;

    event.status = update.status;
    event.durationMs = update.durationMs;
    if (update.resultPreview) {
      event.resultPreview =
        update.resultPreview.length > 600
          ? `${update.resultPreview.slice(0, 600)}...`
          : update.resultPreview;
    }
    if (update.diff) {
      event.diff = update.diff;
    }
    if (update.exitCode !== undefined) {
      event.exitCode = update.exitCode;
    }
    if (update.error) {
      event.error = update.error;
    }

    this.broadcast({ type: "tool_end", event });
    this.schedulePersistHistory();

    if (
      update.status === "success" &&
      (event.tool === "fs_edit_file" ||
        event.tool === "fs_multi_edit" ||
        event.tool === "fs_write_file" ||
        event.tool === "fs_move_file" ||
        event.tool === "fs_delete_file" ||
        event.tool === "checkpoint_restore" ||
        event.tool === "git_revert" ||
        event.tool === "git_commit") &&
      event.filePath
    ) {
      this.broadcast({
        type: "file_changed",
        filePath: event.filePath,
        workingDir: event.workingDir ?? this.currentWorkspace,
        tool: event.tool,
        addedLines: event.diff?.addedLines,
        removedLines: event.diff?.removedLines,
        isNewFile: event.diff?.isNewFile
      });
    }
  }
}
