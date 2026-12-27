import { afterEach, describe, expect, it, vi } from 'vitest';
vi.hoisted(() => {
  process.env.TOMTRADER_PUBLIC_FEEDS = '1';
  process.env.TOMTRADER_DB = ':memory:';
});
vi.mock('@/server/http', () => ({
  fetchJson: vi.fn(),
  raw: vi.fn(),
  sleep: async () => undefined,
  clearHostPenalties: () => 0,
  hostHealthSnapshot: vi.fn(() => ({})),
  queueDepth: () => 0,
  noteSuccess: () => undefined,
  resetHostStatesForTests: () => undefined,
}));
import { fetchJson, raw } from '@/server/http';
import { clearMemoryCache } from '@/server/cache';
import { resetDbForTests } from '@/server/db';
import { getBars, getMetadata, providerHealth, resetProviderBackoff } from '@/server/service';
import { sina } from '@/server/providers/sina';
import { tencent } from '@/server/providers/tencent';
import { getFxRates } from '@/server/providers/fx';
import { instrumentById } from '@/server/instruments';

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  clearMemoryCache();
  resetDbForTests();
  for (const p of ['eastmoney', 'sina', 'yahoo', 'tencent', 'ths', 'frankfurter', 'cboe', 'calendar'] as const) resetProviderBackoff(p);
});

const stockGet = (name: string) => ({
  ok: true,
  data: { data: { f55: 1, f58: name, f60: 100, f84: 1e9, f116: 1e12, f127: 'X', f162: 10, f172: 'HKD', f174: 120, f175: 90 } },
});

describe('local saturation is backpressure, not a 60-second verdict (vc51)', () => {
  it('overflowing the metadata gate leaves cooldownMs <= 5000 and the next call answers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('stock/get')) {
        await new Promise((r) => setTimeout(r, 0)); // keep all three "in flight" together
        return stockGet('腾讯控股') as never;
      }
      return { ok: false, error: { kind: 'network', message: 'fixture: no F10' } } as never;
    });
    vi.mocked(raw).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture' } } as never);
    const ids = ['equity:HK:00700', 'equity:HK:09988', 'equity:HK:03690', 'equity:HK:00005'];
    // the device reality: the boards have already cached quotes for every row
    const { put } = await import('@/server/cache');
    for (const id of ['equity:HK:00700', 'equity:HK:09988', 'equity:HK:03690', 'equity:HK:00005']) {
      put('quote', id, {
        instrumentId: id, last: 100, previousClose: 99, change: 1, changePercent: 1,
        dayHigh: null, dayLow: null, open: null, volume: null, exchangeTimestamp: null, receivedAt: Date.now(),
        tier: 'verified', quality: 'verified', provider: 'tencent', session: 'closed', currency: 'HKD', marketCap: 1e12,
      } as never, 120_000, 'tencent');
    }
    const results = await Promise.all(ids.map((id) => getMetadata(id, { mode: 'await' })));
    const rec = providerHealth().find((x) => x.provider === 'eastmoney')!;
    // the vc51 device bug: this number was 58425 — a minute of provider-wide
    // cooling caused by OUR gate, which strangled the 7 s metadata self-heal
    expect(rec.cooldownMs).toBeLessThanOrEqual(5_000);
    // nobody lost data: saturated legs fell back to the quote subset (or full)
    expect(results.every((r) => r.meta !== null)).toBe(true);
    // and the NEXT call, moments later, is not locked out
    const next = await getMetadata('equity:HK:00005', { mode: 'await' });
    expect(next.meta?.peRatio).toBe(10);
  });
});

describe('capability pre-skip ends the sina ^TPX event spam (vc51)', () => {
  it('the bars chain passes over sina WITHOUT calling it', async () => {
    const spy = vi.spyOn(sina, 'getHistoricalBars');
    vi.mocked(fetchJson).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture' } } as never);
    vi.mocked(raw).mockImplementation(async (url: unknown) => {
      if (String(url).includes('ifzq.gtimg')) return { ok: true, res: { status: 200, body: '{"data":{}}' } } as never;
      return { ok: false, error: { kind: 'network', message: 'fixture' } } as never;
    });
    const r = await getBars('index:JP:^TPX', '1M', '1d', { await: true });
    expect(r.bars).toBeNull();
    expect(spy).not.toHaveBeenCalled(); // route() still carries sina for its QUOTE — history is skipped up front
    expect(sina.supportsHistory!(instrumentById('index:JP:^TPX')!)).toBe(false);
    expect(sina.supportsHistory!(instrumentById('commodity:US:GC=F')!)).toBe(true);
    void tencent;
  });
});

describe('er-api fallback holds itself off after failure (vc51)', () => {
  it('one failure parks the unreachable fallback for 15 minutes — no per-poll spam', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.now();
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      if (String(url).includes('er-api')) return { ok: false, error: { kind: 'network', message: 'fixture: blocked in CN' } } as never;
      return { ok: false, error: { kind: 'network', message: 'fixture' } } as never;
    });
    const first = await getFxRates();
    expect(first.ok).toBe(false);
    const callsAfterFirst = vi.mocked(fetchJson).mock.calls.filter((c) => String(c[0]).includes('er-api')).length;
    vi.setSystemTime(t0 + 60_000);
    const second = await getFxRates();
    expect(second.ok).toBe(false);
    expect(String(second.ok ? '' : second.message)).toContain('held off');
    // no additional NETWORK attempts — the hold answers locally
    expect(vi.mocked(fetchJson).mock.calls.filter((c) => String(c[0]).includes('er-api')).length).toBe(callsAfterFirst);
    void raw;
  });
});
