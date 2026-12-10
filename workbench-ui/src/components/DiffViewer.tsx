import { useMemo } from "react";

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

function parseUnifiedDiff(diffText: string): ParsedLine[] {
  const rawLines = diffText.split(/\r?\n/);
  const out: ParsedLine[] = [];
  let oldLine = 0;
  let newLine = 0;

  for (const line of rawLines) {
    if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("diff --git") || line.startsWith("index ")) {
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

export function DiffViewer({ diffText, truncated, maxHeight = 360 }: DiffViewerProps) {
  const lines = useMemo(() => parseUnifiedDiff(diffText), [diffText]);

  if (!diffText.trim()) {
    return <div className="diff-empty">无文本差异内容</div>;
  }

  return (
    <div className="ag-diff-box" style={{ maxHeight }}>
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
          const sign = row.kind === "add" ? "+" : row.kind === "remove" ? "-" : row.kind === "hunk" ? "@" : " ";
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
      {truncated && (
        <div className="ag-diff-truncated">Diff 较长，已截断部分上下文。可前往「文件变更」或 IDE 查看完整内容。</div>
      )}
    </div>
  );
}
