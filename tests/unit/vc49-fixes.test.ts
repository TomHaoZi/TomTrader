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
import { clearMemoryCache, peek } from '@/server/cache';
import { resetDbForTests } from '@/server/db';
import { getMetadata, getSnapshots, providerHealth, resetProviderBackoff } from '@/server/service';

afterEach(() => {
  vi.clearAllMocks();
  clearMemoryCache();
  resetDbForTests();
  for (const p of ['eastmoney', 'sina', 'yahoo', 'tencent', 'ths', 'frankfurter', 'cboe', 'calendar'] as const) resetProviderBackoff(p);
});

const queueOverflow = () => ({
  ok: false,
  error: { kind: 'timeout', message: 'push2.eastmoney.com request queue exceeded its deadline', retryAfterMs: 0, attempts: 1, local: true },
});

describe('local queue timeouts stay local (vc49)', () => {
  it('quotes failing on OUR queue mark backpressure, cap the cooldown at 5 s, and never throttle the provider', async () => {
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('push2.eastmoney')) return queueOverflow() as never;
      return { ok: false, error: { kind: 'network', message: 'fixture' } } as never;
    });
    vi.mocked(raw).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture' } } as never);
    const snaps = await getSnapshots(['equity:US:AAPL'], { mode: 'await', deadlineMs: 4_000 });
    expect(snaps[0].quote).toBeNull();
    // the honest label reaches the UI
    expect(snaps[0].issue?.reason).toBeTruthy();
    const rec = providerHealth().find((x) => x.provider === 'eastmoney')!;
    // vc49 device bug was ~60 s of provider-wide cooling from a queue we built
    // ourselves; now the gate holds at most 5 s, and only for this op.
    expect(rec.cooldownMs).toBeLessThanOrEqual(5_000);
    // …and the SAME provider answers a metadata request immediately once the
    // queue clears — no provider-wide lock to wait out.
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('stock/get')) return { ok: true, data: { data: { f55: 9.09, f58: '苹果', f60: 337.76, f84: 14532182000, f116: 4970151565820, f127: '信息技术', f163: 37.6, f172: 'USD', f174: 360.83, f175: 242.35 } } } as never;
      return { ok: false, error: { kind: 'network', message: 'fixture: no F10' } } as never;
    });
    const m = await getMetadata('equity:US:AAPL', { mode: 'await' });
    expect(m.meta?.peRatio).toBe(37.6);
    expect(m.meta?.week52High).toBe(360.83);
    expect(m.issue).toBeNull();
  });
});

describe('bare partial metadata reports and upgrades (vc49)', () => {
  it('cold bare partial says partial; the next read after recovery lands FULL', async () => {
    const id = 'equity:HK:00700';
    const now = Date.now();
    // a live quote exists (so the fallback has something honest to say)
    const { put } = await import('@/server/cache');
    put('quote', id, {
      instrumentId: id, last: 344.6, previousClose: 349.4, change: -4.8, changePercent: -1.37,
      dayHigh: null, dayLow: null, open: null, volume: null, exchangeTimestamp: null, receivedAt: now,
      tier: 'verified', quality: 'verified', provider: 'tencent', session: 'closed', currency: 'HKD', marketCap: 3132606334699,
    } as never, 120_000, 'tencent');
    // phase 1: the vendor lane is dead
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('push2.eastmoney')) return queueOverflow() as never;
      return { ok: false, error: { kind: 'network', message: 'fixture' } } as never;
    });
    vi.mocked(raw).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture' } } as never);
    const cold = await getMetadata(id, { mode: 'await' });
    expect(cold.meta).toBeTruthy();
    expect(cold.meta?.marketCap).toBe(3132606334699);
    expect(cold.issue).toBe('partial'); // never a silent null
    // phase 2: seconds later (the light 3–5 s window has aged out), the lane
    // recovers — the next read upgrades to FULL
    resetProviderBackoff('eastmoney');
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('stock/get')) return { ok: true, data: { data: { f55: 24.7, f58: '腾讯控股', f60: 349.4, f84: 9090558139, f116: 3132606334699, f127: '软件服务', f163: 13.93, f172: 'HKD', f174: 470, f175: 251 } } } as never;
      return { ok: false, error: { kind: 'network', message: 'fixture: no F10' } } as never;
    });
    const warm = await getMetadata(id, { mode: 'await' });
    expect(warm.meta?.peRatio).toBe(13.93);
    expect(warm.meta?.week52Low).toBe(251);
    expect(warm.issue).toBeNull();
    const cached = peek<Record<string, unknown>>('meta', id);
    expect(cached?.value.peRatio).toBe(13.93); // and it STICKS (no partial relapse)
  });
});
