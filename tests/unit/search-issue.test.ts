import { describe, expect, it, vi } from 'vitest';
vi.hoisted(() => { process.env.TOMTRADER_DB = ':memory:'; });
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
import { composeReason } from '@/server/service';

/**
 * The device's search payload (2026-12-22) carried the doubled prefix
 * `rate-limited: rate-limited: Yahoo feed throttled; retrying in 1746s`:
 * the throttle note already stores `reason: message`, and the display layer
 * prepended the reason again. One prefix, never two — whatever composes an
 * issue from reason + message must defer to a message that already carries it.
 */
describe('issue prefix composition', () => {
  it('does not stack a reason onto a message that already starts with one', () => {
    expect(composeReason('rate-limited', 'rate-limited: Yahoo feed throttled; retrying in 1746s'))
      .toBe('rate-limited: Yahoo feed throttled; retrying in 1746s');
    expect(composeReason('network', 'HTTP 500')).toBe('network: HTTP 500');
    expect(composeReason('rate-limited', 'cooling down 3s after network: refused'))
      .toBe('rate-limited: cooling down 3s after network: refused'); // inner mention is not a leading prefix
  });
});
