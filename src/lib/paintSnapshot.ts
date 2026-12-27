import type { QuoteSnapshot } from '@/shared/api';

/**
 * Merge a live snapshot over a board row while keeping object identity stable
 * for rows whose live data did not change, so a memoised row skips them.
 * Keyed by the immutable live snapshot.
 */
const paintedCache = new WeakMap<QuoteSnapshot, { baseSparkline: QuoteSnapshot['sparkline']; painted: QuoteSnapshot }>();

export function paintSnapshot(base: QuoteSnapshot, live: QuoteSnapshot | undefined): QuoteSnapshot {
  if (!live) return base;
  // The stream is not always ahead of the response: a frame that was already
  // in flight can carry an older print than the board was painted with.
  // Painting it would put saved data under a row the response had just
  // refreshed, and bring back the warning that response had cleared.
  if (base.quote && live.quote && live.quote.receivedAt < base.quote.receivedAt) return base;
  if (base.quote && !live.quote) return base;
  const hit = paintedCache.get(live);
  if (hit && hit.baseSparkline === base.sparkline) return hit.painted;
  const painted = { ...live, sparkline: base.sparkline };
  paintedCache.set(live, { baseSparkline: base.sparkline, painted });
  return painted;
}
