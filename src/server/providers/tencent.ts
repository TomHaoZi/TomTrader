import { EXCHANGES } from '../exchanges';
import { fetchJson,raw } from '../http';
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
import { err,ok } from '../types';
import { publicFeedsEnabled } from './access';
import type { MarketDataProvider } from './provider';
import { parseEastmoneyNumber,selectHistoryWindow } from './eastmoney';

/**
 * Tencent (qt.gtimg.cn) — third independent quote source.
 *
 * Added deliberately as a failover, and because a second number for the same
 * index is the cheapest correctness check available: `tools/verify-universe.mts`
 * compares Yahoo, Eastmoney and Tencent on the same instruments and reports the
 * spread. Two agreeing sources turn "we trust the API" into a measurement.
 *
 * What this provider does NOT claim:
 *  - **volume**: the feed's volume fields differ by market (手 for China,
 *    mixed units elsewhere) and the unit is not documented per field. Volume is
 *    therefore left null rather than guessed; the UI shows an em dash and the
 *    coverage note in Settings says so.
 *  - **latency**: undocumented ⇒ tier `unverified`.
 *
 * The payload is GBK-encoded, which Node's TextDecoder handles natively.
 */

const BASE = 'https://qt.gtimg.cn/q=';
const HISTORY_BASE = 'https://web.ifzq.gtimg.cn/appstock/app/';
// The quote supplies authoritative US listing suffixes (AAPL.OQ, SPY.P,
// BRK.B.N). Omitting one can return two unrelated points rather than history.
const historyCodes = new Map<string, string>();

export class TencentProvider implements MarketDataProvider {
  readonly id = 'tencent' as const;
  readonly label = 'Tencent quotes and daily+ history (public web endpoints)';
  readonly markets: MarketCode[] = ['US', 'CN', 'HK', 'GB'];
  readonly capabilities = {
    quotes: true,
    historicalBars: true,
    search: false,
    metadata: false,
    push: false,
    news: false,
  };

  declaredTier(_market: MarketCode): FeedTier {
    return 'unverified';
  }

  async getQuotes(instruments: Instrument[]): Promise<CapabilityResult<Quote[]>> {
    if (!publicFeedsEnabled()) return err('unsupported', 'Public adapter disabled; confirm data rights before enabling TOMTRADER_PUBLIC_FEEDS.');
    const wanted = instruments
      .map((i) => ({ i, code: tencentCode(i) }))
      .filter((x): x is { i: Instrument; code: string } => Boolean(x.code));
    if (!wanted.length) return ok([]);

    const out: Quote[] = [];
    for (let start = 0; start < wanted.length; start += 50) {
      const chunk = wanted.slice(start, start + 50);
      const res = await raw(`${BASE}${chunk.map((c) => c.code).join(',')}`, { retries: 2, timeoutMs: 9_000, priority: true, responseEncoding: 'gb18030' });
      if (!res.ok) {
        return out.length ? ok(out) : err(res.error.local ? 'backpressure' : res.error.kind === 'rate-limit' ? 'rate-limited' : 'network', res.error.message, res.error.retryAfterMs);
      }
      if (res.res.status !== 200) return out.length ? ok(out) : err('network', `Tencent returned HTTP ${res.res.status}`);
      for (const line of parseFeed(res.res.body)) {
        const hit = chunk.find((c) => c.code === line.key);
        if (!hit) continue;
        // Family dispatch. The `uk` pence scaling applies ONLY to securities
        // that trade in GBX (stocks/ETFs); indices — ukUKX included — print
        // POINTS, and dividing them produced the device's `^FTSE last=107.53`
        // regression (vc24, 2026-12-22): FTSE 100 is ~10,753 points.
        const quote = hit.code.startsWith('hf_')
          ? parseHfQuote(hit.i, line)
          : hit.code.startsWith('wh')
            ? parseWhQuote(hit.i, line)
            : hit.code.startsWith('uk') && (hit.i.assetType === 'equity' || hit.i.assetType === 'etf')
              ? parseGbQuote(hit.i, line)
              : parseRow(hit.i, line);
        if (quote) {
          out.push(quote);
          const canonical = line.fields[2];
          if (hit.i.market === 'US' && canonical && /^[A-Za-z0-9./-]+\.[A-Z]{1,3}$/.test(canonical)) historyCodes.set(hit.i.id, `us${canonical}`);
        }
      }
    }
    return ok(out);
  }

  async getHistoricalBars(instrument: Instrument, range: BarRange, interval: BarInterval): Promise<CapabilityResult<Bars>> {
    if (!publicFeedsEnabled()) return err('unsupported', 'Public adapter disabled; confirm data rights before enabling TOMTRADER_PUBLIC_FEEDS.');
    // Intraday, verified live 2026-12-22: `usMinute/query` answers US stocks and
    // the indices this app maps (`us.INX`, `us.IXIC`) with New York-stamped
    // minutes, and `minute/query` does the same in Beijing time for A-shares
    // and HK. Eastmoney is not a second dependency any more: with its feed
    // refusing, a US 1D chart still comes from here.
    const intraday = interval === '1m' || interval === '5m' || interval === '15m';
    if (intraday && range === '1D' && (instrument.market === 'US' || instrument.market === 'CN' || instrument.market === 'HK')) {
      return this.getIntradayBars(instrument, range, interval, 1);
    }
    // Five-day trends groups the same minute rows per date (`day/query`);
    // verified for sh000001 and hk00700. The US five-day shape was not
    // observed, so US 5D keeps the older paths instead of an unverified URL.
    if (intraday && range === '5D' && (instrument.market === 'CN' || instrument.market === 'HK')) {
      return this.getIntradayBars(instrument, range, interval, 5);
    }
    if (!['1d', '1wk', '1mo'].includes(interval)) return err('unsupported', 'Tencent fallback supplies daily, weekly and monthly bars only; no verified intraday OHLC endpoint.');
    let code = tencentCode(instrument);
    if (code?.startsWith('wh') && interval !== '1d') return err('unsupported', 'Tencent FX history is verified on `day` rows only (fqkline whEURUSD probed 2026-12-22); weekly/monthly shapes were not observed.');
    if (!code || !['CN', 'HK', 'US'].includes(instrument.market)) return err('unsupported', `No Tencent history mapping for ${instrument.id}`);
    if (instrument.market === 'US') {
      // The canonical rewrite fixes table symbols whose exchange suffix the
      // mapping lacks (`AAPL` → `AAPL.OQ`, verified live). But its regex has no
      // vocabulary for dot-leading index names — `.DJI`, `.INX`, `.IXIC` — so
      // it never records them, and demanding it anyway dropped every Tencent US
      // index from daily history on the device (2026-12-22): ^DJI/^GSPC 1M went
      // `unavailable`, 3M served stale with `refresh-failed`, even though
      // `usfqkline` answers all three codes here with rows through 2026-12-21.
      // An explicit `tc:` entry is live-verified when it is added, so it is a
      // legitimate fallback — and a refused quote round must not block it.
      if (!historyCodes.has(instrument.id) && !instrument.providerSymbols?.tencent) {
        const quote = await this.getQuotes([instrument]);
        if (!quote.ok) return quote;
      }
      code = historyCodes.get(instrument.id) ?? (instrument.providerSymbols?.tencent ? code : null);
      if (!code) return err('unsupported', `Tencent did not supply a canonical US listing code for ${instrument.id}`);
    }
    const period = { '1d': 'day', '1wk': 'week', '1mo': 'month' }[interval as '1d'|'1wk'|'1mo'];
    const count = { '1D': 5, '5D': 10, '1M': 40, '3M': 80, '6M': 150, YTD: 320, '1Y': 320, '5Y': 320, MAX: 640 }[range];
    const endpoint = code.startsWith('wh') ? 'fqkline/get' : instrument.market === 'US' ? 'usfqkline/get' : instrument.market === 'HK' ? 'hkfqkline/get' : 'fqkline/get';
    const response = await fetchJson<{ code?: number; msg?: string; data?: Record<string, Record<string, unknown>> }>(HISTORY_BASE + endpoint, {
      query: { param: `${code},${period},,,${count},qfq` }, retries: 2, timeoutMs: 12_000,
    });
    if (!response.ok) return err(response.error.local ? 'backpressure' : response.error.kind === 'rate-limit' ? 'rate-limited' : 'network', response.error.message, response.error.retryAfterMs);
    if (response.data.code !== 0) return err('not-found', response.data.msg ?? 'Tencent returned no history');
    const payload = response.data.data?.[code];
    const adjustedRows = payload?.[`qfq${period}`];
    const adjusted = Array.isArray(adjustedRows);
    const rows = adjusted ? adjustedRows : payload?.[period];
    if (!Array.isArray(rows)) return err('not-found', `${instrument.id}: Tencent returned no ${period} series`);
    const timezone = EXCHANGES[instrument.exchange].timezone;
    const volumeMultiplier = instrument.market === 'CN' ? (/^sh68[89]/.test(code) ? 1 : 100) : null;
    const parsed = parseTencentHistory(rows, timezone, volumeMultiplier);
    const bars = selectHistoryWindow(parsed, range, interval, Date.now(), timezone);
    if (bars.length < 2) return err('not-found', `${instrument.id}: insufficient valid Tencent ${range} bars`);
    return ok({ instrumentId: instrument.id, range, interval, adjusted, adjustment: adjusted ? 'dividend-adjusted' : 'raw', bars,
      meta: { provider: 'tencent', tier: 'unverified', currency: instrument.currency, exchangeTimezone: timezone, receivedAt: Date.now(), lastBarAt: bars.at(-1)!.time } });
  }

  /**
   * One or five days of minute rows. The feed answers with a single day's
   * `HHMM price cumulativeVolume [amount]` strings (`minute`/`usMinute`) or
   * groups of `{date, data}` per day (`day`). Minutes carry a price, not an
   * OHLC tuple, so a bar's open/high/low/close are that price — a line chart,
   * never a manufactured candle. Volume is the intra-day running total: the
   * difference between rows is the minute's trade volume, and a negative
   * difference (a new segment or a corrected feed) stays null.
   */
  private async getIntradayBars(instrument: Instrument, range: BarRange, interval: BarInterval, days: 1 | 5): Promise<CapabilityResult<Bars>> {
    const code = tencentCode(instrument);
    if (!code) return err('unsupported', `No Tencent history mapping for ${instrument.id}`);
    const endpoint = days === 5 ? 'day/query' : instrument.market === 'US' ? 'usMinute/query' : 'minute/query';
    const res = await fetchJson<{ code?: number; msg?: string; data?: Record<string, { data?: unknown }> }>(HISTORY_BASE + endpoint, {
      query: { code },
      retries: 2,
      timeoutMs: 12_000,
    });
    if (!res.ok) return err(res.error.local ? 'backpressure' : res.error.kind === 'rate-limit' ? 'rate-limited' : 'network', res.error.message, res.error.retryAfterMs);
    if (res.data.code !== 0) return err('not-found', res.data.msg ?? 'Tencent returned no intraday data');
    const node = res.data.data?.[code]?.data;
    // `day/query` groups by date; the minute feeds answer one group with the
    // date at its side.
    const groups: { date?: string; data?: string[] }[] = Array.isArray(node)
      ? (node as { date?: string; data?: string[] }[])
      : node && typeof node === 'object' && Array.isArray((node as { data?: string[] }).data)
        ? [{ date: (node as { date?: string }).date, data: (node as { data?: string[] }).data }]
        : [];
    const timezone = EXCHANGES[instrument.exchange].timezone;
    // Units follow the daily convention: China quotes lots (×100) except the
    // 688/689 STAR boards; HK and US minute-volume units are not documented,
    // so they stay null rather than being guessed.
    const volumeMultiplier = instrument.market === 'CN' ? (/^sh68[89]/.test(code) ? 1 : 100) : null;
    // The venue's own last close, auction window included: HK's 16:10 ends up
    // in `afterCloseMin`, Shanghai's cash session simply stops at 15:00.
    const sessions = EXCHANGES[instrument.exchange]?.sessions;
    const lastSession = sessions?.[sessions.length - 1];
    const sessionEndMin = lastSession ? (lastSession.afterCloseMin ?? lastSession.closeMin) : undefined;
    const parsed = selectHistoryWindow(parseTencentMinuteGroups(groups, timezone, volumeMultiplier, sessionEndMin), range, interval, Date.now(), timezone);
    if (parsed.length < 2) return err('not-found', `${instrument.id}: Tencent returned no usable intraday rows`);
    return ok({
      instrumentId: instrument.id,
      range,
      interval,
      adjusted: false,
      adjustment: 'raw',
      bars: parsed,
      meta: { provider: 'tencent', tier: 'unverified', currency: instrument.currency, exchangeTimezone: timezone, receivedAt: Date.now(), lastBarAt: parsed.at(-1)!.time },
    });
  }
}

interface FeedLine {
  key: string;
  fields: string[];
}

/** `v_hkHSI="100~恒生指数~HSI~…";` — ~ separated, GBK, one line per code. */
export function parseFeed(text: string): FeedLine[] {
  const decoded = looksLikeUtf8(text) ? text : text;
  const lines: FeedLine[] = [];
  for (const match of decoded.matchAll(/v_([A-Za-z0-9_.\-]+)="([^"]*)"/g)) {
    if (match[1] === 'pv_none_match') continue;
    lines.push({ key: match[1], fields: match[2].split('~') });
  }
  return lines;
}

function looksLikeUtf8(text: string): boolean {
  // The raw body arrives as bytes decoded with the wrong codec if something
  // upstream changed it; replacement characters are the visible symptom.
  return !text.includes('\ufffd');
}

function parseRow(instrument: Instrument, line: FeedLine): Quote | null {
  const f = line.fields;
  const num = (i: number): number | null => {
    const v = f[i];
    if (v === undefined || v === '' || v === '-') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const last = num(3);
  if (last === null || last === 0) return null;
  const previousClose = num(4);
  const change = num(31) ?? (previousClose !== null ? last - previousClose : null);
  const changePercent = num(32) ?? (previousClose && change !== null ? (change / previousClose) * 100 : null);
  const stamp = parseStamp(f[30], instrument);

  return {
    instrumentId: instrument.id,
    last,
    previousClose,
    change,
    changePercent,
    dayHigh: num(33),
    dayLow: num(34),
    open: num(5),
    // No documented unit ⇒ null. A dash is honest; a wrong number is not.
    volume: null,
    exchangeTimestamp: stamp,
    receivedAt: Date.now(),
    tier: 'unverified',
    quality: 'cached',
    provider: 'tencent',
    session: stamp ? 'regular' : null,
    currency: instrument.currency,
    // Field 45 is total market value in 亿 of the listing currency, verified
    // across markets on 2026-12-22: AAPL 49544.57×1e8 ≈ price × the feed's own
    // total-share field, sh600519 18762.85 and hk00700 31762.41 each match.
    // Indices print a constituent aggregate (or blank) there, so they are
    // excluded by asset type rather than by value.
    marketCap:
      ['US', 'CN', 'HK'].includes(instrument.market) && (instrument.assetType === 'equity' || instrument.assetType === 'etf')
        ? (() => {
            const yi = num(45);
            return yi !== null && yi > 0 ? yi * 1e8 : null;
          })()
        : null,
    // Field 46 is an English display name on most listings, but not all: on
    // some index rows it holds a number. Only accept something name-shaped,
    // because this value is used to relabel the instrument in the UI.
    vendorName: pickName([f[46], f[1]]),
  };
}

/**
 * London listings quote in PENCE on this host — verified triangulation
 * 2026-12-22: ukHSBA 1196.4 GBp ÷ 100 × GBP/HKD (whGBPUSD 1.2777 ×
 * whUSDHKD 7.8297 ≈ 10.00) ≈ 119.7 HKD against hk00005's live 119.600 HKD.
 * Everything money-shaped divides by 100; the percent field is already
 * percent; history/units beyond quotes stay unmapped for GB.
 */
function parseGbQuote(instrument: Instrument, line: FeedLine): Quote | null {
  const quote = parseRow(instrument, line);
  if (!quote) return null;
  const per = (v: number | null) => (v === null ? null : v / 100);
  return { ...quote, last: per(quote.last) ?? 0, previousClose: per(quote.previousClose), change: per(quote.change), dayHigh: per(quote.dayHigh), dayLow: per(quote.dayLow), open: per(quote.open), marketCap: null };
}

/**
 * Two overseas families ride the same quote host in their own shapes, both
 * verified from this machine 2026-12-22 with arithmetic self-checks (price
 * minus prevClose equals the row's own change field on every sample):
 * `hf_*` world futures are COMMA-separated — price [0], change % [1],
 * high [4], low [5], Beijing HH:MM:SS [6], prevClose [7], Beijing date [12] —
 * and `wh*` FX keeps the tilde shape with price [3], compact Beijing stamp
 * [5], prevClose [6], open [7], high [8], low [9], change [12], pct [13].
 * The Beijing clock tracked live probes to the second (04:00:45 / 04:01:13
 * against UTC 20:01). Neither family documents its volume units, so volume
 * stays null, and neither prints a market cap or a trustworthy English name.
 */
function beijingStampToEpochSeconds(dateText: string, timeText: string): number | null {
  const day = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(dateText.trim());
  const clock = /^(\d{2})(\d{2})(\d{2})?$/.exec(timeText.trim());
  if (!day || !clock) return null;
  const minutes = Number(clock[1]) * 60 + Number(clock[2]);
  return Math.round((utcFromLocalDate('Asia/Shanghai', `${day[1]}-${day[2]}-${day[3]}`, minutes) + Number(clock[3] ?? 0) * 1000) / 1000);
}

function parseHfQuote(instrument: Instrument, line: FeedLine): Quote | null {
  const f = (line.fields[0] ?? '').split(',');
  const num = (i: number): number | null => {
    const v = f[i];
    if (v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const last = num(0);
  const previousClose = num(7);
  if (last === null || last <= 0 || previousClose === null || previousClose <= 0) return null;
  const exchangeTimestamp = beijingStampToEpochSeconds(f[12] ?? '', (f[6] ?? '').replace(/:/g, ''));
  // COMEX copper prints in US CENTS per pound on both Chinese feeds (549.45
  // here, 548.55 on Sina's daily close — matching to the tick), while the
  // contract — and every other `hf_` row — is dollars (GC 3633/oz, CL 81/bbl,
  // NG 2.29/mmbtu, SI 42/oz). Scale only HG into the instrument's declared
  // USD so the detail page's currency label stays true; the sina history rows
  // for HG scale with the same rule.
  const cents = instrument.displaySymbol === 'HG=F';
  const money = (v: number | null) => (v === null ? null : cents ? v / 100 : v);
  if (cents) {
    return buildHfQuote(instrument, money(last), money(previousClose), num(1), money(num(4)), money(num(5)), exchangeTimestamp);
  }
  return buildHfQuote(instrument, last, previousClose, num(1), num(4), num(5), exchangeTimestamp);
}

function buildHfQuote(instrument: Instrument, last: number | null, previousClose: number | null, changePercent: number | null, dayHigh: number | null, dayLow: number | null, exchangeTimestamp: number | null): Quote | null {
  if (last === null || previousClose === null) return null;
  const change = last - previousClose;
  return {
    instrumentId: instrument.id, last, previousClose, change,
    changePercent: changePercent ?? (change / previousClose) * 100,
    dayHigh, dayLow, open: null, volume: null,
    exchangeTimestamp, receivedAt: Date.now(), tier: 'unverified', quality: 'cached', provider: 'tencent',
    session: exchangeTimestamp !== null ? 'regular' : null, currency: instrument.currency, marketCap: null, vendorName: null,
  };
}

function parseWhQuote(instrument: Instrument, line: FeedLine): Quote | null {
  const f = line.fields;
  const num = (i: number): number | null => {
    const v = f[i];
    if (v === undefined || v === '' || v === '-') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const last = num(3);
  const previousClose = num(6);
  if (last === null || last <= 0 || previousClose === null || previousClose <= 0) return null;
  const stamp = f[5] ?? '';
  const exchangeTimestamp = beijingStampToEpochSeconds(stamp.slice(0, 8), stamp.slice(8));
  const change = num(12) ?? last - previousClose;
  return {
    instrumentId: instrument.id, last, previousClose, change,
    changePercent: num(13) ?? (change / previousClose) * 100,
    dayHigh: num(8), dayLow: num(9), open: num(7), volume: null,
    exchangeTimestamp, receivedAt: Date.now(), tier: 'unverified', quality: 'cached', provider: 'tencent',
    session: exchangeTimestamp !== null ? 'regular' : null, currency: instrument.currency, marketCap: null, vendorName: null,
  };
}

/**
 * The feed prints two timestamp shapes: `2026-11-06 16:37:09` and the compact
 * `20261106161401`. Both are *exchange-local* strings with no offset, so they
 * are converted with the venue's own zone — the same routine the calendar uses,
 * which is what keeps a source timestamp and a session state consistent.
 */
export function parseStamp(value: string | undefined, instrument: Instrument): number | null {
  if (!value) return null;
  const tz = EXCHANGES[instrument.exchange].timezone;
  const dashed = /^(\d{4})[-/](\d{2})[-/](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(value.trim());
  const compact = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(value.trim());
  const parts = dashed
    ? [dashed[1], dashed[2], dashed[3], Number(dashed[4]), Number(dashed[5]), Number(dashed[6])]
    : compact
      ? [compact[1], compact[2], compact[3], Number(compact[4]), Number(compact[5]), Number(compact[6])]
      : null;
  if (!parts) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? Math.round(parsed / 1000) : null;
  }
  const [y, m, d, hh, mi, ss] = parts;
  // utcFromLocalDate answers in ms; the Quote contract is epoch seconds.
  const ms = utcFromLocalDate(tz, `${y}-${m}-${d}`, Number(hh) * 60 + Number(mi)) + Number(ss) * 1000;
  return Math.round(ms / 1000);
}

const NAME_SHAPE = /^[A-Za-z\u4e00-\u9fff][A-Za-z0-9 ()&.,·\-–\u4e00-\u9fff]*$/;

function pickName(candidates: (string | undefined)[]): string | null {
  for (const c of candidates) {
    if (!c) continue;
    const trimmed = c.trim();
    if (trimmed.length < 2) continue;
    if (NAME_SHAPE.test(trimmed)) return trimmed;
  }
  return null;
}

/** Vendor key for the Tencent feed, derived from the instrument mapping. */
export function tencentCode(instrument: Instrument): string | null {
  const explicit = instrument.providerSymbols?.tencent;
  if (explicit) return explicit.startsWith('tc:') ? explicit.slice(3) : explicit;
  const symbol = instrument.displaySymbol;
  switch (instrument.market) {
    case 'US':
      if (symbol.startsWith('^')) return null;
      if (symbol.includes('=')) return null;
      return `us${symbol.replace(/-/g, '.')}`;
    case 'CN':
      if (instrument.exchange === 'CNE') return `sh${symbol}`;
      if (instrument.exchange === 'XSHE') return `sz${symbol}`;
      return null;
    case 'HK':
      return /^\d+$/.test(symbol) ? `hk${symbol}` : null;
    case 'GB':
      return null;
    default:
      return null;
  }
}

export const tencent = new TencentProvider();


/**
 * Minute rows from `minute/query`, `usMinute/query` and `day/query`:
 * `"HHMM price cumulativeVolume [amount]"`, stamped in the venue's own wall
 * clock (New York for US listings — verified live, sessions 0930→1300 while
 * Beijing read 2230→0000; Beijing for A-shares; local for HK including its
 * closing-auction tail). One bar per row at the row price; volume is the
 * per-row difference of the running total.
 */
export function parseTencentMinuteGroups(groups: { date?: string; data?: string[] }[], timezone: string, volumeMultiplier: 1 | 100 | null, sessionEndMin?: number): Bar[] {
  const out: Bar[] = [];
  for (const group of groups) {
    const day = /^(\d{4})(\d{2})(\d{2})$/.exec(String(group.date ?? ''));
    if (!day) continue;
    const iso = `${day[1]}-${day[2]}-${day[3]}`;
    let previousCumulative: number | null = null;
    for (const row of group.data ?? []) {
      const cells = String(row).trim().split(/\s+/);
      const hm = /^(\d{2})(\d{2})$/.exec(cells[0] ?? '');
      const price = parseEastmoneyNumber(cells[1]);
      const cumulative = parseEastmoneyNumber(cells[2]);
      if (!hm || price === null || price <= 0) continue;
      const minuteOfDay = Number(hm[1]) * 60 + Number(hm[2]);
      const prev = previousCumulative;
      const delta = cumulative === null || cumulative < 0 ? null : prev === null ? cumulative : cumulative - prev;
      previousCumulative = cumulative;
      // Rows stamped past the venue's close (auction window included) split
      // into two kinds, both seen live on the device's feed 2026-12-22:
      // a stamp like `1831` carrying the day's real closing-auction volume
      // (keep the value, clamp the stamp to the auction close so the axis
      // does not stretch two hours past 16:10), and flat stub rows whose
      // running total has stopped moving (drop them: no trades, junk time).
      if (sessionEndMin !== undefined && minuteOfDay > sessionEndMin) {
        const realActivity = cumulative !== null && (prev === null || cumulative > prev);
        if (!realActivity) continue;
      }
      const stamped = sessionEndMin !== undefined && minuteOfDay > sessionEndMin ? sessionEndMin : minuteOfDay;
      const time = Math.round(utcFromLocalDate(timezone, iso, stamped) / 1000);
      const volume = delta === null || delta < 0 || volumeMultiplier === null ? null : delta * volumeMultiplier;
      out.push({ time, open: price, high: price, low: price, close: price, volume });
    }
  }
  return [...new Map(out.map((bar) => [bar.time, bar])).values()].sort((a, b) => a.time - b.time);
}

/** Tencent daily+ rows are [date, open, close, high, low, volume, ...]. */export function parseTencentHistory(rows: unknown[], timezone: string, volumeMultiplier: 1 | 100 | null): Bar[] {
  const unique = new Map<number, Bar>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 5 || typeof row[0] !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row[0])) continue;
    const isoDate = new Date(`${row[0]}T00:00:00Z`);
    if (!Number.isFinite(isoDate.getTime()) || isoDate.toISOString().slice(0, 10) !== row[0]) continue;
    const [o, c, h, l] = row.slice(1, 5).map(parseEastmoneyNumber);
    if (o === null || c === null || h === null || l === null || ![o, c, h, l].every(Number.isFinite) || h < Math.max(o, c) || l > Math.min(o, c)) continue;
    const time = Math.round(utcFromLocalDate(timezone, row[0], 0) / 1000);
    const volume = parseEastmoneyNumber(row[5]);
    // AKShare documents CN lots except sh688/sh689, which already use shares.
    // HK/US volume units remain unknown instead of being guessed.
    unique.set(time, { time, open: o, close: c, high: h, low: l, volume: volumeMultiplier !== null && volume !== null && volume >= 0 ? volume * volumeMultiplier : null });
  }
  return [...unique.values()].sort((a, b) => a.time - b.time);
}
