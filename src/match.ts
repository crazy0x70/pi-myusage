import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { geminiAdapter } from "./adapters/gemini.ts";
import { glmAdapter } from "./adapters/glm.ts";
import { googleUltraAdapter, isCloudCodeAssistUrl } from "./adapters/google-ultra.ts";
import { minimaxAdapter } from "./adapters/minimax.ts";
import * as P from "./adapters/providers.ts";
import { codexAccountId, resolveCredentials } from "./auth.ts";
import { parseUrlParts } from "./http.ts";
import type { ProviderTarget, UsageAdapter } from "./types.ts";

export const adapters: readonly UsageAdapter[] = [
  P.openaiCodexAdapter, P.anthropicAdapter, P.kimiAdapter, P.openrouterAdapter, P.opencodeGoAdapter,
  minimaxAdapter, glmAdapter, P.deepseekAdapter, P.xaiAdapter, P.vertexAdapter, googleUltraAdapter, geminiAdapter,
  P.vercelGatewayAdapter, P.cliproxyAdapter, P.githubCopilotAdapter, P.fireworksAdapter, P.basetenAdapter,
  P.clineAdapter,
];
type Entry = { adapter: UsageAdapter; rank: number };
const BY_ID = new Map<string, Entry>(), BY_DOMAIN = new Map<string, Entry>();
for (const [rank, adapter] of adapters.entries()) {
  const e = { adapter, rank };
  for (const id of adapter.ids ?? []) if (!BY_ID.has(id.toLowerCase())) BY_ID.set(id.toLowerCase(), e);
  for (const d of adapter.domains ?? []) if (!BY_DOMAIN.has(d.toLowerCase())) BY_DOMAIN.set(d.toLowerCase(), e);
}
const [GLM_E, ULTRA_E, CLIPROXY_E] = [glmAdapter, googleUltraAdapter, P.cliproxyAdapter]
  .map((adapter): Entry => ({ adapter, rank: adapters.indexOf(adapter) }));
const matchCache = new Map<string, Map<string, UsageAdapter | null>>();
let cacheSize = 0;

export function adapterFor(target: ProviderTarget | undefined): UsageAdapter | undefined {
  if (!target) return undefined;
  const base = target.baseUrl ?? "";
  let byBase = matchCache.get(target.providerId);
  const hit = byBase?.get(base);
  if (hit !== undefined) return hit ?? undefined;
  const pid = target.providerId.toLowerCase();
  let best = BY_ID.get(pid);
  const pick = (e?: Entry) => { if (e && (!best || e.rank < best.rank)) best = e; };
  if (!base) {
    if (pid.startsWith("glm-")) pick(GLM_E);
    if (pid.includes("cliproxy")) pick(CLIPROXY_E);
  } else if (best?.rank !== 0) {
    const p = parseUrlParts(base);
    if (p) {
      if (p.protocol === "https:")
        for (let h = p.hostname; h; h = h.includes(".") ? h.slice(h.indexOf(".") + 1) : "") pick(BY_DOMAIN.get(h));
      if (p.hostname.endsWith(".googleapis.com") && isCloudCodeAssistUrl(base)) pick(ULTRA_E);
      if (pid.includes("cliproxy") && P.cliproxyAdapter.canHandle(target)) pick(CLIPROXY_E);
    }
  }
  const res = best?.adapter ?? null;
  if (cacheSize >= 256) { matchCache.clear(); cacheSize = 0; byBase = undefined; }
  if (!byBase) matchCache.set(target.providerId, (byBase = new Map()));
  byBase.set(base, res); cacheSize++;
  return res ?? undefined;
}
const targetFor = (ctx: ExtensionContext, model: Model<Api>): ProviderTarget => {
  const provider = ctx.modelRegistry.getProvider(model.provider);
  return { providerId: model.provider, model, provider, baseUrl: provider?.baseUrl ?? model.baseUrl };
};
export const currentTarget = (ctx: ExtensionContext) => (ctx.model ? targetFor(ctx, ctx.model) : undefined);
export function configuredTargets(ctx: ExtensionContext): ProviderTarget[] {
  const seen = new Map<string, Model<Api>>();
  for (const m of ctx.modelRegistry.getAll()) if (!seen.has(m.provider)) seen.set(m.provider, m);
  return [...seen.values()].map((m) => targetFor(ctx, m));
}
export async function withCredentials(ctx: ExtensionContext, target: ProviderTarget): Promise<ProviderTarget> {
  const creds = await resolveCredentials(ctx, target);
  if (!creds) return { ...target, credentials: creds };
  const pid = creds.projectId ?? target.credentials?.projectId;
  const aid = target.providerId === "openai-codex" ? await codexAccountId(ctx, creds) : undefined;
  const credentials = { ...creds, ...(pid ? { projectId: pid } : {}), ...(aid ? { accountId: aid } : {}) };
  return { ...target, credentials };
}
