import { EXCHANGES } from '../exchanges';
import { raw } from '../http';
import { utcFromLocalDate } from '../marketstatus';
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
} from '../types';
import { err, ok } from '../types';
import { publicFeedsEnabled } from './access';
import { selectHistoryWindow } from './eastmoney';
import type { MarketDataProvider } from './provider';
import { parseStamp } from './tencent';

/**
 * 同花顺 (10jqka) keyless public quote/line endpoints — the free, no-key
 * counterpart to the official Hithink Financial-API adapter (`hithink`).
 *
 * The official API at fuyao.aicubes.cn needs an account credential (API key
 * or 同花顺 APP OAuth); there is no anonymous tier. These `d.10jqka.com.cn`
 * endpoints are the same public JSONP resources the 同花顺 stock pages load in
 * a browser: no key, no login, no cookie or token generation. We only read
 * them at a deliberately slow serial pace (see the host policy in http.ts)
 * and never compute anti-bot tokens or retry around a refusal.
 *
 * Observed contract (checked live on 2026-12-19 against Eastmoney quotes):
 *   - Quotes: `GET /v6/realhead/{code}/last.js` →
 *     `quotebridge_v6_realhead_{code}_last({"items":{...},"name":"…","updateTime":"YYYY-MM-DD HH:MM"})`.
 *     Field map (verified by cross-checking 600519 and the five CN indices):
 *       6 previous close · 7 open · 8 high · 9 low · 10 last · 13 volume
 *       (shares) · 19 turnover (currency) · 264648 change · 199112 change %
 *       · 3475914 total market cap (securities only) · updateTime is Beijing time.
 *   - History: `GET /v6/line/{code}/{01|11|21}/last[N].js` → JSONP with
 *     `data:"YYYYMMDD,open,high,low,close,volume,turnover,…;…"`.
 *     01 = daily, 11 = weekly, 21 = monthly. Daily values match Eastmoney's
 *     前复权 (dividend-adjusted) series for equities and the raw series for
 *     indices; volume is in shares (verified: 7094942 vs Eastmoney 70949 手).
 *
 * What this provider does NOT claim:
 *   - Coverage is China A-shares, CN-listed ETFs and the main CN indices only.
 *     HK/US codes 404 on this endpoint and are left to the other adapters.
 *   - Latency is undocumented ⇒ tier stays `unverified`, never "Real-time".
 *   - Quotes are one request per symbol, so a single call is capped at a few
 *     symbols and the adapter sits after the batched Eastmoney/Tencent feeds
 *     as a failover rather than the primary CN source.
 */

const BASE = 'https://d.10jqka.com.cn';
const REFERER = 'https://stockpage.10jqka.com.cn/';
/** One request per symbol on a serial host: keep a single failover call short. */
export const THS_MAX_QUOTE_REQUESTS = 8;

/**
 * Index codes that do not follow the equity pattern on 10jqka. Verified live:
 * hs_1A0001 = SSE Composite, hs_1B0300 = CSI 300, hs_1B0688 = STAR 50.
 * Shenzhen indices use their six-digit code with the same `hs_` prefix.
 */
const INDEX_CODES: Record<string, string> = {
  'CNE:000001': 'hs_1A0001',
  'CNE:000300': 'hs_1B0300',
  'CNE:000688': 'hs_1B0688',
};

/**
 * 10jqka vendor code (e.g. `hs_600519`, `hs_1A0001`) for an instrument, or
 * null when this keyless surface does not cover it. Codes are derived from the
 * curated exchange/symbol pair; anything ambiguous is refused, not guessed.
 */
export function thsCode(instrument: Instrument): string | null {
  if (instrument.market !== 'CN') return null;
  const symbol = instrument.displaySymbol.replace(/^(sh|sz)/i, '');
  if (!/^\d{6}$/.test(symbol)) return null;
  if (instrument.assetType === 'index') {
    const explicit = INDEX_CODES[`${instrument.exchange}:${symbol}`];
    if (explicit) return explicit;
    // Shenzhen index families (399xxx) resolve directly; Shanghai indices
    // outside the table above do not share a derivable prefix.
    if (instrument.exchange === 'XSHE' && symbol.startsWith('399')) return `hs_${symbol}`;
    return null;
  }
  if (!['equity', 'etf'].includes(instrument.assetType)) return null;
  if (instrument.exchange === 'CNE' && /^[56]/.test(symbol)) return `hs_${symbol}`;
  if (instrument.exchange === 'XSHE' && /^[013]/.test(symbol)) return `hs_${symbol}`;
  return null;
}

function finite(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function positive(value: unknown): number | null {
  const n = finite(value);
  return n !== null && n > 0 ? n : null;
}

/** Unwrap `callbackName({...})` / `callbackName({...});` into a parsed object. */
export function parseThsJsonp(text: string): unknown | null {
  const match = /^[\w$]+\(([\s\S]*)\)\s*;?\s*$/.exec(text.trim());
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

export interface ThsRealheadPayload {
  items?: Record<string, string | number | null | undefined>;
  name?: string;
  updateTime?: string;
  time?: string;
}

/**
 * Map one realhead payload to a Quote. `updateTime` is a Beijing-time string
 * with minute precision; it is converted with the venue's own zone so the
 * freshness classifier compares like with like. Missing values stay null.
 */
export function parseThsRealhead(
  instrument: Instrument,
  payload: ThsRealheadPayload | null | undefined,
  receivedAt = Date.now(),
): Quote | null {
  const items = payload?.items;
  if (!items) return null;
  const last = positive(items['10']);
  if (last === null) return null;
  const previousClose = positive(items['6']);
  const change = finite(items['264648']) ?? (previousClose !== null ? last - previousClose : null);
  const changePercent = finite(items['199112']) ?? (previousClose ? ((last - previousClose) / previousClose) * 100 : null);
  const volume = finite(items['13']);
  const marketCap = instrument.assetType === 'index' ? null : positive(items['3475914']);
  const stamp = payload?.updateTime ? parseStamp(`${payload.updateTime}:00`, instrument) : null;
  const name = typeof payload?.name === 'string' ? payload.name.trim() : '';
  return {
    instrumentId: instrument.id,
    last,
    previousClose,
    change,
    changePercent,
    dayHigh: positive(items['8']),
    dayLow: positive(items['9']),
    open: positive(items['7']),
    // Shares for both securities (7094942 for 600519) and indices (42.3B for
    // the SSE Composite), matching our normalised Eastmoney convention.
    volume: volume !== null && volume >= 0 ? volume : null,
    exchangeTimestamp: stamp,
    receivedAt,
    tier: 'unverified',
    quality: 'cached',
    provider: 'ths',
    session: stamp ? 'regular' : null,
    currency: instrument.currency,
    marketCap,
    vendorName: name.length >= 2 ? name : null,
  };
}

/**
 * Parse a 10jqka line payload (`data` is `;`-joined rows of
 * `YYYYMMDD,open,high,low,close,volume,…`) into daily/weekly/monthly bars.
 * Dates are exchange-local (Asia/Shanghai) midnights → epoch seconds UTC.
 */
export function parseThsLine(instrument: Instrument, data: string | null | undefined): Bar[] {
  if (typeof data !== 'string' || !data) return [];
  const timezone = EXCHANGES[instrument.exchange]?.timezone ?? 'Asia/Shanghai';
  const unique = new Map<number, Bar>();
  for (const row of data.split(';')) {
    const f = row.split(',');
    if (f.length < 6) continue;
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(f[0] ?? '');
    if (!m) continue;
    const date = `${m[1]}-${m[2]}-${m[3]}`;
    const check = new Date(`${date}T00:00:00Z`);
    if (!Number.isFinite(check.getTime()) || check.toISOString().slice(0, 10) !== date) continue;
    const [o, h, l, c] = [positive(f[1]), positive(f[2]), positive(f[3]), positive(f[4])];
    if (o === null || h === null || l === null || c === null) continue;
    if (h < Math.max(o, c) || l > Math.min(o, c)) continue;
    const volume = finite(f[5]);
    const time = Math.round(utcFromLocalDate(timezone, date, 0) / 1000);
    unique.set(time, {
      time,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: volume !== null && volume >= 0 ? volume : null,
    });
  }
  return [...unique.values()].sort((a, b) => a.time - b.time);
}

/** 10jqka period segment: 01 daily, 11 weekly, 21 monthly. */
const PERIOD_SEGMENT: Partial<Record<BarInterval, string>> = { '1d': '01', '1wk': '11', '1mo': '21' };

const DAILY_RANGE_SUPPORT: BarRange[] = ['1M', '3M', '6M', 'YTD', '1Y'];

/** Which range/interval pairs the line endpoint can actually answer. */
function thsSupports(range: BarRange, interval: BarInterval): boolean {
  if (!PERIOD_SEGMENT[interval]) return false;
  if (interval === '1d') return DAILY_RANGE_SUPPORT.includes(range);
  if (interval === '1wk') return ['3M', '6M', 'YTD', '1Y', '5Y', 'MAX'].includes(range);
  return ['1Y', '5Y', 'MAX'].includes(range);
}

const DAILY_COUNT: Partial<Record<BarRange, number>> = { '1M': 40, '3M': 80, '6M': 150, YTD: 300, '1Y': 300 };

export class ThsProvider implements MarketDataProvider {
  readonly id = 'ths' as const;
  readonly label = '同花顺行情 (keyless public web endpoints)';
  readonly markets: MarketCode[] = ['CN'];
  readonly capabilities = {
    quotes: true,
    historicalBars: true,
    search: false,
    metadata: false,
    push: false,
    news: false,
  };

  declaredTier(_market?: MarketCode): FeedTier {
    return 'unverified';
  }

  async getQuotes(instruments: Instrument[]): Promise<CapabilityResult<Quote[]>> {
    if (!publicFeedsEnabled()) return err('unsupported', 'Public adapter disabled; confirm data rights before enabling TOMTRADER_PUBLIC_FEEDS.');
    const wanted = instruments
      .map((i) => ({ i, code: thsCode(i) }))
      .filter((x): x is { i: Instrument; code: string } => Boolean(x.code))
      .slice(0, THS_MAX_QUOTE_REQUESTS);
    if (!wanted.length) return ok([]);

    const out: Quote[] = [];
    let lastError: { reason: 'rate-limited' | 'network'; message: string; retryAfterMs?: number } | null = null;
    for (const { i, code } of wanted) {
      const res = await raw(`${BASE}/v6/realhead/${code}/last.js`, {
        headers: { Referer: REFERER, Accept: '*/*' },
        retries: 1,
        timeoutMs: 8_000,
        priority: true,
      });
      if (!res.ok) {
        if (res.error.kind === 'rate-limit') {
          return out.length ? ok(out) : err(res.error.local ? 'backpressure' : 'rate-limited', res.error.message, res.error.retryAfterMs);
        }
        // A clean 404 / 4xx for one symbol is not a feed outage: skip it and
        // let the remaining failover providers answer for that instrument.
        if (res.error.kind === 'http' || res.error.kind === 'parse') { lastError = { reason: 'network', message: res.error.message }; continue; }
        lastError = { reason: 'network', message: res.error.message };
        continue;
      }
      if (res.res.status !== 200) { lastError = { reason: 'network', message: `10jqka returned HTTP ${res.res.status}` }; continue; }
      const payload = parseThsJsonp(res.res.body) as ThsRealheadPayload | null;
      const quote = parseThsRealhead(i, payload);
      if (quote) out.push(quote);
    }
    if (!out.length) return err(lastError?.reason ?? 'not-found', lastError?.message ?? '10jqka returned no quotes for the requested symbols.');
    return ok(out);
  }

  async getHistoricalBars(instrument: Instrument, range: BarRange, interval: BarInterval): Promise<CapabilityResult<Bars>> {
    if (!publicFeedsEnabled()) return err('unsupported', 'Public adapter disabled; confirm data rights before enabling TOMTRADER_PUBLIC_FEEDS.');
    const code = thsCode(instrument);
    if (!code) return err('unsupported', `10jqka public endpoints do not cover ${instrument.id}`);
    if (!thsSupports(range, interval)) {
      return err('unsupported', `10jqka public line endpoints supply daily (1M–1Y), weekly (3M–MAX) and monthly (1Y–MAX) history only; ${range}/${interval} uses another source.`);
    }
    const segment = PERIOD_SEGMENT[interval]!;
    const suffix = interval === '1d' ? `last${DAILY_COUNT[range] ?? 150}` : 'last';
    const res = await raw(`${BASE}/v6/line/${code}/${segment}/${suffix}.js`, {
      headers: { Referer: REFERER, Accept: '*/*' },
      retries: 1,
      timeoutMs: 12_000,
    });
    if (!res.ok) return err(res.error.local ? 'backpressure' : res.error.kind === 'rate-limit' ? 'rate-limited' : 'network', res.error.message, res.error.retryAfterMs);
    if (res.res.status !== 200) return err('not-found', `10jqka returned HTTP ${res.res.status} for ${instrument.id}`);
    const payload = parseThsJsonp(res.res.body) as { data?: string } | null;
    const tz = EXCHANGES[instrument.exchange]?.timezone ?? 'Asia/Shanghai';
    const parsed = parseThsLine(instrument, payload?.data);
    const bars = selectHistoryWindow(parsed, range, interval, Date.now(), tz);
    if (bars.length < 2) return err('not-found', `${instrument.id}: insufficient valid 10jqka ${range} bars`);
    // Daily/weekly/monthly lines are 前复权 for securities (verified against
    // Eastmoney's fqt=1 series) and raw for indices; declared, never hidden.
    const adjusted = instrument.assetType !== 'index';
    return ok({
      instrumentId: instrument.id,
      range,
      interval,
      adjusted,
      adjustment: adjusted ? 'dividend-adjusted' : 'raw',
      bars,
      meta: {
        provider: 'ths',
        tier: this.declaredTier(),
        currency: instrument.currency,
        exchangeTimezone: tz,
        receivedAt: Date.now(),
        lastBarAt: bars[bars.length - 1].time,
      },
    });
  }
}

export const ths = new ThsProvider();
