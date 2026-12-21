# Market data providers — checked 2026-11-08 (Hithink sections added 2026-12-19)

## 同花顺 keyless public web source (`ths`) — free, no key, added 2026-12-19

The official Hithink Financial-API above has **no anonymous tier**: every key is issued to an account at fuyao.aicubes.cn (or via the CLI's 同花顺 APP OAuth scan), so it cannot be "just downloaded and used" without the end user registering. Bundling one key into a public client would leak a credential and is not permitted. Instead, TomTrader reads the same public JSONP resources the 同花顺 stock pages load in a browser (`d.10jqka.com.cn`) — no key, no login, no cookie/`hexin-v` token computation, and no retry around a refusal (`src/server/providers/ths.ts`). It is enabled by the same `TOMTRADER_PUBLIC_FEEDS=1` switch as Eastmoney/Tencent/Yahoo, which is now on by default for local personal use.

Live contract (verified 2026-12-19, no key/cookies, plain GET with `Referer: https://stockpage.10jqka.com.cn/`):

| Capability | Endpoint | Notes |
|---|---|---|
| Quotes | `GET /v6/realhead/{code}/last.js` | JSONP `quotebridge_v6_realhead_{code}_last({items:{…},name,updateTime})`; one request per symbol |
| Daily history | `GET /v6/line/{code}/01/last{N}.js` | rows `YYYYMMDD,open,high,low,close,volume,…`; 前复权 for securities, raw for indices; volume in shares |
| Weekly history | `GET /v6/line/{code}/11/last.js` | same row shape; used for 5Y |
| Monthly history | `GET /v6/line/{code}/21/last.js` | same row shape; used for MAX |

- Codes: `hs_` + six-digit A-share/ETF symbol for CNE (`6…`, ETF `5…`, STAR `688…`) and XSHE (`0…`, `3…`, ETF `1…`); indices use verified mapped codes `hs_1A0001` (SSE Composite), `hs_1B0300` (CSI 300), `hs_1B0688` (STAR 50) and `hs_399001` / `hs_399006` for Shenzhen indices. Anything outside this is refused, not guessed. HK/US codes 404 on this host and stay with the other adapters.
- Quote fields decoded by cross-checking 600519 and all five CN indices: `6` previous close, `7` open, `8` high, `9` low, `10` last, `13` volume (shares), `19` turnover, `264648` change, `199112` change %, `3475914` total market cap (securities only; never shown for indices), `updateTime` is Beijing time (`Asia/Shanghai`), converted to epoch seconds. Missing values stay null.
- Measured agreement ([docs/evidence/ths-keyless.json](evidence/ths-keyless.json), `npm run verify:ths`): 8/8 quotes (600519, 300750, 000858 + SSE Composite, CSI 300, STAR 50, SZSE Component, ChiNext) matched Eastmoney exactly (0.0000% price difference, volume difference ≤ 0.0001% from rounding). 600519 history: 1Y daily 242 bars and 1M daily 22 bars matched Eastmoney's 前复权 close to 0.0000%; 5Y weekly 255 bars; MAX monthly 120 bars (very old forward-adjusted monthly rows whose adjusted low ≤ 0 are dropped, never clamped).
- Routing: for CN instruments the order is official key `hithink` (if configured) → Eastmoney → Tencent → **`ths`** → Yahoo. Because `ths` is one request per symbol, it sits after the batched feeds as a keyless failover and a single `getQuotes` call is capped at 8 symbols (the rest continue to the next provider). History: 1M–1Y daily, 3M–MAX weekly, 1Y–MAX monthly for CN instruments.
- Host policy: `d.10jqka.com.cn` is strictly serial (1 concurrent, ≥800 ms between request starts, 60 s base penalty, 180 s cap on repeated 403/429). No concurrency tricks, no token generation, no alternate domains.
- Tier stays `unverified` — the endpoint documents no latency. In Settings it appears as “同花顺行情 (keyless public web endpoints)” with that note; the provider badge reads 同花顺 / Hithink.
- Same caveat as every keyless source: these are public website endpoints with no availability contract and no verified redistribution right. If they change or refuse requests, the app shows the cached/unavailable state honestly and Eastmoney/Tencent/Yahoo remain the primary keyless stack.

## 同花顺金融数据 (Hithink Financial-API) — official, keyed, added 2026-12-19

同花顺 open-sourced their official data service at [Hithink-Tech-Org/Financial-API](https://github.com/Hithink-Tech-Org/Financial-API) (created 2026-06-09). TomTrader ships an adapter for its public REST surface (`src/server/providers/hithink.ts`), enabled only when `HITHINK_FINANCE_API_KEY` is set in the server environment. Keys are created at <https://fuyao.aicubes.cn/admin/>; **no key was configured on this machine, so the adapter is wired, unit-tested with fixtures, and listed as "not configured" in Settings — it has not been exercised against a live key.**

Contract implemented (per the repository's `docs/api/` as read on 2026-12-19):

| Capability | Endpoint | Notes |
|---|---|---|
| A-share snapshot quotes | `GET /api/a-share/prices/snapshot?thscodes=600519.SH,...` | batch by thscode, stocks only |
| A-share index snapshot quotes | `GET /api/a-share-index/prices/snapshot?thscodes=000001.SH,...` | SSE/SZSE/THS indices |
| A-share daily history | `GET /api/a-share/prices/historical` (`interval=1d`, `adjust=forward`) | requested for 1M–1Y ranges; 5Y/MAX/intraday fail over to another source |
| A-share index daily history | `GET /api/a-share-index/prices/historical` | indices have no adjustment |
| Ticker search | `GET /api/meta/tickers/search?q=...&asset_type=a-share,a-share-index` | used in the ⌘K palette when a key exists |

- Auth: `X-api-key` header. Success requires HTTP 200 **and** envelope `code == 0`. Millisecond vendor timestamps are converted to epoch seconds; percent fields are already percentages; volume is in shares; null prices are dropped, never zero-filled.
- Business errors are mapped from the documented table: `2001/2003` → `no-key`, `2004/3004/1xxx` → `unsupported`, `3001/3002` → `not-found`, `4001` (HTTP 429) → `rate-limited` (with a long back-off when the message is `daily_limited`), `5xxx` → retryable `network`.
- **Coverage limits are the vendor's public scope**: minute bars, tick, Level-2, Hong Kong and US quotes, macro data and news article bodies are outside the public REST API. The adapter refuses those requests with `unsupported` instead of substituting another endpoint under the same label. ETFs (fund domain) are not routed to this adapter.
- Latency is **not documented** in the public contract; the tier stays `unverified` unless the operator sets `HITHINK_FEED_TIER` to the tier their account documentation actually promises. The vendor's own data timestamp is used as the exchange timestamp, so the freshness classifier still measures real lag; the adapter never claims real-time.
- Host policy: `fuyao.aicubes.cn` is serialized (1 concurrent, ≥500 ms between starts) with 30 s base penalty and a 120 s cap on repeated 429s; the vendor asks callers to lower concurrency and back off on rate limits.
- Routing: when configured, Hithink is the first-choice provider for CN equities and CN indices (official data), ahead of Eastmoney/Tencent/Yahoo failover. Without a key it is skipped entirely.

## Connected implementation

Finnhub official API adapter uses `/api/v1/quote`, with server-only `FINNHUB_API_KEY` in `X-Finnhub-Token`. The shipped adapter requests US equities/ETFs only. Missing OHLC/change/volume fields remain null. It does not assume international indices, historical candles, company profiles or push subscriptions are included. Requests are serial and start at least 2.1 seconds apart. Vendor Retry-After takes precedence.

No key was available for this handoff. Endpoint documentation and pricing pages are JavaScript applications and did not yield readable plan tables in the research tool, so current free limits, account entitlement and latency were **not verified**. Do not infer a pricing tier from the adapter existing. The API's response schema was cross-checked with the provider's official SDK model. `FINNHUB_FEED_TIER=unverified` remains the default; change only from actual account documentation.

Sources: [Finnhub quote docs](https://finnhub.io/docs/api/quote), [pricing](https://finnhub.io/pricing), [official Quote model](https://github.com/Finnhub-Stock-API/finnhub-go/blob/master/docs/Quote.md?plain=1), [authentication discussion in official project](https://github.com/finnhubio/Finnhub-API/issues/301).

## Keyless local personal adapters

The user explicitly selected free local personal use on 2026-11-08. This installation enables `TOMTRADER_PUBLIC_FEEDS=1`, `TOMTRADER_DATA_MODE=personal`, `TOMTRADER_DEMO=0` in gitignored `.env.local`. Since 2026-12-19 the repository also commits a non-secret `.env` with those same values, so a fresh download runs with real free feeds immediately and no key or configuration step; real environment variables and `.env.local` still take precedence, and `TOMTRADER_PUBLIC_FEEDS=0` turns the keyless adapters off. The desktop app asks for the same consent once on first launch (personal mode = keyless public feeds on; demo mode = synthetic; official mode = own key only). No API key, subscription, Python sidecar or paid service is required.

Routing is Eastmoney first for mapped securities/indices, Tencent for quote gaps, the keyless 同花顺 public endpoints (`ths`) as the next CN failover, then Yahoo as a best-effort fallback. Optional official Hithink/Finnhub keys take priority when configured. Tencent supplies quotes, not history. Yahoo returned HTTP 429 in this test; the adapter backs off for 30 minutes without trying an alternative authentication path. No IP rotation or access-control workaround is implemented. Instrument-specific missing data does not incorrectly disable an otherwise working provider.

Actual clean-memory network run: Eastmoney returned 89/98 requested mapped quotes; Tencent returned 79/79 eligible quotes. The service recovered nine missing US securities/ETFs through Tencent. Final coverage: 20 A-shares, 13 HK equities, 32 US equities, six US ETFs, five commodities, 22/26 global indices. All 33 tested Eastmoney historical requests succeeded: four ranges each for 600519/00700/AAPL, plus 21 index month histories. Six FX trading-quote instruments and Russell 2000/VIX/TOPIX/Nifty 50 remain unavailable; daily reference FX is a separate capability. This is a curated universe, not a market-wide completeness claim. [Full results](evidence/free-feeds.json).

All public quotes/history retain tier `unverified`. No fixed delay is invented from request success or the time between requests. Source date/time and local receipt time are distinct. The tested Sunday response contains earlier session prints. Daily histories declare forward/dividend adjustment; intraday bars are raw. Public website endpoints have no verified availability contract or global real-time entitlement; this local personal configuration does not establish redistribution rights.

Host requests are serialized with at least one second between starts, bounded queue deadlines, explicit retries/cooldowns and vendor Retry-After respected. The queue now reserves slots before waking each waiter, preventing stalled concurrent chart loads. Tencent GB18030 decoding and US exchange-local timestamps are verified. Shared SSE subscriptions receive completed background responses immediately rather than waiting for the next closed-market poll.

## Open reference data

[ExchangeRate-API Open Access](https://www.exchangerate-api.com/docs/free) supplies USD reference rates via open.er-api.com. These are daily reference values, labeled end-of-day, not executable FX. Attribution links are provided in the portfolio. Same-currency valuation does not require FX. Missing pairs never become an implicit 1:1 conversion.

[Federal Reserve press-release RSS](https://www.federalreserve.gov/feeds/press_all.xml) supplies official policy releases. Original titles, dates, publisher and URLs are retained. No fabricated news, article bodies or generated summaries are included. External wire/per-symbol feeds require the public-feed rights switch.

## Alternatives evaluated

[Twelve Data individual pricing](https://twelvedata.com/pricing) and [credits](https://support.twelvedata.com/en/articles/5615854-credits) describe credit-weighted endpoints; the checked credit documentation states an 800 daily Basic quota, and batched symbols still consume individual credits. [Usage guidance](https://support.twelvedata.com/en/articles/5332349-commercial-and-personal-usage) distinguishes personal/internal, display, AI and portfolio rights. A free key must not be assumed to authorize this terminal's complete use. No adapter or plan purchase was activated.

[Massive documentation](https://massive.com/docs), [Alpha Vantage](https://www.alphavantage.co/documentation/), [FMP](https://site.financialmodelingprep.com/developer/docs), and [Nasdaq Data Link](https://docs.data.nasdaq.com/) remain alternatives, not connected providers. Their exact current packages and redistribution rights were not verified for this account; no price, coverage or free-real-time claim is made.

## Honest limits

No subscription was purchased, no cloud service was provisioned and no app was deployed publicly. Obtaining exchange-licensed global real-time data remains an external entitlement dependency. A Finnhub quote key alone does not make the entire global/history product live.

## Follow-up: free tiers and open-source implementations (2026-11-08)

No API key does not mean a paid subscription is required. There are both keyless community adapters and official zero-cost accounts. This research inspected repository source, not just project descriptions. The later user-authorized keyless implementation and network evidence are recorded above; no official live account was tested.

### Keyless community implementations

- [Ghostfolio Yahoo service](https://github.com/ghostfolio/ghostfolio/blob/main/apps/api/src/services/data-provider/yahoo-finance/yahoo-finance.service.ts) actually imports `yahoo-finance2`, marks Yahoo as non-premium, and implements quotes, history and search through that library. [yahoo-finance2](https://github.com/gadicc/yahoo-finance2) fits TomTrader's Node/TypeScript runtime; it is an unofficial wrapper with no vendor availability guarantee.
- [OpenBB provider documentation](https://docs.openbb.co/odp/v4/python/extensions/providers) lists `openbb-yfinance` without a key. The [yfinance README](https://github.com/ranaroussi/yfinance) describes research/education and personal-use scope, and refers users to Yahoo's underlying terms. A wrapper license is not a separate data license.
- [AKShare overview](https://akshare.akfamily.xyz/introduction.html) identifies Eastmoney, Sina and exchange websites as underlying public sources and limits its intended data/interface use to academic research. Its source tree contains A-share, Hong Kong and US quote/history adapters. [AKTools](https://github.com/akfamily/aktools) can expose AKShare over local HTTP, so a Python library can still serve a TypeScript frontend.
- [efinance stock source](https://github.com/Micro-sheep/efinance/blob/main/efinance/stock/getter.py) implements current quotes/history and references Eastmoney endpoints. [easyquotation's Tencent adapter](https://github.com/shidenggui/easyquotation/blob/master/easyquotation/tencent.py) reads `qt.gtimg.cn` and parses its quote fields. These overlap with TomTrader's inherited web adapters rather than representing new independently licensed exchange feeds.

These are useful zero-cost research implementation references. Their upstream display/storage scope and present network availability must still be checked separately; neither commercial redistribution nor uniform global real-time latency is established by an open-source README. No attempt was made to bypass access controls or rate limits.

### Official free accounts

- [Alpaca Basic documentation](https://docs.alpaca.markets/us/v1.1/docs/about-market-data-api): zero-cost Basic plan for eligible accounts; US stocks/ETFs, IEX real-time coverage, 30 WebSocket symbols, historical data since 2016, 200 historical calls/minute, and a recent-history restriction stated in the plan. [FAQ](https://docs.alpaca.markets/us/docs/market-data-faq) distinguishes IEX from the consolidated SIP feed and explains delayed historical queries. This is a promising official US-data option after free account/key registration; it is not full-US consolidated live coverage or global-index coverage. No trading integration is needed for a read-only data adapter.
- [Alpha Vantage support](https://www.alphavantage.co/support/api-key/): ordinary free allowance is 25 requests/day; verified open-source/education projects can apply for additional access. Approval is not automatic. Official support identifies current/15-minute-delayed US quotes as premium data, so the ordinary free tier is not a good default refresh engine for this terminal.
- [Twelve Data pricing](https://twelvedata.com/pricing): Basic is $0, 8 API credits/minute and 800/day; the page explicitly says internal non-display usage and trial WebSocket credits. It should not be assumed to authorize TomTrader's visual dashboard. Symbol batching still has credit weights. [Usage guidance](https://support.twelvedata.com/en/articles/5332349-commercial-and-personal-usage) distinguishes personal, business and derived-data rights.

Practical direction: retain a zero-cost local research path with clear source/delay/error labels, borrow maintained adapter patterns from Ghostfolio/OpenBB and the Chinese-source libraries, and prefer an official free account such as Alpaca for US data when available. No purchase is needed to evaluate those options. A paid universal global real-time feed is not a prerequisite for continuing the application, but it must not be implied by these free alternatives.

## Live polling cadence (2026-12-21)

While a venue is open, the SSE hub refreshes quotes on a 3 s cadence when China/Hong Kong venues are in session and 5 s when other venues are open; when every subscribed venue is closed it backs off to the next opening boundary capped at 60 s. Quote cache TTLs match (3 s CN/HK open, 5 s other open, 30 min closed). Eastmoney batches up to 100 `secids` per request; Tencent stays at 50, 同花顺 at 8 symbols per call, and all per-host spacing/concurrency/cooldown policies in `src/server/http.ts` are unchanged. These cadences are local polling intervals, not a claim about vendor delay or real-time entitlement.
