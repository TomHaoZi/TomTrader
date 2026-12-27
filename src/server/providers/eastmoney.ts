import { EXCHANGES } from '../exchanges';
import { fetchJson, hostHealthSnapshot } from '../http';
import { utcFromLocalDate, zoned } from '../marketstatus';
import type {Bar,
BarInterval,
BarRange,
Bars,
CapabilityResult,
FeedTier,
Instrument,
MarketCode,
Quote,
SearchResult,
AssetType,
CurrencyCode,
ExchangeCode,InstrumentMetadata} from '../types';
import { err,ok } from '../types';
import { publicFeedsEnabled } from './access';
import {symbolFor,type MarketDataProvider} from './provider';
import {currencyForMarket,hkCounterCurrency,makeInstrumentId} from '../vendorsymbols';

/**
 * Eastmoney (东方财富) adapter — curated A-shares, Hong Kong, US and global indices.
 *
 * These are the same public JSON endpoints the Eastmoney web client uses.
 * Used as a keyless source with per-session timestamps. Notes on accuracy:
 *
 *  - A-share volume from `ulist.np` and `kline` is quoted in 手 (lots of 100
 *    shares); HK volume is quoted in shares. Both are normalised to shares here
 *    and cross-checked against a second source in `tools/verify-universe.ts`.
 *  - `fqt=1` returns 前复权 (forward-adjusted) prices, which fold in dividends
 *    as well as splits. That is declared on the Bars object, never hidden.
 *  - No documented latency ⇒ tier `unverified` ⇒ no "Real-time" badge.
 */

const ULIST = 'https://push2.eastmoney.com/api/qt/ulist.np/get';
const STOCK_GET = 'https://push2.eastmoney.com/api/qt/stock/get';
const KLINE = 'https://push2his.eastmoney.com/api/qt/stock/kline/get';
const TRENDS = 'https://push2his.eastmoney.com/api/qt/stock/trends2/get';

const QUOTE_FIELDS = 'f1,f2,f3,f4,f5,f6,f12,f13,f14,f15,f16,f17,f18,f20,f124';
const KLINE_FIELDS1 = 'f1,f2,f3,f6,f8';
const KLINE_FIELDS2 = 'f51,f52,f53,f54,f55,f56,f57';

interface EmRow {
  f1?: number;
  f2?: number | string;
  f3?: number | string;
  f4?: number | string;
  f5?: number | string;
  f6?: number | string;
  f12?: string;
  f13?: number;
  f14?: string;
  f15?: number | string;
  f16?: number | string;
  f17?: number | string;
  f18?: number | string;
  f20?: number | string;
  f124?: number;
}

/**
 * Metadata is a SIDE path — it must never be able to starve the quote round
 * it rides behind (vc46 probe: 7 cold metadata calls, each stock/get + F10,
 * serialized 21 deep into one host queue and 4/7 timed out at 31 s). A small
 * gate keeps the burst shallow; overflow answers 'rate-limited' fast so the
 * caller falls back to the quote-synthesised subset instead of stalling.
 */
let metaInFlight = 0;
const META_CONCURRENCY = 2;

export class EastmoneyProvider implements MarketDataProvider {
  readonly id = 'eastmoney' as const;
  readonly label = 'Eastmoney (public web endpoints)';
  /**
   * Verified live on 2026-11-07: China (`0`/`1`), Hong Kong (`116`), United
   * States (`105` Nasdaq, `106` NYSE) and global indices (`100`). Listed here
   * because that is what the adapter can actually serve, so failover routing
   * does not send markets it cannot answer for.
   */
  readonly markets: MarketCode[] = ['CN', 'HK', 'US', 'EU', 'DE', 'FR', 'GB', 'AU', 'TW', 'KR', 'IN', 'BR', 'NL', 'JP'];
  readonly capabilities = {
    quotes: true,
    historicalBars: true,
    search: true,
    metadata: true,
    push: false,
    news: false,
  };

  declaredTier(_market: MarketCode): FeedTier {
    return 'unverified';
  }

  /**
   * Eastmoney's own composite key, e.g. `1.600519`, `0.399001`, `116.00700`.
   * LSE equities/ETFs need no registry key: market `155` + the bare ticker is
   * the secid itself, verified live 2026-12-22 for all nine pool names
   * (rc=0, 200 daily bars, minute trends2, last bar equal to the Tencent
   * quote to the penny).
   */
  static secid(instrument: Instrument): string | null {
    const k = symbolFor(instrument, 'eastmoney');
    if (k) return k;
    if (instrument.assetType === 'equity' || instrument.assetType === 'etf') {
      if (instrument.market === 'GB') return `155.${instrument.displaySymbol}`;
      // Xetra (185) and Euronext Paris (186) answer IN EUR — probed live
      // 2026-12-22: 185.SAP 190.16, 185.SIE 257.95, 186.MC 369.80, 186.TTE
      // 77.95, f20 caps at real magnitudes (SAP EUR 219.5bn), 101 daily bars,
      // 511 minute rows stamped in Beijing like every other trends2 feed.
      // NO /100 here — these are not GBX. Amsterdam has no home-venue secid
      // (tools/probe-vc40.mts: only the US ADR and a London secondary), and
      // neither is allowed to stand in for equity:NL:ASML, so none is derived.
      if (instrument.market === 'DE') return `185.${instrument.displaySymbol}`;
      if (instrument.market === 'FR') return `186.${instrument.displaySymbol}`;
      // APAC homes (vc41, all verified 2026-12-22): 176 JPX answers Toyota at
      // 3,565 JPY with f5 == Tencent's share count (JPX quotes IN SHARES here,
      // NOT 手 — no x100), 177 KRX matches kr005930 tick-for-tick, 178 TWSE
      // prices TSMC 2,145 TWD. Native units everywhere — only GB divides.
      if (instrument.market === 'JP') return `176.${instrument.displaySymbol}`;
      if (instrument.market === 'KR') return `177.${instrument.displaySymbol}`;
      if (instrument.market === 'TW') return `178.${instrument.displaySymbol}`;
    }
    // CN/HK codes are safe to derive NUMERICALLY (a never-searched direct
    // equity:CN:000001 resolved with no EM key at all and its metadata died
    // `unavailable` on the tablet, 2026-12-22): 6/9-start = Shanghai else
    // Shenzhen; HK pads to five digits under 116. US is deliberately NOT
    // derived — EM segments do not follow real exchanges there (WMT answers
    // on 105 despite NYSE), and a wrong guess is the 00116 crossover again.
    if (instrument.market === 'CN' && ['equity', 'etf', 'index'].includes(instrument.assetType)) {
      if (/^\d{6}$/.test(instrument.displaySymbol)) return `${/^[69]/.test(instrument.displaySymbol) ? '1' : '0'}.${instrument.displaySymbol}`;
    }
    if (instrument.market === 'HK' && ['equity', 'etf', 'index'].includes(instrument.assetType)) {
      if (/^\d{1,5}$/.test(instrument.displaySymbol)) return `116.${instrument.displaySymbol.padStart(5, '0')}`;
    }
    return null;
  }

  /**
   * Quote-center suggest (searchapi.eastmoney.com) — probed LIVE from the
   * mainland-blocked network 2026-12-22 while push2 refuses: utf-8 Chinese
   * (寒武纪 → 688256, 中芯国际 → 00981+688981), bare codes (300750, 03690),
   * US tickers (MSTR/ARM/PLTR with the exchange named). MktNum is the secid
   * family: 1 = Shanghai, 0 = Shenzhen, 116 = HK, 105/106/107 = Nasdaq/NYSE/Amex.
   * Only equity shapes wired for quotes elsewhere (AStock/HK/UsStock) pass;
   * futures, options, warrants, Korean listings and OTC sheets are dropped —
   * the app has no verified feed to price them, so offering them would bait
   * an empty detail page.
   */
  async search(query: string): Promise<CapabilityResult<SearchResult[]>> {
    if (!publicFeedsEnabled()) return err('unsupported', 'Public adapter disabled; confirm data rights before enabling TOMTRADER_PUBLIC_FEEDS.');
    const res = await fetchJson<{ QuotationCodeTable?: { Data?: { Code?: string; Name?: string; MktNum?: string; JYS?: string; Classify?: string }[] } }>('https://searchapi.eastmoney.com/api/suggest/get', {
      query: { input: query, type: '14', count: '20' },
      retries: 1,
      timeoutMs: 8_000,
    });
    if (!res.ok) return err(res.error.local ? 'backpressure' : res.error.kind === 'rate-limit' ? 'rate-limited' : 'network', res.error.message, res.error.retryAfterMs);
    const results: SearchResult[] = [];
    for (const row of res.data?.QuotationCodeTable?.Data ?? []) {
      const code = String(row.Code ?? '').trim();
      if (!code) continue;
      let market: MarketCode | null = null;
      let exchange: ExchangeCode | null = null;
      const mkt = String(row.MktNum ?? '');
      if (mkt === '1') { market = 'CN'; exchange = 'CNE'; }
      else if (mkt === '0') { market = 'CN'; exchange = 'XSHE'; }
      else if (mkt === '116') { market = 'HK'; exchange = 'HKEX'; }
      else if (mkt === '105') { market = 'US'; exchange = 'XNAS'; }
      else if (mkt === '106') { market = 'US'; exchange = 'XNYS'; }
      else if (mkt === '107') { continue; } // Amex: no exchange code in the app's set — refuse rather than mislabel
      else if (mkt === '185') { market = 'DE'; exchange = 'XETRA'; }
      else if (mkt === '186') { market = 'FR'; exchange = 'XPAF'; }
      else if (mkt === '176') { market = 'JP'; exchange = 'XTKS'; }
      else if (mkt === '177') { market = 'KR'; exchange = 'KRX'; }
      else if (mkt === '178') { market = 'TW'; exchange = 'TWSE'; }
      if (!market || !exchange) continue;
      // Classify values observed live 2026-12-22: 'AStock' (main/ChiNext),
      // '23' (科创板 STAR board), 'Index' (沪深300 etc.), 'HK', 'UsStock';
      // Fund/options/futures/KRX rows stay out — unpriced shapes bait empty
      // detail pages.
      const classify = String(row.Classify ?? '');
      const assetType: AssetType | null =
        (classify === 'AStock' || classify === '23') && market === 'CN' ? 'equity'
        : classify === 'Index' && (market === 'CN') ? 'index'
        : classify === 'HK' && market === 'HK' ? 'equity'
        : classify === 'UsStock' && market === 'US' ? 'equity'
        : classify === 'XETR' && market === 'DE' ? 'equity'
        : classify === 'XPAR' && market === 'FR' ? 'equity'
        : classify === 'JPX' && market === 'JP' ? 'equity'
        : classify === 'KRX' && market === 'KR' ? 'equity'
        : classify === 'TWSE' && market === 'TW' ? 'equity'
        : null;
      if (!assetType) continue;
      // HKEX numbering (the tablet got ten 美团 call-warrants in a row of
      // twelve, 2026-12-22): 00001-09999 ordinary/covered counters,
      // 80000-89999 RMB counters (83690 美团-WR is a real dual counter);
      // 10000-69999 are warrants, CBBCs and RTBs — derivative noise with no
      // place in a symbol palette. Classify does NOT distinguish them; the
      // code range is the only reliable signal here.
      if (market === 'HK') {
        const n = Number(code);
        if (!Number.isInteger(n) || !(n <= 9999 || (n >= 80000 && n <= 89999))) continue;
      }
      results.push({
        instrument: {
          id: makeInstrumentId(assetType, market, code),
          displaySymbol: code,
          // Yahoo-style fallback symbol (registry convention: 3690.HK, no
          // leading zero) — NEVER the secid. An earlier revision stored
          // `116.83690` here; symbolFor('yahoo') hands vendorSymbol back,
          // and `eastmoneyKeyFor` then read `116` as the HK code: every
          // dynamically discovered HK name quoted 周生生 (em:116.00116) on
          // the device (2026-12-22, the worst kind of wrong — plausible,
          // wrong, and silent).
          vendorSymbol:
            market === 'CN' ? `${code}.${mkt === '1' ? 'SS' : 'SZ'}`
            : market === 'HK' ? `${String(Number(code))}.HK`
            : code,
          providerSymbols: { eastmoney: `em:${mkt}.${code}` },
          name: String(row.Name ?? code),
          nameZh: null,
          assetType,
          market,
          exchange,
          currency: (market === 'HK' ? hkCounterCurrency(code) : currencyForMarket(market)) as CurrencyCode,
        },
        matchedOn: code.toLowerCase() === query.trim().toLowerCase() ? 'symbol' : 'name',
        lastQuoteAt: null,
      });
    }
    return ok(results);
  }

  async getQuotes(instruments: Instrument[]): Promise<CapabilityResult<Quote[]>> {
    if (!publicFeedsEnabled()) return err('unsupported', 'Public adapter disabled; confirm data rights before enabling TOMTRADER_PUBLIC_FEEDS.');
    const wanted = instruments
      .map((i) => ({ i, secid: EastmoneyProvider.secid(i) }))
      .filter((x): x is { i: Instrument; secid: string } => Boolean(x.secid));
    if (wanted.length === 0) return ok([]);

    const out: Quote[] = [];
    for (let start = 0; start < wanted.length; start += 100) {
      const chunk = wanted.slice(start, start + 100);
      const res = await fetchJson<{ data?: { diff?: EmRow[] | Record<string, EmRow> } }>(ULIST, {
        query: {
          fltt: 2,
          invt: 2,
          fields: QUOTE_FIELDS,
          secids: chunk.map((c) => c.secid).join(','),
        },
        retries: 2,
        timeoutMs: 12_000,
        priority: true,
      });
      if (!res.ok) {
        return out.length
          ? ok(out)
          : err(res.error.local ? 'backpressure' : res.error.kind === 'rate-limit' ? 'rate-limited' : 'network', res.error.message, res.error.retryAfterMs);
      }
      const raw = res.data.data?.diff;
      // push2 returns a keyed object when a single secid is asked for, an array otherwise.
      const rows: EmRow[] = Array.isArray(raw) ? raw : raw ? Object.values(raw) : [];
      for (const row of rows) {
        const hit = chunk.find((c) => c.secid.split('.')[1] === row.f12 && c.secid.startsWith(`${row.f13}.`));
        const instrument = hit?.i;
        if (!instrument || !row.f12) continue;
        const num = parseEastmoneyNumber;
        // fltt=2 delivers LSE prices in GBX (Tencent's uk* rows carry the same
        // unit and parseGbQuote divides it by 100) — quotes, changes and the
        // f20 cap all need the pence step before they may meet an instrument
        // labelled GBP. A missing /100 here would paint Shell at £3,722.
        const gbp = instrument.market === 'GB' && (instrument.assetType === 'equity' || instrument.assetType === 'etf') ? 100 : 1;
        const price = (v: unknown): number | null => {
          const n = num(v);
          return n === null ? null : gbp === 1 ? n : n / gbp;
        };
        const last = price(row.f2);
        const prev = price(row.f18);
        const volumeLots = num(row.f5);
        if (last === null || (last <= 0 && instrument.assetType !== 'commodity')) continue;
        const isCn = instrument.market === 'CN';
        out.push({
          instrumentId: instrument.id,
          last,
          previousClose: prev,
          change: price(row.f4) ?? (last !== null && prev !== null ? last - prev : null),
          changePercent: num(row.f3),
          dayHigh: price(row.f15),
          dayLow: price(row.f16),
          open: price(row.f17),
          // Only the A-share feeds quote volume in 手 (100 shares); HK and US
          // listings on the same endpoint are already shares.
          volume: volumeLots === null || (volumeLots === 0 && instrument.assetType === 'index') ? null : isCn ? volumeLots * 100 : volumeLots,
          exchangeTimestamp: typeof row.f124 === 'number' && row.f124 > 0 && Number.isFinite(row.f124) ? row.f124 : null,
          receivedAt: Date.now(),
          tier: this.declaredTier(instrument.market),
          quality: 'cached',
          provider: 'eastmoney',
          session: sessionFor(instrument, row.f124),
          currency: instrument.currency,
          // f20 is total market value in the listing currency for securities.
          // For an index it is the constituent aggregate, so it is dropped.
          marketCap:
            instrument.assetType === 'index'
              ? null
              : (() => {
                  const v = row.f20;
                  const n = typeof v === 'number' ? v : typeof v === 'string' && v !== '-' ? Number(v) : NaN;
                  // GB f20 is pence x100 (Shell 21,068,059,156,120 GBX = £210.7bn —
                  // matches Tencent's £209.7bn field within the day's move).
                  return Number.isFinite(n) && n > 0 ? n / gbp : null;
                })(),
          vendorName: typeof row.f14 === 'string' ? row.f14 : null,
        });
      }
    }
    return ok(out);
  }

  /**
   * Fundamentals for the metadata panel — the tablet's every detail page said
   * `metadata: null / unavailable` because ONLY Yahoo implemented getMetadata
   * and the mainland network never sees Yahoo. Fields verified live
   * 2026-12-22 across 105.AAPL / 000001 / 176.7203 / 116.00700:
   * f116 cap, f84 shares, f55 EPS(TTM), f162/f163/f164 PE ladder, f167 PB,
   * f174/f175 52-week high/low, f172 currency (registry cross-check),
   * f127 industry (Chinese label). dividendYield/website/founded/employees
   * stay null — unverified shapes are NOT guessed.
   */
  async getMetadata(instrument: Instrument): Promise<CapabilityResult<InstrumentMetadata>> {
    if (!publicFeedsEnabled()) return err('unsupported', 'Public adapter disabled; confirm data rights before enabling TOMTRADER_PUBLIC_FEEDS.');
    const secid = EastmoneyProvider.secid(instrument);
    if (!secid) return err('unsupported', `Eastmoney has no mapping for ${instrument.id}`);
    // BACKPRESSURE, not a vendor refusal (vc51 device): this local gate once
    // returned 'rate-limited' and the ladder locked EASTMONEY for 60 s —
    // right through the detail page's 3.5 s self-heal window. Our own
    // saturation must never impersonate an upstream 429.
    if (metaInFlight >= META_CONCURRENCY) return err('backpressure', 'Eastmoney metadata gate is saturated; try again shortly.', 2_000);
    // Queue bail (vc48 device: `push2.eastmoney.com request queue exceeded its
    // deadline` under 7-way detail bursts): the metadata sidecar refuses to
    // join a deep push2 queue. Failing fast costs nothing — the caller keeps
    // (or merges) the cached record — while waiting would delay the QUOTES
    // that share this host and drive the page.
    for (const [host, st] of Object.entries(hostHealthSnapshot())) {
      if (host.includes('push2.eastmoney') && st.running + st.queued > 3) return err('backpressure', 'Eastmoney quote hosts are backed up; fundamentals wait in line elsewhere.', 3_000);
    }
    metaInFlight++;
    let res: Awaited<ReturnType<typeof fetchJson<{ data?: Record<string, number | string | null> }>>>;
    try {
      res = await fetchJson<{ data?: Record<string, number | string | null> }>('https://push2.eastmoney.com/api/qt/stock/get', {
        query: {
          secid,
          fltt: 2,
          invt: 2,
          fields: 'f55,f58,f60,f84,f116,f127,f162,f163,f164,f167,f172,f174,f175',
        },
        // Fail FAST (vc46): metadata is a sidecar — a slow stock/get under the
        // cold-start burst held every panel open and then locked the failure in.
        // One shot, 3.5 s, the caller falls back to the quote.
        retries: 0,
        timeoutMs: 3_500,
      });
    } finally {
      metaInFlight--;
    }
    if (!res.ok) return err(res.error.local ? 'backpressure' : res.error.kind === 'rate-limit' ? 'rate-limited' : 'network', res.error.message, res.error.retryAfterMs);
    const d = res.data.data;
    if (!d) return err('not-found', `Eastmoney answered nothing for ${secid}`);
    const num = (...keys: string[]): number | null => {
      for (const k of keys) {
        const v = d[k];
        if (typeof v === 'number' && Number.isFinite(v) && v !== 0) return v;
        if (typeof v === 'string' && v !== '-' && v !== '' && Number.isFinite(Number(v)) && Number(v) !== 0) return Number(v);
      }
      return null;
    };
    const feedCurrency = typeof d.f172 === 'string' && d.f172 !== '-' ? d.f172 : null;
    // F10 company profile (vc46, probed field-by-field 2026-12-22): CN via
    // emweb PC_HSF10 (ORG_PROFILE/EMP_NUM/ORG_WEB/ADDRESS/fxxg.FOUND_DATE),
    // HK/US via the datacenter report (RPT_HKF10/RPT_USF10 ORGPROFILE —
    // Apple: founded 1977-01-03, 167,000 staff, www.apple.com, all correct).
    // JP/KR/TW/EU report names do not exist on EM ('报表配置不存在') — those
    // fields stay NULL, never invented. A profile failure never sinks the
    // fundamentals: it only leaves the profile columns empty.
    const profile = await fetchCompanyProfile(instrument);
    return ok({
      instrumentId: instrument.id,
      name: instrument.name,
      nameZh: typeof d.f58 === 'string' && d.f58 ? d.f58 : instrument.nameZh,
      description: profile?.description ?? null,
      sector: instrument.sector ?? null,
      industry: (typeof d.f127 === 'string' && d.f127 !== '-' ? d.f127 : null) ?? profile?.industry ?? instrument.industry ?? null,
      headquarters: profile?.headquarters ?? null,
      website: profile?.website ?? null,
      founded: profile?.founded ?? null,
      employees: profile?.employees ?? null,
      currency: !feedCurrency || feedCurrency === instrument.currency || !['USD', 'CNY', 'HKD', 'JPY', 'GBP', 'EUR', 'KRW', 'TWD', 'AUD', 'INR', 'BRL'].includes(feedCurrency) ? instrument.currency : (feedCurrency as CurrencyCode),
      exchange: instrument.exchange,
      fullExchangeName: profile?.exchangeName ?? null,
      marketCap: num('f116'),
      peRatio: num('f162', 'f163', 'f164'),
      eps: num('f55'),
      dividendYield: null,
      week52High: num('f174'),
      week52Low: num('f175'),
      averageVolume: null,
      previousClose: num('f60'),
      sharesOutstanding: num('f84'),
      provider: 'eastmoney',
      receivedAt: Date.now(),
    });
  }

  async getHistoricalBars(instrument: Instrument, range: BarRange, interval: BarInterval): Promise<CapabilityResult<Bars>> {
    if (!publicFeedsEnabled()) return err('unsupported', 'Public adapter disabled; confirm data rights before enabling TOMTRADER_PUBLIC_FEEDS.');
    const secid = EastmoneyProvider.secid(instrument);
    if (!secid) return err('unsupported', `Eastmoney has no mapping for ${instrument.id}`);

    const tz = EXCHANGES[instrument.exchange].timezone;
    // LSE (mkt 155) kline AND trends rows are GBX — the same pence
    // convention as Tencent's uk* quote rows (parseGbQuote /100, vc23). Without
    // this step the chart would open Shell at £3,722 next to a £37 quote
    // (cross-checked 2026-12-22: last bar 3722.5 pence == live quote 3722.5 p).
    const gbDiv = instrument.market === 'GB' && (instrument.assetType === 'equity' || instrument.assetType === 'etf') ? 100 : 1;

    // Trends (trends2) is the reliable intraday source: it serves A-shares,
    // HK and US listings, pre-market included, and answers even for global
    // indices. Verified live 2026-12-22: US pre-market rows printed at 21:30
    // while New York read 09:29 — the stamps are Beijing wall time for every
    // listing, so that is the zone they must be converted in. Using the
    // exchange zone here shifted US/HK intraday 12-13 hours and the day
    // window then dropped the whole series (the tablet's 1D bars=0).
    const trendsBars = async (ndays: number, iscr: 0 | 1): Promise<Bar[]> => {
      const res = await fetchJson<{ data?: { trends?: string[] } }>(TRENDS, {
        query: {
          secid,
          fields1: 'f1,f2,f3,f7,f8',
          fields2: 'f51,f52,f53,f54,f55,f56,f57,f58',
          ndays,
          iscr,
        },
        retries: 2,
        timeoutMs: 15_000,
      });
      if (!res.ok) return [];
      const bars: Bar[] = [];
      for (const line of res.data.data?.trends ?? []) {
        const [stamp, open, close, high, low, vol] = line.split(',');
        const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(stamp ?? '');
        if (!m) continue;
        const [, y, mo, d, hh, mi] = m;
        // utcFromLocalDate answers in ms; Bar.time is epoch seconds UTC.
        const time = Math.round(utcFromLocalDate('Asia/Shanghai', `${y}-${mo}-${d}`, Number(hh) * 60 + Number(mi)) / 1000);
        const bar = parseBar(time, open, close, high, low, vol, instrument.market === 'CN', gbDiv);
        if (bar) bars.push(bar);
      }
      return normalizeBars(bars);
    };

    const trendsResult = (bars: Bar[]): CapabilityResult<Bars> => ok({
      instrumentId: instrument.id,
      range,
      interval,
      adjusted: false,
      adjustment: 'raw',
      bars,
      meta: {
        currency: instrument.currency,
        exchangeTimezone: tz,
        lastBarAt: bars[bars.length - 1].time,
        receivedAt: Date.now(),
        tier: this.declaredTier(instrument.market),
        provider: 'eastmoney',
      },
    });

    if (range === '1D' && (interval === '1m' || interval === '5m' || interval === '15m')) {
      // `iscr=0` is the usual form; on the tablet's network the very same
      // feed answered US listings only under `iscr=1` (verified 2026-12-22),
      // so ask the second form before declaring there is no series. An empty
      // or refused answer here is reported as `not-found`, not a vendor
      // error: a transient network refusal must not trigger a cooldown, and
      // the reader's next request must retry immediately.
      let day = await trendsBars(1, 0);
      if (day.length < 2) day = await trendsBars(1, 1);
      if (day.length < 2) return err('not-found', `${instrument.id}: no valid intraday trend data`);
      return trendsResult(day);
    }

    const kltMap: Record<BarInterval, string> = { '1m': '1', '5m': '5', '15m': '15', '1h': '60', '1d': '101', '1wk': '102', '1mo': '103' };
    const lmt = range === '1D' ? 250 : range === '5D' ? 250 : range === 'MAX' ? 4000 : { '1M': 30, '3M': 70, '6M': 130, YTD: 260, '1Y': 260, '5Y': 300 }[range];
    const useAdjusted = interval === '1d' || interval === '1wk' || interval === '1mo';

    const fiveDayFallback = async (): Promise<CapabilityResult<Bars> | null> => {
      // On the tablet's network the 15-minute kline endpoint refused even
      // while trends2 answered normally (verified 2026-12-22). Five days of
      // intraday data is what the 5D view needs, and trends2 serves it.
      // Empty answers return null (not a vendor error) so a transient refusal
      // never buys a cooldown.
      if (range !== '5D') return null;
      let week = await trendsBars(5, 0);
      if (week.length < 2) week = await trendsBars(5, 1);
      if (week.length < 2) return null;
      const window = selectHistoryWindow(week, '5D', interval, Date.now(), tz);
      return window.length >= 2 ? trendsResult(window) : null;
    };

    const res = await fetchJson<{ data?: { klines?: string[]; name?: string; dktotal?: number | string } }>(KLINE, {
      query: {
        secid,
        klt: kltMap[interval],
        // 前复权 for daily+ series; intraday must never be adjusted.
        fqt: useAdjusted ? 1 : 0,
        lmt,
        end: '20500101',
        fields1: KLINE_FIELDS1,
        fields2: KLINE_FIELDS2,
      },
      retries: 2,
      timeoutMs: 15_000,
    });
    if (!res.ok) {
      const fallback = await fiveDayFallback();
      if (fallback) return fallback;
      return err(res.error.local ? 'backpressure' : res.error.kind === 'rate-limit' ? 'rate-limited' : 'network', res.error.message, res.error.retryAfterMs);
    }

    const lines = res.data.data?.klines ?? [];
    const bars: Bar[] = [];
    for (const line of lines) {
      const [stamp, open, close, high, low, vol] = line.split(',');
      const day = /^(\d{4})-(\d{2})-(\d{2})/.exec(stamp ?? '');
      if (!day) continue;
      const local = `${day[1]}-${day[2]}-${day[3]}`;
      const intradayStamp = /\ (\d{2}):(\d{2})/.exec(stamp ?? '');
      // Minute/hour klines carry Beijing wall-clock stamps just like trends2
      // (verified live 2026-12-22); date-only daily stamps keep the exchange's
      // own trading-date convention.
      const stampZone = intradayStamp ? 'Asia/Shanghai' : tz;
      const time = Math.round(
        utcFromLocalDate(stampZone, local, intradayStamp ? Number(intradayStamp[1]) * 60 + Number(intradayStamp[2]) : 0) / 1000,
      );
      const bar = parseBar(time, open, close, high, low, vol, instrument.market === 'CN', gbDiv);
      if (bar) bars.push(bar);
    }
    // Under-delivery guard (vc47 device: AAPL 1M came back with SEVEN bars
    // once, from a provider that holds thousands of rows). When Eastmoney's
    // own archive says it is deep (dktotal) but this window came back thin,
    // the answer is TRUNCATED, not complete — reject and let the chain move
    // on. A genuinely young listing (small dktotal) passes untouched.
    const dktotal = Number((res.data.data as { dktotal?: number | string } | undefined)?.dktotal ?? 0);
    const underDelivered = interval === '1d' && dktotal > bars.length * 3 && bars.length * 2 < lmt;
    if (bars.length < 2 || underDelivered) {
      const fallback = await fiveDayFallback();
      if (fallback) return fallback;
      return err('not-found', underDelivered ? `${instrument.id}: under-delivered (${bars.length}/${lmt} rows, dktotal ${dktotal})` : `${instrument.id}: insufficient history`);
    }
    const valid = normalizeBars(bars);
    const selected = selectHistoryWindow(valid, range, interval, Date.now(), tz);
    if (selected.length < 2) {
      const fallback = await fiveDayFallback();
      if (fallback) return fallback;
      return err('not-found', `${instrument.id}: insufficient valid bars for ${range}`);
    }

    return ok({
      instrumentId: instrument.id,
      range,
      interval,
      // 前复权 folds dividends and splits into the daily series.
      adjusted: useAdjusted,
      adjustment: useAdjusted ? 'dividend-adjusted' : 'raw',
      bars: selected,
      meta: {
        currency: instrument.currency,
        exchangeTimezone: tz,
        lastBarAt: selected[selected.length - 1].time,
        receivedAt: Date.now(),
        tier: this.declaredTier(instrument.market),
        provider: 'eastmoney',
      },
    });
  }
}

/**
 * Eastmoney does not send an explicit session flag, so we infer the regular
 * session from the print time against the venue's own clock. Used only to
 * populate `Quote.session`; freshness never relies on it.
 */
function sessionFor(instrument: Instrument, tsSec: number | undefined): Quote['session'] {
  if (!tsSec) return null;
  const info = EXCHANGES[instrument.exchange];
  const local = new Intl.DateTimeFormat('en-GB', {
    timeZone: info.timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(tsSec * 1000));
  const hour = Number(local.find((p) => p.type === 'hour')?.value ?? '0') % 24;
  const minute = Number(local.find((p) => p.type === 'minute')?.value ?? '0');
  const mins = hour * 60 + minute;
  const first = info.sessions[0];
  const last = info.sessions[info.sessions.length - 1];
  if (mins < first.openMin && mins >= (first.preOpenMin ?? first.openMin)) return 'pre';
  if (mins > last.closeMin && mins <= (last.afterCloseMin ?? last.closeMin)) return 'post';
  return 'regular';

}

export const eastmoney = new EastmoneyProvider();


export function pdiv(n: number | null, div: number): number | null {
  return n === null || div === 1 ? n : n / div;
}

/**
 * Verified free F10 profile sources by market; anything not probed live stays
 * absent. `fetchCompanyProfile` degrades to null on ANY failure — the
 * fundamentals round must not die because the biography host hiccuped.
 */
async function fetchCompanyProfile(instrument: Instrument): Promise<{
  description: string | null;
  employees: number | null;
  website: string | null;
  founded: number | null;
  headquarters: string | null;
  industry: string | null;
  exchangeName: string | null;
} | null> {
  try {
    if (instrument.market === 'CN') {
      const m = /^(1|0)\.(\d{6})$/.exec(EastmoneyProvider.secid(instrument) ?? '');
      if (!m) return null;
      const res = await fetchJson<{ jbzl?: Record<string, unknown>[]; fxxg?: Record<string, unknown>[] }>(
        'https://emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/PageAjax',
        { query: { code: `${m[1] === '1' ? 'SH' : 'SZ'}${m[2]}` }, retries: 0, timeoutMs: 3_000, headers: { Referer: 'https://emweb.securities.eastmoney.com/' } },
      );
      const b = res.ok ? res.data.jbzl?.[0] : undefined;
      if (!res.ok || !b) return null;
      const f = res.data.fxxg?.[0];
      const web = typeof b.ORG_WEB === 'string' && b.ORG_WEB ? b.ORG_WEB : null;
      return {
        description: typeof b.ORG_PROFILE === 'string' && b.ORG_PROFILE.trim() ? b.ORG_PROFILE.trim().slice(0, 520) : null,
        employees: Number(b.EMP_NUM) > 0 ? Number(b.EMP_NUM) : null,
        website: web ? `https://${web.replace(/^https?:\/\//, '')}` : null,
        founded: /^\d{4}/.test(String(f?.FOUND_DATE ?? '')) ? Number(String(f!.FOUND_DATE).slice(0, 4)) : null,
        headquarters: typeof b.ADDRESS === 'string' && b.ADDRESS ? b.ADDRESS.slice(0, 160) : null,
        industry: typeof b.EM2016 === 'string' && b.EM2016 ? b.EM2016 : null,
        exchangeName: typeof b.TRADE_MARKET === 'string' && b.TRADE_MARKET ? b.TRADE_MARKET : null,
      };
    }
    if (instrument.market === 'HK' || instrument.market === 'US') {
      const code = instrument.market === 'HK'
        ? `${instrument.displaySymbol.padStart(5, '0')}.HK`
        : // EM SECUCODE suffixes follow ITS own segments, not the real
          // exchange (WMT is NYSE but lives under .O; AAPL .O, KO .N) — try
          // exchange-derived first, then the sibling, then bare.
          [`${instrument.displaySymbol}.${instrument.exchange === 'XNYS' ? 'N' : 'O'}`, `${instrument.displaySymbol}.${instrument.exchange === 'XNYS' ? 'O' : 'N'}`];
      const reports = instrument.market === 'HK' ? 'RPT_HKF10_INFO_ORGPROFILE' : 'RPT_USF10_INFO_ORGPROFILE';
      const candidates = instrument.market === 'HK' ? [code] : code;
      for (const secucode of candidates) {
        const res = await fetchJson<{ result?: { data?: Record<string, unknown>[] } }>(
          'https://datacenter.eastmoney.com/securities/api/data/v1/get',
          {
            query: { reportName: reports, columns: 'SECUCODE,ORG_NAME,ORG_PROFILE,EMP_NUM,ORG_WEB,FOUND_DATE,ADDRESS,BELONG_INDUSTRY,BELONG_MARKET', filter: `(SECUCODE="${secucode}")`, pageSize: 1 },
            retries: 0,
            timeoutMs: 3_000,
            headers: { Referer: 'https://emweb.securities.eastmoney.com/' },
          },
        );
        const row = res.ok ? res.data.result?.data?.[0] : undefined;
        if (!row) continue;
        const web = typeof row.ORG_WEB === 'string' && row.ORG_WEB ? row.ORG_WEB : null;
        return {
          description: typeof row.ORG_PROFILE === 'string' && row.ORG_PROFILE.trim() ? row.ORG_PROFILE.trim().slice(0, 520) : null,
          employees: Number(row.EMP_NUM) > 0 ? Number(row.EMP_NUM) : null,
          website: web ? `https://${web.replace(/^https?:\/\//, '')}` : null,
          founded: /^\d{4}/.test(String(row.FOUND_DATE ?? '')) ? Number(String(row.FOUND_DATE).slice(0, 4)) : null,
          headquarters: typeof row.ADDRESS === 'string' && row.ADDRESS ? row.ADDRESS.slice(0, 160) : null,
          industry: typeof row.BELONG_INDUSTRY === 'string' && row.BELONG_INDUSTRY ? row.BELONG_INDUSTRY : null,
          exchangeName: typeof row.BELONG_MARKET === 'string' && row.BELONG_MARKET ? row.BELONG_MARKET : null,
        };
      }
      return null;
    }
  } catch {
    return null; // profile is garnish, never the meal
  }
  return null;
}

export function parseEastmoneyNumber(value: unknown): number | null {
  if (value === null || value === undefined || (typeof value === 'string' && ['', '-'].includes(value.trim()))) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseBar(time: number, open: string | undefined, close: string | undefined, high: string | undefined, low: string | undefined, volume: string | undefined, lots: boolean, priceDiv = 1): Bar | null {
  const o = pdiv(parseEastmoneyNumber(open), priceDiv), c = pdiv(parseEastmoneyNumber(close), priceDiv), h = pdiv(parseEastmoneyNumber(high), priceDiv), l = pdiv(parseEastmoneyNumber(low), priceDiv);
  if (o === null || c === null || h === null || l === null) return null;
  const v = parseEastmoneyNumber(volume);
  const bar: Bar = { time, open: o, close: c, high: h, low: l, volume: v !== null && v >= 0 ? v * (lots ? 100 : 1) : null };
  return validBar(bar) ? bar : null;
}

/** Chart libraries require strictly ordered, unique instants. */
function normalizeBars(bars: Bar[]): Bar[] {
  return [...new Map(bars.filter(validBar).map((bar) => [bar.time, bar])).values()].sort((a, b) => a.time - b.time);
}

function validBar(bar: Bar): boolean {
  return [bar.time, bar.open, bar.high, bar.low, bar.close].every(Number.isFinite)
    && bar.high >= Math.max(bar.open, bar.close) && bar.low <= Math.min(bar.open, bar.close);
}

export function selectHistoryWindow(bars: Bar[], range: BarRange, _interval: BarInterval, nowMs = Date.now(), timezone = 'UTC'): Bar[] {
  if (!bars.length) return [];
  if (range === '1D' || range === '5D') {
    const dates = [...new Set(bars.map((b) => zoned(b.time * 1000, timezone).date))];
    const keep = new Set(dates.slice(-(range === '1D' ? 1 : 5)));
    return bars.filter((b) => keep.has(zoned(b.time * 1000, timezone).date));
  }
  if (range === 'MAX') return bars;
  const local = zoned(nowMs, timezone);
  const start = new Date(Date.UTC(local.year, local.month - 1, 1));
  if (range === 'YTD') start.setUTCMonth(0);
  else if (range === '1Y' || range === '5Y') start.setUTCFullYear(start.getUTCFullYear() - (range === '1Y' ? 1 : 5));
  else start.setUTCMonth(start.getUTCMonth() - ({ '1M': 1, '3M': 3, '6M': 6 }[range] ?? 1));
  if (range !== 'YTD') {
    const monthEnd = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
    start.setUTCDate(Math.min(local.day, monthEnd));
  }
  const date = start.toISOString().slice(0, 10);
  const cutoff = Math.floor(utcFromLocalDate(timezone, date, 0) / 1000);
  return bars.filter((b) => b.time >= cutoff && b.time <= nowMs / 1000);
}

/**
 * Total market cap from the single-symbol endpoint (`f116`, in the listing
 * currency). Verified live 2026-12-22 on a network where the batch endpoint
 * was being refused: `105.AAPL` answered f116 = 4.93e12, matching its price
 * times the reported share count, and MSFT/BRK_B were the same shape. An
 * index answers f116 = 0 — that is "no market cap", not a value, so it is
 * treated as missing.
 */
export async function fetchMarketCap(instrument: Instrument): Promise<CapabilityResult<number | null>> {
  if (instrument.assetType === 'index') return ok(null);
  const secid = EastmoneyProvider.secid(instrument);
  if (!secid) return err('no-key', `Eastmoney has no mapping for ${instrument.id}`);
  const res = await fetchJson<{ data?: { f116?: number | string } }>(STOCK_GET, {
    query: { secid, fltt: '2', invt: '2', fields: 'f43,f57,f116,f117' },
    retries: 2,
    timeoutMs: 12_000,
    priority: false,
  });
  if (!res.ok) return err(res.error.local ? 'backpressure' : res.error.kind === 'rate-limit' ? 'rate-limited' : 'network', res.error.message, res.error.retryAfterMs);
  const v = res.data.data?.f116;
  const n = typeof v === 'number' ? v : typeof v === 'string' && v !== '-' ? Number(v) : NaN;
  return ok(Number.isFinite(n) && n > 0 ? n : null);
}
