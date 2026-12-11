import { useEffect, useState } from "react";
import {
  Brain,
  Camera,
  ChevronDown,
  ChevronRight,
  Copy,
  Check,
  ExternalLink,
  FileCode2,
  FilePlus2,
  FolderSearch,
  History,
  Terminal,
  AlertCircle,
  CheckCircle2,
  Loader2,
  Sparkles,
  Square,
  FileText,
  Undo2
} from "lucide-react";
import {
  baseName,
  formatDuration,
  formatTimeShort,
  isCommandTool,
  isEditTool,
  relativeToWorkspace,
  type WorkbenchToolEvent
} from "../types";
import { DiffViewer } from "./DiffViewer";

export interface ExpandSignal {
  mode: "expand" | "collapse";
  seq: number;
}

interface ActivityItemProps {
  event: WorkbenchToolEvent;
  workspace: string;
  expandSignal?: ExpandSignal;
  onOpenInIde: (path: string) => void;
  onPreviewImage: (url: string, title: string) => void;
  onRestoreCheckpoint: (checkpointId: string) => void;
  onInspectProcess: (procId: string) => void;
  onStopProcess: (procId: string) => void;
  onCopyDiff: (diffText: string) => void;
  onCopyError?: (text: string) => void;
  onRevertFile?: (filePath: string) => void;
}

export function ActivityItem({
  event,
  workspace,
  expandSignal,
  onOpenInIde,
  onPreviewImage,
  onRestoreCheckpoint,
  onInspectProcess,
  onStopProcess,
  onCopyDiff,
  onCopyError,
  onRevertFile
}: ActivityItemProps) {
  const isThoughtOnly = event.tool === "report_thought";
  const isEdit = isEditTool(event.tool);
  const isCmd = isCommandTool(event.tool);
  const isScreenshot =
    event.tool === "browser_screenshot" ||
    event.tool === "browser_interact" ||
    event.tool === "adb_screencap" ||
    event.tool === "desktop_screenshot";
  const isCheckpoint = event.tool === "checkpoint_create";

  const [expanded, setExpanded] = useState<boolean>(
    isThoughtOnly ||
      event.status === "error" ||
      (isCmd && event.status === "running") ||
      (isScreenshot && Boolean(event.hasImage))
  );
  const [thoughtOpen, setThoughtOpen] = useState<boolean>(true);
  const [copied, setCopied] = useState(false);
  const [copiedErr, setCopiedErr] = useState(false);

  useEffect(() => {
    if (!expandSignal || expandSignal.seq === 0) return;
    setExpanded(expandSignal.mode === "expand");
  }, [expandSignal]);

  useEffect(() => {
    if (isScreenshot && event.hasImage) {
      setExpanded(true);
    }
  }, [isScreenshot, event.hasImage]);

  const relPath = event.filePath ? relativeToWorkspace(event.filePath, workspace) : "";
  const fileLabel = event.filePath ? baseName(event.filePath) : "";
  const dirPrefix =
    relPath && relPath !== fileLabel
      ? relPath.slice(0, Math.max(0, relPath.length - fileLabel.length))
      : "";

  const handleCopyDiff = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!event.diff?.diffSnippet) return;
    onCopyDiff(event.diff.diffSnippet);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  // 1. Standalone Thought Card
  if (isThoughtOnly) {
    return (
      <div className="ag-thought-card">
        <button
          type="button"
          className="ag-thought-head"
          onClick={() => setExpanded((v) => !v)}
        >
          <span className="ag-thought-icon">
            <Brain size={14} />
          </span>
          <span className="ag-thought-title">{event.summary || "思考过程"}</span>
          <span className="ag-meta-time">{formatTimeShort(event.timestamp)}</span>
          <span className="ag-chevron">
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
        </button>
        {expanded && event.thought && (
          <div className="ag-thought-body">{event.thought}</div>
        )}
      </div>
    );
  }

  // 2. File Edit / Create / Move / Delete Pill Card (xxxx.file +n -n / RENAMED / DELETED)
  if (isEdit) {
    const added = event.diff?.addedLines ?? 0;
    const removed = event.diff?.removedLines ?? 0;
    const isNew = Boolean(event.diff?.isNewFile);
    const isMove = event.tool === "fs_move_file";
    const isDelete = event.tool === "fs_delete_file";
    const hasDiff = Boolean(event.diff?.diffSnippet);

    return (
      <div className={`ag-step-wrap ${event.status === "running" ? "is-running" : ""}`}>
        {event.thought && (
          <div className="ag-inline-thought">
            <button
              type="button"
              className="ag-inline-thought-toggle"
              onClick={() => setThoughtOpen((v) => !v)}
            >
              <Sparkles size={12} />
              <span>思考</span>
              {thoughtOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
            {thoughtOpen && <p className="ag-inline-thought-text">{event.thought}</p>}
          </div>
        )}

        <div className={`ag-file-card ${event.status}`}>
          <div
            className="ag-file-card-head"
            role="button"
            tabIndex={0}
            onClick={() => setExpanded((v) => !v)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setExpanded((v) => !v);
              }
            }}
          >
            <span className="ag-status-dot">
              {event.status === "running" ? (
                <Loader2 size={14} className="spin" />
              ) : event.status === "error" || isDelete ? (
                <AlertCircle size={14} className="icon-err" />
              ) : isNew ? (
                <FilePlus2 size={14} className="icon-new" />
              ) : (
                <FileCode2 size={14} className="icon-edit" />
              )}
            </span>

            <div className="ag-file-name-group" title={event.filePath || event.summary}>
              <span className="ag-file-name">
                {isMove ? event.summary : fileLabel || event.summary}
              </span>
              {!isMove && dirPrefix && <span className="ag-file-dir">{dirPrefix}</span>}
              {isNew && <span className="ag-badge-new">NEW</span>}
              {isMove && <span className="ag-badge-renamed">RENAMED</span>}
              {isDelete && <span className="ag-badge-deleted">DELETED</span>}
            </div>

            <div className="ag-diff-counters">
              {event.status === "running" ? (
                <span className="ag-running-label">处理中...</span>
              ) : isMove || isDelete ? null : (
                <>
                  {added > 0 && <span className="ag-stat-add">+{added}</span>}
                  {removed > 0 && <span className="ag-stat-del">-{removed}</span>}
                  {added === 0 && removed === 0 && event.status === "success" && (
                    <span className="ag-stat-zero">无变化</span>
                  )}
                </>
              )}
            </div>

            <span className="ag-meta-duration">{formatDuration(event.durationMs)}</span>

            {hasDiff && (
              <button
                type="button"
                className="ag-icon-btn"
                title="复制 Diff 补丁"
                onClick={handleCopyDiff}
              >
                {copied ? <Check size={13} className="icon-ok" /> : <Copy size={13} />}
              </button>
            )}

            {event.filePath && onRevertFile && event.status === "success" && !isMove && !isDelete && (
              <button
                type="button"
                className="ag-icon-btn danger-hover"
                title="撤销此文件改动（Git Revert）"
                onClick={(e) => {
                  e.stopPropagation();
                  onRevertFile(event.filePath!);
                }}
              >
                <Undo2 size={13} />
              </button>
            )}

            {event.filePath && !isDelete && (
              <button
                type="button"
                className="ag-icon-btn"
                title="在 Antigravity IDE 中打开"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenInIde(event.filePath!);
                }}
              >
                <ExternalLink size={13} />
              </button>
            )}

            <span className="ag-chevron">
              {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </span>
          </div>

          {expanded && (
            <div className="ag-file-card-body">
              {event.error ? (
                <div className="ag-error-box">{event.error}</div>
              ) : hasDiff ? (
                <DiffViewer
                  diffText={event.diff!.diffSnippet!}
                  truncated={event.diff!.truncated}
                />
              ) : (
                <div className="ag-empty-detail">
                  {event.resultPreview ||
                    (isMove
                      ? `已移动：${event.summary}`
                      : isDelete
                        ? `已删除：${event.filePath}`
                        : "暂无行级差异详情")}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  // 3. Screenshot Card (browser_screenshot / browser_interact / adb_screencap / desktop_screenshot)
  if (isScreenshot) {
    const imgUrl = event.hasImage ? `/api/workbench/event-image/${encodeURIComponent(event.id)}` : "";
    const title =
      event.tool === "adb_screencap"
        ? `Android 截屏 · ${event.summary}`
        : event.tool === "desktop_screenshot"
          ? `桌面窗口截屏 · ${event.summary}`
          : `页面截图 · ${event.summary}`;
    return (
      <div className={`ag-step-wrap ${event.status === "running" ? "is-running" : ""}`}>
        {event.thought && (
          <div className="ag-inline-thought">
            <button
              type="button"
              className="ag-inline-thought-toggle"
              onClick={() => setThoughtOpen((v) => !v)}
            >
              <Sparkles size={12} />
              <span>思考</span>
              {thoughtOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
            {thoughtOpen && <p className="ag-inline-thought-text">{event.thought}</p>}
          </div>
        )}

        <div className={`ag-file-card ${event.status}`}>
          <div
            className="ag-file-card-head"
            role="button"
            tabIndex={0}
            onClick={() => setExpanded((v) => !v)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setExpanded((v) => !v);
              }
            }}
          >
            <span className="ag-status-dot">
              {event.status === "running" ? (
                <Loader2 size={14} className="spin" />
              ) : event.status === "error" ? (
                <AlertCircle size={14} className="icon-err" />
              ) : (
                <Camera size={14} className="icon-edit" />
              )}
            </span>
            <div className="ag-file-name-group" title={event.summary}>
              <span className="ag-file-name">{title}</span>
            </div>
            <span className="ag-meta-duration">{formatDuration(event.durationMs)}</span>
            <span className="ag-chevron">
              {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </span>
          </div>

          {expanded && (
            <div className="ag-file-card-body">
              {event.error ? (
                <div className="ag-error-box">{event.error}</div>
              ) : imgUrl ? (
                <div className="ag-shot-preview-wrap">
                  <button
                    type="button"
                    className="ag-shot-thumb-btn"
                    title="点击放大查看高清截图"
                    onClick={() => onPreviewImage(imgUrl, title)}
                  >
                    <img src={imgUrl} alt={title} className="ag-shot-thumb" />
                    <span className="ag-shot-hint">点击放大查看</span>
                  </button>
                </div>
              ) : (
                <div className="ag-empty-detail">
                  {event.status === "running" ? "正在捕获画面..." : "历史截图缓存已释放（仅保留当次会话最近 16 张）"}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  // 4. Checkpoint Card with 1-Click Restore
  if (isCheckpoint) {
    return (
      <div className={`ag-file-card ${event.status}`}>
        <div className="ag-file-card-head">
          <span className="ag-status-dot">
            {event.status === "running" ? (
              <Loader2 size={14} className="spin" />
            ) : event.status === "error" ? (
              <AlertCircle size={14} className="icon-err" />
            ) : (
              <History size={14} className="icon-ok" />
            )}
          </span>
          <div className="ag-file-name-group" title={event.summary}>
            <span className="ag-file-name">安全快照</span>
            <span className="ag-file-dir">{event.summary}</span>
            {event.checkpointId && <span className="ag-badge-cp">{event.checkpointId}</span>}
          </div>
          {event.checkpointId && event.status === "success" && (
            <button
              type="button"
              className="btn-ghost ag-inline-action"
              onClick={() => onRestoreCheckpoint(event.checkpointId!)}
            >
              <History size={12} /> 还原到此快照
            </button>
          )}
          <span className="ag-meta-duration">{formatDuration(event.durationMs)}</span>
        </div>
      </div>
    );
  }

  // 5. Command / Background Process Execution Card
  if (isCmd) {
    const cmdText =
      typeof event.argsPreview?.command === "string"
        ? event.argsPreview.command
        : typeof event.argsPreview?.prompt === "string"
          ? event.argsPreview.prompt
          : event.summary;
    const outputText = event.outputStream || event.resultPreview || "";
    const isCmdFailed =
      event.status === "error" ||
      (event.exitCode !== undefined && event.exitCode !== null && event.exitCode !== 0);

    const handleCopyCmdError = (e: React.MouseEvent) => {
      e.stopPropagation();
      const payload = [
        `Tool: ${event.tool}`,
        `Command: ${cmdText}`,
        event.exitCode !== undefined && event.exitCode !== null ? `Exit Code: ${event.exitCode}` : "",
        event.error ? `Error:\n${event.error}` : "",
        outputText ? `Output:\n${outputText}` : ""
      ]
        .filter(Boolean)
        .join("\n\n");
      onCopyError?.(payload);
      setCopiedErr(true);
      window.setTimeout(() => setCopiedErr(false), 1600);
    };

    return (
      <div className={`ag-step-wrap ${event.status === "running" ? "is-running" : ""}`}>
        {event.thought && (
          <div className="ag-inline-thought">
            <button
              type="button"
              className="ag-inline-thought-toggle"
              onClick={() => setThoughtOpen((v) => !v)}
            >
              <Sparkles size={12} />
              <span>思考</span>
              {thoughtOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
            {thoughtOpen && <p className="ag-inline-thought-text">{event.thought}</p>}
          </div>
        )}

        <div className={`ag-cmd-card ${event.status}`}>
          <div
            className="ag-cmd-head"
            role="button"
            tabIndex={0}
            onClick={() => setExpanded((v) => !v)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setExpanded((v) => !v);
              }
            }}
          >
            <span className="ag-status-dot">
              {event.status === "running" ? (
                <Loader2 size={14} className="spin" />
              ) : event.status === "error" ||
                (event.exitCode !== undefined && event.exitCode !== null && event.exitCode !== 0) ? (
                <AlertCircle size={14} className="icon-err" />
              ) : (
                <Terminal size={14} className="icon-cmd" />
              )}
            </span>

            <code className="ag-cmd-text" title={cmdText}>
              {cmdText}
            </code>

            {event.procId && (
              <div className="ag-proc-inline-actions" onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  className="btn-ghost ag-inline-action"
                  onClick={() => onInspectProcess(event.procId!)}
                >
                  <FileText size={12} /> 日志
                </button>
                <button
                  type="button"
                  className="btn-danger ag-inline-action"
                  onClick={() => onStopProcess(event.procId!)}
                >
                  <Square size={11} /> 停止
                </button>
              </div>
            )}

            {isCmdFailed && onCopyError && (
              <button
                type="button"
                className="ag-icon-btn danger-hover"
                title="复制报错与命令输出"
                onClick={handleCopyCmdError}
              >
                {copiedErr ? <Check size={13} className="icon-ok" /> : <Copy size={13} />}
              </button>
            )}
            {event.exitCode !== undefined && event.exitCode !== null && (
              <span className={`ag-exit-badge ${event.exitCode === 0 ? "ok" : "err"}`}>
                exit {event.exitCode}
              </span>
            )}
            <span className="ag-meta-duration">{formatDuration(event.durationMs)}</span>
            <span className="ag-chevron">
              {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </span>
          </div>

          {expanded && (
            <div className="ag-cmd-body">
              {event.error && <div className="ag-error-box">{event.error}</div>}
              {outputText ? (
                <pre className="ag-cmd-output">{outputText}</pre>
              ) : (
                <div className="ag-empty-detail">
                  {event.status === "running" ? "正在执行命令，等待输出..." : "命令执行完成，无输出。"}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  // 6. Generic Single Tool Pill
  return (
    <div className={`ag-mini-pill ${event.status}`}>
      <span className="ag-status-dot">
        {event.status === "running" ? (
          <Loader2 size={13} className="spin" />
        ) : event.status === "error" ? (
          <AlertCircle size={13} className="icon-err" />
        ) : (
          <CheckCircle2 size={13} className="icon-ok" />
        )}
      </span>
      <span className="ag-mini-tool">{event.tool}</span>
      <span className="ag-mini-summary">{event.summary}</span>
      {event.status === "error" && onCopyError && (
        <button
          type="button"
          className="ag-icon-btn danger-hover"
          title="复制报错详情"
          onClick={() => {
            onCopyError(
              `Tool: ${event.tool}\nSummary: ${event.summary}\nError: ${event.error || event.resultPreview || "Unknown error"}`
            );
            setCopiedErr(true);
            window.setTimeout(() => setCopiedErr(false), 1600);
          }}
        >
          {copiedErr ? <Check size={12} className="icon-ok" /> : <Copy size={12} />}
        </button>
      )}
      <span className="ag-meta-duration">{formatDuration(event.durationMs)}</span>
    </div>
  );
}

interface ExploreGroupProps {
  events: WorkbenchToolEvent[];
  workspace: string;
}

export function ExploreGroup({ events, workspace }: ExploreGroupProps) {
  const [open, setOpen] = useState(false);
  const running = events.some((e) => e.status === "running");
  const hasError = events.some((e) => e.status === "error");

  const label = (() => {
    if (events.length === 1) {
      const e = events[0];
      if (e.tool === "fs_read_file" && e.filePath) {
        return `读取 ${relativeToWorkspace(e.filePath, workspace)}`;
      }
      if (e.tool === "fs_list_dir") return `浏览目录 ${e.summary}`;
      if (e.tool === "fs_search") return `搜索 ${e.summary}`;
      if (e.tool === "fs_find_files") return `查找文件 ${e.summary}`;
      if (e.tool === "git_inspect") return `检查 Git 状态`;
      if (e.tool === "proc_read_logs") return `查看进程日志 ${e.summary}`;
      if (e.tool === "adb_logcat") return `查看 Android 日志`;
      if (e.tool === "adb_devices") return `检查 ADB 设备`;
      return `${e.tool} ${e.summary}`;
    }
    const readCount = events.filter((e) => e.tool === "fs_read_file").length;
    const searchCount = events.filter((e) => e.tool === "fs_search" || e.tool === "fs_find_files").length;
    const listCount = events.filter((e) => e.tool === "fs_list_dir").length;
    const logCount = events.filter((e) => e.tool === "proc_read_logs" || e.tool === "adb_logcat").length;
    const parts: string[] = [];
    if (readCount > 0) parts.push(`读取 ${readCount} 个文件`);
    if (searchCount > 0) parts.push(`搜索 ${searchCount} 次`);
    if (listCount > 0) parts.push(`浏览 ${listCount} 个目录`);
    if (logCount > 0) parts.push(`查看 ${logCount} 次日志`);
    if (parts.length === 0) parts.push(`执行 ${events.length} 项只读检查`);
    return `已探索上下文 · ${parts.join("，")}`;
  })();

  return (
    <div className={`ag-explore-group ${running ? "is-running" : ""} ${hasError ? "has-err" : ""}`}>
      <button type="button" className="ag-explore-head" onClick={() => setOpen((v) => !v)}>
        <span className="ag-status-dot">
          {running ? (
            <Loader2 size={13} className="spin" />
          ) : hasError ? (
            <AlertCircle size={13} className="icon-err" />
          ) : (
            <FolderSearch size={13} className="icon-muted" />
          )}
        </span>
        <span className="ag-explore-label">{label}</span>
        <span className="ag-explore-count">{events.length} 步</span>
        <span className="ag-chevron">
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </span>
      </button>

      {open && (
        <div className="ag-explore-list">
          {events.map((evt) => (
            <div key={evt.id} className="ag-explore-row">
              <span className="ag-explore-tool">{evt.tool.replace(/^fs_/, "")}</span>
              <span className="ag-explore-detail" title={evt.summary}>
                {evt.filePath ? relativeToWorkspace(evt.filePath, workspace) : evt.summary}
              </span>
              {evt.thought && <span className="ag-explore-thought">· {evt.thought}</span>}
              <span className="ag-meta-duration">{formatDuration(evt.durationMs)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
