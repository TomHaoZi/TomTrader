import { describe, expect, it } from 'vitest';
import { paintSnapshot } from '@/lib/paintSnapshot';
import type { QuoteSnapshot } from '@/shared/api';

/**
 * Painting the live stream over the board.
 *
 * The stream is not always ahead of the response: a frame that was already in
 * flight can carry an older print than the board was painted with. The
 * regression this guards is a row the response had just refreshed being put
 * back to saved data, and the page-level "showing saved snapshots" warning
 * coming back with it.
 */

function snap(quote: { receivedAt: number; quality: string; last: number } | null, sparkline: number[] | null = [1, 2, 3]): QuoteSnapshot {
  return {
    instrument: { id: 'index:US:^GSPC', displaySymbol: '^GSPC' },
    quote: quote ? { instrumentId: 'index:US:^GSPC', ...quote } : null,
    status: { state: 'open' },
    sparkline,
  } as unknown as QuoteSnapshot;
}

describe('paintSnapshot', () => {
  it('paints a live snapshot that is at least as new as the row', () => {
    const base = snap({ receivedAt: 1_000, quality: 'cached', last: 100 });
    const live = snap({ receivedAt: 2_000, quality: 'delayed', last: 101 });
    const painted = paintSnapshot(base, live);
    expect(painted.quote?.last).toBe(101);
    expect(painted.quote?.quality).toBe('delayed');
    // The response owns the sparkline; the stream does not carry one.
    expect(painted.sparkline).toBe(base.sparkline);
  });

  it('keeps the row when the frame is older than the response', () => {
    const base = snap({ receivedAt: 2_000, quality: 'delayed', last: 101 });
    const live = snap({ receivedAt: 1_000, quality: 'cached', last: 100 });
    expect(paintSnapshot(base, live)).toBe(base);
  });

  it('keeps a priced row when the frame has no quote at all', () => {
    const base = snap({ receivedAt: 2_000, quality: 'delayed', last: 101 });
    expect(paintSnapshot(base, snap(null))).toBe(base);
  });

  it('takes a frame that prices a row the response could not', () => {
    const base = snap(null);
    const live = snap({ receivedAt: 1_000, quality: 'delayed', last: 101 });
    expect(paintSnapshot(base, live).quote?.last).toBe(101);
  });

  it('carries an issue that travels with a priced row', () => {
    // The mixed snapshot the tablet shows: a stale quote and Yahoo's note.
    const base = snap({ receivedAt: 1_000, quality: 'cached', last: 100 });
    const live = { ...snap({ receivedAt: 2_000, quality: 'stale', last: 101 }), issue: { provider: 'yahoo', reason: 'rate-limited', message: 'slow down', at: 2_000 } };
    const painted = paintSnapshot(base, live);
    expect(painted.quote?.quality).toBe('stale');
    expect(painted.issue?.reason).toBe('rate-limited');
  });

  it('returns the row untouched when there is no frame for it', () => {
    const base = snap({ receivedAt: 1_000, quality: 'cached', last: 100 });
    expect(paintSnapshot(base, undefined)).toBe(base);
  });

  it('keeps one painted object per live snapshot, so memoised rows skip', () => {
    const base = snap({ receivedAt: 1_000, quality: 'cached', last: 100 }, [4, 5, 6]);
    const live = snap({ receivedAt: 2_000, quality: 'delayed', last: 101 });
    const first = paintSnapshot(base, live);
    expect(paintSnapshot(base, live)).toBe(first);
    // A different sparkline is a different row, so it gets its own object.
    const other = paintSnapshot(snap({ receivedAt: 1_000, quality: 'cached', last: 100 }, [7, 8]), live);
    expect(other).not.toBe(first);
    expect(other.sparkline).toEqual([7, 8]);
  });
});
