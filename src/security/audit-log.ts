import fs from "node:fs";
import path from "node:path";
import type { AuthContext } from "../types.js";

export interface AuditEntry {
  timestamp: string;
  subject: string;
  clientId: string;
  authMethod: string;
  tool: string;
  workingDir?: string;
  taskId?: string;
  conversationId?: string;
  outcome: "started" | "success" | "error";
  details?: Record<string, unknown>;
}

const REDACTED_KEYS = new Set([
  "token",
  "bearerToken",
  "adminPassphrase",
  "clientSecret",
  "client_secret",
  "authorization",
  "password"
]);

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    return value.length > 500 ? `${value.slice(0, 500)}...[truncated]` : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (REDACTED_KEYS.has(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export class AuditLogger {
  private readonly filePath: string;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, "audit.jsonl");
  }

  log(
    auth: AuthContext | undefined,
    entry: Omit<AuditEntry, "timestamp" | "subject" | "clientId" | "authMethod">
  ): void {
    const record: AuditEntry = {
      timestamp: new Date().toISOString(),
      subject: auth?.subject ?? "local-stdio",
      clientId: auth?.clientId ?? "stdio",
      authMethod: auth?.authMethod ?? "stdio",
      tool: entry.tool,
      workingDir: entry.workingDir,
      taskId: entry.taskId,
      conversationId: entry.conversationId,
      outcome: entry.outcome,
      details: entry.details
        ? (sanitizeValue(entry.details) as Record<string, unknown>)
        : undefined
    };
    try {
      fs.appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, "utf8");
    } catch {
      // Never crash a tool call because of audit logging failure.
    }
  }
}
