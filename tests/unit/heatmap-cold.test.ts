import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.hoisted(() => {
  process.env.TOMTRADER_DB = ':memory:';
  process.env.TOMTRADER_DEMO = '0';
  process.env.TOMTRADER_PUBLIC_FEEDS = '1';
});
vi.mock('@/server/http', () => ({
  fetchJson: vi.fn(async () => ({ ok: false, error: { kind: 'network', message: 'fixture: refused' } })),
  raw: vi.fn(),
  sleep: async () => undefined,
  clearHostPenalties: () => 0,
  hostHealthSnapshot: () => ({}),
  queueDepth: () => 0,
  noteSuccess: () => undefined,
  resetHostStatesForTests: () => undefined,
}));
import { raw } from '@/server/http';
import { clearMemoryCache, put } from '@/server/cache';
import { resetDbForTests } from '@/server/db';
import { buildHeatmap, resetProviderBackoff } from '@/server/service';

/**
 * The tablet's cold first request to /api/heatmap?pool=EU answered 200 with
 * zero cells and no explanation (2026-12-22) — `stale` mode paints from an
 * empty cache and refreshes behind the response. The board now waits on the
 * vendor once when genuinely nothing is stored, and if nothing answers it
 * still waits but says so plainly in both languages.
 */
function gbRow(code: string, name: string, canonical: string, last: string, prev: string) {
  const f: string[] = [];
  f[0] = '300'; f[1] = name; f[2] = canonical; f[3] = last; f[4] = prev; f[5] = last;
  f[30] = '2026-12-21 17:15:00'; f[31] = (Number(last) - Number(prev)).toFixed(2); f[32] = '1.5'; f[33] = last; f[34] = prev;
  return `v_${code}="${f.join('~')}";`;
}

describe('heatmap cold start', () => {
  beforeEach(() => { clearMemoryCache(); resetDbForTests(); });

  it('waits for the first vendor round instead of returning a silent zero board', async () => {
    vi.mocked(raw).mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('qt.gtimg')) {
        return { ok: true, res: { status: 200, headers: new Headers(), body: gbRow('ukSHEL', 'Shell Plc', 'SHEL', '3722.50', '3665.00') + gbRow('ukAZN', '阿斯利康', 'AZN', '13678.00', '13652.00') + gbRow('ukHSBA', '汇丰控股', 'HSBA', '1196.40', '1192.00') } } as never;
      }
      return { ok: false, error: { kind: 'network', message: 'fixture: blocked' } } as never;
    });
    const { cells, coverage } = await buildHeatmap('EU', 'intraday');
    expect(cells.length).toBe(3); // pence scaled: Shell at GBP 37.225, not 3722.50
    expect(cells.find((c) => c.instrumentId === 'equity:GB:SHEL')!.last).toBeCloseTo(37.225, 6);
    expect(coverage.withData).toBe(3);
    expect(coverage.note).toContain('Coverage 3/14');
    expect(coverage.noteZh).toContain('覆盖 3/14');
  });

  it('a genuinely empty board says so instead of masquerading as a result', async () => {
    vi.mocked(raw).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture: refused' } } as never);
    const { cells, coverage } = await buildHeatmap('EU', 'intraday');
    expect(cells.length).toBe(0);
    expect(coverage.note).toMatch(/No provider answered for this pool yet/i);
    expect(coverage.noteZh).toContain('下一次轮询会自动补齐');
  });

  it('a half-cold board waits too — old cached rows must not suppress the wait', async () => {
    // The tablet's first EU call after the upgrade painted the three long-cached
    // names (3/14) while six live-verified rows had never been fetched;
    // `first-run` only waited on a FULLY empty cache (2026-12-22).
    const now = Date.now();
    put('quote', 'equity:GB:SHEL', {
      instrumentId: 'equity:GB:SHEL', last: 37.225, previousClose: 36.65, change: 0.575, changePercent: 1.57,
      dayHigh: null, dayLow: null, open: null, volume: null, exchangeTimestamp: Math.floor(now / 1000),
      receivedAt: now, tier: 'verified', quality: 'verified', provider: 'tencent',
      session: 'closed', currency: 'GBP', marketCap: null,
    } as never, 60_000, 'tencent');
    vi.mocked(raw).mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('qt.gtimg')) {
        return { ok: true, res: { status: 200, headers: new Headers(), body: [
          gbRow('ukGSK', 'GlaxoSmithKline', 'GSK', '1876.00', '1851.00'),
          gbRow('ukRIO', 'Rio Tinto', 'RIO', '6055.00', '6001.00'),
          gbRow('ukIMB', 'Imperial Brands', 'IMB', '3412.00', '3388.00'),
          gbRow('ukLLOY', 'Lloyds Banking Group', 'LLOY', '92.58', '91.82'),
          gbRow('ukANTO', 'Anglo American', 'ANTO', '2916.00', '2884.00'),
          gbRow('ukWPP', 'WPP', 'WPP', '411.60', '406.40'),
          gbRow('ukAZN', 'AstraZeneca', 'AZN', '13678.00', '13652.00'),
          gbRow('ukHSBA', 'HSBC Holdings', 'HSBA', '1196.40', '1192.00'),
        ].join('') } } as never;
      }
      return { ok: false, error: { kind: 'network', message: 'fixture: blocked' } } as never;
    });
    // Sibling tests left provider cooldowns behind (their fixtures fail on
    // purpose); the wait would otherwise be swallowed by the gate.
    for (const p of ['tencent', 'eastmoney', 'yahoo', 'sina', 'frankfurter'] as const) resetProviderBackoff(p);
    const { cells, coverage } = await buildHeatmap('EU', 'intraday');
    expect(coverage.requested).toBe(14);
    expect(cells.length).toBe(9); // the cached trio PLUS the six new rows land on the FIRST request, not the second
    expect(cells.find((c) => c.instrumentId === 'equity:GB:GSK')!.last).toBeCloseTo(18.76, 2);
  });
});
