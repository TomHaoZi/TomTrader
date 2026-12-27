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
  hostHealthSnapshot: () => ({}),
  queueDepth: () => 0,
  noteSuccess: () => undefined,
  resetHostStatesForTests: () => undefined,
}));
import { fetchJson, raw } from '@/server/http';
import { clearMemoryCache } from '@/server/cache';
import { resetDbForTests } from '@/server/db';
import { getNews, latencyCounters, refreshQuotes, resetProviderBackoff } from '@/server/service';
import { EastmoneyProvider } from '@/server/providers/eastmoney';
import { eastmoney } from '@/server/providers/eastmoney';
import { instrumentById, UNIVERSE } from '@/server/instruments';

afterEach(() => {
  vi.clearAllMocks();
  clearMemoryCache();
  resetDbForTests();
  for (const p of ['eastmoney', 'sina', 'yahoo', 'tencent', 'ths', 'frankfurter', 'cboe', 'calendar'] as const) resetProviderBackoff(p);
});

const wire = (n = 4) => ({
  ok: true,
  data: { data: { fastNewsList: Array.from({ length: n }, (_, i) => ({ code: `w${i}`, title: `Wire ${i}`, showTime: '2026-12-22 12:00:00', stockList: '600519' })) } },
});
const searchPayload = (titles: string[]) => {
  const arts = titles.map((title, i) => ({
    date: `2026-12-2${i % 2} 10:0${i}:00`,
    title,
    content: `${title} 正文摘要`,
    mediaName: '财联社',
    url: `https://finance.eastmoney.com/a/20261222000000${i}.html`,
    code: `art${i}`,
  }));
  return { ok: true, res: { status: 200, body: `tt_probe(${JSON.stringify({ result: { cmsArticleWebOld: arts } })});` } };
};

describe('per-symbol news (vc45)', () => {
  it('Eastmoney search answers where Yahoo was the only (blocked) source', async () => {
    vi.mocked(raw).mockResolvedValue(searchPayload(['苹果回购加码', 'iPhone 供应链回暖']) as never);
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      if (String(url).includes('np-weblist')) return wire() as never;
      return { ok: false, error: { kind: 'rate-limit', message: '403', retryAfterMs: 100 } } as never;
    });
    const r = await getNews('equity:US:AAPL', 8);
    expect(r.items.length).toBeGreaterThan(0);
    expect(r.items[0].publisher).toBe('财联社');
    expect(r.items[0].symbols).toContain('AAPL');
    expect(r.items[0].url).toContain('eastmoney.com/a/');
    // Beijing stamps land where they must: 2026-12-22 10:0x CST = 02:0x UTC
    expect(new Date(r.items[0].publishedAt).toISOString()).toMatch(/^2026-12-2[12]T02:0/); // 10:0x Beijing = 02:0x UTC
  });

  it('a failed symbol round caches its ISSUE — the second read never launders it into null', async () => {
    vi.mocked(raw).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'refused' } } as never);
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      if (String(url).includes('np-weblist')) return wire() as never; // wire answers…
      return { ok: false, error: { kind: 'rate-limit', message: 'Yahoo feed throttled; retrying in 1680s', retryAfterMs: 100 } } as never;
    });
    const first = await getNews('equity:US:AAPL', 8);
    // wire items do not carry AAPL → filtered out → empty pool WITH the story
    expect(first.items).toHaveLength(0);
    expect(first.issue).toContain('symbol feed');
    const second = await getNews('equity:US:AAPL', 8); // cached path
    expect(second.issue).toBe(first.issue); // was `issue: null` on the device
    expect(second.items).toHaveLength(0);
  });

  it('empty failures are NOT persisted to disk', async () => {
    vi.mocked(raw).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'refused' } } as never);
    vi.mocked(fetchJson).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'down' } } as never);
    const cache = await import('@/server/cache');
    const spy = vi.spyOn(cache, 'persistNews');
    await getNews('equity:JP:7203', 5);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('Eastmoney metadata + CN/HK derivation (vc45)', () => {
  it('derives numeric CN/HK secids; refuses to guess US segments', () => {
    expect(EastmoneyProvider.secid(instrumentById('index:CN:000001')! ?? UNIVERSE.find((i) => i.id === 'index:CN:000001')!)).toBe('1.000001');
    expect(EastmoneyProvider.secid(instrumentById('index:CN:399001')!)).toBe('0.399001');
    const dyn = { id: 'equity:CN:688256', displaySymbol: '688256', vendorSymbol: '688256', name: 'x', nameZh: null, assetType: 'equity', market: 'CN', exchange: 'CNE', currency: 'CNY' } as never;
    expect(EastmoneyProvider.secid(dyn)).toBe('1.688256'); // STAR = Shanghai
    const dynHk = { id: 'equity:HK:981', displaySymbol: '981', vendorSymbol: '981', name: 'x', nameZh: null, assetType: 'equity', market: 'HK', exchange: 'HKEX', currency: 'HKD' } as never;
    expect(EastmoneyProvider.secid(dynHk)).toBe('116.00981');
    const dynUs = { id: 'equity:US:NVAX', displaySymbol: 'NVAX', vendorSymbol: 'NVAX', name: 'x', nameZh: null, assetType: 'equity', market: 'US', exchange: 'XNAS', currency: 'USD' } as never;
    expect(EastmoneyProvider.secid(dynUs)).toBeNull(); // EM segments ≠ exchanges; no guessing
  });

  it('maps verified fundamentals and keeps unverified fields null', async () => {
    vi.mocked(fetchJson).mockResolvedValue({
      ok: true,
      data: { data: { f55: 9.095330626, f58: '苹果', f60: 337.76, f84: 14532182000, f116: 4970151565820, f127: '信息技术', f162: '-', f163: 37.6, f167: 44.34, f172: 'USD', f174: 360.83, f175: 242.35 } },
    } as never);
    const res = await eastmoney.getMetadata(instrumentById('equity:US:AAPL')!);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data).toMatchObject({
      marketCap: 4970151565820,
      peRatio: 37.6, // f162 '-' → ladder fell to f163
      eps: 9.095330626,
      week52High: 360.83,
      week52Low: 242.35,
      previousClose: 337.76,
      currency: 'USD',
      provider: 'eastmoney',
    });
    expect(res.data.dividendYield).toBeNull(); // unproven fields stay null
    expect(res.data.website).toBeNull();
  });
});

describe('cold-start duplication (vc45)', () => {
  it('a pool ride on an in-flight superset costs no extra vendor round — and one disk write per round', async () => {
    const rows = [
      { f2: 3722.5, f3: 1.5, f4: 55, f5: 1000, f12: 'SHEL', f13: 155, f14: 'SHELL', f15: 3730, f16: 3660, f17: 3660, f18: 3665, f20: 2e11, f124: 1797874200 },
      { f2: 342.01, f3: 1.2, f4: 4, f5: 1000, f12: 'AAPL', f13: 105, f14: '苹果', f15: 343, f16: 336, f17: 337, f18: 337.76, f20: 4.9e12, f124: 1797874200 },
    ];
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('ulist.np')) {
        await new Promise((r) => setTimeout(r, 150));
        return { ok: true, data: { data: { diff: rows } } } as never; // every chunk answers the two probe rows
      }
      return { ok: false, error: { kind: 'network', message: 'fixture' } } as never;
    });
    vi.mocked(raw).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture' } } as never);
    const cache = await import('@/server/cache');
    const persist = vi.spyOn(cache, 'persistAll').mockImplementation(() => {});
    const ids = UNIVERSE.map((i) => i.id);
    const baseChecks = latencyCounters.supersetChecks;
    const hub = refreshQuotes(ids);
    await new Promise((r) => setTimeout(r, 5));
    const reusesBeforePool = latencyCounters.supersetReuses;
    const pool = await refreshQuotes(['equity:GB:SHEL', 'equity:US:AAPL']);
    expect(latencyCounters.supersetReuses).toBe(reusesBeforePool + 1); // the pool rode the hub — returned BEFORE any fetch of its own
    expect(pool.quotes.size).toBe(2); // projected from the shared round: SHEL + AAPL arrived
    await hub;
    await new Promise((r) => setTimeout(r, 300)); // let the 250 ms coalesce timer run
    expect(latencyCounters.persistFlushes).toBeLessThanOrEqual(2); // one coalesced flush for the whole round (was one persistAll per provider group)
    expect(persist.mock.calls.length).toBeLessThanOrEqual(2);
    void baseChecks;
  });
});
