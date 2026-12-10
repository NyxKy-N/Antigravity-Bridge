import { useState } from "react";
import {
  Brain,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileCode2,
  FilePlus2,
  FolderSearch,
  Terminal,
  AlertCircle,
  CheckCircle2,
  Loader2,
  Sparkles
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

interface ActivityItemProps {
  event: WorkbenchToolEvent;
  workspace: string;
  onOpenInIde: (path: string) => void;
}

export function ActivityItem({ event, workspace, onOpenInIde }: ActivityItemProps) {
  const isThoughtOnly = event.tool === "report_thought";
  const isEdit = isEditTool(event.tool);
  const isCmd = isCommandTool(event.tool);

  const [expanded, setExpanded] = useState<boolean>(
    isThoughtOnly || event.status === "error" || (isCmd && event.status === "running")
  );
  const [thoughtOpen, setThoughtOpen] = useState<boolean>(true);

  const relPath = event.filePath ? relativeToWorkspace(event.filePath, workspace) : "";
  const fileLabel = event.filePath ? baseName(event.filePath) : "";
  const dirPrefix =
    relPath && relPath !== fileLabel
      ? relPath.slice(0, Math.max(0, relPath.length - fileLabel.length))
      : "";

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
                  {event.resultPreview || (isMove ? `已移动：${event.summary}` : isDelete ? `已删除：${event.filePath}` : "暂无行级差异详情")}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  // 3. Command / Task Execution Card
  if (isCmd) {
    const cmdText =
      typeof event.argsPreview?.command === "string"
        ? event.argsPreview.command
        : typeof event.argsPreview?.prompt === "string"
          ? event.argsPreview.prompt
          : event.summary;
    const outputText = event.outputStream || event.resultPreview || "";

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
              ) : event.status === "error" || (event.exitCode !== undefined && event.exitCode !== null && event.exitCode !== 0) ? (
                <AlertCircle size={14} className="icon-err" />
              ) : (
                <Terminal size={14} className="icon-cmd" />
              )}
            </span>

            <code className="ag-cmd-text" title={cmdText}>
              {cmdText}
            </code>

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

  // 4. Generic Single Tool Pill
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
      if (e.tool === "git_inspect") return `检查 Git 状态`;
      return `${e.tool} ${e.summary}`;
    }
    const readCount = events.filter((e) => e.tool === "fs_read_file").length;
    const searchCount = events.filter((e) => e.tool === "fs_search").length;
    const listCount = events.filter((e) => e.tool === "fs_list_dir").length;
    const parts: string[] = [];
    if (readCount > 0) parts.push(`读取 ${readCount} 个文件`);
    if (searchCount > 0) parts.push(`搜索 ${searchCount} 次`);
    if (listCount > 0) parts.push(`浏览 ${listCount} 个目录`);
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
