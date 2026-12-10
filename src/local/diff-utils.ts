export interface FileDiffSummary {
  addedLines: number;
  removedLines: number;
  isNewFile: boolean;
  diffSnippet: string;
  truncated: boolean;
}

const MAX_LCS_LINES = 600;
const MAX_DIFF_CHARS = 14_000;
const CONTEXT_LINES = 3;

function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

type DiffOp = {
  type: "equal" | "add" | "remove";
  line: string;
  oldLineNo?: number;
  newLineNo?: number;
};

function computeLcsOps(oldLines: string[], newLines: string[]): DiffOp[] {
  const m = oldLines.length;
  const n = newLines.length;

  // Trim common prefix and suffix first to keep DP table tiny for targeted edits
  let prefix = 0;
  while (prefix < m && prefix < n && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < m - prefix &&
    suffix < n - prefix &&
    oldLines[m - 1 - suffix] === newLines[n - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: "equal", line: oldLines[i], oldLineNo: i + 1, newLineNo: i + 1 });
  }

  const midOld = oldLines.slice(prefix, m - suffix);
  const midNew = newLines.slice(prefix, n - suffix);
  const mo = midOld.length;
  const mn = midNew.length;

  if (mo === 0 && mn === 0) {
    // identical
  } else if (mo === 0) {
    for (let j = 0; j < mn; j++) {
      ops.push({ type: "add", line: midNew[j], newLineNo: prefix + j + 1 });
    }
  } else if (mn === 0) {
    for (let i = 0; i < mo; i++) {
      ops.push({ type: "remove", line: midOld[i], oldLineNo: prefix + i + 1 });
    }
  } else if (mo <= MAX_LCS_LINES && mn <= MAX_LCS_LINES) {
    const dp = new Uint32Array((mo + 1) * (mn + 1));
    const stride = mn + 1;

    for (let i = mo - 1; i >= 0; i--) {
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      for (let j = mn - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < mo && j < mn) {
      if (midOld[i] === midNew[j]) {
        ops.push({
          type: "equal",
          line: midOld[i],
          oldLineNo: prefix + i + 1,
          newLineNo: prefix + j + 1
        });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
        ops.push({ type: "remove", line: midOld[i], oldLineNo: prefix + i + 1 });
        i++;
      } else {
        ops.push({ type: "add", line: midNew[j], newLineNo: prefix + j + 1 });
        j++;
      }
    }
    while (i < mo) {
      ops.push({ type: "remove", line: midOld[i], oldLineNo: prefix + i + 1 });
      i++;
    }
    while (j < mn) {
      ops.push({ type: "add", line: midNew[j], newLineNo: prefix + j + 1 });
      j++;
    }
  } else {
    // Large middle block fallback: treat middle as remove + add
    for (let i = 0; i < mo; i++) {
      ops.push({ type: "remove", line: midOld[i], oldLineNo: prefix + i + 1 });
    }
    for (let j = 0; j < mn; j++) {
      ops.push({ type: "add", line: midNew[j], newLineNo: prefix + j + 1 });
    }
  }

  for (let k = 0; k < suffix; k++) {
    const oldIdx = m - suffix + k;
    const newIdx = n - suffix + k;
    ops.push({
      type: "equal",
      line: oldLines[oldIdx],
      oldLineNo: oldIdx + 1,
      newLineNo: newIdx + 1
    });
  }

  return ops;
}

function buildUnifiedHunks(ops: DiffOp[], fileLabel: string): { text: string; truncated: boolean } {
  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type !== "equal") {
      changeIndices.push(i);
    }
  }

  if (changeIndices.length === 0) {
    return { text: "", truncated: false };
  }

  // Group nearby changes into hunks with CONTEXT_LINES padding
  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - CONTEXT_LINES);
    const end = Math.min(ops.length - 1, idx + CONTEXT_LINES);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const out: string[] = [`--- a/${fileLabel}`, `+++ b/${fileLabel}`];
  let charCount = out[0].length + out[1].length + 2;
  let truncated = false;

  for (const range of ranges) {
    const slice = ops.slice(range.start, range.end + 1);
    const firstOld = slice.find((o) => o.oldLineNo !== undefined)?.oldLineNo ?? 1;
    const firstNew = slice.find((o) => o.newLineNo !== undefined)?.newLineNo ?? 1;
    const oldCount = slice.filter((o) => o.type !== "add").length;
    const newCount = slice.filter((o) => o.type !== "remove").length;

    const header = `@@ -${firstOld},${oldCount} +${firstNew},${newCount} @@`;
    if (charCount + header.length + 1 > MAX_DIFF_CHARS) {
      truncated = true;
      break;
    }
    out.push(header);
    charCount += header.length + 1;

    for (const op of slice) {
      const prefix = op.type === "add" ? "+" : op.type === "remove" ? "-" : " ";
      const lineStr = `${prefix}${op.line}`;
      if (charCount + lineStr.length + 1 > MAX_DIFF_CHARS) {
        truncated = true;
        break;
      }
      out.push(lineStr);
      charCount += lineStr.length + 1;
    }

    if (truncated) break;
  }

  if (truncated) {
    out.push("... (diff truncated)");
  }

  return { text: out.join("\n"), truncated };
}

export function computeFileDiff(
  oldText: string | null,
  newText: string,
  fileLabel: string
): FileDiffSummary {
  const isNewFile = oldText === null;
  const oldLines = splitLines(oldText ?? "");
  const newLines = splitLines(newText);

  const ops = computeLcsOps(oldLines, newLines);
  let addedLines = 0;
  let removedLines = 0;
  for (const op of ops) {
    if (op.type === "add") addedLines++;
    else if (op.type === "remove") removedLines++;
  }

  const { text, truncated } = buildUnifiedHunks(ops, fileLabel);
  return {
    addedLines,
    removedLines,
    isNewFile,
    diffSnippet: text,
    truncated
  };
}
