import { expect, test } from '@playwright/test';
import { overflowOf } from './helpers/tablet-audit';

/**
 * What the tablet sees when a feed cannot answer, and what it must never see.
 *
 *  - an empty minute range offers the nearest range that has history — one
 *    tap to a real chart instead of a blank canvas;
 *  - a headline with a real story URL links there; one with no URL expands its
 *    dispatch in place and never claims to be "Read original";
 *  - the heatmap states its equal-area fallback plainly.
 * All three run in the phone, tablet and desktop projects.
 */

test.describe('data gaps', () => {
  test('an empty minute range offers the nearest range with history', async ({ page }) => {
    await page.route((url) => url.pathname === '/api/bars', async (route) => {
      const range = new URL(route.request().url()).searchParams.get('range');
      if (range === '1D' || range === '5D') {
        await route.fulfill({ json: { series: null, issue: 'unavailable', availableRange: '1M', axisTimezone: 'America/New_York', axisOffsetMinutes: 300 } });
        return;
      }
      await route.continue();
    });
    await page.goto('/stocks/equity%3AUS%3AAAPL');
    await page.getByRole('button', { name: '1D', exact: true }).click();
    await expect(page.getByText(/No historical series available/i)).toBeVisible({ timeout: 30_000 });

    const swap = page.getByRole('button', { name: 'View 1M instead' });
    await expect(swap).toBeVisible();
    await swap.click();
    await expect(page.getByRole('button', { name: '1M', exact: true })).toHaveAttribute('aria-current', 'true');
    // The chart library owns several panes; the real chart is the tall one.
    await expect(page.locator('.chart-host canvas').first()).toBeVisible({ timeout: 30_000 });

    // 5D behaves the same way — the US five-day shape is genuinely absent, so
    // the offer, not a dead canvas, is the answer.
    await page.getByRole('button', { name: '5D', exact: true }).click();
    await expect(page.getByRole('button', { name: 'View 1M instead' })).toBeVisible({ timeout: 30_000 });
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
  });

  test('an empty range without an offer keeps only the retry', async ({ page }) => {
    await page.route((url) => url.pathname === '/api/bars', async (route) => {
      const range = new URL(route.request().url()).searchParams.get('range');
      if (range === '1D' || range === '5D') {
        await route.fulfill({ json: { series: null, issue: 'unavailable', availableRange: null, axisTimezone: 'America/New_York', axisOffsetMinutes: 300 } });
        return;
      }
      await route.continue();
    });
    await page.goto('/stocks/equity%3AUS%3AAAPL');
    await page.getByRole('button', { name: '1D', exact: true }).click();
    await expect(page.getByText(/No historical series available/i)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'View 1M instead' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
  });

  test('the Chinese UI prints the Chinese next-event word, never the English one', async ({ page, request }) => {
    // StateBadge carries the server's bilingual pair now; zh mode must show
    // 今日/明日/中文 OTC phrases (device acceptance 2026-12-22 flagged raw
    // English leaking as the risk this closes).
    const detail = await (await request.get('/api/detail?id=index:US%3A%5ERUT')).json();
    detail.snapshot.status = { ...detail.snapshot.status, state: 'closed', nextEventLabel: 'tomorrow', nextEventLabelZh: '明日' };
    await page.addInitScript(() => localStorage.setItem('tomtrader.prefs.v1', JSON.stringify({ state: { locale: 'zh', theme: 'light' }, version: 0 })));
    await page.route((url) => url.pathname === '/api/detail', (route) => route.fulfill({ json: detail }));
    await page.goto('/stocks/index%3AUS%3A%5ERUT');
    await expect(page.locator('[data-next-event="tomorrow"]')).toContainText('明日', { timeout: 30_000 });
    await expect(page.getByText('tomorrow')).toHaveCount(0);
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
  });

  test('a five-day chart served with real daily bars labels its granularity', async ({ page }) => {
    // The rescue path (server) answers 5D with five honest daily bars once no
    // minute chain works — five points on a "5D" tab must not look like a bug.
    const day = (n: number) => Date.UTC(2026, 11, 15 + n) / 1000;
    await page.route((url) => url.pathname === '/api/bars', async (route) => {
      const range = new URL(route.request().url()).searchParams.get('range');
      if (range === '5D') {
        await route.fulfill({ json: {
          series: { instrumentId: 'equity:US:AAPL', range: '5D', interval: '1d', adjusted: false, adjustment: 'raw',
            bars: [1, 2, 3].map((n) => ({ time: day(n), open: 280 + n, high: 282 + n, low: 279 + n, close: 281 + n, volume: 1000 * n })),
            meta: { provider: 'tencent', tier: 'unverified', currency: 'USD', exchangeTimezone: 'America/New_York', receivedAt: Date.now(), lastBarAt: day(3) } },
          issue: null, availableRange: null, axisTimezone: 'America/New_York', axisOffsetMinutes: 300,
        } });
        return;
      }
      await route.fulfill({ json: { series: null, issue: 'unavailable', availableRange: null, axisTimezone: 'America/New_York', axisOffsetMinutes: 300 } });
    });
    await page.goto('/stocks/equity%3AUS%3AAAPL');
    await page.getByRole('button', { name: '5D', exact: true }).click();
    await expect(page.getByText('Daily bars')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.chart-host canvas').first()).toBeVisible();
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
  });

  test('wire stories link to the article, or expand in place — never to the portal', async ({ page }) => {
    const at = Date.parse('2026-12-21T16:35:06Z');
    const items = [
      { id: 'em:202612223960584566', title: 'Citi strategist raises tech to overweight', publisher: 'Eastmoney 7×24 wire', publishedAt: at, url: 'https://finance.eastmoney.com/a/202612223960584566.html', summary: null, symbols: ['AAPL'], category: 'wire', thumbnail: null, provider: 'eastmoney' },
      { id: 'em:no-page', title: 'A dispatch with no story page', publisher: 'Eastmoney 7×24 wire', publishedAt: at, url: null, summary: 'The whole dispatch body, expanded in place because there is no honest deep link.', symbols: [], category: 'wire', thumbnail: null, provider: 'eastmoney' },
    ];
    await page.route((url) => url.pathname === '/api/news', (route) => route.fulfill({ json: { items, issue: null } }));
    await page.goto('/news');

    const linked = page.locator('[data-news-item="em:202612223960584566"]');
    await expect(linked.locator('a')).toHaveAttribute('href', 'https://finance.eastmoney.com/a/202612223960584566.html');
    await expect(linked.getByText('Read original')).toBeVisible();

    const plain = page.locator('[data-news-item="em:no-page"]');
    await expect(plain.locator('a')).toHaveCount(0);
    await expect(plain.getByText('Read original')).toHaveCount(0);
    const toggle = plain.getByRole('button', { name: 'Full text' });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(plain.getByText('The whole dispatch body, expanded in place')).toBeVisible();
    await plain.getByRole('button', { name: 'Less' }).click();
    await expect(plain.getByText('The whole dispatch body, expanded in place')).toHaveCount(0);

    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
  });

  test('a pool with some caps sizes known ones and names the median fallback', async ({ page }) => {
    // The tablet's steady state while the cap feed warms up: real caps on the
    // tiles that have them, the unknown ones sharing the pool median — and a
    // note that says exactly that instead of "equal-area".
    const cells = [
      { instrumentId: 'equity:US:AAPL', name: 'Apple', nameZh: null, market: 'US', sector: 'Tech', changePercent: 1.5, last: 340, marketCap: 4.9e12, weight: 4.9e12, weightSource: 'market-cap', quality: 'delayed' },
      { instrumentId: 'equity:US:MSFT', name: 'Microsoft', nameZh: null, market: 'US', sector: 'Tech', changePercent: -0.8, last: 420, marketCap: null, weight: 1.2e12, weightSource: 'equal', quality: 'delayed' },
    ];
    await page.route((url) => url.pathname === '/api/heatmap', (route) =>
      route.fulfill({
        json: {
          pool: 'US',
          period: 'intraday',
          cells,
          coverage: { requested: 2, withData: 2, note: 'Fallback tiles: 1 of 2 instruments lack market cap and are sized at the pool median. Coverage 2/2.' },
          generatedAt: Date.now(),
        },
      }),
    );
    await page.goto('/heatmap');
    await expect(page.getByText(/Fallback tiles: 1 of 2 .* pool median/)).toBeVisible({ timeout: 30_000 });
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
  });

  test('clock lanes draw the auction and after-hours ribbons', async ({ page }) => {
    // A known trading day: closed weekends legitimately have no ribbons.
    await page.clock.setFixedTime(new Date('2026-12-22T03:00:00Z'));
    await page.goto('/');
    // Ribbons appear on extended-hours lanes whenever the window falls inside
    // the READER's displayed day (a New York pre at 01:00 UTC belongs to
    // yesterday's lane — correctly off-canvas), so assert the mechanism, not
    // one timezone's clock position: XNYS or HKEX must show at least one.
    await expect(page.locator('[data-clock-lane="XNYS"] [data-clock-extended], [data-clock-lane="HKEX"] [data-clock-extended]').first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/Dashed band|虚线带/)).toBeVisible();
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
  });

  test('a pool that has not answered yet says so plainly, not silently empty', async ({ page }) => {
    await page.route((url) => url.pathname === '/api/heatmap', async (route) => {
      await route.fulfill({ json: {
        pool: 'EU', period: 'intraday', cells: [],
        coverage: { requested: 8, withData: 0, note: 'No provider answered for this pool yet; the board refills on the next poll.', noteZh: '该板块暂无数据源应答；下一次轮询会自动补齐。' },
        generatedAt: Date.now(),
      } });
    });
    await page.goto('/heatmap');
    await expect(page.getByText(/No provider answered for this pool yet/i)).toBeVisible({ timeout: 30_000 });
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
  });

  test('the heatmap states its equal-area fallback plainly', async ({ page }) => {
    const cells = [
      { instrumentId: 'equity:US:AAPL', name: 'Apple', nameZh: null, market: 'US', sector: 'Tech', changePercent: 1.5, last: 340, marketCap: null, weight: 1, weightSource: 'equal', quality: 'delayed' },
      { instrumentId: 'equity:US:MSFT', name: 'Microsoft', nameZh: null, market: 'US', sector: 'Tech', changePercent: -0.8, last: 420, marketCap: null, weight: 1, weightSource: 'equal', quality: 'delayed' },
    ];
    await page.route((url) => url.pathname === '/api/heatmap', (route) =>
      route.fulfill({
        json: {
          pool: 'US',
          period: 'intraday',
          cells,
          coverage: { requested: 2, withData: 2, note: 'Equal-area tiles: 2 of 2 instruments lack market cap. Coverage 2/2.' },
          generatedAt: Date.now(),
        },
      }),
    );
    await page.goto('/heatmap');
    await expect(page.getByText(/Equal-area tiles: 2 of 2/)).toBeVisible({ timeout: 30_000 });
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
  });

  test('the detail footer states the venue zone, not the reader clock', async ({ page }) => {
    // The tablet showed "Exchange timezone: Asia/Shanghai" on New York
    // listings: the line was rendering the display zone, not the venue's own.
    await page.goto('/stocks/equity%3AUS%3AAAPL');
    const line = page.getByText(/Venue time zone/);
    await expect(line).toContainText('America/New_York');
    await expect(line).not.toContainText('Asia/Shanghai');
    await page.goto('/stocks/index%3AUS%3A%5EGSPC');
    await expect(page.getByText(/Venue time zone/)).toContainText('America/New_York');
  });

  test('wrong-parameter and unknown-pool API calls answer with real status codes, not 200', async ({ request }) => {
    // The device caught /api/detail?symbol=AAPL answering a 404-shaped body
    // with HTTP 200 (2026-12-22): `guarded` ignored the route's `httpStatus`
    // marker. Codes are part of the contract — error-monitoring stacks read
    // them, and a 200-with-error breaks every generic client in between.
    const wrongParam = await request.get('/api/detail?symbol=AAPL');
    expect(wrongParam.status()).toBe(404);
    expect((await wrongParam.json()).error).toBe('unknown-instrument');

    const unknownPool = await request.get('/api/heatmap?pool=JP');
    expect(unknownPool.status()).toBe(400);
    expect((await unknownPool.json()).error).toContain('unknown pool');

    // The clock contract now carries the extended windows server-side too —
    // headless consumers get the same data the ribbons draw (vc33 unification).
    const clock = await request.get('/api/clock');
    expect(clock.status()).toBe(200);
    const { rows } = await clock.json();
    expect(Array.isArray(rows)).toBe(true);
    expect(Array.isArray(rows[0].extendedToday)).toBe(true);
    if (rows[0].timeline.length) expect('lateOpen' in rows[0].timeline[0]).toBe(true);
    // One authoritative venue set for both endpoints (device audit: 13 vs 17).
    const overview = await request.get('/api/overview');
    const ov = await overview.json();
    expect(ov.clock.length).toBe(rows.length);
    expect(ov.clock.map((r: { exchange: string }) => r.exchange).join()).toBe(rows.map((r: { exchange: string }) => r.exchange).join());

    const good = await request.get('/api/detail?id=equity%3AUS%3AAAPL');
    expect(good.status()).toBe(200);
    expect((await good.json()).instrument).toBeTruthy();

    // `pool=JP` on movers silently returned the US board (device, 2026-12-22)
    // — same refusal contract as the heatmap now.
    const movers = await request.get('/api/movers?pool=JP');
    expect(movers.status()).toBe(400);
    expect((await movers.json()).error).toContain('unknown pool');

    // EU was three tiles deep on the tablet (2026-12-22): the pool only held
    // names whose feeds were proven. Six live-verified LSE large caps joined
    // via the Tencent quote host, and movers now states its own sample size.
    const euHeat = await request.get('/api/heatmap?pool=EU');
    expect(euHeat.status()).toBe(200);
    const eu = await euHeat.json();
    expect(eu.coverage.requested).toBe(14);
    expect(eu.cells.length).toBe(eu.coverage.withData);

    const euMovers = await request.get('/api/movers?pool=EU');
    expect(euMovers.status()).toBe(200);
    const eum = await euMovers.json();
    expect(eum.coverage.requested).toBe(14);
    expect(eum.coverage.withData).toBeGreaterThanOrEqual(8);
    expect(eum.gainers.length).toBeGreaterThan(3);
    if (eum.coverage.withData < eum.coverage.requested) {
      expect(eum.coverage.note).toContain('Small sample');
      expect(eum.coverage.noteZh).toContain('样本较小');
    }

    const badRange = await request.get('/api/bars?id=equity%3AUS%3AAAPL&range=2W');
    expect(badRange.status()).toBe(400);
    expect(badRange.headers()['content-type']?.includes('json')).toBeTruthy();
  });

  test('a small-sample movers board says so above the lists', async ({ page }) => {
    await page.route((u) => u.pathname === '/api/movers', (route) => route.fulfill({ json: {
      coverage: { requested: 14, withData: 3, note: 'Small sample: 3 of 14 names priced — the three lists may overlap.', noteZh: '样本较小：14 只中 3 只在线，三个榜单可能重叠。' },
      gainers: [], losers: [], mostActive: [], generatedAt: Date.now(),
    } }));
    await page.goto('/explore');
    await expect(page.locator('[data-movers-coverage]')).toContainText('Small sample', { timeout: 30_000 });
  });

  test('the markets board localizes a 503 into a retriable error card', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('tomtrader.prefs.v1', JSON.stringify({ state: { locale: 'zh', theme: 'light' }, version: 0 })));
    await page.route((url) => url.pathname === '/api/markets', (route) => route.fulfill({ status: 503, json: { error: 'restoring', label: 'markets', retryable: true } }));
    await page.goto('/markets');
    await expect(page.getByText('服务暂不可用，请稍后重试。')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('button', { name: /重试|Retry/i })).toBeVisible();
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
  });

  test('a rejected heatmap request shows a localized error card, not a blank board', async ({ page }) => {
    // 400 used to surface the raw English wire string as the whole error, or
    // nothing at all; zh mode must read 请求参数有误 with the detail beneath.
    await page.addInitScript(() => localStorage.setItem('tomtrader.prefs.v1', JSON.stringify({ state: { locale: 'zh', theme: 'light' }, version: 0 })));
    await page.route((url) => url.pathname === '/api/heatmap', (route) => route.fulfill({ status: 400, json: { error: "unknown pool 'JP' — known pools: US, CN, HK, APAC, EU, INDICES" } }));
    await page.goto('/heatmap');
    await expect(page.getByText('请求参数有误')).toBeVisible({ timeout: 30_000 });
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
  });

});
