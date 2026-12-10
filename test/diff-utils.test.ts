import { describe, expect, it } from "vitest";
import { computeFileDiff } from "../src/local/diff-utils.js";

describe("computeFileDiff", () => {
  it("computes added and removed lines accurately for targeted edits", () => {
    const oldText = ["line 1", "line 2", "line 3", "line 4"].join("\n");
    const newText = ["line 1", "line 2 updated", "line 2.5", "line 3", "line 4"].join("\n");

    const res = computeFileDiff(oldText, newText, "demo.ts");
    expect(res.isNewFile).toBe(false);
    expect(res.addedLines).toBe(2);
    expect(res.removedLines).toBe(1);
    expect(res.diffSnippet).toContain("--- a/demo.ts");
    expect(res.diffSnippet).toContain("+++ b/demo.ts");
    expect(res.diffSnippet).toContain("-line 2");
    expect(res.diffSnippet).toContain("+line 2 updated");
    expect(res.diffSnippet).toContain("+line 2.5");
  });

  it("marks newly created files and counts all added lines", () => {
    const res = computeFileDiff(null, "a\nb\nc\n", "new.ts");
    expect(res.isNewFile).toBe(true);
    expect(res.addedLines).toBe(3);
    expect(res.removedLines).toBe(0);
    expect(res.diffSnippet).toContain("+a");
    expect(res.diffSnippet).toContain("+c");
  });

  it("returns zero changes and empty diff when content is unchanged", () => {
    const res = computeFileDiff("same\ncontent\n", "same\r\ncontent\r\n", "same.ts");
    expect(res.addedLines).toBe(0);
    expect(res.removedLines).toBe(0);
    expect(res.diffSnippet).toBe("");
  });
});
