import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.TOMTRADER_DB = ':memory:';
  process.env.TOMTRADER_DEMO = '1';
});

// The hub is a process singleton; the test only exercises connection
// bookkeeping, so the vendor-facing service is replaced wholesale.
vi.mock('@/server/service', () => ({
  getSnapshots: vi.fn(async () => []),
  onQuotesRefreshed: vi.fn(() => () => undefined),
  evaluateAlert: vi.fn(() => ({ fired: false, detail: null, price: null })),
  crossesThreshold: vi.fn(() => false),
  marketStatusFor: vi.fn(() => ({ state: 'closed', reason: 'weekend', isHalfDay: false, nextOpenAt: null })),
  resolveInstrument: vi.fn(() => null),
  providerHealth: vi.fn(() => []),
}));

async function loadHub() {
  vi.resetModules();
  delete (globalThis as { __ttHub?: unknown }).__ttHub;
  return import('@/server/realtime');
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.clearAllMocks(); });

describe('realtime hub connection lifecycle', () => {
  it('applies a subscription that arrived before its stream attached', async () => {
    const { attach, detach, hubState, subscribe } = await loadHub();
    // On a cold start over a slow link the subscription POST can beat the
    // EventSource; dropping it would leave the page with no quotes at all.
    expect(subscribe('early', ['equity:US:AAPL'])).toEqual({ added: [], total: 0 });
    const attached = attach('early', () => true, () => undefined);
    expect([...attached.subscribed]).toEqual(['equity:US:AAPL']);
    expect(hubState().subscribed).toBe(1);
    detach('early');
    expect(hubState().clients).toBe(0);
  });

  it('keeps the replacement connection when a replaced stream aborts late', async () => {
    const { attach, detach, hubState } = await loadHub();
    const oldSend = vi.fn();
    attach('tab', oldSend, () => undefined);
    const newSend = vi.fn();
    attach('tab', newSend, () => undefined);
    detach('tab', oldSend);
    expect(hubState().clients).toBe(1);
    detach('tab', newSend);
    expect(hubState().clients).toBe(0);
  });

  it('reaps a reader that vanished without an abort and keeps a healthy one', async () => {
    const { attach, detach, hubState } = await loadHub();
    const closed = vi.fn();
    attach('ghost', () => false, closed);
    attach('alive', () => true, () => undefined);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(hubState().clients).toBe(2);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(hubState().clients).toBe(1);
    expect(closed).toHaveBeenCalledTimes(1);
    detach('alive');
    expect(hubState().clients).toBe(0);
  });

  it('tells a client when provider health changes behind the first paint', async () => {
    // The first paint answers from cache, before any vendor has been asked, so
    // the page's "sources responding" count starts at zero. A tick that finds a
    // provider has answered since must say so without waiting for a reload.
    const { attach, detach, subscribe } = await loadHub();
    const { providerHealth } = await import('@/server/service');
    const frames: { type: string; state?: { sources?: { provider: string }[] } }[] = [];
    attach('tab', (frame) => { frames.push(frame); return true; }, () => undefined);
    subscribe('tab', ['equity:US:AAPL']);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(frames.some((frame) => frame.type === 'state')).toBe(false);

    vi.mocked(providerHealth).mockReturnValue([
      { provider: 'yahoo', label: 'Yahoo', ok: true, lastAttemptAt: 1, lastSuccessAt: 1, lastError: null, consecutiveErrors: 0, cooldownMs: 0, cooling: false, tier: 'unverified', note: '' },
    ]);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    const state = frames.filter((frame) => frame.type === 'state').at(-1);
    expect(state?.state?.sources?.map((s) => s.provider)).toEqual(['yahoo']);
    detach('tab');
  });
});
