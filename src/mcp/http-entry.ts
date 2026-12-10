import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import cors from "cors";
import express, { type Express, type Request, type Response } from "express";
import { createLogger } from "../logger.js";
import {
  createAuthMiddleware,
  type AuthenticatedRequest
} from "../security/auth-middleware.js";
import { createOAuthRouter } from "../security/oauth-router.js";
import { OAuthStore } from "../security/oauth-store.js";
import { WorkbenchEventBus } from "../workbench/event-bus.js";
import { createWorkbenchRouter } from "../workbench/workbench-router.js";
import { createAntigravityMcpServer, type McpBridgeDeps } from "./create-server.js";

const log = createLogger("http-entry");

export interface HttpBridgeApp {
  app: Express;
  oauthStore: OAuthStore;
}

function truncatePreview(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen)}...` : compact;
}

function summarizeToolCall(
  toolName: string,
  args: Record<string, unknown> | undefined
): string {
  if (!args) return "";
  switch (toolName) {
    case "fs_list_dir":
      return truncatePreview(args.dir, 140);
    case "fs_read_file":
    case "fs_write_file":
    case "fs_edit_file":
    case "fs_multi_edit":
    case "fs_delete_file":
    case "open_in_antigravity_ide":
      return truncatePreview(args.path, 140);
    case "fs_move_file": {
      const s = truncatePreview(args.source_path, 70);
      const d = truncatePreview(args.dest_path, 70);
      return `${s} -> ${d}`;
    }
    case "fs_find_files": {
      const p = truncatePreview(args.pattern, 60);
      const dir = truncatePreview(args.working_dir, 90);
      return dir ? `"${p}" in ${dir}` : `"${p}"`;
    }
    case "fs_search": {
      const q = truncatePreview(args.query, 60);
      const dir = truncatePreview(args.working_dir, 90);
      return dir ? `"${q}" in ${dir}` : `"${q}"`;
    }
    case "run_shell_command":
    case "proc_start": {
      const cmd = truncatePreview(args.command, 120);
      const dir = truncatePreview(args.working_dir, 80);
      return dir ? `${cmd} (in ${dir})` : cmd;
    }
    case "proc_read_logs":
    case "proc_stop":
      return truncatePreview(args.proc_id, 60);
    case "browser_screenshot":
      return truncatePreview(args.url, 120);
    case "checkpoint_create": {
      const label = truncatePreview(args.label, 60);
      const dir = truncatePreview(args.working_dir, 80);
      return label ? `${label} (${dir})` : dir;
    }
    case "checkpoint_restore":
      return truncatePreview(args.checkpoint_id, 60);
    case "git_commit":
      return truncatePreview(args.message, 100);
    case "git_revert":
      return truncatePreview(args.file, 100);
    case "adb_devices":
      return "list devices";
    case "adb_logcat":
      return truncatePreview(args.package_name || args.filter || "logcat", 80);
    case "adb_install":
      return truncatePreview(args.apk_path, 120);
    case "adb_screencap":
      return truncatePreview(args.serial || "default device", 60);
    case "clipboard_read":
      return "read clipboard";
    case "clipboard_write":
      return truncatePreview(args.text, 80);
    case "git_inspect": {
      const dir = truncatePreview(args.working_dir, 100);
      const file = truncatePreview(args.file, 60);
      return file ? `${dir} [${file}]` : dir;
    }
    case "run_coding_task": {
      const prompt = truncatePreview(args.prompt, 100);
      const dir = truncatePreview(args.working_dir, 80);
      return dir ? `${prompt} (in ${dir})` : prompt;
    }
    case "get_task_status":
    case "cancel_task":
      return truncatePreview(args.task_id, 60);
    case "report_thought":
      return truncatePreview(args.title, 120);
    default:
      return "";
  }
}

const MAX_HTTP_LOG_BYTES = 512 * 1024;

function appendHttpTrace(dataDir: string, entry: Record<string, unknown>): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const logPath = path.join(dataDir, "http.log");
    try {
      const stat = fs.statSync(logPath);
      if (stat.size >= MAX_HTTP_LOG_BYTES) {
        const content = fs.readFileSync(logPath, "utf8");
        const tail = content.slice(Math.floor(content.length / 2));
        const firstNewline = tail.indexOf("\n");
        const trimmed = firstNewline >= 0 ? tail.slice(firstNewline + 1) : tail;
        fs.writeFileSync(logPath, trimmed, "utf8");
      }
    } catch {
      // File may not exist yet; continue to append
    }
    fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // Trace logging must never break HTTP request handling
  }
}

export function createHttpApp(deps: McpBridgeDeps): HttpBridgeApp {
  if (!deps.workbenchBus) {
    deps.workbenchBus = new WorkbenchEventBus(undefined, deps.config.dataDir);
  }
  const app = express();
  app.set("trust proxy", "loopback");

  const publicMcpCors = cors({
    origin: true,
    credentials: true,
    exposedHeaders: ["Mcp-Session-Id", "WWW-Authenticate"]
  });
  app.use(["/health", "/mcp", "/oauth", "/.well-known"], publicMcpCors);
  app.use(express.json({ limit: "10mb" }));
  app.use(express.urlencoded({ extended: false }));

  // Persistent bounded HTTP trace logger (skip noisy local workbench assets/polling & internal keepalive)
  app.use((req: Request, res: Response, next) => {
    if (
      req.path === "/" ||
      req.path === "/ui" ||
      req.path.startsWith("/ui/") ||
      req.path.startsWith("/api/workbench") ||
      req.header("x-bridge-keepalive") === "1"
    ) {
      next();
      return;
    }
    const startedAt = Date.now();
    res.on("finish", () => {
      const rpcBody =
        typeof req.body === "object" && req.body !== null
          ? (req.body as Record<string, unknown>)
          : undefined;
      const rpcMethod = typeof rpcBody?.method === "string" ? rpcBody.method : undefined;
      const accept = typeof req.headers.accept === "string" ? req.headers.accept : undefined;
      const mcpProtocolVersion = req.header("mcp-protocol-version") ?? undefined;
      const hasSessionId = Boolean(req.header("mcp-session-id"));
      const authMethod = (req as AuthenticatedRequest).authContext?.authMethod ?? "none";
      const rawUa = req.header("user-agent") ?? "";
      const userAgent = rawUa.length > 100 ? rawUa.slice(0, 100) : rawUa || undefined;
      const ms = Date.now() - startedAt;

      appendHttpTrace(deps.config.dataDir, {
        timestamp: new Date().toISOString(),
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms,
        ...(rpcMethod ? { rpcMethod } : {}),
        ...(accept ? { accept } : {}),
        ...(mcpProtocolVersion ? { mcpProtocolVersion } : {}),
        hasSessionId,
        authMethod,
        ...(userAgent ? { userAgent } : {})
      });

      if (
        res.statusCode >= 400 &&
        (req.path.startsWith("/mcp") || req.path.startsWith("/oauth"))
      ) {
        log.warn("HTTP error response", {
          method: req.method,
          path: req.path,
          status: res.statusCode,
          ms,
          ...(rpcMethod ? { rpcMethod } : {}),
          authMethod
        });
      }
    });
    next();
  });

  const oauthStore = new OAuthStore(
    deps.config.dataDir,
    deps.config.secrets.staticOauthClientId,
    deps.config.secrets.staticOauthClientSecret
  );

  // Health endpoint (unauthenticated minimal diagnostics)
  app.get("/health", (_req: Request, res: Response) => {
    res.json({
      status: "ok",
      agyFound: deps.runner.isAvailable(),
      ideFound: deps.ideLauncher.isAvailable(),
      activeTasks: deps.taskManager.getActiveTaskCount()
    });
  });

  // OAuth 2.1 discovery, DCR, consent form, token & revocation endpoints
  app.use(createOAuthRouter(deps.config, oauthStore));

  // Local-only Antigravity Visual Companion Workbench UI & API
  app.use(createWorkbenchRouter(deps, oauthStore));

  // Protected MCP Streamable HTTP endpoints
  const authMiddleware = createAuthMiddleware(deps.config, oauthStore);

  app.post("/mcp", authMiddleware, async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Accel-Buffering", "no");
    const startMs = Date.now();
    const rpcBody = req.body as Record<string, unknown> | undefined;
    const rpcMethod = typeof rpcBody?.method === "string" ? rpcBody.method : "unknown";
    const rpcParams = rpcBody?.params as Record<string, unknown> | undefined;
    const toolName = typeof rpcParams?.name === "string" ? rpcParams.name : undefined;
    const toolArgs =
      rpcParams && typeof rpcParams.arguments === "object" && rpcParams.arguments !== null
        ? (rpcParams.arguments as Record<string, unknown>)
        : undefined;

    let workbenchEventId: string | undefined;
    if (rpcMethod === "tools/call" && toolName) {
      const summary = summarizeToolCall(toolName, toolArgs);
      log.info(`▶ Gemini 调用 ${toolName}${summary ? ` | ${summary}` : ""}`);
      const workingDir =
        typeof toolArgs?.working_dir === "string"
          ? toolArgs.working_dir
          : typeof toolArgs?.dir === "string"
            ? toolArgs.dir
            : undefined;
      const filePath =
        typeof toolArgs?.path === "string"
          ? toolArgs.path
          : typeof toolArgs?.dest_path === "string"
            ? toolArgs.dest_path
            : typeof toolArgs?.source_path === "string"
              ? toolArgs.source_path
              : typeof toolArgs?.file === "string"
                ? toolArgs.file
                : undefined;
      const thought =
        typeof toolArgs?.thought === "string" ? toolArgs.thought : undefined;
      const evt = deps.workbenchBus?.recordToolStart({
        tool: toolName,
        summary,
        thought,
        workingDir,
        filePath,
        args: toolArgs
      });
      workbenchEventId = evt?.id;
    }

    const acceptHeader = typeof req.headers.accept === "string" ? req.headers.accept.toLowerCase() : "";
    if (!acceptHeader.includes("application/json") || !acceptHeader.includes("text/event-stream")) {
      req.headers.accept = "application/json, text/event-stream";
    }

    const server = createAntigravityMcpServer(deps, req.authContext, workbenchEventId);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });

    const MAX_CAPTURE_BYTES = 32 * 1024;
    const capturedChunks: Buffer[] = [];
    let capturedBytes = 0;

    if (rpcMethod === "tools/call" && workbenchEventId) {
      const origWrite = res.write.bind(res);
      const origEnd = res.end.bind(res);
      const captureChunk = (chunk: unknown, encoding?: unknown) => {
        if (!chunk || capturedBytes >= MAX_CAPTURE_BYTES) return;
        let buf: Buffer;
        if (Buffer.isBuffer(chunk)) {
          buf = chunk;
        } else if (chunk instanceof Uint8Array) {
          buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        } else {
          const enc = typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8";
          buf = Buffer.from(String(chunk), enc);
        }
        const remaining = MAX_CAPTURE_BYTES - capturedBytes;
        const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
        capturedChunks.push(slice);
        capturedBytes += slice.length;
      };
      res.write = ((chunk: unknown, ...rest: unknown[]) => {
        captureChunk(chunk, rest[0]);
        return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof res.write;
      res.end = ((chunk?: unknown, ...rest: unknown[]) => {
        if (chunk !== undefined && typeof chunk !== "function") {
          captureChunk(chunk, rest[0]);
        }
        return (origEnd as (...args: unknown[]) => Response)(chunk, ...rest);
      }) as typeof res.end;
    }

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      const ms = Date.now() - startMs;
      if (rpcMethod === "tools/call" && toolName) {
        let isToolError = res.statusCode >= 400;
        let errorMsg: string | undefined;
        let resultPreview: string | undefined;

        if (capturedChunks.length > 0) {
          try {
            const rawBody = Buffer.concat(capturedChunks).toString("utf8");
            const parsed = JSON.parse(rawBody) as {
              error?: { message?: string };
              result?: {
                isError?: boolean;
                content?: Array<{ type?: string; text?: string }>;
              };
            };
            const firstText = parsed?.result?.content?.find((c) => typeof c.text === "string")?.text;
            if (parsed?.error?.message) {
              isToolError = true;
              errorMsg = parsed.error.message;
            } else if (parsed?.result?.isError) {
              isToolError = true;
              errorMsg = firstText || "Tool returned error";
            }
            if (firstText) {
              resultPreview = firstText;
            }
          } catch {
            // Non-JSON or truncated body; fall back to HTTP status
          }
        }

        if (isToolError) {
          log.warn(`✕ 失败 ${toolName} (${ms}ms, HTTP ${res.statusCode})`);
        } else {
          log.info(`✓ 完成 ${toolName} (${ms}ms, HTTP ${res.statusCode})`);
        }
        if (workbenchEventId) {
          deps.workbenchBus?.recordToolEnd(workbenchEventId, {
            status: isToolError ? "error" : "success",
            durationMs: ms,
            error: errorMsg,
            resultPreview
          });
        }
      } else {
        log.info("MCP request completed", {
          method: req.method,
          rpcMethod,
          status: res.statusCode,
          ms
        });
      }
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    };

    res.on("finish", cleanup);
    res.on("close", cleanup);

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      log.error("MCP Streamable HTTP request failed", {
        error: err instanceof Error ? err.message : String(err)
      });
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: "Internal server error"
          },
          id: null
        });
      }
      cleanup();
    }
  });

  const methodNotAllowed = (_req: Request, res: Response) => {
    res.setHeader("Allow", "POST, DELETE");
    res.status(405).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Method not allowed in stateless Streamable HTTP mode. Use POST /mcp."
      },
      id: null
    });
  };

  app.get("/mcp", authMiddleware, methodNotAllowed);
  app.delete("/mcp", authMiddleware, (_req: Request, res: Response) => {
    res.status(204).end();
  });

  return { app, oauthStore };
}

export function startHttpServer(deps: McpBridgeDeps): Promise<http.Server> {
  const { app } = createHttpApp(deps);
  return new Promise((resolve, reject) => {
    const server = app.listen(deps.config.port, deps.config.host, () => {
      // Prevent Node's 5s default keepAliveTimeout from racing with Go-based
      // reverse proxies (Tailscale Funnel / cloudflared ~90s idle pools).
      server.keepAliveTimeout = 120_000;
      server.headersTimeout = 125_000;
      server.requestTimeout = 0;

      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : deps.config.port;
      log.info("Antigravity Bridge MCP HTTP server listening", {
        url: `http://${deps.config.host}:${port}/mcp`,
        keepAliveTimeoutMs: server.keepAliveTimeout,
        agyFound: deps.runner.isAvailable(),
        ideFound: deps.ideLauncher.isAvailable()
      });
      resolve(server);
    });
    server.on("connection", (socket) => {
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 30_000);
    });
    server.on("error", reject);
  });
}
