import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRec, type Credentials, type ProviderTarget } from "./types.ts";

const ENV_RE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/;
const AUTH_HDRS = new Set(["authorization", "x-api-key", "x-goog-api-key", "api-key"]);
const PROJ_KEYS = ["projectId", "project_id", "cloudaicompanionProject", "googleCloudProject"];
const PROJ_ENV = ["GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT", "GOOGLE_CLOUD_QUOTA_PROJECT", "CLOUD_PROJECT_ID"];
const ACCT_KEYS = ["accountId", "chatgpt_account_id", "account_id"];
type Rec = Record<string, unknown>;
const memo = new Map<string, { value: Credentials | undefined; at: number }>();
let cachedEnv: string | undefined, cachedDir = "";
let authCache: { dir: string; mtimeMs: number; size: number; at: number; data: Rec } | undefined;

const stripBearer = (v: string) => v.replace(/^Bearer(?:\s+|$)/i, "").trim();
const str = (rec: Rec | undefined, keys: readonly string[]) =>
  keys.map((k) => rec?.[k]).find((v): v is string => typeof v === "string" && Boolean(v.trim()))?.trim();
const normHdrs = (raw: unknown): Record<string, string> | undefined => {
  if (!isRec(raw)) return undefined;
  const es = Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === "string");
  return es.length ? Object.fromEntries(es) : undefined;
};
const findHdr = (hdrs: Record<string, string> | undefined, name: string) =>
  Object.entries(hdrs ?? {}).find(([k, v]) => k.toLowerCase() === name && v.trim())?.[1].trim();
const hasAuthHdr = (hdrs?: Record<string, string>) => Object.entries(hdrs ?? {}).some(([k, v]) =>
  AUTH_HDRS.has(k.toLowerCase()) && Boolean(v.trim())
  && (k.toLowerCase() !== "authorization" || Boolean(stripBearer(v.trim()))));
const safe = <T>(fn: () => T | Promise<T>) => Promise.resolve().then(fn).catch(() => undefined);
export const hasAuthCredentials = (c: Credentials | undefined): boolean =>
  Boolean(c && (c.apiKey?.trim() || hasAuthHdr(c.headers)));

export function getAgentDir(): string {
  const raw = process.env.PI_CODING_AGENT_DIR ?? "";
  if (cachedEnv === raw) return cachedDir;
  cachedEnv = raw;
  const env = raw.trim();
  return (cachedDir = !env ? join(homedir(), ".pi", "agent") : env === "~" ? homedir()
    : env.startsWith("~/") || env.startsWith("~\\") ? join(homedir(), env.slice(2)) : env);
}
function readStoredEntry(providerId: string): Rec | undefined {
  const dir = getAgentDir(), now = Date.now();
  if (!authCache || authCache.dir !== dir || now - authCache.at >= 1_000) {
    try {
      const file = join(dir, "auth.json"), st = statSync(file);
      if (authCache?.dir === dir && authCache.mtimeMs === st.mtimeMs && authCache.size === st.size)
        authCache.at = now;
      else {
        const parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as unknown;
        authCache = { dir, mtimeMs: st.mtimeMs, size: st.size, at: now, data: isRec(parsed) ? parsed : {} };
      }
    } catch { authCache = { dir, mtimeMs: -1, size: -1, at: now, data: {} }; }
  }
  return isRec(authCache.data[providerId]) ? (authCache.data[providerId] as Rec) : undefined;
}
function buildCred(
  rawKey: string | undefined, rawHdrs: unknown, baseUrl: string | undefined,
  env: unknown, stored: Rec | undefined, source: Credentials["source"],
): Credentials | undefined {
  const headers = normHdrs(rawHdrs), auth = findHdr(headers, "authorization");
  const apiKey = (auth ? stripBearer(auth) : "") || rawKey?.trim() || undefined;
  if (!apiKey && !hasAuthHdr(headers)) return undefined;
  const accountId = str(stored, ACCT_KEYS);
  let projectId = str(stored, PROJ_KEYS) ?? str(normHdrs(env), PROJ_ENV);
  if (!projectId && apiKey?.startsWith("{")) {
    try { const p = JSON.parse(apiKey) as unknown; if (isRec(p)) projectId = str(p, PROJ_KEYS); } catch {}
  }
  return { ...(apiKey ? { apiKey } : {}), ...(headers ? { headers } : {}), ...(baseUrl ? { baseUrl } : {}),
    ...(accountId ? { accountId } : {}), ...(projectId ? { projectId } : {}), source };
}
export function extractStoredCredential(
  record: unknown, fallbackBaseUrl?: string,
): { credentials: Credentials; isOAuth: boolean } | undefined {
  if (!isRec(record)) return undefined;
  const isOAuth = record.type === "oauth";
  const raw = str(record, isOAuth
    ? ["access", "token", "access_token", "apiKey"] : ["apiKey", "key", "access", "token", "access_token"]);
  const usable = raw && (isOAuth || (!raw.startsWith("!") && !ENV_RE.test(raw))) ? raw : undefined;
  const base = str(record, ["baseUrl", "base_url"]) ?? fallbackBaseUrl;
  const credentials = buildCred(usable, record.headers, base, record.env, record, "stored");
  return credentials ? { isOAuth, credentials } : undefined;
}
export async function resolveCredentials(
  ctx: ExtensionContext, target: ProviderTarget,
): Promise<Credentials | undefined> {
  let modelOAuth = false;
  try { modelOAuth = Boolean(target.model && ctx.modelRegistry.isUsingOAuth?.(target.model)); } catch {}
  const pid = target.providerId, hit = !modelOAuth ? memo.get(pid) : undefined;
  if (hit && Date.now() - hit.at <= 30_000) return hit.value;
  const stored = readStoredEntry(pid);
  let isOAuth = stored?.type === "oauth", creds: Credentials | undefined;
  if (target.model) {
    const r = await safe(() => ctx.modelRegistry.getApiKeyAndHeaders(target.model!));
    if (r?.ok) creds = buildCred(r.apiKey, r.headers, r.baseUrl ?? target.model.baseUrl, r.env, stored, "model");
  }
  if (!creds) {
    const p = await safe(() => ctx.modelRegistry.getProviderAuth(pid)), a = p?.auth;
    if (p) creds = buildCred(a?.apiKey, a?.headers, a?.baseUrl ?? target.baseUrl, p.env, stored, "provider");
    if (creds && p?.source === "OAuth") isOAuth = true;
  }
  if (!creds) {
    const f = extractStoredCredential(stored, target.baseUrl);
    if (f) { creds = f.credentials; isOAuth = f.isOAuth; }
  }
  const oauth = modelOAuth || isOAuth;
  if (!oauth && (!creds || creds.source === "model")) memo.set(pid, { value: creds, at: Date.now() });
  else if (oauth) memo.delete(pid);
  return creds;
}
export async function codexAccountId(_ctx: ExtensionContext, c: Credentials | undefined) {
  return c?.accountId ?? findHdr(c?.headers, "chatgpt-account-id")
    ?? str(readStoredEntry("openai-codex"), ACCT_KEYS);
}
