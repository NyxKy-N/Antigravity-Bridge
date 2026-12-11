import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  Copy,
  Lock,
  RefreshCw,
  Search,
  ShieldCheck,
  Wrench,
  X,
  Zap
} from "lucide-react";
import { api } from "../utils/api";
import type { ToolCatalogItem, ToolCatalogResponse } from "../types";

interface ToolsCatalogViewProps {
  readOnlyMode: boolean;
  onNotify: (msg: string, type?: "ok" | "err") => void;
}

export function ToolsCatalogView({ readOnlyMode, onNotify }: ToolsCatalogViewProps) {
  const [catalog, setCatalog] = useState<ToolCatalogResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedCategory, setSelectedCategory] = useState<string>("全部");
  const [accessFilter, setAccessFilter] = useState<"all" | "readonly" | "write">("all");
  const [query, setQuery] = useState("");
  const [copiedName, setCopiedName] = useState<string | null>(null);

  const loadCatalog = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api<ToolCatalogResponse>("/api/workbench/tools");
      setCatalog(res);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "加载工具清单失败", "err");
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  const categories = useMemo(() => {
    if (!catalog) return ["全部"];
    const counts = new Map<string, number>();
    for (const t of catalog.tools) {
      counts.set(t.category, (counts.get(t.category) ?? 0) + 1);
    }
    return ["全部", ...Array.from(counts.keys())];
  }, [catalog]);

  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (!catalog) return counts;
    counts.set("全部", catalog.tools.length);
    for (const t of catalog.tools) {
      counts.set(t.category, (counts.get(t.category) ?? 0) + 1);
    }
    return counts;
  }, [catalog]);

  const filteredTools = useMemo<ToolCatalogItem[]>(() => {
    if (!catalog) return [];
    const q = query.trim().toLowerCase();
    return catalog.tools.filter((t) => {
      if (selectedCategory !== "全部" && t.category !== selectedCategory) return false;
      if (accessFilter === "readonly" && !t.readOnly) return false;
      if (accessFilter === "write" && t.readOnly) return false;
      if (!q) return true;
      return (
        t.name.toLowerCase().includes(q) ||
        t.title.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.category.toLowerCase().includes(q) ||
        t.parameters.some((p) => p.toLowerCase().includes(q))
      );
    });
  }, [catalog, selectedCategory, accessFilter, query]);

  const handleCopyToolName = async (name: string) => {
    try {
      await navigator.clipboard.writeText(name);
      setCopiedName(name);
      onNotify(`已复制工具名 ${name}`);
      window.setTimeout(() => setCopiedName((cur) => (cur === name ? null : cur)), 1400);
    } catch {
      onNotify("复制失败", "err");
    }
  };

  return (
    <div className="ag-tools-view">
      <div className="ag-tools-header">
        <div>
          <h1 className="bridge-heading">
            <Wrench size={18} className="ag-plan-icon" />
            <span>MCP 可用工具目录</span>
          </h1>
          <p className="bridge-subtitle">
            实时同步 Antigravity Bridge 已注册的全部本地与移动端 Agent 工具，支持按分类、权限与参数检索。
          </p>
        </div>

        <div className="ag-tools-kpi-group">
          {catalog && (
            <>
              <span className="ag-kpi-pill primary tabular">总计 {catalog.total} 个</span>
              <span className="ag-kpi-pill ok tabular">只读 {catalog.readOnlyCount}</span>
              <span className="ag-kpi-pill warn tabular">写入 / 执行 {catalog.writeExecCount}</span>
            </>
          )}
          <button
            type="button"
            className="mini-btn with-icon"
            onClick={() => void loadCatalog()}
            disabled={loading}
          >
            <RefreshCw size={13} className={loading ? "spin" : ""} />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {readOnlyMode && (
        <div className="ag-tools-ro-banner">
          <Lock size={14} />
          <span>
            当前已开启「只读安全锁定」：标有「写入 / 执行」的工具调用将被自动拦截，只读工具与规划模式不受影响。
          </span>
        </div>
      )}

      <div className="ag-tools-toolbar">
        <div className="ag-filter-group">
          {categories.map((cat) => (
            <button
              key={cat}
              type="button"
              className={`ag-filter-chip ${selectedCategory === cat ? "active" : ""}`}
              onClick={() => setSelectedCategory(cat)}
            >
              <span>{cat}</span>
              <span className="ag-chip-num tabular">{categoryCounts.get(cat) ?? 0}</span>
            </button>
          ))}
        </div>

        <div className="ag-tools-toolbar-right">
          <div className="segmented" role="group" aria-label="权限筛选">
            {(
              [
                ["all", "全部权限"],
                ["readonly", "仅只读"],
                ["write", "写入/执行"]
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`seg-btn ${accessFilter === key ? "active" : ""}`}
                onClick={() => setAccessFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="ag-search-box">
            <Search size={12} />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索工具名、描述或参数..."
              aria-label="搜索可用工具"
            />
            {query && (
              <button
                type="button"
                className="ag-search-clear"
                onClick={() => setQuery("")}
                aria-label="清空搜索"
              >
                <X size={11} />
              </button>
            )}
          </div>
        </div>
      </div>

      {loading && !catalog ? (
        <div className="ag-empty-card">正在加载 MCP 工具清单...</div>
      ) : filteredTools.length === 0 ? (
        <div className="ag-empty-card">没有匹配当前筛选条件的工具。</div>
      ) : (
        <div className="ag-tools-grid">
          {filteredTools.map((tool) => {
            const blockedNow = readOnlyMode && !tool.readOnly && tool.name !== "run_coding_task";
            return (
              <article
                key={tool.name}
                className={`ag-tool-card ${blockedNow ? "is-blocked" : ""}`}
              >
                <div className="ag-tool-card-top">
                  <div className="ag-tool-name-wrap">
                    <code className="ag-tool-name">{tool.name}</code>
                    <button
                      type="button"
                      className="ag-icon-btn"
                      title="复制工具名"
                      onClick={() => void handleCopyToolName(tool.name)}
                    >
                      {copiedName === tool.name ? (
                        <Check size={12} className="icon-ok" />
                      ) : (
                        <Copy size={12} />
                      )}
                    </button>
                  </div>
                  <div className="ag-tool-badges">
                    <span className={`ag-tool-perm-badge ${tool.readOnly ? "ro" : "rw"}`}>
                      {tool.readOnly ? (
                        <>
                          <ShieldCheck size={11} /> 只读
                        </>
                      ) : blockedNow ? (
                        <>
                          <Lock size={11} /> 已锁定
                        </>
                      ) : (
                        <>
                          <Zap size={11} /> 写入/执行
                        </>
                      )}
                    </span>
                    {tool.calls > 0 && (
                      <span className="ag-tool-usage-badge tabular" title="近期审计调用次数">
                        {tool.calls} 次
                      </span>
                    )}
                  </div>
                </div>

                <div className="ag-tool-title-row">
                  <span className="ag-tool-title">{tool.title}</span>
                  <span className="ag-tool-cat-tag">{tool.category}</span>
                </div>

                <p className="ag-tool-desc">{tool.description}</p>

                {tool.parameters.length > 0 && (
                  <div className="ag-tool-params">
                    {tool.parameters
                      .filter((p) => p !== "thought")
                      .slice(0, 8)
                      .map((param) => (
                        <span key={param} className="ag-param-chip mono">
                          {param}
                        </span>
                      ))}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
