import { windowsOf, windowsSummary } from "../format.ts";
import { fetchJson, urlOnDomain } from "../http.ts";
import {
  compact, defineAdapter, finite, fracWindow, isRec, nonNegNum, statusM, usedWindow, type Metric,
} from "../types.ts";

const GLM_IDS = ["glm", "zhipu", "bigmodel", "zai", "zai-coding-cn", "glm-v2max"] as const;
export { isoDate as resetIso } from "../types.ts";
export function glmWindowLabel(unit?: number, quantity?: number): { label: string; order: number } {
  const q = quantity ?? 1;
  if (unit === 3) return q === 5 ? { label: "5h", order: 0 } : { label: `${q}h`, order: 2 };
  if (unit === 6) return q === 1 ? { label: "7d", order: 1 } : { label: `${q}w`, order: 3 };
  return { label: `u${unit ?? "?"}·${q}`, order: 4 };
}

export const glmAdapter = defineAdapter({
  id: "glm", label: "GLM / Zhipu", ids: GLM_IDS, domains: ["bigmodel.cn", "z.ai"],
  canHandle(t) {
    const pid = t.providerId.toLowerCase();
    return (GLM_IDS as readonly string[]).includes(pid) || (!t.baseUrl && pid.startsWith("glm-"))
      || urlOnDomain(t.baseUrl, "bigmodel.cn") || urlOnDomain(t.baseUrl, "z.ai");
  },
  async run({ target, apiKey, signal, one, empty }) {
    const origin = urlOnDomain(target.baseUrl, "z.ai") ? "https://api.z.ai" : "https://open.bigmodel.cn";
    const init = { headers: { Authorization: apiKey, Accept: "application/json" } };
    const p = await fetchJson<Record<string, any>>(`${origin}/api/monitor/usage/quota/limit`, init, signal);
    const limits: Record<string, unknown>[] = p.success && Array.isArray(p.data?.limits)
      ? (p.data.limits as unknown[]).filter(isRec) : [];
    if (!limits.length) return empty();
    const plan = typeof p.data?.level === "string" && p.data.level ? p.data.level.toUpperCase() : "Coding Plan";
    const tokLimits = limits.filter((l) => l.type === "TOKENS_LIMIT")
      .map((l) => ({ l, ...glmWindowLabel(finite(l.unit), finite(l.number)) })).sort((a, b) => a.order - b.order);
    const mcp = limits.find((l) => l.type === "TIME_LIMIT");
    const mcpUse = nonNegNum(mcp?.usage), mcpCur = nonNegNum(mcp?.currentValue) ?? 0;
    const mcpFrac = mcp && mcpUse && mcpUse > 0 ? (finite(mcp.remaining) ?? mcpUse - mcpCur) / mcpUse : undefined;
    const metrics: Metric[] = compact([
      ...tokLimits.map(({ l, label }) =>
        usedWindow(`glm-${label}`, `GLM ${label}`, l.percentage, l.nextResetTime as number)),
      mcpFrac !== undefined && fracWindow("glm-mcp", "MCP Monthly", mcpFrac, undefined, `${mcpCur}/${mcpUse}`),
    ]);
    if (!metrics.length) return empty();
    metrics.push(statusM("glm-plan-level", "Plan", plan));
    const windows = windowsOf(metrics).filter((m) => m.id !== "glm-mcp");
    return one(metrics, windowsSummary(windows) ?? `GLM · ${plan}`, `GLM ${plan}`, "glm-coding-plan");
  },
});
