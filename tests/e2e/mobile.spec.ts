import { expect,test,type Page } from '@playwright/test';

/**
 * Phone layout is a different information architecture, not a squeezed desktop
 * one: bottom tabs, one column, full-width chart. The assertion that matters
 * most is the one that always breaks — horizontal overflow.
 */
async function overflowOf(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

test.describe('phone', () => {
  test('overview: bottom tabs, no sideways scroll, data visible', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('[data-testid="mobile-tabs"]')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-index-card]').first()).toBeVisible({ timeout: 60_000 });
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
    const row = await page.locator('[data-index-card]').first().boundingBox();
    const price = await page.locator('[data-index-card]').first().locator('[data-price]').boundingBox();
    expect(price!.x + price!.width).toBeLessThanOrEqual(390);
    expect(row!.width).toBeLessThanOrEqual(390);
    const main = await page.locator('main').boundingBox();
    expect(main?.width).toBeGreaterThan(380);
  });

  test('stock detail: full-width chart, no sideways scroll', async ({ page }) => {
    await page.goto('/stocks/equity%3AUS%3AAAPL');
    await expect(page.locator('canvas').first()).toBeVisible({ timeout: 60_000 });
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
    const box = await page.locator('canvas').first().boundingBox();
    expect(box && box.width > 250).toBeTruthy();
    const chart = await page.locator('.chart-host').boundingBox();
    expect(chart && chart.width >= 320).toBeTruthy();
    // There is no hover on a phone, so the legend must not ask for one.
    await expect(page.getByText('tap for a bar')).toBeVisible();
  });

  test('heatmap: a large tile opens on one tap, a small tile on the second', async ({ page }) => {
    await page.goto('/heatmap');
    await expect(page.locator('[data-heatmap-tile]').first()).toBeVisible({ timeout: 90_000 });
    const large = page.locator('[data-heatmap-tile][data-tile-size="large"]').first();
    const small = page.locator('[data-heatmap-tile][data-tile-size="small"]').first();
    await expect(large).toBeVisible();
    await expect(small).toBeVisible();
    // A tile big enough to hit on purpose opens at once.
    await large.tap();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // A small tile would open on a tap that was meant for scrolling, and there
    // is no hover to read the numbers first, so its first tap only shows detail.
    await small.tap();
    await expect(small).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await small.tap();
    await expect(page.getByRole('dialog')).toBeVisible();
  });

  test('every other page fits the viewport', async ({ page }) => {
    for (const path of ['/watchlist', '/heatmap', '/clock', '/portfolio', '/alerts', '/news', '/settings']) {
      await page.goto(path);
      await expect(page.locator('main')).toBeVisible();
      await page.waitForTimeout(600);
      expect(await overflowOf(page), `horizontal overflow on ${path}`).toBeLessThanOrEqual(1);
    }
  });

  test('the price convention still applies on a narrow screen', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('radio', { name: /Red up/ }).click();
    await expect(page.locator('html')).toHaveAttribute('data-price-convention', 'cn');
    await page.getByRole('radio', { name: /Green up/ }).click();
  });

  test('trade: the wallets table scrolls inside its card instead of pushing the page', async ({ page }) => {
    await page.goto('/trade');
    const wallets = page.getByTestId('paper-wallets');
    await expect(wallets).toBeVisible({ timeout: 30_000 });
    expect(await wallets.evaluate((el) => getComputedStyle(el).overflowX)).toBe('auto');
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
  });
});
