# 📊 pi-myusage — Provider Usage, Google AI Ultra, Live Speed & Cache Hit Rate for Pi

[![npm version](https://img.shields.io/npm/v/pi-myusage)](https://www.npmjs.com/package/pi-myusage) [![Pi extension](https://img.shields.io/badge/Pi-extension-blue)](https://pi.dev) [![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)

Inspect usage windows, Google AI Ultra / Cloud Code Assist quota, and API balances for Pi's active provider, monitor live generation speed (`xxx token/s`) and prompt cache hit rate (`cache XX%`), query other configured providers, and toggle persistent Fast or Ultrafast routing for `gpt-*` models.
The extension keeps each provider's native quota, allowance, and billing semantics instead of treating unlike values as equivalent, and resolves credentials current-model-first so any number of custom providers in `models.json` — with plain API keys or OAuth — report correctly.

## ✨ Features

- Shows the active provider's usage windows or balance on a single statusline line, each window carrying its own reset countdown.
- Tracks **Google AI Ultra** / Cloud Code Assist OAuth subscriptions (`google-ai-ultra`, `google-gemini-cli`, `google-antigravity`, and OAuth `google`/`gemini` credentials): detects plan tier, reports AI credits when present, and displays deduplicated per-model remaining quota windows.
- Displays live and per-turn **generation speed (`xxx token/s`)** and **prompt cache hit rate (`cache XX%`)** directly on the statusline — even when the active provider has no usage adapter — with no extra wrapper prefixes.
- Zero runtime dependencies and lightweight development setup (Node >= 22.19 native TypeScript execution; only `typescript` and `@types/node` in `devDependencies`).
- `/usage` reports every provider (across 18 built-in adapters) that has both a usage adapter and resolvable credentials; unconfigured providers are skipped instead of surfacing auth noise.
- Toggles persistent Fast and Ultrafast routing for `gpt-*` models on any OpenAI-compatible provider through `/fast` and `/ultrafast`.
- Matches adapters using provider IDs and model base URLs, including custom providers in `models.json`.
- Resolves credentials through Pi's runtime auth chain (`getApiKeyAndHeaders` → provider auth → stored credentials), with a 30-second memo for static keys only; OAuth paths always re-resolve so token refresh keeps working.
- Refreshes after completed turns (at most once every 30 s), on model switch and session start, plus a fixed five-minute timer; in-flight requests are deduplicated and aborted on shutdown.
- Multi-request providers (Cline, OpenRouter) fetch independent endpoints in parallel; failed lookups degrade to per-provider snapshots instead of failing the report.

## 📦 Install

Published on [npm as `pi-myusage`](https://www.npmjs.com/package/pi-myusage). Tested with Pi 1.9.0.

```bash
pi install npm:pi-myusage
```

Try without installing permanently:

```bash
pi -e npm:pi-myusage
```

Update the installed npm package when a new release is available:

```bash
pi update npm:pi-myusage
```

## 🚀 Quick start

Start Pi and wait a moment: the statusline shows the active provider's windows alongside live generation speed and cache hit rate, for example `Ultra Pro 85% (3h 20m) · Flash 98% (3h 20m) · 84.5 token/s · cache 78%` or `$12.34 · DeepSeek · 128 token/s · cache 62%`.
Run `/usage` for every configured provider's details, `/usage refresh` to force a fresh fetch, and `/fast` or `/ultrafast` on a `gpt-*` model using an OpenAI-family API.

## 💬 Commands

| Command | Purpose |
| --- | --- |
| `/usage` | Report usage for every provider with an adapter and configured credentials (plus current `token/s · cache XX%` when available). |
| `/usage refresh` | Force a fresh fetch of the active provider (plus current `token/s · cache XX%` when available). |
| `/usage fast` | Same as `/fast`. |
| `/usage ultrafast` | Same as `/ultrafast`. |
| `/fast` | Toggle persistent Fast routing (`service_tier: priority`) for the active `gpt-*` model. |
| `/ultrafast` | Toggle persistent Ultrafast routing (`service_tier: ultrafast`), the separate Cerebras-backed tier. |

## ⚙️ Fast mode preference

There is no settings menu. The mode is stored in `pi-myusage.json` under Pi's user agent directory (normally `~/.pi/agent/pi-myusage.json`).
It holds a single field — `codexFastMode`: `false`, `"fast"`, or `"ultrafast"` — written by `/fast` and `/ultrafast` and read at every session start (`true` from older versions is read as `"fast"`).
The statusline auto-refresh interval is fixed at 300 seconds; usage always refreshes after each completed turn as well.

### Fast and Ultrafast modes

Fast and Ultrafast are distinct, mutually exclusive service tiers. Running the active mode's command again returns to standard routing; selecting the other mode switches tiers:

- **Fast** (`/fast`) sends `service_tier: "priority"` — about 1.5× faster (up to 2.5× on `gpt-5.6-sol`), uses more of your plan allowance; message costs are corrected ×2 (×2.5 for `gpt-5.5`) on the official Codex endpoint.
- **Ultrafast** (`/ultrafast`) sends `service_tier: "ultrafast"` — the separate Cerebras-backed tier (up to 14× faster). No model restriction is imposed here: any `gpt-*` model can request it, and OpenAI falls back or errors per account entitlement and model support. Costs are shown as returned — no multiplier is applied.

Both apply to every `gpt-*` model on an OpenAI-family API — `openai-completions`, `openai-responses`, or `openai-codex-responses` — including relays and gateways. Disabling either sends an explicit `service_tier: "default"`.
The statusline appends `· fast` or `· ultrafast` whenever the active mode is effective — even when no usage window is displayed.
Non-gpt models and non-OpenAI APIs are never rewritten.

## 📋 Provider semantics

Usage is provider-specific: a subscription window, a prepaid balance, and rated spend are not interchangeable.

| Provider | Reported data |
| --- | --- |
| OpenAI Codex | 5h/7d subscription windows with per-window resets, credits balance |
| Anthropic Claude | OAuth subscription windows (5h/7d/per-model); API keys report pay-as-you-go status |
| Kimi / Moonshot | Coding Plan usage windows, or platform API balance (USD/CNY) |
| OpenRouter | Per-key usage limit and account credit balance |
| OpenCode Zen | Rolling, weekly, and monthly plan windows |
| MiniMax Global/China | Token Plan windows (JWT keys) or pay-as-you-go balance |
| GLM / Zhipu / Z.AI | Coding Plan quota windows (5h/weekly, any `TOKENS_LIMIT` window echoed), MCP allowance, plan level |
| DeepSeek | Exact current CNY and USD API balances |
| xAI / Grok | OAuth subscription windows and credits; API keys report userinfo status |
| Google Vertex AI | Status only — billing lives in GCP, quota is not queryable via model credentials |
| Google AI Ultra / Cloud Code Assist | Plan tier detection (Google AI Ultra / Pro / Standard / Free), AI credits, and deduplicated per-model remaining quota windows with reset countdowns (`google-ai-ultra`, `google-gemini-cli`, `google-antigravity`, Cloud Code Assist hosts) |
| Gemini API / AI Studio | Key validation and model count for `AIza*` API keys; OAuth credentials delegate to Google AI Ultra / Cloud Code Assist quota lookup |
| Vercel AI Gateway | Credit balance and lifetime spend |
| CLIProxyAPI | Per-api-user request counts via the management API (`CLIPROXY_MANAGEMENT_KEY`), else proxy status |
| GitHub Copilot | Plan entitlements and quota snapshots |
| Fireworks | Rated trailing 30-day spend |
| Baseten | Trailing 30-day Model APIs spend after credits |
| Cline | ClinePass five-hour/weekly/monthly utilization windows and credit balance (micro-USD) |

## 🧭 Matching and credentials

The adapter is chosen from the **current model**: provider id aliases first, then base URL origin, then id families (for example any `glm-*` provider without a base URL).
Credentials resolve through Pi's runtime chain and are memoized for 30 s only when static — OAuth results always re-resolve.
Usage adapters call provider-specific endpoints with resolved credentials; if you use a custom proxy or gateway, check that its credential is also valid for the matching usage endpoint.

## 📊 Statusline behavior

The status item key is `pi-myusage`.
The single line composes `<provider usage> · <speed> · <cache> · <fast|ultrafast>`, omitting any unavailable segment:

- **Provider usage**: all quota windows render on one line with per-window reset suffixes (`Ultra 85% (3h)`, `Ultra Pro 85% (3h 20m) · Flash 98% (3h 20m)`, `GLM 5h 56% (2m) · 7d 82% (3d 4h)`); providers without windows render balances (`$0.50 · Cline`, `¥12.34 · DeepSeek`).
- **Generation speed (`xxx token/s`)**: measured from first streamed token to completion when streaming decode lasts `>= 100 ms` (falling back to message/request/duration elapsed time, omitted for `0` output tokens or `< 20 ms`). Streams live (throttled) when a provider emits incremental mid-stream `usage.output` updates; formatted as integer at `>= 100 token/s` (`128 token/s`) and one decimal below (`42.5 token/s`).
- **Prompt cache hit rate (`cache XX%`)**: computed from Pi 1.9's normalized `Usage` (`cacheRead / (input + cacheRead + cacheWrite)`), with guards for un-normalized custom providers.
- Speed and cache hit rate update immediately on streaming updates and turn completion, display even when the active provider has no usage adapter, and reset on `session_start` and `session_shutdown`.

Provider usage refreshes after each completed turn, on model switch, and on the interval timer; chain-timeout failures are reported without pinning the cache, so the next trigger retries immediately.
With [`pi-cc-extensions`](https://www.npmjs.com/package/pi-cc-extensions) installed, the chip lands on footer line 1 next to the token stats — the key deliberately avoids that extension's reserved `pi-usage` status key, which it erases when its own usage pull is empty.

## 🔒 Security and privacy

Credentials resolve in memory, are never logged or persisted by this extension, and error text is scrubbed of secret-like fragments (including Google `ya29.*` OAuth tokens, `eyJ*` JWTs, and long opaque tokens) before display.
Most usage lookups use read-only `GET` calls; Google Cloud Code Assist (`loadCodeAssist` and `retrieveUserQuota`) uses read-only RPC `POST` calls. All usage requests refuse redirects. The extension resolves Pi model/provider credentials in memory; CLIProxyAPI management queries instead use `CLIPROXY_MANAGEMENT_KEY` when set. For custom providers, verify the adapter's destination before supplying a credential.
Pi extensions run with the user's process privileges; install only trusted extensions.

## 🚧 Limitations

- Providers without a public quota API (Vertex, Gemini API-key mode, CLIProxyAPI without a management key) degrade to status metrics instead of inventing numbers.
- Google Cloud Code Assist quota endpoints (`cloudcode-pa.googleapis.com`) require OAuth scopes authorized for Cloud Code Assist; tokens scoped only to `generative-language.peruserquota` report an actionable scope hint instead of guessing quota.
- Provider reports are snapshots and may lag the provider's own accounting.
- Fireworks and Baseten expose rated 30-day spend only; balances and caps live in their web consoles.
- MiniMax window counts are historically ambiguous (used vs remaining); contradictory payloads are reported as unavailable rather than guessed.
- Cline balance is micro-USD; the dashboard's credit figure equals `balance / 1,000,000`.
- Kimi Coding and Cline usage-limits rely on provider-owned endpoints that may change without notice.
- A later-loaded extension can still rewrite the final provider payload, so arbitrary third-party payload conflicts cannot be prevented.

## 🗂️ Package layout

```text
pi-myusage/
├── index.ts              # Pi entrypoint: commands, events, timers, statusline, telemetry, Fast routing
├── src/
│   ├── adapters/         # 18 provider adapters (google-ultra.ts, gemini.ts, minimax.ts, glm.ts, providers.ts)
│   ├── auth.ts           # Pure-Node credential resolution, Pi 1.9 OAuth support, stat-cached auth.json
│   ├── match.ts          # Adapter registry and O(1) cached current-model-first matching
│   ├── telemetry.ts      # Live/per-turn token/s speed and cache hit rate tracker
│   ├── codex-fast.ts     # Fast tier rewrite and cost correction (pure logic)
│   ├── format.ts         # Window summaries, bars, relative times
│   ├── http.ts           # fetchJson with timeout/abort, safe error redaction
│   └── types.ts          # Snapshot, metric, adapter, target contracts
└── test/
    ├── pi-ambient.d.ts   # Minimal dev-only ambient types for Pi 1.9 (excluded from npm package)
    └── selfcheck.ts      # Property tests (P1-P10), E2E checks, 18-adapter safety fuzzer & benchmarks (native node)
```

## 🔎 Verify

```bash
npm run verify   # tsc --noEmit (strict, erasableSyntaxOnly) + node test/selfcheck.ts
```

## 📄 License

MIT.
See [`LICENSE`](./LICENSE).
