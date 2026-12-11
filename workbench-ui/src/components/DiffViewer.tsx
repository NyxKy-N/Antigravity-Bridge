import { useMemo, useState } from "react";
import { Columns2, Rows2 } from "lucide-react";

interface DiffViewerProps {
  diffText: string;
  truncated?: boolean;
  maxHeight?: number;
}

interface ParsedLine {
  kind: "meta" | "hunk" | "add" | "remove" | "context";
  text: string;
  oldNo: string;
  newNo: string;
}

interface SplitRow {
  kind: "meta" | "hunk" | "pair";
  metaText?: string;
  left?: { kind: "remove" | "context" | "empty"; no: string; text: string };
  right?: { kind: "add" | "context" | "empty"; no: string; text: string };
}

function parseUnifiedDiff(diffText: string): ParsedLine[] {
  const rawLines = diffText.split(/\r?\n/);
  const out: ParsedLine[] = [];
  let oldLine = 0;
  let newLine = 0;

  for (const line of rawLines) {
    if (
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("diff --git") ||
      line.startsWith("index ")
    ) {
      out.push({ kind: "meta", text: line, oldNo: "", newNo: "" });
      continue;
    }
    if (line.startsWith("@@")) {
      const m = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) {
        oldLine = Number.parseInt(m[1], 10);
        newLine = Number.parseInt(m[2], 10);
      }
      out.push({ kind: "hunk", text: line, oldNo: "··", newNo: "··" });
      continue;
    }
    if (line.startsWith("+")) {
      out.push({
        kind: "add",
        text: line.slice(1),
        oldNo: "",
        newNo: newLine > 0 ? String(newLine++) : "+"
      });
      continue;
    }
    if (line.startsWith("-")) {
      out.push({
        kind: "remove",
        text: line.slice(1),
        oldNo: oldLine > 0 ? String(oldLine++) : "-",
        newNo: ""
      });
      continue;
    }
    if (line === "... (diff truncated)") {
      out.push({ kind: "meta", text: line, oldNo: "", newNo: "" });
      continue;
    }
    const content = line.startsWith(" ") ? line.slice(1) : line;
    out.push({
      kind: "context",
      text: content,
      oldNo: oldLine > 0 ? String(oldLine++) : "",
      newNo: newLine > 0 ? String(newLine++) : ""
    });
  }

  return out;
}

function buildSplitRows(lines: ParsedLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const cur = lines[i];
    if (cur.kind === "meta" || cur.kind === "hunk") {
      rows.push({ kind: cur.kind, metaText: cur.text });
      i++;
      continue;
    }
    if (cur.kind === "context") {
      rows.push({
        kind: "pair",
        left: { kind: "context", no: cur.oldNo, text: cur.text },
        right: { kind: "context", no: cur.newNo, text: cur.text }
      });
      i++;
      continue;
    }
    // Pair consecutive removes and adds side by side
    const removes: ParsedLine[] = [];
    const adds: ParsedLine[] = [];
    while (i < lines.length && lines[i].kind === "remove") {
      removes.push(lines[i++]);
    }
    while (i < lines.length && lines[i].kind === "add") {
      adds.push(lines[i++]);
    }
    const count = Math.max(removes.length, adds.length);
    for (let k = 0; k < count; k++) {
      const r = removes[k];
      const a = adds[k];
      rows.push({
        kind: "pair",
        left: r
          ? { kind: "remove", no: r.oldNo, text: r.text }
          : { kind: "empty", no: "", text: "" },
        right: a
          ? { kind: "add", no: a.newNo, text: a.text }
          : { kind: "empty", no: "", text: "" }
      });
    }
  }
  return rows;
}

export function DiffViewer({ diffText, truncated, maxHeight = 360 }: DiffViewerProps) {
  const [viewMode, setViewMode] = useState<"unified" | "split">("unified");
  const lines = useMemo(() => parseUnifiedDiff(diffText), [diffText]);
  const splitRows = useMemo(
    () => (viewMode === "split" ? buildSplitRows(lines) : []),
    [lines, viewMode]
  );

  if (!diffText.trim()) {
    return <div className="diff-empty">无文本差异内容</div>;
  }

  return (
    <div className="ag-diff-wrap">
      <div className="ag-diff-bar">
        <span className="ag-diff-bar-label">差异视图</span>
        <div className="ag-diff-mode-toggle">
          <button
            type="button"
            className={`ag-diff-mode-btn ${viewMode === "unified" ? "active" : ""}`}
            onClick={() => setViewMode("unified")}
            title="上下合并视图"
          >
            <Rows2 size={12} /> 合并
          </button>
          <button
            type="button"
            className={`ag-diff-mode-btn ${viewMode === "split" ? "active" : ""}`}
            onClick={() => setViewMode("split")}
            title="左右并排对比视图"
          >
            <Columns2 size={12} /> 并排
          </button>
        </div>
      </div>

      <div className="ag-diff-box" style={{ maxHeight }}>
        {viewMode === "unified" ? (
          <div className="ag-diff-table">
            {lines.map((row, idx) => {
              if (row.kind === "meta") {
                return (
                  <div key={idx} className="ag-diff-row meta">
                    <span className="ag-diff-gutter" />
                    <span className="ag-diff-gutter" />
                    <span className="ag-diff-sign" />
                    <span className="ag-diff-code">{row.text}</span>
                  </div>
                );
              }
              const sign =
                row.kind === "add"
                  ? "+"
                  : row.kind === "remove"
                    ? "-"
                    : row.kind === "hunk"
                      ? "@"
                      : " ";
              return (
                <div key={idx} className={`ag-diff-row ${row.kind}`}>
                  <span className="ag-diff-gutter">{row.oldNo}</span>
                  <span className="ag-diff-gutter">{row.newNo}</span>
                  <span className="ag-diff-sign">{sign}</span>
                  <span className="ag-diff-code">{row.text || " "}</span>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="ag-diff-split-table">
            {splitRows.map((row, idx) => {
              if (row.kind === "meta" || row.kind === "hunk") {
                return (
                  <div key={idx} className={`ag-diff-split-banner ${row.kind}`}>
                    {row.metaText}
                  </div>
                );
              }
              return (
                <div key={idx} className="ag-diff-split-row">
                  <div className={`ag-diff-split-cell ${row.left?.kind ?? "empty"}`}>
                    <span className="ag-diff-gutter">{row.left?.no ?? ""}</span>
                    <span className="ag-diff-sign">
                      {row.left?.kind === "remove" ? "-" : " "}
                    </span>
                    <span className="ag-diff-code">{row.left?.text || " "}</span>
                  </div>
                  <div className={`ag-diff-split-cell ${row.right?.kind ?? "empty"}`}>
                    <span className="ag-diff-gutter">{row.right?.no ?? ""}</span>
                    <span className="ag-diff-sign">
                      {row.right?.kind === "add" ? "+" : " "}
                    </span>
                    <span className="ag-diff-code">{row.right?.text || " "}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {truncated && (
          <div className="ag-diff-truncated">
            Diff 较长，已截断部分上下文。可前往「文件变更」或 IDE 查看完整内容。
          </div>
        )}
      </div>
    </div>
  );
}
