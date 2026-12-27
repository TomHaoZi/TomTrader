import { afterEach, describe, expect, it, vi } from 'vitest';
vi.hoisted(() => { process.env.TOMTRADER_PUBLIC_FEEDS = '1'; process.env.TOMTRADER_DB = ':memory:'; });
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
vi.mock('@/server/cache', async (orig) => {
  const m = await orig() as Record<string, unknown>;
  return { ...m, peek: vi.fn(() => null), restoreQuotes: vi.fn(() => new Map()) };
});
import { fetchJson, raw } from '@/server/http';
import { eastmoney } from '@/server/providers/eastmoney';
import { sina } from '@/server/providers/sina';
import { movers, resetProviderBackoff } from '@/server/service';
import { HEATMAP_POOLS } from '@/server/instruments';
import { peek, restoreQuotes } from '@/server/cache';

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

const emRow = (Code: string, Name: string, MktNum: string, Classify: string) => ({ Code, Name, MktNum, Classify });

/**
 * The tablet (2026-12-22, mainland network) could not reach Yahoo, so every
 * discovery query collapsed to the built-in list — with an English telemetry
 * string stapled to it. Eastmoney's suggest host answers CN/HK/US directly;
 * these fixtures are shapes captured live that day.
 */
describe('Eastmoney suggest parser', () => {
  it('maps markets/exchanges and keeps only quoteable asset classes', async () => {
    vi.mocked(fetchJson).mockResolvedValue({
      ok: true,
      data: { QuotationCodeTable: { Data: [
        emRow('688256', '寒武纪', '1', '23'),        // STAR board — Classify '23', not 'AStock'
        emRow('002594', '比亚迪', '0', 'AStock'),
        emRow('600519', '贵州茅台', '1', 'AStock'),
        emRow('000300', '沪深300', '1', 'Index'),
        emRow('03690', '美团-W', '116', 'HK'),
        emRow('83690', '美团-WR', '116', 'HK'),         // RMB counter — a real dual counter, keep
        emRow('13002', '美团中银七一购A', '116', 'HK'),  // warrant (10000-19999) — derivative noise
        emRow('56789', '美团某牛证', '116', 'HK'),       // CBBC (50000-64999)
        emRow('MSTR', 'Strategy Inc', '105', 'UsStock'),
        emRow('BRK.B', '伯克希尔B', '106', 'UsStock'),
        emRow('XYZ', 'Amex thing', '107', 'UsStock'),   // Amex: no app-side exchange code → dropped
        emRow('512880', '证券ETF', '1', 'Fund'),         // funds: unpriced shape → dropped
        emRow('9999', '乱码', '999', 'AStock'),          // unknown venue → dropped
      ] } },
    } as never);
    const res = await eastmoney.search('寒武纪');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.map((r) => r.instrument.id)).toEqual([
      'equity:CN:688256', 'equity:CN:002594', 'equity:CN:600519', 'index:CN:000300',
      'equity:HK:03690', 'equity:HK:83690', 'equity:US:MSTR', 'equity:US:BRK.B',
    ]);
    const star = res.data[0].instrument;
    expect(star).toMatchObject({ exchange: 'CNE', currency: 'CNY', assetType: 'equity' });
    expect(res.data[3].instrument.assetType).toBe('index');
    expect(res.data[4].instrument).toMatchObject({ exchange: 'HKEX', currency: 'HKD' });
    expect(res.data[6].instrument).toMatchObject({ exchange: 'XNAS', currency: 'USD' });
    expect(res.data[7].instrument.exchange).toBe('XNYS');
    // The secid lives ONLY in providerSymbols.eastmoney; vendorSymbol keeps a
    // Yahoo spelling. Mixing them is how every dynamic HK name once quoted
    // 周生生 on the tablet (split('.') of '116.83690' reads as code '116').
    expect(res.data.map((r) => r.instrument.providerSymbols?.eastmoney)).toEqual([
      'em:1.688256', 'em:0.002594', 'em:1.600519', 'em:1.000300',
      'em:116.03690', 'em:116.83690', 'em:105.MSTR', 'em:106.BRK.B',
    ]);
    expect(new Set(res.data.map((r) => r.instrument.providerSymbols?.eastmoney)).size).toBe(8);
    expect(res.data[4].instrument.vendorSymbol).toBe('3690.HK');
    expect(res.data[5].instrument.vendorSymbol).toBe('83690.HK');
    expect(res.data[6].instrument.vendorSymbol).toBe('MSTR');
  });

  it('marks bare-code queries as symbol matches', async () => {
    vi.mocked(fetchJson).mockResolvedValue({
      ok: true, data: { QuotationCodeTable: { Data: [emRow('300750', '宁德时代', '0', 'AStock')] } },
    } as never);
    const res = await eastmoney.search('300750');
    expect(res.ok && res.data[0].matchedOn).toBe('symbol');
  });

  it('surfaces transport failure as an issue, never a throw', async () => {
    vi.mocked(fetchJson).mockResolvedValue({ ok: false, error: { kind: 'rate-limit', message: '403', retryAfterMs: 60_000 } } as never);
    const res = await eastmoney.search('寒武纪');
    expect(res.ok).toBe(false);
  });
});

describe('Sina suggest parser', () => {
  it('accepts verified A-share/US shapes and skips everything else', async () => {
    vi.mocked(raw).mockResolvedValue({
      ok: true,
      res: { status: 200, body: 'var suggestvalue="寒武纪股票,11,8,sh688256,寒武纪,0,0;宁德时代股票,11,8,sz300750,宁德时代,0,0;MicroStrategy,41,8,MSTR,Strategy Inc,0,0;某基金,13,8,fund123,xx,0,0;broken,";' },
    } as never);
    const res = await sina.search('宁德');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.map((r) => r.instrument.id)).toEqual(['equity:CN:688256', 'equity:CN:300750', 'equity:US:MSTR']);
    expect(res.data[1].matchedOn).toBe('name');
  });

  it('reports a non-200 as a network issue', async () => {
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 500, body: '' } } as never);
    const res = await sina.search('x');
    expect(res.ok).toBe(false);
  });
});


/**
 * /api/search issue semantics, per the device audit: a vendor telemetry
 * string (English, with cooldown seconds) must never ship next to usable
 * results — it only earns its place when EVERYTHING on screen is the built-in
 * list, and even then the UI words it from i18n, not from the raw string.
 */
describe('service.search issue semantics', () => {
  // callProvider parks rate-limited vendors (gate + throttle survive in module
  // state); the production reset is the honest way to start each test clean.
  const clearLedger = () => { for (const p of ['eastmoney', 'sina', 'yahoo'] as const) resetProviderBackoff(p); };
  const failAll = () => {
    vi.mocked(fetchJson).mockImplementation(async (url: string) =>
      url.includes('yahoo') || url.includes('searchapi')
        ? ({ ok: false, error: { kind: 'rate-limit', message: 'Yahoo feed throttled; retrying in 1680s', retryAfterMs: 60_000 } } as never) // realistic device string; the clock jump isolates the 5s+ gate
        : ({ ok: false, error: { kind: 'network', message: 'refused' } } as never));
    vi.mocked(raw).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'sina down', retryAfterMs: 0 } } as never);
  };

  it('hides vendor telemetry when local hits are on screen', async () => {
    clearLedger();
    failAll();
    const r = await moversSafeSearch('比亚迪');
    expect(r.results.length).toBeGreaterThan(0);
    expect(r.issue).toBeNull();          // no raw English alert stapled to results
    expect(r.degraded).toBe(true);       // ...but the UI may say 'remote search busy'
    expect(r.source).toBe('local');
  });

  it('keeps a vendor hit transparent and undegraded', async () => {
    clearLedger();
    vi.mocked(fetchJson).mockImplementation(async (url: string) => {
      if (url.includes('searchapi')) {
        return { ok: true, data: { QuotationCodeTable: { Data: [{ Code: '688256', Name: '寒武纪', MktNum: '1', Classify: '23' }] } } } as never;
      }
      return { ok: false, error: { kind: 'network', message: 'down', retryAfterMs: 0 } } as never;
    });
    vi.mocked(raw).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'down', retryAfterMs: 0 } } as never);
    const r = await moversSafeSearch('寒武纪');
    expect(r.results.some((x) => x.instrument.id === 'equity:CN:688256')).toBe(true);
    expect(r.issue).toBeNull();
    expect(r.degraded).toBe(false);      // what's on screen came from a vendor
  });

  it('a healthy vendor answering zero rows is NOT a degraded search', async () => {
    clearLedger();
    // q=TOPIX on the campus network (device, 2026-12-22): Eastmoney and sina
    // both returned empty 200s — reachable, just not listings — yet the
    // reader was told 'remote search unavailable'.
    vi.mocked(fetchJson).mockImplementation(async (url: string) =>
      url.includes('searchapi') || url.includes('query1') || url.includes('query2')
        ? ({ ok: true, data: { QuotationCodeTable: { Data: [] } } } as never)
        : ({ ok: false, error: { kind: 'rate-limit', message: 'yahoo 403', retryAfterMs: 60_000 } } as never));
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 200, body: 'var suggestvalue="";' } } as never);
    const r = await moversSafeSearch('TOPIX');
    expect(r.results.length).toBeGreaterThan(0);   // the local ^TPX row
    expect(r.issue).toBeNull();
    expect(r.degraded).toBe(false);                // a remote leg answered
  });

  it('keeps the raw issue only when there is nothing to show', async () => {
    clearLedger();
    failAll();
    const r = await moversSafeSearch('zzq非股00');
    expect(r.results).toHaveLength(0);
    expect(r.issue).toBeTruthy();
    expect(r.degraded).toBe(true);
  });
});

// search() is exported through the service module object tree; import lazily
// to keep the mock graph (http/cache) installed first.
async function moversSafeSearch(q: string) {
  const svc = await import('@/server/service');
  return svc.search(q);
}

describe('movers coverage honesty', () => {
  it('labels a small priced sample instead of posing three lists as three views', () => {
    const eu = HEATMAP_POOLS.find((p) => p.key === 'EU')!;
    expect(eu.ids.length).toBe(14); // grew from 8 with six live-verified LSE names
    const priced = ['equity:GB:SHEL', 'equity:GB:AZN', 'equity:GB:HSBA'];
    vi.mocked(peek).mockImplementation(((kind: string, id: string) =>
      kind === 'quote' && priced.includes(id)
        ? { value: { instrumentId: id, last: 100, changePercent: priced.indexOf(id) - 1, volume: 1e6, receivedAt: Date.now(), asOf: Date.now() } }
        : { value: null }) as never);
    vi.mocked(restoreQuotes).mockImplementation((() => new Map()) as never);
    const m = movers(eu.ids);
    expect(m.coverage.requested).toBe(14);
    expect(m.coverage.withData).toBe(3);
    expect(m.coverage.note).toContain('Small sample');
    expect(m.coverage.noteZh).toContain('样本较小');
  });
});
