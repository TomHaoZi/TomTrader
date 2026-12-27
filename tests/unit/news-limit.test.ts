import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.hoisted(() => { process.env.TOMTRADER_PUBLIC_FEEDS = '1'; });
vi.mock('@/server/http', () => ({ fetchJson: vi.fn() }));
import { fetchJson } from '@/server/http';
import { clearMemoryCache } from '@/server/cache';
import { getNews } from '@/server/service';

/**
 * The device asked `GET /api/news?limit=5` and got 30 items (2026-12-22):
 * the cached path returned the whole stored pool and the fresh path sliced
 * to the caller's limit BEFORE caching, which would then starve wider
 * requests. The cache now holds a pool, and every return — fresh or served —
 * honours the requested limit.
 */

function wire(count: number) {
  return {
    ok: true,
    data: {
      data: {
        fastNewsList: Array.from({ length: count }, (_, i) => ({
          code: `2026122239605845${String(i).padStart(2, '0')}`,
          title: `Headline ${i}`,
          summary: '',
          showTime: `2026-12-22 00:${String(i % 60).padStart(2, '0')}:00`,
        })),
      },
    },
  };
}

describe('getNews limit contract', () => {
  beforeEach(() => clearMemoryCache());

  it('honours the limit on the cached answer, not just the fresh one', async () => {
    vi.mocked(fetchJson).mockImplementation((async () => wire(24)) as never);
    const wide = await getNews(null, 30);
    expect(wide.items.length).toBe(24);
    const narrow = await getNews(null, 5); // served from the cache this time
    expect(narrow.items.length).toBe(5);
    expect(narrow.items.map((n) => n.title)).toEqual(wide.items.slice(0, 5).map((n) => n.title));
  });

  it('a small first request does not starve a later wide one', async () => {
    vi.mocked(fetchJson).mockImplementation(async () => wire(24) as never);
    const small = await getNews(null, 3);
    expect(small.items.length).toBe(3);
    const wide = await getNews(null, 20);
    expect(wide.items.length).toBe(20);
  });

  it('sanitises junk limits instead of answering nothing or everything', async () => {
    vi.mocked(fetchJson).mockImplementation(async () => wire(24) as never);
    expect((await getNews(null, Number.NaN)).items.length).toBe(24); // junk limit falls back to the default width
    const capped = await getNews(null, 5_000);
    expect(capped.items.length).toBeLessThanOrEqual(48);
  });
});
