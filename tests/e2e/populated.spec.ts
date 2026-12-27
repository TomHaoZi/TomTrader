import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { overflowOf, smallControls } from './helpers/tablet-audit';

/**
 * The populated state.
 *
 * The demo database has no holdings, alerts or headlines, so the rows a reader
 * actually uses were never measured: a control that only exists once there is
 * a row to put it on. This spec builds the data through the same API the UI
 * calls — three holdings, three alerts (one paused), a list with two pinned
 * and two unpinned symbols, and a headline feed — measures every control in
 * those rows on a touch screen (tablet, both orientations; phone), and
 * exercises the taps that change data.
 *
 * The fixture uses symbols no other spec creates rows for, and every assertion
 * is about those rows rather than about how many rows exist: by the time the
 * phone and tablet projects run, the desktop specs have left holdings and
 * alerts of their own behind, and that is the honest state to test in.
 */

const SYMBOLS = ['equity:JP:7203', 'equity:HK:00700', 'equity:CN:600519', 'equity:KR:005930'];
const CODES = ['7203', '00700', '600519', '005930'];
/** The rows that carry a holding or an alert; the fourth symbol only fills the list. */
const ROW_CODES = CODES.slice(0, 3);

interface Fixture {
  groupId: string;
  holdingIds: string[];
  alertIds: string[];
}

async function post(request: APIRequestContext, path: string, data: unknown): Promise<Record<string, unknown>> {
  const response = await request.post(path, { data });
  expect(response.ok(), `${path} ${JSON.stringify(data)} -> ${response.status()}`).toBeTruthy();
  return (await response.json()) as Record<string, unknown>;
}

async function seed(request: APIRequestContext): Promise<Fixture> {
  const created = await post(request, '/api/watchlist', { op: 'create', name: 'Populated' });
  const groupId = (created.group as { id: string }).id;
  for (const instrumentId of SYMBOLS) await post(request, '/api/watchlist', { op: 'add', groupId, instrumentId });
  // Pinning prepends, so after these two the pinned order is 00700, 7203.
  await post(request, '/api/watchlist', { op: 'pin', groupId, instrumentId: SYMBOLS[0] });
  await post(request, '/api/watchlist', { op: 'pin', groupId, instrumentId: SYMBOLS[1] });
  const holdingIds: string[] = [];
  for (const [index, instrumentId] of SYMBOLS.slice(0, 3).entries()) {
    const holding = await post(request, '/api/portfolio', { op: 'add', instrumentId, quantity: 10 + index, averageCost: 100 + index });
    holdingIds.push(holding.id as string);
  }
  const alertIds: string[] = [];
  for (const [index, instrumentId] of SYMBOLS.slice(0, 3).entries()) {
    const alert = await post(request, '/api/alerts', { op: 'create', instrumentId, condition: { type: 'price-above', threshold: 1 + index }, cooldownMinutes: 30 });
    alertIds.push(alert.id as string);
  }
  // One alert starts paused, so both states are rendered.
  await post(request, '/api/alerts', { op: 'toggle', id: alertIds[2], enabled: false });
  return { groupId, holdingIds, alertIds };
}

async function cleanup(request: APIRequestContext, fixture: Fixture): Promise<void> {
  for (const id of fixture.holdingIds) await request.post('/api/portfolio', { data: { op: 'remove', id } });
  for (const id of fixture.alertIds) await request.post('/api/alerts', { data: { op: 'delete', id } });
  await request.post('/api/watchlist', { data: { op: 'delete', groupId: fixture.groupId } });
}

const NEWS = (() => {
  const now = Date.now();
  const item = (id: string, title: string, provider: string, category: string | null) => ({
    id,
    title,
    publisher: 'Publisher',
    publishedAt: now - 60_000,
    url: `https://example.com/${id}`,
    symbols: [],
    category,
    thumbnail: null,
    provider,
  });
  return [
    item('wire-1', 'Wire headline one', 'eastmoney', null),
    item('wire-2', 'Wire headline two', 'eastmoney', null),
    item('wire-3', 'Wire headline three', 'eastmoney', null),
    item('wire-4', 'Wire headline four', 'eastmoney', null),
    item('policy-1', 'Policy headline one', 'federalreserve', 'policy'),
    item('policy-2', 'Policy headline two', 'federalreserve', 'policy'),
  ];
})();

/** The offline demo has no headlines at all, so the feed is supplied here. */
async function withNews(page: Page): Promise<void> {
  await page.route('**/api/news*', (route) => route.fulfill({ json: { items: NEWS, issue: null, generatedAt: Date.now() } }));
}

async function openPopulatedList(page: Page): Promise<void> {
  await page.goto('/watchlist');
  // On a wide screen the context panel has a chip for the same list; the one
  // that switches the page is inside the main region.
  await page.locator('main').getByRole('button', { name: /^Populated/ }).click();
  await expect(page.locator('[data-testid="watchlist-table"] tbody tr')).toHaveCount(4, { timeout: 60_000 });
}

const holdingRow = (page: Page, code: string) => page.locator('[data-testid="portfolio-table"] tbody tr').filter({ hasText: code });
const alertRow = (page: Page, code: string) => page.locator('[data-testid="alert-row"]').filter({ hasText: code });

test.describe('populated', () => {
  let fixture: Fixture;

  test.beforeAll(async ({ request }) => {
    fixture = await seed(request);
  });

  test.afterAll(async ({ request }) => {
    await cleanup(request, fixture);
  });

  test('rows a reader actually uses fit a touch screen', async ({ page }, testInfo) => {
    await withNews(page);
    const orientations = testInfo.project.name === 'tablet'
      ? [{ name: 'landscape', viewport: { width: 1280, height: 800 } as const }, { name: 'portrait', viewport: { width: 800, height: 1280 } as const }]
      : [{ name: 'phone', viewport: null }];
    const problems: string[] = [];
    for (const orientation of orientations) {
      if (orientation.viewport) await page.setViewportSize(orientation.viewport);
      const checks: { path: string; ready: () => Promise<void> }[] = [
        {
          path: '/portfolio',
          ready: async () => {
            for (const code of ROW_CODES) await expect(holdingRow(page, code).first()).toBeVisible({ timeout: 60_000 });
          },
        },
        {
          path: '/alerts',
          ready: async () => {
            for (const code of ROW_CODES) await expect(alertRow(page, code).first()).toBeVisible({ timeout: 60_000 });
          },
        },
        {
          path: '/news',
          ready: async () => {
            await expect(page.locator('[data-news-item]')).toHaveCount(6);
          },
        },
        { path: '/watchlist', ready: () => openPopulatedList(page) },
      ];
      for (const check of checks) {
        if (check.path !== '/watchlist') await page.goto(check.path);
        await check.ready();
        await page.waitForTimeout(800);
        const overflow = await overflowOf(page);
        if (overflow > 1) problems.push(`${check.path} (${orientation.name}): horizontal overflow of ${overflow}px`);
        for (const offender of await smallControls(page)) {
          problems.push(`${check.path} (${orientation.name}): ${offender.tag} "${offender.label}" ${offender.width}×${offender.height}${offender.testid ? ` [${offender.testid}]` : ''} .${offender.className}`);
        }
      }
    }
    expect(problems, `populated-state problems:\n${problems.join('\n')}`).toEqual([]);
  });

  test('an alert is paused and resumed with a tap, and the choice survives a reload', async ({ page }) => {
    await page.goto('/alerts');
    const toggle = () => alertRow(page, '7203').first().locator('button').first();
    await expect(toggle()).toBeVisible({ timeout: 60_000 });
    await expect(toggle()).toHaveText('Enabled');
    await toggle().tap();
    await expect(toggle()).toHaveText('Paused');
    await page.reload();
    await expect(toggle()).toHaveText('Paused');
    await toggle().tap();
    await expect(toggle()).toHaveText('Enabled');
  });

  test('deleting an alert asks first, and cancelling keeps it', async ({ page }) => {
    await page.goto('/alerts');
    const row = alertRow(page, '00700').first();
    const dialog = page.getByRole('dialog');
    await expect(row).toBeVisible({ timeout: 60_000 });
    await row.getByRole('button', { name: 'Delete alert' }).tap();
    await expect(dialog).toContainText('Delete this alert?');
    await dialog.getByRole('button', { name: 'Cancel' }).tap();
    await expect(dialog).toHaveCount(0);
    await expect(alertRow(page, '00700')).toHaveCount(1);

    await row.getByRole('button', { name: 'Delete alert' }).tap();
    await dialog.getByRole('button', { name: 'Delete alert' }).tap();
    await expect(alertRow(page, '00700')).toHaveCount(0);
  });

  test('removing a holding asks first, and cancelling keeps it', async ({ page }) => {
    await page.goto('/portfolio');
    const row = holdingRow(page, '00700').first();
    const dialog = page.getByRole('dialog');
    await expect(row).toBeVisible({ timeout: 60_000 });
    await row.getByRole('button', { name: 'Remove holding' }).tap();
    await expect(dialog).toContainText('Remove this holding?');
    await dialog.getByRole('button', { name: 'Cancel' }).tap();
    await expect(dialog).toHaveCount(0);
    await expect(holdingRow(page, '00700')).toHaveCount(1);

    await row.getByRole('button', { name: 'Remove holding' }).tap();
    await dialog.getByRole('button', { name: 'Remove holding' }).tap();
    await expect(holdingRow(page, '00700')).toHaveCount(0);
  });

  test('headline filters narrow the list with a tap', async ({ page }) => {
    await withNews(page);
    await page.goto('/news');
    await expect(page.locator('[data-news-item]')).toHaveCount(6);
    // The filter bar is the only place inside the page that reports a pressed
    // state; the tape's pause control, in the shell, is one too.
    const filters = page.locator('main button[aria-pressed]');
    await expect(filters).toHaveCount(3);
    await filters.nth(1).tap(); // Wire
    await expect(page.locator('[data-news-item]')).toHaveCount(4);
    await filters.nth(2).tap(); // Policy
    await expect(page.locator('[data-news-item]')).toHaveCount(2);
    await filters.nth(0).tap(); // All
    await expect(page.locator('[data-news-item]')).toHaveCount(6);
  });

  test('pinned and unpinned rows each reorder inside their own group', async ({ page }) => {
    await openPopulatedList(page);
    const rows = page.locator('[data-testid="watchlist-table"] tbody tr');
    const symbolOf = (index: number) => rows.nth(index).locator('td').nth(1).innerText();
    // Pinning prepends, so the pinned group is 00700 then 7203; the rest keeps
    // the order they were added in.
    expect(await symbolOf(0)).toBe('00700');
    expect(await symbolOf(1)).toBe('7203');
    expect(await symbolOf(2)).toBe('600519');
    expect(await symbolOf(3)).toBe('005930');

    // Every boundary is disabled and says why, in the tooltip and to a screen
    // reader.
    const firstUp = rows.nth(0).getByRole('button', { name: 'Already the first pinned row' });
    await expect(firstUp).toBeDisabled();
    await expect(firstUp).toHaveAttribute('title', 'Already the first pinned row');
    const lastPinnedDown = rows.nth(1).getByRole('button', { name: 'Pinned rows stay on top — unpin this row to move it below' });
    await expect(lastPinnedDown).toBeDisabled();
    const firstUnpinnedUp = rows.nth(2).getByRole('button', { name: 'Pinned rows stay on top — pin this row to move it up' });
    await expect(firstUnpinnedUp).toBeDisabled();
    await expect(rows.nth(3).getByRole('button', { name: 'Already the last row' })).toBeDisabled();

    // Inside the pinned group.
    await rows.nth(1).getByRole('button', { name: 'Move up' }).tap();
    await expect.poll(() => symbolOf(0)).toBe('7203');
    // Inside the unpinned group.
    await rows.nth(3).getByRole('button', { name: 'Move up' }).tap();
    await expect.poll(() => symbolOf(2)).toBe('005930');

    await page.reload();
    await page.locator('main').getByRole('button', { name: /^Populated/ }).click();
    await expect(rows).toHaveCount(4, { timeout: 60_000 });
    expect(await symbolOf(0)).toBe('7203');
    expect(await symbolOf(1)).toBe('00700');
    expect(await symbolOf(2)).toBe('005930');
    expect(await symbolOf(3)).toBe('600519');
  });

  test('removing a symbol asks first, and cancelling keeps it', async ({ page }) => {
    await openPopulatedList(page);
    const row = page.locator('[data-testid="watchlist-table"] tbody tr').filter({ hasText: '005930' });
    await row.getByRole('button', { name: 'Remove from list', exact: true }).tap();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Remove 005930 from this list?');
    // These two buttons are the most consequential taps on the page, and a
    // fingertip gets 30px at the very least.
    for (const name of ['Cancel', 'Remove from list']) {
      const box = await dialog.getByRole('button', { name, exact: true }).boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(30);
    }
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).tap();
    await expect(row).toHaveCount(1);
  });
});
