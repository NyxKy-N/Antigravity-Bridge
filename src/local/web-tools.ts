export interface WebFetchMarkdownResult {
  url: string;
  finalUrl: string;
  status: number;
  title: string;
  contentType: string;
  length: number;
  truncated: boolean;
  markdown: string;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

export function htmlToCleanMarkdown(html: string): { title: string; markdown: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, " ").trim()) : "";

  let cleaned = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|iframe|canvas|template)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(nav|footer|aside)[^>]*>[\s\S]*?<\/\1>/gi, "");

  const mainMatch =
    cleaned.match(/<main[^>]*>([\s\S]*?)<\/main>/i) ||
    cleaned.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
  if (mainMatch && mainMatch[1].trim().length > 200) {
    cleaned = mainMatch[1];
  }

  cleaned = cleaned
    .replace(/<pre[^>]*>\s*<code[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_m, code) => {
      const inner = decodeHtmlEntities(String(code).replace(/<[^>]+>/g, ""));
      return `\n\n\`\`\`\n${inner.trim()}\n\`\`\`\n\n`;
    })
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_m, code) => {
      const inner = decodeHtmlEntities(String(code).replace(/<[^>]+>/g, "")).trim();
      return inner ? `\`${inner}\`` : "";
    })
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level, body) => {
      const hashes = "#".repeat(Number.parseInt(String(level), 10) || 2);
      const text = decodeHtmlEntities(String(body).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim());
      return text ? `\n\n${hashes} ${text}\n\n` : "";
    })
    .replace(/<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, body) => {
      const label = decodeHtmlEntities(String(body).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim());
      if (!label) return "";
      if (/^(javascript:|#)/i.test(String(href))) return label;
      return `[${label}](${href})`;
    })
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, body) => {
      const text = decodeHtmlEntities(String(body).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim());
      return text ? `\n- ${text}` : "";
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|tr|blockquote|ul|ol|table)>/gi, "\n\n")
    .replace(/<td[^>]*>([\s\S]*?)<\/td>/gi, "$1 | ")
    .replace(/<th[^>]*>([\s\S]*?)<\/th>/gi, "**$1** | ")
    .replace(/<[^>]+>/g, "");

  const markdown = decodeHtmlEntities(cleaned)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title, markdown };
}

export async function fetchWebAsMarkdown(options: {
  url: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxChars?: number;
}): Promise<WebFetchMarkdownResult> {
  const parsed = new URL(options.url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported.");
  }

  const timeoutMs = Math.max(1000, Math.min(60_000, Math.floor(options.timeoutMs ?? 20_000)));
  const maxChars = Math.max(500, Math.min(120_000, Math.floor(options.maxChars ?? 32_000)));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(parsed.toString(), {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": "AntigravityBridge/1.0 (Local Agent Markdown Fetcher)",
        Accept: "text/html,application/xhtml+xml,text/markdown,text/plain,*/*;q=0.8",
        ...(options.headers ?? {})
      },
      signal: controller.signal
    });

    const contentType = res.headers.get("content-type") ?? "";
    const raw = await res.text();

    let title = "";
    let md = raw.trim();
    if (/html|xml/i.test(contentType) || /<html[\s>]/i.test(raw.slice(0, 500))) {
      const converted = htmlToCleanMarkdown(raw);
      title = converted.title;
      md = converted.markdown;
    }

    const truncated = md.length > maxChars;
    const finalMd = truncated ? `${md.slice(0, maxChars)}\n\n... [truncated]` : md;

    return {
      url: parsed.toString(),
      finalUrl: res.url || parsed.toString(),
      status: res.status,
      title,
      contentType,
      length: md.length,
      truncated,
      markdown: finalMd
    };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`Fetching ${parsed.toString()} timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
