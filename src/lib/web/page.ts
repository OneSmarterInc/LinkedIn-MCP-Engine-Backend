/**
 * Reading public web pages (university directories, faculty profiles). No SerpApi search is used.
 * Pages are fetched with a timeout and a size cap; anything that is not HTML or text is ignored.
 */

const UA = "Mozilla/5.0 (compatible; faculty-directory-reader/1.0)";
const MAX_BYTES = 3_000_000;

/** The page's HTML, or "" when it cannot be read in time. Never throws. */
export async function fetchHtml(url: string, opts: { fetchFn?: typeof fetch; timeoutMs?: number } = {}): Promise<string> {
  try {
    const res = await (opts.fetchFn ?? fetch)(url, {
      headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml" },
      redirect: "follow",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
    if (!res.ok || !/html|text/i.test(res.headers.get("content-type") ?? "text/html")) return "";
    const html = await res.text();
    return html.length > MAX_BYTES ? html.slice(0, MAX_BYTES) : html;
  } catch {
    return "";
  }
}

/** The readable text of an HTML page plus its mailto: addresses; "[at]" / "(at)" / "[dot]" spellings are undone. */
export function pageText(html: string): string {
  const mailto = [...html.matchAll(/mailto:([^"'?>\s]+)/gi)].map((m) => safeDecode(m[1]!));
  const text = html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#64;|&commat;/gi, "@").replace(/&nbsp;|&amp;/gi, " ")
    .replace(/\s*[[(]\s*at\s*[\])]\s*/gi, "@").replace(/\s*[[(]\s*dot\s*[\])]\s*/gi, ".")
    .replace(/\s+/g, " ");
  return `${mailto.join(" ")} ${text}`.slice(0, 200_000);
}

export function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** The page's own <title>, trimmed. */
export function htmlTitle(html: string): string {
  return (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "")
    .replace(/&amp;/g, "&").replace(/&#39;|&apos;|&rsquo;/g, "'").replace(/&nbsp;|&#160;/g, " ").replace(/&[a-z]+;|&#\d+;/g, " ")
    .replace(/\s+/g, " ").trim();
}
