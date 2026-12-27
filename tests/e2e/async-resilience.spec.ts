import { expect, test } from '@playwright/test';

// The browser suite uses an isolated, permanently labelled Demo database.
test('changing chart range cannot relabel old bars while the new response is pending', async ({ page }) => {
  await page.goto('/stocks/equity%3AUS%3AAAPL');
  await expect(page.locator('.chart-host')).toHaveAttribute('aria-label', / 3M chart,/);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/bars?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('range') === '1Y') await held;
    await route.continue();
  });
  try {
    await page.getByRole('button', { name: '1Y', exact: true }).click();
    await expect(page.getByRole('button', { name: '1Y', exact: true })).toHaveAttribute('aria-current', 'true');
    // The previous chart stays on screen (no flash) but is never relabelled as
    // the pending range; an updating pill tells the user a fetch is in flight.
    await expect(page.locator('.chart-host')).toHaveAttribute('aria-label', / 3M chart,/);
    await expect(page.locator('[data-testid="chart-updating"]')).toBeVisible();
  } finally { release(); }
  await expect(page.locator('.chart-host')).toHaveAttribute('aria-label', / 1Y chart,/);
  await expect(page.locator('[data-testid="chart-updating"]')).toHaveCount(0);
  await expect(page.locator('.chart-host canvas').first()).toBeVisible();
});

test('a failed range switch keeps the previous chart and offers a retry', async ({ page }) => {
  await page.goto('/stocks/equity%3AUS%3AAAPL');
  await expect(page.locator('.chart-host')).toHaveAttribute('aria-label', / 3M chart,/);
  let failNext = true;
  await page.route('**/api/bars?*', async (route) => {
    if (failNext && new URL(route.request().url()).searchParams.get('range') === '1Y') {
      failNext = false;
      await route.fulfill({ status: 500, json: { error: 'Injected bars failure' } });
      return;
    }
    await route.continue();
  });
  await page.getByRole('button', { name: '1Y', exact: true }).click();
  // A failed request must not read as "this instrument has no history": the
  // previous series stays, labelled as what it is, with the reason and a retry.
  await expect(page.locator('.chart-host')).toHaveAttribute('aria-label', / 3M chart,/);
  const alert = page.getByRole('alert').filter({ hasText: 'Refresh failed' });
  // Since the vc30 error contract the wire string is deliberately NOT shown;
  // a 500 reads as the localized sentence, and this assertion locks that the
  // replacement happened here too (the stale raw-text expectation rode red in
  // the vc34 evidence while the checkpoint claimed a green sweep).
  await expect(alert).toContainText('Something went wrong on our side');
  await expect(alert).not.toContainText('Injected bars failure');
  await alert.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.locator('.chart-host')).toHaveAttribute('aria-label', / 1Y chart,/);
  await expect(alert).toHaveCount(0);
});

test('the chart follows a viewport resize instead of keeping its first height', async ({ page }) => {
  await page.goto('/stocks/equity%3AUS%3AAAPL');
  const host = page.locator('.chart-host');
  await expect(host).toBeVisible();
  const first = (await host.boundingBox())!.height;
  await page.setViewportSize({ width: 1440, height: 620 });
  // Rotating a tablet changes the height without re-rendering React.
  await expect.poll(async () => (await host.boundingBox())!.height).toBeLessThan(first);
});

test('a dropped stream is rebuilt when the network returns', async ({ page }) => {
  // The hard drop, not the tab switch: a tablet losing Wi-Fi in an elevator.
  // The pill must report the loss, the backoff must rebuild the stream, and
  // the board must survive the gap — no reload, no dead numbers forever.
  await page.goto('/');
  const pill = page.getByTestId('connection-pill');
  await expect(pill).toHaveText('Connected', { timeout: 30_000 });
  await page.context().setOffline(true);
  // 'Reconnecting' or 'Disconnected'; either is the truth while the wire is out.
  await expect(pill).not.toHaveText('Connected', { timeout: 30_000 });
  await page.context().setOffline(false);
  await expect(pill).toHaveText('Connected', { timeout: 45_000 });
  // The board is still there after the outage, and the provider panel behind
  // the pill still answers — the health frame rides the rebuilt stream.
  await expect(page.locator('[data-index-card]').first()).toBeVisible();
  const res = await page.request.get('/api/status');
  expect(res.ok()).toBe(true);
});
