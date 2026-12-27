import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Restoring a backup replaces the only copy of the reader's data, so every
 * failure mode has to end with the original database intact: a file that is
 * not SQLite, a truncated database, a healthy database that is not a TomTrader
 * backup, an unsupported schema version, an oversized upload, and a swap that
 * fails half way.
 *
 * The upload is streamed to a staging file, so the tests put bytes where the
 * route would have streamed them. The window in which the live handle is
 * closed must answer with a retryable refusal, never with a statement on a
 * closed handle, and a staging file must never outlive the request.
 */

let dir = '';
let live = '';

type Db = typeof import('@/server/db');
type UserData = typeof import('@/server/userdata');

async function fresh(): Promise<{ db: Db; userdata: UserData }> {
  vi.resetModules();
  return { db: await import('@/server/db'), userdata: await import('@/server/userdata') };
}

function seed(userdata: UserData): void {
  userdata.createGroup('Original');
  userdata.addHolding({ instrumentId: 'equity:US:AAPL', quantity: 10, averageCost: 150, currency: 'USD', purchasedAt: '2026-01-05' });
  userdata.createAlert({ instrumentId: 'equity:US:AAPL', condition: { type: 'price-above', threshold: 250 }, cooldownMinutes: 30 });
}

function names(userdata: UserData): string[] {
  return userdata.listGroups().map((g) => g.name).sort();
}

function expectRestoreError(db: Db, run: () => unknown, code: string): void {
  try {
    run();
    throw new Error(`expected a restore error (${code})`);
  } catch (error) {
    expect(error).toBeInstanceOf(db.RestoreError);
    expect((error as InstanceType<Db['RestoreError']>).code).toBe(code);
  }
}

function backupOf(db: Db, file: string): Buffer {
  db.snapshotDatabase(file);
  return fs.readFileSync(file);
}

/** Put an upload where the route would have streamed it. */
function stage(db: Db, bytes: Uint8Array): string {
  const staged = db.createRestoreStaging();
  fs.writeFileSync(staged, bytes);
  return staged;
}

function stagingFiles(): string[] {
  return fs.readdirSync(dir).filter((file) => file.endsWith('.tmp'));
}

function snapshots(): string[] {
  const directory = path.join(dir, 'restore-backups');
  return fs.existsSync(directory) ? fs.readdirSync(directory).filter((file) => file.endsWith('.db')).sort() : [];
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-restore-'));
  live = path.join(dir, 'live.db');
  process.env.TOMTRADER_DATA_DIR = dir;
  process.env.TOMTRADER_DB = live;
  process.env.TOMTRADER_DEMO = '0';
  process.env.TOMTRADER_PUBLIC_FEEDS = '0';
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('@/server/db');
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('database restore', () => {
  it('restores a healthy backup and keeps a snapshot of what it replaced', async () => {
    const { db, userdata } = await fresh();
    seed(userdata);
    const bytes = backupOf(db, path.join(dir, 'backup.db'));
    userdata.createGroup('After backup');
    expect(names(userdata)).toEqual(['After backup', 'Original']);

    const result = db.restoreDatabase(stage(db, bytes));
    expect(result.ok).toBe(true);
    expect(result.counts).toEqual({ lists: 1, holdings: 1, alerts: 1 });
    expect(names(userdata)).toEqual(['Original']);
    expect(fs.existsSync(result.snapshot)).toBe(true);
    const snapshot = new DatabaseSync(result.snapshot);
    const kept = (snapshot.prepare('SELECT name FROM watchlist_group ORDER BY name').all() as { name: string }[]).map((row) => row.name);
    snapshot.close();
    expect(kept).toEqual(['After backup', 'Original']);
    expect(stagingFiles()).toEqual([]);
  });

  it('never prunes earlier snapshots, however many restores follow', async () => {
    const { db, userdata } = await fresh();
    seed(userdata);
    const bytes = backupOf(db, path.join(dir, 'backup.db'));
    const first = db.restoreDatabase(stage(db, bytes));
    const second = db.restoreDatabase(stage(db, bytes));
    expect(snapshots()).toEqual([first.snapshot, second.snapshot].map((file) => path.basename(file)).sort());
    for (const file of [first.snapshot, second.snapshot]) expect(fs.existsSync(file)).toBe(true);
  });

  it('refuses a file that is not SQLite', async () => {
    const { db, userdata } = await fresh();
    seed(userdata);
    expectRestoreError(db, () => db.restoreDatabase(stage(db, Buffer.from('this is not a database at all'))), 'not-sqlite');
    expect(names(userdata)).toEqual(['Original']);
    expect(stagingFiles()).toEqual([]);
  });

  it('refuses a truncated database', async () => {
    const { db, userdata } = await fresh();
    seed(userdata);
    const bytes = backupOf(db, path.join(dir, 'backup.db'));
    expectRestoreError(db, () => db.restoreDatabase(stage(db, bytes.subarray(0, Math.floor(bytes.byteLength * 0.4)))), 'corrupt');
    expect(names(userdata)).toEqual(['Original']);
    expect(stagingFiles()).toEqual([]);
  });

  it('refuses a healthy SQLite file that is not a TomTrader backup', async () => {
    const { db, userdata } = await fresh();
    seed(userdata);
    const other = path.join(dir, 'other.db');
    const handle = new DatabaseSync(other);
    handle.exec('CREATE TABLE foo (id INTEGER PRIMARY KEY)');
    handle.close();
    expectRestoreError(db, () => db.restoreDatabase(stage(db, fs.readFileSync(other))), 'not-backup');
    expect(names(userdata)).toEqual(['Original']);
  });

  it('refuses a backup from an unsupported schema version', async () => {
    const { db, userdata } = await fresh();
    seed(userdata);
    const tampered = path.join(dir, 'v99.db');
    fs.writeFileSync(tampered, backupOf(db, path.join(dir, 'backup.db')));
    const handle = new DatabaseSync(tampered);
    handle.exec("UPDATE kv SET value = '99' WHERE key = 'schema_version'");
    handle.close();
    expectRestoreError(db, () => db.restoreDatabase(stage(db, fs.readFileSync(tampered))), 'unsupported-version');
    expect(names(userdata)).toEqual(['Original']);
  });

  it('refuses a version 2 backup that lost a Tom Account table', async () => {
    const { db, userdata } = await fresh();
    seed(userdata);
    const tampered = path.join(dir, 'partial.db');
    fs.writeFileSync(tampered, backupOf(db, path.join(dir, 'backup.db')));
    const handle = new DatabaseSync(tampered);
    handle.exec('DROP TABLE paper_order');
    handle.close();
    expectRestoreError(db, () => db.restoreDatabase(stage(db, fs.readFileSync(tampered))), 'not-backup');
    expect(names(userdata)).toEqual(['Original']);
  });

  it('refuses an upload over the size limit', async () => {
    const { db, userdata } = await fresh();
    seed(userdata);
    const bytes = backupOf(db, path.join(dir, 'backup.db'));
    expectRestoreError(db, () => db.restoreDatabase(stage(db, bytes), { maxBytes: 1024 }), 'too-large');
    expect(names(userdata)).toEqual(['Original']);
    expect(stagingFiles()).toEqual([]);
  });

  it('refuses to restore an in-memory database', async () => {
    process.env.TOMTRADER_DB = ':memory:';
    const { db } = await fresh();
    expectRestoreError(db, () => db.createRestoreStaging(), 'in-memory');
  });

  it('rolls back to the original database when the swap fails', async () => {
    const { db, userdata } = await fresh();
    userdata.createGroup('Backup list');
    const bytes = backupOf(db, path.join(dir, 'backup.db'));
    userdata.createGroup('Original');
    const real = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === live) throw new Error('injected swap failure');
      return real(from, to);
    });
    expectRestoreError(db, () => db.restoreDatabase(stage(db, bytes)), 'failed');
    spy.mockRestore();
    expect(names(userdata)).toEqual(['Backup list', 'Original']);
    expect(db.getDb().prepare('SELECT COUNT(*) AS n FROM holding').get()).toEqual({ n: 0 });
    expect(stagingFiles()).toEqual([]);
  });

  it('points at the kept snapshot when even the rollback fails', async () => {
    const { db, userdata } = await fresh();
    userdata.createGroup('Backup list');
    const bytes = backupOf(db, path.join(dir, 'backup.db'));
    userdata.createGroup('Original');
    const realRename = fs.renameSync;
    const realCopy = fs.copyFileSync;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === live) throw new Error('injected swap failure');
      return realRename(from, to);
    });
    const copySpy = vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to) => {
      if (String(to) === live) throw new Error('injected rollback failure');
      return realCopy(from, to);
    });
    let message = '';
    let error: unknown = null;
    try {
      db.restoreDatabase(stage(db, bytes));
    } catch (e) {
      error = e;
      message = String((e as Error).message);
    } finally {
      renameSpy.mockRestore();
      copySpy.mockRestore();
    }
    // Not a raw filesystem error: a RestoreError naming the snapshot that was
    // already written, which is the only copy left mid-swap.
    expect(error).toBeInstanceOf(db.RestoreError);
    expect(message).toMatch(/rollback did not complete/);
    expect(message).toContain('restore-backups');
    // The rename failed before anything moved, so the live file is the old
    // one: it still opens, still answers, and the flag did not leak.
    expect(names(userdata)).toEqual(['Backup list', 'Original']);
    expect(db.getDb().prepare('SELECT COUNT(*) AS n FROM holding').get()).toEqual({ n: 0 });
    expect(stagingFiles()).toEqual([]);
  });

  it('clears the restoring flag when the staged file fails before the swap begins', async () => {
    const { db, userdata } = await fresh();
    seed(userdata);
    const bytes = backupOf(db, path.join(dir, 'backup.db'));
    const staged = stage(db, bytes);
    const realStat = fs.statSync;
    const spy = vi.spyOn(fs, 'statSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (String(target) === staged) throw new Error('injected stat failure');
      return (realStat as (t: unknown, ...r: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.statSync);
    try {
      expect(() => db.restoreDatabase(staged)).toThrow(/injected stat failure/);
    } finally {
      spy.mockRestore();
    }
    // The guard released in `finally`: a full restore still works afterwards.
    const res = db.restoreDatabase(stage(db, bytes));
    expect(res.ok).toBe(true);
    expect(stagingFiles()).toEqual([]);
  });

  it('refuses, retryably, every request that arrives while the handle is closed', async () => {
    const { db, userdata } = await fresh();
    seed(userdata);
    const bytes = backupOf(db, path.join(dir, 'backup.db'));
    const second = stage(db, bytes);
    const real = fs.renameSync;
    let seen = 0;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === live) {
        seen += 1;
        // The live handle is closed here: nobody may be handed a connection.
        expect(() => db.getDb()).toThrow(db.DatabaseBusyError);
        expect(() => db.createRestoreStaging()).toThrow(db.DatabaseBusyError);
        expect(() => db.restoreDatabase(second)).toThrow(db.DatabaseBusyError);
        try {
          db.getDb();
        } catch (error) {
          expect((error as InstanceType<Db['DatabaseBusyError']>).status).toBe(503);
          expect((error as InstanceType<Db['DatabaseBusyError']>).retryable).toBe(true);
        }
      }
      return real(from, to);
    });
    const result = db.restoreDatabase(stage(db, bytes));
    spy.mockRestore();
    expect(seen).toBe(1);
    expect(result.ok).toBe(true);
    // The refusal is not sticky: the connection works again afterwards.
    expect(db.getDb().prepare('SELECT COUNT(*) AS n FROM watchlist_group').get()).toEqual({ n: 1 });
    db.discardRestoreStaging(second);
    expect(stagingFiles()).toEqual([]);
  });

  it('the route answers 403, 400 and 200 for the right bodies', async () => {
    const { db, userdata } = await fresh();
    seed(userdata);
    const bytes = backupOf(db, path.join(dir, 'backup.db'));
    const { POST } = await import('@/app/api/backup/restore/route');
    const call = (body: Buffer | string, origin = 'http://localhost:3000') =>
      POST(new Request('http://localhost:3000/api/backup/restore', {
        method: 'POST',
        headers: { origin },
        body: typeof body === 'string' ? body : new Uint8Array(body),
      }));

    expect((await call(bytes, 'http://evil.example')).status).toBe(403);
    const bad = await call(Buffer.from('not a database'));
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { code?: string }).code).toBe('not-sqlite');
    expect(stagingFiles()).toEqual([]);
    const ok = await call(bytes);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { counts?: unknown }).counts).toEqual({ lists: 1, holdings: 1, alerts: 1 });
    expect(stagingFiles()).toEqual([]);
  });

  it('the route refuses an oversized upload before it creates a staging file', async () => {
    const { db } = await fresh();
    db.getDb();
    const { POST } = await import('@/app/api/backup/restore/route');
    const response = await POST({
      url: 'http://localhost:3000/api/backup/restore',
      headers: new Headers({ origin: 'http://localhost:3000', 'content-length': String(300 * 1024 * 1024) }),
      body: null,
    } as unknown as Request);
    expect(response.status).toBe(413);
    expect(((await response.json()) as { code?: string }).code).toBe('too-large');
    expect(stagingFiles()).toEqual([]);
  });

  it('the route cleans up when the upload dies half-way', async () => {
    const { db, userdata } = await fresh();
    seed(userdata);
    db.getDb();
    const { POST } = await import('@/app/api/backup/restore/route');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4096));
        controller.error(new Error('connection lost'));
      },
    });
    const response = await POST({
      url: 'http://localhost:3000/api/backup/restore',
      headers: new Headers({ origin: 'http://localhost:3000' }),
      body,
    } as unknown as Request);
    expect(response.status).toBe(500);
    expect(((await response.json()) as { code?: string }).code).toBe('failed');
    expect(stagingFiles()).toEqual([]);
    expect(names(userdata)).toEqual(['Original']);
  });

  it('the route answers 503 while another restore is running', async () => {
    const { db } = await fresh();
    db.getDb();
    vi.doMock('@/server/db', async () => {
      const actual = await vi.importActual<Db>('@/server/db');
      return {
        ...actual,
        restoreDatabase: () => {
          throw new actual.DatabaseBusyError();
        },
      };
    });
    const { POST } = await import('@/app/api/backup/restore/route');
    const response = await POST(new Request('http://localhost:3000/api/backup/restore', {
      method: 'POST',
      headers: { origin: 'http://localhost:3000' },
      body: new Uint8Array([1, 2, 3]),
    }));
    expect(response.status).toBe(503);
    const payload = (await response.json()) as { code?: string; retryable?: boolean };
    expect(payload.code).toBe('busy');
    expect(payload.retryable).toBe(true);
    expect(stagingFiles()).toEqual([]);
  });
});

describe('streamBodyToFile', () => {
  it('writes the body to the file and stops at the cap instead of buffering it', async () => {
    const { streamBodyToFile } = await import('@/server/limitedBody');
    const target = path.join(dir, 'staged.bin');
    fs.writeFileSync(target, '');
    const body = (text: string) => new Request('http://x', { method: 'POST', body: text }).body;

    expect(await streamBodyToFile(body('a'.repeat(100)), target, 50)).toBe('too-large');
    expect(fs.statSync(target).size).toBeLessThanOrEqual(50);
    expect(await streamBodyToFile(body('a'.repeat(100)), target, 200)).toBe('ok');
    expect(fs.readFileSync(target, 'latin1')).toBe('a'.repeat(100));
    expect(await streamBodyToFile(null, target, 200)).toBe('ok');
  });
});
