import { expect, it } from 'vitest';
import type { DataQuality, MarketState } from '@/server/types';
import type { QuoteSnapshot } from '@/shared/api';
import { isServedFromCache } from '@/shared/api';

/**
 * The page-level "showing saved data" warning. `cached` is also the honest
 * label for a venue whose session has finished, so the rule has to look at the
 * whole board, not at any single row.
 */

type Row = Pick<QuoteSnapshot, 'quote' | 'status'>;

function row(quality: DataQuality | null, state: MarketState = 'open'): Row {
  return { quote: quality ? { quality } : null, status: { state } } as unknown as Row;
}

it('a live quote anywhere on the board clears the warning', () => {
  // The regression: one closed venue's `cached` row flagged the whole page.
  expect(isServedFromCache([row('cached', 'closed'), row('delayed', 'open'), row('cached', 'closed')])).toBe(false);
});

it('warns when a venue is trading and nothing on the board is fresh', () => {
  expect(isServedFromCache([row('cached', 'open'), row('stale', 'closed')])).toBe(true);
  expect(isServedFromCache([row('stale', 'open'), row('cached', 'open')])).toBe(true);
});

it('stays quiet when every venue is shut, because there is nothing to refresh', () => {
  expect(isServedFromCache([row('cached', 'closed'), row('cached', 'weekend'), row('cached', 'holiday')])).toBe(false);
});

it('ignores rows without a quote', () => {
  expect(isServedFromCache([row(null, 'open'), row('cached', 'open')])).toBe(true);
  expect(isServedFromCache([row(null, 'open'), row(null, 'closed')])).toBe(false);
});

it('a quote with an upstream issue is still a quote', () => {
  // The tablet's everyday mixed state: the working source's stale print that
  // carries Yahoo's rate-limit note. The issue explains the age; it must not
  // make the row count as missing, either way round.
  const mixed = { quote: { quality: 'stale' }, status: { state: 'open' }, issue: { provider: 'yahoo', reason: 'rate-limited', message: 'slow down', at: 1 } } as unknown as Row;
  expect(isServedFromCache([mixed, row('cached', 'closed')])).toBe(true);
  expect(isServedFromCache([mixed, row('delayed', 'open')])).toBe(false);
});

it('never warns for a value a source delivered', () => {
  for (const quality of ['realtime', 'delayed', 'end-of-day', 'demo'] as const) {
    expect(isServedFromCache([row(quality, 'open'), row('cached', 'closed')])).toBe(false);
  }
});
