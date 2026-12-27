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
import { instrumentById, UNIVERSE } from '@/server/instruments';
import { EastmoneyProvider } from '@/server/providers/eastmoney';
import { route } from '@/server/service';
import { cboe } from '@/server/providers/cboe';

/**
 * The tablet caught two code-name crossovers in one week (TWSE 2317/2330 in
 * vc41, JP 9983 'Fanuc' — actually Fast Retailing — in vc42). `tools/audit-
 * registry-names.mts` now checks EVERY eastmoney-mapped row against EM's own
 * name for that exact code (output: docs/evidence/audit-registry-vc42.txt).
 * These asserts are the regression pins: each entry is a row the audit fixed,
 * and any future re-swap must fail HERE before it ever reaches a screen.
 */
describe('registry name/venue pins from the vc42 audit', () => {
  it('JP 9983 is Fast Retailing, and Fanuc lives under its real code', () => {
    const fast = instrumentById('equity:JP:9983')!;
    expect(fast).toMatchObject({ name: 'Fast Retailing', nameZh: '迅销', sector: 'Consumer Discretionary', industry: 'Apparel Retail', currency: 'JPY' });
    expect(EastmoneyProvider.secid(fast)).toBe('176.9983');
    const fanuc = instrumentById('equity:JP:6954')!;
    expect(fanuc).toMatchObject({ name: 'Fanuc', nameZh: '发那科', sector: 'Industrials', industry: 'Factory Automation' });
    expect(EastmoneyProvider.secid(fanuc)).toBe('176.6954');
  });

  it('LSE ANTO is Antofagasta (Anglo American would be AAL)', () => {
    const row = instrumentById('equity:GB:ANTO')!;
    expect(row).toMatchObject({ name: 'Antofagasta', nameZh: '安托法加斯塔', sector: 'Materials' });
    expect(EastmoneyProvider.secid(row)).toBe('155.ANTO');
  });

  it('eastmoney US segment codes match EM-answered QuoteIDs (suggest, 2026-12-22)', () => {
    expect(EastmoneyProvider.secid(instrumentById('equity:US:WMT')!)).toBe('105.WMT');
    expect(EastmoneyProvider.secid(instrumentById('equity:US:PLTR')!)).toBe('105.PLTR');
    expect(EastmoneyProvider.secid(instrumentById('equity:US:NIO')!)).toBe('106.NIO');
    expect(EastmoneyProvider.secid(instrumentById('equity:US:BRK-B')!)).toBe('106.BRK_B'); // underscore form EM actually uses
    for (const etf of ['SPY', 'IWM', 'VOO', 'GLD', 'ARKK']) {
      expect(EastmoneyProvider.secid(instrumentById(`etf:US:${etf}`)!)).toBe(`107.${etf}`); // EM answers its ETFs on 107
    }
  });

  it('no two rows share an eastmoney secid (a silent collision IS the crossover)', () => {
    const seen = new Map<string, string>();
    for (const i of UNIVERSE) {
      const sec = EastmoneyProvider.secid(i as never);
      if (!sec) continue;
      const dup = seen.get(sec);
      expect(dup, `${dup} and ${i.id} both map to ${sec}`).toBeUndefined();
      seen.set(sec, i.id);
    }
    expect(seen.size).toBeGreaterThanOrEqual(100);
  });
});

describe('CBOE VIX history provider', () => {
  const csv = ['DATE,OPEN,HIGH,LOW,CLOSE', '12/18/2026,21.190000,21.190000,17.150000,17.390000', 'junk row', '12/21/2026,17.740000,17.940000,16.850000,17.000000', ''].join('\n');

  it('parses the owner archive into NY-stamped daily bars and refuses anything else', async () => {
    const { raw } = await import('@/server/http');
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 200, body: csv } } as never);
    const res = await cboe.getHistoricalBars(instrumentById('index:US:^VIX')!, '1M', '1d');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.interval).toBe('1d');
    expect(res.data.meta.provider).toBe('cboe');
    expect(res.data.bars.at(-1)).toMatchObject({ open: 17.74, high: 17.94, low: 16.85, close: 17 });
    // 12/21/2026 session open at New York = 14:30 UTC (EST + 5).
    expect(new Date(res.data.bars.at(-1)!.time * 1000).toISOString()).toBe('2026-12-21T14:30:00.000Z');
    const wrong = await cboe.getHistoricalBars(instrumentById('index:JP:^TPX')!, '1M', '1d');
    expect(wrong.ok).toBe(false); // allow-listed to ^VIX
    const mins = await cboe.getHistoricalBars(instrumentById('index:US:^VIX')!, '5D', '15m');
    expect(mins.ok).toBe(false); // the archive is daily; no invented candles
  });

  it('routes ^VIX through sina for the quote and cboe for the archive', () => {
    const chain = route(instrumentById('index:US:^VIX')!);
    expect(chain).toContain('sina');
    expect(chain.indexOf('cboe')).toBeGreaterThan(-1);
    expect(route(instrumentById('index:JP:^TPX')!)).not.toContain('cboe');
  });
});
