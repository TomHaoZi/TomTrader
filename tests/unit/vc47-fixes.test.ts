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
import { clearMemoryCache, put } from '@/server/cache';
import { resetDbForTests } from '@/server/db';
import { getMetadata, getNews, resetProviderBackoff } from '@/server/service';
import { instrumentById } from '@/server/instruments';
import { eastmoney } from '@/server/providers/eastmoney';

afterEach(() => {
  vi.clearAllMocks();
  clearMemoryCache();
  resetDbForTests();
  for (const p of ['eastmoney', 'sina', 'yahoo', 'tencent', 'ths', 'frankfurter', 'cboe', 'calendar'] as const) resetProviderBackoff(p);
});

const wireBatch = (titles: string[]) => ({
  ok: true,
  data: { data: { fastNewsList: titles.map((title, i) => ({ code: `w${i}`, title, showTime: '2026-12-22 12:00:00', summary: '' })) } },
});

describe('news degradation chain (vc47)', () => {
  it('a 429 on the search host no longer starves the wire — and wire mentions cover the gap', async () => {
    // symbol search: rate-limited (the family IP hit, as on the tablet)
    vi.mocked(raw).mockImplementation(async (url: unknown) => {
      if (String(url).includes('federalreserve')) return { ok: true, res: { status: 200, body: '<?xml version="1.0"?><rss version="2.0"><channel></channel></rss>' } } as never;
      return { ok: false, error: { kind: 'rate-limit', message: '429', retryAfterMs: 60_000 } } as never; // the symbol search host
    });
    vi.mocked(fetchJson).mockImplementation(async (url: unknown, opts?: unknown) => {
      const u = String(url);
      if (u.includes('np-weblist')) return wireBatch(['贵州茅台半日涨超1%', '欧盟推迟电动汽车关税', '恒指高开']) as never;
      if (u.includes('query1') || u.includes('query2')) return { ok: false, error: { kind: 'rate-limit', message: '403', retryAfterMs: 60_000 } } as never;
      if (u.includes('federalreserve')) return { ok: false, error: { kind: 'network', message: 'rss down' } } as never;
      void opts;
      return { ok: false, error: { kind: 'network', message: 'fixture' } } as never;
    });
    const r = await getNews('equity:CN:600519', 8);
    expect(r.items.length).toBe(1); // ONLY the茅台-mentioning wire item — matched by name, not invented
    expect(r.items[0].title).toBe('贵州茅台半日涨超1%');
    expect(r.items[0].symbols).toContain('600519');
    expect(r.items[0].publisher).toBeTruthy();
    expect(r.issue).toContain('matched from global streams');
    expect(r.issue).toContain('symbol feed: rate-limited');
    // and the SAME request's own wire path stayed healthy — no provider-wide lock
    const market = await getNews(null, 5);
    expect(market.items.length).toBe(3);
    expect(market.issue).toBeNull();
  });
});

describe('partial metadata is a bridge, not a prison (vc47)', () => {
  it('a cached quote-synthesised record is upgraded on the next read', async () => {
    const id = 'equity:CN:600519';
    const now = Date.now();
    // an old 10-minute-style partial sits in the cache, still fresh
    put('meta', id, {
      instrumentId: id, name: 'Kweichow Moutai', nameZh: '贵州茅台', description: null, sector: 'Consumer Staples', industry: null,
      headquarters: null, website: null, founded: null, employees: null, currency: 'CNY', exchange: 'CNE', fullExchangeName: null,
      marketCap: 1912624849530, peRatio: null, eps: null, dividendYield: null, week52High: null, week52Low: null, averageVolume: null,
      previousClose: 1406, sharesOutstanding: null, provider: 'eastmoney', receivedAt: now,
    } as never, 600_000, 'eastmoney');
    // the vendor now answers fully
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('stock/get')) return { ok: true, data: { data: { f55: 68.1, f58: '贵州茅台', f60: 1406, f84: 1255000000, f116: 1912624849530, f127: '白酒', f162: 22.25, f172: 'CNY', f174: 1796, f175: 1245 } } } as never;
      return { ok: false, error: { kind: 'network', message: 'fixture: no F10' } } as never;
    });
    vi.mocked(raw).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture' } } as never);
    const r = await getMetadata(id, { mode: 'await' });
    expect(r.meta?.peRatio).toBe(22.25); // upgraded THROUGH the fresh partial cache
    expect(r.meta?.week52High).toBe(1796);
  });
});

describe('Eastmoney kline under-delivery guard (vc47)', () => {
  const rows = (n: number, start = '2026-12-') =>
    Array.from({ length: n }, (_, i) => `${start}${String(21 - i).padStart(2, '0')},190.0,191.0,192.0,189.0,100000`).reverse();

  it('rejects a thin window from a deep archive and moves the chain on', async () => {
    vi.mocked(fetchJson).mockResolvedValue({ ok: true, data: { data: { dktotal: 3400, klines: rows(7) } } } as never);
    const res = await eastmoney.getHistoricalBars(instrumentById('equity:DE:SAP')!, '1M', '1d');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain('under-delivered');
  });

  it('a genuinely young listing still passes', async () => {
    vi.mocked(fetchJson).mockResolvedValue({ ok: true, data: { data: { dktotal: 8, klines: rows(8) } } } as never);
    const res = await eastmoney.getHistoricalBars(instrumentById('equity:DE:SAP')!, '1M', '1d');
    expect(res.ok).toBe(true);
  });
});
