import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Router, type NextFunction, type Request, type Response } from "express";
import { validateWorkingDir } from "../agy/binary-locator.js";
import { CheckpointManager } from "../local/checkpoint-manager.js";
import { ProjectMemoryStore } from "../local/memory-store.js";
import { listRegisteredToolsCatalog, type McpBridgeDeps } from "../mcp/create-server.js";
import { OAuthStore, timingSafeEqualStr } from "../security/oauth-store.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveWorkbenchDir(): string {
  const candidates = [
    path.resolve(__dirname, "..", "..", "workbench"),
    path.resolve(process.cwd(), "workbench")
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "index.html"))) {
      return dir;
    }
  }
  return candidates[0];
}

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return (
    addr === "127.0.0.1" ||
    addr === "::1" ||
    addr === "::ffff:127.0.0.1"
  );
}

function isLoopbackHostHeader(host: string | undefined): boolean {
  if (!host) return false;
  const cleaned = host.trim().toLowerCase();
  return (
    cleaned === "127.0.0.1" ||
    cleaned.startsWith("127.0.0.1:") ||
    cleaned === "localhost" ||
    cleaned.startsWith("localhost:") ||
    cleaned === "[::1]" ||
    cleaned.startsWith("[::1]:")
  );
}

function isLoopbackOriginUrl(value: string | undefined): boolean {
  if (!value) return true;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    return (
      hostname === "127.0.0.1" ||
      hostname === "localhost" ||
      hostname === "[::1]" ||
      hostname === "::1"
    );
  } catch {
    return false;
  }
}

function locateTailscaleExe(): string | undefined {
  const candidates = [
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, "Tailscale", "tailscale.exe") : "",
    process.env["ProgramFiles(x86)"]
      ? path.join(process.env["ProgramFiles(x86)"], "Tailscale", "tailscale.exe")
      : "",
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Tailscale", "tailscale.exe") : ""
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

function readRecentHttpLogs(dataDir: string, limit = 40): unknown[] {
  const logPath = path.join(dataDir, "http.log");
  if (!fs.existsSync(logPath)) return [];
  try {
    const content = fs.readFileSync(logPath, "utf8");
    const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const slice = lines.slice(-limit);
    const out: unknown[] = [];
    for (const line of slice) {
      try {
        out.push(JSON.parse(line));
      } catch {
        // ignore malformed line
      }
    }
    return out.reverse();
  } catch {
    return [];
  }
}

function hasProxyHeaders(req: Request): boolean {
  return Boolean(
    req.headers["x-forwarded-for"] ||
      req.headers["x-forwarded-host"] ||
      req.headers["x-forwarded-proto"] ||
      req.headers["cf-connecting-ip"] ||
      req.headers["tailscale-user-login"] ||
      req.headers["forwarded"]
  );
}

function runGitAction(
  cwd: string,
  args: string[],
  timeoutMs = 15_000
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "core.quotepath=false", ...args], {
      cwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(new Error(`git ${args.join(" ")} timed out`));
      }
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      }
    });
  });
}

export interface ParsedGitFile {
  path: string;
  indexStatus: string;
  workTreeStatus: string;
  statusLabel: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  addedLines?: number;
  removedLines?: number;
}

function parseGitShortStatus(raw: string): { branch: string; files: ParsedGitFile[] } {
  const lines = raw.split(/\r?\n/).filter((l) => l.length > 0);
  let branch = "";
  const files: ParsedGitFile[] = [];

  for (const line of lines) {
    if (line.startsWith("## ")) {
      branch = line.slice(3).trim();
      continue;
    }
    if (line.length < 4) continue;
    const x = line[0];
    const y = line[1];
    let filePath = line.slice(3).trim();
    if (filePath.includes(" -> ")) {
      filePath = filePath.split(" -> ").pop()?.trim() ?? filePath;
    }
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }
    const untracked = x === "?" && y === "?";
    const staged = !untracked && x !== " ";
    const unstaged = untracked || y !== " ";
    let statusLabel = "M";
    if (untracked) statusLabel = "U";
    else if (x === "A" || y === "A") statusLabel = "A";
    else if (x === "D" || y === "D") statusLabel = "D";
    else if (x === "R" || y === "R") statusLabel = "R";

    files.push({
      path: filePath,
      indexStatus: x,
      workTreeStatus: y,
      statusLabel,
      staged,
      unstaged,
      untracked
    });
  }

  return { branch, files };
}

async function getTailscaleFunnelSummary(): Promise<{
  available: boolean;
  publicUrl: string | null;
  rawStatus: string;
}> {
  const tsExe = locateTailscaleExe() ?? (process.platform === "win32" ? "tailscale.exe" : "tailscale");
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    try {
      const child = spawn(tsExe, ["funnel", "status"], {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve({ available: false, publicUrl: null, rawStatus: "Timed out checking tailscale funnel status" });
        }
      }, 1500);
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (d: string) => { stdout += d; });
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (d: string) => { stderr += d; });
      child.on("error", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ available: false, publicUrl: null, rawStatus: "" });
        }
      });
      child.on("close", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const raw = (stdout || stderr).trim();
          const match = raw.match(/https:\/\/[a-zA-Z0-9.-]+\.ts\.net/);
          resolve({
            available: code === 0,
            publicUrl: match ? `${match[0]}/mcp` : null,
            rawStatus: raw
          });
        }
      });
    } catch {
      if (!settled) {
        settled = true;
        resolve({ available: false, publicUrl: null, rawStatus: "" });
      }
    }
  });
}

export function createWorkbenchRouter(
  deps: McpBridgeDeps,
  oauthStore?: OAuthStore
): Router {
  const router = Router();
  const workbenchDir = resolveWorkbenchDir();
  const workbenchCsrfToken = crypto.randomBytes(24).toString("hex");

  // Strict local-only + Origin/CSRF gate: prevents Funnel exposure and cross-site browser attacks
  const requireLocalAccess = (req: Request, res: Response, next: NextFunction): void => {
    const authHeader = req.header("authorization") ?? "";
    let hasBearerAuth = false;
    if (authHeader.toLowerCase().startsWith("bearer ")) {
      const token = authHeader.slice(7).trim();
      if (token && timingSafeEqualStr(token, deps.config.secrets.bearerToken)) {
        hasBearerAuth = true;
      }
    }

    if (hasBearerAuth && !hasProxyHeaders(req) && isLoopbackAddress(req.socket.remoteAddress)) {
      next();
      return;
    }

    const remoteOk = isLoopbackAddress(req.socket.remoteAddress);
    const hostOk = isLoopbackHostHeader(req.header("host"));
    const directOk = !hasProxyHeaders(req);
    const originHeader = req.header("origin");
    const refererHeader = req.header("referer");
    const fetchSite = req.header("sec-fetch-site")?.toLowerCase();

    if (
      !remoteOk ||
      !hostOk ||
      !directOk ||
      !isLoopbackOriginUrl(originHeader) ||
      !isLoopbackOriginUrl(refererHeader) ||
      fetchSite === "cross-site"
    ) {
      res.status(403).json({
        error: "forbidden",
        error_description:
          "Antigravity Workbench is restricted to direct local loopback origin access."
      });
      return;
    }

    const isMutation =
      req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
    if (isMutation) {
      const headerToken = req.header("x-workbench-token") ?? "";
      if (!headerToken || !timingSafeEqualStr(headerToken, workbenchCsrfToken)) {
        res.status(403).json({
          error: "forbidden",
          error_description: "Missing or invalid X-Workbench-Token header."
        });
        return;
      }
    }

    next();
  };

  const sendSafeAsset = (relPath: string, res: Response): void => {
    const cleanRel = relPath.replace(/^[/\\]+/, "");
    if (!cleanRel || cleanRel.includes("..") || !/^[a-zA-Z0-9._/-]+$/.test(cleanRel)) {
      res.status(400).send("Invalid asset name.");
      return;
    }
    const rootDir = path.resolve(workbenchDir);
    const assetPath = path.resolve(rootDir, cleanRel);
    if (
      !assetPath.startsWith(rootDir + path.sep) ||
      !fs.existsSync(assetPath) ||
      !fs.statSync(assetPath).isFile()
    ) {
      res.status(404).send("Asset not found.");
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(assetPath);
  };

  // Serve Workbench UI assets (local-only)
  const serveFavicon = (_req: Request, res: Response): void => {
    const iconCandidates = [
      path.resolve(__dirname, "..", "..", "gui", "app-icon.ico"),
      path.resolve(process.cwd(), "gui", "app-icon.ico")
    ];
    for (const iconPath of iconCandidates) {
      if (fs.existsSync(iconPath) && fs.statSync(iconPath).isFile()) {
        res.setHeader("Content-Type", "image/x-icon");
        res.setHeader("Cache-Control", "no-cache");
        res.sendFile(iconPath);
        return;
      }
    }
    res.status(204).end();
  };

  router.get("/favicon.ico", requireLocalAccess, serveFavicon);
  router.get("/ui/favicon.ico", requireLocalAccess, serveFavicon);

  router.get("/", requireLocalAccess, (_req, res) => {
    res.redirect("/ui");
  });

  router.get("/ui", requireLocalAccess, (_req, res) => {
    const indexPath = path.join(workbenchDir, "index.html");
    if (!fs.existsSync(indexPath)) {
      res.status(404).send("Workbench UI assets not found.");
      return;
    }
    let html = fs.readFileSync(indexPath, "utf8");
    const metaTag = `<meta name="wb-token" content="${workbenchCsrfToken}" />`;
    if (html.includes("</head>")) {
      html = html.replace("</head>", `  ${metaTag}\n</head>`);
    } else {
      html = `${metaTag}\n${html}`;
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  });

  router.get("/ui/assets/:asset", requireLocalAccess, (req, res) => {
    sendSafeAsset(`assets/${String(req.params.asset || "")}`, res);
  });

  router.get("/ui/:asset", requireLocalAccess, (req, res) => {
    sendSafeAsset(String(req.params.asset || ""), res);
  });

  // Workbench Local APIs
  router.get("/api/workbench/state", requireLocalAccess, (_req, res) => {
    const bus = deps.workbenchBus;
    res.json({
      csrfToken: workbenchCsrfToken,
      currentWorkspace: bus?.getCurrentWorkspace() ?? process.cwd(),
      recentWorkspaces: bus?.getRecentWorkspaces() ?? [process.cwd()],
      events: bus?.getEvents(120) ?? [],
      readOnlyMode: bus?.isReadOnlyMode() ?? false,
      plan: bus?.getPlan() ?? null,
      tasks: deps.taskManager.listTasks(30),
      processes: deps.processManager?.list() ?? [],
      health: {
        status: "ok",
        agyFound: deps.runner.isAvailable(),
        ideFound: deps.ideLauncher.isAvailable(),
        activeTasks: deps.taskManager.getActiveTaskCount(),
        port: deps.config.port,
        publicUrl: deps.config.publicUrl ?? null
      }
    });
  });

  router.get("/api/workbench/oauth", requireLocalAccess, async (_req, res) => {
    const funnel = await getTailscaleFunnelSummary();
    const localMcpUrl = `http://${deps.config.host}:${deps.config.port}/mcp`;
    const publicMcpUrl = deps.config.publicUrl ?? funnel.publicUrl ?? null;
    res.json({
      host: deps.config.host,
      port: deps.config.port,
      localMcpUrl,
      publicMcpUrl,
      tailscaleFunnel: funnel,
      adminPassphrase: deps.config.secrets.adminPassphrase,
      bearerToken: deps.config.secrets.bearerToken,
      oauth: oauthStore?.getSummary() ?? { clients: [], accessTokens: [], refreshTokens: [] },
      recentHttpLogs: readRecentHttpLogs(deps.config.dataDir, 40)
    });
  });

  router.post("/api/workbench/oauth/revoke", requireLocalAccess, (req, res) => {
    const tokenId = typeof req.body?.tokenId === "string" ? req.body.tokenId.trim() : "";
    if (tokenId.length < 8) {
      res.status(400).json({ ok: false, error: "tokenId must be at least 8 characters." });
      return;
    }
    const revoked = oauthStore?.revokeByTokenId(tokenId) ?? false;
    res.json({ ok: true, revoked });
  });

  router.post("/api/workbench/oauth/revoke-all", requireLocalAccess, (_req, res) => {
    const revokedCount = oauthStore?.revokeAllTokens() ?? 0;
    res.json({ ok: true, revokedCount });
  });

  router.get("/api/workbench/events", requireLocalAccess, (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const writeEvent = (payload: unknown) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    writeEvent({
      type: "connected",
      timestamp: new Date().toISOString(),
      workspace: deps.workbenchBus?.getCurrentWorkspace() ?? process.cwd()
    });

    const unsubscribe = deps.workbenchBus?.subscribe((msg) => {
      writeEvent(msg);
    });

    const heartbeat = setInterval(() => {
      res.write(": heartbeat\n\n");
    }, 20_000);

    req.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe?.();
    });
  });

  router.post("/api/workbench/events/clear", requireLocalAccess, (_req, res) => {
    deps.workbenchBus?.clearEvents();
    res.json({ ok: true });
  });

  router.post("/api/workbench/workspace", requireLocalAccess, (req, res) => {
    try {
      const dir = typeof req.body?.dir === "string" ? req.body.dir.trim() : "";
      const resolved = validateWorkingDir(dir, deps.config.allowedRoots);
      deps.workbenchBus?.setWorkspace(resolved);
      res.json({
        ok: true,
        currentWorkspace: resolved,
        recentWorkspaces: deps.workbenchBus?.getRecentWorkspaces() ?? [resolved]
      });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  router.get("/api/workbench/tree", requireLocalAccess, (req, res) => {
    try {
      const dir =
        typeof req.query.dir === "string" && req.query.dir.trim()
          ? req.query.dir.trim()
          : deps.workbenchBus?.getCurrentWorkspace() ?? process.cwd();
      const maxDepth = Number.parseInt(String(req.query.depth ?? "3"), 10) || 3;
      const maxEntries = Number.parseInt(String(req.query.max ?? "400"), 10) || 400;
      const result = deps.localTools.listDir({ dir, maxDepth, maxEntries });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  router.get("/api/workbench/file", requireLocalAccess, (req, res) => {
    try {
      const filePath = typeof req.query.path === "string" ? req.query.path : "";
      const startLine = req.query.start ? Number.parseInt(String(req.query.start), 10) : 1;
      const endLine = req.query.end ? Number.parseInt(String(req.query.end), 10) : undefined;
      const result = deps.localTools.readFile({ path: filePath, startLine, endLine });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  router.get("/api/workbench/file-raw", requireLocalAccess, (req, res) => {
    try {
      const filePath = typeof req.query.path === "string" ? req.query.path : "";
      const result = deps.localTools.readRawFile({ path: filePath });
      res.json(result);
    } catch (err) {
      const typed = err as Error & { statusCode?: number; tooLarge?: boolean };
      res.status(typed.statusCode ?? 400).json({
        error: typed.message || String(err),
        ...(typed.tooLarge ? { tooLarge: true } : {})
      });
    }
  });

  router.post("/api/workbench/file", requireLocalAccess, (req, res) => {
    try {
      const filePath = typeof req.body?.path === "string" ? req.body.path : "";
      const content = typeof req.body?.content === "string" ? req.body.content : "";
      const result = deps.localTools.writeFile({ path: filePath, content, createDirs: false });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  router.get("/api/workbench/search", requireLocalAccess, (req, res) => {
    try {
      const dir =
        typeof req.query.dir === "string" && req.query.dir.trim()
          ? req.query.dir.trim()
          : deps.workbenchBus?.getCurrentWorkspace() ?? process.cwd();
      const query = typeof req.query.q === "string" ? req.query.q : "";
      const fileGlob = typeof req.query.glob === "string" ? req.query.glob : undefined;
      const isRegex = req.query.regex === "true";
      const result = deps.localTools.searchCode({
        workingDir: dir,
        query,
        fileGlob,
        isRegex,
        maxResults: 120
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  router.get("/api/workbench/git", requireLocalAccess, async (req, res) => {
    try {
      const dir =
        typeof req.query.dir === "string" && req.query.dir.trim()
          ? req.query.dir.trim()
          : deps.workbenchBus?.getCurrentWorkspace() ?? process.cwd();
      const file = typeof req.query.file === "string" && req.query.file.trim()
        ? req.query.file.trim()
        : undefined;
      const staged = req.query.staged === "true";
      const result = await deps.gitInspector.inspect({
        workingDir: dir,
        file,
        staged,
        maxChars: 45_000
      });
      const parsed = result.isGitRepo
        ? parseGitShortStatus(result.status)
        : { branch: "", files: [] };

      if (result.isGitRepo && !file && parsed.files.length > 0) {
        try {
          const [unstagedStat, stagedStat] = await Promise.all([
            runGitAction(result.workingDir, ["diff", "--numstat"], 8_000),
            runGitAction(result.workingDir, ["diff", "--cached", "--numstat"], 8_000)
          ]);
          const statMap = new Map<string, { added: number; removed: number }>();
          const accumulate = (stdout: string) => {
            for (const line of stdout.split(/\r?\n/)) {
              const parts = line.split("\t");
              if (parts.length < 3) continue;
              const add = Number.parseInt(parts[0], 10);
              const rem = Number.parseInt(parts[1], 10);
              const filePath = parts.slice(2).join("\t").trim().replace(/^"(.*)"$/, "$1");
              if (!filePath || Number.isNaN(add) || Number.isNaN(rem)) continue;
              const cur = statMap.get(filePath) ?? { added: 0, removed: 0 };
              cur.added += add;
              cur.removed += rem;
              statMap.set(filePath, cur);
            }
          };
          if (unstagedStat.code === 0) accumulate(unstagedStat.stdout);
          if (stagedStat.code === 0) accumulate(stagedStat.stdout);

          for (const f of parsed.files) {
            const st = statMap.get(f.path);
            if (st) {
              f.addedLines = st.added;
              f.removedLines = st.removed;
            }
          }
        } catch {
          // Best-effort numstat enrichment
        }
      }

      res.json({
        ...result,
        branch: parsed.branch,
        files: parsed.files
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  router.post("/api/workbench/git/revert", requireLocalAccess, async (req, res) => {
    try {
      const dir = typeof req.body?.dir === "string" ? req.body.dir.trim() : "";
      const file = typeof req.body?.file === "string" ? req.body.file.trim() : "";
      const untracked = Boolean(req.body?.untracked);
      if (!file) throw new Error("file is required.");

      const cwd = validateWorkingDir(dir, deps.config.allowedRoots);
      const targetFull = path.resolve(cwd, file);
      const rel = path.relative(cwd, targetFull);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error("Target file escapes working directory.");
      }

      if (untracked) {
        if (fs.existsSync(targetFull) && fs.statSync(targetFull).isFile()) {
          fs.unlinkSync(targetFull);
        }
        res.json({ ok: true, message: `Deleted untracked file ${file}` });
        return;
      }

      const headCheck = await runGitAction(cwd, ["cat-file", "-e", `HEAD:${file}`]);
      if (headCheck.code === 0) {
        const result = await runGitAction(cwd, ["checkout", "HEAD", "--", file]);
        if (result.code !== 0) {
          throw new Error(result.stderr.trim() || `git checkout failed (exit ${result.code})`);
        }
        res.json({ ok: true, message: `Reverted ${file}` });
        return;
      }

      const resetRes = await runGitAction(cwd, ["reset", "HEAD", "--", file]);
      if (resetRes.code !== 0) {
        throw new Error(resetRes.stderr.trim() || `git reset failed (exit ${resetRes.code})`);
      }
      if (req.body?.deleteNewFile === true && fs.existsSync(targetFull) && fs.statSync(targetFull).isFile()) {
        fs.unlinkSync(targetFull);
        res.json({ ok: true, message: `Removed staged new file ${file}` });
        return;
      }
      res.json({ ok: true, message: `Unstaged new file ${file}` });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  router.post("/api/workbench/git/stage", requireLocalAccess, async (req, res) => {
    try {
      const dir = typeof req.body?.dir === "string" ? req.body.dir.trim() : "";
      const file = typeof req.body?.file === "string" ? req.body.file.trim() : "";
      const unstage = Boolean(req.body?.unstage);
      if (!file) throw new Error("file is required.");

      const cwd = validateWorkingDir(dir, deps.config.allowedRoots);
      const targetFull = path.resolve(cwd, file);
      const rel = path.relative(cwd, targetFull);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error("Target file escapes working directory.");
      }

      const args = unstage ? ["reset", "HEAD", "--", file] : ["add", "--", file];
      const result = await runGitAction(cwd, args);
      if (result.code !== 0) {
        throw new Error(result.stderr.trim() || `git ${args[0]} failed (exit ${result.code})`);
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  router.post("/api/workbench/git/stage-all", requireLocalAccess, async (req, res) => {
    try {
      const dir = typeof req.body?.dir === "string" ? req.body.dir.trim() : "";
      const cwd = validateWorkingDir(dir, deps.config.allowedRoots);
      const result = await runGitAction(cwd, ["add", "-A"]);
      if (result.code !== 0) {
        throw new Error(result.stderr.trim() || `git add -A failed (exit ${result.code})`);
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  router.post("/api/workbench/git/commit", requireLocalAccess, async (req, res) => {
    try {
      const dir = typeof req.body?.dir === "string" ? req.body.dir.trim() : "";
      const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
      if (!message) {
        throw new Error("Commit message must not be empty.");
      }
      const cwd = validateWorkingDir(dir, deps.config.allowedRoots);
      const result = await runGitAction(cwd, ["commit", "-m", message]);
      if (result.code !== 0) {
        throw new Error(result.stderr.trim() || result.stdout.trim() || `git commit failed (exit ${result.code})`);
      }
      res.json({ ok: true, output: result.stdout.trim() });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  router.post("/api/workbench/git/push", requireLocalAccess, async (req, res) => {
    try {
      const dir = typeof req.body?.dir === "string" ? req.body.dir.trim() : "";
      const cwd = validateWorkingDir(dir, deps.config.allowedRoots);
      const result = await runGitAction(cwd, ["push"]);
      if (result.code !== 0) {
        throw new Error(result.stderr.trim() || result.stdout.trim() || `git push failed (exit ${result.code})`);
      }
      res.json({ ok: true, output: (result.stdout || result.stderr).trim() || "Pushed successfully." });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  router.post("/api/workbench/terminal", requireLocalAccess, async (req, res) => {
    try {
      const dir =
        typeof req.body?.dir === "string" && req.body.dir.trim()
          ? req.body.dir.trim()
          : deps.workbenchBus?.getCurrentWorkspace() ?? process.cwd();
      const command = typeof req.body?.command === "string" ? req.body.command : "";
      const timeoutSeconds =
        typeof req.body?.timeoutSeconds === "number" ? req.body.timeoutSeconds : 60;
      const result = await deps.localTools.runShellCommand({
        workingDir: dir,
        command,
        timeoutSeconds
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  router.post("/api/workbench/open-ide", requireLocalAccess, async (req, res) => {
    try {
      const targetPath = typeof req.body?.path === "string" ? req.body.path : "";
      const line = typeof req.body?.line === "number" ? req.body.line : undefined;
      const result = await deps.ideLauncher.open({ path: targetPath, line });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  router.post("/api/workbench/tasks/:taskId/cancel", requireLocalAccess, async (req, res) => {
    const task = await deps.taskManager.cancelTask(String(req.params.taskId || ""));
    if (!task) {
      res.status(404).json({ ok: false, error: "Task not found." });
      return;
    }
    res.json({ ok: true, task });
  });

  router.get("/api/workbench/event-image/:eventId", requireLocalAccess, (req, res) => {
    const eventId = String(req.params.eventId || "").trim();
    const buf = deps.workbenchBus?.getEventImage(eventId);
    if (!buf) {
      res.status(404).send("Image not found.");
      return;
    }
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "no-store");
    res.send(buf);
  });

  router.post("/api/workbench/checkpoints/:checkpointId/restore", requireLocalAccess, (req, res) => {
    try {
      if (!deps.checkpointManager) {
        deps.checkpointManager = new CheckpointManager(deps.config.dataDir, deps.config.allowedRoots);
      }
      const checkpointId = String(req.params.checkpointId || "").trim();
      const result = deps.checkpointManager.restore(checkpointId);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  router.get("/api/workbench/processes", requireLocalAccess, (_req, res) => {
    res.json({ processes: deps.processManager?.list() ?? [] });
  });

  router.get("/api/workbench/processes/:procId/logs", requireLocalAccess, (req, res) => {
    try {
      if (!deps.processManager) {
        res.status(404).json({ error: "Process manager not initialized." });
        return;
      }
      const procId = String(req.params.procId || "").trim();
      const tailLines = Number.parseInt(String(req.query.tail ?? "120"), 10);
      const resLogs = deps.processManager.readLogs({
        procId,
        tailLines: Number.isFinite(tailLines) ? tailLines : 120
      });
      res.json(resLogs);
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/api/workbench/processes/:procId/stop", requireLocalAccess, async (req, res) => {
    try {
      if (!deps.processManager) {
        res.status(404).json({ ok: false, error: "Process manager not initialized." });
        return;
      }
      const procId = String(req.params.procId || "").trim();
      const info = await deps.processManager.stop(procId);
      res.json({ ok: true, info });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  router.post("/api/workbench/processes/stop-all", requireLocalAccess, async (_req, res) => {
    try {
      const pm = deps.processManager;
      if (!pm) {
        res.json({ ok: true, stoppedCount: 0 });
        return;
      }
      const running = pm.list().filter((p) => p.status === "running");
      let stoppedCount = 0;
      for (const proc of running) {
        try {
          await pm.stop(proc.procId);
          stoppedCount++;
        } catch {
          // continue stopping remaining processes
        }
      }
      res.json({ ok: true, stoppedCount });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  router.post("/api/workbench/read-only", requireLocalAccess, (req, res) => {
    const enabled = Boolean(req.body?.enabled);
    deps.workbenchBus?.setReadOnlyMode(enabled);
    res.json({ ok: true, readOnlyMode: deps.workbenchBus?.isReadOnlyMode() ?? enabled });
  });

  router.get("/api/workbench/audit", requireLocalAccess, (_req, res) => {
    res.json(deps.auditLogger.getSummary(500));
  });

  router.get("/api/workbench/tools", requireLocalAccess, (_req, res) => {
    const catalog = listRegisteredToolsCatalog(deps);
    const audit = deps.auditLogger.getSummary(500);
    const usageMap = new Map(audit.byTool.map((item) => [item.tool, item]));
    const readOnlyMode = deps.workbenchBus?.isReadOnlyMode() ?? false;

    const tools = catalog.map((t) => {
      const stats = usageMap.get(t.name);
      return {
        ...t,
        calls: stats?.total ?? 0,
        errors: stats?.error ?? 0,
        lastUsedAt: stats?.lastUsedAt ?? null
      };
    });

    res.json({
      total: tools.length,
      readOnlyCount: tools.filter((t) => t.readOnly).length,
      writeExecCount: tools.filter((t) => !t.readOnly).length,
      readOnlyMode,
      tools
    });
  });

  router.post("/api/workbench/plan/clear", requireLocalAccess, (_req, res) => {
    deps.workbenchBus?.clearPlan();
    res.json({ ok: true });
  });

  const getMemoryStore = () => {
    if (!deps.memoryStore) {
      deps.memoryStore = new ProjectMemoryStore(deps.config.allowedRoots);
    }
    return deps.memoryStore;
  };

  router.get("/api/workbench/memory", requireLocalAccess, (req, res) => {
    try {
      const dir =
        typeof req.query.dir === "string" && req.query.dir.trim()
          ? req.query.dir.trim()
          : deps.workbenchBus?.getCurrentWorkspace() ?? process.cwd();
      res.json(getMemoryStore().read(dir));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/api/workbench/memory", requireLocalAccess, (req, res) => {
    try {
      const dir =
        typeof req.body?.dir === "string" && req.body.dir.trim()
          ? req.body.dir.trim()
          : deps.workbenchBus?.getCurrentWorkspace() ?? process.cwd();
      const rules = typeof req.body?.rules === "string" ? req.body.rules : undefined;
      const memory = typeof req.body?.memory === "string" ? req.body.memory : undefined;
      const snapshot = getMemoryStore().write({
        workingDir: dir,
        target: "both",
        rules,
        memory,
        append: false
      });
      res.json({ ok: true, ...snapshot });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
