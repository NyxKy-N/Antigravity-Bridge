import { useCallback, useEffect, useState } from "react";
import {
  Copy,
  Check,
  Eye,
  EyeOff,
  Play,
  Square,
  RotateCw,
  FolderOpen,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Radio
} from "lucide-react";
import {
  api,
  isEmbeddedWebView,
  postHostMessage,
  type HostBridgeState
} from "../utils/api";

interface OAuthSummary {
  clients: Array<{
    clientId: string;
    clientName?: string;
    createdAt: number;
    redirectOriginCount: number;
  }>;
  accessTokens: Array<{
    tokenId: string;
    clientId: string;
    scopes: string[];
    resource?: string;
    createdAt: number;
    expiresAt: number;
    neverExpires?: boolean;
    expired: boolean;
  }>;
  refreshTokens: Array<{
    tokenId: string;
    clientId: string;
    scopes: string[];
    resource?: string;
    createdAt: number;
    expiresAt: number;
    consumedAt?: number;
    neverExpires?: boolean;
    expired: boolean;
  }>;
}

interface HttpLogEntry {
  timestamp: string;
  method: string;
  path: string;
  status: number;
  ms: number;
  rpcMethod?: string;
  authMethod?: string;
}

interface OAuthPayload {
  host: string;
  port: number;
  localMcpUrl: string;
  publicMcpUrl: string | null;
  tailscaleFunnel: {
    available: boolean;
    publicUrl: string | null;
    rawStatus: string;
  };
  adminPassphrase: string;
  bearerToken: string;
  oauth: OAuthSummary;
  recentHttpLogs: HttpLogEntry[];
}

interface AuditSummaryPayload {
  totalCalls: number;
  successCount: number;
  errorCount: number;
  byTool: Array<{
    tool: string;
    total: number;
    success: number;
    error: number;
    lastUsedAt: string;
  }>;
  recent: Array<{
    timestamp: string;
    tool: string;
    outcome: "started" | "success" | "error";
    authMethod: string;
    workingDir?: string;
    details?: Record<string, unknown>;
  }>;
}

interface BridgeOAuthPanelProps {
  hostState: HostBridgeState;
  onNotify: (msg: string, type?: "ok" | "err") => void;
  onRequestConfirm: (opts: {
    title: string;
    message: string;
    confirmLabel: string;
    danger?: boolean;
    onConfirm: () => void;
  }) => void;
}

function formatTs(epochSec: number): string {
  if (!epochSec) return "-";
  return new Date(epochSec * 1000).toLocaleString();
}

export function BridgeOAuthPanel({
  hostState,
  onNotify,
  onRequestConfirm
}: BridgeOAuthPanelProps) {
  const [data, setData] = useState<OAuthPayload | null>(null);
  const [auditData, setAuditData] = useState<AuditSummaryPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [showPass, setShowPass] = useState(false);
  const [showBearer, setShowBearer] = useState(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);

  const embedded = isEmbeddedWebView();

  const loadOAuthData = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [res, auditRes] = await Promise.all([
        api<OAuthPayload>("/api/workbench/oauth"),
        api<AuditSummaryPayload>("/api/workbench/audit").catch(() => null)
      ]);
      setData(res);
      if (auditRes) setAuditData(auditRes);
    } catch (err) {
      if (!silent) {
        onNotify(`加载 OAuth 与隧道信息失败: ${err instanceof Error ? err.message : String(err)}`, "err");
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadOAuthData(false);
    if (embedded) {
      postHostMessage("get_bridge_status");
    }
  }, [loadOAuthData, embedded]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = setInterval(() => {
      void loadOAuthData(true);
      if (embedded) {
        postHostMessage("get_bridge_status");
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [autoRefresh, embedded, loadOAuthData]);

  const copyValue = async (key: string, label: string, value: string) => {
    if (!value) {
      onNotify(`${label} 暂未就绪`, "err");
      return;
    }
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(key);
      onNotify(`已复制 ${label}`);
      setTimeout(() => {
        setCopiedField((prev) => (prev === key ? null : prev));
      }, 1400);
    } catch (err) {
      onNotify(`复制失败: ${err instanceof Error ? err.message : String(err)}`, "err");
    }
  };

  const handleRevokeToken = (tokenId: string, kind: "访问令牌" | "刷新令牌") => {
    onRequestConfirm({
      title: `吊销 ${kind}`,
      message: `确定吊销令牌 ${tokenId} 吗？吊销后 Gemini 需要重新授权或刷新。`,
      confirmLabel: "吊销令牌",
      danger: true,
      onConfirm: () => {
        void (async () => {
          try {
            await api("/api/workbench/oauth/revoke", {
              method: "POST",
              body: JSON.stringify({ tokenId })
            });
            onNotify(`已吊销 ${kind}: ${tokenId}`);
            await loadOAuthData();
          } catch (err) {
            onNotify(`吊销失败: ${err instanceof Error ? err.message : String(err)}`, "err");
          }
        })();
      }
    });
  };

  const handleRevokeAll = () => {
    onRequestConfirm({
      title: "吊销全部 OAuth 令牌",
      message: "确定吊销所有已签发的访问令牌和刷新令牌吗？吊销后 Gemini 需要重新输入授权口令授权。",
      confirmLabel: "吊销全部",
      danger: true,
      onConfirm: () => {
        void (async () => {
          try {
            const res = await api<{ revokedCount: number }>("/api/workbench/oauth/revoke-all", {
              method: "POST",
              body: JSON.stringify({})
            });
            onNotify(`已吊销全部 ${res.revokedCount} 个 OAuth 令牌`);
            await loadOAuthData(false);
          } catch (err) {
            onNotify(`操作失败: ${err instanceof Error ? err.message : String(err)}`, "err");
          }
        })();
      }
    });
  };

  const activeMcpUrl = hostState.currentMcpUrl || data?.publicMcpUrl || data?.localMcpUrl || "";
  const passphrase = hostState.passphrase || data?.adminPassphrase || "";
  const bearer = hostState.bearerToken || data?.bearerToken || "";
  const tunnelMode = hostState.tunnelMode || "tailscale";
  const bridgeRunning = hostState.bridgeRunning ?? true;
  const bridgeStarting = hostState.bridgeStarting ?? false;

  return (
    <div className="bridge-view">
      <div className="bridge-header">
        <div>
          <h1 className="bridge-heading">隧道与 OAuth 状态管理</h1>
          <p className="bridge-subtitle">
            管理本地 MCP 桥接进程、Tailscale / Cloudflare 隧道模式、永久有效 Gemini OAuth 2.1 令牌与实时 HTTP 日志。
          </p>
        </div>
        <div className="cred-actions">
          <button
            type="button"
            className={`mini-btn with-icon ${autoRefresh ? "active-chip" : ""}`}
            onClick={() => setAutoRefresh((v) => !v)}
            title="每 5 秒自动刷新 OAuth 与日志"
          >
            <span>{autoRefresh ? "自动刷新: 开" : "自动刷新: 关"}</span>
          </button>
          <button
            type="button"
            className="mini-btn with-icon"
            onClick={() => void loadOAuthData(false)}
            disabled={loading}
          >
            <RefreshCw size={13} className={loading ? "spin" : ""} />
            <span>立即刷新</span>
          </button>
        </div>
      </div>

      {/* Host Controls Card */}
      <section className="bridge-section">
        <div className="bridge-section-head">
          <h2>服务与隧道控制</h2>
          <div className="bridge-pill-row">
            <span className={`bridge-status-tag ${bridgeStarting ? "warn" : bridgeRunning ? "ok" : "muted"}`}>
              <Radio size={12} />
              <span>{bridgeStarting ? "MCP 启动中" : bridgeRunning ? "MCP 运行中" : "MCP 已停止"}</span>
            </span>
            {hostState.geminiRunning !== undefined && (
              <span className={`bridge-status-tag ${hostState.geminiRunning ? "ok" : "muted"}`}>
                <span>{hostState.geminiRunning ? "Gemini 运行中" : "Gemini 未运行"}</span>
              </span>
            )}
          </div>
        </div>

        {embedded ? (
          <div className="bridge-controls-grid">
            <div className="bridge-btn-group">
              <button
                type="button"
                className={bridgeRunning || bridgeStarting ? "wb-btn-danger with-icon" : "wb-btn-primary with-icon"}
                onClick={() => postHostMessage(bridgeRunning || bridgeStarting ? "stop_bridge" : "start_bridge")}
              >
                {bridgeRunning || bridgeStarting ? <Square size={14} /> : <Play size={14} />}
                <span>{bridgeRunning || bridgeStarting ? "停止 MCP" : "启动 MCP"}</span>
              </button>
              <button
                type="button"
                className="wb-btn-secondary with-icon"
                disabled={!bridgeRunning && !bridgeStarting}
                onClick={() => postHostMessage("restart_bridge")}
              >
                <RotateCw size={14} />
                <span>重启 MCP</span>
              </button>
              <button
                type="button"
                className="wb-btn-secondary with-icon"
                onClick={() => postHostMessage("open_gemini")}
              >
                <ExternalLink size={14} />
                <span>打开 Gemini</span>
              </button>
              <button
                type="button"
                className="wb-btn-secondary with-icon"
                onClick={() => postHostMessage("open_folder")}
              >
                <FolderOpen size={14} />
                <span>打开项目目录</span>
              </button>
            </div>

            <div className="tunnel-mode-row">
              <span className="field-label">隧道模式</span>
              <div className="segmented" role="group" aria-label="隧道模式">
                {(["tailscale", "cloudflare", "local"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={`seg-btn ${tunnelMode === mode ? "active" : ""}`}
                    onClick={() => postHostMessage("set_tunnel_mode", { mode })}
                  >
                    {mode === "tailscale"
                      ? "Tailscale 永久域名"
                      : mode === "cloudflare"
                        ? "Cloudflare 隧道"
                        : "仅本地 HTTP"}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <p className="bridge-hint-text">
            当前正通过独立浏览器访问本地工作台，服务正在 127.0.0.1:{data?.port ?? 3847} 运行。启停进程与切换隧道请在桌面客户端窗口顶栏切至“桥接控制”或使用工作台内嵌模式操作。
          </p>
        )}

        {data?.tailscaleFunnel.rawStatus && (
          <pre className="funnel-status-box">{data.tailscaleFunnel.rawStatus}</pre>
        )}
      </section>

      {/* Connection Credentials */}
      <section className="bridge-section">
        <div className="bridge-section-head">
          <h2>连接信息与凭据</h2>
          <span className="muted-caption">仅本机回环可读，请勿分享口令与令牌</span>
        </div>

        <div className="cred-grid">
          <div className="cred-row">
            <label className="field-label" htmlFor="credMcpUrl">公网 / 当前 MCP 地址</label>
            <input
              id="credMcpUrl"
              className="cred-input mono"
              type="text"
              readOnly
              value={activeMcpUrl || "(未连接)"}
            />
            <button
              type="button"
              className="mini-btn with-icon"
              onClick={() => void copyValue("url", "MCP 地址", activeMcpUrl)}
            >
              {copiedField === "url" ? <Check size={13} /> : <Copy size={13} />}
              <span>{copiedField === "url" ? "已复制" : "复制"}</span>
            </button>
          </div>

          <div className="cred-row">
            <label className="field-label" htmlFor="credPassphrase">授权口令</label>
            <input
              id="credPassphrase"
              className="cred-input mono"
              type={showPass ? "text" : "password"}
              readOnly
              value={passphrase}
            />
            <div className="cred-actions">
              <button
                type="button"
                className="mini-btn with-icon"
                onClick={() => setShowPass((v) => !v)}
              >
                {showPass ? <EyeOff size={13} /> : <Eye size={13} />}
                <span>{showPass ? "隐藏" : "显示"}</span>
              </button>
              <button
                type="button"
                className="mini-btn with-icon"
                onClick={() => void copyValue("pass", "授权口令", passphrase)}
              >
                {copiedField === "pass" ? <Check size={13} /> : <Copy size={13} />}
                <span>{copiedField === "pass" ? "已复制" : "复制"}</span>
              </button>
            </div>
          </div>

          <div className="cred-row">
            <label className="field-label" htmlFor="credBearer">Bearer 令牌</label>
            <input
              id="credBearer"
              className="cred-input mono"
              type={showBearer ? "text" : "password"}
              readOnly
              value={bearer}
            />
            <div className="cred-actions">
              <button
                type="button"
                className="mini-btn with-icon"
                onClick={() => setShowBearer((v) => !v)}
              >
                {showBearer ? <EyeOff size={13} /> : <Eye size={13} />}
                <span>{showBearer ? "隐藏" : "显示"}</span>
              </button>
              <button
                type="button"
                className="mini-btn with-icon"
                onClick={() => void copyValue("bearer", "Bearer 令牌", bearer)}
              >
                {copiedField === "bearer" ? <Check size={13} /> : <Copy size={13} />}
                <span>{copiedField === "bearer" ? "已复制" : "复制"}</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* OAuth 2.1 Clients & Tokens */}
      <section className="bridge-section">
        <div className="bridge-section-head">
          <h2>
            <ShieldCheck size={16} className="inline-icon" />
            <span>OAuth 2.1 客户端与永久令牌</span>
          </h2>
          <div className="cred-actions">
            <span className="muted-caption tabular">
              {data?.oauth.clients.length ?? 0} 个客户端 · {data?.oauth.accessTokens.length ?? 0} 个访问令牌 · {data?.oauth.refreshTokens.length ?? 0} 个刷新令牌
            </span>
            {data && (data.oauth.accessTokens.length > 0 || data.oauth.refreshTokens.length > 0) && (
              <button
                type="button"
                className="danger-mini-btn with-icon"
                onClick={handleRevokeAll}
              >
                <Trash2 size={12} />
                <span>吊销全部</span>
              </button>
            )}
          </div>
        </div>

        <div className="oauth-columns">
          <div className="oauth-subblock">
            <h3>已注册客户端</h3>
            {!data || data.oauth.clients.length === 0 ? (
              <div className="empty-hint">暂无动态注册客户端</div>
            ) : (
              <div className="oauth-list">
                {data.oauth.clients.map((c) => (
                  <div key={c.clientId} className="oauth-item">
                    <div className="oauth-item-top">
                      <span className="mono">{c.clientName || "OAuth Client"}</span>
                      <span className="muted-caption">{formatTs(c.createdAt)}</span>
                    </div>
                    <div className="muted-caption mono">{c.clientId} · {c.redirectOriginCount} 个回调地址</div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="oauth-subblock">
            <h3>活动令牌</h3>
            {!data || (data.oauth.accessTokens.length === 0 && data.oauth.refreshTokens.length === 0) ? (
              <div className="empty-hint">暂无活动 OAuth 令牌</div>
            ) : (
              <div className="oauth-list">
                {data.oauth.accessTokens.map((t) => (
                  <div key={`at-${t.tokenId}`} className="oauth-item">
                    <div className="oauth-item-top">
                      <span className={`bridge-status-tag ${t.expired ? "err" : "ok"}`}>
                        Access · {t.neverExpires ? "永久有效" : t.expired ? "已过期" : "有效"}
                      </span>
                      <button
                        type="button"
                        className="danger-mini-btn with-icon"
                        onClick={() => handleRevokeToken(t.tokenId, "访问令牌")}
                      >
                        <Trash2 size={12} />
                        <span>吊销</span>
                      </button>
                    </div>
                    <div className="muted-caption mono">ID {t.tokenId} · {t.clientId}</div>
                    <div className="muted-caption tabular">
                      {t.neverExpires ? "有效期: 永久有效（仅手动吊销失效）" : `到期: ${formatTs(t.expiresAt)}`}
                    </div>
                  </div>
                ))}
                {data.oauth.refreshTokens.map((t) => (
                  <div key={`rt-${t.tokenId}`} className="oauth-item">
                    <div className="oauth-item-top">
                      <span className={`bridge-status-tag ${t.expired ? "err" : t.neverExpires ? "ok" : t.consumedAt ? "warn" : "ok"}`}>
                        Refresh · {t.neverExpires ? "永久有效" : t.expired ? "已过期" : t.consumedAt ? "宽限期已轮换" : "有效"}
                      </span>
                      <button
                        type="button"
                        className="danger-mini-btn with-icon"
                        onClick={() => handleRevokeToken(t.tokenId, "刷新令牌")}
                      >
                        <Trash2 size={12} />
                        <span>吊销</span>
                      </button>
                    </div>
                    <div className="muted-caption mono">ID {t.tokenId} · {t.clientId}</div>
                    <div className="muted-caption tabular">
                      {t.neverExpires ? "有效期: 永久有效（可重复安全刷新）" : `到期: ${formatTs(t.expiresAt)}`}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Recent MCP / OAuth HTTP Logs */}
      <section className="bridge-section">
        <div className="bridge-section-head">
          <h2>最近 MCP 与 OAuth HTTP 请求</h2>
          <span className="muted-caption">仅记录协议请求，不记录工作台页面轮询与静态资源</span>
        </div>
        {!data || data.recentHttpLogs.length === 0 ? (
          <div className="empty-hint">暂无近期 HTTP 记录</div>
        ) : (
          <div className="http-log-table-wrap">
            <table className="http-log-table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>请求</th>
                  <th>RPC</th>
                  <th>认证</th>
                  <th>状态</th>
                  <th>耗时</th>
                </tr>
              </thead>
              <tbody>
                {data.recentHttpLogs.slice(0, 25).map((entry, idx) => (
                  <tr key={`${entry.timestamp}-${idx}`}>
                    <td className="tabular muted-caption">
                      {new Date(entry.timestamp).toLocaleTimeString()}
                    </td>
                    <td className="mono">{entry.method} {entry.path}</td>
                    <td className="mono muted-caption">{entry.rpcMethod || "-"}</td>
                    <td className="muted-caption">{entry.authMethod || "none"}</td>
                    <td>
                      <span className={`http-status ${entry.status >= 400 ? "err" : "ok"} tabular`}>
                        {entry.status}
                      </span>
                    </td>
                    <td className="tabular muted-caption">{entry.ms}ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Tool Call Audit Summary */}
      <section className="bridge-section">
        <div className="bridge-section-head">
          <h2>工具调用审计统计</h2>
          {auditData && (
            <div className="audit-kpi-row">
              <span className="bridge-status-tag muted tabular">总计 {auditData.totalCalls}</span>
              <span className="bridge-status-tag ok tabular">成功 {auditData.successCount}</span>
              {auditData.errorCount > 0 && (
                <span className="bridge-status-tag err tabular">失败 {auditData.errorCount}</span>
              )}
            </div>
          )}
        </div>

        {!auditData || auditData.byTool.length === 0 ? (
          <div className="empty-hint">暂无工具调用审计记录</div>
        ) : (
          <div className="audit-grid">
            <div className="audit-tools-chips">
              {auditData.byTool.slice(0, 14).map((item) => (
                <div key={item.tool} className={`audit-tool-chip ${item.error > 0 ? "has-err" : ""}`}>
                  <span className="mono">{item.tool}</span>
                  <span className="audit-chip-count tabular">{item.total}</span>
                  {item.error > 0 && (
                    <span className="audit-chip-err tabular">✕{item.error}</span>
                  )}
                </div>
              ))}
            </div>

            <div className="http-log-table-wrap">
              <table className="http-log-table">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>工具</th>
                    <th>结果</th>
                    <th>来源</th>
                  </tr>
                </thead>
                <tbody>
                  {auditData.recent.slice(0, 20).map((entry, idx) => (
                    <tr key={`${entry.timestamp}-${entry.tool}-${idx}`}>
                      <td className="tabular muted-caption">
                        {new Date(entry.timestamp).toLocaleTimeString()}
                      </td>
                      <td className="mono">{entry.tool}</td>
                      <td>
                        <span className={`http-status ${entry.outcome === "error" ? "err" : "ok"}`}>
                          {entry.outcome === "error"
                            ? entry.details?.blockedByReadOnlyMode
                              ? "只读拦截"
                              : "失败"
                            : "成功"}
                        </span>
                      </td>
                      <td className="muted-caption">{entry.authMethod}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
