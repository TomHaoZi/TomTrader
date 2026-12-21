# Latest verification — 2026-11-11 / 1.0.1-rc.2

219 default Vitest passed /12 opt-in live tests skipped;50 production-browser cases passed. Type/lint/build passed. Native failure tests5/5 (isolated development), final DMG independent installed smoke13/13, final independent real CN/HK/US charts/restart and60s single-stream automatic updates passed. Fresh quote coverage remains20 CN /13 HK /38 US /22 indices /5 commodities. Eastmoney historical outage is preserved:33 direct failures; Tencent service fallback restored13/33 plans, with20 explicitly unavailable.

Full current provenance, exact artifacts, evidence and limitations: [repair handoff](REPAIR_HANDOFF_2026-11-11.md). The historical report below is retained; its33/33 history result is **not** the present upstream availability claim.

---

# Test report — 2026-11-08

Environment: macOS, Node v22.23.3, Next.js 16.4.5 production build, installed Google Chrome via Playwright. No market-data API key was configured.

## Final results

- TypeScript: npm run typecheck passed.
- ESLint: npm run lint passed, zero errors and zero warnings.
- Production build: npm run build passed; application pages and dynamic stock/API routes generated.
- Vitest: 163 passed, 12 explicitly skipped, 0 failed, 17 files.
- Unit tests: 132 passed, 0 skipped.
- Integration tests: 31 passed, 12 skipped.
- Playwright: 44 passed, 0 failed, 0 skipped, approximately 1.2 minutes. This suite uses the isolated DEMO provider/database on port 3101.
- Final mobile wrapping follow-up: 4/4 Playwright checks passed after the metadata layout adjustment.
- Official calendar regression command: 8 assertions passed.
- Real personal-feed browser acceptance: 12 screenshots and 12 chart-range interactions passed, zero uncaught page errors. All five target viewport sizes had zero document horizontal overflow.
- Credential boundary: built browser static bundles contain no FINNHUB_API_KEY or X-Finnhub-Token references. No actual key was available for a canary-value leak test.

## What was exercised

Unit coverage includes formatting/currencies, freshness, cache TTL/single-flight, HTTP retry/timeout/cooldown, provider parsers and symbol identity, market calendars/DST/lunch/half days, alert conditions/cooldown, watchlist persistence and actual database-path isolation. Regressions also cover FIFO request-queue draining, GB18030 decoding, raw 429 backoff, finite vendor values, exchange-local historical date windows, slash-form US timestamps and completed-background-response SSE delivery.

Route integration uses explicitly labelled synthetic quotes and test-only FX fixtures. It tests search, bars, metadata, malformed IDs/intervals/bodies, lists, portfolio conversion/import-export, alert updates and the SSE hub. Successful void mutations are asserted as valid JSON, not an accidental 500 after a database write.

Browser journeys cover overview, Cmd/Ctrl+K search, stock detail and all chart types/ranges, watchlist add/remove/create/delete and persistence, theme/language/convention persistence, heatmap, portfolio add/remove, alert trigger history, alert editing/pause, unavailable news in Demo and API resilience. Added checks restore/render a 100-symbol watchlist and assert actual content/chart widths, not only absence of document scrollbars.

## Actual keyless network verification — separate from Demo

`TOMTRADER_PUBLIC_FEEDS=1 npm run verify:free-feeds` used an isolated in-memory database and no persisted quote cache. Eastmoney returned 89/98 mapped quotes; Tencent returned 79/79 eligible quotes. Cross-source comparison recorded 70 shared instruments with prices and timestamp skew; no difference exceeded 1% in this run. This is a consistency sample, not an authoritative exchange audit.

The production routing pipeline recovered nine missing US stocks/ETFs with Tencent. Core coverage: A-shares 20/20, HK equities 13/13, US equities 32/32, US ETFs 6/6, global indices 22/26. Five commodity quotes also succeeded. All 33 historical requests passed: 1D/5D/1M/1Y for 600519, 00700 and AAPL, plus 1M for 21 indices. These are real HTTP responses, not mock-provider assertions. The curated universe is not full-market coverage.

Yahoo returned 429 and was put in backoff; Russell 2000, VIX, TOPIX and Nifty 50 did not receive quotes. Six trading-FX quote instruments also remained unavailable (the separate daily reference-FX path is unaffected). Other international stocks outside the requested CN/HK/US scope are not claimed as verified. The 12 legacy optional live-vendor checks remain skipped in the default suite; they are not counted as passed. No official API account/key or real-time entitlement was tested.

`tools/verify-free-app.mts` then targeted a fresh dedicated SQLite database on production port 3102: cold-start SSE delivered a newly fetched quote in 238ms, five fresh quotes passed source/tier/receive-time checks (including Tencent BRK-B fallback), and four historical API series passed. `tools/acceptance.mts` checked 12 real browser chart combinations across CN/HK/US (1D/5D/1M/1Y), captured 12 screens, and found zero page errors/viewport overflow. Sunday prints are labelled closed-session cache with actual source dates; fresh receipt is not claimed as fresh exchange activity.

## External limits

No documented public-feed delay or uptime SLA is known. Every public-source tier remains unverified. Browser Demo tests verify interactions, not financial prices. No sustained open-session load, complete market coverage, or official exchange-wide live feed is claimed.

## Evidence

Machine-readable results: [Vitest](evidence/vitest.json), [Playwright](evidence/playwright.json), [real acceptance](evidence/real-acceptance.json), [keyless network](evidence/free-feeds.json), [fresh production APIs/SSE](evidence/free-app.json), [news](evidence/news.json). CLI output is archived under evidence/. Current free-feed screenshots use the dedicated free-acceptance database on port 3102 with no portfolio mutations. Browser mutation tests use the separate Demo database on 3101. The user's original portfolio is untouched by these checks.

## Tiger-style restyle, Tom Account paper trading and 同花顺 adapter — 2026-12-19

- **TypeScript** `tsc --noEmit`: clean.
- **ESLint** `npm run lint` (src, tests, tools, desktop): 0 errors, 0 warnings.
- **Vitest**: 30 files, **236 passed**, 12 optional live-vendor checks skipped. New suites: `tests/unit/paper.test.ts` (10 tests: default Tom Account, market fill at real quote, cost averaging, realised P&L, rejection records, insufficient cash/position, no-quote rejection, limit reservation/fill/cancel, sell-limit share reservation, reset, missing-FX reporting) and `tests/unit/hithink.test.ts` (7 tests: thscode derivation, ms→s snapshot mapping, bar parsing, documented error-code mapping, no-key behaviour, tier default). All tests run offline with `fetch` stubbed where FX could reach the network.
- **Production build**: succeeded (Next.js 16.4.5 Turbopack); new routes `/trade` and `/api/paper`. (The `@next/swc-darwin-arm64` native binary in `node_modules` was missing on this machine and was reinstalled from npm before the build; no source change was needed.)
- **Playwright**: **55 passed** (desktop + mobile), including `tests/e2e/trade.spec.ts` (3 journeys) and screenshot tests 18–19. Evidence rewritten to `docs/evidence/playwright.json`.
- **Real-feed acceptance** (`tools/acceptance.mts` against production port 3102, personal public feeds): 13 screenshots, 0 page errors, 0 horizontal overflow at all five viewports, 12/12 CN/HK/US chart-range checks; evidence in `docs/evidence/real-acceptance.json`.
- **Not verified:** the 同花顺 adapter against a live API key (none configured); it reports `HITHINK_FINANCE_API_KEY not configured` in `/api/status` and Settings. Public-feed latency remains `unverified` as before.

## Zero-key 同花顺 public source and zero-config defaults — 2026-12-19 (follow-up)

- **Why:** the user asked that nothing require a key and that the app work immediately after download, with a completely free method. The official Hithink Financial-API has no anonymous tier (key or 同花顺 APP OAuth), and a bundled key would be a leaked credential, so the free path is the keyless public 同花顺 web endpoints (`src/server/providers/ths.ts`) plus the existing keyless stack, with the committed `.env` turning public feeds on by default.
- **Live verification** (`TOMTRADER_PUBLIC_FEEDS=1 npx tsx tools/verify-ths.mts` → `docs/evidence/ths-keyless.json`): 8/8 同花顺 quotes in 5.6 s (600519, 300750, 000858, SSE Composite, CSI 300, STAR 50, SZSE Component, ChiNext) matched Eastmoney exactly — 0.0000% price difference, volume difference ≤ 0.0001%. History for 600519: 1M daily 22 bars, 1Y daily 242 bars (both 0.0000% close difference vs Eastmoney 前复权), 5Y weekly 255 bars, MAX monthly 120 bars. No key, no cookies, no persisted quotes.
- **TypeScript** clean; **ESLint** 0 errors / 0 warnings.
- **Vitest**: 32 files, **246 passed**, 12 optional live-vendor checks skipped. New: `tests/unit/ths.test.ts` (8 tests: code mapping, JSONP unwrap, realhead field mapping and Beijing timestamp, index raw/market-cap handling, line parsing, public-feeds gate, per-symbol fetch with 404 skip and rate-limit stop, daily/weekly history and unsupported range refusals) and `tests/unit/ths-routing.test.ts` (2 tests: route order `eastmoney → tencent → ths → yahoo` for CN only; failover quotes and history to `ths` when Eastmoney and Tencent fail).
- **Production build**: succeeded.
- **Playwright**: 55 passed after rewording the `ths` Settings note so the existing provider-name assertion stays unambiguous.
- **Zero-config check**: `@next/env` `loadEnvConfig` on a directory containing only the committed `.env` yields `TOMTRADER_PUBLIC_FEEDS=1`, `TOMTRADER_DATA_MODE=personal`, `TOMTRADER_DEMO=0`; explicit process environment and `.env.local` still win (verified by the e2e suite running with `TOMTRADER_PUBLIC_FEEDS=0` in demo mode).
- **Not verified:** the official keyed Hithink adapter against a live key (still none configured); `ths` endpoints are unofficial and may change or rate-limit without notice. The real-feed screenshot/acceptance run (`tools/acceptance.mts`, `docs/evidence/real-acceptance.json`) was not re-run after this follow-up; its earlier capture still covers the same layout (the only UI difference is one text row in Settings when public feeds are on).

## Interaction smoothness, order flow and lower data latency — 2026-12-21

- **TypeScript** `npm run typecheck`: clean (`docs/evidence/typecheck.txt`).
- **ESLint** `npm run lint`: 0 errors, 0 warnings (`docs/evidence/lint.txt`).
- **Vitest**: 32 files, **246 passed**, 12 optional live-vendor checks skipped, 0 failed (`docs/evidence/tests.txt`, `docs/evidence/vitest.json`). The live-client test now advances the animation-frame timer to account for intentional per-frame batching and also asserts the newer stream quote is applied.
- **Production build**: succeeded (`docs/evidence/build.txt`).
- **Playwright**: **56 passed** (55 previous journeys + 1 new Tom Account journey) in ~1.6 min against the isolated DEMO database on 3101 (`docs/evidence/e2e.txt`, `docs/evidence/playwright.json`). New test: Enter-to-submit fills a market order, switching to Limit pre-fills the last price, the position row's Sell action selects symbol/side and Max sizes to the holding, and a subsequent sell clears the position.
- **Updated chart test** (`tests/e2e/async-resilience.spec.ts`): while a new range request is held, the chart stays mounted with the previous range's own `aria-label` (never relabelled as the pending range) and shows the `chart-updating` pill; after release it switches to the new range label and the pill disappears.
- **Real-feed latency probe** (`TT_PROBE_ORDERS=1 npm run measure:latency`, production build, free personal feeds, isolated temp DB): SSE first frame 55 ms; `GET /api/paper` 3.4–7.5 ms; simulated market buy filled at the real eastmoney AAPL quote in 6.9 ms; resting limit 4.2 ms; cancel 3.6 ms. Full output in `docs/evidence/latency.json` and summarized in `docs/PERFORMANCE_REPORT.md`.
- **HTTP benchmark refreshed**: `docs/evidence/benchmark.json` (see PERFORMANCE_REPORT.md for per-endpoint medians and the cold-first-run outlier).
- **Environment caveat:** the probe ran while US venues were closed and CN was pre-open, so it verifies first-frame delivery, cache/vendor round trips and order execution mechanics — not an open-market tick cadence or vendor delay guarantee. Public-feed tiers remain `unverified`.
- **What changed for users:** lower quote TTLs and faster poll cadence while open; per-frame client batching and stable snapshot identity so unchanged rows do not re-render; Eastmoney batches up to 100 symbols per request; the Tom Account page keeps marks/P&L live, supports Enter-to-submit, 25/50/75/Max sizing, limit-price prefill, one-click Sell from a position row, cached number formatters and a double-submit guard; risk metrics refresh without a reload; stock detail keeps one chart canvas across range changes, shows an updating indicator, refreshes intraday bars every 15 s, and subscribes only to its own instrument; ticker tape, context-panel market rows, overview board rows and watchlist preview rows are isolated so only changed quotes re-render.
