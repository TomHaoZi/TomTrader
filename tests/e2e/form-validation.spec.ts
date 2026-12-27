import { expect, test, type Page } from '@playwright/test';

/**
 * Client-side validation on the two forms that write user data.
 *
 * Both used to post `Number('')` / `Number('abc')` and then show the API's
 * English sentence. They now refuse in the browser, in the reader's language,
 * before any request leaves the tab.
 */

async function pickSymbol(page: Page) {
  await page.getByRole('dialog').getByRole('button', { name: 'Search instruments', exact: true }).click();
  const picker = page.locator('[data-testid="symbol-picker"]');
  await expect(picker).toBeVisible();
  await picker.locator('input').first().fill('AAPL');
  await picker.locator('[data-picker-row="equity:US:AAPL"]').click();
  await expect(picker).toHaveCount(0);
}

test('adding a holding refuses a blank cost and a non-positive quantity before writing', async ({ page }) => {
  let writes = 0;
  await page.route('**/api/portfolio', async (route) => {
    if (route.request().method() === 'POST') writes++;
    await route.continue();
  });
  await page.goto('/portfolio');
  await page.getByRole('button', { name: 'Add holding', exact: true }).first().click();
  await pickSymbol(page);
  const dialog = page.getByRole('dialog');

  // The default quantity is valid, the cost field starts blank.
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('Enter an average cost greater than zero.');

  await dialog.locator('[data-field="averageCost"]').fill('10');
  await dialog.locator('[data-field="quantity"]').fill('0');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('Enter a quantity greater than zero.');

  expect(writes).toBe(0);
});

test('a new alert refuses a non-numeric cooldown before writing', async ({ page }) => {
  let writes = 0;
  await page.route('**/api/alerts', async (route) => {
    if (route.request().method() === 'POST') writes++;
    await route.continue();
  });
  await page.goto('/alerts');
  await page.getByRole('button', { name: 'New alert', exact: true }).first().click();
  await pickSymbol(page);
  const dialog = page.getByRole('dialog');

  await dialog.locator('[data-field="threshold"]').fill('5');
  await dialog.locator('[data-field="cooldown"]').fill('abc');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('Cooldown must be a number between 0 and 1440.');

  expect(writes).toBe(0);
});

test('the trade ticket refuses a zero quantity before the order API sees a request', async ({ page }) => {
  // Tablet audit (2026-12-22): the ticket is the one form that moves money
  // (paper or not) — a tap must never turn '0' into a live POST.
  let orders = 0;
  await page.route('**/api/paper', async (route) => {
    if (route.request().method() === 'POST') orders++;
    await route.continue();
  });
  await page.goto('/trade');
  await page.locator('[data-testid="paper-pick-symbol"]').click();
  const picker = page.locator('[data-testid="symbol-picker"]');
  await expect(picker).toBeVisible();
  await picker.locator('input').first().fill('AAPL');
  await picker.locator('[data-picker-row="equity:US:AAPL"]').click();
  await expect(picker).toHaveCount(0);
  const qty = page.locator('[data-testid="paper-quantity"]');
  await expect(qty).toBeVisible({ timeout: 20_000 });
  await qty.fill('0');
  await page.getByRole('button', { name: /^Buy|^Sell/ }).last().click();
  await expect(page.locator('[data-testid="paper-feedback"]')).toContainText('Enter a quantity greater than zero.', { timeout: 10_000 });
  expect(orders).toBe(0);
});

test('a new alert refuses a non-numeric threshold before writing', async ({ page }) => {
  let writes = 0;
  await page.route('**/api/alerts', async (route) => {
    if (route.request().method() === 'POST') writes++;
    await route.continue();
  });
  await page.goto('/alerts');
  await page.getByRole('button', { name: 'New alert', exact: true }).first().click();
  await pickSymbol(page);
  const dialog = page.getByRole('dialog');

  await dialog.locator('[data-field="threshold"]').fill('abc');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('Enter a valid number for the alert level.');

  expect(writes).toBe(0);
});
