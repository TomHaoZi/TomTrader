import { expect, test } from '@playwright/test';
import type { OverviewResponse, QuoteSnapshot } from '../../src/shared/api';
import { show, stubStream } from './helpers/overview-board';
import { overflowOf } from './helpers/tablet-audit';

/**
 * The tablet's everyday state: a row that has a working Eastmoney print which
 * aged out while the other source was rate-limited. A row with a value shows
 * its value — one badge, one stamp, the issue only as the badge's own note. It
 * must never be dressed up as a missing quote, and a 220-character spaceless
 * note must not be able to push a phone or a portrait tablet sideways.
 */

const LONG_NOTE = `rate-limited: ${'q'.repeat(220)}`;
const mix = (s: QuoteSnapshot, at: number): QuoteSnapshot =>
  s.quote
    ? { ...s, quote: { ...s.quote, quality: 'stale' as const }, issue: { provider: 'yahoo', reason: 'rate-limited', message: LONG_NOTE, at } }
    : s;

test.describe('mixed quote and issue', () => {
  let base: OverviewResponse;
  test.beforeEach(async ({ request }) => {
    base = await (await request.get('/api/overview?mode=stale')).json();
  });

  test('a stale priced row keeps its value, badge and stamp', async ({ page }) => {
    if (test.info().project.name === 'tablet') await page.setViewportSize({ width: 800, height: 1280 });
    const at = Date.now();
    const patched = (s: QuoteSnapshot): QuoteSnapshot => (s.instrument.id === 'index:US:^GSPC' ? mix(s, at) : s);
    await show(page, { ...base, groups: base.groups.map((g) => ({ ...g, snapshots: g.snapshots.map(patched) })) });

    const row = page.locator('[data-index-card="index:US:^GSPC"]');
    await expect(row.locator('[data-quality="stale"]')).toHaveCount(1);
    // The issue explains the age from inside the badge's note, not as a
    // second widget that would compete with the stamp.
    await expect(row.locator('[data-quality="stale"]')).toHaveAttribute('title', /Note: Yahoo rate-limited/);
    await expect(row.getByText(/Received/i)).toBeVisible();
    await expect(row.getByText('No answer from Yahoo')).toHaveCount(0);
    await expect(row.getByText('Unavailable')).toHaveCount(0);
    await expect(row.locator('[data-price]')).toContainText(/\d/);
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
    expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  });

  test('the watchlist table, the compact card and the detail page read it as priced', async ({ page, request }) => {
    if (test.info().project.name === 'tablet') await page.setViewportSize({ width: 800, height: 1280 });
    const wl = await (await request.get('/api/watchlist')).json();
    const id: string = wl.groups?.[0]?.instrumentIds?.[0] ?? '';
    const covered = (wl.snapshots ?? []).some((s: QuoteSnapshot) => s.instrument.id === id && s.quote);
    test.skip(!id || !covered, 'no priced snapshot in the default group');

    const at = Date.now();
    // The stream and the catch-up poll would repaint the real demo price over
    // the patched stale row, so this test owns both feeds.
    await stubStream(page);
    await page.route((url) => url.pathname === '/api/quotes', (route) => route.fulfill({ json: { snapshots: [], generatedAt: Date.now() } }));
    await page.route('**/api/watchlist*', async (route) => {
      const res = await route.fetch();
      const json = await res.json().catch(() => null) as { snapshots?: QuoteSnapshot[] } | null;
      if (json && Array.isArray(json.snapshots)) json.snapshots = json.snapshots.map((s) => (s.instrument.id === id ? mix(s, at) : s));
      await route.fulfill({ json: json ?? {} });
    });
    const detail = await (await request.get(`/api/detail?id=${encodeURIComponent(id)}`)).json();
    detail.snapshot = mix(detail.snapshot, at);
    await page.route((url) => url.pathname === '/api/detail', (route) => route.fulfill({ json: detail }));

    await page.goto('/watchlist');
    const row = page.locator('[data-testid="watchlist-table"] tbody tr').filter({ has: page.locator(`a[href="/stocks/${encodeURIComponent(id)}"]`) });
    await expect(row.locator('[data-quality="stale"]')).toHaveCount(1, { timeout: 30_000 });
    await expect(row.getByText(/No answer from|Unavailable/)).toHaveCount(0);
    expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);

    // The compact card carries no badge at all — only the value, and no hint
    // row, because the row is not missing anything.
    await page.getByRole('radio', { name: 'Compact' }).click();
    const card = page.locator(`main a[href="/stocks/${encodeURIComponent(id)}"]`);
    await expect(card.getByText('No answer from Yahoo')).toHaveCount(0);
    await expect(card.getByText('Unavailable')).toHaveCount(0);
    await expect(card).toContainText(/\d/);
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);

    await page.goto(`/stocks/${encodeURIComponent(id)}`);
    const status = page.getByTestId('detail-status');
    await expect(status.locator('[data-quality="stale"]')).toHaveCount(1, { timeout: 30_000 });
    await expect(status.getByText(/No answer from|Unavailable/)).toHaveCount(0);
    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
  });

  test('badge notes open on tap and keyboard without growing the row', async ({ page }) => {
    if (test.info().project.name === 'tablet') await page.setViewportSize({ width: 800, height: 1280 });
    const touch = test.info().project.name !== 'desktop';
    const at = Date.now();
    const LONG_REASON = `Exchange closed for the winter break: ${'b'.repeat(60)}`;
    const patched = (s: QuoteSnapshot): QuoteSnapshot => {
      if (s.instrument.id === 'index:US:^GSPC' && s.quote) return { ...s, quote: { ...s.quote, quality: 'stale' as const }, issue: { provider: 'yahoo', reason: 'rate-limited', message: LONG_NOTE, at } };
      if (s.instrument.id === 'index:US:^DJI' && s.quote) return { ...s, quote: { ...s.quote, quality: 'stale' as const }, issue: null };
      if (s.instrument.id === 'index:US:^VIX') return { ...s, status: { ...s.status, reason: LONG_REASON } };
      return s;
    };
    await show(page, { ...base, groups: base.groups.map((g) => ({ ...g, snapshots: g.snapshots.map(patched) })) });

    const gspc = page.locator('[data-index-card="index:US:^GSPC"]');
    const hit = gspc.locator('[role="button"]');
    await expect(hit).toHaveAttribute('aria-expanded', 'false');

    // The note must not cost the row any height: the twin stale row without
    // an issue is the baseline.
    const hNote = (await gspc.boundingBox())!.height;
    const hPlain = (await page.locator('[data-index-card="index:US:^DJI"]').boundingBox())!.height;
    expect(Math.abs(hNote - hPlain), 'the disclosure must not grow the row').toBeLessThanOrEqual(2);
    // And the fingertip box itself is honest.
    expect((await hit.boundingBox())!.height).toBeGreaterThanOrEqual(24);

    if (touch) await hit.tap(); else await hit.click();
    const tip = page.getByRole('tooltip');
    await expect(tip).toContainText('Note: Yahoo · rate-limited');
    await expect(tip).toContainText(LONG_NOTE.slice(0, 40));
    expect(page.url()).toMatch(/\/$/); // the tap never followed the row
    const viewport = page.viewportSize()!;
    const tipBox = await tip.boundingBox();
    expect(tipBox!.x).toBeGreaterThanOrEqual(0);
    expect(tipBox!.x + tipBox!.width).toBeLessThanOrEqual(viewport.width + 1);

    // A press outside the note closes it (here: the row's own price cell,
    // which is neither the trigger nor a link).
    if (touch) await gspc.locator('[data-price]').tap(); else await gspc.locator('[data-price]').click();
    await expect(tip).toHaveCount(0);

    // Keyboard: Enter opens, Escape closes.
    await hit.focus();
    await page.keyboard.press('Enter');
    await expect(tip).toContainText('rate-limited');
    await page.keyboard.press('Escape');
    await expect(tip).toHaveCount(0);

    // A state reason too long for its column gets the same treatment.
    const vix = page.locator('[data-index-card="index:US:^VIX"]');
    const reasonHit = vix.locator('[role="button"]').last();
    if (touch) await reasonHit.tap(); else await reasonHit.click();
    await expect(page.getByRole('tooltip')).toContainText(LONG_REASON.slice(0, 30));
    await page.keyboard.press('Escape');
    await expect(tip).toHaveCount(0);

    expect(await overflowOf(page)).toBeLessThanOrEqual(1);
  });
});
