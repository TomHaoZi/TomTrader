# API reference

Local base: `http://localhost:3100/api`. Responses use JSON and no-store. Errors have an `error` message and appropriate HTTP status. Known instruments with missing upstream values return explicit null/unavailable fields. Currency values retain original instrument currency; no browser credentials are accepted or returned.

## Read endpoints

- `GET /overview?mode=stale|await`: grouped indices, commodities, currencies, clocks and source health. Stale mode returns saved data immediately.
- `GET /quotes?ids=<comma-separated stable IDs>` or `POST /quotes` with `{ "ids": [...] }`: quote snapshots, market status and refresh issues. Maximum 400 IDs.
- `GET /detail?id=equity:US:AAPL`: instrument, snapshot, metadata and issues.
- `GET /bars?id=...&range=3M&interval=1d`: `series`, `issue`, axis timezone and legacy offset metadata. Ranges 1D/5D/1M/3M/6M/YTD/1Y/5Y/MAX. Intervals 1m/5m/15m/1h/1d/1wk/1mo. Invalid values return 400; no history is represented by null series, not invented bars.
- `GET /sparkline?ids=...`: cached small history arrays.
- `GET /search?q=AAPL`: local/vendor search results including symbol, name, exchange, country, currency and asset type. Exact local hits avoid remote discovery latency.
- `GET /resolve?symbol=AAPL&market=US`: stable ID or explicit ambiguous candidates.
- `GET /markets`: exchange reference rows, calculated status and headline snapshots.
- `GET /clock`: UTC trading segments and next boundaries.
- `GET /heatmap?pool=US&period=intraday|5d|1m`: real covered cells, area-weight source, requested/covered count. Pools US/CN/HK/indices; see response/UI for current pool keys.
- `GET /movers?pool=US`: gainers, losers and active instruments within the curated pool, not a claim to cover the full exchange.
- `GET /fx`: reference FX and issues.
- `GET /news?id=...`: original headlines with publisher/time/links. Symbol filter does not inject unrelated general headlines.
- `GET /status`: safe configuration flags (never keys), provider health, cache counts, stream hub state, calendar version and local diagnostics.

## User data

`GET /watchlist` returns groups and snapshots. `POST /watchlist` uses `op`: create(name), rename(groupId,name), delete(groupId), add/remove/pin(groupId,instrumentId), reorder(groupId,ids). Names are 1–80 characters; IDs are validated.

`GET /portfolio?currency=USD` returns positions, totals, covered/uncovered counts and FX provenance. `POST /portfolio` uses add(instrumentId,quantity,averageCost,currency,purchasedAt), update(id, fields), remove(id), import(holdings), export. Dates are actual YYYY-MM-DD dates; quantities/costs must be finite and positive. Holding currency must match trading currency. Exported holdings use the same camelCase contract accepted by import.

`GET /alerts` returns definitions and trigger events. `POST /alerts` uses create(instrumentId,condition,cooldownMinutes), update(id,condition,cooldownMinutes), toggle(id,enabled), delete(id). Conditions: price-above, price-below, change-percent-above, change-percent-below with numeric threshold. Percentage conditions refer to daily return. Cooldown 0–1440 minutes. 52-week conditions return an explicit unsupported error until a usable fundamentals feed is connected.

## Tom Account — paper trading

`GET /paper?currency=USD` returns the simulated **Tom Account** summary: account metadata (`simulated: true`, explicit note), per-currency virtual cash wallets (`balance`, `reserved`, `available`), open positions marked at the latest real quotes (`quantity`, `averageCost`, `last`, `marketValue`, `unrealizedPnl`, `realizedPnl`), open orders, the 100 most recent orders, and totals converted to the display currency (USD, CNY, HKD, JPY, EUR, GBP, KRW, TWD, INR, AUD, BRL) with the FX source/timestamp and a `missingFx` list for currencies that could not be converted.

`POST /paper` uses `op`:

- `place` — `{ instrumentId, side: "buy"|"sell", type: "market"|"limit", quantity, limitPrice? }`. Market orders fill at the latest real quote (`no-quote` rejection if none exists). Limit orders fill immediately when the quote already crosses the limit (at the quote price) and otherwise rest, reserving virtual cash (buy) or shares (sell) until cancelled or until a later real quote crosses. No fees, slippage, margin, short selling or automatic FX conversion. Rejections (`insufficient-cash`, `insufficient-position`, `no-quote`, `bad-quantity`, `bad-limit`, `unknown-instrument`) are recorded with status `rejected` and returned as `{ ok: false, code, message, order, summary }` with HTTP 200 so the ticket can show them inline; malformed requests return HTTP 400.
- `cancel` — `{ id }` cancels an open limit order and releases its reservation.
- `reset` — restores the starting virtual balances and clears simulated positions and orders for Tom Account only.

`place` also accepts `requestId` (16–80 letters, digits, `_` or `-`) and `resetAt` (copy `summary.account.resetAt`, including `null`). When a response is lost, retry the same terms and identifiers to return the original order's current state instead of executing again. Different terms with the same ID return `request-conflict`; an intervening reset returns `account-reset`. A new order needs a new ID. Older clients omitting the ID do not get retry protection. Input validation can reject before a ledger row exists.

`openOrders` is independent of the recent 100-order `orders` window. A visible automatic stream includes working symbols even outside the trading page. This is not an always-on matching service: a price crossing between polls or while the client is closed may be missed. When a covered position lacks a mark, `equityBase`, `positionsBase` and `unrealizedPnlBase` are `null`, not cash-only or zero. Currencies excluded for missing FX are reported separately.

Every fill records the provider, venue timestamp, receive time and data-quality label (`fillSource`). Real mode refuses stale, unavailable or synthetic quotes; a non-stale cached close can price a simulated fill. The separate, explicitly labelled Demo mode uses synthetic quotes only. Browser mutations reject a foreign Origin like the other user-data routes.

## Providers in `GET /status`

`configuration` now also reports `hithinkConfigured` (boolean only — never the key) next to `finnhubConfigured` and `publicFeedsEnabled`. The `providers` array includes `hithink` with its tier (`unverified` unless `HITHINK_FEED_TIER` is set) and a "not configured" error until `HITHINK_FINANCE_API_KEY` is present. It also includes `ths` — the keyless 同花顺 public web source, which needs no key and is enabled whenever `publicFeedsEnabled` is true (default via the committed `.env`); quotes from it carry `provider: "ths"` and tier `unverified`.

Browser user-data mutations reject a foreign Origin. This is local anti-cross-origin protection, not an authentication system.

## Stream

`GET /stream?client=<client-id>` opens SSE JSON frames (quotes, state, alert, heartbeat). `POST /stream/state` replaces the client's ID subscription and pause flag. The browser keeps one stream with a reference count per symbol. Upstream transport is REST polling, not a vendor WebSocket. No claim is made about receiving notifications after the app closes.
