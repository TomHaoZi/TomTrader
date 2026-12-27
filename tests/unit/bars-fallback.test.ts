import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.hoisted(() => {
  process.env.TOMTRADER_DB = ':memory:';
  process.env.TOMTRADER_DEMO = '0';
  process.env.TOMTRADER_PUBLIC_FEEDS = '1';
});
vi.mock('@/server/http', () => ({
  fetchJson: vi.fn(),
  raw: vi.fn(async () => ({ ok: false, error: { kind: 'network', message: 'fixture: blocked' } })),
  sleep: async () => undefined,
  clearHostPenalties: () => 0,
  hostHealthSnapshot: () => ({}),
  queueDepth: () => 0,
  noteSuccess: () => undefined,
  resetHostStatesForTests: () => undefined,
}));
import { fetchJson, raw } from '@/server/http';
import { clearMemoryCache } from '@/server/cache';
import { instrumentById } from '@/server/instruments';
import { barsFallbackRange, getBars } from '@/server/service';

/**
 * The tablet's index page is blank on 1M (the vendor answers nothing for the
 * minute path and its daily kline was refused), and the reader is stuck on an
 * empty canvas. The route must name the nearest range that actually has
 * stored history, from the caches alone — never by firing a new vendor call.
 */

beforeEach(() => {
  vi.mocked(fetchJson).mockReset();
});

describe('bars fallback range', () => {
  it('offers the nearest range with stored history when a minute range comes back empty', async () => {
    // Keep the fixture within the rolling 1M window on every test date.
    const end = Date.now();
    const daily = Array.from({ length: 24 }, (_, i) => `${new Date(end - (24 - i) * 86_400_000).toISOString().slice(0, 10)},100,101,102,99,1000`);
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('kline/get')) return { ok: true, data: { data: { klines: daily } } } as never;
      return { ok: false, error: { kind: 'network', message: 'fixture: refused' } } as never;
    });
    const res = await getBars('equity:US:AAPL', '1M', '1d', { await: true });
    expect(res.bars && res.bars.bars.length).toBeGreaterThan(2);

    const apple = instrumentById('equity:US:AAPL')!;
    // Minute requests prefer daily history; daily requests fall to the wider
    // window. Nothing is fetched here: these are cache reads only.
    expect(barsFallbackRange(apple, '1D')).toBe('1M');
    expect(barsFallbackRange(apple, '5D')).toBe('1M');
    expect(barsFallbackRange(apple, '3M')).toBe('1M');
    // An instrument with no stored range at all gets no offer.
    expect(barsFallbackRange(instrumentById('index:US:^GSPC')!, '1D')).toBeNull();
  });
});

describe('series granularity honesty', () => {
  it('labels a series by the rows it actually got, and the cache still serves it for the coarser request', async () => {
    // The tablet's exact complaint: 1D answers minute bars while
    // `series.interval` says 5m. The label must follow the data, and the
    // cache guard must not invalidate the finer rows on the next read.
    let calls = 0;
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      calls += 1;
      if (String(url).includes('trends2')) {
        return { ok: true, data: { data: { trends: [
          '2026-12-21 22:30,336,336.4,336.5,335.9,1000,300000000',
          '2026-12-21 22:31,336.4,336.9,337.0,336.2,1100,310000000',
          '2026-12-21 22:32,336.9,337.4,337.5,336.7,1200,320000000',
        ] } } } as never;
      }
      return { ok: false, error: { kind: 'network', message: 'fixture: refused' } } as never;
    });
    const res = await getBars('equity:US:AAPL', '1D', '5m', { await: true });
    expect(res.bars?.interval).toBe('1m');
    expect(res.bars?.bars.length).toBe(3);
    const before = calls;
    const again = await getBars('equity:US:AAPL', '1D', '5m', { await: true });
    expect(again.bars?.bars.length).toBe(3);
    expect(calls).toBe(before); // served from cache: a `1m` row answers a `5m` request
  });

  it('measures daily, weekly and minute spacings without guessing', async () => {
    const { measuredInterval } = await import('@/server/service');
    const day = (n: number) => ({ time: Date.UTC(2026, 10, 2 + n) / 1000 } as never);
    expect(measuredInterval(Array.from({ length: 8 }, (_, i) => day(i * (i === 3 ? 2 : 1))))) // weekend gap included
      .toBe('1d');
    const minute = Array.from({ length: 10 }, (_, i) => ({ time: 1_700_000_000 + i * 60 } as never));
    expect(measuredInterval(minute)).toBe('1m');
    expect(measuredInterval([{ time: 1 } as never])).toBeNull();
  });
});

describe('cached-series read backstop (vc19→vc20 device lesson)', () => {
  it('drops frozen stub minutes, clamps the mis-stamped auction close, and relabels', async () => {
    const { polishCachedSeries } = await import('@/server/service');
    const { instrumentById } = await import('@/server/instruments');
    // Shanghai UTC+8: a local minute m of 2026-12-22 is (m − 480) minutes past 00:00Z.
    const sh = (min: number) => Math.floor((Date.UTC(2026, 11, 22) + (min - 480) * 60_000) / 1000);
    const bar = (time: number, close: number, volume: number | null) => ({ time, open: close, high: close, low: close, close, volume });
    const series = (instrumentId: string, interval: '5m' | '15m', bars: ReturnType<typeof bar>[]): never => ({
      instrumentId, range: '1D', interval, adjusted: false, adjustment: 'raw', bars,
      meta: { provider: 'tencent', tier: 'unverified', currency: 'USD', exchangeTimezone: 'UTC', receivedAt: Date.now(), lastBarAt: bars.at(-1)!.time },
    }) as never;

    // The tablet's 600519 shape: iv=5m label, minute spacing, and 15:01–15:30
    // stub rows whose price and volume froze at the 15:00 values.
    const cn = polishCachedSeries(series('index:CN:000001', '5m', [bar(sh(899), 3970.1, 40), bar(sh(900), 3970.1, 35), bar(sh(901), 3970.1, 0), bar(sh(930), 3970.1, 0)]), instrumentById('index:CN:000001')!);
    expect(cn.interval).toBe('1m');
    expect(cn.bars.map((b: { time: number }) => b.time)).toEqual([sh(899), sh(900)]);

    // The ^HSI shape: an 18:31 stamp whose close moved and volume kept growing
    // — real auction data, junk clock: clamped to 16:10, value intact.
    const hk = (min: number) => Math.floor((Date.UTC(2026, 11, 22) + (min - 480) * 60_000) / 1000);
    const hsi = polishCachedSeries(series('index:HK:^HSI', '5m', [bar(hk(958), 22200.15, null), bar(hk(959), 22201.37, null), bar(hk(960), 22204.0, null), bar(hk(1111), 22214.8, null)]), instrumentById('index:HK:^HSI')!);
    expect(hsi.interval).toBe('1m');
    expect(hsi.bars.map((b: { time: number }) => b.time)).toEqual([hk(958), hk(959), hk(960), hk(970)]);
    expect(hsi.bars.at(-1)!.close).toBe(22214.8);
  });
});

describe('US 5D honest daily rescue (device matrix, 2026-12-22)', () => {
  it('serves five real daily bars when no minute chain answers, labelled 1d', async () => {
    // The tablet's grid: CN 5D 1210 bars, HK 5D 1660 bars, every US 5D n=0
    // `unavailable` — because no US five-day minute shape exists (re-probed:
    // day/query param-errors on usAAPL, usMinute ignores `days`, mkline
    // refuses this host). Instead of the empty chart, the verified daily
    // path answers five trading days, and the label says exactly that.
    // The device's real chain: Eastmoney refuses, Yahoo 403s, and the answer
    // comes from Tencent `usfqkline` behind a canonical quote round — that is
    // the path verified from this host 2026-12-22 for AAPL/^GSPC/^DJI.
    const f: string[] = [];
    f[0] = '200'; f[1] = '苹果'; f[2] = 'AAPL.OQ'; f[3] = '291.2'; f[4] = '288.5'; f[30] = '2026-12-21 16:00:00';
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 200, headers: new Headers(), body: `v_usAAPL="${f.join('~')}";` } } as never);
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      if (String(url).includes('usfqkline')) {
        return { ok: true, data: { code: 0, data: { 'usAAPL.OQ': { day: [
          ['2026-12-18', '285.0', '288.5', '289.0', '284.1', '52000000'],
          ['2026-12-21', '288.5', '291.2', '292.0', '287.9', '48000000'],
        ] } } } } as never;
      }
      return { ok: false, error: { kind: 'network', message: 'fixture: refused' } } as never;
    });
    const res = await getBars('equity:US:AAPL', '5D', '5m', { await: true });
    expect(res.issue).toBeNull();
    expect(res.bars?.interval).toBe('1d');
    expect(res.bars?.bars.length).toBe(2);
    const again = await getBars('equity:US:AAPL', '5D', '15m', { await: true });
    expect(again.bars?.interval).toBe('1d'); // cached rescue, consistent label
  });
});

describe('TOPIX honest history (vc34 audit)', () => {
  it('quotes ride sina but the chart floor stays honestly empty', async () => {
    // 100.TPX answered rc:102 on Eastmoney (a dead secid, verified 2026-12-22),
    // Tencent has no code, and the sina znb services publish quotes only.
    // An empty chart with a clear reason beats a fabricated line.
    const { route, resolveInstrument } = await import('@/server/service');
    expect(route(resolveInstrument('index:JP:^TPX')!)).toContain('sina');
    clearMemoryCache();
    vi.mocked(fetchJson).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture: refused' } } as never);
    vi.mocked(raw).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture: refused' } } as never);
    const res = await getBars('index:JP:^TPX', '1M', '1d', { await: true });
    expect(res.bars).toBeNull();
    expect(res.issue).toBe('unavailable');
  });
});
