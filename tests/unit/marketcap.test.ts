import { describe, expect, it, vi } from 'vitest';
vi.hoisted(() => {
  process.env.TOMTRADER_DB = ':memory:';
  process.env.TOMTRADER_DEMO = '0';
  process.env.TOMTRADER_PUBLIC_FEEDS = '1';
});
vi.mock('@/server/http', () => ({
  fetchJson: vi.fn(),
  raw: vi.fn(async () => ({ ok: false, error: { kind: 'network', message: 'fixture' } })),
  sleep: async () => undefined,
  clearHostPenalties: () => 0,
  hostHealthSnapshot: () => ({}),
  queueDepth: () => 0,
  noteSuccess: () => undefined,
  resetHostStatesForTests: () => undefined,
}));
import { fetchJson } from '@/server/http';
import { clearMemoryCache } from '@/server/cache';
import { enrichMarketCaps, storedMarketCap } from '@/server/service';

/**
 * The tablet's network answers the batch quote endpoint with empty replies
 * and the single-symbol endpoint with real data, and its US quotes mostly
 * come from Tencent (which carries no market cap at all). The cap therefore
 * needs its own fetch, its own table, and a read path the heatmap uses no
 * matter which provider supplied the price.
 */

describe('market cap feed (independent of the quote feed)', () => {
  it('fetches, caches and persists f116, and survives the memory cache emptying', async () => {
    let asks = 0;
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      if (!String(url).includes('stock/get')) return { ok: false, error: { kind: 'network', message: 'fixture: batch refused' } } as never;
      asks += 1;
      return { ok: true, data: { data: { f43: 340, f57: 'AAPL', f116: 4927572272560, f117: 4927572272560 } } } as never;
    });
    expect(storedMarketCap('equity:US:AAPL')).toBeNull();
    await enrichMarketCaps(['equity:US:AAPL']);
    expect(storedMarketCap('equity:US:AAPL')).toBe(4927572272560);
    // The value is durable: with the memory cache emptied it comes back from
    // the table, and tiles sized by it keep working after a restart.
    clearMemoryCache();
    expect(storedMarketCap('equity:US:AAPL')).toBe(4927572272560);
    expect(asks).toBe(1);
  });

  it('never asks for an index and skips a second run inside the five-minute window', async () => {
    let asks = 0;
    vi.mocked(fetchJson).mockImplementation(async (_url: unknown) => {
      asks += 1;
      return { ok: true, data: { data: { f116: 1e12 } } } as never;
    });
    await enrichMarketCaps(['index:US:^GSPC']);
    expect(asks).toBe(0); // the index is filtered before any request
    // The first test armed the five-minute gate; a second call is a no-op.
    await enrichMarketCaps(['equity:US:MSFT']);
    expect(asks).toBe(0);
    expect(storedMarketCap('equity:US:MSFT')).toBeNull();
  });

  it('stops the round at the first refused fetch instead of stacking errors', async () => {
    // Step past the five-minute run gate with fake time; the endpoint now
    // refuses outright. One attempt must end the round — looping a whole pool
    // into a wall of empty replies is what pushed Eastmoney's error counter to
    // 20 on the tablet while dragging the health panel down.
    vi.useFakeTimers();
    vi.advanceTimersByTime(6 * 60_000);
    let asks = 0;
    vi.mocked(fetchJson).mockImplementation(async (_url: unknown) => {
      asks += 1;
      return { ok: false, error: { kind: 'network', message: 'fixture: refused' } } as never;
    });
    await enrichMarketCaps(['equity:US:AAPL', 'equity:US:MSFT', 'equity:US:NVDA', 'equity:US:TSLA']);
    expect(asks).toBe(1);
    vi.useRealTimers();
  });

  it('sizes unknown tiles at the pool median, and keeps real caps untouched', async () => {
    const { applyMarketCapWeights } = await import('@/server/service');
    const cells = [
      { instrumentId: 'a', marketCap: 2e12, weight: 2e12, weightSource: 'market-cap' },
      { instrumentId: 'b', marketCap: 4e12, weight: 4e12, weightSource: 'market-cap' },
      { instrumentId: 'c', marketCap: null, weight: 1, weightSource: 'equal' },
      { instrumentId: 'd', marketCap: null, weight: 1, weightSource: 'equal' },
    ] as unknown as Parameters<typeof applyMarketCapWeights>[0];
    applyMarketCapWeights(cells);
    expect(cells[0].weight).toBe(2e12);
    expect(cells[1].weight).toBe(4e12);
    expect(cells[2].weight).toBe(4e12); // median of the known caps
    expect(cells[2].weightSource).toBe('equal'); // and never claims to be a value
    const allUnknown = [{ instrumentId: 'x', marketCap: null, weight: 5, weightSource: 'market-cap' }] as unknown as Parameters<typeof applyMarketCapWeights>[0];
    applyMarketCapWeights(allUnknown);
    expect(allUnknown[0].weight).toBe(1);
    expect(allUnknown[0].weightSource).toBe('equal');
  });
});
