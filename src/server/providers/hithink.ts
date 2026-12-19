import { EXCHANGES } from '../exchanges';
import { fetchJson } from '../http';
import { utcFromLocalDate, zoned } from '../marketstatus';
import type {
  Bar,
  BarInterval,
  BarRange,
  Bars,
  CapabilityResult,
  FeedTier,
  Instrument,
  MarketCode,
  Quote,
  SearchResult,
} from '../types';
import { err, ok } from '../types';
import { makeInstrumentId } from '../vendorsymbols';
import { selectHistoryWindow } from './eastmoney';
import type { MarketDataProvider } from './provider';

/**
 * 同花顺金融数据 (Hithink Financial-API) — official keyed adapter.
 *
 * Docs: https://github.com/Hithink-Tech-Org/Financial-API (REST contract in
 * docs/api/). Base URL https://fuyao.aicubes.cn, auth header `X-api-key`,
 * envelope `{code, message, request_id, data}`; success is HTTP 200 AND
 * `code == 0`. Timestamps are milliseconds.
 *
 * Coverage of the public REST surface (as documented on 2026-12-19):
 *   - A-share prices: snapshot, daily (and weekly/monthly via batch) history
 *   - A-share indices and THS sector indices: snapshot and history
 *   - ticker search (A-share / index / fund / futures / options)
 *   - NOT in public scope: minute bars, tick, Level-2, Hong Kong and US
 *     quotes, macro data. Those requests are refused here with `unsupported`
 *     rather than routed to a different endpoint under the same label.
 *
 * Honesty rules:
 *   - No API key configured → `no-key`, the provider is listed as not
 *     configured in Settings, and routing skips it.
 *   - The vendor documents no fixed latency; the tier stays `unverified`
 *     unless the operator sets `HITHINK_FEED_TIER` to what their account
 *     documentation actually promises. The data timestamp returned by the
 *     API is used as-is as the exchange timestamp, so the freshness
 *     classifier still measures real lag.
 *   - Empty/null vendor values are never zero-filled.
 */

const BASE = 'https://fuyao.aicubes.cn';
const API_KEY_ENV = 'HITHINK_FINANCE_API_KEY';
const FEED_TIER_ENV = 'HITHINK_FEED_TIER';

export interface HithinkEnvelope<T> {
  code?: number;
  message?: string;
  request_id?: string;
  data?: T | null;
}

export interface HithinkSnapshotItem {
  thscode?: string;
  ticker?: string;
  last_price?: number | null;
  price_change?: number | null;
  price_change_ratio_pct?: number | null;
  open_price?: number | null;
  high_price?: number | null;
  low_price?: number | null;
  prev_price?: number | null;
  volume?: number | null;
  turnover?: number | null;
}

export interface HithinkSnapshotData {
  timestamp?: number | null;
  total?: number;
  item?: HithinkSnapshotItem[];
}

export interface HithinkBarItem {
  date_ms?: number | null;
  open_price?: number | null;
  high_price?: number | null;
  low_price?: number | null;
  close_price?: number | null;
  volume?: number | null;
  turnover?: number | null;
}

export interface HithinkTickerItem {
  thscode?: string;
  ticker?: string;
  name?: string;
  exchange?: string | null;
  asset_type?: string;
  currency?: string;
}

export function hithinkApiKey(): string | null {
  const key = process.env[API_KEY_ENV]?.trim();
  return key ? key : null;
}

/**
 * Complete thscode (`600519.SH`, `399001.SZ`) for an instrument, or null when
 * the vendor's public A-share surface does not cover it. Beijing listings
 * (`.BJ`) are outside the curated exchange model and are not mapped.
 */
export function hithinkCode(instrument: Instrument): string | null {
  if (instrument.market !== 'CN') return null;
  if (!['equity', 'index'].includes(instrument.assetType)) return null;
  const symbol = instrument.displaySymbol.replace(/^(sh|sz)/i, '');
  if (!/^\d{6}$/.test(symbol)) return null;
  const fromExchange = instrument.exchange === 'CNE' ? 'SH' : instrument.exchange === 'XSHE' ? 'SZ' : null;
  if (!fromExchange) return null;
  if (instrument.assetType === 'index') {
    // Index code ranges overlap between the two exchanges (000001.SH is the
    // SSE Composite), so the venue decides the suffix for indices.
    return `${symbol}.${fromExchange}`;
  }
  // For A-share equities the code prefix is authoritative (6 → SH, 0/3 → SZ).
  const fromSymbol = symbol.startsWith('6') ? 'SH' : symbol.startsWith('0') || symbol.startsWith('3') ? 'SZ' : null;
  if (!fromSymbol) return null;
  return `${symbol}.${fromSymbol}`;
}

/** thscode → the exchange code used by TomTrader; null for venues we do not model. */
function exchangeForSuffix(suffix: string): 'CNE' | 'XSHE' | null {
  if (suffix === 'SH') return 'CNE';
  if (suffix === 'SZ') return 'XSHE';
  return null;
}

function finite(n: unknown): number | null {
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

function positive(n: unknown): number | null {
  const v = finite(n);
  return v !== null && v > 0 ? v : null;
}

/**
 * Map the snapshot payload onto our Quote rows. Pure and exported so the
 * mapping (ms → s, ratio already in percent, volume in shares) is unit-tested
 * without a network call.
 */
export function parseHithinkSnapshot(
  items: HithinkSnapshotItem[],
  byCode: Map<string, Instrument>,
  tier: FeedTier,
  timestampMs: number | null | undefined,
  receivedAt = Date.now(),
): Quote[] {
  const exchangeTimestamp = typeof timestampMs === 'number' && Number.isFinite(timestampMs) && timestampMs > 0 ? Math.floor(timestampMs / 1000) : null;
  const out: Quote[] = [];
  for (const item of items) {
    const code = typeof item.thscode === 'string' ? item.thscode.toUpperCase() : '';
    const instrument = byCode.get(code);
    if (!instrument) continue;
    const last = positive(item.last_price);
    if (last === null) continue;
    const previousClose = positive(item.prev_price);
    const change = finite(item.price_change) ?? (previousClose !== null ? last - previousClose : null);
    const changePercent = finite(item.price_change_ratio_pct) ?? (previousClose ? ((last - previousClose) / previousClose) * 100 : null);
    out.push({
      instrumentId: instrument.id,
      last,
      previousClose,
      change,
      changePercent,
      dayHigh: positive(item.high_price),
      dayLow: positive(item.low_price),
      open: positive(item.open_price),
      volume: finite(item.volume),
      exchangeTimestamp,
      receivedAt,
      tier,
      quality: 'cached',
      provider: 'hithink',
      session: null,
      currency: 'CNY',
    });
  }
  return out;
}

/** Map one business record to a Bar; ms date → epoch seconds, prices unrounded. */
export function parseHithinkBar(row: HithinkBarItem): Bar | null {
  const o = positive(row.open_price);
  const h = positive(row.high_price);
  const l = positive(row.low_price);
  const c = positive(row.close_price);
  const dateMs = finite(row.date_ms);
  if (o === null || h === null || l === null || c === null || dateMs === null || dateMs <= 0) return null;
  return {
    time: Math.round(dateMs / 1000),
    open: o,
    high: h,
    low: l,
    close: c,
    volume: finite(row.volume),
  };
}

/**
 * Business-error mapping from the vendor's documented code table. `1xxx` and
 * `2xxx` are caller-fixable and are not retried; `5xxx` are retryable.
 */
export function hithinkFailure(code: number | undefined, message: string | undefined, httpStatus?: number): { reason: 'no-key' | 'unsupported' | 'rate-limited' | 'network' | 'not-found' | 'parse-error'; message: string; retryAfterMs?: number } {
  const msg = message ? `Hithink: ${message}` : 'Hithink request failed';
  if (httpStatus === 429 || code === 4001) {
    const daily = /daily_limited/i.test(message ?? '');
    return { reason: 'rate-limited', message: daily ? 'Hithink: daily quota exhausted; retry after the quota resets' : msg, retryAfterMs: daily ? 6 * 3_600_000 : undefined };
  }
  if (httpStatus === 401 || code === 2001 || code === 2003) return { reason: 'no-key', message: 'Hithink rejected the API key. Check HITHINK_FINANCE_API_KEY.' };
  if (code === 2004 || code === 3004) return { reason: 'unsupported', message: `Hithink: this capability is not entitled for the configured key (${message ?? code})` };
  if (code === 3001) return { reason: 'not-found', message: msg };
  if (code === 3002) return { reason: 'not-found', message: 'Hithink: data is not ready yet; try again later' };
  if (code !== undefined && code >= 1001 && code <= 1004) return { reason: 'unsupported', message: msg };
  if (code !== undefined && code >= 5000) return { reason: 'network', message: msg, retryAfterMs: 2_000 };
  return { reason: 'network', message: msg };
}

export class HithinkProvider implements MarketDataProvider {
  readonly id = 'hithink' as const;
  readonly label = '同花顺金融数据 (Hithink Financial-API)';
  readonly markets: MarketCode[] = ['CN'];
  readonly capabilities = {
    quotes: true,
    historicalBars: true,
    search: true,
    metadata: false,
    push: false,
    news: false,
  };

  declaredTier(_market?: MarketCode): FeedTier {
    // Only what the operator's account documentation states. Default: unverified.
    const tier = process.env[FEED_TIER_ENV];
    return tier === 'realtime' || tier === 'delayed-15' || tier === 'delayed-20' || tier === 'end-of-day' ? tier : 'unverified';
  }

  async getQuotes(instruments: Instrument[]): Promise<CapabilityResult<Quote[]>> {
    const key = hithinkApiKey();
    if (!key) return err('no-key', 'HITHINK_FINANCE_API_KEY is not configured. Create a key at https://fuyao.aicubes.cn/admin/ and set it in the server environment.');
    const wanted = instruments
      .map((i) => ({ i, code: hithinkCode(i) }))
      .filter((x): x is { i: Instrument; code: string } => Boolean(x.code));
    if (!wanted.length) return ok([]);

    const out: Quote[] = [];
    // Stocks and indices are two endpoints; each accepts a comma-separated list.
    for (const kind of ['equity', 'index'] as const) {
      const group = wanted.filter((w) => w.i.assetType === kind);
      if (!group.length) continue;
      const byCode = new Map(group.map((w) => [w.code, w.i]));
      const path = kind === 'equity' ? '/api/a-share/prices/snapshot' : '/api/a-share-index/prices/snapshot';
      for (let start = 0; start < group.length; start += 50) {
        const chunk = group.slice(start, start + 50);
        const res = await fetchJson<HithinkEnvelope<HithinkSnapshotData>>(`${BASE}${path}`, {
          query: { thscodes: chunk.map((c) => c.code).join(',') },
          headers: { 'X-api-key': key },
          timeoutMs: 8_000,
          retries: 1,
        });
        if (!res.ok) {
          if (out.length) return ok(out);
          const failure = hithinkFailure(undefined, res.error.message, res.error.status);
          return err(failure.reason, failure.message, res.error.retryAfterMs ?? failure.retryAfterMs);
        }
        const env = res.data;
        if (env.code !== 0 || !env.data) {
          if (out.length) return ok(out);
          const failure = hithinkFailure(env.code, env.message);
          return err(failure.reason, failure.message, failure.retryAfterMs);
        }
        out.push(...parseHithinkSnapshot(env.data.item ?? [], byCode, this.declaredTier(), env.data.timestamp));
      }
    }
    return out.length ? ok(out) : err('not-found', 'Hithink returned no A-share quotes for the requested symbols.');
  }

  async getHistoricalBars(instrument: Instrument, range: BarRange, interval: BarInterval): Promise<CapabilityResult<Bars>> {
    const key = hithinkApiKey();
    if (!key) return err('no-key', 'HITHINK_FINANCE_API_KEY is not configured. Create a key at https://fuyao.aicubes.cn/admin/ and set it in the server environment.');
    const code = hithinkCode(instrument);
    if (!code) return err('unsupported', `Hithink public API does not cover ${instrument.id}`);
    // The public endpoint documents only daily bars (weekly/monthly exist on the batch endpoint).
    if (interval !== '1d') return err('unsupported', 'Hithink public history endpoint supplies daily bars only; intraday and weekly/monthly requests fail over to another source.');
    if (['1D', '5D', '5Y', 'MAX'].includes(range)) {
      return err('unsupported', 'Hithink public daily history is requested for 1M–1Y ranges; 5Y/MAX and intraday ranges use another source.');
    }
    const end = Date.now();
    const days = range === '1M' ? 45 : range === '3M' ? 100 : range === '6M' ? 200 : 380;
    let start = end - days * 86_400_000;
    if (range === 'YTD') {
      const local = zoned(end, EXCHANGES[instrument.exchange].timezone);
      start = utcFromLocalDate(EXCHANGES[instrument.exchange].timezone, `${local.year}-01-01`, 0) - 3 * 86_400_000;
    }
    const path = instrument.assetType === 'index' ? '/api/a-share-index/prices/historical' : '/api/a-share/prices/historical';
    const query: Record<string, string | number> = { thscode: code, interval: '1d', start, end };
    if (instrument.assetType !== 'index') query.adjust = 'forward';
    const res = await fetchJson<HithinkEnvelope<{ timestamp?: number | null; item?: HithinkBarItem[] }>>(`${BASE}${path}`, {
      query,
      headers: { 'X-api-key': key },
      timeoutMs: 12_000,
      retries: 1,
    });
    if (!res.ok) {
      const failure = hithinkFailure(undefined, res.error.message, res.error.status);
      return err(failure.reason, failure.message, res.error.retryAfterMs ?? failure.retryAfterMs);
    }
    const env = res.data;
    if (env.code !== 0 || !env.data) {
      const failure = hithinkFailure(env.code, env.message);
      return err(failure.reason, failure.message, failure.retryAfterMs);
    }
    const timezone = EXCHANGES[instrument.exchange].timezone;
    const parsed = (env.data.item ?? [])
      .map(parseHithinkBar)
      .filter((b): b is Bar => Boolean(b))
      .sort((a, b) => a.time - b.time);
    // The vendor returns Shanghai-midnight millisecond stamps; confirm the
    // local date matches before handing the series to the chart.
    const clean = parsed.filter((b) => {
      const date = zoned(b.time * 1000, timezone).date;
      return /^\d{4}-\d{2}-\d{2}$/.test(date);
    });
    const bars = selectHistoryWindow(clean, range, interval, Date.now(), timezone);
    if (bars.length < 2) return err('not-found', `${instrument.id}: insufficient valid Hithink ${range} bars`);
    const adjusted = instrument.assetType !== 'index';
    return ok({
      instrumentId: instrument.id,
      range,
      interval,
      adjusted,
      adjustment: adjusted ? 'dividend-adjusted' : 'raw',
      bars,
      meta: {
        provider: 'hithink',
        tier: this.declaredTier(),
        currency: 'CNY',
        exchangeTimezone: timezone,
        receivedAt: Date.now(),
        lastBarAt: bars.at(-1)!.time,
      },
    });
  }

  async search(query: string): Promise<CapabilityResult<SearchResult[]>> {
    const key = hithinkApiKey();
    if (!key) return err('no-key', 'HITHINK_FINANCE_API_KEY is not configured.');
    const res = await fetchJson<HithinkEnvelope<{ timestamp?: number | null; item?: HithinkTickerItem[] }>>(`${BASE}/api/meta/tickers/search`, {
      query: { q: query, asset_type: 'a-share,a-share-index', limit: 20 },
      headers: { 'X-api-key': key },
      timeoutMs: 8_000,
      retries: 1,
    });
    if (!res.ok) {
      const failure = hithinkFailure(undefined, res.error.message, res.error.status);
      return err(failure.reason, failure.message, res.error.retryAfterMs ?? failure.retryAfterMs);
    }
    const env = res.data;
    if (env.code !== 0 || !env.data) {
      const failure = hithinkFailure(env.code, env.message);
      return err(failure.reason, failure.message, failure.retryAfterMs);
    }
    const results: SearchResult[] = [];
    for (const row of env.data.item ?? []) {
      const thscode = typeof row.thscode === 'string' ? row.thscode.toUpperCase() : '';
      const [ticker, suffix] = thscode.split('.');
      if (!ticker || !suffix || !row.name) continue;
      const exchange = exchangeForSuffix(suffix);
      if (!exchange) continue;
      const assetType = row.asset_type === 'a-share-index' ? 'index' : row.asset_type === 'a-share' ? 'equity' : null;
      if (!assetType) continue;
      const instrument: Instrument = {
        id: makeInstrumentId(assetType, 'CN', ticker),
        displaySymbol: ticker,
        vendorSymbol: thscode,
        providerSymbols: { hithink: thscode },
        name: row.name,
        nameZh: row.name,
        assetType,
        market: 'CN',
        exchange,
        currency: 'CNY',
        sector: null,
        industry: null,
        aliases: [],
      };
      results.push({
        instrument,
        matchedOn: thscode.toLowerCase() === query.trim().toLowerCase() || ticker === query.trim() ? 'symbol' : 'name',
        lastQuoteAt: null,
      });
    }
    return ok(results);
  }
}

export const hithink = new HithinkProvider();
