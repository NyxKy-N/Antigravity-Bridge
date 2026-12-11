import fs from "node:fs";
import path from "node:path";
import { validateOptionalPath, validateWritablePath } from "../agy/binary-locator.js";

function parseKeyPath(keyPath: string): string[] {
  return keyPath
    .split(".")
    .map((s) => s.trim())
    .filter(Boolean);
}

function getAtPath(obj: unknown, parts: string[]): unknown {
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (Array.isArray(cur)) {
      const idx = Number.parseInt(part, 10);
      cur = Number.isFinite(idx) ? cur[idx] : undefined;
    } else {
      cur = (cur as Record<string, unknown>)[part];
    }
  }
  return cur;
}

function setAtPath(root: Record<string, unknown>, parts: string[], value: unknown): void {
  let cur: Record<string, unknown> = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    const next = cur[key];
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      cur[key] = {};
    }
    cur = cur[key] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

function deleteAtPath(root: Record<string, unknown>, parts: string[]): boolean {
  let cur: unknown = root;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur || typeof cur !== "object") return false;
    cur = (cur as Record<string, unknown>)[parts[i]];
  }
  if (!cur || typeof cur !== "object") return false;
  const last = parts[parts.length - 1];
  if (last in (cur as Record<string, unknown>)) {
    delete (cur as Record<string, unknown>)[last];
    return true;
  }
  return false;
}

export function patchStructuredConfig(
  options: {
    path: string;
    action: "get" | "set" | "delete" | "validate";
    keyPath?: string;
    valueJson?: string;
  },
  allowedRoots: string[]
): Record<string, unknown> {
  const isWrite = options.action === "set" || options.action === "delete";
  const fullPath = isWrite
    ? validateWritablePath(options.path, allowedRoots)
    : validateOptionalPath(options.path, allowedRoots);

  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    throw new Error(`Config file not found: ${fullPath}`);
  }

  const ext = path.extname(fullPath).toLowerCase();
  const raw = fs.readFileSync(fullPath, "utf8");

  // Key=Value formats (.properties, .env, .ini, .prop)
  if (ext === ".properties" || ext === ".env" || ext === ".prop" || ext === ".ini") {
    const lines = raw.split(/\r?\n/);
    const map: Record<string, string> = {};
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
      const eq = trimmed.indexOf("=");
      if (eq > 0) {
        map[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
      }
    }

    if (options.action === "validate") {
      return { path: fullPath, format: "key-value", valid: true, keyCount: Object.keys(map).length };
    }
    const key = options.keyPath?.trim();
    if (options.action === "get") {
      return {
        path: fullPath,
        format: "key-value",
        keyPath: key ?? null,
        value: key ? map[key] ?? null : map
      };
    }
    if (!key) throw new Error("key_path is required for set/delete.");

    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    let updated = false;
    const nextLines: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      const eq = trimmed.indexOf("=");
      if (!trimmed.startsWith("#") && !trimmed.startsWith(";") && eq > 0 && trimmed.slice(0, eq).trim() === key) {
        updated = true;
        if (options.action === "set") {
          const val = options.valueJson !== undefined ? String(parseMaybeJson(options.valueJson)) : "";
          nextLines.push(`${key}=${val}`);
        }
        continue;
      }
      nextLines.push(line);
    }
    if (options.action === "set" && !updated) {
      const val = options.valueJson !== undefined ? String(parseMaybeJson(options.valueJson)) : "";
      nextLines.push(`${key}=${val}`);
    }
    fs.writeFileSync(fullPath, nextLines.join(eol), "utf8");
    return { path: fullPath, format: "key-value", action: options.action, keyPath: key, ok: true };
  }

  // JSON format (default)
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (options.action === "validate") {
      return {
        path: fullPath,
        format: "json",
        valid: false,
        error: err instanceof Error ? err.message : String(err)
      };
    }
    throw new Error(`Invalid JSON in ${fullPath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (options.action === "validate") {
    return {
      path: fullPath,
      format: "json",
      valid: true,
      topLevelKeys: parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? Object.keys(parsed as Record<string, unknown>)
        : []
    };
  }

  const parts = options.keyPath?.trim() ? parseKeyPath(options.keyPath) : [];
  if (options.action === "get") {
    return {
      path: fullPath,
      format: "json",
      keyPath: options.keyPath ?? null,
      value: parts.length > 0 ? getAtPath(parsed, parts) : parsed
    };
  }

  if (parts.length === 0) {
    throw new Error("key_path is required for action='set' or 'delete'.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Root JSON value must be an object to patch by key_path.");
  }

  const rootObj = parsed as Record<string, unknown>;
  if (options.action === "set") {
    if (options.valueJson === undefined) {
      throw new Error("value_json is required for action='set'.");
    }
    const newVal = parseMaybeJson(options.valueJson);
    setAtPath(rootObj, parts, newVal);
  } else {
    deleteAtPath(rootObj, parts);
  }

  const indentMatch = raw.match(/\n(\s+)"/);
  const indent = indentMatch ? indentMatch[1].length : 2;
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const trailingNl = raw.endsWith("\n") ? eol : "";
  const serialized = JSON.stringify(rootObj, null, indent).replace(/\n/g, eol) + trailingNl;
  fs.writeFileSync(fullPath, serialized, "utf8");

  return {
    path: fullPath,
    format: "json",
    action: options.action,
    keyPath: options.keyPath,
    ok: true
  };
}

function parseMaybeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
