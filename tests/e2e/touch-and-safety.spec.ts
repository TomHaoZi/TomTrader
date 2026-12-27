import { expect, test } from '@playwright/test';

/**
 * Touch, failure and safety behaviour on the discovery pages: the heatmap,
 * the headline list, the tape and the settings status panel.
 */

test('heatmap: a click opens the tile and a failed load offers a retry', async ({ page }) => {
  await page.goto('/heatmap');
  const tiles = page.locator('[data-heatmap-tile]');
  await expect(tiles.first()).toBeVisible({ timeout: 90_000 });
  await tiles.first().click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  let fail = true;
  await page.route('**/api/heatmap?*', async (route) => {
    if (fail) {
      fail = false;
      await route.fulfill({ status: 500, json: { error: 'Injected heatmap failure' } });
      return;
    }
    await route.continue();
  });
  await page.reload();
  await expect(page.getByText('Injected heatmap failure')).toBeVisible();
  await expect(tiles).toHaveCount(0);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(tiles.first()).toBeVisible({ timeout: 90_000 });
});

test('news: only http(s) headlines become links', async ({ page }) => {
  const now = Date.now();
  const item = (id: string, title: string, url: string) => ({ id, title, publisher: 'Publisher', publishedAt: now, url, symbols: [], category: null, thumbnail: null, provider: 'eastmoney' });
  await page.route('**/api/news*', async (route) => {
    await route.fulfill({
      json: {
        items: [item('safe', 'Safe headline', 'https://example.com/story'), item('hostile', 'Hostile headline', 'javascript:alert(1)')],
        issue: null,
        generatedAt: now,
      },
    });
  });
  await page.goto('/news');
  const safe = page.locator('[data-news-item="safe"] a');
  await expect(safe).toHaveAttribute('href', 'https://example.com/story');
  await expect(safe).toHaveAttribute('target', '_blank');
  const rel = (await safe.getAttribute('rel')) ?? '';
  expect(rel).toContain('noopener');
  expect(rel).toContain('noreferrer');
  await expect(page.locator('[data-news-item="hostile"]')).toContainText('Hostile headline');
  await expect(page.locator('[data-news-item="hostile"] a')).toHaveCount(0);
});

test('the tape stops moving for reduced motion and for a hidden tab', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  const track = page.locator('.tape-track');
  await expect(track).toBeVisible({ timeout: 60_000 });
  await expect(track).toHaveCSS('animation-name', 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(track).not.toHaveCSS('animation-name', 'none');
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.locator('.tape-host[data-paused="true"]')).toHaveCount(1);
  await expect(track).toHaveCSS('animation-play-state', 'paused');
});

test('settings: the browser build says what it is, and a failed status request is retryable', async ({ page }) => {
  // The shell banner reads the same endpoint, so every status request fails
  // until the reader asks for a retry.
  let fail = true;
  await page.route('**/api/status', async (route) => {
    if (fail) {
      await route.fulfill({ status: 500, json: { error: 'Injected status failure' } });
      return;
    }
    await route.continue();
  });
  await page.goto('/settings');
  await expect(page.getByTestId('desktop-data-mode')).toContainText('Browser / tablet build');
  await expect(page.getByText('Injected status failure')).toBeVisible();
  await expect(page.getByText('Loading…')).toHaveCount(0);
  fail = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).first().click();
  await expect(page.getByText('Injected status failure')).toHaveCount(0);
  await expect(page.getByText('stream', { exact: true })).toBeVisible();
});
