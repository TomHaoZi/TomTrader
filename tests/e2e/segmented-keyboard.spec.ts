import { expect, test } from '@playwright/test';

/**
 * A radiogroup is one tab stop with arrow-key movement. Every option used to
 * be tabbable and the arrows did nothing, so a keyboard user had to tab through
 * a whole toolbar of segments to get past one control.
 */
test('a segmented control is one tab stop and moves with the arrow keys', async ({ page }) => {
  await page.goto('/settings');
  const theme = page.getByRole('radiogroup', { name: 'Theme' });
  const light = theme.getByRole('radio', { name: 'Light', exact: true });
  const dark = theme.getByRole('radio', { name: 'Dark', exact: true });
  const system = theme.getByRole('radio', { name: 'System', exact: true });

  await expect(light).toHaveAttribute('aria-checked', 'true');
  await expect(light).toHaveAttribute('tabindex', '0');
  await expect(dark).toHaveAttribute('tabindex', '-1');
  await expect(system).toHaveAttribute('tabindex', '-1');

  await light.focus();
  await page.keyboard.press('ArrowRight');
  await expect(dark).toHaveAttribute('aria-checked', 'true');
  await expect(dark).toBeFocused();
  await expect(page.locator('html')).toHaveClass(/dark/);

  await page.keyboard.press('End');
  await expect(system).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Home');
  await expect(light).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('ArrowLeft');
  await expect(system).toHaveAttribute('aria-checked', 'true');
  await expect(system).toBeFocused();

  // One tab stop: Tab leaves the group instead of walking its options.
  await page.keyboard.press('Tab');
  await expect(theme.locator(':focus')).toHaveCount(0);
});
