import { expect, test } from '@playwright/test';
import { overflowOf, smallControls } from './helpers/tablet-audit';

/**
 * Tablet ergonomics — a coarse pointer on a large screen, in both orientations
 * (the Xiaomi Pad 6 Pro the reader uses: 1280×800 landscape, 800×1280
 * portrait).
 *
 * A mouse hides three things: a control that only exists on hover, a hit area
 * too small for a fingertip, and a layout that was tuned for one orientation
 * and now needs sideways scrolling. Every page is measured in both
 * orientations; the offenders are printed, because "some button is small" is
 * not a failure anyone can act on. The populated state — rows with buttons in
 * them — is measured by `populated.spec.ts`.
 */

const PAGES = ['/', '/watchlist', '/portfolio', '/trade', '/markets', '/explore', '/clock', '/alerts', '/news', '/settings', '/stocks/equity%3AUS%3AAAPL'];

function urlPattern(href: string): RegExp {
  return new RegExp(href.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}

test.describe('tablet', () => {
  test('every page fits both orientations and offers fingertip-sized controls', async ({ page }) => {
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    const problems: string[] = [];
    for (const orientation of [{ name: 'landscape', viewport: { width: 1280, height: 800 } }, { name: 'portrait', viewport: { width: 800, height: 1280 } }]) {
      await page.setViewportSize(orientation.viewport);
      for (const path of PAGES) {
        await page.goto(path);
        await expect(page.locator('main')).toBeVisible();
        await page.waitForTimeout(1500); // hydration and the first data frame
        const overflow = await overflowOf(page);
        if (overflow > 1) problems.push(`${path} (${orientation.name}): horizontal overflow of ${overflow}px`);
        for (const offender of await smallControls(page)) {
          problems.push(`${path} (${orientation.name}): ${offender.tag} "${offender.label}" ${offender.width}×${offender.height}${offender.testid ? ` [${offender.testid}]` : ''} .${offender.className}`);
        }
      }
    }
    // One assertion for the whole sweep: a reader fixing the first page should
    // not have to rerun the audit to learn about the second.
    expect(problems, `tablet ergonomics problems:\n${problems.join('\n')}`).toEqual([]);
  });

  test('the tape can be stopped with a finger, and a stopped link can be tapped', async ({ page }) => {
    await page.goto('/');
    const host = page.locator('.tape-host');
    await expect(host).toBeVisible({ timeout: 60_000 });
    const pause = page.getByTestId('tape-pause');
    // There is no hover here, so the control is simply there — not an
    // invisible tap target waiting for a pointer that never comes.
    await expect(pause).toBeVisible();
    expect(await pause.evaluate((el) => getComputedStyle(el.parentElement as Element).opacity)).toBe('1');
    await expect(pause).toHaveAttribute('aria-pressed', 'false');
    await expect(host).not.toHaveAttribute('data-paused', 'true');

    await pause.tap();
    await expect(pause).toHaveAttribute('aria-pressed', 'true');
    await expect(host).toHaveAttribute('data-paused', 'true');
    await expect(page.locator('.tape-track')).toHaveCSS('animation-play-state', 'paused');

    // The strip is still now, so the link a finger is aimed at stays where it
    // was aimed. Tap it where it is, the way a finger does.
    const target = await page.evaluate(() => {
      const box = document.querySelector('.tape-host')?.getBoundingClientRect();
      if (!box) return null;
      for (const link of document.querySelectorAll<HTMLAnchorElement>('.tape-track > div:not([aria-hidden]) a')) {
        const rect = link.getBoundingClientRect();
        if (rect.left >= box.left + 8 && rect.right <= box.right - 72) {
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, href: link.getAttribute('href') };
        }
      }
      return null;
    });
    expect(target).not.toBeNull();
    await page.touchscreen.tap(target!.x, target!.y);
    await expect(page).toHaveURL(urlPattern(target!.href!));

    // The choice is stored, and it is not undone by a reload.
    await page.goto('/');
    await expect(page.locator('.tape-host')).toHaveAttribute('data-paused', 'true');
    await page.getByTestId('tape-pause').tap();
    await expect(page.locator('.tape-host')).not.toHaveAttribute('data-paused', 'true');
    await page.reload();
    await expect(page.locator('.tape-host')).not.toHaveAttribute('data-paused', 'true');
  });

  test('a reader who asked for reduced motion is not offered a pause that does nothing', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/');
    await expect(page.locator('.tape-track')).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('.tape-track')).toHaveCSS('animation-name', 'none');
    await expect(page.getByTestId('tape-pause')).toHaveCount(0);
    await expect(page.getByTestId('tape-hide')).toHaveCount(1);
  });

  test('watchlist rows can be reordered with a finger, without dragging', async ({ page }) => {
    await page.goto('/watchlist');
    const rows = page.locator('[data-testid="watchlist-table"] tbody tr');
    await expect(rows.first()).toBeVisible({ timeout: 60_000 });
    const symbolOf = (index: number) => rows.nth(index).locator('td').nth(1).innerText();
    const first = await symbolOf(0);
    const second = await symbolOf(1);
    expect(first).not.toBe(second);

    // The first row cannot go up and the last cannot go down, and each says so
    // instead of offering a move that would not change anything.
    await expect(rows.first().getByRole('button', { name: 'Already the first row' })).toBeDisabled();
    await expect(rows.last().getByRole('button', { name: 'Already the last row' })).toBeDisabled();

    await rows.nth(0).getByRole('button', { name: 'Move down' }).tap();
    await expect.poll(() => symbolOf(0)).toBe(second);
    await page.reload();
    await expect(rows.first()).toBeVisible({ timeout: 60_000 });
    expect(await symbolOf(0)).toBe(second);
    expect(await symbolOf(1)).toBe(first);

    await rows.nth(1).getByRole('button', { name: 'Move up' }).tap();
    await expect.poll(() => symbolOf(0)).toBe(first);
  });

  test('the clock lanes print their session windows as text', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-12-22T03:00:00Z'));
    await page.goto('/clock');
    const lane = page.locator('[data-clock-lane]').first();
    await expect(lane.locator('[data-clock-sessions]')).toContainText(/\d{2}:\d{2}–\d{2}:\d{2}/);
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
  });

  test('an empty list does not offer a keyboard shortcut to a finger', async ({ page }) => {
    await page.goto('/watchlist');
    await page.locator('main').getByRole('button', { name: 'New list', exact: true }).tap();
    const dialog = page.getByRole('dialog');
    await dialog.locator('input').first().fill('Touch empty');
    await dialog.getByRole('button', { name: 'Save', exact: true }).tap();
    const chip = page.locator('main').getByRole('button', { name: /^Touch empty/ });
    await expect(chip).toBeVisible({ timeout: 20_000 });
    await chip.tap();
    await expect(page.locator('main').getByText('This list is empty. Search for a symbol to add it.')).toBeVisible();
    // ⌘ belongs to a keyboard; a finger has none, so the hint is not offered.
    await expect(page.getByText('⌘K')).toHaveCount(0);

    await page.locator('main').getByRole('button', { name: /Delete list/i }).tap();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).tap();
    await expect(chip).toHaveCount(0, { timeout: 20_000 });
  });
});
