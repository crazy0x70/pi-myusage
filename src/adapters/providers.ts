import { formatMoney, shortReset, windowsOf, windowsSummary } from "../format.ts";
import { fetchJson, HttpError, safeError, urlOnDomain, urlOrigin } from "../http.ts";
import { balanceM, bearerHeaders, compact, defineAdapter, finite, fracWindow, isoDate, isRec } from "../types.ts";
import { limitM, nonNegNum, statusM, usedWindow, type Metric, type UsageAccount } from "../types.ts";

type Raw = Record<string, any>;
const arr = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter(isRec) : []);
const rec = (v: unknown): Raw | undefined => (isRec(v) ? v : undefined);
const txt = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const isAuth = (e: unknown): e is HttpError => e instanceof HttpError && (e.status === 401 || e.status === 403);
const isLocal = (u?: string) => urlOnDomain(u, "localhost", true) || urlOnDomain(u, "127.0.0.1", true);
const r2 = (n: number) => Math.round(n * 100) / 100;
const dayIso = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();
const cents = (w: unknown) => (isRec(w) && finite(w.val) !== undefined ? finite(w.val)! / 100 : undefined);
const winSum = (ms: readonly Metric[]) => windowsSummary(windowsOf(ms));

function balanceAccounts(raw: unknown, prefix: string, label: string, unavailable = false) {
  const accounts: UsageAccount[] = compact(arr(raw).map((info, i) => {
    const amt = finite(info.total_balance), cur = txt(info.currency) ?? "CNY";
    const det = info.granted_balance !== undefined || info.topped_up_balance !== undefined
      ? `granted ${info.granted_balance ?? "0"} · topped up ${info.topped_up_balance ?? "0"}` : undefined;
    const metrics = compact([amt !== undefined && balanceM("total", "Balance", amt, cur, det),
      unavailable && statusM("availability", "Status", "insufficient balance")]);
    if (!metrics.length) return undefined;
    return { id: `${prefix}-${txt(info.currency) ?? i}`, label: `Account (${cur})`, metrics };
  }));
  const f = accounts[0]?.metrics[0];
  return { accounts,
    summary: f?.kind === "balance" ? `${formatMoney(f.amount, f.currency)} · ${label}` : undefined };
}
function codexWin(w: unknown, id: string, fb: string) {
  if (!isRec(w)) return undefined;
  const s = nonNegNum(w.limit_window_seconds);
  const lbl = s === 18_000 ? "Codex 5h" : s === 604_800 ? "Codex 7d"
    : s && s % 86_400 === 0 ? `Codex ${s / 86_400}d` : s && s % 3_600 === 0 ? `Codex ${s / 3_600}h` : fb;
  const at = nonNegNum(w.reset_at), after = nonNegNum(w.reset_after_seconds);
  return usedWindow(id, lbl, w.used_percent,
    at ? isoDate(at) : after ? isoDate(Date.now() + after * 1000) : undefined);
}
export const openaiCodexAdapter = defineAdapter({
  id: "openai-codex", label: "OpenAI Codex", ids: ["openai-codex"], domains: ["chatgpt.com"],
  async run({ target, get, one, empty }) {
    const aid = target.credentials?.accountId;
    const hdrs = { "User-Agent": "pi-myusage", ...(aid ? { "chatgpt-account-id": aid } : {}) };
    const p = await get<Raw>("https://chatgpt.com/backend-api/wham/usage", hdrs);
    const ms = compact([
      codexWin(p.rate_limit?.primary_window, "primary", "Codex 5h"),
      codexWin(p.rate_limit?.secondary_window, "secondary", "Codex 7d"),
      p.credits?.has_credits === true && statusM("codex-credits", "Credits", txt(p.credits.balance) ?? "enabled"),
    ]);
    if (!ms.length) return empty();
    const cr = ms.find((m) => m.kind === "status");
    return one(ms, winSum(ms) ?? (cr?.kind === "status" ? `Codex · credits ${cr.value}` : undefined),
      "Codex", "openai-codex");
  },
});
const CLAUDE_HDRS = { "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20",
  "User-Agent": "claude-cli (external, cli)", "x-app": "cli" };
export const anthropicAdapter = defineAdapter({
  id: "anthropic", label: "Anthropic Claude", ids: ["anthropic", "claude"], domains: ["anthropic.com"],
  async run({ signal, get, one, empty }) {
    try {
      const d = await get<Raw>("https://api.anthropic.com/api/oauth/usage", CLAUDE_HDRS);
      const ms: Metric[] = compact(([
        ["5h", "5h", d.five_hour], ["7d", "7d", d.seven_day], ["7d-sonnet", "7d Sonnet", d.seven_day_sonnet],
        ["7d-opus", "7d Opus", d.seven_day_opus], ["7d-oauth", "7d OAuth", d.seven_day_oauth_apps],
      ] as const).map(([id, lbl, w]) =>
        isRec(w) ? usedWindow(`claude-${id}`, `Claude ${lbl}`, w.utilization, w.resets_at as string) : null));
      for (const [i, l] of arr(d.limits).entries()) {
        const k = (txt(l.kind) ?? "").toLowerCase();
        const mod = txt(l.scope?.model?.display_name) ?? txt(l.scope?.model?.id);
        const id = k === "session" ? "claude-session" : k === "weekly_all" ? "claude-7d"
          : `claude-weekly-${mod?.toLowerCase().replace(/[^a-z0-9]+/g, "-") || i}`;
        if (ms.some((m) => m.kind === "quota-window" && m.id === id)) continue;
        const lbl = k === "session" ? "Claude Session" : k === "weekly_all" ? "Claude 7d"
          : mod ? `Claude 7d ${mod}` : "Claude Weekly";
        ms.push(...compact([usedWindow(id, lbl, l.percent, l.resets_at as string)]));
      }
      if (isRec(d.extra_usage) && d.extra_usage.is_enabled) {
        const u = nonNegNum(d.extra_usage.used_credits), l = nonNegNum(d.extra_usage.monthly_limit);
        ms.push(...compact([usedWindow("claude-extra-monthly", "Claude Extra Monthly", d.extra_usage.utilization),
          u !== undefined && l !== undefined && limitM("claude-extra-credits", "Extra usage", u, l, "credits")]));
      }
      if (!ms.length) return empty();
      const q = windowsOf(ms), s = q.find((m) => m.id === "claude-5h" || m.id === "claude-session");
      const w = q.find((m) => m.id === "claude-7d")
        ?? q.find((m) => m.id.startsWith("claude-7d-") || m.id.startsWith("claude-weekly-"));
      return one(ms, windowsSummary(compact([s, w])), "Claude Subscription", "claude-subscription");
    } catch (err) {
      if (signal.aborted || !isAuth(err)) throw err;
      return one([statusM("claude-billing", "Billing", "API key (pay-as-you-go)")],
        "Claude API key · PAYG", "Claude API Account", "claude-api-key");
    }
  },
});
function kimiWin(id: string, label: string, d: unknown) {
  if (!isRec(d)) return undefined;
  const lim = finite(d.limit), rem = finite(d.remaining), used = finite(d.used);
  if (lim === undefined || lim <= 0) return undefined;
  const frac = rem !== undefined ? rem / lim : used !== undefined ? (lim - used) / lim : undefined;
  return frac !== undefined ? fracWindow(id, label, frac, d.resetTime as string) : undefined;
}
export const kimiAdapter = defineAdapter({
  id: "kimi", label: "Kimi / Moonshot",
  ids: ["kimi", "kimi-coding", "moonshotai", "moonshotai-cn", "moonshot"],
  domains: ["api.kimi.com", "moonshot.cn", "moonshot.ai"],
  async run({ target, apiKey, get, ok, one, empty }) {
    const pid = target.providerId.toLowerCase();
    const coding = urlOnDomain(target.baseUrl, "api.kimi.com")
      || pid.includes("coding") || apiKey.startsWith("eyJ");
    try {
      if (coding) {
        const p = await get<Raw>("https://api.kimi.com/coding/v1/usages");
        const w5 = arr(p.limits).find((l) => l.window?.duration === 300
          && l.window?.timeUnit === "TIME_UNIT_MINUTE")?.detail;
        const wins = compact([kimiWin("kimi-5h", "Kimi 5h", w5), kimiWin("kimi-weekly", "Kimi Weekly", p.usage)]);
        return wins.length ? one(wins, windowsSummary(wins), "Kimi Coding", "kimi-coding") : empty();
      }
      const cn = urlOnDomain(target.baseUrl, "moonshot.cn") || pid.endsWith("-cn");
      const p = await get<Raw>(`https://api.moonshot.${cn ? "cn" : "ai"}/v1/users/me/balance`);
      const res = balanceAccounts(p.balance_infos, "kimi", "Kimi");
      return res.accounts.length ? ok(res.accounts, res.summary) : empty();
    } catch (err) {
      if (err instanceof HttpError && err.status === 429) try {
        const d = JSON.parse(err.body) as Raw, dbg = arr(d.details)[0]?.debug;
        if (d.code === "resource_exhausted" || dbg?.reason === "REASON_QUOTA_EXCEEDED") {
          const msg = safeError(txt(dbg?.localizedMessage?.message) ?? txt(d.message) ?? "Quota exhausted");
          return empty(undefined, [{ id: "kimi-coding", label: "Kimi Coding",
            metrics: [statusM("kimi-quota", "Quota", msg)] }]);
        }
      } catch {}
      throw err;
    }
  },
});
export const openrouterAdapter = defineAdapter({
  id: "openrouter", label: "OpenRouter", ids: ["openrouter"], domains: ["openrouter.ai"],
  async run({ get, one, empty }) {
    const [keyRes, crRes] = await Promise.allSettled([
      get<Raw>("https://openrouter.ai/api/v1/key"), get<Raw>("https://openrouter.ai/api/v1/credits"),
    ]);
    if (keyRes.status === "rejected") throw keyRes.reason;
    const info = rec(keyRes.value?.data), usage = nonNegNum(info?.usage) ?? 0, limit = nonNegNum(info?.limit);
    const cr = crRes.status === "fulfilled" ? rec(crRes.value?.data) : undefined;
    const total = nonNegNum(cr?.total_credits), used = nonNegNum(cr?.total_usage);
    const bal = total !== undefined && used !== undefined ? Math.max(0, total - used) : undefined;
    const ms = compact([limit !== undefined && limitM("openrouter-usage", "Usage", usage, limit, "USD"),
      bal !== undefined && balanceM("openrouter-balance", "Balance", bal, "USD",
        `credits ${total} · used ${used!.toFixed(2)}`)]);
    if (!ms.length) return empty();
    const sum = limit !== undefined
      ? `$${usage.toFixed(2)}/$${limit % 1 === 0 ? limit : limit.toFixed(2)} · OpenRouter`
      : `${bal !== undefined ? formatMoney(bal, "USD") : `Used ${formatMoney(usage, "USD")}`} · OpenRouter`;
    return one(ms, sum, txt(info?.label) ? `OpenRouter (${txt(info?.label)})` : "OpenRouter",
      "openrouter-account");
  },
});
export const opencodeGoAdapter = defineAdapter({
  id: "opencode-go", label: "OpenCode Zen",
  ids: ["opencode-go", "opencode", "opencode-zen"], domains: ["opencode.ai"],
  async run({ get, one, empty }) {
    const { usage } = await get<Raw>("https://opencode.ai/zen/v1/usage");
    const parse = (id: string, lbl: string, w: unknown) =>
      !isRec(w) || (w.status && w.status !== "ok" && w.status !== "rate-limited")
        ? undefined : usedWindow(id, lbl, w.percent, w.resetsAt as string);
    const ms = compact([parse("opencode-go-rolling", "OpenCode 5h", usage?.rolling),
      parse("opencode-go-weekly", "OpenCode Weekly", usage?.weekly),
      parse("opencode-go-monthly", "OpenCode Monthly", usage?.monthly)]);
    if (!ms.length) return empty("No usage windows returned");
    const sum = windowsSummary(ms);
    return one(ms, sum ? `${sum} · Zen` : "Zen", "OpenCode Zen", "opencode-go-account");
  },
});
export const deepseekAdapter = defineAdapter({
  id: "deepseek", label: "DeepSeek", ids: ["deepseek"], domains: ["api.deepseek.com"],
  async run({ get, ok, empty }) {
    const p = await get<Raw>("https://api.deepseek.com/user/balance");
    const res = balanceAccounts(p.balance_infos, "deepseek", "DeepSeek", p.is_available === false);
    return res.accounts.length ? ok(res.accounts, res.summary) : empty();
  },
});
const XAI_HDRS = { "X-XAI-Token-Auth": "xai-grok-cli",
  "x-grok-client-version": "1.0.10", "x-grok-client-mode": "interactive" };
export const xaiAdapter = defineAdapter({
  id: "xai", label: "xAI Grok", ids: ["xai", "grok"], domains: ["x.ai", "grok.com"],
  async run({ signal, get, one, empty, unauthorized }) {
    let cErr: unknown;
    try {
      const user = await get<Raw>("https://cli-chat-proxy.grok.com/v1/user?include=subscription", XAI_HDRS);
      const uid = txt(user.userId), tier = txt(user.subscriptionTier);
      const { config: c } = await get<Raw>("https://cli-chat-proxy.grok.com/v1/billing?format=credits",
        uid ? { ...XAI_HDRS, "x-userid": uid } : XAI_HDRS);
      const rAt = isoDate(c?.currentPeriod?.end) ?? isoDate(c?.billingPeriodEnd);
      const pct = finite(c?.creditUsagePercent);
      const used = cents(c?.used), lim = cents(c?.monthlyLimit), odU = cents(c?.onDemandUsed);
      const odC = cents(c?.onDemandCap), pre = cents(c?.prepaidBalance);
      const ms = compact([
        pct !== undefined && pct >= 0 && pct <= 100 ? usedWindow("grok-allowance", "Included allowance", pct, rAt)
          : (used !== undefined || lim !== undefined) && limitM("grok-allowance", "Included allowance",
              used ?? 0, lim ?? 0, "USD", rAt ? `resets ${shortReset(rAt)}` : undefined),
        (odU !== undefined || odC !== undefined)
          && limitM("grok-on-demand", "On-demand usage", odU ?? 0, odC ?? 0, "USD"),
        pre !== undefined && balanceM("grok-prepaid", "Prepaid balance", pre, "USD"),
        tier && statusM("grok-plan", "Plan", tier),
      ]);
      if (!ms.length) return empty();
      const ex = pre !== undefined ? `Grok · ${formatMoney(pre, "USD")}` : tier ? `Grok · ${tier}` : undefined;
      return one(ms, winSum(ms) ?? ex, "Grok Account", uid ?? "xai-user");
    } catch (err) { if (signal.aborted) throw err; cErr = err; }
    try {
      const info = await get<Raw>("https://auth.x.ai/oauth2/userinfo");
      const label = txt(info.email) ?? txt(info.name) ?? "Grok Account", short = label.slice(0, 40);
      return one([statusM("grok-identity", "Account", short),
        statusM("grok-subscription", "Subscription", "Active")],
        `Grok · ${label === "Grok Account" ? "Active" : short}`, label, txt(info.sub) ?? "xai-user");
    } catch (err) {
      if (signal.aborted) throw err;
      const a = isAuth(err) ? err : isAuth(cErr) ? cErr : null;
      if (a) return unauthorized(`HTTP ${a.status}`);
      throw err;
    }
  },
});
export const vertexAdapter = defineAdapter({
  id: "google-vertex", label: "Google Vertex AI", requireKey: false,
  ids: ["vertex", "google-vertex", "vertex-ai"], domains: ["aiplatform.googleapis.com", "geminivertexai"],
  run: ({ one }) => one([statusM("vertex-billing", "Billing", "pay-as-you-go (GCP billing)")],
    "Vertex · PAYG", "Google Vertex AI", "vertex-billing"),
});
export const vercelGatewayAdapter = defineAdapter({
  id: "vercel-ai-gateway", label: "Vercel AI Gateway",
  ids: ["vercel-ai-gateway"], domains: ["vercel.sh", "ai-gateway.vercel.sh"],
  async run({ get, one, empty }) {
    const p = await get<Raw>("https://ai-gateway.vercel.sh/v1/credits");
    const bal = nonNegNum(p.balance), life = nonNegNum(p.total_used);
    if (bal === undefined && life === undefined) return empty("No credits data returned");
    const ms = compact([bal !== undefined && balanceM("vercel-credits", "Credits remaining", bal, "USD",
        life !== undefined ? `lifetime spend ${life.toFixed(2)}` : undefined),
      bal !== undefined && life !== undefined && bal + life > 0
        && limitM("vercel-lifetime", "Lifetime spend", life, bal + life, "USD", "lifetime credits issued")]);
    const sum = bal !== undefined ? `${formatMoney(bal, "USD")} left · Vercel AI Gateway`
      : `${formatMoney(life ?? 0, "USD")} used · Vercel AI Gateway`;
    return one(ms, sum, "Vercel AI Gateway", "vercel-gateway-account");
  },
});
export const cliproxyAdapter = defineAdapter({
  id: "cliproxyapi", label: "CLIProxyAPI", requireKey: false, allowHttpLocal: true,
  canHandle: (t) => t.providerId.toLowerCase().includes("cliproxy") && (!t.baseUrl || isLocal(t.baseUrl)),
  async run({ target, signal, one }) {
    const origin = isLocal(target.baseUrl) ? urlOrigin(target.baseUrl) : undefined;
    const fb = () => one([statusM("cliproxy-proxy", "Proxy", `configured ${origin ?? "local"}`)],
      "CLIProxy · local proxy", "CLIProxyAPI", "cliproxy-local");
    const mgmtKey = process.env.CLIPROXY_MANAGEMENT_KEY;
    if (!mgmtKey || !origin) return fb();
    let users: Raw[] = [];
    const opts = { headers: bearerHeaders(mgmtKey) };
    try { users = arr(await fetchJson(`${origin}/v0/management/api-users`, opts, signal)); }
    catch (err) { if (signal.aborted) throw err; }
    if (!users.length) return fb();
    const ms = users.slice(0, 5).map((u, i) => statusM(
      `cliproxy-${txt(u.name) ?? i}`, txt(u.name) ?? `user ${i + 1}`,
      `${finite(u.requests) ?? 0} requests`, txt(u.expires) ? `expires ${txt(u.expires)}` : undefined));
    return one(ms, `CLIProxy · ${users.length} api users`, "CLIProxyAPI", "cliproxy-local");
  },
});
export const githubCopilotAdapter = defineAdapter({
  id: "github-copilot", label: "GitHub Copilot", ids: ["github-copilot", "copilot"],
  async run({ get, one, empty }) {
    const p = await get<Raw>("https://api.github.com/copilot_internal/user",
      { Accept: "application/vnd.github+json" });
    const reset = isoDate(p.quota_reset_date_utc ?? p.quota_reset_date ?? p.limited_user_reset_date);
    const det = reset ? `resets ${shortReset(reset)}` : undefined;
    const prem = isRec(p.quota_snapshots?.premium_interactions) ? p.quota_snapshots.premium_interactions : null;
    const ms: Metric[] = [];
    if (prem?.unlimited === true) ms.push(statusM("copilot-premium", "Premium requests", "Unlimited"));
    else if (prem) {
      const lim = nonNegNum(prem.entitlement), rem = finite(prem.remaining ?? prem.quota_remaining);
      if (lim !== undefined && rem !== undefined) {
        const used = nonNegNum(prem.credits_used) ?? Math.max(0, lim - rem);
        const over = Math.max(nonNegNum(prem.overage_count) ?? 0, Math.max(0, -rem));
        const tb = prem.token_based_billing === true;
        ms.push(limitM(tb ? "copilot-credits" : "copilot-premium",
          tb ? "AI credits" : "Premium requests", used, lim, "requests", det));
        if (over > 0) ms.push(statusM("copilot-overage", "Additional usage", `${over}`));
      }
    } else {
      const rem = finite(p.limited_user_quotas?.chat), lim = nonNegNum(p.monthly_quotas?.chat);
      if (rem !== undefined && lim !== undefined)
        ms.push(limitM("copilot-chat", "Chat requests", Math.max(0, lim - rem), lim, "requests", det));
    }
    const plan = txt(p.copilot_plan) ?? txt(p.access_type_sku);
    const fs = Array.isArray(p.features) ? p.features.filter((f): f is string => typeof f === "string") : [];
    const feat = fs.length ? fs.slice(0, 4).join(", ") + (fs.length > 4 ? ", …" : "") : undefined;
    ms.push(...compact([plan && statusM("copilot-plan", "Plan", plan),
      feat && statusM("copilot-features", "Features", feat)]));
    return !ms.length || !plan ? empty()
      : one(ms, `Copilot · ${plan}`, txt(p.login) ?? "Copilot", txt(p.login) ?? "github-copilot");
  },
});
const FW_SERIES: Record<string, string> = { SERVERLESS: "Serverless",
  DEDICATED_DEPLOYMENT: "Dedicated", TRAINING: "Training" };
export const fireworksAdapter = defineAdapter({
  id: "fireworks", label: "Fireworks", ids: ["fireworks"], domains: ["fireworks.ai"],
  async run({ get, one, empty }) {
    const first = txt(arr((await get<Raw>("https://api.fireworks.ai/v1/accounts")).accounts)[0]?.name)
      ?.match(/^accounts\/([^/]+)$/)?.[1];
    if (!first) return empty("No accounts returned");
    const qs = `startTime=${dayIso(-29).slice(0, 10)}T00:00:00Z&endTime=${dayIso(1).slice(0, 10)}T00:00:00Z`;
    const summary = await get<Raw>(`https://api.fireworks.ai/v1/accounts/${first}/billing/summary?${qs}`);
    const totals = new Map<string, Map<string, number>>();
    for (const item of arr(summary.lineItems)) {
      const code = txt(item.totalCost?.currencyCode);
      const units = finite(item.totalCost?.units ?? 0), nanos = finite(item.totalCost?.nanos ?? 0);
      const amt = units !== undefined && nanos !== undefined ? r2(units + nanos / 1e9) : NaN;
      if (!code || !Number.isFinite(amt)) continue;
      const lbl = FW_SERIES[txt(item.series) ?? ""] ?? "Other";
      const byS = totals.get(code) ?? new Map<string, number>(), next = r2((byS.get(lbl) ?? 0) + amt);
      if (Number.isFinite(next)) { byS.set(lbl, next); totals.set(code, byS); }
    }
    const ms: Metric[] = []; let primary = "";
    for (const [cur, byS] of totals) {
      const sum = r2([...byS.values()].reduce((a, b) => a + b, 0)); if (!Number.isFinite(sum)) continue;
      const val = formatMoney(sum, cur); if (!primary) primary = val;
      const det = [...byS.entries()].map(([lbl, v]) => `${lbl} ${v.toFixed(2)}`).join(" · ");
      ms.push(statusM(`fireworks-${cur.toLowerCase()}`, "Spend (30d)", val, det || undefined));
    }
    return ms.length ? one(ms, `${primary} spend (30d) · Fireworks`, `Fireworks (${first})`, `fireworks-${first}`)
      : empty("No rated line items for the last 30 days");
  },
});
export const basetenAdapter = defineAdapter({
  id: "baseten", label: "Baseten", ids: ["baseten"], domains: ["baseten.co"],
  async run({ get, one, empty }) {
    const qs = `start_date=${dayIso(-30)}&end_date=${dayIso(0)}`;
    const u = (await get<Raw>(`https://api.baseten.co/v1/billing/usage_summary?${qs}`)).model_apis_usage;
    if (!isRec(u)) return empty("No Model APIs usage returned");
    const total = nonNegNum(u.total), cr = nonNegNum(u.credits_used), sub = nonNegNum(u.subtotal);
    if (total === undefined && cr === undefined && sub === undefined) return empty("No usage amounts returned");
    const det = cr !== undefined ? `net after ${cr.toFixed(2)} credits · gross ${total?.toFixed(2)}`
      : `gross ${total?.toFixed(2)}`;
    const m = total !== undefined && sub !== undefined
      ? limitM("baseten-model-apis", "Model APIs (30d)", sub, total, "USD", det)
      : cr !== undefined ? statusM("baseten-credits", "Credits used (30d)", formatMoney(cr, "USD"))
      : statusM("baseten-model-apis", "Model APIs (30d)", formatMoney(total ?? sub ?? 0, "USD"));
    return one([m], `${formatMoney(sub ?? total ?? 0, "USD")} spend (30d) · Baseten`,
      "Baseten (org)", "baseten-org");
  },
});
const CLINE_LABELS: Record<string, string> = {
  five_hour: "Cline 5h", weekly: "Cline Weekly", monthly: "Cline Monthly" };
export const clineAdapter = defineAdapter({
  id: "cline", label: "Cline", ids: ["cline"], domains: ["cline.bot"],
  async run({ get, one, empty }) {
    const api = async (path: string) => {
      const r = await get<Raw>(`https://api.cline.bot${path}`);
      if (txt(r.error)) throw new Error(r.error); return r.data;
    };
    const [me, plan, lim] = await Promise.allSettled(
      ["/api/v1/users/me", "/api/v1/users/me/plan", "/api/v1/users/me/plan/usage-limits"].map(api));
    if (me.status === "rejected") throw me.reason;
    if (plan.status === "rejected") throw plan.reason;
    const hasPlan = plan.value != null;
    if (hasPlan && lim.status === "rejected") throw lim.reason;
    const meV = rec(me.value), uid = meV && ["string", "number"].includes(typeof meV.id) ? meV.id : undefined;
    const bal = uid !== undefined ? rec(await api(`/api/v1/users/${uid}/balance`)) : undefined;
    const amt = bal && finite(bal.balance) !== undefined ? finite(bal.balance)! / 1e6 : undefined;
    const limV = hasPlan && lim.status === "fulfilled" ? rec(lim.value) : undefined;
    const ms: Metric[] = compact([
      ...(limV ? arr(limV.limits).map((l, i) => {
        const t = (txt(l.type) ?? "").toLowerCase();
        return usedWindow(`cline-${t || i}`, CLINE_LABELS[t] ?? `Cline ${txt(l.type) ?? "limit"}`,
          l.percentUsed, l.resetsAt as string);
      }) : []),
      amt !== undefined && balanceM("cline-balance", "Balance", amt, "USD"),
    ]);
    if (!ms.length) return empty(hasPlan ? "No usage or balance data" : "No ClinePass plan");
    return one(ms, winSum(ms) ?? `${formatMoney(amt ?? 0, "USD")} · Cline`, "Cline", "cline-account");
  },
});
