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
import { getMetadata, resetProviderBackoff } from '@/server/service';
import { instrumentById } from '@/server/instruments';
import { getSymbolNews } from '@/server/providers/news';

afterEach(() => {
  vi.clearAllMocks();
  clearMemoryCache();
  resetDbForTests();
  for (const p of ['eastmoney', 'sina', 'yahoo', 'tencent', 'ths', 'frankfurter', 'cboe', 'calendar'] as const) resetProviderBackoff(p);
});

function searchJsonp(arts: { date: string; title: string; content?: string; code: string }[]) {
  return { ok: true, res: { status: 200, body: `tt_probe(${JSON.stringify({ result: { cmsArticleWebOld: arts } })});` } } as never;
}

describe('symbol-news relevance (vc46)', () => {
  it('titles naming the company lead; body-only mentions sink; duplicates collapse', async () => {
    vi.mocked(raw).mockResolvedValue(searchJsonp([
      { date: '2026-12-22 12:00:00', title: '欧盟推迟征收电动汽车关税', content: '报道顺带提到丰田的供应链。', code: 'a1' },
      { date: '2026-12-20 09:00:00', title: '丰田与新电池厂商合资建厂', code: 'a2' },
      { date: '2026-12-21 09:00:00', title: '丰田与新电池厂商合资建厂', code: 'a3' }, // duplicate headline
      { date: '2026-12-22 11:00:00', title: '7203 股吧热帖精选', code: 'a4' },
    ]));
    const res = await getSymbolNews(instrumentById('equity:JP:7203')!, 10);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.map((x) => x.title)).toEqual([
      '7203 股吧热帖精选', // code title hit, and freshest of the +100 group
      '丰田与新电池厂商合资建厂', // 丰田 = nameZh minus the 汽车 boilerplate (dup collapsed, first copy kept)
      '欧盟推迟征收电动汽车关税', // body-only mention, despite being newest
    ]);
    expect(res.data).toHaveLength(3);
    expect(res.data[1].publishedAt).toBe(Date.parse('2026-12-20T09:00:00+08:00'));
  });
});

describe('metadata resilience (vc46)', () => {
  it('vendor silence yields the quote-proven subset, not null', async () => {
    const id = 'equity:US:AAPL';
    put('quote', id, {
      instrumentId: id, last: 342.01, previousClose: 337.76, change: 4.25, changePercent: 1.26,
      dayHigh: null, dayLow: null, open: null, volume: null, exchangeTimestamp: null,
      receivedAt: Date.now(), tier: 'verified', quality: 'verified', provider: 'tencent',
      session: 'closed', currency: 'USD', marketCap: 4970151565820,
    } as never, 60_000, 'tencent');
    vi.mocked(fetchJson).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture: EM silent' } } as never);
    vi.mocked(raw).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture' } } as never);
    const r = await getMetadata(id, { mode: 'await' });
    expect(r.meta).toBeTruthy();
    expect(r.meta).toMatchObject({ marketCap: 4970151565820, previousClose: 337.76, currency: 'USD' });
    expect(r.meta?.description).toBeNull(); // the subset claims ONLY what the quote proves
    expect(r.issue).toBe('partial'); // vc49: a bare partial must SAY so, never stay silent
  });

  it('a failure re-asks in 15 s, not 60, and never caches a null-with-no-quote for a minute', async () => {
    vi.mocked(fetchJson).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture: EM silent' } } as never);
    vi.mocked(raw).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture' } } as never);
    const id = 'equity:JP:6758';
    const first = await getMetadata(id, { mode: 'await' });
    expect(first.meta).toBeNull(); // no quote cached either — honest null
    // success becomes visible within the next 15 s window, not after 60
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      if (String(url).includes('stock/get')) return { ok: true, data: { data: { f55: 510.2, f58: '索尼', f116: 24725079413874, f172: 'JPY', f174: 4600, f175: 2200, f60: 4200, f84: 5.8e9, f127: '电子' } } } as never;
      return { ok: false, error: { kind: 'network', message: 'fixture' } } as never;
    });
    await vi.waitFor(async () => {
      const again = await getMetadata(id, { mode: 'await' });
      expect(again.meta?.marketCap).toBe(24725079413874);
    }, { timeout: 20_000, interval: 500 });
  });
});
