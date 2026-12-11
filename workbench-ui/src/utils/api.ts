export interface HostBridgeState {
  type?: string;
  bridgeStarting?: boolean;
  bridgeRunning?: boolean;
  geminiRunning?: boolean;
  tunnelMode?: "tailscale" | "cloudflare" | "local";
  currentMcpUrl?: string;
  passphrase?: string;
  bearerToken?: string;
  statusText?: string;
  tunnelToolReady?: boolean;
  tunnelToolLabel?: string;
  windowMaximized?: boolean;
  alwaysOnTop?: boolean;
  accentHex?: string;
}

interface WebView2Global {
  postMessage: (message: unknown) => void;
  addEventListener: (type: string, listener: (event: MessageEvent) => void) => void;
  removeEventListener: (type: string, listener: (event: MessageEvent) => void) => void;
}

function getWebView(): WebView2Global | undefined {
  const win = window as unknown as { chrome?: { webview?: WebView2Global } };
  return win.chrome?.webview;
}

export function isEmbeddedWebView(): boolean {
  return Boolean(getWebView());
}

export function postHostMessage(action: string, payload?: Record<string, unknown>): void {
  const wv = getWebView();
  if (!wv) return;
  wv.postMessage(JSON.stringify({ action, ...(payload || {}) }));
}

export function subscribeHostMessages(listener: (msg: HostBridgeState) => void): () => void {
  const wv = getWebView();
  if (!wv) return () => {};
  const handler = (event: MessageEvent) => {
    try {
      const parsed =
        typeof event.data === "string" ? (JSON.parse(event.data) as HostBridgeState) : (event.data as HostBridgeState);
      if (parsed && typeof parsed === "object") {
        listener(parsed);
      }
    } catch {
      // ignore malformed host message
    }
  };
  wv.addEventListener("message", handler);
  return () => wv.removeEventListener("message", handler);
}

let cachedCsrfToken = "";

export function setCsrfToken(token: string): void {
  if (token) cachedCsrfToken = token;
}

export function getCsrfToken(): string {
  if (cachedCsrfToken) return cachedCsrfToken;
  const meta = document.querySelector('meta[name="wb-token"]');
  const content = meta?.getAttribute("content") ?? "";
  if (content) cachedCsrfToken = content;
  return cachedCsrfToken;
}

export async function api<T = unknown>(url: string, options: RequestInit = {}): Promise<T> {
  const method = (options.method || "GET").toUpperCase();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options.headers as Record<string, string> | undefined)
  };
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    const token = getCsrfToken();
    if (token) {
      headers["X-Workbench-Token"] = token;
    }
  }

  const res = await fetch(url, {
    ...options,
    headers
  });

  const data = (await res.json().catch(() => ({}))) as T & {
    error?: string;
    error_description?: string;
    tooLarge?: boolean;
  };
  if (!res.ok) {
    const err = new Error(data.error || data.error_description || `HTTP ${res.status}`) as Error & {
      status?: number;
      tooLarge?: boolean;
    };
    err.status = res.status;
    err.tooLarge = Boolean(data.tooLarge);
    throw err;
  }
  return data;
}
