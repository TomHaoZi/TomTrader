import { expect, test } from '@playwright/test';

const ticket = '/trade?symbol=equity%3AUS%3AAAPL&side=buy';
const buy = { op: 'place', instrumentId: 'equity:US:AAPL', type: 'market', side: 'buy', quantity: 1.23456 };

test.beforeEach(async ({ request }) => {
  const status = await (await request.get('/api/status')).json();
  expect(status.demoMode).toBe(true);
  expect((await (await request.post('/api/paper', { data: { op: 'reset' } })).json()).ok).toBe(true);
});

test('a lost response and manual retry produce one fill only', async ({ page, request }) => {
  let lost = false;
  const ids: string[] = [];
  await page.route('**/api/paper', async route => {
    ids.push(route.request().postDataJSON().requestId);
    if (lost) return route.continue();
    lost = true;
    const result = await (await route.fetch()).json();
    expect(result.order.status).toBe('filled');
    await route.abort('failed');
  });
  await page.goto(ticket);
  await page.getByTestId('paper-quantity').fill('2');
  await page.getByTestId('paper-submit').click();
  await expect(page.getByTestId('paper-feedback')).toContainText('not confirmed');
  await page.getByTestId('paper-submit').click();
  await expect(page.getByTestId('paper-feedback')).toContainText('Filled 2 AAPL');
  expect(ids[0]).toBeTruthy();
  expect(ids).toEqual([ids[0], ids[0]]);
  const { summary } = await (await request.get('/api/paper')).json();
  expect(summary.orders).toHaveLength(1);
  expect(summary.positions[0].quantity).toBe(2);
});

test('pending ticket is locked; changing side or symbol clears the old size', async ({ page }) => {
  let resolve!: () => void;
  const hold = new Promise<void>(done => { resolve = done; });
  let posts = 0;
  await page.route('**/api/paper', async route => { posts++; await hold; await route.continue(); });
  await page.goto(ticket);
  const qty = page.getByTestId('paper-quantity');
  await qty.fill('2');
  await qty.press('Enter');
  try {
    await expect(qty).toBeDisabled();
    await expect(page.getByTestId('paper-change')).toBeDisabled();
    await expect(page.getByTestId('paper-sell')).toBeDisabled();
    await expect(page.getByLabel('Display currency')).toBeDisabled();
    await page.getByTestId('paper-ticket').evaluate(form => (form as HTMLFormElement).requestSubmit());
  } finally { resolve(); }
  await expect(page.getByTestId('paper-feedback')).toContainText('Filled 2 AAPL');
  expect(posts).toBe(1);
  await qty.fill('100');
  await page.getByTestId('paper-sell').click();
  await expect(qty).toHaveValue('');
  await qty.fill('2');
  await page.getByTestId('paper-change').click();
  const picker = page.getByTestId('symbol-picker');
  const input = picker.locator('input');
  await expect(input).toBeFocused();
  await page.keyboard.type('MSFT');
  await expect(picker.locator('[data-picker-row="equity:US:MSFT"]')).toBeVisible();
  await expect(input).toBeFocused();
  await input.press('Enter');
  await expect(page.getByTestId('paper-submit')).toContainText('Sell MSFT');
  await expect(qty).toHaveValue('');
  expect(posts).toBe(1);
});

test('cancel and reset failures never claim success; a fractional Max sale closes the position', async ({ page, request }) => {
  await request.post('/api/paper', { data: buy });
  await request.post('/api/paper', { data: { ...buy, type: 'limit', limitPrice: 0.01 } });
  await page.goto(ticket);
  await page.route('**/api/paper', route => route.fulfill({ status: 503, json: { error: 'unavailable' } }));
  await page.getByTestId('paper-cancel').click();
  await expect(page.getByTestId('paper-feedback')).toContainText('Cancellation not confirmed');
  await expect(page.getByTestId('paper-open-orders')).toContainText('AAPL');
  await page.getByTestId('paper-reset').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Reset account' }).click();
  await expect(page.getByTestId('paper-feedback')).toContainText('Reset not confirmed');
  await page.unroute('**/api/paper');
  await page.getByTestId('paper-position-trade').click();
  await page.getByTestId('paper-qty-max').click();
  await expect(page.getByTestId('paper-quantity')).toHaveValue('1.23456');
  await page.getByTestId('paper-submit').click();
  await expect(page.getByTestId('paper-positions')).toHaveCount(0);
});

test('positions, cancel and order values stay visible across rail widths', async ({ page, request }, testInfo) => {
  await request.post('/api/paper', { data: buy });
  await request.post('/api/paper', { data: { ...buy, type: 'limit', side: 'sell', quantity: 0.25, limitPrice: 99999 } });
  await page.goto(ticket);
  await expect(page.getByTestId('paper-qty-max')).toBeEnabled();
  await page.getByTestId('paper-position-trade').click();
  await page.getByTestId('paper-qty-max').click();
  await expect(page.getByTestId('paper-quantity')).toHaveValue('0.98456');
  for (const width of [1440, 1280, 1024, 720, 390, 320]) {
    await page.setViewportSize({ width, height: 960 });
    const overflow = await page.evaluate(() => [...document.querySelectorAll('.trade-table, .trade-ticket, .trade-metrics p, .trade-table tbody tr')].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.tagName + el.className));
    expect(overflow, `width ${width}`).toEqual([]);
    for (const id of ['paper-cancel', 'paper-position-trade']) {
      const btn = page.getByTestId(id);
      await expect(btn).toBeVisible();
      expect(await btn.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const symbol = el.closest('tr')!.querySelector('td:first-child')!.getBoundingClientRect();
        return rect.left >= symbol.right && rect.right <= el.closest('section')!.getBoundingClientRect().right;
      }), `${id} overlaps symbol or escapes card at ${width}`).toBe(true);
    }
    if (width <= 720) {
      const position = page.getByTestId('paper-positions');
      expect(await position.locator('td[data-label]').first().evaluate(el => getComputedStyle(el, '::before').content)).toContain('Qty');
      expect((await position.boundingBox())!.y).toBeGreaterThan((await page.getByTestId('paper-ticket').boundingBox())!.y);
    }
    if ([390, 1440].includes(width)) {
      await page.locator('main').evaluate(el => el.scrollTo({ top: 0, behavior: 'instant' }));
      await page.screenshot({ path: testInfo.outputPath(`trade-${width}.png`), animations: 'disabled' });
    }
  }
});


test('Chinese ticket: sell from details, size against reserved shares, cancel and restore the full size', async ({ page, request }, testInfo) => {
  await request.post('/api/paper', { data: { ...buy, quantity: 10 } });
  await request.post('/api/paper', { data: { ...buy, type: 'limit', side: 'sell', quantity: 2, limitPrice: 99999 } });
  await page.goto('/settings');
  await page.getByRole('radio', { name: '简体中文' }).click();
  await page.goto('/stocks/equity%3AUS%3AAAPL');
  await page.getByTestId('sell-button').click();
  await expect(page.getByTestId('paper-submit')).toContainText('卖出 AAPL');
  const qty = page.getByTestId('paper-quantity');
  await page.getByTestId('paper-qty-50').click();
  await expect(qty).toHaveValue('4');
  await page.getByTestId('paper-qty-max').click();
  await expect(qty).toHaveValue('8');
  await page.screenshot({ path: testInfo.outputPath('trade-zh.png'), animations: 'disabled' });
  await page.getByTestId('paper-cancel').click();
  await expect(page.getByTestId('paper-feedback')).toHaveText('已撤单。');
  await page.getByTestId('paper-qty-max').click();
  await expect(qty).toHaveValue('10');
  await page.getByTestId('paper-submit').click();
  await expect(page.getByTestId('paper-positions')).toHaveCount(0);
  await expect(page.getByTestId('paper-feedback')).toContainText('已成交 10 AAPL');
});
