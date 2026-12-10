export class HttpError extends Error {
  readonly status: number; readonly body: string;
  constructor(status: number, body: string) {
    super(`HTTP ${status}: ${body.slice(0, 200)}`);
    this.name = "HttpError"; this.status = status; this.body = body;
  }
}
export interface UrlParts { protocol: string; hostname: string; origin: string }
const urlCache = new Map<string, UrlParts | null>();
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const QUERY_RE = /([?&](?:api[_-]?key|access_token|token|key)=)[^&\s"']+/gi;
const AUTH_RE = /\b(Bearer|Basic)\s+([^\s"';,)\]}]+)/gi;
const TOKEN_RE = new RegExp([
  "(?<![A-Za-z0-9])(?:ya29\\.|eyJ|sk-)[A-Za-z0-9._-]*[A-Za-z0-9_-]",
  "(?<![A-Za-z0-9])(?:AIza|xai-)[A-Za-z0-9_-]+",
  "(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9_]+",
  "(?<![A-Za-z0-9])[0-9a-fA-F]{12,}\\.[A-Za-z0-9_-]{10,}",
  "[A-Za-z0-9_-]{24,}",
].join("|"), "g");
const abortErr = (s: AbortSignal) => s.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" });

export async function fetchJson<T>(
  url: string | URL, init: RequestInit & { timeoutMs?: number }, signal?: AbortSignal,
): Promise<T> {
  const { timeoutMs = 15_000, ...rest } = init;
  if (signal?.aborted) throw abortErr(signal);
  if (rest.signal?.aborted) throw abortErr(rest.signal);
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const signals = [ctrl.signal, ...(signal ? [signal] : []), ...(rest.signal ? [rest.signal] : [])];
  try {
    const res = await fetch(url, { ...rest, redirect: "error", signal: AbortSignal.any(signals) });
    const text = await res.text();
    if (!res.ok) throw new HttpError(res.status, text);
    try { return text ? (JSON.parse(text) as T) : ({} as T); }
    catch { throw new Error(`Invalid JSON from ${urlOrigin(url.toString()) ?? "remote"}`); }
  } finally { clearTimeout(timer); }
}
export function parseUrlParts(url: string | undefined): UrlParts | undefined {
  if (!url) return undefined;
  const hit = urlCache.get(url);
  if (hit !== undefined) return hit ?? undefined;
  let parts: UrlParts | null = null;
  try {
    const u = new URL(url);
    parts = { protocol: u.protocol, hostname: u.hostname.toLowerCase(), origin: u.origin };
  } catch {}
  if (urlCache.size >= 256) urlCache.clear();
  urlCache.set(url, parts); return parts ?? undefined;
}
export const urlOrigin = (url: string | undefined): string | undefined => parseUrlParts(url)?.origin;
export function urlOnDomain(url: string | undefined, domain: string, allowHttpLocal = false): boolean {
  const p = parseUrlParts(url);
  if (!p) return false;
  const target = domain.toLowerCase(), isLocal = p.protocol === "http:" && LOCAL_HOSTS.has(p.hostname);
  const protoOk = p.protocol === "https:" || (isLocal && (allowHttpLocal || LOCAL_HOSTS.has(target)));
  return protoOk && (p.hostname === target || p.hostname.endsWith(`.${target}`));
}
export function safeError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(QUERY_RE, "$1…")
    .replace(AUTH_RE, (_, s: string, t: string) => `${s} …${t.endsWith(".") ? "." : ""}`)
    .replace(TOKEN_RE, "…").slice(0, 300);
}
