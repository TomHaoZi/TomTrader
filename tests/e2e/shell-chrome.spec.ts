import { devices, expect, test, type Page } from '@playwright/test';

/**
 * Shell chrome that has to know what kind of device it is on.
 *
 * The search hint printed ⌘K on every machine, including Android tablets that
 * have no ⌘ key and no keyboard to press it with. The context panel could be
 * hidden but never brought back. The tape's hide button only appeared on hover,
 * which a touch screen never produces.
 */

async function withPlatform(page: Page, platform: string) {
  await page.addInitScript((platform) => {
    Object.defineProperty(navigator, 'platform', { get: () => platform, configurable: true });
    Object.defineProperty(navigator, 'userAgentData', { value: undefined, configurable: true });
  }, platform);
}

function searchBox(page: Page) {
  return page.getByRole('link', { name: 'Search instruments' }).first();
}

test.describe('keyboard shortcut hint', () => {
  test('macOS is shown ⌘K', async ({ page }) => {
    await withPlatform(page, 'MacIntel');
    await page.goto('/');
    await expect(searchBox(page).locator('kbd')).toHaveText(['⌘', 'K']);
  });

  test('Windows and Linux are shown Ctrl+K', async ({ page }) => {
    await withPlatform(page, 'Win32');
    await page.goto('/');
    await expect(searchBox(page).locator('kbd')).toHaveText(['Ctrl', 'K']);
  });

  test('the command palette legend appears only where a keyboard exists', async ({ page }) => {
    await withPlatform(page, 'MacIntel');
    await page.goto('/');
    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(dialog.getByText('to select')).toBeVisible();
    await expect(dialog.getByText('to close')).toBeVisible();
  });
});

test.describe('touch tablet', () => {
  // A tablet in landscape: wide enough for the full search box, no keyboard.
  // `devices['Pixel 5']` is unpacked by hand because its `defaultBrowserType`
  // cannot be set inside a describe group.
  test.use({
    userAgent: devices['Pixel 5'].userAgent,
    deviceScaleFactor: devices['Pixel 5'].deviceScaleFactor,
    isMobile: true,
    hasTouch: true,
    viewport: { width: 1100, height: 800 },
  });

  test('a touch device is shown no keyboard shortcut', async ({ page }) => {
    await page.goto('/');
    await expect(searchBox(page)).toBeVisible();
    await expect(searchBox(page).locator('kbd')).toHaveCount(0);
  });

  test('the command palette hides the key legend from a finger', async ({ page }) => {
    await page.goto('/');
    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog');
    // The palette can still be summoned — a tablet with a keyboard is a real
    // device — but its footer must not advertise keys this finger cannot press.
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(dialog.getByText('to select')).toHaveCount(0);
    await expect(dialog.getByText('to close')).toHaveCount(0);
  });

  test('the order form does not hint Enter at a finger', async ({ page }) => {
    await page.goto('/trade');
    // The pill (and the submit button's title) name a key this device has no
    // way to press; `getByText` would also read a title attribute, so the
    // assertion targets the pill's own text.
    await expect(page.getByText('Enter submits ↵')).toHaveCount(0);
    await expect(page.locator('[data-testid="paper-submit"]')).not.toHaveAttribute('title', /Enter/);
  });

  test('the tape controls are visible without a hover', async ({ page }) => {
    await page.goto('/');
    const hide = page.getByRole('button', { name: 'Hide tape' });
    await expect(hide).toBeVisible({ timeout: 30_000 });
    // A touch screen never produces a hover, so the group does not fade here.
    await expect(hide.locator('..')).toHaveCSS('opacity', '1');
  });
});

test.describe('mouse pointer', () => {
  test('the tape controls are revealed by hover and by keyboard focus', async ({ page }) => {
    await page.goto('/');
    const hide = page.getByRole('button', { name: 'Hide tape' });
    await expect(hide).toBeVisible({ timeout: 30_000 });
    // The controls share one group; the group is what fades.
    const group = hide.locator('..');
    await page.mouse.move(700, 500);
    await expect(group).toHaveCSS('opacity', '0');
    await page.locator('.tape-host').hover();
    await expect(group).toHaveCSS('opacity', '1');
    await page.mouse.move(700, 500);
    await expect(group).toHaveCSS('opacity', '0');
    await hide.focus();
    await expect(group).toHaveCSS('opacity', '1');
  });
});

test.describe('context panel', () => {
  test('can be brought back after it is hidden', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: 'Hide context panel' }).click();
    await expect(page.getByRole('button', { name: 'Show context panel' })).toBeVisible();
    await page.getByRole('button', { name: 'Show context panel' }).click();
    await expect(page.getByRole('button', { name: 'Hide context panel' })).toBeVisible();
  });
});
