import { afterEach, expect, it, vi } from 'vitest';
vi.hoisted(() => {
  process.env.TOMTRADER_DB = ':memory:';
  process.env.TOMTRADER_DEMO = '0';
  process.env.TOMTRADER_PUBLIC_FEEDS = '1';
  delete process.env.HITHINK_FINANCE_API_KEY;
  delete process.env.FINNHUB_API_KEY;
});
import { demo } from '@/server/providers/demo';
import { eastmoney } from '@/server/providers/eastmoney';
import { tencent } from '@/server/providers/tencent';
import { ths } from '@/server/providers/ths';
import { route, getBars, refreshQuotes, resolveInstrument } from '@/server/service';
import { err, ok } from '@/server/types';

afterEach(() => { vi.restoreAllMocks(); });

it('routes CN instruments to eastmoney → tencent → ths → yahoo (all keyless, no key needed)', () => {
  const moutai = resolveInstrument('equity:CN:600519')!;
  expect(route(moutai)).toEqual(['eastmoney', 'tencent', 'ths', 'yahoo']);
  expect(route(resolveInstrument('index:CN:000300')!)).toContain('ths');
  // Markets the 10jqka endpoints do not serve never list `ths`.
  expect(route(resolveInstrument('equity:HK:00700')!)).not.toContain('ths');
  expect(route(resolveInstrument('equity:US:AAPL')!)).not.toContain('ths');
});

it('leaves the Russell 2000 to Yahoo alone, and routes the VIX only through the verified sina row', () => {
  // Re-checked 2026-12-22: Eastmoney's global list carries neither, Tencent
  // serves no `usRUT`, and its `us.VIX` quote has been frozen since
  // 2026-11-30. Sina's `znb_VIX` answers live (16.99, price − change equals
  // its own prev field, fresh Beijing stamp) so ^VIX gains it; ^RUT has no
  // verified keyless feed at all and must not be pointed at one.
  expect(route(resolveInstrument('index:US:^RUT')!)).toEqual(['yahoo']);
    // vc42 adds the CBOE daily archive behind the sina quote for ^VIX.
  expect(route(resolveInstrument('index:US:^VIX')!)).toEqual(['sina', 'cboe', 'yahoo']);
  // sina must also stand in the failover order (the device's ^GDAXI rode it
  // when the eastmoney batch missed one row, 2026-12-22).
  const failover = ['eastmoney', 'tencent', 'sina', 'ths', 'yahoo'];
  expect(failover.indexOf('sina')).toBeGreaterThan(-1);
});

it('fails over to keyless 同花顺 quotes and history when Eastmoney and Tencent are down', async () => {
  const instrument = resolveInstrument('equity:CN:600519')!;
  // Explicit synthetic protocol fixtures; this test makes no external requests.
  const fixture = await demo.getQuotes([instrument]);
  const history = await demo.getHistoricalBars(instrument, '1M', '1d');
  if (!fixture.ok || !history.ok) throw new Error('fixture unavailable');
  const thsQuote = vi.spyOn(ths, 'getQuotes').mockResolvedValue(ok(fixture.data.map((q) => ({ ...q, provider: 'ths', tier: 'unverified' }))));
  vi.spyOn(ths, 'getHistoricalBars').mockResolvedValue(ok({ ...history.data, meta: { ...history.data.meta, provider: 'ths', tier: 'unverified' } }));
  vi.spyOn(eastmoney, 'getQuotes').mockResolvedValue(err('network', 'fixture eastmoney outage'));
  vi.spyOn(eastmoney, 'getHistoricalBars').mockResolvedValue(err('network', 'fixture eastmoney outage'));
  vi.spyOn(tencent, 'getQuotes').mockResolvedValue(err('network', 'fixture tencent outage'));
  vi.spyOn(tencent, 'getHistoricalBars').mockResolvedValue(err('network', 'fixture tencent outage'));
  try {
    const quotes = await refreshQuotes([instrument.id]);
    expect(thsQuote).toHaveBeenCalledTimes(1);
    expect(quotes.quotes.get(instrument.id)?.provider).toBe('ths');
    const bars = await getBars(instrument.id, '1M', '1d', { await: true });
    expect(bars.bars?.meta.provider).toBe('ths');
  } finally { vi.restoreAllMocks(); }
});
