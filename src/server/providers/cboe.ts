import { raw } from '../http';
import { err, ok } from '../types';
import { utcFromLocalDate } from '../marketstatus';
import { selectHistoryWindow } from './eastmoney';
import { publicFeedsEnabled } from './access';
import type { MarketDataProvider } from './provider';
import type { BarInterval, BarRange, Bars, CapabilityResult, FeedTier, Instrument, MarketCode } from '../types';

/**
 * CBOE's own VIX_History.csv — the index OWNER's daily archive, no key,
 * verified live 2026-12-22: last printed row 12/21/2026 close 17.00 against
 * the Sina znb_VIX quote of 16.99 mid-session (the same series, one session
 * apart), FRED VIXCLS carrying identical values (12/18 17.39 in both). The
 * alternatives failed: EM 100.VIX answers rc=100, Tencent us.VIX is FROZEN
 * (its 120 kline rows end 2026-12-07 while the live quote prints 16.99 — a
 * stale series must never become a chart), Yahoo is the 403 the tablet keeps
 * hitting. That frozen-row trap is why this provider is allow-listed to the
 * one symbol CBOE actually owns.
 */
const HISTORY = 'https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv';

/** The instruments CBOE is the authoritative source for — nothing else. */
export const cboeSymbols = new Set(['index:US:^VIX']);

class CboeProvider implements MarketDataProvider {
  readonly id = 'cboe' as const;
  readonly label = 'CBOE (VIX history)';
  readonly markets: MarketCode[] = ['US'];
  readonly capabilities = { quotes: false, historicalBars: true, search: false, metadata: false, push: false, news: false };

  declaredTier(_market: MarketCode): FeedTier {
    return 'end-of-day';
  }

  async getQuotes(_instruments: never[]): Promise<CapabilityResult<never[]>> {
    return err('unsupported', 'CBOE publishes the daily VIX archive; the live VIX quote comes from Sina znb_VIX, cross-verified against it.');
  }

  async getHistoricalBars(instrument: Instrument, range: BarRange, interval: BarInterval): Promise<CapabilityResult<Bars>> {
    if (!publicFeedsEnabled()) return err('unsupported', 'Public adapter disabled; confirm data rights before enabling TOMTRADER_PUBLIC_FEEDS.');
    if (!cboeSymbols.has(instrument.id)) return err('unsupported', `CBOE is allow-listed for VIX only, not ${instrument.id}.`);
    if (interval !== '1d') return err('unsupported', 'CBOE archives daily closes only; no verified minute source exists for VIX.');

    const res = await raw(HISTORY, { retries: 1, timeoutMs: 15_000 });
    if (!res.ok) return err(res.error.local ? 'backpressure' : res.error.kind === 'rate-limit' ? 'rate-limited' : 'network', res.error.message, res.error.retryAfterMs);
    if (res.res.status !== 200) return err('network', `CBOE returned HTTP ${res.res.status}`);

    const bars = [];
    for (const line of res.res.body.split('\n')) {
      const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4}),([\d.]+),([\d.]+),([\d.]+),([\d.]+)$/.exec(line.trim());
      if (!m) continue; // header and any short rows
      const [, mo, dd, yyyy, o, h, l, c] = m;
      // VIX settles in the New York afternoon; the CSV DATE is the trade day,
      // so stamp it as the session open of that exchange-local calendar day.
      const time = Math.round(utcFromLocalDate('America/New_York', `${yyyy}-${mo.padStart(2, '0')}-${dd.padStart(2, '0')}`, 9 * 60 + 30) / 1000);
      const open = Number(o), high = Number(h), low = Number(l), close = Number(c);
      if (!Number.isFinite(open) || !Number.isFinite(close) || close <= 0) continue;
      bars.push({ time, open, high, low, close, volume: null });
    }
    if (bars.length < 2) return err('not-found', 'CBOE VIX archive parsed empty');
    bars.sort((a, b) => a.time - b.time);

    const selected = selectHistoryWindow(bars, range, interval, Date.now(), 'America/New_York');
    if (selected.length < 2) return err('not-found', `CBOE VIX archive has no ${range} window`);
    return ok({
      instrumentId: instrument.id,
      range,
      interval: '1d',
      adjusted: false,
      adjustment: 'raw',
      bars: selected,
      meta: { provider: 'cboe', tier: 'end-of-day', currency: 'USD', exchangeTimezone: 'America/New_York', receivedAt: Date.now(), lastBarAt: selected.at(-1)!.time },
    });
  }
}

export const cboe = new CboeProvider();
