# Checkpoint — 2026-12-19 (Tiger-style UI, Tom Account, 同花顺 adapter)

Durable, sanitized resume notes. Nothing here contains credentials.

## What changed
- UI restyled to follow Tiger Trade: orange accent, rounded `.tt-card` cards, filled `.tt-pill` percentage badges, bold numerals, icon bottom tabs, new `/trade` page. Tokens in `src/app/globals.css`; rationale in `docs/DESIGN_SYSTEM.md`. No Tiger logos or protected assets are used.
- **Tom Account** paper-trading account is created by default (SQLite schema v2, additive migration): `src/server/paper.ts`, `src/app/api/paper/route.ts`, `src/app/(app)/trade/page.tsx`. Simulated only; fills at real quotes; no broker connection; no fees/slippage/margin/short/FX auto-conversion.
- **同花顺金融数据 (Hithink Financial-API)** adapter: `src/server/providers/hithink.ts`, host policy `fuyao.aicubes.cn`, status flag `hithinkConfigured`. Requires `HITHINK_FINANCE_API_KEY` from https://fuyao.aicubes.cn/admin/ — **not configured** on this machine, so it is wired but has not been called live. Set the key in gitignored `.env.local` (server-only) to activate; then verify with `npm run verify:free-feeds`-style spot checks before trusting it. Coverage: A-share stocks and indices only (snapshot, daily 1M–1Y history, search).

## Verified on this machine (2026-12-19)
- `npx tsc --noEmit` clean; `npm run lint` 0 problems; `npm run build` OK.
- Vitest: 30 files, 236 passed, 12 skipped (new: `tests/unit/paper.test.ts`, `tests/unit/hithink.test.ts`).
- Playwright: 55 passed (`tests/e2e/trade.spec.ts` added; screenshots 18–19 added). Demo DB on 3101 is wiped per run.
- Real acceptance (`tools/acceptance.mts`, port 3102, personal feeds): 13 screenshots in `docs/screenshots/real/`, 0 page errors, 0 overflow at five viewports, 12/12 chart checks. `docs/evidence/real-acceptance.json` refreshed.
- Note: `node_modules/@next/swc-darwin-arm64` was missing its `.node` binary and was reinstalled with `npm install --no-save --force @next/swc-darwin-arm64@16.4.5`; no source change required.

## Open / next
- Get a 同花顺 API key and set `HITHINK_FINANCE_API_KEY` (+ `HITHINK_FEED_TIER` only if the account documentation states a latency) in `.env.local`, then re-run `verify` tools against live data.
- No real-money trading exists by design; Tom Account is simulation.

## Zero-key, zero-config follow-up (same day)
- User asked for a completely free setup where end users provide no key and the app works right after download. The official Hithink API has no anonymous tier, so a keyless **同花顺 public web** adapter (`ths`, `src/server/providers/ths.ts`) was added: `d.10jqka.com.cn` `/v6/realhead/{code}/last.js` and `/v6/line/{code}/{01|11|21}/last[N].js`, gated by `TOMTRADER_PUBLIC_FEEDS`, tier `unverified`, serial ≥800 ms, ≤8 symbols per call, CN instruments only, routed `eastmoney → tencent → ths → yahoo` (keyed `hithink` stays first if configured).
- Committed non-secret `.env` now ships `TOMTRADER_DATA_MODE=personal`, `TOMTRADER_PUBLIC_FEEDS=1`, `TOMTRADER_DEMO=0` so a fresh download runs with real free feeds and no configuration; `.env.example` matches. `.env.local` and real env override; desktop demo/official modes still pass `0`.
- Verified live (`npm run verify:ths` → `docs/evidence/ths-keyless.json`): 8/8 quotes matched Eastmoney exactly (0.0000% price diff), 600519 1M/1Y daily closes matched 0.0000%, weekly/monthly history parsed. Unit tests: `tests/unit/ths.test.ts` (8), `tests/unit/ths-routing.test.ts` (2). Vitest 246 passed / 12 skipped; typecheck, lint, build clean; Playwright 55 passed.
- Still open: official keyed `hithink` adapter is not live-tested (no key); `ths` is an unofficial endpoint and can change or refuse requests.
