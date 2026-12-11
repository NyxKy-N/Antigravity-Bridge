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
  status: "running" | "success" | "error";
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

export interface ProjectMemorySnapshot {
  workingDir: string;
  rulesPath: string;
  memoryPath: string;
  rules: string;
  memory: string;
  rulesExists: boolean;
  memoryExists: boolean;
}

export interface ManagedProcessInfo {
  procId: string;
  name?: string;
  pid: number | null;
  command: string;
  workingDir: string;
  status: "running" | "exited" | "stopped" | "error";
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  bufferedLines: number;
}

export interface ParsedGitFile {
  path: string;
  indexStatus: string;
  workTreeStatus: string;
  statusLabel: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  addedLines?: number;
  removedLines?: number;
}

export interface GitState {
  isGitRepo: boolean;
  branch: string;
  files: ParsedGitFile[];
}

export interface TaskRecord {
  taskId: string;
  status: "running" | "completed" | "failed" | "cancelled";
  promptPreview?: string;
  workingDir?: string;
  createdAt?: string;
}

export interface SessionFileChange {
  filePath: string;
  relPath: string;
  fileName: string;
  addedLines: number;
  removedLines: number;
  editsCount: number;
  isNewFile: boolean;
  lastTimestamp: string;
  lastDiff?: WorkbenchEventDiff;
}

export type MainTab = "stream" | "changes" | "tools" | "bridge";
export type StreamFilter = "all" | "edits" | "commands" | "thoughts";

export interface ToolCatalogItem {
  name: string;
  title: string;
  description: string;
  category: string;
  readOnly: boolean;
  parameters: string[];
  calls: number;
  errors: number;
  lastUsedAt: string | null;
}

export interface ToolCatalogResponse {
  total: number;
  readOnlyCount: number;
  writeExecCount: number;
  readOnlyMode: boolean;
  tools: ToolCatalogItem[];
}

export function normalizePath(p: string): string {
  return String(p || "").replace(/\//g, "\\");
}

export function baseName(p: string): string {
  const parts = normalizePath(p).split("\\").filter(Boolean);
  return parts[parts.length - 1] || p;
}

export function relativeToWorkspace(fullPath: string, workspace: string): string {
  if (!workspace || !fullPath) return fullPath;
  const normFull = normalizePath(fullPath);
  const normWs = normalizePath(workspace).replace(/\\+$/, "");
  if (normFull.toLowerCase().startsWith(`${normWs.toLowerCase()}\\`)) {
    return normFull.slice(normWs.length + 1);
  }
  return normFull;
}

export function formatDuration(ms?: number): string {
  if (ms === undefined || ms === null) return "";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatTimeShort(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "";
  }
}

export function isEditTool(tool: string): boolean {
  return (
    tool === "fs_edit_file" ||
    tool === "fs_multi_edit" ||
    tool === "fs_write_file" ||
    tool === "fs_move_file" ||
    tool === "fs_delete_file"
  );
}

export function isCommandTool(tool: string): boolean {
  return (
    tool === "run_shell_command" ||
    tool === "run_coding_task" ||
    tool === "proc_start" ||
    tool === "proc_stop" ||
    tool === "adb_shell" ||
    tool === "project_diagnostics"
  );
}

export function isReadExploreTool(tool: string): boolean {
  return (
    tool === "fs_read_file" ||
    tool === "fs_list_dir" ||
    tool === "fs_search" ||
    tool === "fs_find_files" ||
    tool === "code_outline" ||
    tool === "code_find_references" ||
    tool === "file_hash" ||
    tool === "git_inspect" ||
    tool === "git_log" ||
    tool === "list_tasks" ||
    tool === "list_models" ||
    tool === "list_conversations" ||
    tool === "get_task_status" ||
    tool === "proc_read_logs" ||
    tool === "adb_devices" ||
    tool === "adb_logcat" ||
    tool === "adb_ui_dump" ||
    tool === "adb_dumpsys" ||
    tool === "net_list_ports" ||
    tool === "desktop_list_windows" ||
    tool === "sys_hardware_info" ||
    tool === "sys_list_processes" ||
    tool === "env_inspect" ||
    tool === "apk_inspect" ||
    tool === "jadx_decompile" ||
    tool === "dex_search" ||
    tool === "log_analyze" ||
    tool === "fs_watch_changes" ||
    tool === "web_fetch_markdown" ||
    tool === "pkg_audit_outdated"
  );
}
