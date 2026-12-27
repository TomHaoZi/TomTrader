import { expect,test,type Page } from '@playwright/test';

/**
 * The acceptance checklist, as user journeys.
 *
 * Structural assertions only: a price cell must hold either a parsed number or
 * an explicit "Unavailable" — never merely non-empty text — so the suite cannot
 * be satisfied by a page full of placeholders, and cannot fail because of what
 * the market did overnight.
 */

const PRICE_OR_EXPLICIT = /^[+−\-\d.,\s¥$€£₩]*$|Unavailable|—$/;

async function expectPriceOrUnavailable(locator: ReturnType<Page['locator']>, label: string) {
  const text = (await locator.first().innerText()).trim();
  expect(text.length, `${label}: empty price cell`).toBeGreaterThan(0);
  const ok = PRICE_OR_EXPLICIT.test(text) || /Unavailable|—/i.test(text);
  expect(ok, `${label}: "${text}" is neither a price nor an explicit unavailable`).toBe(true);
}

async function waitForBoard(page: Page) {
  await expect(page.locator('[data-index-card]').first()).toBeVisible({ timeout: 60_000 });
}

test.describe('market overview', () => {
  test('opens the global overview with real index rows, states and sources', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1, name: /Global Market Overview/i })).toBeVisible();
    await waitForBoard(page);
    expect(await page.locator('[data-index-card]').count()).toBeGreaterThanOrEqual(10);

    // Every visible row states a venue status and a freshness label.
    const first = page.locator('[data-index-card]').first();
    await expect(first.locator('[data-market-state]').first()).toBeVisible();
    await expect(first.locator('[data-quality]').first()).toBeVisible();
    await expectPriceOrUnavailable(first.locator('[data-price]'), 'first index row');

    // The freshness vocabulary is one of the documented values.
    const quality = await first.locator('[data-quality]').first().getAttribute('data-quality');
    expect(['realtime', 'delayed', 'end-of-day', 'cached', 'stale', 'unavailable', 'demo']).toContain(quality);
  });

  test('states are answers, not decoration', async ({ page }) => {
    await page.goto('/');
    await waitForBoard(page);
    const states = page.locator('[data-market-state]');
    expect(await states.count()).toBeGreaterThan(5);
    const text = await states.first().innerText();
    expect(text).toMatch(/Market Open|Pre-Market|After-Hours|Closed|Holiday|Weekend|Data Unavailable/i);
  });

  test('the three panels load independently', async ({ page }) => {
    await page.goto('/');
    await waitForBoard(page);
    // Movers and the heatmap are separate requests; both must arrive on their own.
    await expect(page.getByText(/Top gainers/i)).toBeVisible({ timeout: 45_000 });
    await expect(page.locator('[data-heatmap-tile]').first()).toBeVisible({ timeout: 60_000 });
  });

  test('global market clock renders lanes with a next open', async ({ page }) => {
    await page.goto('/clock');
    await expect(page.getByText(/Global Market Clock/i).first()).toBeVisible();
    const lanes = page.locator('[data-clock-lane]');
    await expect(lanes.first()).toBeVisible({ timeout: 30_000 });
    expect(await lanes.count()).toBeGreaterThanOrEqual(6);
    await expect(lanes.first()).toContainText(/Market Open|Closed|Pre-Market|After-Hours|Weekend|Holiday/i);
  });
});

test.describe('search and detail', () => {
  test('Ctrl-K finds AAPL with venue metadata and opens a real chart', async ({ page }) => {
    await page.goto('/');
    // The palette mounts with the hydrated shell; wait for data before typing.
    await waitForBoard(page);
    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    // A desktop keyboard gets the legend the tablet is not shown.
    await expect(dialog.getByText('to select')).toBeVisible();
    await dialog.locator('input').fill('AAPL');

    const firstRow = dialog.locator('[data-search-row]').first();
    await expect(firstRow).toBeVisible({ timeout: 45_000 });
    await expect(firstRow).toContainText('AAPL');
    await expect(firstRow).toContainText('USD');
    await firstRow.click();

    await expect(page).toHaveURL(/\/stocks\//);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(/Apple|苹果/);

    const canvas = page.locator('canvas').first();
    await expect(canvas).toBeVisible({ timeout: 60_000 });
    const box = await canvas.boundingBox();
    expect(box && box.width > 200, 'chart canvas has a real size').toBeTruthy();
  });

  test('the chart axis and legend agree with the venue time zone', async ({ page }) => {
    await page.goto('/stocks/equity%3AUS%3AAAPL');
    await expect(page.locator('canvas').first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText(/Axis in .*local time/i)).toBeVisible();
    // The crosshair legend must show O/H/L/C, not just a last price.
    await expect(page.getByText(/^O$/).first()).toBeVisible();
  });

  test('switching ranges and chart types re-renders without losing the chart', async ({ page }) => {
    await page.goto('/stocks/equity%3AUS%3AAAPL');
    await expect(page.locator('canvas').first()).toBeVisible({ timeout: 60_000 });
    for (const range of ['1D', '5D', '1M', '1Y']) {
      await page.getByRole('button', { name: range, exact: true }).click();
      await expect(page.locator('canvas').first()).toBeVisible();
    }
    const group = page.getByRole('radiogroup', { name: /chart type/i });
    for (const kind of ['Candles', 'Area', 'Line']) {
      await group.getByRole('radio', { name: kind }).click();
      await expect(page.locator('canvas').first()).toBeVisible();
    }
  });

  test('an unknown identifier says so instead of rendering an empty page', async ({ page }) => {
    await page.goto('/stocks/equity%3AUS%3ANOSUCHSECURITY');
    await expect(page.getByText(/Not found|Something went wrong|No market data/i)).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('main')).not.toBeEmpty();
  });
});

test.describe('watchlist', () => {
  test('adds a symbol, keeps it across a reload and removes it', async ({ page }) => {
    await page.goto('/watchlist');
    await expect(page.getByRole('heading', { level: 1, name: /Watchlist/i })).toBeVisible();
    await expect(page.locator('[data-testid="watchlist-table"]')).toBeVisible({ timeout: 45_000 });

    await page.getByRole('button', { name: /Add symbol/i }).first().click();
    const picker = page.locator('[data-testid="symbol-picker"]');
    await picker.locator('input').first().fill('NVDA');
    const row = picker.locator('[data-picker-row]').first();
    await expect(row).toBeVisible({ timeout: 45_000 });
    await row.click();

    const table = page.locator('[data-testid="watchlist-table"]');
    await expect(table).toContainText('NVDA');

    await page.reload();
    await expect(page.locator('[data-testid="watchlist-table"]')).toContainText('NVDA', { timeout: 45_000 });

    // Removing a symbol cannot be undone from the row, so it asks first.
    const nvda = table.locator('tbody tr').filter({ hasText: 'NVDA' });
    await nvda.getByRole('button', { name: /Remove from list/i }).click();
    let dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Remove NVDA from this list?');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(table).toContainText('NVDA');

    await nvda.getByRole('button', { name: /Remove from list/i }).click();
    dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Remove from list', exact: true }).click();
    await expect(page.locator('[data-testid="watchlist-table"]')).not.toContainText('NVDA', { timeout: 30_000 });
  });

  test('creates a new list and switches to it', async ({ page }) => {
    await page.goto('/watchlist');
    await page.getByRole('button', { name: /New list/i }).click();
    const modal = page.getByRole('dialog');
    await modal.locator('input').first().fill('Semis');
    await modal.getByRole('button', { name: /Save/i }).click();
    await expect(page.locator('main').getByRole('button', { name: /Semis/ })).toBeVisible({ timeout: 20_000 });
    await page.locator('main').getByRole('button', { name: /Semis/ }).click();
    await expect(page.locator('main').getByText(/This list is empty\. Use (⌘|Ctrl\+)K to search for a symbol\./)).toBeVisible();
    // Every call site interpolates the modifier — a literal placeholder on the
    // screen means one of them forgot the variable.
    await expect(page.getByText('{mod}')).toHaveCount(0);
    // clean up
    await page.getByRole('button', { name: /Delete list/i }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.locator('main').getByRole('button', { name: /Semis/ })).toHaveCount(0, { timeout: 20_000 });
  });
});

test.describe('personalisation', () => {
  test('theme, language and price convention persist across a reload', async ({ page }) => {
    await page.goto('/settings');
    const html = page.locator('html');

    await page.getByRole('radio', { name: /^Dark$/ }).click();
    await expect(html).toHaveClass(/dark/);

    await page.getByRole('radio', { name: '简体中文' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText('设置');
    await expect(html).toHaveAttribute('lang', 'zh-CN');

    await page.getByRole('radio', { name: /红涨绿跌/ }).click();
    await expect(html).toHaveAttribute('data-price-convention', 'cn');

    await page.reload();
    await expect(html).toHaveClass(/dark/);
    await expect(html).toHaveAttribute('lang', 'zh-CN');
    await expect(html).toHaveAttribute('data-price-convention', 'cn');

    // restore for the remaining tests
    await page.getByRole('radio', { name: 'English' }).click();
    await page.getByRole('radio', { name: /Green up/ }).click();
    await page.getByRole('radio', { name: /^Light$/ }).click();
    await expect(html).not.toHaveClass(/dark/);
  });

  test('the data panel names its providers, tiers and cache state', async ({ page }) => {
    await page.goto('/settings');
    await expect(page.getByText(/Provider status|数据源状态/i).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/Yahoo Finance/i)).toBeVisible();
    await expect(page.getByText(/Eastmoney/i)).toBeVisible();
    await expect(page.getByText(/Declared tier/i).first()).toBeVisible();
    await expect(page.getByText(/documented|undocumented/i).first()).toBeVisible();
  });

  test('the provider panel counts cooldowns down and a retry clears them', async ({ page }) => {
    // The tablet's real state at one moment: Eastmoney has answered before and
    // now sits in a 240s vendor cooldown; Yahoo is failing outright; Tencent
    // is healthy. The panel must age the countdown against its own snapshot
    // and offer one honest way out.
    const at = Date.now();
    const source = (provider: string, label: string, over: Record<string, unknown> = {}) => ({
      provider, label, ok: true, lastAttemptAt: at - 30_000, lastSuccessAt: at - 60_000, lastError: null, consecutiveErrors: 0, cooldownMs: 0, tier: 'delayed-15', note: `${provider} note`,
      ...over,
    });
    const first = {
      cache: { entries: 12, byKind: { quote: 12 }, flights: 0 },
      providers: [
        source('eastmoney', 'Eastmoney', { consecutiveErrors: 4, cooldownMs: 240_000, lastError: 'network: fetch failed' }),
        source('yahoo', 'Yahoo Finance (public)', { ok: false, lastSuccessAt: null, consecutiveErrors: 6, cooldownMs: 300_000, lastError: 'network: fetch failed' }),
        source('tencent', 'Tencent'),
        // The tablet's real edge: a keyed source with no key configured has
        // nothing waiting to clear, so it must not offer the escape hatch.
        source('hithink', 'Hithink API', { ok: false, lastSuccessAt: null, lastError: 'HITHINK_FINANCE_API_KEY not configured', consecutiveErrors: 0, cooldownMs: 0 }),
      ],
      universe: { size: 100, featured: 5, heatmapPools: [] },
      demoMode: false,
      configuration: { finnhubConfigured: false, hithinkConfigured: false, publicFeedsEnabled: true },
      hub: { connectedAt: at, pollingIntervalMs: 5000, subscribed: 4, lastRefreshAt: at, lastErrorAt: null, lastError: null, clients: 1 },
      calendarVersion: 'test',
      dbPath: ':memory:',
      recentEvents: [],
      generatedAt: at,
    };
    let retried = false;
    await page.route((url) => url.pathname === '/api/status', async (route) => {
      if (route.request().method() === 'POST') {
        retried = true;
        await route.fulfill({ json: { ok: true, provider: 'eastmoney', gates: 2, hosts: 1 } });
        return;
      }
      const payload = retried
        ? { ...first, generatedAt: Date.now(), providers: first.providers.map((p) => (p.provider === 'eastmoney' ? { ...p, cooldownMs: 0, consecutiveErrors: 0, lastError: null } : p)) }
        : first;
      await route.fulfill({ json: payload });
    });
    await page.goto('/settings');
    const coolingRows = page.getByText(/cooling down, \d+s left/);
    await expect(coolingRows).toHaveCount(2, { timeout: 30_000 });

    // The countdown moves while the payload is unchanged: a stale 240 would
    // sit there forever.
    await expect(page.getByText(/cooling down, 23[0-9]s left/)).toBeVisible({ timeout: 15_000 });

    // Only the sources that are waiting get a way out; Tencent has none, and
    // neither has a source that was never configured with a key.
    await expect(page.getByRole('button', { name: 'Retry now' })).toHaveCount(2);
    await expect(page.locator('div.divide-y > div').filter({ hasText: 'Hithink API' }).getByRole('button', { name: 'Retry now' })).toHaveCount(0);

    await page.getByRole('button', { name: 'Retry now' }).first().click();
    await expect(page.getByText('Eastmoney: backoff cleared, retrying now')).toBeVisible();
    await expect(coolingRows).toHaveCount(1);
  });
});

test.describe('heatmap, portfolio, alerts, news', () => {
  test('heatmap shows sized, coloured tiles and states its coverage', async ({ page }) => {
    await page.goto('/heatmap');
    const tiles = page.locator('[data-heatmap-tile]');
    await expect(tiles.first()).toBeVisible({ timeout: 90_000 });
    expect(await tiles.count()).toBeGreaterThan(5);
    await expect(page.getByText(/Coverage:/i)).toBeVisible();
    const text = await tiles.first().innerText();
    expect(text).toMatch(/\d+(\.\d+)?%/);
  });

  test('portfolio: add a holding, see valuation policy, then remove it', async ({ page }) => {
    await page.goto('/portfolio');
    await page.getByRole('button', { name: /Add holding/i }).first().click();
    const modal = page.getByRole('dialog');
    await modal.getByRole('button', { name: /Search instruments/i }).click();
    const picker = page.locator('[data-testid="symbol-picker"]');
    await picker.locator('input').first().fill('AAPL');
    await picker.locator('[data-picker-row]').first().click();
    await modal.locator('[data-field="quantity"]').fill('100');
    await modal.locator('[data-field="averageCost"]').fill('150');
    await modal.getByRole('button', { name: /^Save$/ }).click();

    await expect(page.getByText(/Total value/i)).toBeVisible({ timeout: 45_000 });
    await expect(page.locator('[data-testid="portfolio-table"]')).toContainText('AAPL');
    await expect(page.getByRole('link', { name: 'Rates By Exchange Rate API' })).toBeVisible();

    await page.locator('[data-testid="portfolio-table"]').getByRole('button', { name: /Remove holding/i }).first().click();
    // Removing a holding cannot be undone, so it asks first.
    await page.getByRole('dialog').getByRole('button', { name: /Remove holding/i }).click();
    await expect(page.locator('[data-testid="portfolio-table"] tbody tr').filter({ hasText: 'AAPL' })).toHaveCount(0);
  });

  test('alerts: a live threshold fires and lands in the trigger log', async ({ page }) => {
    await page.goto('/alerts');
    await page.getByRole('button', { name: /New alert/i }).first().click();
    const modal = page.getByRole('dialog');
    await modal.getByRole('button', { name: /Search instruments/i }).click();
    const picker = page.locator('[data-testid="symbol-picker"]');
    await picker.locator('input').first().fill('SPY');
    await picker.locator('[data-picker-row]').first().click();

    // Always true for a listed security: the evaluator must fire on the next tick.
    await modal.locator('[data-field="threshold"]').fill('0.01');
    await modal.locator('[data-field="cooldown"]').fill('0');
    await modal.getByRole('button', { name: /^Save$/ }).click();

    await expect(page.locator('[data-testid="alert-row"]')).toHaveCount(1, { timeout: 30_000 });
    await expect(page.locator('[data-testid="alert-event"]')).toBeVisible({ timeout: 90_000 });

    await page.getByRole('button', { name: /Delete alert/i }).first().click();
    await page.getByRole('dialog').getByRole('button', { name: /Delete alert/i }).click();
    await expect(page.locator('[data-testid="alert-row"]')).toHaveCount(0);
  });

  test('a 52-week alert is refused because no fundamentals feed is connected', async ({ page }) => {
    await page.goto('/alerts');
    const res = await page.request.post('/api/alerts', {
      data: { op: 'create', instrumentId: 'equity:US:AAPL', condition: { type: 'five-two-week-high' } },
    });
    expect(res.status()).toBe(400);
    expect(JSON.stringify(await res.json())).toMatch(/fundamentals|not connected/i);
  });

  test('news shows source-backed headlines or an explicit offline state', async ({ page }) => {
    await page.goto('/news');
    const items = page.locator('[data-news-item]');
    const status = await (await page.request.get('/api/status')).json();
    if (status.demoMode) {
      await expect(page.getByText(/No news|unsupported|not available|No headlines/i).first()).toBeVisible();
      expect(await items.count()).toBe(0);
      return;
    }
    await expect(items.first()).toBeVisible({ timeout: 60_000 });
    expect(await items.count()).toBeGreaterThan(2);
    const first = items.first();
    const link = first.locator('a').first();
    await expect(link).toHaveAttribute('rel', /noopener/);
    await expect(link).toHaveAttribute('href', /^https?:\/\//);
    await expect(first).toContainText(/Eastmoney|Federal Reserve|Yahoo|Reuters|Bloomberg/i);
  });
});

test.describe('resilience', () => {
  test('the API answers, and unknown ids never produce a fake “live” label', async ({ page }) => {
    const res = await page.request.get('/api/quotes?ids=equity%3AUS%3ATHISISNOTREAL');
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    expect(Array.isArray(body.snapshots)).toBeTruthy();
    for (const snap of body.snapshots) {
      if (snap.quote) expect(['demo']).toContain(snap.quote.quality);
      else expect(snap.quote).toBeNull();
    }
  });

  test('a malformed range is refused rather than silently defaulted', async ({ page }) => {
    const res = await page.request.get('/api/bars?id=equity%3AUS%3AAAPL&range=BOGUS');
    expect(res.status()).toBe(400);
  });

  test('the status endpoint reports provider health and cache state', async ({ page }) => {
    const res = await page.request.get('/api/status');
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    expect(body.providers.length).toBeGreaterThan(1);
    expect(body.universe.size).toBeGreaterThan(80);
    expect(body.calendarVersion).toBeTruthy();
  });
});
