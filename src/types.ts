import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { fetchJson, HttpError, safeError, urlOnDomain } from "./http.ts";

export type UsageState = "ok" | "unauthorized" | "unsupported" | "empty" | "unavailable";
export type Metric = { id: string; label: string; detail?: string } & (
  | { kind: "balance"; amount: number; currency: string }
  | { kind: "quota-window"; remainingFraction: number; resetAt?: string }
  | { kind: "usage-limit"; used: number; limit: number; unit: string }
  | { kind: "status"; value: string }
);
export interface UsageAccount { id: string; label: string; metrics: Metric[] }
export interface UsageSnapshot {
  adapterId: string; sourceProviderId: string; displayName: string;
  state: UsageState; fetchedAt: string; accounts: UsageAccount[]; summary?: string; error?: string;
}
export interface Credentials {
  apiKey?: string; headers?: Record<string, string>; baseUrl?: string;
  accountId?: string; projectId?: string; source: "model" | "provider" | "stored";
}
export interface ProviderTarget {
  providerId: string; model?: Model<Api>; provider?: Provider<Api>; baseUrl?: string; credentials?: Credentials;
}
export interface FetchContext { target: ProviderTarget; signal: AbortSignal; force: boolean }
export interface UsageAdapter {
  id: string; label: string;
  readonly ids?: readonly string[]; readonly domains?: readonly string[]; readonly allowHttpLocal?: boolean;
  canHandle(target: ProviderTarget): boolean; fetch(context: FetchContext): Promise<UsageSnapshot>;
}
export interface AdapterRunContext extends FetchContext {
  apiKey: string; get<T>(url: string, extra?: Record<string, string>): Promise<T>;
  ok(accounts: UsageAccount | UsageAccount[], summary?: string): UsageSnapshot;
  one(metrics: Metric[], summary?: string, label?: string, id?: string): UsageSnapshot;
  empty(error?: string, accounts?: UsageAccount[]): UsageSnapshot;
  unauthorized(error?: string): UsageSnapshot;
}
export interface AdapterSpec extends Pick<UsageAdapter, "id" | "label" | "ids" | "domains" | "allowHttpLocal"> {
  canHandle?: (target: ProviderTarget) => boolean; requireKey?: boolean;
  run(ctx: AdapterRunContext): Promise<UsageSnapshot> | UsageSnapshot;
}

export const snapshot = (
  a: Pick<UsageAdapter, "id" | "label">, t: ProviderTarget, state: UsageState,
  extra?: Partial<Pick<UsageSnapshot, "accounts" | "error" | "summary">>,
): UsageSnapshot => ({ adapterId: a.id, sourceProviderId: t.providerId, displayName: a.label,
  state, fetchedAt: new Date().toISOString(), accounts: [], ...extra });
export const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const finite = (v: unknown) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
export const nonNegNum = (v: unknown) => { const n = finite(v); return n != null && n >= 0 ? n : undefined; };
export const clamp01 = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
export const compact = <T>(xs: readonly (T | undefined | null | false | "")[]): T[] =>
  xs.filter((x): x is T => Boolean(x));
export function isoDate(v: string | number | null | undefined): string | undefined {
  const ms = typeof v === "number" && Number.isFinite(v) && v > 0 ? (v < 10_000_000_000 ? v * 1000 : v)
    : typeof v === "string" && v.trim() ? Date.parse(v) : NaN;
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : undefined;
}
type QW = Extract<Metric, { kind: "quota-window" }>;
type Dt = string | number | null | undefined;
export function fracWindow(id: string, label: string, frac: unknown, resetAt?: Dt, detail?: string) {
  const n = finite(frac), reset = isoDate(resetAt);
  return n === undefined ? undefined : ({ kind: "quota-window", id, label, remainingFraction: clamp01(n),
    ...(reset ? { resetAt: reset } : {}), ...(detail ? { detail } : {}) } as QW);
}
export function usedWindow(id: string, label: string, pct: unknown, resetAt?: Dt, detail?: string) {
  const n = finite(pct);
  return n === undefined ? undefined : fracWindow(id, label, (100 - n) / 100, resetAt, detail);
}
export const statusM = (id: string, label: string, value: string, detail?: string): Metric =>
  ({ kind: "status", id, label, value, ...(detail ? { detail } : {}) });
export const balanceM = (id: string, label: string, amount: number, currency: string, detail?: string): Metric =>
  ({ kind: "balance", id, label, amount, currency, ...(detail ? { detail } : {}) });
export const limitM = (id: string, label: string, used: number, limit: number, unit: string, detail?: string) =>
  ({ kind: "usage-limit", id, label, used, limit, unit, ...(detail ? { detail } : {}) }) as Metric;
export const bearerHeaders = (token: string, extra?: Record<string, string>): Record<string, string> =>
  ({ Authorization: `Bearer ${token}`, Accept: "application/json", ...extra });

export function sanitizeSnapshot(snap: UsageSnapshot): UsageSnapshot {
  const clean = (m: Metric): Metric | undefined =>
    m.kind === "balance" ? (Number.isFinite(m.amount) ? m : undefined)
    : m.kind === "usage-limit" ? (Number.isFinite(m.used) && Number.isFinite(m.limit) ? m : undefined)
    : m.kind !== "quota-window" ? m
    : Number.isFinite(m.remainingFraction) ? { ...m, remainingFraction: clamp01(m.remainingFraction) } : undefined;
  const accounts = snap.accounts
    .map((a) => ({ ...a, metrics: compact(a.metrics.map(clean)) })).filter((a) => a.metrics.length > 0);
  return snap.state === "ok" && !accounts.length
    ? { ...snap, state: "empty", accounts: [], summary: undefined } : { ...snap, accounts };
}

export function defineAdapter(spec: AdapterSpec): UsageAdapter {
  const idSet = spec.ids ? new Set(spec.ids.map((s) => s.toLowerCase())) : undefined;
  const adapter: UsageAdapter = {
    id: spec.id, label: spec.label, ...(spec.ids ? { ids: spec.ids } : {}),
    ...(spec.domains ? { domains: spec.domains } : {}), ...(spec.allowHttpLocal ? { allowHttpLocal: true } : {}),
    canHandle: (t) => spec.canHandle ? spec.canHandle(t) : Boolean(idSet?.has(t.providerId.toLowerCase())
      || spec.domains?.some((d) => urlOnDomain(t.baseUrl, d, spec.allowHttpLocal))),
    async fetch({ target, signal, force }) {
      const snap = (s: UsageState, ex?: Partial<Pick<UsageSnapshot, "accounts" | "error" | "summary">>) =>
        snapshot(adapter, target, s, ex);
      if (signal.aborted) return snap("unavailable", { error: "aborted" });
      const apiKey = target.credentials?.apiKey ?? "";
      if ((spec.requireKey ?? true) && !apiKey) return snap("unauthorized", { error: "No API key" });
      const ok = (a: UsageAccount | UsageAccount[], summary?: string) =>
        snap("ok", { accounts: Array.isArray(a) ? a : [a], summary });
      try {
        return sanitizeSnapshot(await spec.run({
          target, apiKey, signal, force, ok,
          get: <T>(u: string, ex?: Record<string, string>) =>
            fetchJson<T>(u, { headers: bearerHeaders(apiKey, ex) }, signal),
          one: (metrics, summary, label = spec.label, id = spec.id) => ok({ id, label, metrics }, summary),
          empty: (error, accounts) =>
            snap("empty", { ...(error ? { error } : {}), ...(accounts ? { accounts } : {}) }),
          unauthorized: (error) => snap("unauthorized", { error }),
        }));
      } catch (err) {
        if (signal.aborted) return snap("unavailable", { error: "aborted" });
        if (err instanceof HttpError && (err.status === 401 || err.status === 403))
          return snap("unauthorized", { error: `HTTP ${err.status}` });
        return snap("unavailable", { error: safeError(err) });
      }
    },
  };
  return adapter;
}
