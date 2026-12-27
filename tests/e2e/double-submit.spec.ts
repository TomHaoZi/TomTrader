import { expect, test } from '@playwright/test';

/**
 * A touch screen delivers two taps where a mouse delivers one click, and the
 * second lands before React has re-rendered a disabled button. Every write
 * control must therefore answer one intent with one request.
 */

function hold(): { held: Promise<void>; release: () => void } {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  return { held, release };
}

test('a double click on an alert toggle sends one request', async ({ page, request }) => {
  const created = await (await request.post('/api/alerts', { data: { op: 'create', instrumentId: 'equity:US:AAPL', condition: { type: 'price-above', threshold: 987654321 }, cooldownMinutes: 10 } })).json();
  try {
    const ops: string[] = [];
    const { held, release } = hold();
    await page.route('**/api/alerts', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      ops.push(route.request().postDataJSON().op);
      await held;
      await route.continue();
    });
    await page.goto('/alerts');
    const row = page.locator('[data-testid="alert-row"]').filter({ hasText: '987,654,321' });
    const toggle = row.locator('button').first();
    await toggle.click();
    await expect(toggle).toBeDisabled();
    await toggle.evaluate((el) => { const b = el as HTMLButtonElement; b.click(); b.click(); });
    expect(ops).toEqual(['toggle']);
    release();
    await expect(toggle).toBeEnabled();
    const saved = (await (await request.get('/api/alerts')).json()).alerts.find((a: { id: string }) => a.id === created.id);
    expect(saved.enabled).toBe(false);
  } finally { await request.post('/api/alerts', { data: { op: 'delete', id: created.id } }); }
});

test('a double click on Save creates one list', async ({ page, request }) => {
  const before = (await (await request.get('/api/watchlist')).json()).groups.length;
  const ops: string[] = [];
  const { held, release } = hold();
  await page.route('**/api/watchlist', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    ops.push(route.request().postDataJSON().op);
    await held;
    await route.continue();
  });
  await page.goto('/watchlist');
  await page.getByRole('button', { name: 'New list', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input').fill('Double submit');
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  await save.click();
  await expect(save).toBeDisabled();
  await save.evaluate((el) => { const b = el as HTMLButtonElement; b.click(); b.click(); });
  expect(ops).toEqual(['create']);
  release();
  await expect(dialog).toHaveCount(0);
  const after = (await (await request.get('/api/watchlist')).json()).groups as { id: string; name: string }[];
  expect(after.length).toBe(before + 1);
  await request.post('/api/watchlist', { data: { op: 'delete', groupId: after.find((g) => g.name === 'Double submit')!.id } });
});
