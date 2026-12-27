import { expect, test } from '@playwright/test';
import type { OverviewResponse, QuoteSnapshot } from '../../src/shared/api';
import { show, stubStream } from './helpers/overview-board';
import { overflowOf } from './helpers/tablet-audit';

/**
 * The status of an index row that has no value.
 *
 * One row used to print its status three times: the reason under the symbol,
 * the quality badge's "Unavailable", and the stamp line stamping
 * "Unavailable" where there was no time to stamp. One row, one status — and
 * dashes where the price and the change belong. The board renders the same
 * component in every viewport, so this runs in all three projects.
 */

test.describe('missing quote row', () => {
  let base: OverviewResponse;
  test.beforeEach(async ({ request }) => {
    base = await (await request.get('/api/overview?mode=stale')).json();
  });

  test('names the reason once, and shows dashes for the value', async ({ page }) => {
    const at = Date.now();
    const noQuote = (s: QuoteSnapshot): QuoteSnapshot => {
      if (s.instrument.id === 'index:US:^RUT') return { ...s, quote: null, issue: { provider: 'yahoo', reason: 'no-answer', message: 'No answer for this instrument from yahoo.', at } };
      if (s.instrument.id === 'index:US:^VIX') return { ...s, quote: null, issue: { provider: 'none', reason: 'no-provider', message: 'No enabled data source covers this instrument.', at } };
      if (s.instrument.id === 'index:US:^DJI') return { ...s, quote: null, issue: null };
      if (s.instrument.id === 'index:US:^IXIC') return { ...s, quote: null, issue: { provider: 'pipeline', reason: 'timeout', message: 'vendor did not answer inside the request budget', at } };
      return s;
    };
    await show(page, { ...base, groups: base.groups.map((g) => ({ ...g, snapshots: g.snapshots.map(noQuote) })) });

    const rut = page.locator('[data-index-card="index:US:^RUT"]');
    await expect(rut.getByText('No answer from Yahoo')).toBeVisible();
    await expect(rut.getByText('Unavailable')).toHaveCount(0);

    const vix = page.locator('[data-index-card="index:US:^VIX"]');
    await expect(vix.getByText('No data source covers this symbol')).toBeVisible();
    await expect(vix.getByText('Unavailable')).toHaveCount(0);

    // A row with no explanation at all — an older payload — still says the
    // state once through the badge, not twice.
    const dji = page.locator('[data-index-card="index:US:^DJI"]');
    await expect(dji.getByText('Unavailable')).toHaveCount(1);

    // A budget timeout names the timeout, not a source that was never asked.
    const ixic = page.locator('[data-index-card="index:US:^IXIC"]');
    await expect(ixic.getByText('The source did not answer in time')).toBeVisible();
    await expect(ixic.getByText('Unavailable')).toHaveCount(0);

    // The price and the change stay dashes on the rows that have no value.
    for (const row of [rut, vix, dji]) {
      await expect(row.locator('[data-price]')).toContainText('—');
    }
  });

  test('the compact watchlist card explains a missing quote', async ({ page, request }) => {
    // The compact view has no badge row, so a missing value was a lone dash
    // with no word about it. The card now carries the same one short sentence.
    const wl = await (await request.get('/api/watchlist')).json();
    const ids: string[] = wl.groups?.[0]?.instrumentIds ?? [];
    const id = ids[0];
    const covered = (wl.snapshots ?? []).some((s: { instrument?: { id?: string } }) => s.instrument?.id === id);
    test.skip(!id || !covered, 'the default watchlist has no snapshot to patch');
    const at = Date.now();
    // The live stream and the catch-up poll push real snapshots, which would
    // repaint the patched card back to a price within seconds; this test owns
    // the missing-quote state, so both feeds are silenced.
    await stubStream(page);
    await page.route((url) => url.pathname === '/api/quotes', (route) => route.fulfill({ json: { snapshots: [], generatedAt: Date.now() } }));
    await page.route('**/api/watchlist*', async (route) => {
      const res = await route.fetch();
      const json = await res.json().catch(() => null) as { snapshots?: QuoteSnapshot[] } | null;
      if (json && Array.isArray(json.snapshots)) {
        for (const s of json.snapshots) {
          if (s.instrument.id === id) {
            s.quote = null;
            s.issue = { provider: 'yahoo', reason: 'no-answer', message: 'No answer for this instrument from yahoo.', at };
          }
        }
      }
      await route.fulfill({ json: json ?? {} });
    });
    await page.goto('/watchlist');
    await page.getByRole('radio', { name: 'Compact' }).click();
    const card = page.locator(`main a[href="/stocks/${encodeURIComponent(id)}"]`);
    await expect(card.getByText('No answer from Yahoo')).toBeVisible({ timeout: 30_000 });
    await expect(card.getByText('Unavailable')).toHaveCount(0);
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
  });

  test('the detail page explains a missing quote the same way', async ({ page, request }) => {
    // Tapping the row the board just explained lands on a page that must not
    // regress to a bare "Unavailable". The watchlist and the catch-up poll
    // both prime the live store, so those feeds are emptied here: the patched
    // detail response must be what the header paints.
    const detail = await (await request.get('/api/detail?id=index:US%3A%5ERUT')).json();
    detail.snapshot.quote = null;
    detail.snapshot.issue = { provider: 'yahoo', reason: 'no-answer', message: 'No answer for this instrument from yahoo.', at: Date.now() };
    const watchlist = await (await request.get('/api/watchlist')).json();
    await stubStream(page);
    await page.route((url) => url.pathname === '/api/detail', (route) => route.fulfill({ json: detail }));
    await page.route((url) => url.pathname === '/api/watchlist', (route) => route.fulfill({ json: { ...watchlist, snapshots: [] } }));
    await page.route((url) => url.pathname === '/api/quotes', (route) => route.fulfill({ json: { snapshots: [], generatedAt: Date.now() } }));
    await page.goto('/stocks/index:US%3A%5ERUT');
    await expect(page.getByText('No answer from Yahoo')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-quality="unavailable"]')).toHaveCount(0);
    // The header's own status line: the reason, and nothing repeating it.
    // (Metric cells further down legitimately say "Unavailable" for values the
    // feeds do not carry; those are not this row's status.)
    await expect(page.getByTestId('detail-status').getByText('Unavailable')).toHaveCount(0);
  });
});

/**
 * vc39 (device audit): ^RUT printed 'Yahoo 暂无响应' under the price AND a
 * second, differently-worded history paragraph in the chart — one outage
 * dressed as two failures. The chart area now defers to the quote's single
 * reason sentence when there is no quote, and states the verified-source
 * fact alone when there is.
 */
test('a quoteless instrument with no bars shows one explanation, not two', async ({ page, request }) => {
  const detail = await (await request.get('/api/detail?id=index:US%3A%5ERUT')).json();
  detail.snapshot.quote = null;
  detail.snapshot.issue = { provider: 'yahoo', reason: 'no-answer', message: 'No answer for this instrument from yahoo.', at: Date.now() };
  await stubStream(page);
  await page.route((url) => url.pathname === '/api/detail', (route) => route.fulfill({ json: detail }));
  await page.route((url) => url.pathname === '/api/quotes', (route) => route.fulfill({ json: { snapshots: [], generatedAt: Date.now() } }));
  await page.route((url) => url.pathname === '/api/bars', (route) => route.fulfill({ json: { series: null, issue: 'unavailable', axisTimezone: 'America/New_York', axisOffsetMinutes: 0 } }));
  await page.goto('/stocks/index:US%3A%5ERUT');
  await expect(page.getByText('No answer from Yahoo')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Not a second failure')).toBeVisible();
  await expect(page.getByText('do not return history for this instrument')).toHaveCount(0);
  await expect(page.getByText('Live quotes are working')).toHaveCount(0);
});

test('a priced instrument without a verified history source gets exactly one sentence', async ({ page }) => {
  await stubStream(page);
  await page.route((url) => url.pathname === '/api/bars', (route) => route.fulfill({ json: { series: null, issue: 'unavailable', axisTimezone: 'Asia/Tokyo', axisOffsetMinutes: 0 } }));
  await page.goto('/stocks/index:JP%3A%5ETPX');
  await expect(page.getByText('Live quotes are working. No verified free history source', { exact: false }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Not a second failure')).toHaveCount(0);
  expect(await overflowOf(page)).toBeLessThanOrEqual(1);
});
