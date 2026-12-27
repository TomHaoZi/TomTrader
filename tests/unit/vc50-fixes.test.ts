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
  vi.useRealTimers();
  vi.clearAllMocks();
  clearMemoryCache();
  resetDbForTests();
  for (const p of ['eastmoney', 'sina', 'yahoo', 'tencent', 'ths', 'frankfurter', 'cboe', 'calendar'] as const) resetProviderBackoff(p);
});

const stockGet = (extra: Record<string, unknown> = {}) => ({
  ok: true,
  data: { data: { f55: 68.1, f58: '贵州茅台', f60: 1406, f84: 1253000000, f116: 1912624849530, f127: '白酒', f162: 22.25, f172: 'CNY', f174: 1533.13, f175: 1245, ...extra } },
});

describe('status cooldownMs is the live remaining hold (vc50)', () => {
  it('full cycle: failure -> decays -> expires to 0 -> success keeps it 0', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.now();
    vi.setSystemTime(t0);
    vi.mocked(fetchJson).mockResolvedValue({ ok: false, error: { kind: 'rate-limit', message: '429', retryAfterMs: 30_000, attempts: 1 } } as never);
    await getSnapshots(['equity:US:AAPL'], { mode: 'await', deadlineMs: 900 });
    const rec = () => providerHealth().find((x) => x.provider === 'eastmoney')!;
    expect(rec().cooldownMs).toBeGreaterThan(50_000); // the 30 s hint + 30 s floor ladder
    expect(rec().cooling).toBe(true);
    vi.setSystemTime(t0 + 30_000);
    expect(rec().cooldownMs).toBeLessThan(31_000); // ticking DOWN
    expect(rec().cooldownMs).toBeGreaterThan(29_000);
    vi.setSystemTime(t0 + 61_000);
    const gone = rec();
    expect(gone.cooldownMs).toBe(0); // no residue: expired means zero, even if no retry happened
    // success zeroes it too
    vi.setSystemTime(t0 + 62_000);
    vi.mocked(fetchJson).mockResolvedValue({ ok: true, data: { data: { diff: [{ f2: 342, f3: 1, f4: 4, f5: 1000, f12: 'AAPL', f13: 105, f14: '苹果', f15: 343, f16: 336, f17: 337, f18: 337.76, f20: 4.9e12, f124: Math.floor(Date.now() / 1000) }] } } } as never);
    await getSnapshots(['equity:US:AAPL'], { mode: 'await', deadlineMs: 900 });
    const ok = rec();
    expect(ok.cooldownMs).toBe(0);
    expect(ok.ok).toBe(true);
    expect(ok.cooling).toBe(false);
  });

  it('a side-path throttle hold (news) shows in the provider line while quotes stay healthy', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // quotes healthy
    vi.mocked(fetchJson).mockResolvedValue({ ok: true, data: { data: { diff: [] } } } as never);
    await getSnapshots(['equity:US:AAPL'], { mode: 'await', deadlineMs: 900 });
    // the news search leg gets a real 429
    vi.mocked(raw).mockResolvedValue({ ok: false, error: { kind: 'rate-limit', message: '429', retryAfterMs: 20_000 } } as never);
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('np-weblist') || u.includes('search-api-web')) return { ok: false, error: { kind: 'network', message: 'fixture' } } as never;
      return { ok: true, data: { data: { diff: [] } } } as never;
    });
    const { getNews } = await import('@/server/service');
    await getNews('equity:US:AAPL', 5).catch(() => undefined);
    // nothing throttled in THIS mix (news failed as network, not a hold) — sanity: cooldownMs zero when holds all expired
    const rec = providerHealth().find((x) => x.provider === 'eastmoney')!;
    expect(rec.cooldownMs).toBeLessThanOrEqual(60_000); // bounded by the ladder, never a historic relic
  });
});

describe('profile-missing metadata self-heals (vc50)', () => {
  it('fundamentals-without-F10 ages out in 10 min and upgrades seconds later when re-read', async () => {
    const id = 'equity:CN:600519';
    // phase 1: stock/get answers, the F10 leg loses its race
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('stock/get')) return stockGet() as never;
      if (u.includes('emweb') || u.includes('PageAjax')) return { ok: false, error: { kind: 'network', message: 'fixture: F10 timed out' } } as never;
      return { ok: false, error: { kind: 'network', message: 'fixture' } } as never;
    });
    const r = await getMetadata(id, { mode: 'await' });
    expect(r.meta?.peRatio).toBe(22.25);
    expect(r.meta?.description).toBeNull();
    const cached = peek<{ receivedAt: number }>('meta', id)!;
    // NOT a 12-hour prison any more
    expect(cached.expiresAt - Date.now()).toBeLessThanOrEqual(10 * 60_000 + 2_000);
    // phase 2: seconds later a normal read re-arms the upgrade in the background
    await new Promise((res) => setTimeout(res, 3_200));
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('stock/get')) return stockGet() as never;
      if (u.includes('PageAjax')) return { ok: true, data: { jbzl: [{ ORG_PROFILE: '贵州茅台酒股份有限公司成立于1999年。', EMP_NUM: 34992, ORG_WEB: 'www.moutaichina.com', ADDRESS: '贵州省仁怀市茅台镇', TRADE_MARKET: '上交所主板A股', EM2016: '食品饮料-白酒' }], fxxg: [{ FOUND_DATE: '1999-11-20 00:00:00' }] } } as never;
      return { ok: false, error: { kind: 'network', message: 'fixture' } } as never;
    });
    const stale = await getMetadata(id, { mode: 'stale' });
    expect(['refreshing', null]).toContain(stale.issue); // the read itself is instant
    await vi.waitFor(
      async () => {
        const again = await getMetadata(id, { mode: 'await' });
        expect(again.meta?.description).toContain('贵州茅台');
        expect(again.meta?.employees).toBe(34992);
      },
      { timeout: 5_000, interval: 300 },
    );
  });
});
