import { expect, test } from '@playwright/test';

/**
 * vc43 motion + loading-shape contracts:
 * - a block that is still fetching shows a SHAPE (the skeleton), not a lone
 *   spinner floating in an empty panel;
 * - everything animated here is silent under prefers-reduced-motion;
 * - heatmap tiles carry their settle-in class only when motion is allowed.
 */
const slow = (pathname: string, ms: number) =>
  async (route: import('@playwright/test').Route) => {
    await new Promise((r) => setTimeout(r, ms));
    await route.continue();
  };

test('a slow movers load paints skeleton shapes, then real rows', async ({ page }) => {
  await page.route((url) => url.pathname === '/api/movers', slow('/api/movers', 1500));
  await page.goto('/explore');
  await expect(page.locator('[data-skeleton]').first()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-skeleton]')).toHaveCount(0, { timeout: 30_000 });
});

test('skeleton shimmer is static under reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route((url) => url.pathname === '/api/movers', slow('/api/movers', 1500));
  await page.goto('/explore');
  const bar = page.locator('[data-skeleton] .sk-shimmer').first();
  await expect(bar).toBeVisible({ timeout: 30_000 });
  const anim = await bar.evaluate((el) => getComputedStyle(el).animationName);
  expect(anim).toBe('none');
});

test('heatmap tiles enter with motion — and enter without it when asked', async ({ page }) => {
  await page.goto('/heatmap');
  const tile = page.locator('[data-heatmap-tile]').first();
  await expect(tile).toBeVisible({ timeout: 60_000 });
  await expect(tile).toHaveClass(/heatmap-tile-enter/);
  await expect(tile).toHaveClass(/transition-\[/);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/heatmap');
  const calm = page.locator('[data-heatmap-tile]').first();
  await expect(calm).toBeVisible({ timeout: 60_000 });
  await expect(calm).not.toHaveClass(/heatmap-tile-enter/);
});

test('the home board paints shaped skeletons while the first overview is in flight', async ({ page }) => {
  await page.route((url) => url.pathname === '/api/overview', async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await page.goto('/');
  await expect(page.locator('[data-overview-skeleton]')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-overview-skeleton]')).toHaveCount(0, { timeout: 30_000 });
});

test('the news list shimmers while headlines load', async ({ page }) => {
  await page.route((url) => url.pathname === '/api/news', async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await page.goto('/news');
  await expect(page.locator('[data-skeleton]').first()).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(2200); // let the delayed wire answer
  await expect(page.locator('[data-skeleton]')).toHaveCount(0, { timeout: 30_000 });
});

test('the chart glides in with data — and does not under reduced motion', async ({ page }) => {
  await page.goto('/stocks/equity%3AUS%3AAAPL');
  await expect(page.locator('.chart-host.chart-draw')).toBeVisible({ timeout: 60_000 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/stocks/equity%3AUS%3AAAPL');
  await expect(page.locator('.chart-host')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('.chart-host.chart-draw')).toHaveCount(0);
});
