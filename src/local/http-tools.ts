export interface HttpProbeResult {
  url: string;
  method: string;
  status: number;
  statusText: string;
  ok: boolean;
  durationMs: number;
  contentType: string;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
}

export async function performHttpRequest(options: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBodyChars?: number;
}): Promise<HttpProbeResult> {
  const parsed = new URL(options.url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported.");
  }

  const method = (options.method ?? "GET").toUpperCase();
  const timeoutMs = Math.max(500, Math.min(60_000, Math.floor(options.timeoutMs ?? 15_000)));
  const maxBodyChars = Math.max(200, Math.min(100_000, Math.floor(options.maxBodyChars ?? 24_000)));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();

  try {
    const reqInit: RequestInit = {
      method,
      headers: options.headers,
      signal: controller.signal
    };
    if (options.body !== undefined && method !== "GET" && method !== "HEAD") {
      reqInit.body = options.body;
    }

    const res = await fetch(parsed.toString(), reqInit);
    const rawBody = method === "HEAD" ? "" : await res.text();
    const truncated = rawBody.length > maxBodyChars;
    const body = truncated ? `${rawBody.slice(0, maxBodyChars)}\n... [truncated]` : rawBody;

    const headers: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      headers[key] = value;
    });

    return {
      url: parsed.toString(),
      method,
      status: res.status,
      statusText: res.statusText,
      ok: res.ok,
      durationMs: Date.now() - started,
      contentType: res.headers.get("content-type") ?? "",
      headers,
      body,
      truncated
    };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`HTTP ${method} ${parsed.toString()} timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
