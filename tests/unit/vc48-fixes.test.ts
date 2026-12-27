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
import { fetchJson, hostHealthSnapshot, raw } from '@/server/http';
import { clearMemoryCache, peek, put } from '@/server/cache';
import { resetDbForTests } from '@/server/db';
import { getMetadata, resetProviderBackoff } from '@/server/service';
import { instrumentById } from '@/server/instruments';
import { eastmoney } from '@/server/providers/eastmoney';

afterEach(() => {
  vi.clearAllMocks();
  clearMemoryCache();
  resetDbForTests();
  for (const p of ['eastmoney', 'sina', 'yahoo', 'tencent', 'ths', 'frankfurter', 'cboe', 'calendar'] as const) resetProviderBackoff(p);
});

const FULL = {
  instrumentId: 'equity:US:AAPL', name: 'Apple', nameZh: '苹果',
  description: '苹果公司于1977年成立于加利福尼亚州。', sector: 'Information Technology', industry: '信息技术',
  headquarters: 'One Apple Park Way', website: 'https://www.apple.com', founded: 1977, employees: 167000,
  currency: 'USD' as const, exchange: 'XNAS' as const, fullExchangeName: null,
  marketCap: 4900000000000, peRatio: 37.6, eps: 9.09, dividendYield: null, week52High: 360.83, week52Low: 242.35,
  averageVolume: null, previousClose: 337.76, sharesOutstanding: 14532182000, provider: 'eastmoney' as const, receivedAt: Date.now() - 3_600_000,
};

describe('metadata never downgrades (vc48)', () => {
  it('a failed refresh over a cached FULL keeps every deep field and only updates quote numbers', async () => {
    const id = 'equity:US:AAPL';
    put('meta', id, { ...FULL }, 60_000, 'eastmoney'); // fresh FULL in cache
    put('quote', id, {
      instrumentId: id, last: 342.01, previousClose: 340.5, change: 1.5, changePercent: 0.44,
      dayHigh: null, dayLow: null, open: null, volume: null, exchangeTimestamp: null, receivedAt: Date.now(),
      tier: 'verified', quality: 'verified', provider: 'eastmoney', session: 'closed', currency: 'USD', marketCap: 4999000000000,
    } as never, 60_000, 'eastmoney');
    // every vendor leg dies (gate overflow / queue bail / 403)
    vi.mocked(fetchJson).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture: EM down' } } as never);
    vi.mocked(raw).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture' } } as never);
    const r = await getMetadata(id, { mode: 'await' });
    // a FRESH full record is served straight from cache — untouched, not
    // rewritten, not downgraded (the device’s erasure came from the partial
    // overwrite path, which never runs for fresh-full hits)
    expect(r.meta?.peRatio).toBe(37.6);
    expect(r.meta?.description).toBe(FULL.description);
    expect(r.meta?.employees).toBe(167000);
    expect(r.meta?.week52High).toBe(360.83);
    expect(r.issue).toBeNull();
    const cached = peek<Record<string, unknown>>('meta', id);
    expect(cached?.value.peRatio).toBe(37.6);
  });

  it('a stale (expired) FULL also survives the partial wave', async () => {
    const id = 'equity:US:AAPL';
    put('meta', id, { ...FULL }, -1, 'eastmoney'); // EXPIRED
    put('quote', id, {
      instrumentId: id, last: 342.01, previousClose: 340.5, change: null, changePercent: null,
      dayHigh: null, dayLow: null, open: null, volume: null, exchangeTimestamp: null, receivedAt: Date.now(),
      tier: 'verified', quality: 'verified', provider: 'tencent', session: 'closed', currency: 'USD', marketCap: 5001000000000,
    } as never, 60_000, 'tencent');
    vi.mocked(fetchJson).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture: EM down' } } as never);
    vi.mocked(raw).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture' } } as never);
    const r = await getMetadata(id, { mode: 'await' });
    expect(r.meta?.peRatio).toBe(37.6);
    expect(r.meta?.marketCap).toBe(5001000000000);
  });
});

describe('metadata queue bail (vc48)', () => {
  it('refuses to join a backed-up push2 queue and answers fast without any fetch', async () => {
    vi.mocked(hostHealthSnapshot).mockReturnValue({ 'push2.eastmoney.com': { running: 2, queued: 3 } } as never);
    const res = await eastmoney.getMetadata(instrumentById('equity:US:AAPL')!);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('backpressure'); // vc51: local queue bails are backpressure, never a rate-limit verdict
    expect(fetchJson).not.toHaveBeenCalled();
  });
});
