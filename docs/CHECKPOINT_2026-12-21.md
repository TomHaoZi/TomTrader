# Checkpoint — 2026-12-21 (interaction smoothness, order flow, lower latency)

Durable, sanitized resume notes. Nothing here contains credentials.

## Request handled
User asked for: comprehensively optimize all interactions to be extremely smooth, make buy/sell order placement work properly, lower data latency, then upload to GitHub. A multi-agent workflow audit was attempted (`tomtrader-smoothness-audit`) but every agent was rejected with HTTP 429 `model_concurrency_exceeded` (limit 3); work continued directly in the main session.

## What changed
- **Server latency:** `src/server/cache.ts` — `quoteOpen` 15 s → 5 s, `quoteOpenCn` 8 s → 3 s (closed stays 30 min). `src/server/realtime.ts` — hub tick 15 s → 5 s, adaptive `desiredInterval` (3 s CN/HK open, 5 s other open, ≤60 s closed), immediate tick coalescing 60 ms → 25 ms. `src/server/providers/eastmoney.ts` — quote batch 50 → 100 `secids` (live-tested 80 and 120-symbol queries). Host policies in `src/server/http.ts` unchanged.
- **Client stream:** `src/stores/live.ts` — subscription debounce 120 → 40 ms, per-animation-frame batching of SSE quote frames, `primeSnapshots` skip-if-unchanged with instrument/quote/status/sparkline field comparison and identity preservation. `tests/unit/live-client.test.ts` updated for batching plus assertion of new quote value.
- **Tom Account trade page:** `src/app/(app)/trade/page.tsx` — live summary refresh (~400 ms throttle, only when tracked quotes change, sequence-guarded), per-instrument selectors, form with Enter-to-submit and double-submit ref guard, 25/50/75/Max quick sizing, limit-price prefill from live last, position-row Sell action (select + sell side + scroll/focus), error-clears-on-edit, cached number/time formatters; new `trade.maxQty`, `trade.sellable`, `trade.enterHint` keys in `src/lib/i18n.ts` (en/zh).
- **Stock detail + chart:** `src/app/(app)/stocks/[symbol]/StockDetail.tsx` — own-snapshot selector, `keepData` bars, 15 s intraday / 60 s other refresh. `src/app/(app)/stocks/[symbol]/page.tsx` — key by resolved instrument. `src/components/charts/PriceChart.tsx` — persistent host, range label from loaded series, updating pill (`data-testid="chart-updating"`), `applyOptions` for time/locale/intraday, cached tick formatters, Map crosshair lookup, per-frame legend coalescing. Updated `tests/e2e/async-resilience.spec.ts` to match (old chart preserved with old range label, never relabelled as pending range).
- **Render isolation:** Overview paint cache (`WeakMap`) + per-id watchlist preview rows, memoised TickerTape items + Sparkline, boolean selector in DemoBanner, per-headline rows in ContextPanel market panel, restored TopBar search prefetch.
- **New tooling/tests:** `tools/measure-latency.mts` + `npm run measure:latency` (read-only by default; `TT_PROBE_ORDERS=1` places one simulated fill + resting/cancelled limit on the target DB, no reset); `tests/e2e/trade.spec.ts` new journey for Enter/limit prefill/Max/position sell.

## Verified on this machine (2026-12-21)
- `npm run typecheck` clean; `npm run lint` 0/0; Vitest 32 files, 246 passed, 12 skipped; `npm run build` OK; Playwright 56 passed (~1.6 min, DEMO DB on 3101).
- Evidence refreshed: `docs/evidence/{typecheck.txt,lint.txt,tests.txt,vitest.json,build.txt,e2e.txt,playwright.json,benchmark.json,latency.json}`.
- Latency probe (production build, free personal feeds, isolated `/tmp` DB, venues closed/pre-open): SSE first `quotes` frame 55 ms (real cached eastmoney AAPL 337.76); `GET /api/paper` 3.4–7.5 ms; simulated market buy 6.9 ms filled at real quote; limit 4.2 ms; cancel 3.6 ms. `/api/overview?mode=stale` warm ~6–10 ms (cold first sample 2014 ms due to documented first-run vendor wait).
- Temp server and `/tmp/tt-latency*` files removed; user's `data/tomtrader.db` untouched.

## Open / next
- Open-market tick cadence (CN/HK 3 s, US 5 s) and vendor delay remain unverified against an open exchange session; the UI keeps honest Delayed/Cached/unverified labels. Consider re-running `npm run verify:free-feeds` / `npm run measure:latency` during CN or US trading hours.
- Official keyed `hithink` adapter still not live-tested (no key configured).
- macOS release: built `TomTrader-1.0.1-rc.3-mac-arm64.dmg` / `.zip` from commit `33758d6`, installed-from-DMG smoke passed (13 checks), checksums/manifest verified (ad-hoc signed, not notarized), and published as GitHub release `macos-1.0.1-rc.3` (latest) with 4 assets. The older `macos-1.0.1-rc.2` release remains available but predates these changes.
