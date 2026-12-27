import { expect, test } from '@playwright/test';
import type { OverviewResponse } from '../../src/shared/api';
import { show } from './helpers/overview-board';
import { overflowOf } from './helpers/tablet-audit';

/**
 * Text that must never widen the page.
 *
 * A name from the vendor can run past any planned column, and a raw error
 * sentence — `network: <200-character fetch URL>` — has no break point at all.
 * The board, and the settings panel that prints those errors verbatim, have to
 * clip rather than scroll sideways. Phones and tablets in portrait get the
 * test because that is where a wide line hurts first.
 */

const LONG_NAME = 'Russell 2000 Composite Global Index With A Spectacularly Long Display Name '.repeat(4);
// 250 characters without a single space: the worst case a break-word layout
// must swallow.
const WORDLESS = `network: ${'e'.repeat(250)}`;

test.describe('long text', () => {
  let base: OverviewResponse;
  test.beforeEach(async ({ request }) => {
    base = await (await request.get('/api/overview?mode=stale')).json();
  });

  test('the board clips a 230-character name and a wordless state reason', async ({ page }) => {
    if (test.info().project.name === 'tablet') await page.setViewportSize({ width: 800, height: 1280 });
    const patched: OverviewResponse = {
      ...base,
      groups: base.groups.map((g) => ({
        ...g,
        snapshots: g.snapshots.map((s) => {
          if (s.instrument.id === 'index:US:^RUT') return { ...s, instrument: { ...s.instrument, name: LONG_NAME } };
          if (s.instrument.id === 'index:US:^VIX') return { ...s, status: { ...s.status, reason: WORDLESS } };
          return s;
        }),
      })),
    };
    await show(page, patched);

    // The page never scrolls sideways…
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
    // …and neither row grows past its own box.
    for (const id of ['index:US:^RUT', 'index:US:^VIX']) {
      const row = page.locator(`[data-index-card="${id}"]`);
      await expect(row).toBeVisible();
      expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth), `${id} row overflow`).toBeLessThanOrEqual(1);
    }
  });

  test('the provider panel wraps a wordless error under its provider', async ({ page }) => {
    if (test.info().project.name === 'tablet') await page.setViewportSize({ width: 800, height: 1280 });
    const at = Date.now();
    const payload = {
      cache: { entries: 1, byKind: {}, flights: 0 },
      providers: [{
        provider: 'eastmoney',
        label: 'Eastmoney Public Web Adapter — an unreasonably long label too',
        ok: false,
        lastAttemptAt: at,
        lastSuccessAt: null,
        lastError: WORDLESS,
        consecutiveErrors: 7,
        cooldownMs: 0,
        tier: 'delayed-15',
        note: WORDLESS,
      }],
      universe: { size: 1, featured: 1, heatmapPools: [] },
      demoMode: false,
      configuration: { finnhubConfigured: false, hithinkConfigured: false, publicFeedsEnabled: true },
      hub: { connectedAt: at, pollingIntervalMs: 5000, subscribed: 1, lastRefreshAt: at, lastErrorAt: at, lastError: WORDLESS, clients: 1 },
      calendarVersion: 'test',
      dbPath: ':memory:',
      recentEvents: [{ ts: at, provider: 'eastmoney', op: 'getQuotes', outcome: 'error', detail: WORDLESS }],
      generatedAt: at,
    };
    await page.route((url) => url.pathname === '/api/status', (route) => route.fulfill({ json: payload }));
    await page.goto('/settings');
    await expect(page.getByText('Eastmoney Public Web', { exact: false }).first()).toBeVisible({ timeout: 30_000 });
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
    const providerBlock = page.locator('div.divide-y').first();
    expect(await providerBlock.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  });
});
