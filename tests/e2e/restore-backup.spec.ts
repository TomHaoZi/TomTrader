import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Restoring replaces the only copy of the reader's data, so the journey is
 * exercised end to end: a real backup taken from the API, a change made after
 * it, the in-app confirmation, the restored state, and a refused file.
 */

const OUT = 'test-results';

test('settings: a backup taken from the API restores the lists it was taken with', async ({ page, request }) => {
  fs.mkdirSync(OUT, { recursive: true });
  const created = await (await request.post('/api/watchlist', { data: { op: 'create', name: 'Before restore' } })).json();
  const groupId = created.group.id as string;
  const backupFile = path.join(OUT, 'restore-backup.db');
  fs.writeFileSync(backupFile, await (await request.post('/api/backup')).body());
  // A change made after the backup must not survive the restore.
  await request.post('/api/watchlist', { data: { op: 'create', name: 'After backup' } });

  await page.goto('/settings');
  // The page loaded with the list that was added after the backup.
  await expect(page.getByRole('button', { name: /^After backup/ })).toHaveCount(1);
  await page.locator('input[type="file"]').setInputFiles(backupFile);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Restore this backup?');
  await expect(dialog).toContainText('restore-backup.db');
  await dialog.getByRole('button', { name: 'Replace and restore', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Backup restored' })).toBeVisible();

  const names = ((await (await request.get('/api/watchlist')).json()).groups as { name: string }[]).map((g) => g.name);
  expect(names).toContain('Before restore');
  expect(names).not.toContain('After backup');

  // The open page is refreshed in place: the shell's own list state no longer
  // holds the group that was added after the backup, without a reload.
  await expect(page.getByRole('button', { name: /^After backup/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Before restore/ })).toHaveCount(1);

  // The page state is refreshed as well, not only the server.
  await page.goto('/watchlist');
  await expect(page.getByText('Before restore').first()).toBeVisible();

  await request.post('/api/watchlist', { data: { op: 'delete', groupId } });
});

test('settings: a file that is not a backup is refused with the reason', async ({ page, request }) => {
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, 'not-a-backup.db');
  fs.writeFileSync(file, 'this is not a database');
  const before = ((await (await request.get('/api/watchlist')).json()).groups as unknown[]).length;

  await page.goto('/settings');
  await page.locator('input[type="file"]').setInputFiles(file);
  await page.getByRole('dialog').getByRole('button', { name: 'Replace and restore', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'not an SQLite database' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(((await (await request.get('/api/watchlist')).json()).groups as unknown[]).length).toBe(before);
});

test('settings: a restore that is already running is reported as retryable, and can be retried', async ({ page, request }) => {
  fs.mkdirSync(OUT, { recursive: true });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const file = path.join(OUT, 'busy-backup.db');
  fs.writeFileSync(file, await (await request.post('/api/backup')).body());

  let busy = true;
  await page.route('**/api/backup/restore', async (route) => {
    if (!busy) return route.continue();
    await route.fulfill({
      status: 503,
      json: { error: 'A backup restore is in progress. Please retry in a moment.', code: 'busy', retryable: true },
    });
  });

  await page.goto('/settings');
  await page.locator('input[type="file"]').setInputFiles(file);
  await page.getByRole('dialog').getByRole('button', { name: 'Replace and restore', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Another restore is running. Wait a moment and try again.' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(errors).toEqual([]);

  // Nothing is wrong with the backup, so the reader simply tries again.
  busy = false;
  await page.locator('input[type="file"]').setInputFiles(file);
  await page.getByRole('dialog').getByRole('button', { name: 'Replace and restore', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Backup restored' })).toBeVisible();
  expect(errors).toEqual([]);
});
