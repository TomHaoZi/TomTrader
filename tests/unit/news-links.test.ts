import { describe, expect, it, vi } from 'vitest';
vi.hoisted(() => { process.env.TOMTRADER_PUBLIC_FEEDS = '1'; });
vi.mock('@/server/http', () => ({ fetchJson: vi.fn() }));
import { fetchJson } from '@/server/http';
import { getMarketWire } from '@/server/providers/news';

/**
 * The wire used to hand every item the portal front page when the feed
 * carried no `uniqueUrl` — thirty headlines, thirty misleading links. The
 * story code is the article address (`finance.eastmoney.com/a/<code>.html`,
 * verified live 2026-12-22: 200 and the page contains the item's own
 * headline); with neither, the item must arrive with no URL at all and the UI
 * expands the dispatch text in place.
 */

describe('Eastmoney wire links', () => {
  it('builds a real article URL from the story code, never the portal', async () => {
    vi.mocked(fetchJson).mockResolvedValue({
      ok: true,
      data: {
        data: {
          fastNewsList: [
            { code: '202612223960584566', title: 'A', summary: 'Body A', showTime: '2026-12-22 00:35:06' },
            { code: '202612223960584567', uniqueUrl: 'https://finance.eastmoney.com/', title: 'B', summary: 'B', showTime: '2026-12-22 00:30:00' },
            { uniqueUrl: 'http://finance.eastmoney.com/a/202612213959999999.html', title: 'C', summary: 'Body C', showTime: '2026-12-21 23:59:00' },
            { title: 'D', summary: 'Body D', showTime: '2026-12-21 23:58:00' },
          ],
        },
      },
    } as never);
    const res = await getMarketWire(30);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const [a, b, c, d] = res.data;
    expect(a.url).toBe('https://finance.eastmoney.com/a/202612223960584566.html');
    expect(a.summary).toBe('Body A');
    // A portal front page is rejected as a "direct" URL; the code wins.
    expect(b.url).toBe('https://finance.eastmoney.com/a/202612223960584567.html');
    // A summary identical to the title is not extra body text.
    expect(b.summary).toBeNull();
    expect(c.url).toBe('https://finance.eastmoney.com/a/202612213959999999.html');
    // No code, no direct URL: no link at all, and the body stays available.
    expect(d.url).toBeNull();
    expect(d.summary).toBe('Body D');
  });
});
