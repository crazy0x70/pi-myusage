import type { AssistantMessageEvent, Usage } from "@earendil-works/pi-ai";
export const MIN_ELAPSED_MS = 20;
export const DECODE_WINDOW_MIN_MS = 100;
export const DEFAULT_LIVE_THROTTLE_MS = 250;

export type SpeedTimingSource = "decode" | "message" | "request" | "duration" | "timestamp";
export type UsageLike = Partial<Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite" | "totalTokens">>;
export interface CacheStats {
  uncachedInput: number; cacheRead: number; cacheWrite: number; totalPrompt: number; hitRate: number;
}
export interface TurnTelemetry {
  tokensPerSecond?: number; outputTokens: number; elapsedMs?: number; timingSource?: SpeedTimingSource;
  cacheHitRate?: number; isStreaming: boolean;
  cacheReadTokens?: number; cacheWriteTokens?: number; promptTokens?: number; recordedAt?: number;
}
type CacheOpts = { api?: string; provider?: string };
type Msg = CacheOpts & { role: "assistant"; usage?: Usage | UsageLike; timestamp?: number; durationMs?: number };

const pos = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
const isAsst = (v: unknown): v is Msg => typeof v === "object" && v !== null && (v as Msg).role === "assistant";
const isDelta = (e: unknown) => typeof e === "object" && e !== null && (e as { delta?: unknown }).delta !== ""
  && /^(?:text|thinking|toolcall)_delta$/.test(String((e as { type?: unknown }).type ?? ""));
export const calculateTokensPerSecond = (out: number, elapsedMs: number): number | undefined =>
  pos(out) && pos(elapsedMs) && elapsedMs >= MIN_ELAPSED_MS ? pos((out * 1000) / elapsedMs) : undefined;

/** Disjoint Pi 1.9 prompt slices; guards inclusive-input providers & IEEE-754 overflow. */
export function computeCacheStats(usage?: Usage | UsageLike, opts?: CacheOpts): CacheStats | undefined {
  if (!usage) return undefined;
  const rawIn = pos(usage.input) ?? 0, out = pos(usage.output) ?? 0, total = pos(usage.totalTokens) ?? 0;
  const read = pos(usage.cacheRead) ?? 0, write = pos(usage.cacheWrite) ?? 0, cached = read + write;
  let uncachedInput = rawIn;
  if (opts?.api !== "bedrock-converse-stream" && opts?.provider !== "amazon-bedrock"
    && total > 0 && rawIn + out + cached > total) {
    if (cached > 0 && rawIn >= cached && rawIn + out === total) uncachedInput = rawIn - cached;
    else if (read > 0 && rawIn >= read && rawIn + write + out === total) uncachedInput = rawIn - read;
  }
  const totalPrompt = uncachedInput + read + write;
  const ratio = Number.isFinite(totalPrompt) && totalPrompt > 0 ? read / totalPrompt : Number.NaN;
  if (!Number.isFinite(ratio)) return undefined;
  const hitRate = Math.min(1, Math.max(0, ratio));
  return { uncachedInput, cacheRead: read, cacheWrite: write, totalPrompt, hitRate };
}
export const computeCacheHitRate = (usage?: Usage | UsageLike, opts?: CacheOpts) =>
  computeCacheStats(usage, opts)?.hitRate;
export const formatSpeed = (tps?: number): string | undefined =>
  !pos(tps) ? undefined : tps! >= 99.95 ? `${Math.round(tps!)} token/s` : `${tps!.toFixed(1)} token/s`;
export const formatCacheHitRate = (rate?: number): string | undefined =>
  Number.isFinite(rate) ? `cache ${Math.round(Math.min(1, Math.max(0, rate!)) * 100)}%` : undefined;
export const telemetryStatusChip = (s?: TurnTelemetry): string | undefined =>
  [formatSpeed(s?.tokensPerSecond), formatCacheHitRate(s?.cacheHitRate)].filter(Boolean).join(" · ") || undefined;
function buildTurn(out: number, timing: [number, SpeedTimingSource] | undefined, msg: Msg, isStreaming: boolean) {
  const tps = timing ? calculateTokensPerSecond(out, timing[0]) : undefined;
  return {
    tokensPerSecond: tps, outputTokens: out, elapsedMs: tps ? timing?.[0] : undefined,
    timingSource: tps ? timing?.[1] : undefined, cacheHitRate: computeCacheHitRate(msg.usage, msg), isStreaming,
  } satisfies TurnTelemetry;
}

export class TurnTelemetryTracker {
  private readonly now: () => number;
  private readonly throttleMs: number;
  private firstAt?: number;
  private lastOut = 0;
  private turn: { req?: number; msg?: number; liveAt?: number; live?: TurnTelemetry } = {};
  private latestTurn?: TurnTelemetry;
  constructor(options?: { now?: () => number; liveThrottleMs?: number }) {
    this.now = options?.now ?? Date.now;
    this.throttleMs = Math.max(0, options?.liveThrottleMs ?? DEFAULT_LIVE_THROTTLE_MS);
  }
  onRequestStart(): void { this.turn = { req: this.now() }; this.firstAt = undefined; this.lastOut = 0; }
  onMessageStart(message: unknown): void {
    if (!isAsst(message)) return;
    this.turn = { req: this.turn.msg === undefined ? this.turn.req : undefined, msg: this.now() };
    this.firstAt = undefined; this.lastOut = pos(message.usage?.output) ?? 0;
  }
  onMessageUpdate(message: unknown, ev?: AssistantMessageEvent | { type: string; delta?: string }) {
    if (!isAsst(message)) return undefined;
    const rawOut = message.usage?.output;
    if (this.firstAt === undefined) {
      const now = this.now();
      this.turn.msg ??= now;
      this.lastOut = Math.max(this.lastOut, pos(rawOut) ?? 0);
      if (isDelta(ev)) this.firstAt = now;
      return undefined;
    }
    if (typeof rawOut !== "number" || !(rawOut > this.lastOut) || !Number.isFinite(rawOut)) return undefined;
    const now = this.now(), ms = now - this.firstAt;
    if (ms < DECODE_WINDOW_MIN_MS || now - (this.turn.liveAt ?? -Infinity) < this.throttleMs) return undefined;
    const live = buildTurn(rawOut, [ms, "decode"], message, true);
    if (live.tokensPerSecond === undefined && live.cacheHitRate === undefined) return undefined;
    this.turn.liveAt = now; this.lastOut = rawOut;
    return (this.turn.live = live);
  }
  onMessageEnd(message: unknown): TurnTelemetry | undefined {
    if (!isAsst(message)) return undefined;
    const now = this.now(), out = pos(message.usage?.output) ?? 0;
    const timing = out > 0 ? this.pickTiming(now, message) : undefined;
    this.turn = {}; this.firstAt = undefined; this.lastOut = 0;
    const done = buildTurn(out, timing, message, false);
    return out <= 0 && done.cacheHitRate === undefined ? undefined : (this.latestTurn = done);
  }
  latest(): TurnTelemetry | undefined { return this.latestTurn; }
  live(): TurnTelemetry | undefined { return this.turn.live; }
  current(): TurnTelemetry | undefined { return this.turn.live ?? this.latestTurn; }
  statusChip(): string | undefined { return telemetryStatusChip(this.current()); }
  reset(): void { this.turn = {}; this.firstAt = this.latestTurn = undefined; this.lastOut = 0; }
  private pickTiming(now: number, msg: Msg): [number, SpeedTimingSource] | undefined {
    const { msg: m, req: r } = this.turn, dur = pos(msg.durationMs) ?? 0, ts = pos(msg.timestamp);
    if (now - (this.firstAt ?? Infinity) >= DECODE_WINDOW_MIN_MS) return [now - this.firstAt!, "decode"];
    if (now - (m ?? Infinity) >= MIN_ELAPSED_MS) return [now - m!, "message"];
    if (now - (r ?? Infinity) >= MIN_ELAPSED_MS) return [now - r!, "request"];
    if (dur >= MIN_ELAPSED_MS) return [dur, "duration"];
    return now - (ts ?? Infinity) >= MIN_ELAPSED_MS ? [now - ts!, "timestamp"] : undefined;
  }
}
