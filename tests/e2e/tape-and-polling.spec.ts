import { expect, test } from '@playwright/test';

test('the tape opens the instrument it names and keeps its loop copy out of the tab order', async ({ page }) => {
  await page.goto('/');
  const track = page.locator('.tape-track');
  await expect(track).toBeVisible({ timeout: 60_000 });
  // The strip is rendered twice for a seamless loop.
  const copies = track.locator('> div');
  await expect(copies).toHaveCount(2);
  const firstCopy = copies.nth(0).locator('a');
  const secondCopy = copies.nth(1).locator('a');
  const perCopy = await firstCopy.count();
  expect(perCopy).toBeGreaterThanOrEqual(4);
  await expect(secondCopy).toHaveCount(perCopy);
  for (let i = 0; i < perCopy; i++) {
    await expect(secondCopy.nth(i)).toHaveAttribute('aria-hidden', 'true');
    await expect(secondCopy.nth(i)).toHaveAttribute('tabindex', '-1');
  }
  await expect(firstCopy.first()).not.toHaveAttribute('tabindex', '-1');

  // Hovering pauses the strip, which is what makes a moving link clickable.
  await page.locator('.tape-host').hover();
  const href = await firstCopy.first().getAttribute('href');
  expect(href).toMatch(/^\/stocks\//);
  await firstCopy.first().click();
  await expect(page).toHaveURL(new RegExp(href!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('closing the tape persists, and Settings brings it back', async ({ page }) => {
  await page.goto('/');
  const host = page.locator('.tape-host');
  await expect(host).toBeVisible({ timeout: 60_000 });
  await host.hover();
  await host.getByRole('button', { name: 'Hide tape' }).click();
  await expect(host).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.tape-host')).toHaveCount(0);
  await page.goto('/settings');
  await page.getByRole('radio', { name: 'Shown', exact: true }).click();
  await page.goto('/');
  await expect(page.locator('.tape-host')).toBeVisible({ timeout: 60_000 });
});

test('the pause control is reachable from the keyboard and the choice is stored', async ({ page }) => {
  await page.goto('/');
  const host = page.locator('.tape-host');
  await expect(host).toBeVisible({ timeout: 60_000 });
  const pause = page.getByTestId('tape-pause');
  // A toggle button keeps one label and reports its state through aria-pressed.
  await expect(pause).toHaveAttribute('aria-label', 'Pause tape');
  await expect(pause).toHaveAttribute('aria-pressed', 'false');
  await pause.focus();
  await expect(pause.locator('..')).toHaveCSS('opacity', '1');
  await pause.click();
  await expect(pause).toHaveAttribute('aria-pressed', 'true');
  await expect(host).toHaveAttribute('data-paused', 'true');
  await expect(page.locator('.tape-track')).toHaveCSS('animation-play-state', 'paused');
  await page.reload();
  await expect(page.locator('.tape-host')).toHaveAttribute('data-paused', 'true');
});

test('pausing and hiding the tape are independent choices', async ({ page }) => {
  await page.goto('/');
  const host = page.locator('.tape-host');
  await expect(host).toBeVisible({ timeout: 60_000 });
  await page.getByTestId('tape-pause').click();
  await host.hover();
  await host.getByRole('button', { name: 'Hide tape' }).click();
  await expect(host).toHaveCount(0);
  await page.goto('/settings');
  await page.getByRole('radio', { name: 'Shown', exact: true }).click();
  await page.goto('/');
  // Bringing the strip back does not decide whether it moves: it is still the
  // reader's paused strip, and says so.
  await expect(page.locator('.tape-host')).toHaveAttribute('data-paused', 'true');
  await expect(page.getByTestId('tape-pause')).toHaveAttribute('aria-pressed', 'true');
});

test('settings pauses and resumes the tape, and says when the choice cannot be made', async ({ page }) => {
  await page.goto('/settings');
  const motion = page.getByRole('radiogroup', { name: 'Tape motion' });
  await motion.getByRole('radio', { name: 'Paused' }).click();
  await page.goto('/');
  await expect(page.locator('.tape-host')).toHaveAttribute('data-paused', 'true');
  await page.goto('/settings');
  await motion.getByRole('radio', { name: 'Scrolling' }).click();
  await page.goto('/');
  await expect(page.locator('.tape-host')).not.toHaveAttribute('data-paused', 'true');

  // With the strip hidden there is nothing to pause, and the row says so.
  await page.goto('/settings');
  await page.getByRole('radiogroup', { name: 'Index ticker tape' }).getByRole('radio', { name: 'Hidden' }).click();
  await expect(motion.getByRole('radio', { name: 'Paused' })).toBeDisabled();
  await expect(page.getByText('The strip is hidden. Show it to choose whether it scrolls.')).toBeVisible();
});

test('with reduced motion the settings say the strip does not move, and the choice is disabled', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/settings');
  const motion = page.getByRole('radiogroup', { name: 'Tape motion' });
  await expect(motion.getByRole('radio', { name: 'Paused' })).toBeDisabled();
  await expect(motion.getByRole('radio', { name: 'Scrolling' })).toBeDisabled();
  await expect(page.getByText('Your system asks for reduced motion, so the strip does not move. Pausing changes nothing.')).toBeVisible();
});

test('the alerts page stops polling while hidden and catches up on return', async ({ page }) => {
  let reads = 0;
  await page.route('**/api/alerts', async (route) => {
    if (route.request().method() === 'GET') reads += 1;
    await route.continue();
  });
  await page.goto('/alerts');
  await expect.poll(() => reads).toBeGreaterThanOrEqual(1);
  const before = reads;
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(17_000); // longer than the fifteen-second interval
  expect(reads).toBe(before);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => reads).toBeGreaterThan(before);
});
