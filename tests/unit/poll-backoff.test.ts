import { describe, expect, it, vi } from 'vitest';
import { onWake, PollBackoff } from '@/lib/pollBackoff';

/**
 * The tablet's silent-429 audit (2026-12-22): while Eastmoney cools, the
 * client kept polling at base cadence. Hostile rounds escalate, one healthy
 * round or a manual retry snaps back, and a bad-parameter code never slows
 * the loop (polling harder is not the fix, but polling slower is not either).
 */
describe('PollBackoff', () => {
  it('doubles per hostile round, capped at 8x base', () => {
    const b = new PollBackoff(15_000);
    expect(b.delayMs).toBe(15_000);
    b.feedback(429);
    expect(b.delayMs).toBe(30_000);
    b.feedback(503);
    expect(b.delayMs).toBe(60_000);
    b.feedback(null); // offline
    expect(b.delayMs).toBe(120_000);
    for (let i = 0; i < 5; i++) b.feedback(429);
    expect(b.delayMs).toBe(120_000); // 8× cap, never runs away
  });

  it('a healthy 200 resets, and a retry reset is instant', () => {
    const b = new PollBackoff(15_000);
    b.feedback(429);
    b.feedback(429);
    expect(b.backedOff).toBe(true);
    b.feedback(200);
    expect(b.delayMs).toBe(15_000);
    b.feedback(429);
    b.reset();
    expect(b.delayMs).toBe(15_000);
  });

  it('client errors (400/404) do not slow the cadence', () => {
    const b = new PollBackoff(60_000);
    b.feedback(400);
    expect(b.delayMs).toBe(60_000);
    b.feedback(404);
    expect(b.delayMs).toBe(60_000);
    expect(b.backedOff).toBe(false);
  });
});

describe('onWake (backoff wake-up: online / visibility, merged and cancellable)', () => {
  class Emitter {
    handlers = new Map<string, Set<() => void>>();
    addEventListener(type: string, fn: () => void) { (this.handlers.get(type) ?? this.handlers.set(type, new Set()).get(type)!).add(fn); }
    removeEventListener(type: string, fn: () => void) { this.handlers.get(type)?.delete(fn); }
    emit(type: string) { for (const fn of this.handlers.get(type) ?? []) fn(); }
  }

  it('online fires ONE immediate round and repeated toggles merge', async () => {
    vi.useFakeTimers();
    const win = new Emitter();
    const doc = new Emitter() as Emitter & { hidden: boolean };
    doc.hidden = false;
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', doc);
    let wake = 0;
    const off = onWake(() => { wake += 1; }, 800);
    win.emit('online');
    win.emit('online');
    doc.emit('visibilitychange');
    expect(wake).toBe(0); // debounced, not immediate-stormy
    await vi.advanceTimersByTimeAsync(900);
    expect(wake).toBe(1); // one merged round for three toggles
    off();
    win.emit('online');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(wake).toBe(1); // torn down listeners do not revive the loop
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
});
