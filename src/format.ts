import type { Metric, UsageSnapshot } from "./types.ts";

export type QuotaWindowMetric = Extract<Metric, { kind: "quota-window" }>;
export const windowsOf = (metrics: readonly Metric[]): QuotaWindowMetric[] =>
  metrics.filter((m): m is QuotaWindowMetric => m.kind === "quota-window");

export function formatMoney(amount: number, currency: string): string {
  const code = currency.trim().toUpperCase(), val = amount.toFixed(2);
  if (code === "CNY" || code === "RMB") return `¥${val}`;
  return code === "USD" ? `$${val}` : code ? `${code} ${val}` : val;
}
export function windowsSummary(windows: readonly QuotaWindowMetric[]): string | undefined {
  if (!windows.length) return undefined;
  const labels = windows.map((w) => w.label.trim()), head = labels[0].split(/\s+/)[0] ?? "";
  const strip = labels.length > 1 && head &&
    labels.every((l) => l.startsWith(`${head} `) && l.slice(head.length + 1).trim());
  return windows.map((w, i) => {
    const raw = labels[i], label = strip && i > 0 ? raw.slice(head.length + 1).trim() || raw : raw;
    const pct = Math.round(Math.min(1, Math.max(0, w.remainingFraction)) * 100), reset = shortReset(w.resetAt);
    return `${label ? `${label} ` : ""}${pct}%${reset ? ` (${reset})` : ""}`;
  }).join(" · ");
}
export function shortReset(resetAt: string | undefined): string | undefined {
  const text = relativeTime(resetAt);
  return !text ? undefined : text === "reset due" ? "due" : text.replace(/^resets in /, "");
}
export function percentBar(fraction: number, width = 10): string {
  const n = Math.round(Math.min(1, Math.max(0, fraction)) * width);
  return `${"━".repeat(n)}${"─".repeat(width - n)}`;
}
export function relativeTime(value?: string): string | undefined {
  if (!value) return undefined;
  const delta = new Date(value).getTime() - Date.now();
  if (!Number.isFinite(delta)) return undefined;
  if (delta <= 0) return "reset due";
  const mins = Math.ceil(delta / 60_000);
  if (mins < 60) return `resets in ${mins}m`;
  const hrs = Math.floor(mins / 60), rem = mins % 60;
  return hrs < 48 ? `resets in ${hrs}h${rem ? ` ${rem}m` : ""}`
    : `resets in ${Math.floor(hrs / 24)}d ${hrs % 24}h`;
}
export function metricText(m: Metric): string {
  if (m.kind === "balance")
    return `${m.label}: ${formatMoney(m.amount, m.currency)}${m.detail ? ` · ${m.detail}` : ""}`;
  if (m.kind === "usage-limit") return `${m.label}: ${m.used}/${m.limit} ${m.unit}`;
  if (m.kind === "status") return `${m.label}: ${m.value}`;
  const reset = relativeTime(m.resetAt), pct = Math.round(Math.min(1, Math.max(0, m.remainingFraction)) * 100);
  return `${m.label} ${percentBar(m.remainingFraction)} ${pct}% left${reset ? ` · ${reset}` : ""}`;
}
export function compactStatus(snap: UsageSnapshot | undefined): string | undefined {
  if (!snap) return undefined;
  return snap.summary ?? (snap.state === "ok" || snap.state === "empty" ? undefined
    : `${snap.displayName}: ${snap.state === "unauthorized" ? "auth needed" : snap.state}`);
}
export function detailLines(snap: UsageSnapshot): string[] {
  const lines = [`${snap.displayName} [${snap.state}]`];
  if (snap.error) lines.push(`  Error: ${snap.error}`);
  if (!snap.accounts.length) lines.push("  No data");
  for (const a of snap.accounts) {
    lines.push(`  ${a.label}`, ...(a.metrics.length ? a.metrics.map((m) => `    ${metricText(m)}`)
      : ["    No metrics reported"]));
  }
  return lines;
}
