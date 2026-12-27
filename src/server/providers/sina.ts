import { raw } from '../http';
import { publicFeedsEnabled } from './access';
import { EXCHANGES } from '../exchanges';
import { utcFromLocalDate } from '../marketstatus';
import { err, ok } from '../types';
import type { BarInterval, BarRange, Bars, CapabilityResult, Instrument, MarketCode, Quote,SearchResult, ExchangeCode} from '../types';
import type { MarketDataProvider } from './provider';
import { symbolFor } from './provider';
import { parseTencentHistory } from './tencent';
import { selectHistoryWindow } from './eastmoney';

/**
 * Sina's keyless world-futures history, the only public no-auth daily source
 * for COMEX/NYMEX front months that survived live probing on 2026-12-22.
 * Cross-validated against the Tencent `hf_*` quote family on the same day:
 * GC daily close 3631.80 against a live quote of 3632.19, CL 81.66/81.59,
 * SI 42.185/42.2, NG 2.304/2.29, HG 548.55/548.5 — rows run through the
 * latest session and the arithmetic agrees with the independent feed.
 *
 * Scope is deliberately narrow: the daily endpoint answers five symbols and
 * the weekly endpoint returns ZERO rows (probed), so anything but `1d` on
 * anything but these commodities is `unsupported`, not a guess.
 */
const DAILY_SYMBOLS: Record<string, string> = {
  'GC=F': 'GC',
  'SI=F': 'SI',
  'HG=F': 'HG',
  'CL=F': 'CL',
  'NG=F': 'NG',
};

export function sinaCode(instrument: Instrument): string | null {
  if (instrument.assetType !== 'commodity') return null;
  return DAILY_SYMBOLS[instrument.displaySymbol] ?? null;
}

function parseZnbQuote(instrument: Instrument, f: string[]): Quote | null {
  const num = (i: number): number | null => {
    const n = Number(f[i]);
    return Number.isFinite(n) ? n : null;
  };
  const last = num(1);
  const previousClose = num(9);
  if (last === null || last <= 0) return null;
  const change = num(2);
  const stamp = /\d{4}-\d{2}-\d{2}/.test(f[6] ?? '') && /^\d{2}:\d{2}:\d{2}$/.test(f[7] ?? '')
    ? Math.round((utcFromLocalDate('Asia/Shanghai', f[6], Number(f[7].slice(0, 2)) * 60 + Number(f[7].slice(3, 5))) + Number(f[7].slice(6)) * 1000) / 1000)
    : null;
  return {
    instrumentId: instrument.id, last, previousClose,
    change: change ?? (previousClose !== null ? last - previousClose : null),
    changePercent: num(3),
    dayHigh: num(10), dayLow: num(11), open: num(8),
    volume: null,
    exchangeTimestamp: stamp, receivedAt: Date.now(), tier: 'unverified', quality: 'cached', provider: 'sina',
    session: stamp !== null ? 'regular' : null, currency: instrument.currency, marketCap: null, vendorName: null,
  };
}

class SinaProvider implements MarketDataProvider {
  readonly id = 'sina' as const;
  readonly label = 'Sina Finance (public)';
  readonly markets: MarketCode[] = ['US', 'EU', 'FR', 'GB', 'JP', 'KR', 'AU', 'TW', 'IN', 'BR', 'FX'];
  readonly capabilities = { quotes: true, historicalBars: true, search: true, metadata: false, push: false, news: false };

  declaredTier(_market: MarketCode): 'unverified' {
    return 'unverified';
  }

  /**
   * suggest3.sinajs.cn - the fallback suggester. LIVE-VERIFIED 2026-12-22:
   * Chinese names (寒武纪 -> 11/sh688256), bare codes (300750 -> sz300750) and
   * US tickers (MSTR -> type 41). Type 11 = A-share (the symbol carries the
   * sh/sz venue), 41 = US; every other type (funds, crypto, indexes) is
   * skipped until its quotes are proven fetchable. HK names came back EMPTY
   * here, which is exactly why Eastmoney leads the chain.
   */
  async search(query: string): Promise<CapabilityResult<SearchResult[]>> {
    if (!publicFeedsEnabled()) return err('unsupported', 'Public adapter disabled; confirm data rights before enabling TOMTRADER_PUBLIC_FEEDS.');
    const res = await raw('https://suggest3.sinajs.cn/suggest/', {
      query: { type: '', key: query.trim() },
      headers: { Referer: 'https://finance.sina.com.cn' },
      retries: 1,
      timeoutMs: 8_000,
      responseEncoding: 'gb18030',
    });
    if (!res.ok) return err(res.error.local ? 'backpressure' : res.error.kind === 'rate-limit' ? 'rate-limited' : 'network', res.error.message, res.error.retryAfterMs);
    if (res.res.status !== 200) return err('network', `Sina suggest returned HTTP ${res.res.status}`);
    const m = /var suggestvalue="([^"]*)"/.exec(res.res.body);
    const results: SearchResult[] = [];
    for (const entry of (m?.[1] ?? '').split(';').filter(Boolean)) {
      const f = entry.split(',');
      const type = f[1];
      const symbol = f[3];
      const dispName = f[4];
      if (type === '11' && /^(sh|sz)\d{6}$/.test(symbol)) {
        const market: MarketCode = 'CN';
        const exchange: ExchangeCode = symbol.startsWith('sh') ? 'CNE' : 'XSHE';
        const code = symbol.slice(2);
        results.push({
          instrument: {
            id: `equity:CN:${code}`, displaySymbol: code, vendorSymbol: symbol,
            name: dispName || f[0] || code, nameZh: null, assetType: 'equity', market, exchange, currency: 'CNY',
          },
          matchedOn: code === query.trim() ? 'symbol' : 'name',
          lastQuoteAt: null,
        });
      } else if (type === '41' && /^[A-Za-z.]{1,8}$/.test(symbol)) {
        const code = symbol.toUpperCase();
        results.push({
          instrument: {
            id: `equity:US:${code}`, displaySymbol: code, vendorSymbol: code,
            name: dispName || f[0] || code, nameZh: null, assetType: 'equity', market: 'US', exchange: 'XNAS', currency: 'USD',
          },
          matchedOn: code === query.trim().toUpperCase() ? 'symbol' : 'name',
          lastQuoteAt: null,
        });
      }
    }
    return ok(results);
  }

  /**
   * `znb_*` global-index quotes, verified live 2026-12-22: layout
   * `名称,价格,涨跌,涨跌%,_,epoch,日期,时间(北京),今开,昨收,最高,最低,…`
   * with arithmetic self-checks (price − change = 昨收 on every row) and an
   * exact cross-feed match — znb_FTSE 10753.45/10684.84/16:35-GMT equals the
   * Tencent ukUKX quote. The `int_*` family was REJECTED as a source: no
   * timestamp, and its Nikkei level contradicts znb_NKY's.
   */
  async getQuotes(instruments: Instrument[]): Promise<CapabilityResult<Quote[]>> {
    if (!publicFeedsEnabled()) return err('unsupported', 'Public adapter disabled; confirm data rights before enabling TOMTRADER_PUBLIC_FEEDS.');
    const wanted = instruments
      .map((i) => ({ i, code: symbolFor(i, 'sina') }))
      .filter((x): x is { i: Instrument; code: string } => Boolean(x.code));
    if (!wanted.length) return ok([]);
    const res = await raw('https://hq.sinajs.cn/list=' + wanted.map((w) => w.code).join(','), {
      headers: { Referer: 'https://finance.sina.com.cn' },
      retries: 2,
      timeoutMs: 10_000,
      responseEncoding: 'gb18030',
    });
    if (!res.ok) return err(res.error.local ? 'backpressure' : res.error.kind === 'rate-limit' ? 'rate-limited' : 'network', res.error.message, res.error.retryAfterMs);
    if (res.res.status !== 200) return err('network', `Sina returned HTTP ${res.res.status}`);
    const out: Quote[] = [];
    for (const { i, code } of wanted) {
      const line = new RegExp('hq_str_' + code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '="([^"]*)"').exec(res.res.body);
      const q = line ? parseZnbQuote(i, line[1].split(',')) : null;
      if (q) out.push(q);
    }
    return ok(out);
  }

  supportsHistory(instrument: Instrument): boolean {
    return Boolean(sinaCode(instrument));
  }

  async getHistoricalBars(instrument: Instrument, range: BarRange, interval: BarInterval): Promise<CapabilityResult<Bars>> {
    if (!publicFeedsEnabled()) return err('unsupported', 'Public adapter disabled; confirm data rights before enabling TOMTRADER_PUBLIC_FEEDS.');
    const symbol = sinaCode(instrument);
    if (!symbol) return err('unsupported', `No verified Sina history mapping for ${instrument.id}`);
    if (interval !== '1d') return err('unsupported', 'Sina world-futures history is daily only; the weekly endpoint answers zero rows (probed 2026-12-22).');
    const res = await raw('https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20t=/GlobalFuturesService.getGlobalDailyKLine', {
      query: { symbol },
      headers: { Referer: 'https://finance.sina.com.cn' },
      retries: 2,
      timeoutMs: 12_000,
    });
    if (!res.ok) return err(res.error.local ? 'backpressure' : res.error.kind === 'rate-limit' ? 'rate-limited' : 'network', res.error.message, res.error.retryAfterMs);
    if (res.res.status !== 200) return err('network', `Sina returned HTTP ${res.res.status}`);
    const jsonp = /\((\[[\s\S]*\])\s*\)\s*;?\s*$/.exec(res.res.body);
    let rows: { date?: string; open?: string; high?: string; low?: string; close?: string }[] = [];
    try {
      rows = JSON.parse(jsonp?.[1] ?? '[]');
    } catch {
      rows = [];
    }
    // Copper history is cents/pound on this feed too (548.55 matched the
    // Tencent hf_HG quote to the tick) — same /100 as the quote parser, so a
    // chart and its header never disagree.
    const scale = symbol === 'HG' ? 100 : 1;
    const money = (v: string) => String(Number(v) / scale);
    const shaped = rows
      .filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(String(r.date ?? '')) && Number(r.close) > 0)
      .map((r) => [String(r.date), money(String(r.open)), money(String(r.close)), money(String(r.high)), money(String(r.low)), '0']);
    if (shaped.length < 2) return err('not-found', `Sina returned no usable ${symbol} daily rows`);
    const timezone = EXCHANGES[instrument.exchange]?.timezone ?? 'America/New_York';
    // `0` volume rows on this feed are placeholders, not trades — the null
    // multiplier keeps them from becoming fake share counts.
    const parsed = selectHistoryWindow(parseTencentHistory(shaped, timezone, null), range, interval, Date.now(), timezone);
    if (parsed.length < 2) return err('not-found', `Sina ${symbol}: no bars inside the ${range} window`);
    return ok({
      instrumentId: instrument.id,
      range,
      interval,
      adjusted: false,
      adjustment: 'raw',
      bars: parsed,
      meta: { provider: 'sina', tier: 'unverified', currency: instrument.currency, exchangeTimezone: timezone, receivedAt: Date.now(), lastBarAt: parsed.at(-1)!.time },
    });
  }
}

export const sina = new SinaProvider();
