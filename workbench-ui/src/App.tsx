import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertCircle,
  ArrowDown,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Circle,
  Cpu,
  FileDiff,
  FolderOpen,
  History,
  ListTodo,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  Minus,
  Palette,
  Pin,
  PinOff,
  Radio,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Unlock,
  Wrench,
  X,
  FileDown
} from "lucide-react";
import { ActivityItem, ExploreGroup, type ExpandSignal } from "./components/ActivityCard";
import { BridgeOAuthPanel } from "./components/BridgeOAuthPanel";
import { ChangesView } from "./components/ChangesView";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { ToolsCatalogView } from "./components/ToolsCatalogView";
import {
  baseName,
  formatTimeShort,
  isCommandTool,
  isEditTool,
  isReadExploreTool,
  relativeToWorkspace,
  type GitState,
  type MainTab,
  type ManagedProcessInfo,
  type ProjectMemorySnapshot,
  type SessionFileChange,
  type StreamFilter,
  type WorkbenchTaskPlan,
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
import {
  ACCENT_PRESETS,
  DEFAULT_ACCENT_HEX,
  applyAccentTheme,
  loadSavedAccent
} from "./utils/theme";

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
  | {
      kind: "turn_divider";
      key: string;
      turnIndex: number;
      timestamp: string;
      added: number;
      removed: number;
      stepCount: number;
      turnCheckpointId?: string;
    }
  | { kind: "single"; key: string; event: WorkbenchToolEvent }
  | { kind: "explore"; key: string; events: WorkbenchToolEvent[] };

const IDLE_NEW_TURN_MS = 90_000;

function matchesWorkspace(e: WorkbenchToolEvent, workspace: string): boolean {
  const wsLower = workspace.trim().toLowerCase();
  if (!wsLower) return true;
  if (e.workingDir) {
    return e.workingDir.trim().toLowerCase() === wsLower;
  }
  if (e.filePath) {
    const fpLower = e.filePath.trim().toLowerCase();
    return (
      fpLower === wsLower ||
      fpLower.startsWith(`${wsLower}\\`) ||
      fpLower.startsWith(`${wsLower}/`)
    );
  }
  return true;
}

function splitIntoTurns(events: WorkbenchToolEvent[]): WorkbenchToolEvent[][] {
  if (events.length === 0) return [];
  const turns: WorkbenchToolEvent[][] = [];
  let current: WorkbenchToolEvent[] = [events[0]];

  for (let i = 1; i < events.length; i++) {
    const prev = events[i - 1];
    const curr = events[i];
    const prevTime = Date.parse(prev.timestamp);
    const currTime = Date.parse(curr.timestamp);
    const gapMs = !Number.isNaN(prevTime) && !Number.isNaN(currTime) ? currTime - prevTime : 0;
    const prevFinished = prev.status !== "running";
    const isFreshTurnStart =
      curr.tool === "report_thought" || (prevFinished && gapMs >= IDLE_NEW_TURN_MS);

    if (isFreshTurnStart) {
      turns.push(current);
      current = [curr];
    } else {
      current.push(curr);
    }
  }
  turns.push(current);
  return turns;
}

function matchesQuery(e: WorkbenchToolEvent, queryLower: string): boolean {
  if (!queryLower) return true;
  if (e.tool.toLowerCase().includes(queryLower)) return true;
  if (e.summary && e.summary.toLowerCase().includes(queryLower)) return true;
  if (e.filePath && e.filePath.toLowerCase().includes(queryLower)) return true;
  if (e.thought && e.thought.toLowerCase().includes(queryLower)) return true;
  if (e.error && e.error.toLowerCase().includes(queryLower)) return true;
  const cmd = e.argsPreview?.command;
  if (typeof cmd === "string" && cmd.toLowerCase().includes(queryLower)) return true;
  return false;
}

function groupEventsIntoTimeline(
  events: WorkbenchToolEvent[],
  filter: StreamFilter,
  searchQuery: string
): TimelineBlock[] {
  const qLower = searchQuery.trim().toLowerCase();
  const turns = splitIntoTurns(events);
  const showDividers = turns.length > 1;
  const blocks: TimelineBlock[] = [];

  turns.forEach((turnEvents, tIdx) => {
    const filtered = turnEvents.filter((e) => {
      if (!matchesQuery(e, qLower)) return false;
      if (filter === "all") return true;
      if (filter === "edits") return isEditTool(e.tool);
      if (filter === "commands") return isCommandTool(e.tool);
      if (filter === "thoughts") return e.tool === "report_thought" || Boolean(e.thought);
      return true;
    });

    if (filtered.length === 0) return;

    let added = 0;
    let removed = 0;
    let turnCheckpointId: string | undefined;
    for (const e of turnEvents) {
      if (isEditTool(e.tool) && e.status === "success" && e.diff) {
        added += e.diff.addedLines;
        removed += e.diff.removedLines;
      }
      if (e.turnCheckpointId) {
        turnCheckpointId = e.turnCheckpointId;
      }
    }

    if (showDividers || turnCheckpointId) {
      blocks.push({
        kind: "turn_divider",
        key: `turn_${tIdx}_${filtered[0].id}`,
        turnIndex: tIdx + 1,
        timestamp: turnEvents[0].timestamp,
        added,
        removed,
        stepCount: turnEvents.length,
        turnCheckpointId
      });
    }

    if (filter !== "all" || qLower) {
      for (const e of filtered) {
        blocks.push({ kind: "single", key: e.id, event: e });
      }
      return;
    }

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
      if (isReadExploreTool(evt.tool) && evt.status !== "error") {
        exploreBuf.push(evt);
      } else {
        flushExplore();
        blocks.push({ kind: "single", key: evt.id, event: evt });
      }
    }
    flushExplore();
  });

  return blocks;
}

export default function App() {
  const embedded = isEmbeddedWebView();
  const [activeTab, setActiveTab] = useState<MainTab>("stream");
  const [streamFilter, setStreamFilter] = useState<StreamFilter>("all");
  const [scopeToWorkspace, setScopeToWorkspace] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [readOnlyMode, setReadOnlyMode] = useState(false);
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
  const [procAutoPoll, setProcAutoPoll] = useState(true);
  const [accentHex, setAccentHex] = useState<string>(() => loadSavedAccent());
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [taskPlan, setTaskPlan] = useState<WorkbenchTaskPlan | null>(null);
  const [planCollapsed, setPlanCollapsed] = useState(false);
  const [memoryModal, setMemoryModal] = useState<{
    open: boolean;
    loading: boolean;
    saving: boolean;
    tab: "rules" | "memory";
    rules: string;
    memory: string;
    rulesPath: string;
    memoryPath: string;
  }>({
    open: false,
    loading: false,
    saving: false,
    tab: "rules",
    rules: "",
    memory: "",
    rulesPath: "",
    memoryPath: ""
  });

  const feedRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const procLogsRef = useRef<HTMLPreElement | null>(null);
  const themeMenuRef = useRef<HTMLDivElement | null>(null);
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;

  useEffect(() => {
    applyAccentTheme(accentHex);
    if (embedded) {
      postHostMessage("set_accent_color", { hex: accentHex });
    }
  }, [accentHex, embedded]);

  useEffect(() => {
    if (!themeMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (themeMenuRef.current && !themeMenuRef.current.contains(e.target as Node)) {
        setThemeMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [themeMenuOpen]);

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
        readOnlyMode?: boolean;
        plan?: WorkbenchTaskPlan | null;
      }>("/api/workbench/state");
      if (data.csrfToken) setCsrfToken(data.csrfToken);
      setWorkspace(data.currentWorkspace || "");
      setRecentWorkspaces(Array.isArray(data.recentWorkspaces) ? data.recentWorkspaces : []);
      setEvents(Array.isArray(data.events) ? data.events : []);
      if (Array.isArray(data.processes)) setProcesses(data.processes);
      if (typeof data.readOnlyMode === "boolean") setReadOnlyMode(data.readOnlyMode);
      if (data.plan !== undefined) setTaskPlan(data.plan);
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
            readOnlyMode?: boolean;
            plan?: WorkbenchTaskPlan | null;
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
            // Send Windows tray notification when a long-running or failed tool finishes while app is in background
            if (
              data.type === "tool_end" &&
              embedded &&
              (document.hidden || !document.hasFocus()) &&
              (data.event.status === "error" || (data.event.durationMs ?? 0) >= 5000)
            ) {
              const isError = data.event.status === "error";
              postHostMessage("notify_tray", {
                title: isError
                  ? `Antigravity 执行失败 · ${data.event.tool}`
                  : `Antigravity 任务完成 · ${data.event.tool}`,
                message: isError
                  ? (data.event.error || data.event.summary || "工具调用返回错误").slice(0, 140)
                  : `${data.event.summary || data.event.tool}（耗时 ${Math.round((data.event.durationMs ?? 0) / 1000)}s）`.slice(0, 140),
                isError
              });
            }
          } else if (data.type === "workspace_changed" && data.workspace) {
            setWorkspace(data.workspace);
            if (Array.isArray(data.recentWorkspaces)) {
              setRecentWorkspaces(data.recentWorkspaces);
            }
            void refreshGit(data.workspace);
          } else if (data.type === "read_only_changed" && typeof data.readOnlyMode === "boolean") {
            setReadOnlyMode(data.readOnlyMode);
          } else if (data.type === "plan_updated") {
            setTaskPlan(data.plan ?? null);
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
  }, [refreshGit, refreshProcesses, embedded]);

  // Auto-follow bottom of stream when active
  useEffect(() => {
    if (activeTab === "stream" && autoFollow && feedRef.current) {
      feedRef.current.scrollTo({
        top: feedRef.current.scrollHeight,
        behavior: "smooth"
      });
    }
  }, [events, activeTab, autoFollow]);

  // Auto-poll background process logs every 1.5s while modal is open
  useEffect(() => {
    const activeProcId = procModal?.procId;
    if (!activeProcId || !procAutoPoll) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await api<{ info: ManagedProcessInfo; logs: string }>(
          `/api/workbench/processes/${encodeURIComponent(activeProcId)}/logs?tail=200`
        );
        if (cancelled) return;
        setProcModal((prev) =>
          prev && prev.procId === activeProcId
            ? { ...prev, info: res.info, logs: res.logs || "(暂无输出)", loading: false }
            : prev
        );
        if (res.info.status !== "running") {
          void refreshProcesses();
        }
      } catch {
        // ignore transient poll failures
      }
    };
    const timer = window.setInterval(() => {
      void poll();
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [procModal?.procId, procAutoPoll, refreshProcesses]);

  // Auto-scroll process logs to bottom when auto-poll is enabled
  useEffect(() => {
    if (procModal && procAutoPoll && procLogsRef.current) {
      procLogsRef.current.scrollTop = procLogsRef.current.scrollHeight;
    }
  }, [procModal?.logs, procAutoPoll]);

  // Desktop keyboard shortcuts: Ctrl+1/2/3 tabs, Ctrl+K or / search, Ctrl+Shift+L read-only, Esc close modals
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        Boolean(target?.isContentEditable);

      if (e.key === "Escape") {
        if (themeMenuOpen) {
          setThemeMenuOpen(false);
          return;
        }
        if (confirmState.open) {
          setConfirmState((prev) => ({ ...prev, open: false }));
          return;
        }
        if (lightbox) {
          setLightbox(null);
          return;
        }
        if (procModal) {
          setProcModal(null);
          return;
        }
        if (memoryModal.open) {
          setMemoryModal((prev) => ({ ...prev, open: false }));
          return;
        }
      }

      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
        if (e.key === "1") {
          e.preventDefault();
          setActiveTab("stream");
          return;
        }
        if (e.key === "2") {
          e.preventDefault();
          setActiveTab("changes");
          void refreshGit();
          return;
        }
        if (e.key === "3") {
          e.preventDefault();
          setActiveTab("tools");
          return;
        }
        if (e.key === "4") {
          e.preventDefault();
          setActiveTab("bridge");
          return;
        }
        if (e.key.toLowerCase() === "k") {
          e.preventDefault();
          setActiveTab("stream");
          window.setTimeout(() => {
            searchInputRef.current?.focus();
            searchInputRef.current?.select();
          }, 0);
          return;
        }
      }

      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        void handleToggleReadOnly();
        return;
      }

      if (e.key === "/" && !isTyping && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        setActiveTab("stream");
        window.setTimeout(() => {
          searchInputRef.current?.focus();
        }, 0);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmState.open, lightbox, procModal, refreshGit, readOnlyMode]);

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

  const handleToggleReadOnly = async () => {
    const next = !readOnlyMode;
    try {
      const res = await api<{ ok: boolean; readOnlyMode: boolean }>("/api/workbench/read-only", {
        method: "POST",
        body: JSON.stringify({ enabled: next })
      });
      setReadOnlyMode(res.readOnlyMode);
      notify(
        res.readOnlyMode
          ? "已开启只读安全模式（写入、删除与命令执行将被拦截）"
          : "已关闭只读安全模式，恢复完整工具权限"
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : "切换只读模式失败", "err");
    }
  };

  const handleClearPlan = async () => {
    try {
      await api("/api/workbench/plan/clear", { method: "POST" });
      setTaskPlan(null);
    } catch (err) {
      notify(err instanceof Error ? err.message : "关闭计划失败", "err");
    }
  };

  const handleOpenMemoryModal = async () => {
    setMemoryModal((prev) => ({ ...prev, open: true, loading: true }));
    try {
      const res = await api<ProjectMemorySnapshot>(
        `/api/workbench/memory?dir=${encodeURIComponent(workspaceRef.current)}`
      );
      setMemoryModal((prev) => ({
        ...prev,
        open: true,
        loading: false,
        rules: res.rules || "",
        memory: res.memory || "",
        rulesPath: res.rulesPath || "",
        memoryPath: res.memoryPath || ""
      }));
    } catch (err) {
      setMemoryModal((prev) => ({ ...prev, loading: false }));
      notify(err instanceof Error ? err.message : "加载项目记忆失败", "err");
    }
  };

  const handleSaveMemoryModal = async () => {
    setMemoryModal((prev) => ({ ...prev, saving: true }));
    try {
      const res = await api<ProjectMemorySnapshot & { ok: boolean }>("/api/workbench/memory", {
        method: "POST",
        body: JSON.stringify({
          dir: workspaceRef.current,
          rules: memoryModal.rules,
          memory: memoryModal.memory
        })
      });
      setMemoryModal((prev) => ({
        ...prev,
        saving: false,
        rules: res.rules,
        memory: res.memory,
        rulesPath: res.rulesPath,
        memoryPath: res.memoryPath
      }));
      notify("已保存项目规则与长期记忆到 .antigravity/");
    } catch (err) {
      setMemoryModal((prev) => ({ ...prev, saving: false }));
      notify(err instanceof Error ? err.message : "保存失败", "err");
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

  const handleRevertFile = (filePath: string) => {
    const rel = relativeToWorkspace(filePath, workspace);
    requestConfirm({
      title: "撤销单文件修改",
      message: `确定要通过 Git 还原 ${rel} 到 HEAD 状态吗？未提交的修改将被丢弃。`,
      confirmLabel: "撤销修改",
      danger: true,
      onConfirm: async () => {
        try {
          await api("/api/workbench/git/revert", {
            method: "POST",
            body: JSON.stringify({ dir: workspace, file: rel })
          });
          notify(`已撤销 ${rel} 的修改`);
          void refreshGit();
        } catch (err) {
          notify(err instanceof Error ? err.message : "撤销文件失败", "err");
        }
      }
    });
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
    void refreshProcesses();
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

  const handleStopAllProcesses = async () => {
    try {
      const res = await api<{ ok: boolean; stoppedCount: number }>(
        "/api/workbench/processes/stop-all",
        { method: "POST" }
      );
      notify(`已停止 ${res.stoppedCount} 个运行中的后台进程`);
      void refreshProcesses();
      if (procModal) {
        void handleInspectProcess(procModal.procId);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : "停止全部进程失败", "err");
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

  const handleCopyError = async (errText: string) => {
    try {
      await navigator.clipboard.writeText(errText);
      notify("已复制报错详情到剪贴板");
    } catch {
      notify("复制失败", "err");
    }
  };

  const handleExportTurnSummary = async () => {
    const targetEvents = turnScopedEvents.length > 0 ? turnScopedEvents : workspaceEvents;
    if (targetEvents.length === 0) {
      notify("当前没有可导出的活动记录", "err");
      return;
    }

    const lines: string[] = [];
    lines.push(`## Antigravity 工作摘要 · ${baseName(workspace || "当前工作区")}`);
    lines.push(`- 导出时间：${new Date().toLocaleString()}`);
    lines.push(`- 变更统计：\`+${totalStats.added} / -${totalStats.removed}\`（共 ${sessionFiles.length} 个文件，${targetEvents.length} 步操作）`);

    if (sessionFiles.length > 0) {
      lines.push("", "### 修改文件");
      for (const f of sessionFiles) {
        const tag = f.isNewFile ? " *(NEW)*" : "";
        lines.push(`- \`${f.relPath}\`${tag} (\`+${f.addedLines} / -${f.removedLines}\`)`);
      }
    }

    const cmds = targetEvents.filter((e) => isCommandTool(e.tool));
    if (cmds.length > 0) {
      lines.push("", "### 关键命令");
      for (const c of cmds) {
        const cmdStr = typeof c.argsPreview?.command === "string" ? c.argsPreview.command : c.summary;
        const statusStr = c.status === "error" || (c.exitCode !== undefined && c.exitCode !== null && c.exitCode !== 0)
          ? `❌ exit ${c.exitCode ?? "err"}`
          : "✅";
        lines.push(`- ${statusStr} \`${cmdStr.replace(/\r?\n/g, " ").slice(0, 140)}\``);
      }
    }

    const errors = targetEvents.filter((e) => e.status === "error");
    if (errors.length > 0) {
      lines.push("", "### 报错记录");
      for (const er of errors) {
        lines.push(`- **${er.tool}**: ${(er.error || er.summary || "执行失败").replace(/\r?\n/g, " ").slice(0, 200)}`);
      }
    }

    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      notify("已复制本轮 Markdown 工作摘要到剪贴板");
    } catch {
      notify("复制摘要失败", "err");
    }
  };

  const sortedProcesses = useMemo(() => {
    return [...processes].sort((a, b) => {
      if (a.status === "running" && b.status !== "running") return -1;
      if (a.status !== "running" && b.status === "running") return 1;
      return b.startedAt.localeCompare(a.startedAt);
    });
  }, [processes]);

  const runningProcesses = useMemo(
    () => sortedProcesses.filter((p) => p.status === "running"),
    [sortedProcesses]
  );

  // Workspace-scoped events for the active project
  const workspaceEvents = useMemo(
    () => events.filter((e) => matchesWorkspace(e, workspace)),
    [events, workspace]
  );

  // Current conversation turn events within active workspace
  const turnScopedEvents = useMemo<WorkbenchToolEvent[]>(() => {
    const turns = splitIntoTurns(workspaceEvents);
    return turns.length > 0 ? turns[turns.length - 1] : [];
  }, [workspaceEvents]);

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
    () =>
      groupEventsIntoTimeline(
        scopeToWorkspace ? workspaceEvents : events,
        streamFilter,
        searchQuery
      ),
    [scopeToWorkspace, workspaceEvents, events, streamFilter, searchQuery]
  );

  const handleTopbarMouseDown = (e: React.MouseEvent<HTMLElement>) => {
    if (e.button !== 0 || !embedded) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, select, input, a, [role='button'], .ag-theme-popover")) return;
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
            title="实时活动流 (Ctrl+1)"
          >
            <Activity size={14} />
            <span className="ag-nav-label">实时活动流</span>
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
            title="文件变更 (Ctrl+2)"
          >
            <FileDiff size={14} />
            <span className="ag-nav-label">文件变更</span>
            {(sessionFiles.length > 0 || gitState.files.length > 0) && (
              <span className="ag-pill-badge">
                {sessionFiles.length || gitState.files.length}
              </span>
            )}
          </button>

          <button
            type="button"
            className={`ag-nav-pill ${activeTab === "tools" ? "active" : ""}`}
            onClick={() => setActiveTab("tools")}
            title="可用工具目录 (Ctrl+3)"
          >
            <Wrench size={14} />
            <span className="ag-nav-label">工具箱</span>
          </button>

          <button
            type="button"
            className={`ag-nav-pill ${activeTab === "bridge" ? "active" : ""}`}
            onClick={() => setActiveTab("bridge")}
            title="桥接与 OAuth (Ctrl+4)"
          >
            <Shield size={14} />
            <span className="ag-nav-label">桥接与 OAuth</span>
          </button>
        </nav>

        <div className="ag-topbar-right">
          <button
            type="button"
            className={`ag-ro-pill ${readOnlyMode ? "active" : ""}`}
            title={
              readOnlyMode
                ? "只读安全模式已开启（点击恢复完整写入权限，Ctrl+Shift+L）"
                : "点击开启只读安全模式（拦截写入、删除与命令执行，Ctrl+Shift+L）"
            }
            onClick={() => void handleToggleReadOnly()}
          >
            {readOnlyMode ? <Lock size={12} /> : <Unlock size={12} />}
            <span className="ag-ro-label">{readOnlyMode ? "只读" : "可写"}</span>
          </button>

          {sortedProcesses.length > 0 && (
            <button
              type="button"
              className={`ag-proc-pill ${runningProcesses.length === 0 ? "idle" : ""}`}
              title="管理后台进程与实时日志"
              onClick={() => void handleInspectProcess(sortedProcesses[0].procId)}
            >
              <Cpu size={13} className={runningProcesses.length > 0 ? "spin" : ""} />
              <span className="ag-proc-label">
                {runningProcesses.length > 0
                  ? `${runningProcesses.length} 进程`
                  : `${sortedProcesses.length}`}
              </span>
            </button>
          )}

          {(totalStats.added > 0 || totalStats.removed > 0) && (
            <button
              type="button"
              className="ag-total-diff-pill"
              title="本轮对话文件改动统计（点击查看详情）"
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

          <div className="ag-theme-anchor" ref={themeMenuRef}>
            <button
              type="button"
              className={`ag-win-tool-btn ag-theme-trigger ${themeMenuOpen ? "active" : ""}`}
              title="纯黑主题 · 自定义主色"
              onClick={() => setThemeMenuOpen((v) => !v)}
            >
              <Palette size={13} />
              <span className="ag-theme-dot" />
            </button>

            {themeMenuOpen && (
              <div className="ag-theme-popover" role="dialog" aria-label="主题主色设置">
                <div className="ag-theme-popover-head">
                  <span>纯黑主题 · 主色</span>
                  <button
                    type="button"
                    className="ag-theme-reset-btn"
                    title="恢复默认冰川蓝"
                    onClick={() => setAccentHex(DEFAULT_ACCENT_HEX)}
                  >
                    <RotateCcw size={11} /> 重置
                  </button>
                </div>
                <div className="ag-theme-swatches">
                  {ACCENT_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className={`ag-swatch-btn ${accentHex === preset.hex ? "active" : ""}`}
                      title={preset.name}
                      onClick={() => setAccentHex(preset.hex)}
                    >
                      <span className="ag-swatch-circle" style={{ background: preset.hex }} />
                      <span className="ag-swatch-name">{preset.name}</span>
                    </button>
                  ))}
                </div>
                <label className="ag-theme-custom-row">
                  <span>自定义颜色</span>
                  <div className="ag-theme-color-input-wrap">
                    <input
                      type="color"
                      value={accentHex}
                      onChange={(e) => setAccentHex(e.target.value)}
                      aria-label="选择自定义主色"
                    />
                    <span className="mono">{accentHex.toUpperCase()}</span>
                  </div>
                </label>
              </div>
            )}
          </div>

          {embedded && (
            <div className="ag-win-controls">
              <button
                type="button"
                className={`ag-win-tool-btn ${hostState.alwaysOnTop ? "active" : ""}`}
                title={hostState.alwaysOnTop ? "取消窗口置顶" : "窗口置顶（小窗常驻最前）"}
                onClick={() => postHostMessage("toggle_always_on_top")}
              >
                {hostState.alwaysOnTop ? <PinOff size={13} /> : <Pin size={13} />}
              </button>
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

                <button
                  type="button"
                  className={`ag-filter-chip scope-chip ${scopeToWorkspace ? "active" : ""}`}
                  title={
                    scopeToWorkspace
                      ? "当前仅显示选中工作区的动态（点击切换为全部项目）"
                      : "当前显示全部项目动态（点击仅看当前工作区）"
                  }
                  onClick={() => setScopeToWorkspace((v) => !v)}
                >
                  {scopeToWorkspace ? "仅当前项目" : "全部项目"}
                </button>
              </div>

              <div className="ag-stream-actions">
                <div className="ag-search-box">
                  <Search size={12} />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="过滤文件名、命令或报错 (Ctrl+K)..."
                    aria-label="搜索活动流"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      className="ag-search-clear"
                      onClick={() => setSearchQuery("")}
                      aria-label="清空搜索"
                    >
                      <X size={11} />
                    </button>
                  )}
                </div>

                <span className="ag-sse-label">
                  <Radio size={12} className={sseConnected ? "icon-ok" : "icon-err"} />
                  {sseConnected ? "实时监听中" : "重连中..."}
                </span>
                <button
                  type="button"
                  className="btn-ghost"
                  title="查看与编辑当前项目的 Agent 规则与长期记忆 (.antigravity/)"
                  onClick={() => void handleOpenMemoryModal()}
                >
                  <BookOpen size={13} /> 记忆
                </button>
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
                      title="复制本轮 Markdown 工作摘要"
                      onClick={() => void handleExportTurnSummary()}
                    >
                      <FileDown size={13} /> 摘要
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

            {taskPlan && taskPlan.steps.length > 0 && (() => {
              const doneCount = taskPlan.steps.filter((s) => s.status === "done").length;
              const pct = Math.round((doneCount / taskPlan.steps.length) * 100);
              return (
                <section className="ag-plan-card" aria-label="Agent 实时任务计划">
                  <div className="ag-plan-head">
                    <button
                      type="button"
                      className="ag-plan-toggle"
                      onClick={() => setPlanCollapsed((v) => !v)}
                    >
                      <ListTodo size={14} className="ag-plan-icon" />
                      <span className="ag-plan-title">{taskPlan.title}</span>
                      <span className="ag-plan-counter tabular">
                        {doneCount}/{taskPlan.steps.length} ({pct}%)
                      </span>
                      {planCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                    </button>
                    <button
                      type="button"
                      className="ag-icon-btn"
                      title="关闭当前任务计划"
                      onClick={() => void handleClearPlan()}
                    >
                      <X size={13} />
                    </button>
                  </div>
                  <div className="ag-plan-progress-track">
                    <div className="ag-plan-progress-fill" style={{ width: `${pct}%` }} />
                  </div>
                  {!planCollapsed && (
                    <div className="ag-plan-steps">
                      {taskPlan.steps.map((step) => (
                        <div key={step.id} className={`ag-plan-step status-${step.status}`}>
                          <span className="ag-plan-step-icon">
                            {step.status === "done" ? (
                              <CheckCircle2 size={13} className="icon-ok" />
                            ) : step.status === "in_progress" ? (
                              <Loader2 size={13} className="spin ag-plan-icon" />
                            ) : step.status === "failed" ? (
                              <AlertCircle size={13} className="icon-err" />
                            ) : (
                              <Circle size={12} className="icon-muted" />
                            )}
                          </span>
                          <span className="ag-plan-step-title">{step.title}</span>
                          {step.note && <span className="ag-plan-step-note">{step.note}</span>}
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              );
            })()}

            {timelineBlocks.length === 0 ? (
              <div className="ag-hero-empty">
                <div className="ag-hero-glow">
                  <Sparkles size={24} />
                </div>
                <h2>{searchQuery ? "没有匹配的记录" : "等待 Gemini 实时操作..."}</h2>
                <p>
                  {searchQuery ? (
                    <>当前搜索词 <code>{searchQuery}</code> 下暂无匹配的活动记录。</>
                  ) : (
                    <>
                      当 Gemini 在 <code>{workspace || "本地项目"}</code> 中思考、修改文件或执行命令时，
                      这里会实时呈现思考过程与 <code>filename +n -n</code> 变更卡片，无冗余 IDE 界面。
                    </>
                  )}
                </p>
              </div>
            ) : (
              <div className="ag-timeline">
                {timelineBlocks.map((block) =>
                  block.kind === "turn_divider" ? (
                    <div key={block.key} className="ag-turn-divider">
                      <span className="ag-turn-line" />
                      <span className="ag-turn-badge">
                        第 {block.turnIndex} 轮 · {formatTimeShort(block.timestamp)}
                        {(block.added > 0 || block.removed > 0) && (
                          <>
                            {" · "}
                            {block.added > 0 && <span className="ag-stat-add">+{block.added}</span>}
                            {block.added > 0 && block.removed > 0 && " "}
                            {block.removed > 0 && <span className="ag-stat-del">-{block.removed}</span>}
                          </>
                        )}
                      </span>
                      {block.turnCheckpointId && (
                        <button
                          type="button"
                          className="ag-turn-rollback-btn"
                          title="将本轮所有被修改/新建的文件一键恢复到本轮开始前的状态"
                          onClick={() => handleRestoreCheckpoint(block.turnCheckpointId!)}
                        >
                          <History size={11} /> 撤回本轮
                        </button>
                      )}
                      <span className="ag-turn-line" />
                    </div>
                  ) : block.kind === "explore" ? (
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
                      onCopyError={(txt) => void handleCopyError(txt)}
                      onRevertFile={gitState.isGitRepo ? handleRevertFile : undefined}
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

        {activeTab === "tools" && (
          <ToolsCatalogView readOnlyMode={readOnlyMode} onNotify={notify} />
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
                <span>后台进程管理</span>
                {runningProcesses.length > 0 && (
                  <span className="bridge-status-tag ok">{runningProcesses.length} 运行中</span>
                )}
              </div>
              <div className="ag-head-actions">
                <button
                  type="button"
                  className={`btn-ghost ${procAutoPoll ? "active" : ""}`}
                  title={procAutoPoll ? "每 1.5 秒自动刷新并跟随底部（点击暂停）" : "已暂停自动刷新（点击恢复）"}
                  onClick={() => setProcAutoPoll((v) => !v)}
                >
                  <Radio size={12} className={procAutoPoll ? "icon-ok" : "icon-muted"} />
                  {procAutoPoll ? "跟随中" : "已暂停"}
                </button>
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
                    <Square size={12} /> 停止当前
                  </button>
                )}
                {runningProcesses.length > 1 && (
                  <button
                    type="button"
                    className="btn-danger"
                    onClick={() => void handleStopAllProcesses()}
                  >
                    <Square size={12} /> 全部停止
                  </button>
                )}
                <button type="button" className="ag-icon-btn" onClick={() => setProcModal(null)}>
                  <X size={15} />
                </button>
              </div>
            </div>

            {sortedProcesses.length > 1 && (
              <div className="ag-proc-tabs">
                {sortedProcesses.map((p) => (
                  <button
                    key={p.procId}
                    type="button"
                    className={`ag-proc-tab ${p.procId === procModal.procId ? "active" : ""}`}
                    onClick={() => void handleInspectProcess(p.procId)}
                  >
                    <span className={`ag-proc-dot ${p.status === "running" ? "running" : "stopped"}`} />
                    <span>{p.name || p.procId}</span>
                  </button>
                ))}
              </div>
            )}

            {procModal.info?.command && (
              <div className="ag-proc-modal-cmd mono">
                <span className={`bridge-status-tag ${procModal.info.status === "running" ? "ok" : "muted"}`}>
                  {procModal.info.status}
                </span>
                <span>{procModal.info.command}</span>
              </div>
            )}
            <pre ref={procLogsRef} className="ag-proc-modal-logs">
              {procModal.loading ? "加载日志中..." : procModal.logs}
            </pre>
          </div>
        </div>
      )}

      {memoryModal.open && (
        <div
          className="modal-backdrop"
          onClick={() => setMemoryModal((prev) => ({ ...prev, open: false }))}
        >
          <div className="ag-proc-modal ag-memory-modal" onClick={(e) => e.stopPropagation()}>
            <div className="ag-lightbox-head">
              <div className="ag-proc-modal-title">
                <BookOpen size={14} className="ag-plan-icon" />
                <span>项目记忆与 Agent 规则</span>
                <span className="bridge-status-tag muted">{baseName(workspace || "当前工作区")}</span>
              </div>
              <div className="ag-head-actions">
                <button
                  type="button"
                  className="btn-primary"
                  disabled={memoryModal.loading || memoryModal.saving}
                  onClick={() => void handleSaveMemoryModal()}
                >
                  <Save size={12} /> {memoryModal.saving ? "保存中..." : "保存"}
                </button>
                <button
                  type="button"
                  className="ag-icon-btn"
                  onClick={() => setMemoryModal((prev) => ({ ...prev, open: false }))}
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            <div className="ag-proc-tabs">
              <button
                type="button"
                className={`ag-proc-tab ${memoryModal.tab === "rules" ? "active" : ""}`}
                onClick={() => setMemoryModal((prev) => ({ ...prev, tab: "rules" }))}
              >
                项目规范 (.antigravity/rules.md)
              </button>
              <button
                type="button"
                className={`ag-proc-tab ${memoryModal.tab === "memory" ? "active" : ""}`}
                onClick={() => setMemoryModal((prev) => ({ ...prev, tab: "memory" }))}
              >
                长期记忆 (.antigravity/memory.md)
              </button>
            </div>

            <div className="ag-memory-body">
              {memoryModal.loading ? (
                <div className="ag-empty-detail">加载项目记忆中...</div>
              ) : memoryModal.tab === "rules" ? (
                <textarea
                  className="ag-memory-textarea"
                  value={memoryModal.rules}
                  onChange={(e) => setMemoryModal((prev) => ({ ...prev, rules: e.target.value }))}
                  placeholder="写下项目构建命令、代码规范、UI 风格偏好（例如：使用 pnpm、修改 GUI 后执行 build-gui.ps1 -Detached、保持纯黑液态玻璃风格）..."
                />
              ) : (
                <textarea
                  className="ag-memory-textarea"
                  value={memoryModal.memory}
                  onChange={(e) => setMemoryModal((prev) => ({ ...prev, memory: e.target.value }))}
                  placeholder="记录项目架构笔记、踩坑经验与关键路径，AI 下次开启新对话时可通过 memory_read 自动加载..."
                />
              )}
            </div>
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
