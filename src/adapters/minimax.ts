import { formatMoney, windowsOf, windowsSummary } from "../format.ts";
import { urlOnDomain } from "../http.ts";
import { balanceM, compact, defineAdapter, finite, fracWindow, isoDate, isRec } from "../types.ts";
import type { UsageAccount } from "../types.ts";

const DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const WINDOWS = [["interval", "Rolling", "current_interval", "end_time"],
  ["weekly", "Weekly", "current_weekly", "weekly_end_time"]] as const;
const BAL_FIELDS: ReadonlyArray<[string, string, string]> = [
  ["available", "Available balance", "available_amount"], ["cash", "Cash balance", "cash_balance"],
  ["voucher", "Voucher balance", "voucher_balance"], ["credit", "Credit balance", "credit_balance"],
  ["owed", "Owed amount", "owed_amount"],
];
const intVal = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
const pctVal = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? v : undefined);

export function resolveRemaining(reported: number, total: number, percent?: number): number | undefined {
  if (total <= 0 || reported > total) return undefined;
  if (percent === undefined) return reported;
  const remD = Math.abs((reported / total) * 100 - percent);
  const usedD = Math.abs(((total - reported) / total) * 100 - percent);
  return Math.min(remD, usedD) > 1 ? undefined : usedD < remD ? total - reported : reported;
}
function windowMetric(row: Record<string, unknown>, pfx: string, endKey: string, id: string, label: string) {
  const status = intVal(row[`${pfx}_status`]), end = intVal(row[endKey]);
  const resetAt = end && end > 0 ? isoDate(end) : undefined;
  if (!resetAt || (status !== undefined && ![1, 2, 3].includes(status))) return undefined;
  if (status === 3) return fracWindow(id, label, 1, resetAt);
  const pct = pctVal(row[`${pfx}_remaining_percent`]);
  const total = intVal(row[`${pfx}_total_count`]) ?? 0, count = intVal(row[`${pfx}_usage_count`]);
  if (total === 0)
    return pct !== undefined && (!count || count === 0) ? fracWindow(id, label, pct / 100, resetAt) : undefined;
  const rem = count !== undefined ? resolveRemaining(count, total, pct) : undefined;
  return rem !== undefined ? fracWindow(id, label, rem / total, resetAt) : undefined;
}

export const minimaxAdapter = defineAdapter({
  id: "minimax", label: "MiniMax", ids: ["minimax", "minimax-cn"], domains: ["minimax.io", "minimaxi.com"],
  async run({ target, apiKey, get, ok, one, empty }) {
    const cn = urlOnDomain(target.baseUrl, "minimaxi.com") || target.providerId.toLowerCase() === "minimax-cn";
    const root = cn ? "https://api.minimaxi.com" : "https://api.minimax.io", currency = cn ? "CNY" : "USD";
    const call = async (path: string) => {
      const p = await get<Record<string, any>>(`${root}${path}`);
      if (p.base_resp?.status_code !== 0) throw new Error("MiniMax usage response did not report success");
      return p;
    };
    if (apiKey.startsWith("eyJ")) {
      const p = await call("/v1/token_plan/remains");
      const rows = Array.isArray(p.model_remains) ? p.model_remains : [];
      const accounts: UsageAccount[] = compact(rows.map((row, i) => {
        if (!isRec(row)) return undefined;
        const name = typeof row.model_name === "string" && row.model_name ? row.model_name : `Quota ${i + 1}`;
        const metrics = compact(WINDOWS.map(([wid, lbl, pfx, end]) =>
          windowMetric(row, pfx, end, `minimax-${i}-${wid}`, `${name} ${lbl}`)));
        return metrics.length ? { id: `minimax-${i}`, label: name, metrics } : undefined;
      }));
      return accounts.length ? ok(accounts, windowsSummary(windowsOf(accounts[0].metrics))) : empty();
    }
    const p = await call("/account/query_balance");
    const metrics = compact(BAL_FIELDS.map(([id, label, key]) => {
      const amt = typeof p[key] === "string" && DECIMAL_RE.test(p[key] as string) ? finite(p[key]) : undefined;
      return amt !== undefined ? balanceM(id, label, amt, currency) : undefined;
    }));
    const first = metrics[0];
    return first?.kind !== "balance" ? empty()
      : one(metrics, `${formatMoney(first.amount, currency)} · MiniMax`, `MiniMax (${currency})`, "minimax");
  },
});
