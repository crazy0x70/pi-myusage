import type { Api, Model } from "@earendil-works/pi-ai";
import { urlOrigin } from "./http.ts";
import { isRec } from "./types.ts";

export type FastMode = false | "fast" | "ultrafast";
export type CodexFastAvailability =
  | { kind: "available"; mode: FastMode } | { kind: "unavailable"; reason: string };
export const FAST_TIER = "priority", ULTRAFAST_TIER = "ultrafast";
const COST_KEYS = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;
const isOpenAi = (m: Model<Api> | undefined) => typeof m?.api === "string" && m.api.startsWith("openai");
const isOfficialCodex = (m: Model<Api> | undefined) =>
  m?.provider === "openai-codex" && urlOrigin(m.baseUrl) === "https://chatgpt.com";
export const supportsCodexFastModelId = (id: string): boolean => id.toLowerCase().startsWith("gpt-");
export const codexFastCostMultiplier = (id: string): number => (id === "gpt-5.5" ? 2.5 : 2);
export const tierForMode = (mode: FastMode): string =>
  mode === "ultrafast" ? ULTRAFAST_TIER : mode === "fast" ? FAST_TIER : "default";
export const fastSuffix = (mode: FastMode): string | undefined => (mode === false ? undefined : mode);

export function codexFastAvailability(model: Model<Api> | undefined, mode: FastMode): CodexFastAvailability {
  if (!model) return { kind: "unavailable", reason: "No active model." };
  if (!supportsCodexFastModelId(model.id))
    return { kind: "unavailable", reason: `${model.id} does not support Fast or Ultrafast.` };
  if (!isOpenAi(model))
    return { kind: "unavailable", reason: "Fast and Ultrafast require an OpenAI-family API." };
  return { kind: "available", mode };
}
export function rewriteServiceTierPayload(payload: unknown, model: Model<Api> | undefined, mode: FastMode) {
  if (!model || !supportsCodexFastModelId(model.id) || !isOpenAi(model) || !isRec(payload)) return undefined;
  return { ...payload, service_tier: tierForMode(mode) };
}
export const fastModeIsEffective = (model: Model<Api> | undefined, mode: FastMode): boolean =>
  mode !== false && codexFastAvailability(model, mode).kind === "available";
export function correctCodexFastMessage(message: unknown, model: Model<Api> | undefined, tier: string) {
  if (tier !== FAST_TIER || !isOfficialCodex(model) || !isRec(message) || message.role !== "assistant")
    return undefined;
  const usage = isRec(message.usage) ? message.usage : undefined;
  const cost = usage && isRec(usage.cost) ? usage.cost : undefined;
  if (!usage || !cost) return undefined;
  const mult = codexFastCostMultiplier(model?.id ?? ""), nextCost: Record<string, unknown> = { ...cost };
  for (const k of COST_KEYS) if (typeof nextCost[k] === "number") nextCost[k] *= mult;
  return { message: { ...message, usage: { ...usage, cost: nextCost } } };
}
