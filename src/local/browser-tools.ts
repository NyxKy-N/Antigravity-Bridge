import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateWritablePath } from "../agy/binary-locator.js";

export interface BrowserConsoleEntry {
  level: string;
  text: string;
}

export interface BrowserScreenshotResult {
  url: string;
  title: string;
  width: number;
  height: number;
  fullPage: boolean;
  browserPath: string;
  savedPath?: string;
  bytes: number;
  base64Png: string;
  consoleMessages: BrowserConsoleEntry[];
  errors: string[];
}

function locateBrowserBinary(): string {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Google\\Chrome\\Application\\chrome.exe")
      : "",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
  ].filter((p): p is string => Boolean(p));

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("Could not find Chrome or Edge binary on this Windows machine.");
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string };
}

class SimpleCdpClient {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private readonly listeners = new Map<string, Array<(params: Record<string, unknown>) => void>>();

  constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as CdpMessage;
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(msg.error.message || "CDP command failed"));
            } else {
              entry.resolve(msg.result ?? {});
            }
          }
        } else if (msg.method) {
          const cbs = this.listeners.get(msg.method);
          if (cbs) {
            for (const cb of cbs) cb(msg.params ?? {});
          }
        }
      } catch {
        // ignore malformed frame
      }
    });
  }

  on(method: string, cb: (params: Record<string, unknown>) => void): void {
    const arr = this.listeners.get(method) ?? [];
    arr.push(cb);
    this.listeners.set(method, arr);
  }

  send(method: string, params?: Record<string, unknown>, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
      this.ws.send(JSON.stringify({ id, method, params: params ?? {} }));
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function openWebSocket(url: string, timeoutMs = 8000): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error("Timed out connecting to Chrome DevTools WebSocket."));
    }, timeoutMs);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("WebSocket error connecting to Chrome DevTools."));
    });
  });
}

async function waitForDevToolsWs(
  userDataDir: string,
  timeoutMs: number
): Promise<{ port: number }> {
  const portFile = path.join(userDataDir, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(portFile)) {
      const content = fs.readFileSync(portFile, "utf8").trim();
      const firstLine = content.split(/\r?\n/)[0]?.trim();
      const port = Number.parseInt(firstLine || "", 10);
      if (Number.isFinite(port) && port > 0) {
        return { port };
      }
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error("Timed out waiting for headless browser DevToolsActivePort.");
}

export async function captureBrowserScreenshot(
  options: {
    url: string;
    width?: number;
    height?: number;
    fullPage?: boolean;
    waitMs?: number;
    savePath?: string;
  },
  allowedRoots: string[]
): Promise<BrowserScreenshotResult> {
  const parsedUrl = new URL(options.url);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("Only HTTP and HTTPS URLs are supported.");
  }

  const width = Math.max(320, Math.min(2560, Math.floor(options.width ?? 1280)));
  const height = Math.max(240, Math.min(2160, Math.floor(options.height ?? 800)));
  const fullPage = Boolean(options.fullPage);
  const waitMs = Math.max(0, Math.min(10_000, Math.floor(options.waitMs ?? 800)));
  const resolvedSavePath = options.savePath
    ? validateWritablePath(options.savePath, allowedRoots)
    : undefined;

  const browserPath = locateBrowserBinary();
  const userDataDir = path.join(os.tmpdir(), `ag-cdp-${crypto.randomBytes(6).toString("hex")}`);
  fs.mkdirSync(userDataDir, { recursive: true });

  const child = spawn(
    browserPath,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--hide-scrollbars",
      `--user-data-dir=${userDataDir}`,
      "about:blank"
    ],
    {
      shell: false,
      stdio: ["ignore", "ignore", "ignore"],
      windowsHide: true
    }
  );

  let client: SimpleCdpClient | undefined;
  try {
    const { port } = await waitForDevToolsWs(userDataDir, 10_000);
    const devToolsListUrl = ["http", "://127.0.0.1:", String(port), "/json/list"].join("");
    const listRes = await fetch(devToolsListUrl);
    const targets = (await listRes.json()) as Array<{
      type?: string;
      webSocketDebuggerUrl?: string;
    }>;
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error("No inspectable page target found in headless browser.");
    }

    const ws = await openWebSocket(pageTarget.webSocketDebuggerUrl, 8000);
    client = new SimpleCdpClient(ws);

    const consoleMessages: BrowserConsoleEntry[] = [];
    const errors: string[] = [];

    client.on("Runtime.consoleAPICalled", (params) => {
      const level = String(params.type ?? "log");
      const args = Array.isArray(params.args)
        ? (params.args as Array<{ value?: unknown; description?: string }>)
        : [];
      const text = args
        .map((a) => (a.value !== undefined ? String(a.value) : a.description ?? ""))
        .join(" ")
        .trim();
      if (text) {
        consoleMessages.push({ level, text: text.slice(0, 500) });
        if (level === "error") {
          errors.push(text.slice(0, 500));
        }
      }
    });

    client.on("Runtime.exceptionThrown", (params) => {
      const details = params.exceptionDetails as
        | { text?: string; exception?: { description?: string } }
        | undefined;
      const msg = details?.exception?.description || details?.text || "Uncaught page exception";
      errors.push(msg.slice(0, 600));
    });

    client.on("Log.entryAdded", (params) => {
      const entry = params.entry as { level?: string; text?: string } | undefined;
      if (entry?.text) {
        const level = entry.level ?? "info";
        consoleMessages.push({ level, text: entry.text.slice(0, 500) });
        if (level === "error") errors.push(entry.text.slice(0, 500));
      }
    });

    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("Log.enable");
    await client.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false
    });

    let loadResolved = false;
    const loadPromise = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (!loadResolved) {
          loadResolved = true;
          resolve();
        }
      }, 15_000);
      client!.on("Page.loadEventFired", () => {
        if (!loadResolved) {
          loadResolved = true;
          clearTimeout(timer);
          resolve();
        }
      });
    });

    await client.send("Page.navigate", { url: options.url });
    await loadPromise;

    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }

    const titleRes = await client.send("Runtime.evaluate", {
      expression: "document.title",
      returnByValue: true
    });
    const title = String(
      ((titleRes.result as { value?: unknown } | undefined)?.value ?? "")
    );

    const shotRes = await client.send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: fullPage,
      fromSurface: true
    });
    const base64Png = String(shotRes.data ?? "");
    if (!base64Png) {
      throw new Error("Browser returned empty screenshot data.");
    }

    const pngBuf = Buffer.from(base64Png, "base64");
    if (resolvedSavePath) {
      fs.mkdirSync(path.dirname(resolvedSavePath), { recursive: true });
      fs.writeFileSync(resolvedSavePath, pngBuf);
    }

    return {
      url: options.url,
      title,
      width,
      height,
      fullPage,
      browserPath,
      savedPath: resolvedSavePath,
      bytes: pngBuf.length,
      base64Png,
      consoleMessages: consoleMessages.slice(0, 40),
      errors: errors.slice(0, 20)
    };
  } finally {
    client?.close();
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup race on Windows
      }
    }, 500);
  }
}
