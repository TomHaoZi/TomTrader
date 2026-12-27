import { describe, expect, it, vi } from 'vitest';
vi.hoisted(() => { process.env.TOMTRADER_DB = ':memory:'; process.env.TOMTRADER_PUBLIC_FEEDS = '1'; });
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
import { marketStatusFor, resolveInstrument } from '@/server/service';

/**
 * Two device-report fixes (2026-12-22):
 *  - every FX row claimed `Exchange calendar has not been verified` while
 *    trading; FX is a 24×5 interbank market with no venue calendar at all;
 *  - `equity:HK:0700.HK` (a watchlist id built from the Yahoo spelling)
 *    created a bare instrument with no vendor mappings, so even the generic
 *    five-day rescue had nothing to work with.
 */
describe('OTC session truth', () => {
  it('calls the interbank market open midweek', () => {
    const wed = Date.UTC(2026, 11, 23, 12); // Wednesday noon UTC
    const st = marketStatusFor('OTC', wed);
    expect(st.state).toBe('open');
    expect(st.reason ?? '').not.toMatch(/calendar .* not verified/i);
    expect(st.nextCloseAt).toBe(Date.UTC(2026, 11, 25, 22)); // Friday 22:00 UTC
  });

  it('shows the weekend gap and the Sunday reopen, never a calendar complaint', () => {
    const sat = marketStatusFor('OTC', Date.UTC(2026, 11, 26, 3));
    expect(sat.state).toBe('closed');
    expect(sat.nextOpenAt).toBe(Date.UTC(2026, 11, 27, 22)); // Sunday 22:00 UTC
    const friLate = marketStatusFor('OTC', Date.UTC(2026, 11, 25, 23));
    expect(friLate.state).toBe('closed');
    const sunLate = marketStatusFor('OTC', Date.UTC(2026, 11, 27, 23));
    expect(sunLate.state).toBe('open');
  });
});

describe('alias id resolution', () => {
  it('resolves suffixed watchlist spellings to the mapped canonical instrument', () => {
    expect(resolveInstrument('equity:HK:0700.HK')!.id).toBe('equity:HK:00700');
    expect(resolveInstrument('equity:HK:0700.HK')!.exchange).toBe('HKEX');
  });

  it('resolves cross-market region ids (index:EU:^GDAXI etc.) to the venue row', () => {
    // The device watchlist writes region-flavoured ids; the vendor mappings
    // live on the venue rows, so a lookup miss there means a silent zero again.
    expect(resolveInstrument('index:EU:^GDAXI')!.id).toBe('index:DE:^GDAXI');
    expect(resolveInstrument('index:EU:^FTSE')!.id).toBe('index:GB:^FTSE');
    expect(resolveInstrument('index:EU:^GDAXI')!.providerSymbols?.sina).toBe('znb_DAX');
    // A genuinely ambiguous symbol shared by two instruments stays raw.
    expect(resolveInstrument('equity:US:ZZQQQ')!.id).toBe('equity:US:ZZQQQ');
  });

  it('still infers genuinely unknown symbols instead of hijacking them', () => {
    const unknown = resolveInstrument('equity:US:ZZQQQ');
    expect(unknown?.id).toBe('equity:US:ZZQQQ');
  });
});
