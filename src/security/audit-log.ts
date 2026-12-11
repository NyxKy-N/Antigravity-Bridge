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

const MAX_AUDIT_LOG_BYTES = 1024 * 1024;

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
      try {
        const stat = fs.statSync(this.filePath);
        if (stat.size >= MAX_AUDIT_LOG_BYTES) {
          const content = fs.readFileSync(this.filePath, "utf8");
          const tail = content.slice(Math.floor(content.length / 2));
          const firstNewline = tail.indexOf("\n");
          const trimmed = firstNewline >= 0 ? tail.slice(firstNewline + 1) : tail;
          fs.writeFileSync(this.filePath, trimmed, "utf8");
        }
      } catch {
        // File may not exist yet
      }
      fs.appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, "utf8");
    } catch {
      // Never crash a tool call because of audit logging failure.
    }
  }

  getSummary(maxScanLines = 500): {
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
    recent: AuditEntry[];
  } {
    if (!fs.existsSync(this.filePath)) {
      return { totalCalls: 0, successCount: 0, errorCount: 0, byTool: [], recent: [] };
    }
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
      const slice = lines.slice(-Math.max(1, maxScanLines));
      const entries: AuditEntry[] = [];
      for (const line of slice) {
        try {
          const parsed = JSON.parse(line) as AuditEntry;
          if (parsed && typeof parsed.tool === "string") {
            entries.push(parsed);
          }
        } catch {
          // Skip malformed line
        }
      }

      let successCount = 0;
      let errorCount = 0;
      const toolMap = new Map<
        string,
        { tool: string; total: number; success: number; error: number; lastUsedAt: string }
      >();

      for (const e of entries) {
        if (e.outcome === "started") continue;
        if (e.outcome === "success") successCount++;
        if (e.outcome === "error") errorCount++;
        const existing = toolMap.get(e.tool);
        if (existing) {
          existing.total += 1;
          if (e.outcome === "success") existing.success += 1;
          if (e.outcome === "error") existing.error += 1;
          existing.lastUsedAt = e.timestamp;
        } else {
          toolMap.set(e.tool, {
            tool: e.tool,
            total: 1,
            success: e.outcome === "success" ? 1 : 0,
            error: e.outcome === "error" ? 1 : 0,
            lastUsedAt: e.timestamp
          });
        }
      }

      const byTool = Array.from(toolMap.values()).sort((a, b) => b.total - a.total);
      const recent = entries
        .filter((e) => e.outcome !== "started")
        .slice(-40)
        .reverse();

      return {
        totalCalls: successCount + errorCount,
        successCount,
        errorCount,
        byTool,
        recent
      };
    } catch {
      return { totalCalls: 0, successCount: 0, errorCount: 0, byTool: [], recent: [] };
    }
  }
}
