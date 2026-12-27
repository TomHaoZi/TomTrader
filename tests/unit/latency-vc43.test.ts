import { describe, expect, it, vi } from 'vitest';
vi.hoisted(() => {
  process.env.TOMTRADER_PUBLIC_FEEDS = '1';
  process.env.TOMTRADER_DB = ':memory:';
});
vi.mock('@/server/http', () => ({
  fetchJson: vi.fn(),
  raw: vi.fn(),
  sleep: async () => undefined,
  clearHostPenalties: () => 0,
  hostHealthSnapshot: () => ({}),
  queueDepth: () => 0,
  noteSuccess: () => undefined,
  resetHostStatesForTests: () => undefined,
}));
import { fetchJson, raw } from '@/server/http';
import { clearMemoryCache, peek } from '@/server/cache';
import { resetDbForTests } from '@/server/db';
import { getSnapshots, resetProviderBackoff, search } from '@/server/service';

/**
 * vc43 latency contract, born from two device readings:
 * - first /api/heatmap?pool=EU took 6.05 s while its own twelve tiles had
 *   been cached for seconds — the wait was on the SLOWEST failover leg;
 * - a typed query paid three SERIAL 1.5 s vendor deadlines.
 */

const gbRows = () => ({
  data: {
    diff: ['SHEL', 'AZN', 'HSBA', 'GSK', 'RIO', 'IMB', 'LLOY', 'ANTO', 'WPP'].map((s) => ({
      f2: 100, f3: 1, f4: 1, f5: 1000, f12: s, f13: 155, f14: s, f15: 101, f16: 99, f17: 100, f18: 99.5, f20: 1e11, f124: Math.floor(Date.now() / 1000),
    })).concat([
      { f2: 190.16, f3: 1, f4: 2, f5: 1000, f12: 'SAP', f13: 185, f14: 'SAP', f15: 191, f16: 189, f17: 190, f18: 188, f20: 2e11, f124: Math.floor(Date.now() / 1000) },
      { f2: 257.95, f3: 1, f4: 2, f5: 1000, f12: 'SIE', f13: 185, f14: 'SIE', f15: 259, f16: 256, f17: 257, f18: 256, f20: 2e11, f124: Math.floor(Date.now() / 1000) },
      { f2: 369.8, f3: 1, f4: 2, f5: 1000, f12: 'MC', f13: 186, f14: 'MC', f15: 371, f16: 368, f17: 369, f18: 368, f20: 2e11, f124: Math.floor(Date.now() / 1000) },
      { f2: 77.95, f3: 1, f4: 2, f5: 1000, f12: 'TTE', f13: 186, f14: 'TTE', f15: 79, f16: 77, f17: 78, f18: 76, f20: 2e11, f124: Math.floor(Date.now() / 1000) },
    ]),
  },
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('first-run releases on coverage, not on the slowest leg', () => {
  it('returns while the yahoo-only instruments are still retrying', async () => {
    clearMemoryCache(); resetDbForTests();
    for (const p of ['eastmoney', 'tencent', 'yahoo', 'sina', 'ths', 'frankfurter', 'cboe'] as const) resetProviderBackoff(p);
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('push2.eastmoney')) return { ok: true, data: gbRows() } as never;
      // Yahoo-primary (ASML, ^RUT): slow, and destined to fail — the old code
      // made the board wait for exactly this leg.
      if (u.includes('query1.finance') || u.includes('query2.finance')) { await wait(2500); return { ok: false, error: { kind: 'rate-limit', message: '403', retryAfterMs: 200 } } as never; }
      return { ok: false, error: { kind: 'network', message: 'fixture' } } as never;
    });
    const ids = ['equity:GB:SHEL', 'equity:DE:SAP', 'equity:FR:MC', 'equity:NL:ASML', 'index:US:^RUT'];
    const t0 = Date.now();
    const snaps = await getSnapshots(ids, { mode: 'first-run', deadlineMs: 6000 });
    const elapsed = Date.now() - t0;
    const priced = snaps.filter((x) => x.quote).length;
    expect(priced).toBe(3); // the three feedable rows are IN…
    expect(elapsed).toBeLessThan(2000); // …and we did NOT wait out the 2.5 s yahoo legs
    // the batch cache write is real: rows are cached before the round ends
    expect(peek('quote', 'equity:GB:SHEL')).toBeTruthy();
  });
});

describe('search legs run concurrently', () => {
  it('wall time tracks the slowest leg, not the sum', async () => {
    clearMemoryCache(); resetDbForTests();
    for (const p of ['eastmoney', 'sina', 'yahoo'] as const) resetProviderBackoff(p);
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('searchapi')) {
        await wait(900);
        return { ok: true, data: { QuotationCodeTable: { Data: [{ Code: '00700', Name: '腾讯控股', MktNum: '116', Classify: 'HK' }] } } } as never;
      }
      if (u.includes('query1') || u.includes('query2')) { await wait(1700); return { ok: false, error: { kind: 'rate-limit', message: '403', retryAfterMs: 100 } } as never; }
      return { ok: false, error: { kind: 'network', message: 'fixture' } } as never;
    });
    vi.mocked(raw).mockImplementation(async () => { await wait(300); return { ok: true, res: { status: 200, body: 'var suggestvalue="";' } } as never; });
    const t0 = Date.now();
    const r = await search('腾讯');
    const elapsed = Date.now() - t0;
    expect(r.results.some((x) => x.instrument.id === 'equity:HK:00700')).toBe(true);
    expect(elapsed).toBeLessThan(1600); // serial legs (900+300+1700) would have passed 2.9 s
  });
});
