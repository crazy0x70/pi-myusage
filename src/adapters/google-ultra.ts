import { createHash } from "node:crypto";
import { windowsSummary, type QuotaWindowMetric } from "../format.ts";
import { fetchJson, HttpError, parseUrlParts, urlOrigin } from "../http.ts";
import { bearerHeaders, clamp01, compact, defineAdapter, fracWindow, isRec, isoDate, nonNegNum, statusM,
  type Credentials, type Metric, type ProviderTarget } from "../types.ts";

type Rec = Record<string, unknown>;
export interface ParsedGoogleCredential { accessToken: string; projectId?: string; isOAuth: boolean }
export interface GooglePlanTier {
  kind: "ultra" | "pro" | "standard" | "enterprise" | "free" | "unknown"; id?: string; name: string;
  shortPrefix: string; isUltra: boolean; projectId?: string; credits?: { amount: number; creditType?: string };
}
const IDS = ["google-gemini-cli", "google-antigravity", "gemini-cli", "antigravity",
  "google-ai-ultra", "google-ultra", "google-code-assist"];
const HOST_RE = /^(?:[a-z0-9-]+(?:\.|-))?cloudcode-pa(?:\.sandbox)?\.googleapis\.com$/i;
const TIERS = [[/ultra/i, "ultra", "Google AI Ultra"], [/g1-pro|\bpro\b/i, "pro", "Google AI Pro"],
  [/enterprise/i, "enterprise", "Gemini Enterprise"], [/standard/i, "standard", "Gemini Standard"],
  [/free|legacy|individual/i, "free", "Gemini Free"]] as const;
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const pick = (r: Rec | undefined, ...ks: string[]) => (r ? ks.map((k) => str(r[k])).find(Boolean) : undefined);
const unbearer = (s: string) => s.trim().replace(/^Bearer\s+/i, "").trim();
const getProj = (v: unknown) => str(v) ?? (isRec(v) ? pick(v, "id", "projectId") : undefined);
const fmtNum = (n: number) => Math.round(n).toLocaleString("en-US");
const prefixLabel = (l: string, p?: string, t = str(p)) =>
  !l ? (t ?? "") : !t || `${l.toLowerCase()} `.startsWith(`${t.toLowerCase()} `) ? l : `${t} ${l}`;
export const isCloudCodeAssistUrl = (u?: string): boolean =>
  parseUrlParts(u)?.protocol === "https:" && HOST_RE.test(parseUrlParts(u)!.hostname);

export function parseGoogleCredential(input: string | ProviderTarget | (Partial<Credentials> & Rec) | undefined) {
  const c = isRec(input) ? (isRec(input.credentials) ? input.credentials : input) : undefined;
  const hs = isRec(c?.headers) ? Object.entries(c.headers) : [];
  const hdr = (n: string) => str(hs.find(([k]) => k.toLowerCase() === n)?.[1]), authH = hdr("authorization");
  const raw = typeof input === "string" ? input : pick(c, "access", "token", "apiKey") ?? authH;
  const tok = unbearer(raw ?? "");
  let j: Rec | undefined;
  if (tok.startsWith("{")) try { const v = JSON.parse(tok); if (!isRec(v)) return; j = v; } catch { return; }
  const accessToken = j ? unbearer(pick(j, "token", "access", "access_token", "apiKey") ?? "") : tok;
  if (!accessToken) return;
  const projectId = pick(j, "projectId", "project_id", "project", "cloudaicompanionProject")
    ?? pick(c, "projectId", "project_id", "project") ?? hdr("x-goog-user-project");
  const oauth = Boolean(j || pick(c, "access", "token")) || accessToken.startsWith("ya29.")
    || [raw, authH].some((s) => /^\s*Bearer\s+/i.test(s ?? ""))
    || (isRec(input) && isRec(input.auth) && /^oauth$/i.test(str(input.auth.source) ?? ""));
  return { accessToken, ...(projectId && { projectId }), isOAuth: !accessToken.startsWith("AIza") && oauth };
}
export function detectGooglePlanTier(p: unknown): GooglePlanTier | undefined {
  if (!isRec(p)) return;
  const raw = [p.paidTier, p.currentTier].find((v): v is Rec => isRec(v) && Boolean(pick(v, "id", "name")));
  if (!raw) return;
  const id = str(raw.id), rn = str(raw.name), proj = getProj(p.cloudaicompanionProject);
  const [, kind, def] = TIERS.find(([re]) => re.test(`${id ?? ""} ${rn ?? ""}`))
    ?? [null, "unknown" as const, rn ?? id ?? "Google AI"];
  const crOf = (e: Rec) => nonNegNum(e.creditAmount) ?? nonNegNum(e.remainingAmount) ?? nonNegNum(e.amount);
  const crs = [isRec(p.paidTier) && p.paidTier.availableCredits, p.availableCredits]
    .flatMap((l) => (Array.isArray(l) ? l.filter(isRec) : [])).filter((e) => crOf(e) !== undefined);
  const cr = crs.find((e) => /^google_one_ai$/i.test(str(e.creditType) ?? "")) ?? crs[0];
  const ct = cr && str(cr.creditType), credits = cr && { amount: crOf(cr)!, ...(ct && { creditType: ct }) };
  return { kind, ...(id && { id }), name: rn && (kind !== "ultra" || /ai\s+ultra/i.test(rn)) ? rn : def,
    shortPrefix: kind === "ultra" ? "Ultra" : "Gemini", isUltra: kind === "ultra",
    ...(proj && { projectId: proj }), ...(credits && { credits }) };
}
function modelParts(id: string) {
  const lo = id.toLowerCase(), g4 = /^gemini-4-(carbon|hydrogen|neon|argon)\b/.exec(lo)?.[1];
  if (g4) return { short: g4[0].toUpperCase() + g4.slice(1), ver: `4 ${g4}`, prio: 0 };
  const [short, prio] = /flash[-_]?lite/.test(lo) ? ["Flash-Lite", 2] : /flash/.test(lo) ? ["Flash", 1]
    : /(?:^|[-_])pro(?:$|[-_])/.test(lo) ? ["Pro", 0] : [id, id ? 4 : 5];
  const v = prio < 4 && /^gemini-(\d+(?:\.\d+)?)-/.exec(lo)?.[1];
  return { short, ver: v ? `${v} ${short}` : short, prio };
}
export function parseGoogleQuotaBuckets(data: unknown, opts?: { activeModelId?: string; prefix?: string }) {
  const raw = Array.isArray(data) ? data : isRec(data) && Array.isArray(data.buckets) ? data.buckets : [];
  const norm = (s: unknown) => (str(s) ?? "").replace(/^models\/|_vertex$/gi, "");
  const act = norm(opts?.activeModelId).toLowerCase(), actFam = act && modelParts(act).short.toLowerCase();
  type E = { id: string; short: string; ver: string; prio: number; f: number; r?: string; rank: number };
  const byModel = new Map<string, E>(), pools = new Map<string, E>();
  for (const b of raw.filter(isRec)) {
    const hasId = b.modelId !== undefined, id = norm(b.modelId);
    const r = isoDate(str(b.resetTime)), rf = b.remainingFraction;
    const f = typeof rf === "number" && Number.isFinite(rf) ? clamp01(rf)
      : rf === undefined && (String(b.remainingAmount) === "0" || (hasId && r)) ? 0 : undefined;
    if ((hasId && !id) || f === undefined) continue;
    const lo = id.toLowerCase(), p = modelParts(id);
    const rank = act && lo === act ? 0 : actFam && p.short.toLowerCase() === actFam ? 1 : 2;
    if (f < (byModel.get(lo)?.f ?? 2)) byModel.set(lo, { id, ...p, f, ...(r && { r }), rank });
  }
  for (const e of byModel.values()) {
    const k = e.f < 1 && e.r ? `s|${e.f.toFixed(4)}|${e.r}` : `f|${e.short}|${e.f.toFixed(4)}|${e.r ?? ""}`;
    const c = pools.get(k);
    if (!c || (e.rank - c.rank || e.prio - c.prio || e.id.length - c.id.length) < 0) pools.set(k, e);
  }
  const list = [...pools.values()];
  const base = (x: E) => (list.some((y) => y !== x && y.short === x.short) ? x.ver : x.short);
  return list.sort((a, b) => a.rank - b.rank || a.prio - b.prio || a.f - b.f || base(a).localeCompare(base(b)))
    .map((x, i) => fracWindow(`google-quota-${base(x).toLowerCase().match(/[a-z0-9]+/g)?.join("-") || i + 1}`,
      prefixLabel(base(x), opts?.prefix), x.f, x.r)!);
}
export function summarizeGoogleQuota(ws: readonly QuotaWindowMetric[], plan?: GooglePlanTier, cr = plan?.credits) {
  if (ws.length) return windowsSummary(ws.slice(0, 2)
    .map((w) => ({ ...w, label: prefixLabel(w.label, plan?.shortPrefix ?? "Gemini") })));
  return cr ? `${plan?.isUltra ? "Ultra" : plan?.name ?? "Gemini"} · ${fmtNum(cr.amount)} credits` : plan?.name;
}

const metaCache = new Map<string, { plan?: GooglePlanTier; projectId?: string; at: number }>();
export const clearGoogleMetaCache = () => { metaCache.clear(); };
const isAuthErr = (e: unknown): e is HttpError => e instanceof HttpError && (e.status === 401 || e.status === 403);
export const googleUltraAdapter = defineAdapter({
  id: "google-ultra", label: "Google AI", ids: IDS, requireKey: false,
  canHandle: (t) => IDS.includes(t.providerId.toLowerCase()) || isCloudCodeAssistUrl(t.baseUrl),
  async run({ target, signal, one, empty, unauthorized }) {
    const def = /^google-(?:ai-)?ultra$/i.test(target.providerId) ? "Google AI Ultra" : "Google AI";
    const cred = parseGoogleCredential(target);
    if (!cred || cred.accessToken.startsWith("AIza"))
      return { ...unauthorized(cred ? "Google OAuth token required" : "No OAuth token"), displayName: def };
    const { accessToken: tok, projectId: pid } = cred;
    const u = [target.baseUrl, target.credentials?.baseUrl, target.model?.baseUrl].find(isCloudCodeAssistUrl);
    const url = urlOrigin(u) ?? "https://cloudcode-pa.googleapis.com", ag = /antigravity/i.test(target.providerId);
    const md = { ideType: ag ? "ANTIGRAVITY" : "GEMINI_CLI", pluginType: "GEMINI" };
    const headers = bearerHeaders(tok, { "Content-Type": "application/json",
      "Client-Metadata": JSON.stringify(md), "User-Agent": ag ? "antigravity/1.15.8" : "GeminiCLI/0.26.0" });
    const post = (ep: string, b: unknown) =>
      fetchJson<Rec>(`${url}/v1internal:${ep}`, { method: "POST", headers, body: JSON.stringify(b) }, signal);
    const key = `${url}|${createHash("sha256").update(tok).digest("base64url").slice(0, 16)}|${pid ?? ""}`;
    let meta = [metaCache.get(key)].find((h) => h && Date.now() - h.at < 300_000);
    const load = async () => {
      const r = await post("loadCodeAssist", { metadata: md, ...(pid && { cloudaicompanionProject: pid }) });
      const plan = detectGooglePlanTier(r);
      meta = { plan, projectId: plan?.projectId ?? getProj(r?.cloudaicompanionProject) ?? pid, at: Date.now() };
      if (!metaCache.has(key) && metaCache.size >= 16) metaCache.delete(metaCache.keys().next().value!);
      metaCache.set(key, meta);
    };
    const q = (p?: string) => post("retrieveUserQuota", p ? { project: p } : {});
    try {
      const quota = meta ? await q(meta.projectId)
        : !pid ? await load().then(() => q(meta?.projectId))
        : (await Promise.all([q(pid), load().catch((e) => { if (signal.aborted || isAuthErr(e)) throw e; })]))[0];
      const plan = meta?.plan, cr = plan?.credits, name = plan?.name ?? def, pfx = plan?.shortPrefix ?? "Gemini";
      const windows = parseGoogleQuotaBuckets(quota, { activeModelId: target.model?.id, prefix: pfx });
      const metrics = compact<Metric>([plan && statusM("google-plan", "Plan", plan.name),
        cr && statusM("google-ai-credits", "AI Credits", fmtNum(cr.amount)), ...windows]);
      return { ...(metrics.length ? one(metrics, summarizeGoogleQuota(windows, plan, cr),
        name, meta?.projectId ?? pid ?? "google-ai") : empty()), displayName: name };
    } catch (e) {
      if (signal.aborted || !isAuthErr(e)) throw e;
      const msg = e.status === 403 && /ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient auth\w* scopes/i.test(e.body)
        ? "HTTP 403: insufficient OAuth scope for quota" : `HTTP ${e.status}`;
      return { ...unauthorized(msg), displayName: meta?.plan?.name ?? def };
    }
  },
});
