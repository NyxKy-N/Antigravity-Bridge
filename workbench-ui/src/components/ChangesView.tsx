import { useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileCode2,
  FilePlus2,
  GitBranch,
  RefreshCw,
  RotateCcw,
  CheckCheck,
  Plus,
  Minus,
  Upload,
  Sparkles
} from "lucide-react";
import { api } from "../utils/api";
import {
  baseName,
  formatTimeShort,
  type GitState,
  type SessionFileChange
} from "../types";
import { DiffViewer } from "./DiffViewer";

interface ChangesViewProps {
  workspace: string;
  sessionFiles: SessionFileChange[];
  gitState: GitState;
  gitLoading: boolean;
  onRefreshGit: () => void;
  onOpenInIde: (path: string) => void;
  onNotify: (msg: string, type?: "ok" | "err") => void;
  onRequestConfirm: (opts: {
    title: string;
    message: string;
    confirmLabel: string;
    danger?: boolean;
    onConfirm: () => void;
  }) => void;
}

export function ChangesView({
  workspace,
  sessionFiles,
  gitState,
  gitLoading,
  onRefreshGit,
  onOpenInIde,
  onNotify,
  onRequestConfirm
}: ChangesViewProps) {
  const [expandedSession, setExpandedSession] = useState<Record<string, boolean>>({});
  const [expandedGit, setExpandedGit] = useState<Record<string, string>>({});
  const [loadingGitDiff, setLoadingGitDiff] = useState<Record<string, boolean>>({});
  const [commitMsg, setCommitMsg] = useState("");
  const [committing, setCommitting] = useState(false);
  const [pushing, setPushing] = useState(false);

  const toggleGitDiff = async (relFile: string) => {
    if (expandedGit[relFile] !== undefined) {
      setExpandedGit((prev) => {
        const next = { ...prev };
        delete next[relFile];
        return next;
      });
      return;
    }
    setLoadingGitDiff((prev) => ({ ...prev, [relFile]: true }));
    try {
      const res = await api<{ diff?: string }>(
        `/api/workbench/git?dir=${encodeURIComponent(workspace)}&file=${encodeURIComponent(relFile)}`
      );
      setExpandedGit((prev) => ({ ...prev, [relFile]: res.diff || "" }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "加载 Git Diff 失败", "err");
    } finally {
      setLoadingGitDiff((prev) => ({ ...prev, [relFile]: false }));
    }
  };

  const handleStageAll = async () => {
    try {
      await api("/api/workbench/git/stage-all", {
        method: "POST",
        body: JSON.stringify({ dir: workspace })
      });
      onNotify("已暂存全部变更");
      onRefreshGit();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "暂存失败", "err");
    }
  };

  const handleToggleStageFile = async (relFile: string, currentlyStaged: boolean) => {
    try {
      await api("/api/workbench/git/stage", {
        method: "POST",
        body: JSON.stringify({ dir: workspace, file: relFile, unstage: currentlyStaged })
      });
      onNotify(currentlyStaged ? `已取消暂存 ${baseName(relFile)}` : `已暂存 ${baseName(relFile)}`);
      onRefreshGit();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "切换暂存状态失败", "err");
    }
  };

  const handlePush = async () => {
    setPushing(true);
    try {
      await api("/api/workbench/git/push", {
        method: "POST",
        body: JSON.stringify({ dir: workspace })
      });
      onNotify("已推送到远程仓库");
      onRefreshGit();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "推送失败", "err");
    } finally {
      setPushing(false);
    }
  };

  const handleDraftCommitMsg = () => {
    const targetFiles =
      sessionFiles.length > 0
        ? sessionFiles.map((f) => f.fileName)
        : gitState.files.map((f) => baseName(f.path));
    if (targetFiles.length === 0) return;
    const unique = Array.from(new Set(targetFiles));
    const hasNew = sessionFiles.some((f) => f.isNewFile) || gitState.files.some((f) => f.untracked);
    const prefix = hasNew ? "feat" : "chore";
    const summary =
      unique.length <= 3
        ? unique.join(", ")
        : `${unique.slice(0, 3).join(", ")} 等 ${unique.length} 个文件`;
    setCommitMsg(`${prefix}: update ${summary}`);
  };

  const handleRevert = (relFile: string, untracked: boolean) => {
    onRequestConfirm({
      title: untracked ? "删除未跟踪文件" : "还原文件变更",
      message: untracked
        ? `确定要永久删除未跟踪文件 ${relFile} 吗？`
        : `确定要丢弃 ${relFile} 的本地未提交修改吗？`,
      confirmLabel: untracked ? "删除文件" : "还原修改",
      danger: true,
      onConfirm: async () => {
        try {
          await api("/api/workbench/git/revert", {
            method: "POST",
            body: JSON.stringify({ dir: workspace, file: relFile, untracked })
          });
          onNotify(`已处理 ${relFile}`);
          onRefreshGit();
        } catch (err) {
          onNotify(err instanceof Error ? err.message : "还原失败", "err");
        }
      }
    });
  };

  const handleCommit = async () => {
    const msg = commitMsg.trim();
    if (!msg) return;
    setCommitting(true);
    try {
      await api("/api/workbench/git/commit", {
        method: "POST",
        body: JSON.stringify({ dir: workspace, message: msg })
      });
      setCommitMsg("");
      onNotify("Git 提交成功");
      onRefreshGit();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "提交失败", "err");
    } finally {
      setCommitting(false);
    }
  };

  return (
    <div className="ag-changes-wrap">
      <section className="ag-section">
        <div className="ag-section-head">
          <div>
            <h2>本会话 Gemini 修改的文件</h2>
            <p className="ag-section-sub">按文件汇总实时写入与替换记录，点击展开最近一次 Diff</p>
          </div>
          <span className="ag-count-pill">{sessionFiles.length} 个文件</span>
        </div>

        {sessionFiles.length === 0 ? (
          <div className="ag-empty-card">当前会话还没有文件修改记录。</div>
        ) : (
          <div className="ag-file-list">
            {sessionFiles.map((item) => {
              const isOpen = Boolean(expandedSession[item.filePath]);
              return (
                <div key={item.filePath} className="ag-file-card success">
                  <div
                    className="ag-file-card-head"
                    role="button"
                    tabIndex={0}
                    onClick={() =>
                      setExpandedSession((prev) => ({
                        ...prev,
                        [item.filePath]: !prev[item.filePath]
                      }))
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setExpandedSession((prev) => ({
                          ...prev,
                          [item.filePath]: !prev[item.filePath]
                        }));
                      }
                    }}
                  >
                    <span className="ag-status-dot">
                      {item.isNewFile ? (
                        <FilePlus2 size={14} className="icon-new" />
                      ) : (
                        <FileCode2 size={14} className="icon-edit" />
                      )}
                    </span>
                    <div className="ag-file-name-group" title={item.filePath}>
                      <span className="ag-file-name">{item.fileName}</span>
                      {item.relPath !== item.fileName && (
                        <span className="ag-file-dir">{item.relPath}</span>
                      )}
                      {item.isNewFile && <span className="ag-badge-new">NEW</span>}
                    </div>
                    <div className="ag-diff-counters">
                      {item.addedLines > 0 && <span className="ag-stat-add">+{item.addedLines}</span>}
                      {item.removedLines > 0 && <span className="ag-stat-del">-{item.removedLines}</span>}
                    </div>
                    <span className="ag-meta-duration">
                      {item.editsCount} 次 · {formatTimeShort(item.lastTimestamp)}
                    </span>
                    <button
                      type="button"
                      className="ag-icon-btn"
                      title="在 Antigravity IDE 中打开"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenInIde(item.filePath);
                      }}
                    >
                      <ExternalLink size={13} />
                    </button>
                    <span className="ag-chevron">
                      {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    </span>
                  </div>

                  {isOpen && (
                    <div className="ag-file-card-body">
                      {item.lastDiff?.diffSnippet ? (
                        <DiffViewer
                          diffText={item.lastDiff.diffSnippet}
                          truncated={item.lastDiff.truncated}
                        />
                      ) : (
                        <div className="ag-empty-detail">暂无 Diff 预览</div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="ag-section">
        <div className="ag-section-head">
          <div>
            <h2 className="ag-git-title">
              <GitBranch size={15} />
              <span>Git 工作区状态</span>
              {gitState.branch && <span className="ag-branch-pill">{gitState.branch}</span>}
            </h2>
            <p className="ag-section-sub">
              {gitState.isGitRepo ? `当前目录：${workspace}` : "当前工作区尚未初始化 Git 仓库"}
            </p>
          </div>
          <div className="ag-head-actions">
            {gitState.isGitRepo && gitState.files.length > 0 && (
              <button type="button" className="btn-ghost" onClick={handleStageAll}>
                <CheckCheck size={13} /> 全部暂存
              </button>
            )}
            {gitState.isGitRepo && (
              <button
                type="button"
                className="btn-ghost"
                onClick={() => void handlePush()}
                disabled={pushing}
                title="执行 git push 推送当前分支到远程"
              >
                <Upload size={13} /> {pushing ? "推送中..." : "推送"}
              </button>
            )}
            <button type="button" className="btn-ghost" onClick={onRefreshGit} disabled={gitLoading}>
              <RefreshCw size={13} className={gitLoading ? "spin" : ""} /> 刷新
            </button>
          </div>
        </div>

        {gitState.isGitRepo && gitState.files.length > 0 ? (
          <>
            <div className="ag-file-list">
              {gitState.files.map((f) => {
                const isOpen = expandedGit[f.path] !== undefined;
                const isLoading = Boolean(loadingGitDiff[f.path]);
                return (
                  <div key={f.path} className="ag-file-card success">
                    <div
                      className="ag-file-card-head"
                      role="button"
                      tabIndex={0}
                      onClick={() => void toggleGitDiff(f.path)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          void toggleGitDiff(f.path);
                        }
                      }}
                    >
                      <span className={`ag-git-badge status-${f.statusLabel.toLowerCase()}`}>
                        {f.statusLabel}
                      </span>
                      <div className="ag-file-name-group" title={f.path}>
                        <span className="ag-file-name">{baseName(f.path)}</span>
                        <span className="ag-file-dir">{f.path}</span>
                      </div>
                      <div className="ag-diff-counters">
                        {typeof f.addedLines === "number" && f.addedLines > 0 && (
                          <span className="ag-stat-add">+{f.addedLines}</span>
                        )}
                        {typeof f.removedLines === "number" && f.removedLines > 0 && (
                          <span className="ag-stat-del">-{f.removedLines}</span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="ag-icon-btn"
                        title={f.staged ? "取消暂存此文件" : "暂存此文件"}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleToggleStageFile(f.path, Boolean(f.staged));
                        }}
                      >
                        {f.staged ? <Minus size={13} /> : <Plus size={13} />}
                      </button>
                      <button
                        type="button"
                        className="ag-icon-btn"
                        title={f.untracked ? "删除文件" : "还原修改"}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRevert(f.path, f.untracked);
                        }}
                      >
                        <RotateCcw size={13} />
                      </button>
                      <span className="ag-chevron">
                        {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      </span>
                    </div>
                    {isOpen && (
                      <div className="ag-file-card-body">
                        {isLoading ? (
                          <div className="ag-empty-detail">加载 Diff 中...</div>
                        ) : (
                          <DiffViewer diffText={expandedGit[f.path]} />
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="ag-commit-bar">
              <button
                type="button"
                className="btn-ghost"
                title="根据变更文件自动草拟提交信息"
                onClick={handleDraftCommitMsg}
              >
                <Sparkles size={13} /> 草拟
              </button>
              <input
                type="text"
                className="ag-commit-input"
                placeholder="输入提交说明（例如：feat: 优化实时活动流界面）..."
                value={commitMsg}
                onChange={(e) => setCommitMsg(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleCommit();
                }}
              />
              <button
                type="button"
                className="btn-primary"
                disabled={!commitMsg.trim() || committing}
                onClick={() => void handleCommit()}
              >
                {committing ? "提交中..." : "提交暂存"}
              </button>
            </div>
          </>
        ) : gitState.isGitRepo ? (
          <div className="ag-empty-card">工作区干净，无未提交变更。</div>
        ) : null}
      </section>
    </div>
  );
}
