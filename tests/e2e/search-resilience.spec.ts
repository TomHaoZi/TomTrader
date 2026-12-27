import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * A search box is the easiest place to get an asynchronous answer wrong: an
 * IME sends a request per pinyin letter, a fast typist outruns the network,
 * and a timeout must not read as "nothing matches".
 */

async function openPalette(page: Page): Promise<Locator> {
  await page.goto('/');
  await expect(page.locator('[data-index-card]').first()).toBeVisible({ timeout: 60_000 });
  await page.keyboard.press('Control+k');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  return dialog;
}

/** Set the value the way a browser does, so React sees `onChange`. */
async function inputValue(input: Locator, value: string): Promise<void> {
  await input.evaluate((el, v) => {
    const node = el as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, v);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
}

test('an IME composition sends no search and its Enter does not open a row', async ({ page }) => {
  const queries: string[] = [];
  await page.route('**/api/search?*', async (route) => {
    queries.push(new URL(route.request().url()).searchParams.get('q') ?? '');
    await route.continue();
  });
  const dialog = await openPalette(page);
  const input = dialog.locator('input');
  await input.fill('AAPL');
  await expect(dialog.locator('[data-search-row]').first()).toContainText('AAPL');
  expect(queries).toEqual(['AAPL']);

  await input.evaluate((el) => { el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
  await inputValue(input, 'zh');
  await page.waitForTimeout(500); // longer than the debounce
  expect(queries).toEqual(['AAPL']);

  // Enter commits a candidate. Neither the reported flag nor the legacy
  // keyCode 229 of an older WebView may reach the list.
  for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
    await input.evaluate((el, extra) => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      Object.defineProperty(event, 'keyCode', { value: extra.keyCode ?? 0 });
      Object.defineProperty(event, 'isComposing', { value: extra.isComposing ?? false });
      el.dispatchEvent(event);
    }, init as { isComposing?: boolean; keyCode?: number });
  }
  await expect(dialog).toBeVisible();
  expect(page.url()).not.toMatch(/\/stocks\//);

  await inputValue(input, 'zhong');
  await input.evaluate((el) => { el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
  await expect.poll(() => queries).toEqual(['AAPL', 'zhong']);
});

test('a slow answer for an older query never overwrites a newer one', async ({ page }) => {
  let requested = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/search?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('q') === 'AA') {
      requested = true;
      await held;
      try { await route.continue(); } catch { /* the client already aborted it */ }
      return;
    }
    await route.continue();
  });
  const dialog = await openPalette(page);
  const input = dialog.locator('input');
  await input.fill('AA');
  await expect.poll(() => requested).toBe(true);
  await input.fill('AAPL');
  const firstRow = dialog.locator('[data-search-row]').first();
  await expect(firstRow).toContainText('AAPL');
  release();
  await page.waitForTimeout(800);
  // The late AA answer arrives after the AAPL rows and must be discarded.
  await expect(firstRow).toContainText('AAPL');
});

test('a failed search says so and offers a retry', async ({ page }) => {
  let fail = true;
  await page.route('**/api/search?*', async (route) => {
    if (fail) {
      fail = false;
      await route.fulfill({ status: 500, json: { error: 'Injected search failure' } });
      return;
    }
    await route.continue();
  });
  const dialog = await openPalette(page);
  await dialog.locator('input').fill('AAPL');
  await expect(dialog.getByRole('alert')).toContainText('Injected search failure');
  await dialog.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(dialog.locator('[data-search-row]').first()).toContainText('AAPL');
});

test('the search page ignores a submit that only commits an IME candidate', async ({ page }) => {
  await page.goto('/search');
  const input = page.locator('input').first();
  await input.evaluate((el) => { el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
  await inputValue(input, 'zh');
  const prevented = await input.evaluate((el) => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true });
    el.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(prevented).toBe(true);
  await page.locator('form').evaluate((form) => { (form as HTMLFormElement).requestSubmit(); });
  await page.waitForTimeout(400);
  expect(new URL(page.url()).searchParams.get('q')).toBeNull();

  await input.evaluate((el) => { el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
  await input.press('Enter');
  await expect(page).toHaveURL(/\?q=zh/);
});

test('the search page clears the box and retries a failed lookup', async ({ page }) => {
  let fail = true;
  await page.route('**/api/search?*', async (route) => {
    if (fail) {
      fail = false;
      await route.fulfill({ status: 500, json: { error: 'Injected search failure' } });
      return;
    }
    await route.continue();
  });
  await page.goto('/search?q=AAPL');
  await expect(page.getByText(/Injected search failure/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Search', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByText(/Injected search failure/)).toHaveCount(0);
  await expect(page.getByRole('link', { name: /AAPL/ }).first()).toBeVisible();

  const clear = page.getByRole('button', { name: 'Clear search' });
  await expect(clear).toBeVisible();
  await clear.click();
  await expect(page.locator('input').first()).toHaveValue('');
  await expect(clear).toHaveCount(0);
});

test('the search endpoint refuses an absurdly long query', async ({ request }) => {
  expect((await request.get('/api/search?q=AAPL')).status()).toBe(200);
  expect((await request.get(`/api/search?q=${'a'.repeat(101)}`)).status()).toBe(400);
});

/**
 * Device audit 2026-12-22 (mainland network): a local hit shipped with the
 * English telemetry string `rate-limited: Yahoo feed throttled; retrying in
 * 1680s` stapled next to it. Contract now: results on screen never carry a
 * raw wire complaint; when the list IS local-only the UI says so in the
 * reader's own language.
 */
const localOnlyPayload = {
  query: '比亚迪',
  source: 'local',
  tookMs: 9,
  issue: null,
  degraded: true,
  results: [{
    instrument: { id: 'equity:CN:002594', displaySymbol: '002594', name: 'BYD Co', nameZh: '比亚迪', assetType: 'equity', market: 'CN', exchange: 'XSHE', currency: 'CNY' },
    matchedOn: 'name',
    quote: null,
    status: 'closed',
  }],
};

test('a degraded local-only search shows a bilingual hint and no raw telemetry', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('tomtrader.prefs.v1', JSON.stringify({ state: { locale: 'zh', theme: 'light' }, version: 0 })));
  await page.route('**/api/search?*', (route) => route.fulfill({ json: localOnlyPayload }));
  const dialog = await openPalette(page);
  await dialog.locator('input').fill('比亚迪');
  await expect(dialog.locator('[data-search-row]').first()).toBeVisible({ timeout: 20_000 });
  await expect(dialog.locator('[data-search-degraded]')).toContainText('远程搜索', { timeout: 20_000 });
  await expect(dialog.locator('text=/rate-limited|retrying in/')).toHaveCount(0);
});

test('vendor-sourced results carry no busy hint', async ({ page }) => {
  await page.route('**/api/search?*', (route) => route.fulfill({ json: { ...localOnlyPayload, source: 'vendor', degraded: false } }));
  const dialog = await openPalette(page);
  await dialog.locator('input').fill('BYD');
  await expect(dialog.locator('[data-search-row]').first()).toBeVisible({ timeout: 20_000 });
  await expect(dialog.locator('[data-search-degraded]')).toHaveCount(0);
});

test('a healthy remote that simply knows nothing shows no busy hint', async ({ page }) => {
  // Device audit vc35->vc36: TOPIX found its local index row while Eastmoney
  // and sina answered a healthy EMPTY 200 — yet the tablet read 'remote search
  // unavailable'. Reachability, not result count, gates the hint.
  await page.route('**/api/search?*', (route) => route.fulfill({ json: { ...localOnlyPayload, degraded: false } }));
  const dialog = await openPalette(page);
  await dialog.locator('input').fill('TOPIX');
  await expect(dialog.locator('[data-search-row]').first()).toBeVisible({ timeout: 20_000 });
  await expect(dialog.locator('[data-search-degraded]')).toHaveCount(0);
});
