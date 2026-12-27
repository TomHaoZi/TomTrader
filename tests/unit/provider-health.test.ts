import { expect, it, vi , describe} from 'vitest';
vi.hoisted(() => {
  process.env.TOMTRADER_DB = ':memory:';
  process.env.TOMTRADER_DEMO = '0';
  process.env.TOMTRADER_PUBLIC_FEEDS = '1';
});
import { demo } from '@/server/providers/demo';
import { eastmoney } from '@/server/providers/eastmoney';
import { tencent } from '@/server/providers/tencent';
import { ths } from '@/server/providers/ths';
import { yahoo } from '@/server/providers/yahoo';
import { aggregateHealth, getBars, onQuotesRefreshed, providerHealth, refreshQuotes, resetProviderBackoff, resolveInstrument, type HealthRecord } from '@/server/service';
import { err, ok } from '@/server/types';

/**
 * Provider status is the union of a provider's capability gates. Quote and
 * history hosts fail independently, so the provider record must not be
 * whichever capability happened to run last — that made a failing history call
 * erase a successful quote fetch and the overview reported "0 sources
 * responding" while live prices were on screen.
 */

function gate(overrides: Partial<HealthRecord> = {}): HealthRecord {
  return { provider: 'eastmoney', label: 'Eastmoney', ok: true, lastAttemptAt: 100, lastSuccessAt: 100, lastError: null, consecutiveErrors: 0, cooldownMs: 0, cooling: false, ...overrides };
}

it('a failing capability does not erase a successful one', () => {
  const record = aggregateHealth('eastmoney', [
    gate({ lastAttemptAt: 200, lastSuccessAt: 200 }),
    gate({ ok: false, lastAttemptAt: 300, lastSuccessAt: null, lastError: 'network: history host down', consecutiveErrors: 2, cooldownMs: 10_000 }),
  ]);
  // vc50: cooldownMs is the LIVE remaining hold. These fixture gates were
  // attempted 100-300 ms after the epoch — their 10 s windows are ancient
  // history, so the honest number is 0 (the device bug was showing the
  // historic 10_000 forever next to cooling=false).
  expect(record).toMatchObject({ ok: true, lastAttemptAt: 300, lastSuccessAt: 200, lastError: 'network: history host down', consecutiveErrors: 2, cooldownMs: 0 });
});

it('an active failure reports the live remaining hold, ticking down', () => {
  const now = Date.now();
  const record = aggregateHealth('eastmoney', [
    gate({ ok: false, lastAttemptAt: now - 4_000, lastSuccessAt: null, lastError: 'rate-limited: 429', consecutiveErrors: 1, cooldownMs: 15_000 }),
  ]);
  expect(record.cooldownMs).toBeLessThanOrEqual(11_000); // 15k written 4 s ago -> ≤11 k now
  expect(record.cooldownMs).toBeGreaterThan(10_000);
  expect(record.cooling).toBe(true);
});

it('a provider whose every capability is failing is not responding', () => {
  const record = aggregateHealth('eastmoney', [gate({ ok: false, lastSuccessAt: 100, lastError: 'rate-limited: slow down', consecutiveErrors: 3, cooldownMs: 30_000 })]);
  expect(record.ok).toBe(false);
  expect(record.lastSuccessAt).toBe(100);
});

it('a capability that has not succeeded yet does not make the provider healthy', () => {
  expect(aggregateHealth('eastmoney', [gate({ ok: true, lastAttemptAt: 100, lastSuccessAt: null })]).ok).toBe(false);
});

it('a provider that was never called reports nothing', () => {
  expect(aggregateHealth('eastmoney', [])).toMatchObject({ ok: false, lastAttemptAt: null, lastSuccessAt: null, lastError: null, consecutiveErrors: 0, cooldownMs: 0 });
});

it('reports the most recent failure, not the first', () => {
  const record = aggregateHealth('eastmoney', [
    gate({ ok: false, lastAttemptAt: 100, lastSuccessAt: null, lastError: 'network: old' }),
    gate({ lastAttemptAt: 150, lastSuccessAt: 150 }),
    gate({ ok: false, lastAttemptAt: 400, lastSuccessAt: null, lastError: 'network: new' }),
  ]);
  expect(record.lastError).toBe('network: new');
  expect(record.ok).toBe(true);
});

it('quote success survives a history failure in the live registry', async () => {
  const instrument = resolveInstrument('equity:CN:600519')!;
  // Explicit synthetic protocol fixtures; this test makes no external requests.
  const quotes = await demo.getQuotes([instrument]);
  const history = await demo.getHistoricalBars(instrument, '1M', '1d');
  if (!quotes.ok || !history.ok) throw new Error('fixture unavailable');
  vi.spyOn(eastmoney, 'getQuotes').mockResolvedValue(ok(quotes.data.map((q) => ({ ...q, provider: 'eastmoney', tier: 'unverified' }))));
  vi.spyOn(eastmoney, 'getHistoricalBars').mockResolvedValue(err('network', 'fixture history-host socket outage'));
  vi.spyOn(tencent, 'getHistoricalBars').mockResolvedValue(ok({ ...history.data, meta: { ...history.data.meta, provider: 'tencent', tier: 'unverified' } }));
  try {
    await getBars(instrument.id, '1M', '1d', { await: true });
    await refreshQuotes([instrument.id]);
    const east = providerHealth().find((p) => p.provider === 'eastmoney')!;
    expect(east.ok).toBe(true);
    expect(east.lastSuccessAt).not.toBeNull();
    expect(east.lastError).toContain('history-host socket outage');
    expect(east.consecutiveErrors).toBe(1);
  } finally { vi.restoreAllMocks(); }
});

it('resetting a provider backoff reopens its gates and wakes the pipeline', async () => {
  // The tablet's real state: Eastmoney is refused and set a 240s cooldown.
  // "Retry now" must stop the waiting without erasing the history, and must
  // make the next round trip actually reach the vendor.
  const instrument = resolveInstrument('equity:CN:600519')!;
  const quotes = await demo.getQuotes([instrument]);
  if (!quotes.ok) throw new Error('fixture unavailable');
  vi.spyOn(eastmoney, 'getQuotes').mockResolvedValue(err('rate-limited', 'fixture throttle'));
  vi.spyOn(eastmoney, 'getHistoricalBars').mockResolvedValue(err('rate-limited', 'fixture throttle'));
  vi.spyOn(tencent, 'getQuotes').mockResolvedValue(ok(quotes.data.map((q) => ({ ...q, provider: 'tencent', tier: 'unverified' }))));
  try {
    await refreshQuotes([instrument.id]);
    const cooling = providerHealth().find((p) => p.provider === 'eastmoney')!;
    expect(cooling.cooldownMs).toBeGreaterThan(0);

    let woke = 0;
    const off = onQuotesRefreshed(() => { woke += 1; });
    const cleared = resetProviderBackoff('eastmoney');
    off();
    expect(woke).toBe(1);
    expect(cleared.gates).toBeGreaterThanOrEqual(1);

    const healed = providerHealth().find((p) => p.provider === 'eastmoney')!;
    expect(healed.cooldownMs).toBe(0);
    // The failure history stays on display; only the waiting stopped.
    expect(healed.consecutiveErrors).toBeGreaterThan(0);
    expect(healed.lastError).toContain('fixture throttle');

    // The rate-limit hold is gone: this round trip reaches the vendor.
    vi.mocked(eastmoney.getQuotes).mockResolvedValue(ok(quotes.data.map((q) => ({ ...q, provider: 'eastmoney', tier: 'delayed-15' }))));
    const res = await refreshQuotes([instrument.id]);
    expect(res.quotes.get(instrument.id)?.provider).toBe('eastmoney');
  } finally { vi.restoreAllMocks(); }
});

it('a transient network refusal cools down briefly; a rate-limit keeps the long ladder', async () => {
  // The tablet's ulist endpoint refused with empty replies while trends2
  // worked. A network failure must not harden into the five-minute lockout
  // that kept `unavailable` on screen after the vendor returned; a genuine
  // 429 keeps its long backoff.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-22T00:00:00Z'));
  const instrument = resolveInstrument('equity:CN:600519')!;
  vi.spyOn(eastmoney, 'getQuotes').mockRejectedValue(new Error('fixture: socket closed'));
  vi.spyOn(tencent, 'getQuotes').mockRejectedValue(new Error('fixture: socket closed'));
  vi.spyOn(ths, 'getQuotes').mockRejectedValue(new Error('fixture: socket closed'));
  vi.spyOn(yahoo, 'getQuotes').mockRejectedValue(new Error('fixture: socket closed'));
  try {
    await refreshQuotes([instrument.id]);
    // Step past each short network cooldown so the attempts really happen;
    // the ladder must stay small (15s, 30s, 45s — never the 5-minute hold).
    await vi.advanceTimersByTimeAsync(16_000);
    await refreshQuotes([instrument.id]);
    await vi.advanceTimersByTimeAsync(31_000);
    await refreshQuotes([instrument.id]);
    let east = providerHealth().find((p) => p.provider === 'eastmoney')!;
    expect(east.consecutiveErrors).toBe(3);
    expect(east.cooldownMs).toBeLessThanOrEqual(60_000);
    // A real rate-limit response still buys the long ladder.
    await vi.advanceTimersByTimeAsync(46_000);
    vi.mocked(eastmoney.getQuotes).mockResolvedValue(err('rate-limited', 'fixture: 429'));
    await refreshQuotes([instrument.id]);
    east = providerHealth().find((p) => p.provider === 'eastmoney')!;
    expect(east.cooldownMs).toBeGreaterThanOrEqual(30_000);
    expect(east.cooldownMs).toBeLessThanOrEqual(5 * 60_000);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

describe('provider notes stay true to the wired reality (device caught stale copy, 2026-12-22)', () => {
  it('the sina note lists TOPIX as wired and only names the genuinely rejected shapes', () => {
    const sina = providerHealth().find((r) => r.provider === 'sina');
    expect(sina).toBeDefined();
    expect(sina!.note).toMatch(/TOPIX/);
    expect(sina!.note).toMatch(/znb_TOPIX/);
    expect(sina!.note).not.toMatch(/rejected[^.]*znb_TPX.*TOPIX/); // TPX is no longer in the rejected set
    expect(sina!.note).toMatch(/znb_NIFTY/); // still honestly rejected
  });
});

describe('cooling truthfulness (device report 2026-12-22)', () => {
  it('a live hold on one capability is reported while the other still answers', () => {
    const now = Date.now();
    const record = aggregateHealth('eastmoney', [
      gate({ lastAttemptAt: now, lastSuccessAt: now }),
      gate({ ok: false, lastAttemptAt: now - 5_000, lastSuccessAt: null, lastError: 'network: history refused', consecutiveErrors: 6, cooldownMs: 60_000 }),
    ]);
    expect(record.ok).toBe(true); // quotes are alive — the union semantics stand
    expect(record.cooling).toBe(true); // but the frame must not read as fully healthy
  });
  it('an elapsed cooldown window stops claiming the provider is cooling', () => {
    const record = aggregateHealth('eastmoney', [
      gate({ ok: false, lastAttemptAt: Date.now() - 70_000, lastSuccessAt: Date.now() - 200_000, lastError: 'network: refused', consecutiveErrors: 6, cooldownMs: 60_000 }),
    ]);
    expect(record.cooling).toBe(false); // the 60s ladder expired; a retry is due
  });
});

it('one refusal moment storming several concurrent legs counts as ONE consecutive error', async () => {
  // The device's cold /api/overview showed `consecutiveErrors: 6` while the
  // vendor refused ONE network moment: overlapping quotes/sparkline/news legs
  // passed the gate check together and each escalated the ladder separately.
  try {
    const before = providerHealth().find((r) => r.provider === 'eastmoney')?.consecutiveErrors ?? 0;
    const spy = vi.spyOn(eastmoney, 'getQuotes').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return err('network', 'fixture: UND_ERR_SOCKET') as never;
    });
    vi.spyOn(tencent, 'getQuotes').mockResolvedValue(ok([]));
    vi.spyOn(yahoo, 'getQuotes').mockResolvedValue(ok([]));
    const ids = ['index:TW:^TWII', 'index:EU:^STOXX', 'index:IN:^BSESN'];
    await Promise.all(ids.map((id) => refreshQuotes([resolveInstrument(id)!.id])));
    expect(spy).toHaveBeenCalled();
    const after = providerHealth().find((r) => r.provider === 'eastmoney')!.consecutiveErrors;
    expect(after - before).toBe(1); // one refusal moment, one strike
    expect(after).toBeGreaterThan(0);
  } finally { vi.restoreAllMocks(); }
});
