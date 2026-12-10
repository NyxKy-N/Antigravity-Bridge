/**
 * Stderr-only logger so stdio MCP JSON-RPC frames on stdout are never corrupted.
 */
export type LogLevel = "debug" | "info" | "warn" | "error";

function formatLine(level: LogLevel, scope: string, message: string, meta?: unknown): string {
  const ts = new Date().toISOString();
  const base = `[${ts}] [${level.toUpperCase()}] [${scope}] ${message}`;
  if (meta === undefined) {
    return base;
  }
  try {
    return `${base} ${JSON.stringify(meta)}`;
  } catch {
    return `${base} [unserializable meta]`;
  }
}

export class Logger {
  constructor(private readonly scope: string) {}

  debug(message: string, meta?: unknown): void {
    if (process.env.LOG_LEVEL === "debug") {
      process.stderr.write(`${formatLine("debug", this.scope, message, meta)}\n`);
    }
  }

  info(message: string, meta?: unknown): void {
    process.stderr.write(`${formatLine("info", this.scope, message, meta)}\n`);
  }

  warn(message: string, meta?: unknown): void {
    process.stderr.write(`${formatLine("warn", this.scope, message, meta)}\n`);
  }

  error(message: string, meta?: unknown): void {
    process.stderr.write(`${formatLine("error", this.scope, message, meta)}\n`);
  }
}

export function createLogger(scope: string): Logger {
  return new Logger(scope);
}
