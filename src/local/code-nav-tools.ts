import fs from "node:fs";
import path from "node:path";
import { validateOptionalPath, validateWorkingDir } from "../agy/binary-locator.js";

export interface CodeSymbolItem {
  name: string;
  kind: "class" | "interface" | "type" | "enum" | "function" | "method" | "const" | "struct" | "module";
  line: number;
  signature: string;
}

export interface CodeReferenceItem {
  file: string;
  line: number;
  column: number;
  isDefinition: boolean;
  preview: string;
}

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".data",
  ".next",
  ".nuxt",
  "out",
  "target",
  "bin",
  "obj",
  ".venv",
  "__pycache__"
]);

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".cs",
  ".kt",
  ".kts",
  ".java",
  ".py",
  ".go",
  ".rs",
  ".cpp",
  ".c",
  ".h",
  ".hpp",
  ".vue",
  ".svelte"
]);

export function extractCodeOutline(
  options: { path: string; maxSymbols?: number },
  allowedRoots: string[]
): {
  path: string;
  totalLines: number;
  symbolCount: number;
  truncated: boolean;
  symbols: CodeSymbolItem[];
} {
  const fullPath = validateOptionalPath(options.path, allowedRoots);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    throw new Error(`File not found: ${fullPath}`);
  }
  const content = fs.readFileSync(fullPath, "utf8");
  const lines = content.split(/\r?\n/);
  const ext = path.extname(fullPath).toLowerCase();
  const maxSymbols = Math.max(10, Math.min(500, Math.floor(options.maxSymbols ?? 200)));

  const symbols: CodeSymbolItem[] = [];
  let truncated = false;

  const pushSym = (item: CodeSymbolItem) => {
    if (symbols.length >= maxSymbols) {
      truncated = true;
      return;
    }
    symbols.push(item);
  };

  // Language-aware lightweight regex matchers
  const isPython = ext === ".py";
  const isCSharpOrJava = ext === ".cs" || ext === ".java";
  const isKotlin = ext === ".kt" || ext === ".kts";
  const isGo = ext === ".go";
  const isRust = ext === ".rs";

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("#")) {
      continue;
    }
    const lineNo = i + 1;
    const sig = trimmed.slice(0, 140);

    if (isPython) {
      const cls = trimmed.match(/^class\s+([A-Za-z_][A-Za-z0-9_]*)/);
      if (cls) {
        pushSym({ name: cls[1], kind: "class", line: lineNo, signature: sig });
        continue;
      }
      const fn = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
      if (fn) {
        const isMethod = raw.startsWith(" ") || raw.startsWith("\t");
        pushSym({ name: fn[1], kind: isMethod ? "method" : "function", line: lineNo, signature: sig });
      }
      continue;
    }

    if (isCSharpOrJava) {
      const typeDecl = trimmed.match(
        /^(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|final)\s+)*(class|interface|struct|enum|record)\s+([A-Za-z_][A-Za-z0-9_]*)/
      );
      if (typeDecl) {
        const rawKind = typeDecl[1].toLowerCase();
        const kind =
          rawKind === "interface"
            ? "interface"
            : rawKind === "enum"
              ? "enum"
              : rawKind === "struct"
                ? "struct"
                : "class";
        pushSym({ name: typeDecl[2], kind, line: lineNo, signature: sig });
        continue;
      }
      const methodDecl = trimmed.match(
        /^(?:(?:public|private|protected|internal|static|virtual|override|async|sealed|extern|synchronized|final)\s+)+(?:[A-Za-z0-9_<>,.\[\]?]+\s+)+([A-Za-z_][A-Za-z0-9_]*)\s*\(/
      );
      if (methodDecl && !/^(if|for|foreach|while|switch|catch|using|lock|return|new)$/.test(methodDecl[1])) {
        pushSym({ name: methodDecl[1], kind: "method", line: lineNo, signature: sig });
      }
      continue;
    }

    if (isKotlin) {
      const ktType = trimmed.match(
        /^(?:(?:public|private|protected|internal|open|abstract|sealed|data|enum|inner|annotation|value)\s+)*(class|interface|object)\s+([A-Za-z_][A-Za-z0-9_]*)/
      );
      if (ktType) {
        const kind = ktType[1] === "interface" ? "interface" : "class";
        pushSym({ name: ktType[2], kind, line: lineNo, signature: sig });
        continue;
      }
      const ktFun = trimmed.match(
        /^(?:(?:public|private|protected|internal|override|suspend|inline|operator|infix|tailrec|open|abstract)\s+)*fun\s+(?:<[^>]+>\s+)?(?:[A-Za-z0-9_<>?]+\.)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/
      );
      if (ktFun) {
        pushSym({ name: ktFun[1], kind: "function", line: lineNo, signature: sig });
      }
      continue;
    }

    if (isGo) {
      const goType = trimmed.match(/^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)\b/);
      if (goType) {
        pushSym({
          name: goType[1],
          kind: goType[2] === "interface" ? "interface" : "struct",
          line: lineNo,
          signature: sig
        });
        continue;
      }
      const goFn = trimmed.match(/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
      if (goFn) {
        pushSym({ name: goFn[1], kind: "function", line: lineNo, signature: sig });
      }
      continue;
    }

    if (isRust) {
      const rsType = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|mod)\s+([A-Za-z_][A-Za-z0-9_]*)/);
      if (rsType) {
        const k =
          rsType[1] === "trait"
            ? "interface"
            : rsType[1] === "enum"
              ? "enum"
              : rsType[1] === "mod"
                ? "module"
                : "struct";
        pushSym({ name: rsType[2], kind: k, line: lineNo, signature: sig });
        continue;
      }
      const rsFn = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/);
      if (rsFn) {
        pushSym({ name: rsFn[1], kind: "function", line: lineNo, signature: sig });
      }
      continue;
    }

    // Default: TypeScript / JavaScript / Vue / Svelte
    const tsClass = trimmed.match(/^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
    if (tsClass) {
      pushSym({ name: tsClass[1], kind: "class", line: lineNo, signature: sig });
      continue;
    }
    const tsIface = trimmed.match(/^(?:export\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
    if (tsIface) {
      pushSym({ name: tsIface[1], kind: "interface", line: lineNo, signature: sig });
      continue;
    }
    const tsType = trimmed.match(/^(?:export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]+>)?\s*=/);
    if (tsType) {
      pushSym({ name: tsType[1], kind: "type", line: lineNo, signature: sig });
      continue;
    }
    const tsEnum = trimmed.match(/^(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
    if (tsEnum) {
      pushSym({ name: tsEnum[1], kind: "enum", line: lineNo, signature: sig });
      continue;
    }
    const tsFn = trimmed.match(
      /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]+>)?\s*\(/
    );
    if (tsFn) {
      pushSym({ name: tsFn[1], kind: "function", line: lineNo, signature: sig });
      continue;
    }
    const tsArrowExport = trimmed.match(
      /^export\s+const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/
    );
    if (tsArrowExport) {
      pushSym({ name: tsArrowExport[1], kind: "function", line: lineNo, signature: sig });
      continue;
    }
    const tsConstExport = trimmed.match(/^export\s+const\s+([A-Z0-9_]{2,})\s*=/);
    if (tsConstExport) {
      pushSym({ name: tsConstExport[1], kind: "const", line: lineNo, signature: sig });
      continue;
    }
    const tsMethod = raw.match(
      /^\s{2,}(?:(?:public|private|protected|static|readonly|async|override)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]+>)?\s*\([^)]*\)\s*(?::\s*[^{]+)?\{/
    );
    if (
      tsMethod &&
      !/^(if|for|while|switch|catch|constructor|return|else|try|function)$/.test(tsMethod[1])
    ) {
      pushSym({ name: tsMethod[1], kind: "method", line: lineNo, signature: sig });
    }
  }

  return {
    path: fullPath,
    totalLines: lines.length,
    symbolCount: symbols.length,
    truncated,
    symbols
  };
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function looksLikeDefinition(line: string, symbol: string): boolean {
  const esc = escapeRegExp(symbol);
  const patterns = [
    new RegExp(`\\b(?:class|interface|type|enum|struct|trait|record|object|function|def|fn|func|fun)\\s+${esc}\\b`),
    new RegExp(`\\b(?:const|let|var|val)\\s+${esc}\\s*(?::[^=]+)?=`),
    new RegExp(`^\\s*(?:(?:public|private|protected|internal|static|async|override|virtual|suspend)\\s+)*(?:[A-Za-z0-9_<>,.\\[\\]?]+\\s+)?${esc}\\s*(?:<[^>]+>)?\\s*\\(`)
  ];
  return patterns.some((re) => re.test(line));
}

export function findCodeReferences(
  options: {
    workingDir: string;
    symbol: string;
    fileGlob?: string;
    maxResults?: number;
  },
  allowedRoots: string[]
): {
  workingDir: string;
  symbol: string;
  totalMatches: number;
  definitionCount: number;
  truncated: boolean;
  references: CodeReferenceItem[];
} {
  const cwd = validateWorkingDir(options.workingDir, allowedRoots);
  const symbol = options.symbol.trim();
  if (!symbol) {
    throw new Error("symbol must not be empty.");
  }
  const maxResults = Math.max(1, Math.min(300, Math.floor(options.maxResults ?? 100)));
  const wordRe = new RegExp(`\\b${escapeRegExp(symbol)}\\b`);

  let globRe: RegExp | undefined;
  if (options.fileGlob?.trim()) {
    const escaped = options.fileGlob
      .trim()
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".");
    globRe = new RegExp(`^${escaped}$`, "i");
  }

  const references: CodeReferenceItem[] = [];
  let truncated = false;

  const walk = (dir: string) => {
    if (truncated) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (truncated) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          walk(full);
        }
        continue;
      }
      if (!entry.isFile()) continue;

      const ext = path.extname(entry.name).toLowerCase();
      if (globRe) {
        if (!globRe.test(entry.name)) continue;
      } else if (!CODE_EXTENSIONS.has(ext)) {
        continue;
      }

      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.size > 1024 * 1024) continue;

      let content: string;
      try {
        content = fs.readFileSync(full, "utf8");
      } catch {
        continue;
      }
      if (!content.includes(symbol)) continue;

      const rel = path.relative(cwd, full);
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const m = wordRe.exec(line);
        if (!m) continue;
        if (references.length >= maxResults) {
          truncated = true;
          return;
        }
        references.push({
          file: rel,
          line: i + 1,
          column: m.index + 1,
          isDefinition: looksLikeDefinition(line, symbol),
          preview: line.trim().slice(0, 180)
        });
      }
    }
  };

  walk(cwd);

  // Put definitions first for fast Agent navigation
  references.sort((a, b) => {
    if (a.isDefinition !== b.isDefinition) return a.isDefinition ? -1 : 1;
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    return a.line - b.line;
  });

  return {
    workingDir: cwd,
    symbol,
    totalMatches: references.length,
    definitionCount: references.filter((r) => r.isDefinition).length,
    truncated,
    references
  };
}
