import { afterEach, describe, expect, it, vi } from 'vitest';
vi.hoisted(() => { process.env.TOMTRADER_PUBLIC_FEEDS = '1'; });
vi.mock('@/server/http', () => ({ fetchJson: vi.fn() }));
import { fetchJson } from '@/server/http';
import { instrumentById } from '@/server/instruments';
import { eastmoney, fetchMarketCap } from '@/server/providers/eastmoney';

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

describe('Eastmoney historical payload integrity', () => {
  it.each(['1m', '1d'] as const)('rejects missing OHLC and orders/deduplicates actual payload rows (%s)', async (interval) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-11T02:00:00Z'));
    const stamps = interval === '1m' ? ['2026-11-11 09:31', '2026-11-11 09:32', '2026-11-11 09:33'] : ['2026-11-09', '2026-11-10', '2026-11-11'];
    const rows = [
      `${stamps[2]},101,102,103,100,-`,
      `${stamps[0]},100,101,102,99,2`,
      `${stamps[1]},,,,,-`, // missing OHLC must never become a 0-price candle
      `${stamps[1]},100,-,102,99,3`,
      `${stamps[0]},100,101,102,99,2`, // duplicate instant must not reach the chart
    ];
    vi.mocked(fetchJson).mockResolvedValue({ ok: true, data: { data: interval === '1m' ? { trends: rows } : { klines: rows } } } as never);
    const result = await eastmoney.getHistoricalBars(instrumentById('equity:CN:600519')!, interval === '1m' ? '1D' : '1M', interval);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.data.bars).toHaveLength(2);
    expect(result.data.bars[0].time).toBeLessThan(result.data.bars[1].time);
    expect(result.data.bars[0].volume).toBe(200);
    expect(result.data.bars[1].volume).toBeNull();
    expect(result.data.meta.lastBarAt).toBe(result.data.bars[1].time);
  });

  it('converts overseas intraday trend stamps from Beijing time, pre-market included', async () => {
    // Probed live on 2026-12-22: while New York read 11:07, the US feed's own
    // first trend row was stamped 22:30 — Beijing wall time, not exchange time.
    // Interpreting it in the exchange zone shifted every bar 12-13 hours and
    // the day filter then emptied the series (the tablet's 1D bars=0).
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-21T15:00:00Z'));
    vi.mocked(fetchJson).mockResolvedValueOnce({
      ok: true,
      data: {
        data: {
          trends: [
            '2026-12-21 21:30,336.000,336.500,337.000,335.500,1000,336200',
            '2026-12-21 22:30,336.210,336.420,336.420,336.110,774215,261205352',
          ],
        },
      },
    } as never);
    const result = await eastmoney.getHistoricalBars(instrumentById('equity:US:AAPL')!, '1D', '5m');
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    // 21:30 Beijing = 13:30 UTC (08:30 New York, pre-market); 22:30 = 14:30 UTC.
    expect(result.data.bars.map((b) => b.time)).toEqual([
      Date.UTC(2026, 11, 21, 13, 30) / 1000,
      Date.UTC(2026, 11, 21, 14, 30) / 1000,
    ]);
  });

  it('keeps the exchange trading date on daily klines, without an intraday clock', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-21T02:00:00Z'));
    vi.mocked(fetchJson).mockResolvedValueOnce({
      ok: true,
      data: {
        data: {
          klines: ['2026-12-17,6700,6710,6720,6690,1000', '2026-12-18,6710,6730,6740,6700,1100', '2026-12-19,6730,6720,6735,6710,1050'],
        },
      },
    } as never);
    const result = await eastmoney.getHistoricalBars(instrumentById('index:US:^GSPC')!, '1M', '1d');
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    // Date-only stamps are trading dates: midnight New York, winter = 05:00 UTC.
    expect(result.data.bars.map((b) => b.time)).toEqual([
      Date.UTC(2026, 11, 17, 5) / 1000,
      Date.UTC(2026, 11, 18, 5) / 1000,
      Date.UTC(2026, 11, 19, 5) / 1000,
    ]);
  });

  it('converts minute-kline intraday stamps from Beijing time on the failover path', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-21T15:00:00Z'));
    vi.mocked(fetchJson).mockResolvedValueOnce({
      ok: true,
      data: {
        data: {
          // A 15-minute kline response: `HH:MM` is present, so the same Beijing
          // convention must apply as on trends2.
          klines: ['2026-12-21 22:15,336.000,336.500,337.000,335.500,1000', '2026-12-21 22:30,336.210,336.420,336.420,336.110,774215'],
        },
      },
    } as never);
    const result = await eastmoney.getHistoricalBars(instrumentById('equity:US:AAPL')!, '5D', '15m');
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.data.bars.map((b) => b.time)).toEqual([
      Date.UTC(2026, 11, 21, 14, 15) / 1000,
      Date.UTC(2026, 11, 21, 14, 30) / 1000,
    ]);
  });
});

/* ------------------------------------------------------------------ market cap */

describe('Eastmoney quote market cap (f20)', () => {
  const quoteRow = (over: Record<string, unknown> = {}) => ({
    f12: '600519', f13: 1, f2: 1453, f3: 0.5, f4: 7, f5: 30000,
    f15: 1460, f16: 1440, f17: 1450, f18: 1446, f124: 1797000000,
    ...over,
  });

  async function capOf(row: Record<string, unknown>, id = 'equity:CN:600519'): Promise<number | null | undefined> {
    vi.mocked(fetchJson).mockResolvedValueOnce({ ok: true, data: { data: { diff: [row] } } } as never);
    const res = await eastmoney.getQuotes([instrumentById(id)!]);
    if (!res.ok) throw new Error(res.message);
    return res.data[0].marketCap;
  }

  it.each([
    ['a plain number', 2.1e12, 2.1e12],
    ['a numeric string', '2100000000000', 2.1e12],
    ['the missing dash', '-', null],
    ['zero', 0, null],
    ['a negative value', -5, null],
    ['no field at all', undefined, null],
  ] as const)('maps f20 from %s', async (_label, value, expected) => {
    const row = value === undefined ? quoteRow() : quoteRow({ f20: value });
    expect(await capOf(row)).toBe(expected);
  });

  it('quotes the cap in the listing currency alongside the price', async () => {
    vi.mocked(fetchJson).mockResolvedValueOnce({ ok: true, data: { data: { diff: [quoteRow({ f20: 2.1e12 })] } } } as never);
    const res = await eastmoney.getQuotes([instrumentById('equity:CN:600519')!]);
    if (!res.ok) throw new Error(res.message);
    expect(res.data[0].currency).toBe('CNY');
    expect(res.data[0].marketCap).toBe(2.1e12);
  });

  it('drops the constituent aggregate for indices', async () => {
    expect(await capOf(quoteRow({ f12: 'SPX', f13: 100, f2: 6710, f18: 6680, f20: 5.4e13 }), 'index:US:^GSPC')).toBeNull();
  });
});

describe('Eastmoney intraday fallbacks', () => {
  it('asks the second iscr form when the first trends answer is empty', async () => {
    // Verified on the tablet network 2026-12-22: US listings answered
    // `iscr=1` trends rows while `iscr=0` came back empty.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-21T15:00:00Z'));
    const seen: (number | undefined)[] = [];
    vi.mocked(fetchJson).mockImplementation(async (_url: unknown, opts?: { query?: { iscr?: number } }) => {
      const iscr = opts?.query?.iscr;
      seen.push(iscr);
      if (iscr === 1) {
        return { ok: true, data: { data: { trends: [
          '2026-12-21 22:30,336,336.4,336.5,335.9,1000,300000000',
          '2026-12-21 23:30,336.4,336.9,337.0,336.2,1100,310000000',
        ] } } } as never;
      }
      return { ok: true, data: { data: { trends: [] } } } as never;
    });
    const result = await eastmoney.getHistoricalBars(instrumentById('equity:US:AAPL')!, '1D', '5m');
    expect(seen).toEqual([0, 1]);
    expect(result.ok).toBe(true);
  });

  it('refuses to buy a cooldown from an empty trends answer', async () => {
    // Both forms empty must read as `not-found` (a shape answer, retried on
    // the next request), never as a vendor failure worth minutes of silence.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-21T15:00:00Z'));
    vi.mocked(fetchJson).mockImplementation(async () => ({ ok: true, data: { data: { trends: [] } } } as never));
    const result = await eastmoney.getHistoricalBars(instrumentById('equity:US:AAPL')!, '1D', '5m');
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected not-found');
    expect(result.reason).toBe('not-found');
  });

  it('builds 5D from five trends days when the minute kline is refused', async () => {
    // The tablet saw the 15-minute kline empty-replying even while trends2
    // answered (2026-12-22): 5D then falls back to trends2 `ndays=5`.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-21T15:00:00Z'));
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      if (String(url).includes('kline/get')) return { ok: false, error: { kind: 'network', message: 'fixture: empty reply' } } as never;
      return { ok: true, data: { data: { trends: [
        '2026-12-18 22:30,336,336.4,336.5,335.9,1000,300000000',
        '2026-12-19 22:30,337,337.4,337.5,336.9,1100,310000000',
        '2026-12-20 22:30,338,338.4,338.5,337.9,1200,320000000',
      ] } } } as never;
    });
    const result = await eastmoney.getHistoricalBars(instrumentById('equity:US:AAPL')!, '5D', '15m');
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.data.bars.map((b) => b.time)).toEqual([
      Date.UTC(2026, 11, 18, 14, 30) / 1000,
      Date.UTC(2026, 11, 19, 14, 30) / 1000,
      Date.UTC(2026, 11, 20, 14, 30) / 1000,
    ]);
    expect(result.data.adjusted).toBe(false);
  });
});

describe('Eastmoney single-symbol market cap (f116)', () => {
  it.each([
    ['a plain number', 4927572272560, 4927572272560],
    ['a decimal string', '3422064711507.12', 3422064711507.12],
    ['the missing dash', '-', null],
    ['zero — what indices answer', 0, null],
    ['no field at all', undefined, null],
  ] as const)('maps f116 from %s', async (_label, value, expected) => {
    vi.mocked(fetchJson).mockResolvedValueOnce({ ok: true, data: { data: { f43: 340, f57: 'AAPL', ...(value === undefined ? {} : { f116: value }) } } } as never);
    const res = await fetchMarketCap(instrumentById('equity:US:AAPL')!);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data).toBe(expected);
  });

  it('never asks the endpoint for an index', async () => {
    vi.mocked(fetchJson).mockClear();
    const res = await fetchMarketCap(instrumentById('index:US:^GSPC')!);
    expect(res.ok && res.data).toBeNull();
    expect(fetchJson).not.toHaveBeenCalled();
  });

  it('reports a refused fetch as a vendor error, not a stored zero', async () => {
    vi.mocked(fetchJson).mockResolvedValueOnce({ ok: false, error: { kind: 'network', message: 'fixture: empty reply' } } as never);
    const res = await fetchMarketCap(instrumentById('equity:US:AAPL')!);
    expect(res.ok).toBe(false);
  });
});
