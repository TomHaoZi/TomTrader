import { fetchJson } from '../http';
import { publicFeedsEnabled } from './access';
import { err, ok } from '../types';
import type { BarInterval, BarRange, Bars, CapabilityResult, Instrument, MarketCode } from '../types';
import type { MarketDataProvider } from './provider';

/**
 * The ECB's free daily reference rates (api.frankfurter.app), verified live
 * 2026-12-22: USD→CNY 6.7042 for 2026-12-21 sits inside the Tencent whUSDCNY
 * quote spread of the same session, and the dated time-series endpoint answers
 * business days only with ISO dates. This is a CLOSE-ONLY source (ECB publishes
 * one reference rate per day): the bar's OHLC are the same number — a line,
 * never a fabricated candle — and weekends are absent because the ECB has no
 * print, which we mirror rather than invent.
 *
 * Scope: the `1d` interval over windows the service plans as daily
 * (1M–1Y); weekly/monthly aggregation was not probed and returns unsupported.
 * 5Y/MAX: frankfurter carries them but the app's plan requests `1wk`/`1mo`
 * intervals there — also unsupported — keeping the honest floor.
 */
const RANGE_START: Partial<Record<BarRange, number>> = {
  '5D': 12,
  '1M': 40,
  '3M': 95,
  '6M': 190,
  YTD: 380,
  '1Y': 380,
};

function pairOf(instrument: Instrument): { base: string; quote: string } | null {
  const m = /^([A-Z]{3})([A-Z]{3})=X$/.exec(instrument.displaySymbol);
  return m ? { base: m[1], quote: m[2] } : null;
}

class FrankfurterProvider implements MarketDataProvider {
  readonly id = 'frankfurter' as const;
  readonly label = 'ECB reference rates (Frankfurter)';
  readonly markets: MarketCode[] = ['FX', 'US'];
  readonly capabilities = { quotes: false, historicalBars: true, search: false, metadata: false, push: false, news: false };

  declaredTier(_market: MarketCode): 'unverified' {
    return 'unverified';
  }
  async getQuotes(_instruments: Instrument[]): Promise<CapabilityResult<never[]>> {
    return err('unsupported', 'Frankfurter publishes daily reference rates, not live quotes; the quote feeds are Tencent wh*/fx-open.');
  }

  async getHistoricalBars(instrument: Instrument, range: BarRange, interval: BarInterval): Promise<CapabilityResult<Bars>> {
    if (!publicFeedsEnabled()) return err('unsupported', 'Public adapter disabled; confirm data rights before enabling TOMTRADER_PUBLIC_FEEDS.');
    if (instrument.assetType !== 'currency') return err('unsupported', 'ECB rates cover currency pairs only.');
    if (interval !== '1d') return err('unsupported', 'The ECB publishes one daily reference rate; weekly/monthly aggregation is not probed.');
    const days = RANGE_START[range];
    if (!days) return err('unsupported', `No verified Frankfurter window for ${range}.`);
    const pair = pairOf(instrument);
    if (!pair) return err('unsupported', `Cannot read a currency pair from ${instrument.displaySymbol}.`);
    const end = new Date();
    const start = new Date(end.getTime() - days * 86_400_000);
    const iso = (d: Date) => d.toISOString().slice(0, 10);
    const res = await fetchJson<{ rates?: Record<string, Record<string, number>> }>(`https://api.frankfurter.app/${iso(start)}..${iso(end)}`, {
      query: { base: pair.base, symbols: pair.quote },
      retries: 2,
      timeoutMs: 10_000,
    });
    if (!res.ok) return err(res.error.local ? 'backpressure' : res.error.kind === 'rate-limit' ? 'rate-limited' : 'network', res.error.message, res.error.retryAfterMs);
    const rows = Object.entries(res.data.rates ?? {})
      .map(([date, m]) => ({ date, rate: Number(m?.[pair.quote]) }))
      .filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.date) && Number.isFinite(r.rate) && r.rate > 0)
      .sort((a, b) => a.date.localeCompare(b.date));
    if (rows.length < 2) return err('not-found', `ECB returned no ${pair.base}${pair.quote} series`);
    const bars = rows.map((r) => {
      // ECB reference rates are stamped for 16:00 CET publication; anchoring
      // at the day's UTC noon keeps every row inside its own calendar day in
      // both Beijing and New York display zones without claiming a venue tick.
      const time = Math.round(Date.parse(`${r.date}T12:00:00Z`) / 1000);
      return { time, open: r.rate, high: r.rate, low: r.rate, close: r.rate, volume: null };
    });
    return ok({
      instrumentId: instrument.id,
      range,
      interval: '1d',
      adjusted: false,
      adjustment: 'raw',
      bars,
      meta: { provider: 'frankfurter', tier: 'unverified', currency: instrument.currency, exchangeTimezone: 'UTC', receivedAt: Date.now(), lastBarAt: bars.at(-1)!.time },
    });
  }
}

export const frankfurter = new FrankfurterProvider();
