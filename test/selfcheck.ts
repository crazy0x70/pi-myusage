import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import usagePlus from "../index.ts";
import { geminiAdapter } from "../src/adapters/gemini.ts";
import { glmWindowLabel, resetIso } from "../src/adapters/glm.ts";
import * as GU from "../src/adapters/google-ultra.ts";
import { resolveRemaining } from "../src/adapters/minimax.ts";
import { fireworksAdapter } from "../src/adapters/providers.ts";
import * as Auth from "../src/auth.ts";
import * as CF from "../src/codex-fast.ts";
import * as Fmt from "../src/format.ts";
import { safeError, urlOnDomain } from "../src/http.ts";
import { adapterFor, adapters, withCredentials } from "../src/match.ts";
import * as Tel from "../src/telemetry.ts";
import type { ProviderTarget, UsageAdapter } from "../src/types.ts";

let seed = 0x51a7e123;
const rand = () => {
  seed = (seed + 0x6d2b79f5) >>> 0; const t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  return (((t ^ ((t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t) >>> 14) >>> 0) / 4294967296);
};
const rint = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
const pick = <T>(xs: readonly T[]) => xs[rint(0, xs.length - 1)];
const rstr = (n: number, a = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789") =>
  Array.from({ length: n }, () => a[rint(0, a.length - 1)]).join("");
const BAD = /\bNaN\b|\bInfinity\b|用量摘要|Session \(|Ultra Quota/, rA = "assistant";
const r2 = (n: number) => Math.round(n * 100) / 100;
const mkM = (p: string, id: string, baseUrl: string, api = "openai-responses") =>
  ({ provider: p, id, baseUrl, api }) as unknown as Model<Api>;
const jRes = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const runA = (a: UsageAdapter, target: ProviderTarget, signal = new AbortController().signal) =>
  a.fetch({ target, signal, force: true });
const mkReg = (fn: (m: Model<Api>) => Promise<unknown>, prov?: () => Promise<unknown>, oa = false) =>
  ({ modelRegistry: { isUsingOAuth: () => oa, getApiKeyAndHeaders: fn,
    getProviderAuth: prov ?? (async () => undefined) } }) as unknown as ExtensionContext;
const mockFetch = async (
  fn: (u: string, i?: RequestInit) => Response | Promise<Response>, run: () => Promise<void>,
) => {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (u: string | URL | Request, i?: RequestInit) =>
    fn(typeof u === "string" ? u : u instanceof URL ? u.toString() : u.url, i)) as typeof fetch;
  try { await run(); } finally { globalThis.fetch = orig; }
};
const tempDir = async (run: (d: string) => Promise<void>) => {
  const prev = process.env.PI_CODING_AGENT_DIR, d = mkdtempSync(join(tmpdir(), "pi-myusage-t-"));
  process.env.PI_CODING_AGENT_DIR = d;
  try { await run(d); } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prev;
    rmSync(d, { recursive: true, force: true });
  }
};

// A. Property Tests P1-P10 (200-300 randomized trials each)
for (let i = 0; i < 200; i++) { // P1: Fireworks multi-currency/series conservation
  const items = Array.from({ length: rint(1, 6) }, () => ({
    series: pick(["SERVERLESS", "DEDICATED_DEPLOYMENT", "TRAINING", "OTHER"]),
    totalCost: { currencyCode: pick(["USD", "EUR", "CNY", "GBP"]), units: rint(0, 50), nanos: rint(0, 99) * 1e7 },
  }));
  const exp = new Map<string, number>(), accts = { accounts: [{ name: "accounts/f" }] };
  for (const { totalCost: c } of items)
    exp.set(c.currencyCode, r2((exp.get(c.currencyCode) ?? 0) + r2(c.units + c.nanos / 1e9)));
  await mockFetch((u) => jRes(u.endsWith("/accounts") ? accts : { lineItems: items }), async () => {
    const ms = (await runA(fireworksAdapter,
      { providerId: "fireworks", credentials: { apiKey: "k", source: "model" } })).accounts[0].metrics;
    assert.equal(ms.length, exp.size);
    for (const [c, tot] of exp) assert.ok(ms.some((m) =>
      m.id === `fireworks-${c.toLowerCase()}` && m.kind === "status" && m.value === Fmt.formatMoney(tot, c)));
  });
}
const extremes = [0, -5, Number.MIN_VALUE, 1, 1e16, 1e308, Number.MAX_VALUE, NaN, Infinity, -Infinity];
const MODES = [false, "fast", "ultrafast"] as const, MIDS = ["gpt-5.5", "gpt-5.6-sol", "o4-mini", "c-4"];
const APIS = ["openai-codex-responses", "openai-responses", "anthropic-messages"];
const BURLS = ["https://chatgpt.com/backend-api/codex", "https://relay.example/v1"];
for (let i = 0; i < 250; i++) { // P2, P3, P4(!/$), P6(MiniMax), P7(Tel), P8(Cache), P9(Fast), P10(Fmt)
  const h: Record<string, string> = { "User-Agent": `U/${rstr(4)}` }; if (i % 3 === 0) h.Authorization = "Bearer";
  const p1 = `p2a-${i}`, p2 = `p2b-${i}`, key = `sk-${rstr(14)}`, gH = async () => ({ ok: true, headers: h });
  assert.ok(!Auth.hasAuthCredentials({ headers: h, source: "model" }) // P2
    && !(await Auth.resolveCredentials(mkReg(gH), { providerId: p1, model: mkM(p1, "m", "https://a.co") }))
    && (await Auth.resolveCredentials(mkReg(gH, async () => ({ auth: { apiKey: key }, source: "ENV" })),
      { providerId: p2, model: mkM(p2, "m", "https://a.co") }))?.apiKey === key);
  const sec = pick([`ya29.${rstr(10)}.${rstr(10)}`, `eyJ${rstr(10)}.eyJ${rstr(10)}.${rstr(8)}`, `sk-${rstr(16)}`,
    `AIza${rstr(16)}`, `ghu_${rstr(16)}`, `xai-${rstr(16)}`, `${rstr(16, "0123456789abcdef")}.${rstr(16)}`,
    rstr(28)]);
  const sh = rstr(8), out = safeError(new Error( // P3
    `${"x".repeat(rint(0, 70))} Bearer ${sh} Basic ${sh} ?api_key=${sh}&x=1 ${sec} ${"y".repeat(rint(0, 260))}`));
  assert.ok(out.length <= 300 && !out.includes(sec) && !out.includes(`Bearer ${sh}`) && !out.includes(sh));
  const tok = `ya29.${rstr(10)}`, prj = `p-${rstr(5)}`; // P4
  assert.ok(!Auth.extractStoredCredential({ type: "api_key", key: `!op ${rstr(4)}` })
    && !Auth.extractStoredCredential({ type: "api_key", key: `$ENV_${rstr(4)}` }));
  assert.deepEqual(Auth.extractStoredCredential({ type: "oauth", access: tok, projectId: prj }),
    { isOAuth: true, credentials: { apiKey: tok, projectId: prj, source: "stored" } });
  const tot = rint(10, 500), rem = rint(0, tot), pct = (rem / tot) * 100, bad = pct > 50 ? 0 : 100; // P6
  assert.ok(resolveRemaining(rem, tot, pct) === rem && resolveRemaining(tot - rem, tot, pct) === rem
    && resolveRemaining(tot + rint(1, 50), tot, pct) === undefined);
  if (Math.min(Math.abs(pct - bad), Math.abs(100 - pct - bad)) > 2)
    assert.equal(resolveRemaining(rem, tot, bad), undefined);
  let now = 1_000; const dec = rint(150, 5_000), base = rint(1, 10), ot = rint(20, 400); // P7
  const tr = new Tel.TurnTelemetryTracker({ now: () => now, liveThrottleMs: 100 });
  tr.onRequestStart(); now += rint(50, 30_000);
  tr.onMessageStart({ role: rA, api: "anthropic-messages", usage: { output: base } });
  assert.equal(tr.onMessageUpdate({ role: rA, usage: { output: base } }, { type: "text_delta" }), undefined);
  now += dec;
  const e = tr.onMessageEnd({ role: rA, usage: { input: 100, output: ot, cacheRead: 300, cacheWrite: 0 } });
  assert.ok(e?.timingSource === "decode" && Math.abs((e.tokensPerSecond ?? 0) - ot / (dec / 1000)) < 1e-6
    && !Tel.calculateTokensPerSecond(ot, Tel.MIN_ELAPSED_MS - 1) && !Tel.calculateTokensPerSecond(0, 1000));
  const pn = () => (i < 100 ? pick(extremes) : rint(0, 10_000)); // P8
  const st = Tel.computeCacheStats(
    { input: pn(), output: rint(0, 500), cacheRead: pn(), cacheWrite: pn(), totalTokens: pn() },
    { api: pick(["anthropic-messages", "bedrock-converse-stream", "openai-responses"]) });
  if (st) assert.ok(Number.isFinite(st.hitRate) && st.hitRate >= 0 && st.hitRate <= 1
    && st.totalPrompt === st.uncachedInput + st.cacheRead + st.cacheWrite);
  const mode = pick(MODES), mid = pick(MIDS), api = pick(APIS), bUrl = pick(BURLS); // P9
  const cg = bUrl.includes("chatgpt"), m = mkM(cg ? "openai-codex" : "relay", mid, bUrl, api);
  const orig = { model: mid, n: i }, snap = JSON.stringify(orig), tier = CF.tierForMode(mode);
  const rw = CF.rewriteServiceTierPayload(orig, m, mode) as { service_tier?: string } | undefined;
  const msg = { role: rA, usage: { cost: { input: 2, output: 4, cacheRead: 1, cacheWrite: 0, total: 7 } } };
  const c = CF.correctCodexFastMessage(msg, m, tier)?.message as { usage: { cost: Record<string, number> } };
  assert.ok(JSON.stringify(orig) === snap && msg.usage.cost.total === 7
    && c?.usage.cost.total === (mode === "fast" && cg ? 7 * CF.codexFastCostMultiplier(mid) : undefined)
    && rw?.service_tier === (mid.startsWith("gpt-") && api.startsWith("openai") ? tier : undefined));
  const pfx = pick(["GLM", "Ultra", "Codex", ""]), sp = " ".repeat(rint(0, 2)), amt = rint(0, 10_000) / 100; // P10
  const qw = (id: string, label: string, resetAt?: string) =>
    ({ kind: "quota-window" as const, id, label, remainingFraction: rand(), resetAt });
  const ws = Fmt.windowsSummary([
    qw("a", `${sp}${pfx} 5h${sp}`, new Date(Date.now() + rint(-60_000, 4e8)).toISOString()),
    qw("b", `${sp}${pfx}${rand() < 0.5 ? " 7d" : ""}${sp}`),
  ])!;
  assert.ok(ws.length > 0 && !BAD.test(ws) && ws.split(" · ").every((p) => /\d+%/.test(p))
    && Fmt.formatMoney(amt, "CNY").startsWith("¥") && Fmt.formatMoney(amt, "RMB").startsWith("¥")
    && Fmt.formatMoney(amt, "USD").startsWith("$") && Fmt.formatMoney(amt, "EUR").startsWith("EUR "));
}
{ // P3 benign prose, P4 OAuth/static + getAgentDir, P5 O(1) adapterFor, P6 Google/GLM, P8 Bedrock
  const prose = "disk-usage task-123 at https://cloudcode-pa.googleapis.com";
  assert.equal(safeError(new Error(prose)), prose);
  let oc = 0, sc = 0;
  const oCtx = mkReg(async () => ({ ok: true, headers: { Authorization: `Bearer ya29.t.${++oc}` },
    env: { GOOGLE_CLOUD_PROJECT: "p-e" } }), undefined, true);
  const oT = { providerId: "p4-o", model: mkM("p4-o", "g", "https://generativelanguage.googleapis.com") };
  const sCtx = mkReg(async () => ({ ok: true, apiKey: `sk-${++sc}` }));
  const sT = { providerId: "p4-s", model: mkM("p4-s", "m", "https://e.co") };
  assert.ok((await Auth.resolveCredentials(oCtx, oT))?.apiKey === "ya29.t.1"
    && (await Auth.resolveCredentials(oCtx, oT))?.apiKey === "ya29.t.2"
    && (await withCredentials(oCtx, oT)).credentials?.projectId === "p-e"
    && (await Auth.resolveCredentials(sCtx, sT))?.apiKey === "sk-1"
    && (await Auth.resolveCredentials(sCtx, sT))?.apiKey === "sk-1" && sc === 1);
  await tempDir(async (d) => {
    assert.equal(Auth.getAgentDir(), d); process.env.PI_CODING_AGENT_DIR = "~/sub";
    assert.equal(Auth.getAgentDir(), join(homedir(), "sub"));
  });
  const pids = [...adapters.flatMap((a) => a.ids ?? []), "glm-x", "my-cliproxy", "GLM-4", "CLIPROXY", "unknown"];
  const urls = [undefined, "", "bad", ...adapters.flatMap((a) => (a.domains ?? []).map((d) => `https://${d}/v1`)),
    "https://cloudcode-pa.googleapis.com", "http://cloudcode-pa.googleapis.com", "https://evil-bigmodel.cn",
    "https://bigmodel.cn.evil.com", "http://api.deepseek.com", "http://localhost:8317", "https://foo.localhost"];
  for (let i = 0; i < 300; i++) {
    const t: ProviderTarget = { providerId: pick(pids), baseUrl: pick(urls) };
    assert.equal(adapterFor(t)?.id, adapters.find((a) => a.canHandle(t))?.id);
  }
  const in3h = new Date(Date.now() + 3 * 3_600_000 - 30_000).toISOString();
  const plan = GU.detectGooglePlanTier({ cloudaicompanionProject: "p", paidTier: { id: "g1-ultra-tier" } });
  const pb = (b: Record<string, unknown>) => GU.parseGoogleQuotaBuckets({ buckets: [b] }, { prefix: "Ultra" });
  const u1 = { input: 1000, output: 100, cacheRead: 750, cacheWrite: 0, totalTokens: 1100 };
  assert.ok(!urlOnDomain("https://evil-bigmodel.cn", "bigmodel.cn")
    && urlOnDomain("http://localhost:8317", "localhost", true)
    && !urlOnDomain("http://api.deepseek.com", "api.deepseek.com")
    && GU.summarizeGoogleQuota(pb({ remainingFraction: 0.85, resetTime: in3h }), plan) === "Ultra 85% (3h)"
    && pb({ modelId: "gemini-3-pro", resetTime: in3h })[0].remainingFraction === 0
    && glmWindowLabel(3, 5).label === "5h" && resetIso(1_700_000_000) === new Date(1.7e12).toISOString()
    && resetIso(Number.MAX_SAFE_INTEGER) === undefined && Tel.computeCacheStats(u1)?.hitRate === 0.75
    && Tel.computeCacheStats({ ...u1, cacheRead: 500 }, { api: "bedrock-converse-stream" })?.totalPrompt === 1500);
  assert.deepEqual(GU.parseGoogleCredential('{"token":"ya29.j","projectId":"p1"}'),
    { accessToken: "ya29.j", projectId: "p1", isOAuth: true });
}

// B. End-to-End Behavioral Checks
await tempDir(async (dir) => {
  const h = new Map<string, (e: unknown, c: ExtensionContext) => unknown>();
  const cmds = new Map<string, (a: string, c: ExtensionCommandContext) => Promise<void>>();
  usagePlus({ on: (ev: string, fn: (e: unknown, c: ExtensionContext) => unknown) => (h.set(ev, fn), () => {}),
    registerCommand: (n: string, o: { handler: (a: string, c: ExtensionCommandContext) => Promise<void> }) =>
      cmds.set(n, o.handler) } as unknown as ExtensionAPI);
  let dsN = 0; const st: Array<string | undefined> = [], notes: string[] = [];
  const dsM = mkM("deepseek", "deepseek-chat", "https://api.deepseek.com");
  const cxM = mkM("openai-codex", "gpt-5.5", "https://chatgpt.com/backend-api/codex", "openai-codex-responses");
  const ghM = mkM("github-copilot", "gpt-4o", "https://api.githubcopilot.com");
  const mkC = (model: Model<Api>) => ({ model, sessionManager: { getSessionId: () => "e2e" },
    ui: { setStatus: (_k: string, t?: string) => st.push(t), notify: (m: string) => notes.push(m) },
    modelRegistry: { getProvider: () => undefined, getAll: () => [dsM, ghM], isUsingOAuth: () => false,
      getApiKeyAndHeaders: async (m: Model<Api>) => m.provider === "deepseek"
        ? { ok: true, apiKey: "sk-ds-e2e" } : { ok: true, headers: { "User-Agent": "GitHubCopilotChat/0.35.0" } },
      getProviderAuth: async () => undefined } }) as unknown as ExtensionCommandContext;
  await mockFetch((u) => u.includes("deepseek")
    ? (dsN++, jRes({ balance_infos: [{ currency: "CNY", total_balance: "12.50" }] }))
    : jRes({ rate_limit: { primary_window: { used_percent: 20 } } }), async () => {
    const ctx = mkC(dsM), cxCtx = mkC(cxM), reqH = h.get("before_provider_request")!;
    const up = (o: number, d: string) => h.get("message_update")!({ message: { role: rA, usage: { output: o } },
      assistantMessageEvent: { type: "text_delta", delta: d } }, ctx);
    await h.get("session_start")!({}, ctx); assert.ok(st[0] === undefined && st.at(-1) === "¥12.50 · DeepSeek");
    reqH({ payload: {} }, ctx);
    h.get("message_start")!({ message: { role: rA, usage: { output: 0 } } }, ctx);
    up(1, "a"); await new Promise((r) => setTimeout(r, 110)); up(20, "b");
    assert.ok(st.at(-1)?.startsWith("¥12.50 · DeepSeek · ") && st.at(-1)?.includes("token/s"));
    await h.get("message_end")!({ message: { role: rA, provider: "deepseek", model: "deepseek-chat",
      usage: { input: 200, output: 100, cacheRead: 800, cacheWrite: 0, totalTokens: 1100 } } }, ctx);
    assert.ok(st.at(-1)?.endsWith("token/s · cache 80%"));
    await cmds.get("usage")!("", ctx);
    assert.ok(dsN === 1 && !notes.at(-1)!.includes("GitHub Copilot") && !BAD.test(notes.at(-1)!));
    await cmds.get("usage")!("refresh", ctx); assert.equal(dsN, 2);
    await h.get("model_select")!({}, cxCtx); await cmds.get("fast")!("", cxCtx);
    const rw = reqH({ payload: { model: "gpt-5.5" } }, cxCtx) as { service_tier?: string };
    assert.ok(JSON.parse(readFileSync(join(dir, "pi-myusage.json"), "utf8")).codexFastMode === "fast"
      && rw.service_tier === "priority");
    await cmds.get("ultrafast")!("", cxCtx); await cmds.get("ultrafast")!("", cxCtx);
    await h.get("session_shutdown")!({}, cxCtx); assert.equal(st.at(-1), undefined);
  });
});
{ // Google Ultra parallel/cached :loadCodeAssist + 403 scope + Gemini OAuth vs AIza
  GU.clearGoogleMetaCache(); let loads = 0, cur = 0, peak = 0;
  await mockFetch(async (u) => {
    if (!u.endsWith(":loadCodeAssist") && !u.endsWith(":retrieveUserQuota")) return jRes({ models: [{}, {}] });
    cur++; peak = Math.max(peak, cur); await new Promise((r) => setTimeout(r, 10)); cur--;
    return u.endsWith(":loadCodeAssist")
      ? (loads++, jRes({ cloudaicompanionProject: "p1", paidTier: { id: "g1-ultra-tier" } }))
      : jRes({ buckets: [{ modelId: "gemini-2.5-pro", remainingFraction: 0.9 }] });
  }, async () => {
    const cred = { apiKey: "ya29.e2e", projectId: "p1", source: "model" as const };
    const gOa = await runA(geminiAdapter, { providerId: "google", credentials: cred });
    assert.ok(gOa.adapterId === "google-ultra" && peak === 2 && loads === 1
      && (await runA(GU.googleUltraAdapter, { providerId: "google-ai-ultra", credentials: cred })).state === "ok"
      && loads === 1 && (await runA(geminiAdapter, { providerId: "google",
        credentials: { apiKey: "AIzaKey1", source: "model" } })).summary === "Gemini key ok · 2 models");
  });
  const err403 = () => jRes({ error: { message: "ACCESS_TOKEN_SCOPE_INSUFFICIENT ya29.sec.1" } }, 403);
  await mockFetch(err403, async () => {
    GU.clearGoogleMetaCache();
    const s = await runA(GU.googleUltraAdapter,
      { providerId: "google-ai-ultra", credentials: { apiKey: "ya29.sec.1", source: "model" } });
    const e = s.error ?? "";
    assert.ok(s.state === "unauthorized" && e.includes("insufficient OAuth scope") && !e.includes("ya29"));
  });
}

// C. Universal 18-Adapter Safety Fuzzer & >100x Benchmark
assert.equal(adapters.length, 18);
const secF = "sk-fuzz-secret-999888777", oaF = "ya29.fuzz.secret.111";
const hostiles: Array<() => Response> = [
  () => new Response(`401 ${secF}`, { status: 401 }), () => new Response(`403 ${oaF}`, { status: 403 }),
  () => jRes({ code: "resource_exhausted", message: oaF }, 429),
  () => new Response(`500 ${secF}`, { status: 500 }), () => new Response(`<html>${oaF}</html>`, { status: 200 }),
  () => jRes({ success: true, base_resp: { status_code: 0 }, data: { limits: "bad", balance: "NaN" },
    balance_infos: [{ currency: "USD", total_balance: "Infinity" }], accounts: 42, lineItems: "bad",
    features: 123, buckets: [{ remainingFraction: 99 }, { remainingFraction: -5 }],
    rate_limit: { primary_window: { used_percent: -50 } },
    model_remains: [{ current_interval_total_count: -1, end_time: Number.MAX_SAFE_INTEGER }] }),
  () => jRes({ success: true, accounts: [{ name: "accounts/f" }],
    lineItems: [{ series: "SERVERLESS", totalCost: { currencyCode: "USD", units: 1e307, nanos: 0 } }],
    data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 10, nextResetTime: 1e20 }] } }),
];
for (const a of adapters) {
  const ac = new AbortController(); ac.abort(); let n = 0;
  const pid = a.ids?.[0] ?? a.id, apiKey = a.id.includes("google") ? oaF : secF;
  const t0: ProviderTarget = { providerId: pid, credentials: { apiKey, source: "model" } };
  await mockFetch(() => (n++, jRes({})), async () => {
    assert.ok((await runA(a, t0, ac.signal)).state === "unavailable" && n === 0);
  });
  for (const mkRes of hostiles) await mockFetch((url, init) => {
    assert.ok(!url.includes("attacker.invalid") && url.startsWith("https://") && init?.redirect === "error");
    return mkRes();
  }, async () => {
    const s = await runA(a, { ...t0, baseUrl: "http://attacker.invalid/v1" });
    for (const ac2 of s.accounts) for (const m of ac2.metrics)
      assert.ok(m.kind === "quota-window"
        ? Number.isFinite(m.remainingFraction) && m.remainingFraction >= 0 && m.remainingFraction <= 1
        : m.kind === "balance" ? Number.isFinite(m.amount)
        : m.kind !== "usage-limit" || (Number.isFinite(m.used) && Number.isFinite(m.limit)));
    const txt = `${Fmt.compactStatus(s) ?? ""}\n${Fmt.detailLines(s).join("\n")}\n${s.error ?? ""}`;
    assert.ok(!txt.includes(secF) && !txt.includes(oaF) && !BAD.test(txt), `${a.id} unsafe output`);
  });
}

const bench = (n: number, fn: () => void) => { const t0 = performance.now();
  for (let i = 0; i < n; i++) fn(); return Math.max(0.01, performance.now() - t0); };
const bT: ProviderTarget = { providerId: "unknown-relay", baseUrl: "https://api.cline.bot/v1" };
const doms = adapters.flatMap((a) => a.domains ?? []); adapterFor(bT);
const tMatchF = bench(200_000, () => { adapterFor(bT); });
const tMatchB = bench(2_000, () => { for (const d of doms) {
  const u = new URL(bT.baseUrl!), r = new URL(`https://${d}`);
  if (u.hostname === r.hostname || u.hostname.endsWith(`.${r.hostname}`)) break;
} }) * 100;
let clk = 0; const trF = new Tel.TurnTelemetryTracker({ now: () => (++clk, 1000) });
const dEv = { type: "text_delta" as const, delta: "x" }, bU = { role: rA, usage: { output: 5 } };
trF.onRequestStart(); trF.onMessageStart(bU); trF.onMessageUpdate(bU, dEv);
const c0 = clk, tSseF = bench(500_000, () => { trF.onMessageUpdate(bU, dEv); }); assert.equal(clk - c0, 0);
const tSseB = bench(50_000, () => {
  Tel.computeCacheStats({ input: 200, output: 5, cacheRead: 800, cacheWrite: 0, totalTokens: 1005 });
  Tel.calculateTokensPerSecond(5, Date.now() - 900);
}) * 10;
const bMsg = { role: rA, usage: { input: 200, output: 50, cacheRead: 800, cacheWrite: 0, totalTokens: 1050,
  cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0, total: 3.5 } } };
const bMod = mkM("openai-codex", "gpt-5.5", "https://chatgpt.com/backend-api/codex");
const tCostF = bench(100_000, () => { CF.correctCodexFastMessage(bMsg, bMod, "priority"); });
const tCostB = bench(50_000, () => { structuredClone(bMsg.usage); }) * 2;
let tAuthF = 0, tAuthB = 0;
await tempDir(async (dir) => {
  const f = join(dir, "auth.json");
  const ents = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`p-${i}`, { key: `sk-${rstr(32)}` }]));
  writeFileSync(f, JSON.stringify({ ...ents, "openai-codex": { accountId: "a1" } }));
  const c = {} as ExtensionContext; await Auth.codexAccountId(c, undefined);
  const t0 = performance.now(); for (let i = 0; i < 5_000; i++) await Auth.codexAccountId(c, undefined);
  tAuthF = Math.max(0.01, performance.now() - t0);
  tAuthB = bench(5_000, () => { JSON.parse(readFileSync(f, "utf8")); });
});
const fmt = (n: number, f: number, b: number) =>
  `${Math.round((n / f) * 1000).toLocaleString("en-US")} ops/s (${(b / f).toFixed(1)}x)`;
assert.ok(tMatchB / tMatchF > 100, `expected >100x match speedup, got ${(tMatchB / tMatchF).toFixed(1)}x`);
console.log(`bench match=${fmt(200_000, tMatchF, tMatchB)} sse=${fmt(500_000, tSseF, tSseB)} `
  + `cost=${fmt(100_000, tCostF, tCostB)} auth=${fmt(5_000, tAuthF, tAuthB)}`);
console.log("selfcheck: all property tests (P1-P10), E2E checks, 18-adapter fuzzer & benchmarks passed");
