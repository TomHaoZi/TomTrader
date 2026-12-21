# Performance report — 2026-11-08

Measurements are actual local production HTTP reads against a warm SQLite snapshot on 127.0.0.1:3102, Node v22.23.3. Ten sequential requests per endpoint include the entire response body. The reported p95 for ten samples is the largest observed sample; this is a small local benchmark, not a production SLA.

- `/`: median 7.49 ms, observed p95/max 106.88 ms, HTTP 200, 13582 response bytes.
- `/api/overview?mode=stale`: median 9.17 ms, observed p95/max 21.49 ms, HTTP 200, 53649 response bytes.
- `/api/search?q=AAPL`: median 5.76 ms, observed p95/max 13.09 ms, HTTP 200, 1008 response bytes.
- `/api/clock`: median 4.15 ms, observed p95/max 15.06 ms, HTTP 200, 6535 response bytes.
- `/api/status`: median 2.52 ms, observed p95/max 4.29 ms, HTTP 200, 8778 response bytes.

The real overview screenshot was ready after 920 ms including an intentional 700 ms settling wait. This is a measured page/DOM readiness observation with existing cached data, not Lighthouse LCP or a network cold-start guarantee.

The E2E suite restored and rendered 100 securities, reloaded the list, and retained the active group. This establishes functional behavior for that list size; no FPS, heap usage or sustained tick-rate claim is made.

Cache/HTTP design uses memory plus SQLite snapshots, stale-while-refresh, bounded provider waits, deduplicated flights, host pacing/cooldown, one browser stream and visibility-aware work. Historical bars refresh every 15 s for intraday ranges and at most once a minute for daily/weekly ranges in a visible stock detail, preserving the viewed chart position and including missed bars after tab catch-up. No artificial tick-to-candle data is generated.

Five viewport checks recorded zero document overflow. [Raw measurements](evidence/benchmark.json) contain every sample; [browser measurements](evidence/real-acceptance.json) contain widths and page errors. No hardware-independent latency, internet-provider throughput, frame-rate or memory benchmark was fabricated.

## Refresh — 2026-12-21 (lower latency, smoother interactions)

The 2026-11-08 numbers above are kept as the historical baseline. This refresh was measured on the same machine against the production build (`next start`, 127.0.0.1:3100) using the committed free personal feeds and an isolated temporary SQLite database (the user's `data/tomtrader.db` was not opened). Local wall-clock time was Monday early morning: US venues closed, China pre-open — so the live-stream evidence below records cached closed-session quotes, not an open-session tick rate. No open-market tick frequency or vendor-SLA latency is claimed.

**Polling and cache changes**

- Quote TTLs in `src/server/cache.ts`: 3 s while China/Hong Kong venues are open, 5 s for other open venues, 30 min closed. The SSE hub (`src/server/realtime.ts`) now schedules 5 s ticks that adapt to the fastest open venue (3 s CN/HK, 5 s other, ≤60 s when everything is closed; 25 ms coalesced immediate tick after a subscription change or provider refresh).
- Client stream (`src/stores/live.ts`): subscription POST debounce shortened to 40 ms; quote frames are batched per animation frame into a single store commit; snapshots whose visible fields did not change keep their previous object identity so per-row selectors skip re-rendering.
- Eastmoney quote batches raised from 50 to 100 `secids` per request (a single-request check returned 79/80 then 107/120 rows including non-existent codes in 67–152 ms), removing the 1 s host-pacing stall when a watchlist holds >50 CN/HK symbols. Other per-host pacing policies are unchanged.
- Trade page now collects account marks with at most ~2.5 refreshes/s only when a held or open-order instrument's quote actually changes; position/holdings rows and the ticket header subscribe per instrument. Chart range switches keep the existing canvas mounted and labelled with the loaded series' own range while the new range loads.
- Historical bars on a visible stock detail refresh every 15 s for intraday ranges (`1m/5m/15m/1h`) and every 60 s otherwise; the chart canvas persists across range changes and chart-type/volume changes, and crosshair legend updates are coalesced per animation frame.

**HTTP benchmark** (10 sequential requests per endpoint, warm cache; `docs/evidence/benchmark.json`)

- `/`: median 2.97 ms, observed max 27.32 ms, HTTP 200.
- `/api/overview?mode=stale`: median 9.60 ms; the first cold sample was 2013.94 ms because the empty database triggered the documented first-run wait for real vendor quotes, the remaining nine samples were ~6–10 ms.
- `/api/search?q=AAPL`: median 1.06 ms; `/api/clock`: median 1.80 ms; `/api/status`: median 0.82 ms.

**Stream and trading probe** (`npm run measure:latency` → `docs/evidence/latency.json`; simulated paper orders placed on the isolated DB only)

- SSE stream opened with `equity:US:AAPL`: first `quotes` frame in **55 ms** after connect (real cached closed-session quote, provider `eastmoney`, last 337.76, `quality: cached`, exchange timestamp 2026-12-18 US close).
- `/api/quotes?mode=await` for AAPL + 600519 + ^GSPC: 7.6 / 5.4 / 3.7 / 4.2 / 6.0 ms over five calls (cache warm; an earlier cold probe took 1164 ms once for the vendor round trip, then 1.9–2.8 ms).
- `GET /api/paper?currency=USD`: 5.8 / 5.1 / 7.5 / 4.4 / 3.4 ms.
- Simulated market buy 1 AAPL: **6.9 ms** round trip, status `filled`, fill price 337.76 from the eastmoney real quote (recorded fill source includes provider, exchange timestamp and receive time). Resting limit place 4.2 ms, cancel 3.6 ms.
- A second standalone probe measured 103 ms first-frame and 5.3 ms market order round trip; both runs are consistent with local loopback speed plus SQLite.

These are small probes on one machine, not a throughput or latency guarantee. Vendor real-time entitlement remains unverified and shown as such in the UI.
