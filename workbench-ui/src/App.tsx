import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowDown,
  FileDiff,
  FolderOpen,
  Radio,
  Shield,
  Sparkles,
  Trash2
} from "lucide-react";
import { ActivityItem, ExploreGroup } from "./components/ActivityCard";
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
  type SessionFileChange,
  type StreamFilter,
  type WorkbenchToolEvent
} from "./types";
import {
  api,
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
  const [activeTab, setActiveTab] = useState<MainTab>("stream");
  const [streamFilter, setStreamFilter] = useState<StreamFilter>("all");
  const [workspace, setWorkspace] = useState("");
  const [recentWorkspaces, setRecentWorkspaces] = useState<string[]>([]);
  const [events, setEvents] = useState<WorkbenchToolEvent[]>([]);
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
      }>("/api/workbench/state");
      if (data.csrfToken) setCsrfToken(data.csrfToken);
      setWorkspace(data.currentWorkspace || "");
      setRecentWorkspaces(Array.isArray(data.recentWorkspaces) ? data.recentWorkspaces : []);
      setEvents(Array.isArray(data.events) ? data.events : []);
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
    return unsubHost;
  }, [loadInitialState]);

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
  }, [refreshGit]);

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

  const sessionFiles = useMemo<SessionFileChange[]>(() => {
    const map = new Map<string, SessionFileChange>();
    for (const evt of events) {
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
  }, [events, workspace]);

  const totalStats = useMemo(() => {
    let added = 0;
    let removed = 0;
    let running = 0;
    for (const e of events) {
      if (e.status === "running") running++;
      if (isEditTool(e.tool) && e.status === "success" && e.diff) {
        added += e.diff.addedLines;
        removed += e.diff.removedLines;
      }
    }
    return { added, removed, running };
  }, [events]);

  const timelineBlocks = useMemo(
    () => groupEventsIntoTimeline(events, streamFilter),
    [events, streamFilter]
  );

  return (
    <div className="ag-shell">
      <header className="ag-topbar">
        <div className="ag-brand">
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
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => void handleClearEvents()}
                  >
                    <Trash2 size={13} /> 清空
                  </button>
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
                      onOpenInIde={(p) => void handleOpenInIde(p)}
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
