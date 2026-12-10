import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, hasAuthCredentials } from "./src/auth.ts";
import * as CF from "./src/codex-fast.ts";
import { compactStatus, detailLines } from "./src/format.ts";
import { safeError } from "./src/http.ts";
import { adapterFor, configuredTargets, currentTarget, withCredentials } from "./src/match.ts";
import { telemetryStatusChip, TurnTelemetryTracker } from "./src/telemetry.ts";
import { compact, snapshot, type ProviderTarget, type UsageAdapter, type UsageSnapshot } from "./src/types.ts";

const STATUS_ID = "pi-myusage", REFRESH_MS = 300_000;
const fastPath = () => join(getAgentDir(), "pi-myusage.json");
const loadFast = (): CF.FastMode => {
  try {
    const r = (JSON.parse(readFileSync(fastPath(), "utf8")) as { codexFastMode?: unknown }).codexFastMode;
    return r === true || r === "fast" ? "fast" : r === "ultrafast" ? "ultrafast" : false;
  } catch { return false; }
};
const saveFast = (mode: CF.FastMode) => {
  const p = fastPath(); mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, `${JSON.stringify({ codexFastMode: mode }, null, 2)}\n`);
};

export default function usagePlus(pi: ExtensionAPI) {
  let fastMode = loadFast(), lastCtx: ExtensionContext | undefined, lastPost = 0;
  let timer: ReturnType<typeof setInterval> | undefined, postTimer: ReturnType<typeof setTimeout> | undefined;
  const cache = new Map<string, { snapshot: UsageSnapshot; at: number }>();
  const inflight = new Map<string, Promise<UsageSnapshot | undefined>>();
  const pendingFast = new Map<string, { tier: string; model: Model<Api> }>();
  const live = new Set<AbortController>(), telemetry = new TurnTelemetryTracker();
  const mKey = (m?: Model<Api>) => (m ? `${m.provider}:${m.id}` : undefined);
  const fKey = (ctx: ExtensionContext, p: string, id: string) => `${ctx.sessionManager.getSessionId()}:${p}/${id}`;
  const cachedSnap = (ctx: ExtensionContext) => (ctx.model ? cache.get(mKey(ctx.model)!)?.snapshot : undefined);
  const render = (ctx: ExtensionContext, snap: UsageSnapshot | undefined) => {
    const sfx = CF.fastModeIsEffective(ctx.model, fastMode) ? CF.fastSuffix(fastMode) : undefined;
    const parts = compact([compactStatus(snap), telemetryStatusChip(telemetry.current()), sfx]);
    ctx.ui.setStatus(STATUS_ID, parts.length ? parts.join(" · ") : undefined);
  };
  async function fetchTarget(
    ctx: ExtensionContext, target: ProviderTarget, adapter: UsageAdapter, force: boolean, maxAgeMs: number,
  ): Promise<UsageSnapshot | undefined> {
    const key = `${target.providerId}:${target.model?.id ?? ""}`, hit = cache.get(key);
    if (!force && hit && Date.now() - hit.at < maxAgeMs) return hit.snapshot;
    if (inflight.has(key)) return inflight.get(key);
    const ctrl = new AbortController(), signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(20_000)]);
    live.add(ctrl);
    const req = (async (): Promise<UsageSnapshot | undefined> => {
      let res: UsageSnapshot | undefined;
      try {
        const p = target.credentials ? target : await withCredentials(ctx, target);
        res = await adapter.fetch({ target: p, signal, force });
        if (ctrl.signal.aborted) return (res = undefined);
        if (!signal.aborted) cache.set(key, { snapshot: res, at: Date.now() }); return res;
      } catch (err) {
        if (ctrl.signal.aborted) return undefined;
        res = snapshot(adapter, target, "unavailable", { error: safeError(err) });
        if (!signal.aborted) cache.set(key, { snapshot: res, at: Date.now() }); return res;
      } finally {
        inflight.delete(key); live.delete(ctrl);
        if (lastCtx && mKey(lastCtx.model) === key) render(lastCtx, res ?? cache.get(key)?.snapshot);
      }
    })();
    inflight.set(key, req); return req;
  }
  async function refresh(ctx: ExtensionContext, force = false): Promise<UsageSnapshot | undefined> {
    try {
      lastCtx = ctx;
      const key = mKey(ctx.model), target = currentTarget(ctx), adapter = adapterFor(target);
      const snap = target && adapter ? await fetchTarget(ctx, target, adapter, force, REFRESH_MS) : undefined;
      if (!snap || mKey(ctx.model) === key) render(ctx, snap);
      return snap;
    } catch { return undefined; }
  }
  async function refreshConfigured(ctx: ExtensionContext): Promise<UsageSnapshot[]> {
    const entries = compact(await Promise.all(configuredTargets(ctx).map(async (t) => {
      const adapter = adapterFor(t);
      if (!adapter) return undefined;
      try {
        const p = await withCredentials(ctx, t);
        return hasAuthCredentials(p.credentials) ? { target: p, adapter } : undefined;
      } catch { return undefined; }
    }))).slice(0, 20);
    return compact(await Promise.all(entries.map((e) => fetchTarget(ctx, e.target, e.adapter, false, 30_000))));
  }
  async function fastCommand(mode: "fast" | "ultrafast", ctx: ExtensionCommandContext): Promise<void> {
    const avail = CF.codexFastAvailability(ctx.model, fastMode);
    if (avail.kind === "unavailable") return void ctx.ui.notify(avail.reason, "warning");
    fastMode = fastMode === mode ? false : mode;
    try { saveFast(fastMode); }
    catch (err) { return void ctx.ui.notify(`Could not save fast mode: ${safeError(err)}`, "error"); }
    const label = mode === "ultrafast" ? "Ultrafast" : "Fast";
    const desc = mode === "ultrafast" ? "Up to 14× faster." : "~1.5× faster, uses more of your plan allowance.";
    ctx.ui.notify(fastMode === mode ? `${label} enabled (persistent). ${desc}`
      : `${label} disabled; standard routing.`, "info");
    await refresh(ctx);
  }
  async function usageCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const action = args.trim().split(/\s+/)[0] ?? "", chip = telemetryStatusChip(telemetry.current());
    if (action === "fast" || action === "ultrafast") { await fastCommand(action, ctx); return; }
    if (action && action !== "refresh")
      return void ctx.ui.notify("Usage: /usage [refresh|fast|ultrafast]", "warning");
    const snaps = action === "refresh" ? compact([await refresh(ctx, true)]) : await refreshConfigured(ctx);
    if (!snaps.length) {
      const msg = action === "refresh"
        ? "Active provider has no usage adapter." : "No configured providers with usage support found.";
      return void ctx.ui.notify(chip ? `${msg}\n\n${chip}` : msg, chip ? "info" : "warning");
    }
    ctx.ui.notify(compact([...snaps.map((s) => detailLines(s).join("\n")), chip]).join("\n\n"), "info");
  }
  const reg = (n: string, d: string, fn: (a: string, c: ExtensionCommandContext) => Promise<void>) =>
    pi.registerCommand(n, { description: d, handler: fn });
  reg("usage", "Provider usage (/usage [refresh|fast|ultrafast])", usageCommand);
  reg("fast", "Toggle Fast routing (service_tier: priority)", (_a, c) => fastCommand("fast", c));
  reg("ultrafast", "Toggle Ultrafast routing (service_tier: ultrafast)", (_a, c) => fastCommand("ultrafast", c));
  pi.on("session_start", async (_e, ctx) => {
    fastMode = loadFast(); cache.clear(); telemetry.reset(); render(ctx, undefined);
    clearInterval(timer);
    timer = setInterval(() => { if (lastCtx) void refresh(lastCtx).catch(() => {}); }, REFRESH_MS);
    timer.unref?.(); lastCtx = ctx; await refresh(ctx);
  });
  for (const ev of ["agent_start", "model_select"] as const) pi.on(ev, async (_e, ctx) => { await refresh(ctx); });
  pi.on("before_provider_request", (event, ctx) => {
    telemetry.onRequestStart();
    if (ctx.model) pendingFast.set(fKey(ctx, ctx.model.provider, ctx.model.id),
      { tier: CF.tierForMode(fastMode), model: ctx.model });
    return CF.rewriteServiceTierPayload(event.payload, ctx.model, fastMode);
  });
  pi.on("message_start", (e) => { telemetry.onMessageStart(e.message); });
  pi.on("message_update", (e, ctx) => {
    if (!telemetry.onMessageUpdate(e.message, e.assistantMessageEvent)) return;
    lastCtx = ctx; render(ctx, cachedSnap(ctx));
  });
  pi.on("message_end", (event, ctx) => {
    const msg = event.message as Record<string, unknown> | undefined;
    if (!msg || msg.role !== "assistant") return undefined;
    const hadLive = telemetry.live() !== undefined;
    if (telemetry.onMessageEnd(event.message) || hadLive) { lastCtx = ctx; render(ctx, cachedSnap(ctx)); }
    if (typeof msg.provider !== "string" || typeof msg.model !== "string") return undefined;
    if (!postTimer) {
      postTimer = setTimeout(() => {
        postTimer = undefined;
        if (lastCtx && Date.now() - lastPost >= 30_000) {
          lastPost = Date.now(); void refresh(lastCtx, true).catch(() => {});
        }
      }, 1_500);
      postTimer.unref?.();
    }
    const fk = fKey(ctx, msg.provider, msg.model), p = pendingFast.get(fk);
    pendingFast.delete(fk);
    const fixed = p ? CF.correctCodexFastMessage(event.message, p.model, p.tier) : undefined;
    return fixed as { message: never } | undefined;
  });
  pi.on("session_shutdown", async (_e, ctx) => {
    clearTimeout(postTimer); clearInterval(timer); postTimer = timer = lastCtx = undefined;
    for (const c of live) c.abort();
    live.clear(); pendingFast.clear(); inflight.clear(); telemetry.reset();
    ctx?.ui?.setStatus(STATUS_ID, undefined);
  });
}
