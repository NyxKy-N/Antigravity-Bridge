import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowDown,
  ChevronsDownUp,
  ChevronsUpDown,
  Cpu,
  FileDiff,
  FolderOpen,
  Maximize2,
  Minimize2,
  Minus,
  Radio,
  RefreshCw,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  X
} from "lucide-react";
import { ActivityItem, ExploreGroup, type ExpandSignal } from "./components/ActivityCard";
import { BridgeOAuthPanel } from "./components/BridgeOAuthPanel";
import { ChangesView } from "./components/ChangesView";
import { ConfirmDialog } from "./components/ConfirmDialog";
import {
  baseName,
  isCommandTool,
  isEditTool,
  isReadExploreTool,
  relativeToWorkspace,
  type GitState,
  type MainTab,
  type ManagedProcessInfo,
  type SessionFileChange,
  type StreamFilter,
  type WorkbenchToolEvent
} from "./types";
import {
  api,
  isEmbeddedWebView,
  postHostMessage,
  setCsrfToken,
  subscribeHostMessages,
  type HostBridgeState
} from "./utils/api";

interface ToastItem {
  id: string;
  msg: string;
  type: "ok" | "err";
}

interface ConfirmState {
  open: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  danger: boolean;
  onConfirm: () => void;
}

type TimelineBlock =
  | { kind: "single"; key: string; event: WorkbenchToolEvent }
  | { kind: "explore"; key: string; events: WorkbenchToolEvent[] };

function groupEventsIntoTimeline(events: WorkbenchToolEvent[], filter: StreamFilter): TimelineBlock[] {
  const filtered = events.filter((e) => {
    if (filter === "all") return true;
    if (filter === "edits") return isEditTool(e.tool);
    if (filter === "commands") return isCommandTool(e.tool);
    if (filter === "thoughts") return e.tool === "report_thought" || Boolean(e.thought);
    return true;
  });

  if (filter !== "all") {
    return filtered.map((e) => ({ kind: "single", key: e.id, event: e }));
  }

  const blocks: TimelineBlock[] = [];
  let exploreBuf: WorkbenchToolEvent[] = [];

  const flushExplore = () => {
    if (exploreBuf.length === 0) return;
    blocks.push({
      kind: "explore",
      key: `exp_${exploreBuf[0].id}`,
      events: exploreBuf
    });
    exploreBuf = [];
  };

  for (const evt of filtered) {
    if (isReadExploreTool(evt.tool) && evt.status !== "error" && !evt.thought) {
      exploreBuf.push(evt);
    } else {
      flushExplore();
      blocks.push({ kind: "single", key: evt.id, event: evt });
    }
  }
  flushExplore();
  return blocks;
}

export default function App() {
  const embedded = isEmbeddedWebView();
  const [activeTab, setActiveTab] = useState<MainTab>("stream");
  const [streamFilter, setStreamFilter] = useState<StreamFilter>("all");
  const [workspace, setWorkspace] = useState("");
  const [recentWorkspaces, setRecentWorkspaces] = useState<string[]>([]);
  const [events, setEvents] = useState<WorkbenchToolEvent[]>([]);
  const [processes, setProcesses] = useState<ManagedProcessInfo[]>([]);
  const [sseConnected, setSseConnected] = useState(false);
  const [hostState, setHostState] = useState<HostBridgeState>({});
  const [gitState, setGitState] = useState<GitState>({
    isGitRepo: false,
    branch: "",
    files: []
  });
  const [gitLoading, setGitLoading] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [confirmState, setConfirmState] = useState<ConfirmState>({
    open: false,
    title: "",
    message: "",
    confirmLabel: "确认",
    danger: false,
    onConfirm: () => {}
  });
  const [autoFollow, setAutoFollow] = useState(true);
  const [expandSignal, setExpandSignal] = useState<ExpandSignal>({ mode: "collapse", seq: 0 });
  const [lightbox, setLightbox] = useState<{ url: string; title: string } | null>(null);
  const [procModal, setProcModal] = useState<{
    procId: string;
    info?: ManagedProcessInfo;
    logs: string;
    loading: boolean;
  } | null>(null);

  const feedRef = useRef<HTMLDivElement | null>(null);
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;

  const notify = useCallback((msg: string, type: "ok" | "err" = "ok") => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev.slice(-3), { id, msg, type }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3200);
  }, []);

  const requestConfirm = useCallback(
    (opts: {
      title: string;
      message: string;
      confirmLabel: string;
      danger?: boolean;
      onConfirm: () => void;
    }) => {
      setConfirmState({
        open: true,
        title: opts.title,
        message: opts.message,
        confirmLabel: opts.confirmLabel,
        danger: Boolean(opts.danger),
        onConfirm: opts.onConfirm
      });
    },
    []
  );

  const refreshProcesses = useCallback(async () => {
    try {
      const res = await api<{ processes: ManagedProcessInfo[] }>("/api/workbench/processes");
      setProcesses(Array.isArray(res.processes) ? res.processes : []);
    } catch {
      // ignore
    }
  }, []);

  const refreshGit = useCallback(async (targetDir?: string) => {
    const dir = targetDir || workspaceRef.current;
    if (!dir) return;
    setGitLoading(true);
    try {
      const res = await api<GitState>(
        `/api/workbench/git?dir=${encodeURIComponent(dir)}`
      );
      setGitState({
        isGitRepo: Boolean(res.isGitRepo),
        branch: res.branch || "",
        files: Array.isArray(res.files) ? res.files : []
      });
    } catch {
      // keep previous git state
    } finally {
      setGitLoading(false);
    }
  }, []);

  const loadInitialState = useCallback(async () => {
    try {
      const data = await api<{
        csrfToken?: string;
        currentWorkspace: string;
        recentWorkspaces: string[];
        events: WorkbenchToolEvent[];
        processes?: ManagedProcessInfo[];
      }>("/api/workbench/state");
      if (data.csrfToken) setCsrfToken(data.csrfToken);
      setWorkspace(data.currentWorkspace || "");
      setRecentWorkspaces(Array.isArray(data.recentWorkspaces) ? data.recentWorkspaces : []);
      setEvents(Array.isArray(data.events) ? data.events : []);
      if (Array.isArray(data.processes)) setProcesses(data.processes);
      if (data.currentWorkspace) {
        void refreshGit(data.currentWorkspace);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : "加载状态失败", "err");
    }
  }, [notify, refreshGit]);

  useEffect(() => {
    void loadInitialState();
    const unsubHost = subscribeHostMessages((msg) => {
      setHostState((prev) => ({ ...prev, ...msg }));
    });
    if (embedded) {
      postHostMessage("get_bridge_status");
    }
    return unsubHost;
  }, [loadInitialState, embedded]);

  // SSE Real-time subscription with auto-reconnect
  useEffect(() => {
    let es: EventSource | null = null;
    let reconnectTimer: number | undefined;
    let disposed = false;

    const upsertEvent = (incoming: WorkbenchToolEvent) => {
      setEvents((prev) => {
        const idx = prev.findIndex((e) => e.id === incoming.id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = { ...next[idx], ...incoming };
          return next;
        }
        return [...prev.slice(-199), incoming];
      });
    };

    const connect = () => {
      if (disposed) return;
      es = new EventSource("/api/workbench/events");
      es.onopen = () => setSseConnected(true);
      es.onerror = () => {
        setSseConnected(false);
        es?.close();
        if (!disposed) {
          reconnectTimer = window.setTimeout(connect, 2000);
        }
      };
      es.onmessage = (msg) => {
        try {
          const data = JSON.parse(msg.data) as {
            type: string;
            event?: WorkbenchToolEvent;
            workspace?: string;
            recentWorkspaces?: string[];
          };
          if (
            (data.type === "tool_start" ||
              data.type === "tool_update" ||
              data.type === "tool_end") &&
            data.event
          ) {
            upsertEvent(data.event);
            if (
              data.event.tool === "proc_start" ||
              data.event.tool === "proc_stop"
            ) {
              void refreshProcesses();
            }
          } else if (data.type === "workspace_changed" && data.workspace) {
            setWorkspace(data.workspace);
            if (Array.isArray(data.recentWorkspaces)) {
              setRecentWorkspaces(data.recentWorkspaces);
            }
            void refreshGit(data.workspace);
          } else if (data.type === "file_changed") {
            void refreshGit();
          }
        } catch {
          // ignore malformed SSE event
        }
      };
    };

    connect();
    return () => {
      disposed = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      es?.close();
    };
  }, [refreshGit, refreshProcesses]);

  // Auto-follow bottom of stream when active
  useEffect(() => {
    if (activeTab === "stream" && autoFollow && feedRef.current) {
      feedRef.current.scrollTo({
        top: feedRef.current.scrollHeight,
        behavior: "smooth"
      });
    }
  }, [events, activeTab, autoFollow]);

  const handleFeedScroll = () => {
    const el = feedRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setAutoFollow(distanceFromBottom < 80);
  };

  const scrollToBottom = () => {
    setAutoFollow(true);
    feedRef.current?.scrollTo({
      top: feedRef.current.scrollHeight,
      behavior: "smooth"
    });
  };

  const handleSwitchWorkspace = async (dir: string) => {
    if (!dir || dir === workspace) return;
    try {
      const res = await api<{ currentWorkspace: string; recentWorkspaces: string[] }>(
        "/api/workbench/workspace",
        {
          method: "POST",
          body: JSON.stringify({ dir })
        }
      );
      setWorkspace(res.currentWorkspace);
      setRecentWorkspaces(res.recentWorkspaces);
      void refreshGit(res.currentWorkspace);
    } catch (err) {
      notify(err instanceof Error ? err.message : "切换目录失败", "err");
    }
  };

  const handleClearEvents = async () => {
    try {
      await api("/api/workbench/events/clear", { method: "POST" });
      setEvents([]);
      notify("已清空当前活动流");
    } catch (err) {
      notify(err instanceof Error ? err.message : "清空失败", "err");
    }
  };

  const handleOpenInIde = async (targetPath: string) => {
    try {
      await api("/api/workbench/open-ide", {
        method: "POST",
        body: JSON.stringify({ path: targetPath })
      });
      notify(`已在 Antigravity IDE 中打开 ${baseName(targetPath)}`);
    } catch (err) {
      notify(err instanceof Error ? err.message : "打开 IDE 失败", "err");
    }
  };

  const handleRestoreCheckpoint = (checkpointId: string) => {
    requestConfirm({
      title: "还原安全快照",
      message: `确定要将文件还原到快照 ${checkpointId} 时的状态吗？这会覆盖快照后对这些文件的修改。`,
      confirmLabel: "立即还原",
      danger: true,
      onConfirm: async () => {
        try {
          const res = await api<{ restoredCount: number; removedCount: number }>(
            `/api/workbench/checkpoints/${encodeURIComponent(checkpointId)}/restore`,
            { method: "POST" }
          );
          notify(`已还原快照（恢复 ${res.restoredCount} 个，清理 ${res.removedCount} 个文件）`);
          void refreshGit();
        } catch (err) {
          notify(err instanceof Error ? err.message : "还原快照失败", "err");
        }
      }
    });
  };

  const handleInspectProcess = async (procId: string) => {
    setProcModal({ procId, logs: "", loading: true });
    try {
      const res = await api<{ info: ManagedProcessInfo; logs: string }>(
        `/api/workbench/processes/${encodeURIComponent(procId)}/logs?tail=200`
      );
      setProcModal({ procId, info: res.info, logs: res.logs || "(暂无输出)", loading: false });
    } catch (err) {
      setProcModal({
        procId,
        logs: err instanceof Error ? err.message : "读取日志失败",
        loading: false
      });
    }
  };

  const handleStopProcess = async (procId: string) => {
    try {
      await api(`/api/workbench/processes/${encodeURIComponent(procId)}/stop`, {
        method: "POST"
      });
      notify(`已停止后台进程 ${procId}`);
      void refreshProcesses();
      if (procModal?.procId === procId) {
        void handleInspectProcess(procId);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : "停止进程失败", "err");
    }
  };

  const handleCopyDiff = async (diffText: string) => {
    try {
      await navigator.clipboard.writeText(diffText);
      notify("已复制 Diff 补丁到剪贴板");
    } catch {
      notify("复制失败", "err");
    }
  };

  const runningProcesses = useMemo(
    () => processes.filter((p) => p.status === "running"),
    [processes]
  );

  // Scope events to the active workspace and current conversation turn (reset after
  // >= 90s idle gap or when a new turn begins after a completed prior turn).
  const turnScopedEvents = useMemo<WorkbenchToolEvent[]>(() => {
    const wsLower = workspace.trim().toLowerCase();
    const scoped = wsLower
      ? events.filter((e) => {
          if (e.workingDir) {
            return e.workingDir.trim().toLowerCase() === wsLower;
          }
          if (e.filePath) {
            const fpLower = e.filePath.trim().toLowerCase();
            return fpLower === wsLower || fpLower.startsWith(`${wsLower}\\`) || fpLower.startsWith(`${wsLower}/`);
          }
          return true;
        })
      : events;

    if (scoped.length === 0) return [];

    const IDLE_NEW_TURN_MS = 90_000;
    let turnStartIdx = 0;

    for (let i = 1; i < scoped.length; i++) {
      const prev = scoped[i - 1];
      const curr = scoped[i];
      const prevTime = Date.parse(prev.timestamp);
      const currTime = Date.parse(curr.timestamp);
      const gapMs = !Number.isNaN(prevTime) && !Number.isNaN(currTime) ? currTime - prevTime : 0;

      const prevFinished = prev.status !== "running";
      const isFreshTurnStart =
        curr.tool === "report_thought" ||
        (prevFinished && gapMs >= IDLE_NEW_TURN_MS);

      if (isFreshTurnStart) {
        turnStartIdx = i;
      }
    }

    return scoped.slice(turnStartIdx);
  }, [events, workspace]);

  const sessionFiles = useMemo<SessionFileChange[]>(() => {
    const map = new Map<string, SessionFileChange>();
    for (const evt of turnScopedEvents) {
      if (!isEditTool(evt.tool) || evt.status !== "success" || !evt.filePath) continue;
      const key = evt.filePath.toLowerCase();
      const existing = map.get(key);
      const add = evt.diff?.addedLines ?? 0;
      const rem = evt.diff?.removedLines ?? 0;
      if (existing) {
        existing.addedLines += add;
        existing.removedLines += rem;
        existing.editsCount += 1;
        existing.lastTimestamp = evt.timestamp;
        if (evt.diff) existing.lastDiff = evt.diff;
      } else {
        map.set(key, {
          filePath: evt.filePath,
          relPath: relativeToWorkspace(evt.filePath, workspace),
          fileName: baseName(evt.filePath),
          addedLines: add,
          removedLines: rem,
          editsCount: 1,
          isNewFile: Boolean(evt.diff?.isNewFile),
          lastTimestamp: evt.timestamp,
          lastDiff: evt.diff
        });
      }
    }
    return Array.from(map.values()).reverse();
  }, [turnScopedEvents, workspace]);

  const totalStats = useMemo(() => {
    let added = 0;
    let removed = 0;
    let running = 0;
    for (const e of events) {
      if (e.status === "running") running++;
    }
    for (const e of turnScopedEvents) {
      if (isEditTool(e.tool) && e.status === "success" && e.diff) {
        added += e.diff.addedLines;
        removed += e.diff.removedLines;
      }
    }
    return { added, removed, running };
  }, [events, turnScopedEvents]);

  const timelineBlocks = useMemo(
    () => groupEventsIntoTimeline(events, streamFilter),
    [events, streamFilter]
  );

  const handleTopbarMouseDown = (e: React.MouseEvent<HTMLElement>) => {
    if (e.button !== 0 || !embedded) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, select, input, a, [role='button']")) return;
    if (e.detail >= 2) {
      postHostMessage("toggle_maximize");
    } else {
      postHostMessage("start_window_drag");
    }
  };

  return (
    <div className="ag-shell">
      <header className={`ag-topbar ${embedded ? "is-embedded" : ""}`} onMouseDown={handleTopbarMouseDown}>
        <div className="ag-brand">
          <img src="/favicon.ico" className="ag-brand-icon" alt="" />
          <span className={`ag-live-dot ${sseConnected ? (totalStats.running > 0 ? "busy" : "online") : "offline"}`} />
          <span className="ag-brand-name">Antigravity</span>
          <span className="ag-brand-tag">Live</span>
        </div>

        <nav className="ag-nav-pills" aria-label="主视图切换">
          <button
            type="button"
            className={`ag-nav-pill ${activeTab === "stream" ? "active" : ""}`}
            onClick={() => setActiveTab("stream")}
          >
            <Activity size={14} />
            <span>实时活动流</span>
            {totalStats.running > 0 && (
              <span className="ag-pill-badge busy">{totalStats.running}</span>
            )}
          </button>

          <button
            type="button"
            className={`ag-nav-pill ${activeTab === "changes" ? "active" : ""}`}
            onClick={() => {
              setActiveTab("changes");
              void refreshGit();
            }}
          >
            <FileDiff size={14} />
            <span>文件变更</span>
            {(sessionFiles.length > 0 || gitState.files.length > 0) && (
              <span className="ag-pill-badge">
                {sessionFiles.length || gitState.files.length}
              </span>
            )}
          </button>

          <button
            type="button"
            className={`ag-nav-pill ${activeTab === "bridge" ? "active" : ""}`}
            onClick={() => setActiveTab("bridge")}
          >
            <Shield size={14} />
            <span>桥接与 OAuth</span>
          </button>
        </nav>

        <div className="ag-topbar-right">
          {runningProcesses.length > 0 && (
            <button
              type="button"
              className="ag-proc-pill"
              title="查看运行中的后台进程日志"
              onClick={() => void handleInspectProcess(runningProcesses[0].procId)}
            >
              <Cpu size={13} className="spin" />
              <span>{runningProcesses.length} 进程</span>
            </button>
          )}

          {(totalStats.added > 0 || totalStats.removed > 0) && (
            <button
              type="button"
              className="ag-total-diff-pill"
              title="查看所有修改的文件"
              onClick={() => setActiveTab("changes")}
            >
              <span className="ag-stat-add">+{totalStats.added}</span>
              <span className="ag-stat-del">-{totalStats.removed}</span>
            </button>
          )}

          {recentWorkspaces.length > 0 && (
            <div className="ag-ws-picker" title={workspace}>
              <FolderOpen size={13} />
              <select
                value={workspace}
                onChange={(e) => void handleSwitchWorkspace(e.target.value)}
                aria-label="切换工作区"
              >
                {recentWorkspaces.map((w) => (
                  <option key={w} value={w}>
                    {baseName(w)}
                  </option>
                ))}
              </select>
            </div>
          )}

          {embedded && (
            <div className="ag-win-controls">
              <button
                type="button"
                className="ag-win-tool-btn"
                title="切换到原生桥接控制台"
                onClick={() => postHostMessage("switch_to_bridge")}
              >
                <SlidersHorizontal size={13} />
              </button>
              <button
                type="button"
                className="ag-win-tool-btn"
                title="刷新工作台"
                onClick={() => window.location.reload()}
              >
                <RefreshCw size={13} />
              </button>
              <span className="ag-win-sep" />
              <button
                type="button"
                className="ag-win-btn"
                title="最小化"
                onClick={() => postHostMessage("window_minimize")}
              >
                <Minus size={14} />
              </button>
              <button
                type="button"
                className="ag-win-btn"
                title={hostState.windowMaximized ? "还原" : "最大化"}
                onClick={() => postHostMessage("toggle_maximize")}
              >
                {hostState.windowMaximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              </button>
              <button
                type="button"
                className="ag-win-btn close"
                title="关闭"
                onClick={() => postHostMessage("window_close")}
              >
                <X size={14} />
              </button>
            </div>
          )}
        </div>
      </header>

      <main
        className="ag-main"
        ref={feedRef}
        onScroll={activeTab === "stream" ? handleFeedScroll : undefined}
      >
        {activeTab === "stream" && (
          <div className="ag-stream-container">
            <div className="ag-stream-toolbar">
              <div className="ag-filter-group">
                {(
                  [
                    ["all", "全部"],
                    ["edits", "仅文件修改"],
                    ["commands", "命令"],
                    ["thoughts", "思考"]
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={`ag-filter-chip ${streamFilter === key ? "active" : ""}`}
                    onClick={() => setStreamFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="ag-stream-actions">
                <span className="ag-sse-label">
                  <Radio size={12} className={sseConnected ? "icon-ok" : "icon-err"} />
                  {sseConnected ? "实时监听中" : "重连中..."}
                </span>
                {events.length > 0 && (
                  <>
                    <button
                      type="button"
                      className="btn-ghost"
                      title="全部展开卡片与 Diff"
                      onClick={() => setExpandSignal((s) => ({ mode: "expand", seq: s.seq + 1 }))}
                    >
                      <ChevronsUpDown size={13} /> 展开
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      title="全部折叠卡片与 Diff"
                      onClick={() => setExpandSignal((s) => ({ mode: "collapse", seq: s.seq + 1 }))}
                    >
                      <ChevronsDownUp size={13} /> 折叠
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => void handleClearEvents()}
                    >
                      <Trash2 size={13} /> 清空
                    </button>
                  </>
                )}
              </div>
            </div>

            {timelineBlocks.length === 0 ? (
              <div className="ag-hero-empty">
                <div className="ag-hero-glow">
                  <Sparkles size={24} />
                </div>
                <h2>等待 Gemini 实时操作...</h2>
                <p>
                  当 Gemini 在 <code>{workspace || "本地项目"}</code> 中思考、修改文件或执行命令时，
                  这里会实时呈现思考过程与 <code>filename +n -n</code> 变更卡片，无冗余 IDE 界面。
                </p>
              </div>
            ) : (
              <div className="ag-timeline">
                {timelineBlocks.map((block) =>
                  block.kind === "explore" ? (
                    <ExploreGroup
                      key={block.key}
                      events={block.events}
                      workspace={workspace}
                    />
                  ) : (
                    <ActivityItem
                      key={block.key}
                      event={block.event}
                      workspace={workspace}
                      expandSignal={expandSignal}
                      onOpenInIde={(p) => void handleOpenInIde(p)}
                      onPreviewImage={(url, title) => setLightbox({ url, title })}
                      onRestoreCheckpoint={handleRestoreCheckpoint}
                      onInspectProcess={(id) => void handleInspectProcess(id)}
                      onStopProcess={(id) => void handleStopProcess(id)}
                      onCopyDiff={(txt) => void handleCopyDiff(txt)}
                    />
                  )
                )}
              </div>
            )}

            {!autoFollow && timelineBlocks.length > 0 && (
              <button type="button" className="ag-jump-bottom" onClick={scrollToBottom}>
                <ArrowDown size={14} /> 回到最新动态
              </button>
            )}
          </div>
        )}

        {activeTab === "changes" && (
          <ChangesView
            workspace={workspace}
            sessionFiles={sessionFiles}
            gitState={gitState}
            gitLoading={gitLoading}
            onRefreshGit={() => void refreshGit()}
            onOpenInIde={(p) => void handleOpenInIde(p)}
            onNotify={notify}
            onRequestConfirm={requestConfirm}
          />
        )}

        {activeTab === "bridge" && (
          <BridgeOAuthPanel
            hostState={hostState}
            onNotify={notify}
            onRequestConfirm={requestConfirm}
          />
        )}
      </main>

      {lightbox && (
        <div className="modal-backdrop" onClick={() => setLightbox(null)}>
          <div className="ag-lightbox-card" onClick={(e) => e.stopPropagation()}>
            <div className="ag-lightbox-head">
              <span>{lightbox.title}</span>
              <button type="button" className="ag-icon-btn" onClick={() => setLightbox(null)}>
                <X size={15} />
              </button>
            </div>
            <img src={lightbox.url} alt={lightbox.title} className="ag-lightbox-img" />
          </div>
        </div>
      )}

      {procModal && (
        <div className="modal-backdrop" onClick={() => setProcModal(null)}>
          <div className="ag-proc-modal" onClick={(e) => e.stopPropagation()}>
            <div className="ag-lightbox-head">
              <div className="ag-proc-modal-title">
                <Cpu size={14} />
                <span>{procModal.info?.name || procModal.procId}</span>
                {procModal.info && (
                  <span className={`bridge-status-tag ${procModal.info.status === "running" ? "ok" : "muted"}`}>
                    {procModal.info.status}
                  </span>
                )}
              </div>
              <div className="ag-head-actions">
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => void handleInspectProcess(procModal.procId)}
                >
                  <RefreshCw size={12} /> 刷新
                </button>
                {procModal.info?.status === "running" && (
                  <button
                    type="button"
                    className="btn-danger"
                    onClick={() => void handleStopProcess(procModal.procId)}
                  >
                    <Square size={12} /> 停止进程
                  </button>
                )}
                <button type="button" className="ag-icon-btn" onClick={() => setProcModal(null)}>
                  <X size={15} />
                </button>
              </div>
            </div>
            {procModal.info?.command && (
              <div className="ag-proc-modal-cmd mono">{procModal.info.command}</div>
            )}
            <pre className="ag-proc-modal-logs">
              {procModal.loading ? "加载日志中..." : procModal.logs}
            </pre>
          </div>
        </div>
      )}

      <div className="ag-toast-stack">
        {toasts.map((t) => (
          <div key={t.id} className={`ag-toast ${t.type}`}>
            {t.msg}
          </div>
        ))}
      </div>

      <ConfirmDialog
        open={confirmState.open}
        title={confirmState.title}
        message={confirmState.message}
        confirmLabel={confirmState.confirmLabel}
        danger={confirmState.danger}
        onCancel={() => setConfirmState((prev) => ({ ...prev, open: false }))}
        onConfirm={() => {
          const fn = confirmState.onConfirm;
          setConfirmState((prev) => ({ ...prev, open: false }));
          fn();
        }}
      />
    </div>
  );
}
