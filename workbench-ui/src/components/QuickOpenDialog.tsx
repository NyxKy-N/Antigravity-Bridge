import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";

interface TreeEntry {
  path: string;
  type: "dir" | "file";
}

interface QuickOpenDialogProps {
  open: boolean;
  entries: TreeEntry[];
  onSelect: (relPath: string) => void;
  onClose: () => void;
}

export function QuickOpenDialog({
  open,
  entries,
  onSelect,
  onClose
}: QuickOpenDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const titleId = useId();
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);

  const files = useMemo(
    () => entries.filter((e) => e.type === "file").map((e) => e.path.replace(/\//g, "\\")),
    [entries]
  );

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return files.slice(0, 40);
    const terms = q.split(/\s+/).filter(Boolean);
    return files
      .filter((p) => {
        const lp = p.toLowerCase();
        return terms.every((t) => lp.includes(t));
      })
      .slice(0, 40);
  }, [files, query]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setQuery("");
      setSelectedIdx(0);
      dialog.returnValue = "";
      dialog.showModal();
      setTimeout(() => inputRef.current?.focus(), 0);
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  const pickFile = (relPath: string) => {
    dialogRef.current?.close("picked");
    onSelect(relPath);
  };

  return (
    <dialog
      ref={dialogRef}
      className="wb-dialog quick-open-dialog"
      aria-labelledby={titleId}
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = "";
        onClose();
      }}
      onCancel={(e) => {
        e.preventDefault();
        dialogRef.current?.close("cancel");
      }}
    >
      <div className="quick-open-card">
        <div className="quick-open-input-wrap">
          <Search size={15} className="muted-icon" />
          <input
            ref={inputRef}
            id={titleId}
            type="text"
            aria-label="快速打开文件"
            placeholder="输入文件名或路径关键字，回车打开 (Esc 关闭)..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelectedIdx((i) => Math.min(matches.length - 1, i + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelectedIdx((i) => Math.max(0, i - 1));
              } else if (e.key === "Enter" && matches[selectedIdx]) {
                e.preventDefault();
                pickFile(matches[selectedIdx]);
              }
            }}
          />
        </div>
        <div className="quick-open-list">
          {matches.length === 0 ? (
            <div className="empty-hint">未找到匹配的工作区文件</div>
          ) : (
            matches.map((relPath, idx) => {
              const parts = relPath.split("\\");
              const fileName = parts[parts.length - 1] || relPath;
              const parentDir = parts.slice(0, -1).join("\\");
              return (
                <button
                  key={relPath}
                  type="button"
                  className={`quick-open-item ${idx === selectedIdx ? "active" : ""}`}
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={() => pickFile(relPath)}
                >
                  <span className="qo-name">{fileName}</span>
                  {parentDir && <span className="qo-dir mono">{parentDir}</span>}
                </button>
              );
            })
          )}
        </div>
      </div>
    </dialog>
  );
}
