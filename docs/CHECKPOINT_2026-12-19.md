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
