import { expect, test } from '@playwright/test';
import type { OverviewResponse, QuoteSnapshot } from '../../src/shared/api';
import { answered, cooling, deliver, paint, show, silent, stateFrame } from './helpers/overview-board';

/**
 * The overview's two status lines.
 *
 * The board spans venues that are trading and venues that are shut, and a shut
 * venue's last print is honestly `cached` — so "any cached row" warned about
 * saved data on every load. Separately, a failing history call used to zero the
 * "sources responding" count while live prices were on screen.
 */

test.describe('overview status', () => {
  let base: OverviewResponse;
  test.beforeEach(async ({ request }) => {
    base = await (await request.get('/api/overview?mode=stale')).json();
  });

  test('one live venue clears the saved-data warning even when the rest are cached', async ({ page }) => {
    await show(page, paint(base, (i) => (i === 0 ? { quality: 'delayed', state: 'open' } : { quality: 'cached', state: 'closed' })));
    await expect(page.getByText('Showing saved market snapshots.')).toHaveCount(0);
  });

  test('a trading venue with nothing fresh on the board does warn', async ({ page }) => {
    await show(page, paint(base, () => ({ quality: 'cached', state: 'open' })));
    await expect(page.getByText('Showing saved market snapshots.')).toBeVisible();
  });

  test('a fully closed board does not warn, because there is nothing to refresh', async ({ page }) => {
    await show(page, paint(base, () => ({ quality: 'cached', state: 'closed' })));
    await expect(page.getByText('Showing saved market snapshots.')).toHaveCount(0);
  });

  test('the count names the sources that have answered', async ({ page }) => {
    const sources = base.sources.map((s, i) => ({ ...s, lastSuccessAt: i < 2 ? Date.now() : null }));
    await show(page, { ...base, sources });
    await expect(page.getByText('2 sources responding')).toBeVisible();
  });

  test('the count follows the stream, because the first paint is answered before anything has been fetched', async ({ page }) => {
    // The regression: the first response is served from cache by a process
    // that has just started, so no provider has answered yet, and the page
    // kept that answer for the rest of the session.
    await show(page, { ...base, sources: silent(base) });
    await expect(page.getByText('0 sources responding')).toBeVisible();
    await deliver(page, stateFrame(answered(base, 3)));
    await expect(page.getByText('3 sources responding')).toBeVisible();
  });

  test('a source that has just answered for a trading venue clears the warning', async ({ page }) => {
    // The provider responded and its print is on the board: nothing is saved.
    await show(page, paint({ ...base, sources: answered(base, 2) }, (i) => (i === 0 ? { quality: 'delayed', state: 'open' } : { quality: 'cached', state: 'closed' })));
    await expect(page.getByText('2 sources responding')).toBeVisible();
    await expect(page.getByText('Showing saved market snapshots.')).toHaveCount(0);
  });

  test('a source that has just answered for a closed venue does not clear the warning for an open one', async ({ page }) => {
    // The provider responded, but the venue that is trading is not one it
    // covers: the board holds saved data for that venue, and says so.
    await show(page, paint({ ...base, sources: answered(base, 2) }, () => ({ quality: 'cached', state: 'open' })));
    await expect(page.getByText('2 sources responding')).toBeVisible();
    await expect(page.getByText('Showing saved market snapshots.')).toBeVisible();
    await expect(page.getByText('No data source has answered yet.')).toHaveCount(0);
  });

  test('the warning does not claim a refresh is running when no source has answered', async ({ page }) => {
    await show(page, paint({ ...base, sources: silent(base) }, () => ({ quality: 'cached', state: 'open' })));
    await expect(page.getByText('Showing saved market snapshots. No data source has answered yet.')).toBeVisible();
    await deliver(page, stateFrame(answered(base, 2)));
    await expect(page.getByText('No data source has answered yet.')).toHaveCount(0);
    await expect(page.getByText('Showing saved market snapshots.')).toBeVisible();
  });

  test('a source that has answered before but is cooling down is not described as refreshing', async ({ page }) => {
    // The tablet's real state: Eastmoney has answered, and the vendor is now
    // refusing it. It still counts as having responded, but the page must not
    // promise a background refresh that is being refused.
    await show(page, paint({ ...base, sources: cooling(base) }, () => ({ quality: 'cached', state: 'open' })));
    await expect(page.getByText('2 sources responding')).toBeVisible();
    // The header must say so out loud, not present two held sources as healthy.
    await expect(page.getByText('2 cooling')).toBeVisible();
    await expect(page.getByText('Sources are cooling down')).toBeVisible();
    await expect(page.getByText('Sources are cooling down')).toContainText('Showing saved market snapshots.');
    // And a frame that shows a source has recovered clears the sentence again.
    await deliver(page, stateFrame(answered(base, 2)));
    await expect(page.getByText('Sources are cooling down')).toHaveCount(0);
  });

  test('a row with no quote says why, in the row', async ({ page }) => {
    // A finger cannot open a tooltip, and "unavailable" alone does not say
    // whether anything covers the symbol at all.
    const at = Date.now();
    const withoutQuote = (id: string, issue: NonNullable<QuoteSnapshot['issue']>) => (s: QuoteSnapshot): QuoteSnapshot =>
      s.instrument.id === id ? { ...s, quote: null, issue } : s;
    await show(page, {
      ...base,
      groups: base.groups.map((g) => ({
        ...g,
        snapshots: g.snapshots
          .map(withoutQuote('index:US:^RUT', { provider: 'yahoo', reason: 'no-answer', message: 'No answer for this instrument from yahoo.', at }))
          .map(withoutQuote('index:US:^VIX', { provider: 'none', reason: 'no-provider', message: 'No enabled data source covers this instrument.', at })),
      })),
    });
    await expect(page.locator('[data-index-card="index:US:^RUT"]')).toContainText('No answer from Yahoo');
    await expect(page.locator('[data-index-card="index:US:^VIX"]')).toContainText('No data source covers this symbol');
  });
});
