import { expect,test,type Page } from '@playwright/test';

/**
 * Tom Account — the built-in paper-trading account. Verified as a user
 * journey: default presence, real-quote market fill, resting limit order with
 * cancel, reset, and the Buy/Sell entry points on the instrument page.
 */

async function resetAccount(page: Page) {
  const res = await page.request.post('/api/paper', { data: { op: 'reset' } });
  expect(res.ok()).toBeTruthy();
}

test.describe('Tom Account paper trading', () => {
  test('is present by default, fills a market order at the real quote, and resets', async ({ page }) => {
    await resetAccount(page);
    await page.goto('/trade');
    await expect(page.getByRole('heading', { level: 1, name: /Paper Trading/i })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid="trade-page"]')).toBeVisible();
    await expect(page.getByText('Tom Account').first()).toBeVisible();
    await expect(page.getByText(/Paper trading only/i).first()).toBeVisible();
    await expect(page.locator('[data-testid="paper-equity"]')).toHaveText(/^\$[\d,]+\.\d{2}$/, { timeout: 30_000 });
    const equityAtRest = (await page.locator('[data-testid="paper-equity"]').innerText()).trim();
    // The USD wallet starts at its documented virtual balance.
    await expect(page.locator('[data-wallet-row="USD"]')).toContainText('$100,000.00');

    // Pick a symbol through the same search-backed picker the watchlist uses.
    await page.locator('[data-testid="paper-pick-symbol"]').click();
    const picker = page.locator('[data-testid="symbol-picker"]');
    await expect(picker).toBeVisible();
    await picker.locator('input').first().fill('AAPL');
    await picker.locator('[data-picker-row="equity:US:AAPL"]').click();

    await page.locator('[data-testid="paper-quantity"]').fill('2');
    await expect(page.locator('[data-testid="paper-submit"]')).toContainText(/Buy AAPL/i);
    await page.locator('[data-testid="paper-submit"]').click();
    await expect(page.locator('[data-testid="paper-feedback"]')).toContainText(/Filled 2 AAPL/i, { timeout: 30_000 });
    await expect(page.locator('[data-position-row="equity:US:AAPL"]')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid="paper-orders"]')).toContainText('AAPL');

    // Reset clears the simulated account back to its starting virtual cash.
    await page.locator('[data-testid="paper-reset"]').click();
    await page.getByRole('dialog').getByRole('button', { name: 'Reset account', exact: true }).click();
    await expect(page.locator('[data-position-row="equity:US:AAPL"]')).toHaveCount(0, { timeout: 30_000 });
    await expect(page.locator('[data-testid="paper-equity"]')).toHaveText(equityAtRest);
    await expect(page.locator('[data-wallet-row="USD"]')).toContainText('$100,000.00');
  });

  test('rests a limit order that does not cross, then cancels it', async ({ page }) => {
    await resetAccount(page);
    await page.goto('/trade?symbol=equity%3AUS%3AAAPL&side=buy');
    await expect(page.locator('[data-testid="trade-page"]')).toBeVisible({ timeout: 30_000 });
    await page.getByRole('radio', { name: /^Limit$/i }).click();
    await page.locator('[data-testid="paper-quantity"]').fill('1');
    await page.locator('[data-testid="paper-limit-price"]').fill('0.01');
    await page.locator('[data-testid="paper-submit"]').click();
    await expect(page.locator('[data-testid="paper-feedback"]')).toContainText(/resting/i, { timeout: 30_000 });
    await expect(page.locator('[data-testid="paper-open-orders"]')).toContainText('AAPL');
    await page.locator('[data-testid="paper-cancel"]').click();
    await expect(page.locator('[data-testid="paper-feedback"]')).toContainText(/cancelled/i, { timeout: 30_000 });
    await expect(page.locator('[data-testid="paper-open-orders"]')).toHaveCount(0);
    await resetAccount(page);
  });

  test('supports Enter-to-submit, limit prefill, quick sizing and sell from a position row', async ({ page }) => {
    await resetAccount(page);
    await page.goto('/trade?symbol=equity%3AUS%3AAAPL&side=buy');
    await expect(page.locator('[data-testid="trade-page"]')).toBeVisible({ timeout: 30_000 });
    // Max is enabled only once a live quote and wallet are known.
    await expect(page.locator('[data-testid="paper-qty-max"]')).toBeEnabled({ timeout: 30_000 });

    // Switching to a limit order pre-fills the last real price.
    await page.getByRole('radio', { name: /^Limit$/i }).click();
    await expect(page.locator('[data-testid="paper-limit-price"]')).not.toHaveValue('');
    await page.getByRole('radio', { name: /^Market$/i }).click();

    // Enter in the quantity field submits the form.
    const qty = page.locator('[data-testid="paper-quantity"]');
    await qty.fill('1');
    await qty.press('Enter');
    await expect(page.locator('[data-testid="paper-feedback"]')).toContainText(/Filled 1 AAPL/i, { timeout: 30_000 });

    // The position row's Sell action selects the symbol + sell side and sizes Max to the holding.
    const row = page.locator('[data-position-row="equity:US:AAPL"]');
    await expect(row).toBeVisible({ timeout: 30_000 });
    await row.locator('[data-testid="paper-position-trade"]').click();
    await expect(page.locator('[data-testid="paper-sell"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-testid="paper-submit"]')).toContainText(/Sell AAPL/i);
    await page.locator('[data-testid="paper-qty-max"]').click();
    await expect(qty).toHaveValue('1');
    await page.locator('[data-testid="paper-submit"]').click();
    await expect(page.locator('[data-testid="paper-feedback"]')).toContainText(/Filled 1 AAPL/i, { timeout: 30_000 });
    await expect(row).toHaveCount(0, { timeout: 30_000 });
    await resetAccount(page);
  });

  test('instrument page exposes Buy and Sell links into the ticket', async ({ page }) => {
    await page.goto('/stocks/equity%3AUS%3AAAPL');
    await expect(page.locator('[data-testid="buy-button"]')).toBeVisible({ timeout: 45_000 });
    await expect(page.locator('[data-testid="sell-button"]')).toBeVisible();
    await page.locator('[data-testid="buy-button"]').click();
    await expect(page).toHaveURL(/\/trade\?symbol=equity%3AUS%3AAAPL&side=buy/);
    await expect(page.locator('[data-testid="trade-page"]')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid="paper-submit"]')).toContainText(/Buy AAPL/i);
  });
});
