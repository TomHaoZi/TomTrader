import { describe, expect, it } from 'vitest';
import type { SourceHealth } from '@/shared/api';
import { refreshingSources, respondingSources } from '@/shared/api';

/**
 * The "sources responding" count on the home page. The payload below is the
 * shape `/api/overview` really sends: seven providers, most of them disabled
 * or never tried.
 */

function source(provider: string, lastSuccessAt: number | null): SourceHealth {
  return {
    provider,
    label: provider,
    ok: lastSuccessAt !== null,
    lastAttemptAt: lastSuccessAt,
    lastSuccessAt,
    lastError: null,
    consecutiveErrors: 0,
    cooldownMs: 0,
    tier: 'delayed-15',
    note: '',
  };
}

const SEVEN = ['yahoo', 'eastmoney', 'tencent', 'ths', 'hithink', 'finnhub', 'demo'].map((id) => source(id, null));

describe('respondingSources', () => {
  it('is zero when the process has not heard from anyone yet', () => {
    expect(respondingSources(SEVEN)).toBe(0);
    expect(respondingSources(null)).toBe(0);
    expect(respondingSources(undefined)).toBe(0);
  });

  it('counts the providers that have answered, not the ones that are enabled', () => {
    const now = Date.now();
    const sources = SEVEN.map((s) => (s.provider === 'eastmoney' || s.provider === 'tencent' ? { ...s, lastSuccessAt: now } : s));
    expect(respondingSources(sources)).toBe(2);
    expect(respondingSources(sources.map((s) => ({ ...s, lastSuccessAt: now })))).toBe(7);
  });

  it('ignores a timestamp that is not a real moment', () => {
    const zero = { ...SEVEN[0], lastSuccessAt: 0 };
    const text = { ...SEVEN[1], lastSuccessAt: 'yesterday' as unknown as number };
    expect(respondingSources([zero, text])).toBe(0);
  });
});

describe('refreshingSources', () => {
  it('counts the sources that have answered and can answer now', () => {
    const now = Date.now();
    const answered = SEVEN.map((s, i) => (i < 2 ? { ...s, ok: true, lastSuccessAt: now } : s));
    expect(refreshingSources(answered)).toBe(2);
  });

  it('a source in the vendor cooldown has answered but is not refreshing', () => {
    // The tablet's real state: Eastmoney succeeded before, is refused now,
    // and sits in a five-minute cooldown. Counting it as responding is fine;
    // promising a background refresh through it is not.
    const now = Date.now();
    const cooling = SEVEN.map((s, i) => (i < 2 ? { ...s, ok: true, lastSuccessAt: now, consecutiveErrors: 5, cooldownMs: 300_000, lastError: 'network: fetch failed' } : s));
    expect(respondingSources(cooling)).toBe(2);
    expect(refreshingSources(cooling)).toBe(0);
  });

  it('is empty with nothing to count', () => {
    expect(refreshingSources(null)).toBe(0);
    expect(refreshingSources(undefined)).toBe(0);
    expect(refreshingSources(SEVEN)).toBe(0);
  });
});
