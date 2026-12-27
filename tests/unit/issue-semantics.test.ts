import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.hoisted(() => {
  process.env.TOMTRADER_DB = ':memory:';
  process.env.TOMTRADER_DEMO = '0';
  process.env.TOMTRADER_PUBLIC_FEEDS = '1';
});
vi.mock('@/server/http', () => ({
  fetchJson: vi.fn(),
  raw: vi.fn(async () => ({ ok: false, error: { kind: 'rate-limit', message: 'fixture: yahoo 403', retryAfterMs: 60_000 } })),
  sleep: async () => undefined,
  clearHostPenalties: () => 0,
  hostHealthSnapshot: () => { throw new Error('unused'); },
  queueDepth: () => 0,
  noteSuccess: () => undefined,
  resetHostStatesForTests: () => undefined,
}));
import { fetchJson, raw } from '@/server/http';
import { clearMemoryCache, persistQuote, put } from '@/server/cache';
import { getSnapshots, marketStatusFor, refreshQuotes, resetProviderBackoff, resolveInstrument } from '@/server/service';
import type { Quote } from '@/server/types';

/**
 * The device's ten-index anomaly (2026-12-22): eastmoney quotes perfectly
 * fresh, yet `snapshot.issue` still said `yahoo: 403 Forbidden` — a straggler
 * failure written by an overlapping flight, attached unconditionally on read.
 * An issue may only ride along when the number is actually frozen.
 */
describe('snapshot.issue semantics', () => {
  beforeEach(() => clearMemoryCache());

  it('drops a stale provider failure while the cached quote is still fresh', async () => {
    const instrument = resolveInstrument('index:DE:^GDAXI')!;
    // Step the exact race: a first round where every feed refuses writes the
    // yahoo failure into lastIssues; the next round's fresh Eastmoney quote
    // must retire that note rather than ship it under a live number.
    vi.mocked(fetchJson).mockResolvedValue({ ok: false, error: { kind: 'rate-limit', message: 'fixture: yahoo 403', retryAfterMs: 600_000 } } as never);
    await getSnapshots([instrument.id], { mode: 'stale' });
    // A fresh eastmoney quote in cache…
    const quote: Quote = {
      instrumentId: instrument.id, last: 25749.35, previousClose: 25456.02, change: 293.33, changePercent: 1.15,
      dayHigh: 25799, dayLow: 25440, open: 25470, volume: 0, exchangeTimestamp: Math.floor(Date.now() / 1000) - 60,
      receivedAt: Date.now(), tier: 'delayed-15', quality: 'delayed', provider: 'eastmoney', session: null, currency: 'EUR', marketCap: null, vendorName: null,
    };
    put('quote', instrument.id, quote, 600_000, 'eastmoney');
    await new Promise((r) => setTimeout(r, 10));
    const [snap] = await getSnapshots([instrument.id], { mode: 'stale' });
    expect(snap.quote?.last).toBe(25749.35);
    // …and no issue may leak from any earlier yahoo refusal.
    expect(snap.issue ?? null).toBeNull();
  });

  it('still explains a quote with no live cache entry', async () => {
    vi.mocked(fetchJson).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture: refused' } } as never);
    const [snap] = await getSnapshots(['index:US:^RUT'], { mode: 'stale' });
    expect(snap.quote).toBeNull();
    expect(snap.issue).not.toBeNull();
  });
});

describe('issue ordering vs frozen numbers', () => {
  it('keeps the explanation when the failure post-dates an aging quote', async () => {
    // The note must survive exactly one case: the displayed number can no
    // longer be refreshed. Round one: every feed refuses, so the failure is
    // recorded. Round two: an expired two-hour-old quote shows under it —
    // frozen number + honest reason, the mixed-state contract.
    const instrument = resolveInstrument('index:US:^RUT')!;
    vi.mocked(fetchJson).mockResolvedValue({ ok: false, error: { kind: 'rate-limit', message: 'fixture: yahoo 403', retryAfterMs: 600_000 } } as never);
    await getSnapshots([instrument.id], { mode: 'stale' });
    const stale: Quote = {
      instrumentId: instrument.id, last: 2200, previousClose: 2190, change: 10, changePercent: 0.46,
      dayHigh: 2210, dayLow: 2185, open: 2190, volume: 0, exchangeTimestamp: Math.floor(Date.now() / 1000) - 7200,
      receivedAt: Date.now() - 7200_000, tier: 'delayed-15', quality: 'cached', provider: 'yahoo', session: null, currency: 'USD', marketCap: null, vendorName: null,
    };
    put('quote', instrument.id, stale, -60_000, 'yahoo'); // restored-looking, past its life
    await new Promise((r) => setTimeout(r, 10));
    const [snap] = await getSnapshots([instrument.id], { mode: 'stale' });
    expect(snap.quote?.last).toBe(2200);
    expect(snap.issue).not.toBeNull();
  });
});

describe('cross-flight ghosts over disk-restored numbers', () => {
  it('a restored-but-still-valid number never wears the late yahoo note', async () => {
    // The device's ^TWII/^SXXP case: the winning round only left a persisted
    // row (memory was never written on this boot path), and the yahoo leg of a
    // losing flight lands AFTER it — `issue.at` newer than `receivedAt`, no
    // memory entry — the old gate saw neither rule satisfied and attached.
    const id = 'index:TW:^TWII';
    const instrument = resolveInstrument(id)!;
    const q: Quote = {
      instrumentId: id, last: 18000, previousClose: 17900, change: 100, changePercent: 0.56,
      dayHigh: 18020, dayLow: 17880, open: 17900, volume: null,
      // 0-second-old row: fresh under ANY venue state (open TTLs run to 3s
      // for eastmoney — the first version of this fixture assumed a closed
      // market and went red when the wall clock crossed Taipei's open).
      exchangeTimestamp: Math.floor(Date.now() / 1000), receivedAt: Date.now(),
      tier: 'delayed-15', quality: 'delayed', provider: 'eastmoney', session: null, currency: 'TWD', marketCap: null, vendorName: null,
    };
    vi.mocked(fetchJson).mockResolvedValue({ ok: false, error: { kind: 'rate-limit', message: 'fixture: yahoo 403', retryAfterMs: 600_000 } } as never);
    await getSnapshots([id], { mode: 'stale' }); // first round records the failure
    persistQuote(q); // the Eastmoney winner lands ONLY on disk
    clearMemoryCache(); // this boot never saw it in memory
    await new Promise((r) => setTimeout(r, 40));
    const [snap] = await getSnapshots([id], { mode: 'stale' });
    expect(snap.instrument.id).toBe(instrument.id);
    expect(snap.quote?.last).toBe(18000);
    expect(snap.issue ?? null).toBeNull();
  });
});

describe('bilingual next-event labels', () => {
  it('the OTC window ships Chinese labels alongside the English ones', () => {
    const open = marketStatusFor('OTC', Date.UTC(2026, 11, 23, 12)); // Wednesday
    expect(open.nextEventLabelZh).toBeTruthy();
    expect(typeof open.nextEventLabelZh).toBe('string');
    const closed = marketStatusFor('OTC', Date.UTC(2026, 11, 26, 3));
    expect(closed.nextEventLabelZh).toContain('外汇重开');
  });
});

describe('full-chain attribution (device ^TWII, 2026-12-22)', () => {
  it('names BOTH the primary refusal and the failed fallback in one issue', async () => {
    clearMemoryCache();
    // Prior tests in this file cooled yahoo down for ten minutes; a skipped
    // leg would say `cooling down`, not name the fallback.
    resetProviderBackoff('yahoo');
    resetProviderBackoff('eastmoney');
    resetProviderBackoff('tencent');
    // Every leg of the chain refuses — the file-level default mocks would mix
    // messages, so pin both transports explicitly.
    vi.mocked(raw).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture: gtimg refused' } } as never);
    vi.mocked(fetchJson).mockResolvedValue({ ok: false, error: { kind: 'network', message: 'fixture: refused' } } as never);
    const { issues } = await refreshQuotes(['index:TW:^TWII']);
    const note = issues.get('index:TW:^TWII');
    expect(note).toBeTruthy();
    expect(note!.message).toMatch(/refused/); // the chain-start blame survives
    expect(note!.message).toMatch(/fallback yahoo: /); // and the losing rescue is named
  });
});
