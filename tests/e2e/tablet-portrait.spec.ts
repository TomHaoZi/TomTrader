import { expect, test } from '@playwright/test';

/**
 * vc52: the Xiaomi Pad in PORTRAIT is a 720 CSS px tablet — the markets table
 * (min-w 880px) used to run its 交易日历 and 货币 columns off-screen with no
 * scroll hint, and wrapped the session times mid-digit. Below 920px the page
 * now switches to one card per venue; this spec owns that viewport.
 */
test('portrait tablet markets: every field is on-screen, nothing clipped', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 1024 });
  await page.goto('/markets');
  const cards = page.locator('[data-market-card]');
  await expect(cards.first()).toBeVisible({ timeout: 30_000 });
  await expect(async () => expect(await cards.count()).toBeGreaterThanOrEqual(10)).toPass({ timeout: 20_000 });
  // 1) the document must not overflow its own viewport horizontally
  const metrics = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
  expect(metrics.scroll).toBeLessThanOrEqual(metrics.inner + 1);
  // 2) the table view is display:none here — no 880px island can paint
  await expect(page.locator('table')).toBeHidden();
  // 3) session times sit on single lines (no mid-time wrapping boxes)
  const sessionLines = cards.first().locator('span.whitespace-nowrap').first();
  await expect(sessionLines).toBeVisible();
  // 4) every card sits fully inside the viewport (the clipped-column audit)
  const n = Math.min(await cards.count(), 8);
  for (let i = 0; i < n; i++) {
    const box = await cards.nth(i).boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x + box!.width).toBeLessThanOrEqual(metrics.inner + 1);
  }
  // 5) the calendar column label survives (it was the one clipped away)
  await expect(page.locator('dt', { hasText: /Calendar|日历/ }).first()).toBeVisible();
  await page.screenshot({ path: 'docs/evidence/markets-portrait-720.png', fullPage: false });
});

test('portrait watchlist stacks: no per-character cells, no sideways hunt for the status', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 1024 });
  await page.goto('/watchlist');
  const table = page.locator('[data-testid="watchlist-table"]');
  await expect(table).toBeVisible({ timeout: 30_000 });
  const metrics = await table.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth }));
  expect(metrics.sw).toBeLessThanOrEqual(metrics.cw + 1);
  // Stacking rule #1: no cell may wrap character-by-character any more.
  const wrapping = await table.locator('tbody tr').first().locator('td').evaluateAll((tds) =>
    tds.filter((td) => (td.textContent ?? '').trim() && getComputedStyle(td).whiteSpace !== 'nowrap')
      .map((td) => (td.textContent ?? '').trim().slice(0, 10)),
  );
  expect(wrapping).toEqual([]);
  // Stacking rule #2: the row's LAST cell (status/actions) sits inside the
  // viewport — no sideways hunt to reach it.
  const lastBox = await table.locator('tbody tr').first().locator('td').last().boundingBox();
  expect(lastBox).not.toBeNull();
  expect((lastBox as { x: number }).x + (lastBox as { width: number }).width).toBeLessThanOrEqual(720 + 1);
  await page.screenshot({ path: 'docs/evidence/watchlist-portrait-720.png' });
});

test('portrait explore table keeps status on screen', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 1024 });
  await page.goto('/explore');
  const table = page.locator('[data-testid="explore-table"]').first();
  await expect(table).toBeVisible({ timeout: 30_000 });
  const metrics = await table.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth }));
  expect(metrics.sw).toBeLessThanOrEqual(metrics.cw + 1);
  const wrapping = await table.locator('tbody tr').first().locator('td').evaluateAll((tds) =>
    tds.filter((td) => (td.textContent ?? '').trim() && getComputedStyle(td).whiteSpace !== 'nowrap')
      .map((td) => (td.textContent ?? '').trim().slice(0, 10)),
  );
  expect(wrapping).toEqual([]);
  // The 状态 column is the final cell; it must be reachable without scrolling.
  const lastBox = await table.locator('tbody tr').first().locator('td').last().boundingBox();
  expect(lastBox).not.toBeNull();
  expect((lastBox as { x: number }).x + (lastBox as { width: number }).width).toBeLessThanOrEqual(720 + 1);
  await page.screenshot({ path: 'docs/evidence/explore-portrait-720.png' });
});

test('phone-width watchlist stacks the same way', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/watchlist');
  const table = page.locator('[data-testid="watchlist-table"]');
  await expect(table).toBeVisible({ timeout: 30_000 });
  const metrics = await table.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth }));
  expect(metrics.sw).toBeLessThanOrEqual(metrics.cw + 1);
  await page.screenshot({ path: 'docs/evidence/watchlist-portrait-390.png' });
});

// vc55 — "ceiling not floor" bug class: fixed w-[58px] chips and a premature
// sm:grid-cols-4 turned portrait /trade into overlapping amounts ("US$1,163,581.57S$0.00")
// and glued mover prices onto their change. Guard with GEOMETRY, not text:
// pairwise-disjoint boxes and a minimum gutter survive any locale/currency.
type Box = { x: number; y: number; width: number; height: number };
const boxesOverlap = (a: Box, b: Box) =>
  a.x < b.x + b.width - 1 && b.x < a.x + a.width - 1 && a.y < b.y + b.height - 1 && b.y < a.y + a.height - 1;

test('portrait trade: the four account amounts never touch each other', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 1024 });
  await page.goto('/trade');
  const grid = page.locator('[data-testid="account-metrics"]');
  await expect(grid).toBeVisible({ timeout: 30_000 });
  const values = await grid.locator('p.num').evaluateAll((ps) =>
    ps.map((p) => {
      const r = p.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height, sw: p.scrollWidth, cw: p.clientWidth, text: (p.textContent ?? '').trim() };
    }),
  );
  expect(values.length).toBeGreaterThanOrEqual(4);
  for (const v of values) expect(v.sw).toBeLessThanOrEqual(v.cw + 1); // nothing clipped or escaping its cell
  for (let i = 0; i < values.length; i++)
    for (let j = i + 1; j < values.length; j++)
      expect(boxesOverlap(values[i], values[j]), `overlap: "${values[i].text}" / "${values[j].text}"`).toBe(false);
  await page.screenshot({ path: 'docs/evidence/trade-portrait-720.png' });
});

test('portrait explore movers: price and change keep a real gutter', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 1024 });
  await page.goto('/explore');
  const rows = page.locator('[data-testid="mover-row"]');
  await expect(rows.first()).toBeVisible({ timeout: 30_000 });
  const count = Math.min(await rows.count(), 12);
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const price = await rows.nth(i).locator('[data-testid="mover-price"]').boundingBox();
    const change = await rows.nth(i).locator('[data-testid="mover-change"]').boundingBox();
    expect(price, `row ${i} price`).not.toBeNull();
    expect(change, `row ${i} change`).not.toBeNull();
    expect(change!.x - (price!.x + price!.width), `row ${i} gutter`).toBeGreaterThanOrEqual(4);
  }
  await page.screenshot({ path: 'docs/evidence/movers-portrait-720.png' });
});

test('phone-width trade amounts stay separated too', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/trade');
  const grid = page.locator('[data-testid="account-metrics"]');
  await expect(grid).toBeVisible({ timeout: 30_000 });
  const values = await grid.locator('p.num').evaluateAll((ps) =>
    ps.map((p) => {
      const r = p.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height, text: (p.textContent ?? '').trim() };
    }),
  );
  for (let i = 0; i < values.length; i++)
    for (let j = i + 1; j < values.length; j++)
      expect(boxesOverlap(values[i], values[j]), `overlap: "${values[i].text}" / "${values[j].text}"`).toBe(false);
});

// vc56 — /stocks/0700.HK「相关证券」: w-[64px] price ceilings burst (scrollWidth
// 92-103 with the HK$ prefix) and printed over the change column on the Pad
// ("HK$ 81.50 .49%"). Same floor fix as movers; guarded with the same geometry.
// vc56: `svg rect, canvas` was too loose for the chart - on the detail page it
// matched a state dot and the screenshot caught the chart pre-paint. Wait for
// an actually-sized canvas inside the main region, then one paint cycle.
async function chartPainted(page: import('@playwright/test').Page) {
  await page.waitForFunction(
    () => {
      const c = document.querySelector('#tt-main canvas');
      if (!c) return false;
      const r = c.getBoundingClientRect();
      return r.width > 200 && r.height > 120;
    },
    undefined,
    { timeout: 30_000 },
  );
  await page.waitForTimeout(1_500);
}

test('portrait related-securities keep a real price/change gutter', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 1024 });
  await page.goto('/stocks/0700.HK');
  const rows = page.locator('[data-testid="related-row"]');
  await expect(rows.first()).toBeVisible({ timeout: 30_000 });
  const count = Math.min(await rows.count(), 10);
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const price = await rows.nth(i).locator('[data-testid="related-price"]').boundingBox();
    const change = await rows.nth(i).locator('[data-testid="related-change"]').boundingBox();
    expect(price, `row ${i} price`).not.toBeNull();
    expect(change, `row ${i} change`).not.toBeNull();
    expect(change!.x - (price!.x + price!.width), `row ${i} gutter`).toBeGreaterThanOrEqual(4);
  }
  // the device pass drew the K-line fine at 720 - make sure this round never breaks that
  await chartPainted(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(720 + 1);
  await rows.first().scrollIntoViewIfNeeded();
  await page.waitForTimeout(300); // let the scroll settle so the evidence shot shows the rows
  await page.screenshot({ path: 'docs/evidence/related-portrait-720.png', fullPage: false });
});

test('portrait clock + AAPL detail: documented as clean, kept that way', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 1024 });
  await page.goto('/clock');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(720 + 1);
  const lanes = page.locator('[data-clock-lane]');
  await expect(lanes.first()).toBeVisible({ timeout: 30_000 });
  // The right-hand "下次开盘 …" column may WRAP to two lines (word-broken, no
  // clipping) but must never spill off-screen or overlap its neighbour.
  const boxes = await lanes.first().locator('.w-\\[112px\\].shrink-0').evaluateAll((ns) =>
    ns.map((n) => { const r = n.getBoundingClientRect(); return { right: r.right, clipped: n.scrollWidth > n.clientWidth + 1 }; }),
  );
  for (const b of boxes) { expect(b.clipped).toBe(false); expect(b.right).toBeLessThanOrEqual(720 + 1); }
  await page.screenshot({ path: 'docs/evidence/clock-portrait-720.png' });
  await page.goto('/stocks/AAPL');
  await chartPainted(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(720 + 1);
  await page.screenshot({ path: 'docs/evidence/aapl-portrait-720.png' });
});

// ── vc57 closing sweep: the last four wide tables stack, and every remaining
// top-level page holds its width at 720. Assertions are page-level (document
// scrollWidth) plus targeted geometry — we only encode what the probe showed
// to be REAL, so a green run here is an acceptance claim, not a wish.
const PORTRAIT_PAGES: Array<[string, string]> = [
  ['/', 'overview'],
  ['/portfolio', 'portfolio'],
  ['/alerts', 'alerts'],
  ['/news', 'news'],
  ['/settings', 'settings'],
];

for (const [path, name] of PORTRAIT_PAGES) {
  test(`portrait ${path}: no horizontal escape`, async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 1024 });
    await page.goto(path);
    await expect(page.locator('#tt-main')).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(1_200); // async blocks settle into their final width
    const sw = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth));
    expect(sw, name).toBeLessThanOrEqual(721);
    await page.screenshot({ path: `docs/evidence/portrait-${name}-720.png` });
  });
}

test('portrait portfolio + trade tables stack, action cells on-screen', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 1024 });
  // The demo user starts with an empty portfolio (the page-level test above
  // passes on the empty state); seed through the real API so this test
  // measures an actual 900px table at 720px, like the Pad.
  const add = await page.request.post('/api/portfolio', { data: { op: 'add', instrumentId: 'equity:US:AAPL', quantity: 100, averageCost: 150 } });
  expect(add.ok()).toBe(true);
  const addedId = (await add.json()).holding?.id ?? (await add.json()).id;
  await page.goto('/portfolio');
  const table = page.locator('[data-testid="portfolio-table"]');
  await expect(table).toBeVisible({ timeout: 30_000 });
  const m = await table.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth }));
  expect(m.sw).toBeLessThanOrEqual(m.cw + 1);
  const wrapping = await table.locator('tbody tr').first().locator('td').evaluateAll((tds) =>
    tds.filter((td) => (td.textContent ?? '').trim() && getComputedStyle(td).whiteSpace !== 'nowrap').map((td) => (td.textContent ?? '').trim().slice(0, 8)),
  );
  expect(wrapping).toEqual([]);
  await page.screenshot({ path: 'docs/evidence/portfolio-portrait-720.png' });
  await page.request.post('/api/portfolio', { data: { op: 'delete', id: addedId } }); // shared demo DB: leave no residue
  await page.goto('/trade');
  for (const id of ['paper-positions', 'paper-open-orders', 'paper-orders']) {
    const t = page.locator(`[data-testid="${id}"]`);
    if (!(await t.count())) continue; // empty-state tables are legitimately absent
    const mm = await t.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth }));
    expect(mm.sw, id).toBeLessThanOrEqual(mm.cw + 1);
  }
});

test('portrait alerts rows keep the vc56 price/change gutter', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 1024 });
  // Seed one unreachable-threshold alert per market so HK$ width is exercised.
  // Unique thresholds + teardown: the e2e demo DB is SHARED across parallel
  // workers (vc57 learned this the hard way when seeded 987654321 alerts
  // collided with double-submit.spec's strict-mode filter).
  const seeded: string[] = [];
  for (const [id, th] of [['equity:US:AAPL', 912345678901], ['equity:HK:0700', 912345678902]] as const) {
    const created = await page.request.post('/api/alerts', { data: { op: 'create', instrumentId: id, condition: { type: 'price-above', threshold: th }, cooldownMinutes: 10 } });
    expect(created.ok()).toBe(true);
    seeded.push((await created.json()).alert?.id ?? (await created.json()).id);
  }
  await page.goto('/alerts');
  const rows = page.locator('[data-testid="alert-row"]');
  await expect(rows.first()).toBeVisible({ timeout: 30_000 });
  const count = Math.min(await rows.count(), 8);
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const price = await rows.nth(i).locator('[data-testid="alert-price"]').boundingBox();
    const change = await rows.nth(i).locator('[data-testid="alert-change"]').boundingBox();
    expect(price, `row ${i} price`).not.toBeNull();
    expect(change, `row ${i} change`).not.toBeNull();
    expect(change!.x - (price!.x + price!.width), `row ${i} gutter`).toBeGreaterThanOrEqual(4);
  }
  await page.screenshot({ path: 'docs/evidence/alerts-portrait-720.png' });
  for (const id of seeded) await page.request.post('/api/alerts', { data: { op: 'delete', id } });
});

// Deterministic worst-case widths: HK$ (the vc56 device symptom) and JP¥ with
// a seven-digit price. Live search from the e2e box can be geo-degraded, so
// both palette and Picker measure against this stub instead of the network.
const wideQuote = (instrumentId: string, last: number, change: number, changePercent: number) => ({
  instrumentId, last, previousClose: last - change, change, changePercent,
  dayHigh: last, dayLow: last - 2, open: last - 1, volume: 12345678, exchangeTimestamp: null,
  receivedAt: Date.now(), tier: 'realtime', quality: 'realtime', provider: 'eastmoney', session: null,
});
const WIDE_SEARCH = {
  query: '0700',
  source: 'vendor',
  tookMs: 12,
  issue: null,
  results: [
    {
      instrument: { id: 'equity:HK:0700', displaySymbol: '0700.HK', vendorSymbol: '00700', name: 'Tencent Holdings', nameZh: '腾讯控股', assetType: 'equity', market: 'HK', exchange: 'HKEX', currency: 'HKD' },
      matchedOn: '0700.HK',
      quote: wideQuote('equity:HK:0700', 1234.56, -122.45, -9.02),
      status: null,
    },
    {
      instrument: { id: 'equity:JP:7203', displaySymbol: '7203.T', vendorSymbol: '7203', name: 'Toyota Motor Corporation', nameZh: '丰田汽车', assetType: 'equity', market: 'JP', exchange: 'TYO', currency: 'JPY' },
      matchedOn: '7203',
      quote: wideQuote('equity:JP:7203', 1234567, -45678, -3.56),
      status: null,
    },
  ],
};

test('portrait search palette: stubbed wide rows stay inside the sheet', async ({ page }) => {
  await page.route('**/api/search?*', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(WIDE_SEARCH) }));
  await page.setViewportSize({ width: 720, height: 1024 });
  await page.goto('/');
  await expect(page.locator('[data-index-card]').first()).toBeVisible({ timeout: 60_000 });
  await page.keyboard.press('Control+k');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.locator('input').first().fill('0700');
  await expect(dialog.locator('[data-search-row]').first()).toBeVisible({ timeout: 20_000 });
  expect(await dialog.locator('[data-search-row]').count()).toBe(2);
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect((box as { x: number; width: number }).x + (box as { width: number }).width).toBeLessThanOrEqual(721);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(721);
  await page.screenshot({ path: 'docs/evidence/search-portrait-720.png' });
});

test('portrait symbol picker (SearchPanel): HK$/JP¥ gutters hold at 720', async ({ page }) => {
  await page.route('**/api/search?*', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(WIDE_SEARCH) }));
  await page.setViewportSize({ width: 720, height: 1024 });
  await page.goto('/watchlist');
  await page.getByRole('button', { name: /Add symbol|添加证券/ }).first().click();
  const picker = page.locator('[data-testid="symbol-picker"]');
  await expect(picker).toBeVisible({ timeout: 15_000 });
  await picker.locator('input').first().fill('0700');
  const row = picker.locator('[data-picker-row="equity:HK:0700"]');
  await expect(row).toBeVisible({ timeout: 20_000 });
  // Picker rows show a price only (vc56 floor #4); the measure that matters
  // is that HK$ 1,234.56 fits its box and the row never scrolls sideways.
  const rm = await row.evaluate((el) => {
    const price = el.querySelector('.text-right') as HTMLElement;
    return {
      rowSw: el.scrollWidth, rowCw: el.clientWidth,
      priceClip: price.scrollWidth > price.clientWidth + 1,
      priceRight: price.getBoundingClientRect().right,
      priceText: price.textContent?.trim() ?? '',
    };
  });
  expect(rm.rowSw).toBeLessThanOrEqual(rm.rowCw + 1);
  expect(rm.priceClip, rm.priceText).toBe(false);
  expect(rm.priceRight).toBeLessThanOrEqual(721);
  // Vision review flagged a possible bleed past the modal card's rounded edge
  // — settle it in pixels: the price must sit INSIDE the dialog chrome.
  const dlg = await page.getByRole('dialog').boundingBox();
  expect(dlg).not.toBeNull();
  expect(rm.priceRight).toBeLessThanOrEqual((dlg as { x: number; width: number }).x + (dlg as { width: number }).width - 4);
  await page.screenshot({ path: 'docs/evidence/picker-portrait-720.png' });
});

test('portrait /search page: SearchPanel price/change gutters at 720', async ({ page }) => {
  await page.route('**/api/search?*', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(WIDE_SEARCH) }));
  await page.setViewportSize({ width: 720, height: 1024 });
  // /search?q= is the keyboard-less touch entry point; go straight to it.
  await page.goto('/search?q=0700');
  const row = page.locator('a[href*="equity%3AHK%3A0700"], a[href*="0700"]').first();
  await expect(row).toBeVisible({ timeout: 20_000 });
  const price = await row.locator('> div').nth(-2).boundingBox();
  const change = await row.locator('> div').nth(-1).boundingBox();
  expect(price, 'price box').not.toBeNull();
  expect(change, 'change box').not.toBeNull();
  expect(change!.x - (price!.x + price!.width), 'search gutter').toBeGreaterThanOrEqual(4);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(721);
  await page.screenshot({ path: 'docs/evidence/searchpage-portrait-720.png' });
});
