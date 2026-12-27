import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redact } from './redact';

/**
 * Local persistence (SQLite).
 *
 * Chosen over an ORM because the schema is small, fixed, and read from a
 * single process; `node:sqlite` ships with the runtime Node already needs, so
 * TomTrader has no native build step to break. Everything the app stores is
 * either (a) a vendor snapshot we keep so a cold start can paint cached data
 * within the first second, or (b) user data with no cloud account behind it.
 *
 * The repository layer below is deliberately thin — swapping in PostgreSQL is
 * a matter of reimplementing `db.exec/query` behind the same function names.
 */

const DATA_DIR = process.env.TOMTRADER_DATA_DIR
  ? path.resolve(process.env.TOMTRADER_DATA_DIR)
  : path.join(process.cwd(), 'data');

let handle: DatabaseSync | null = null;
let path_ = '';
/**
 * True from the moment a restore starts closing the live handle until the
 * replacement (or the rolled-back snapshot) has been reopened.
 *
 * In that window nobody may be handed a connection: a second connection would
 * open whichever file happens to be on disk mid-swap, and a statement on the
 * handle that was just closed throws an error no route maps. `getDb()` refuses
 * with a retryable error instead, and the route layer turns it into a 503.
 */
let restoring = false;

/** A restore is swapping the database file; the caller should retry shortly. */
export class DatabaseBusyError extends Error {
  readonly status = 503;
  readonly retryable = true;
  readonly code = 'busy';
  constructor(message = 'A backup restore is in progress. Please retry in a moment.') {
    super(message);
    this.name = 'DatabaseBusyError';
  }
}

export function dbPath(): string {
  return path_;
}

export function getDb(): DatabaseSync {
  if (restoring) throw new DatabaseBusyError();
  return openHandle();
}

/** Open (or reuse) the singleton without the restore guard. Restore owns this. */
function openHandle(): DatabaseSync {
  if (handle) return handle;
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  path_ = process.env.TOMTRADER_DB === ':memory:' ? ':memory:' : path.resolve(process.env.TOMTRADER_DB || path.join(DATA_DIR, process.env.TOMTRADER_DEMO === '1' ? 'demo.db' : 'tomtrader.db'));
  if (path_ != ':memory:') fs.mkdirSync(path.dirname(path_), { recursive: true });
  handle = new DatabaseSync(path_);
  if (path_ !== ':memory:') fs.chmodSync(path_, 0o600);
  handle.exec('PRAGMA journal_mode = WAL');
  handle.exec('PRAGMA synchronous = NORMAL');
  handle.exec('PRAGMA foreign_keys = ON');
  try {
    migrate(handle, path_);
  } catch (error) {
    handle.close();
    handle = null;
    throw error; // Never delete/reseed a database after migration failure.
  }
  return handle;
}

/** Test helper: drop the singleton so a spec can start from a clean database. */
export function resetDbForTests(): void {
  if (handle) {
    try {
      handle.close();
    } catch {
      /* already closed */
    }
  }
  handle = null;
  path_ = '';
  restoring = false;
  process.env.TOMTRADER_DB = ':memory:';
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS quote_cache (
  instrument_id   TEXT PRIMARY KEY,
  payload         TEXT NOT NULL,
  exchange_ts     INTEGER,
  received_at     INTEGER NOT NULL,
  provider        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS quote_cache_received ON quote_cache (received_at);

CREATE TABLE IF NOT EXISTS bars_cache (
  instrument_id   TEXT NOT NULL,
  range           TEXT NOT NULL,
  interval        TEXT NOT NULL,
  payload         TEXT NOT NULL,
  last_bar_at     INTEGER,
  received_at     INTEGER NOT NULL,
  provider        TEXT NOT NULL,
  PRIMARY KEY (instrument_id, range, interval)
);

CREATE TABLE IF NOT EXISTS meta_cache (
  instrument_id   TEXT PRIMARY KEY,
  payload         TEXT NOT NULL,
  received_at     INTEGER NOT NULL,
  provider        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS search_cache (
  query       TEXT PRIMARY KEY,
  payload     TEXT NOT NULL,
  received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS fx_cache (
  base        TEXT PRIMARY KEY,
  payload     TEXT NOT NULL,
  received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS market_cap (
  instrument_id TEXT PRIMARY KEY,
  cap           REAL NOT NULL,
  currency      TEXT NOT NULL,
  provider      TEXT NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS market_cap_updated ON market_cap (updated_at);

CREATE TABLE IF NOT EXISTS watchlist_group (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  instrument_ids  TEXT NOT NULL,
  pinned          TEXT NOT NULL,
  builtin         INTEGER NOT NULL DEFAULT 0,
  position        INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS holding (
  id             TEXT PRIMARY KEY,
  instrument_id  TEXT NOT NULL,
  quantity       REAL NOT NULL,
  average_cost   REAL NOT NULL,
  currency       TEXT NOT NULL,
  purchased_at   TEXT NOT NULL,
  note           TEXT,
  position       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS alert (
  id                 TEXT PRIMARY KEY,
  instrument_id      TEXT NOT NULL,
  condition          TEXT NOT NULL,
  enabled            INTEGER NOT NULL DEFAULT 1,
  cooldown_minutes   INTEGER NOT NULL DEFAULT 30,
  armed              INTEGER NOT NULL DEFAULT 1,
  created_at         INTEGER NOT NULL,
  last_triggered_at  INTEGER,
  triggered_count    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS alert_event (
  id             TEXT PRIMARY KEY,
  alert_id       TEXT NOT NULL,
  instrument_id  TEXT NOT NULL,
  fired_at       INTEGER NOT NULL,
  price          REAL NOT NULL,
  detail         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS alert_event_fired ON alert_event (fired_at DESC);

CREATE TABLE IF NOT EXISTS news_item (
  id           TEXT PRIMARY KEY,
  payload      TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  fetched_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS provider_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         INTEGER NOT NULL,
  provider   TEXT NOT NULL,
  op         TEXT NOT NULL,
  outcome    TEXT NOT NULL,
  detail     TEXT
);
CREATE INDEX IF NOT EXISTS provider_log_ts ON provider_log (ts DESC);

CREATE TABLE IF NOT EXISTS instrument_registry (
  id          TEXT PRIMARY KEY,
  payload     TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

/* Tom Account — the built-in paper-trading account. Virtual cash and simulated
   fills only; nothing here is a real order or a real holding. */
CREATE TABLE IF NOT EXISTS paper_account (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  base_currency     TEXT NOT NULL,
  starting_balances TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  reset_at          INTEGER
);
CREATE TABLE IF NOT EXISTS paper_cash (
  currency   TEXT PRIMARY KEY,
  balance    REAL NOT NULL,
  reserved   REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS paper_position (
  instrument_id TEXT PRIMARY KEY,
  quantity      REAL NOT NULL,
  average_cost  REAL NOT NULL,
  currency      TEXT NOT NULL,
  realized_pnl  REAL NOT NULL DEFAULT 0,
  opened_at     INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS paper_order (
  id                  TEXT PRIMARY KEY,
  instrument_id       TEXT NOT NULL,
  side                TEXT NOT NULL,
  type                TEXT NOT NULL,
  quantity            REAL NOT NULL,
  limit_price         REAL,
  status              TEXT NOT NULL,
  fill_price          REAL,
  filled_quantity     REAL NOT NULL DEFAULT 0,
  currency            TEXT NOT NULL,
  amount              REAL,
  realized_pnl        REAL,
  reason              TEXT,
  fill_provider       TEXT,
  fill_quote_ts       INTEGER,
  fill_quote_received INTEGER,
  fill_quality        TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS paper_order_created ON paper_order (created_at DESC);
CREATE INDEX IF NOT EXISTS paper_order_working ON paper_order (instrument_id, currency) WHERE status='open';
`;

export function migrate(db: DatabaseSync, filename = ':memory:'): void {
  const hasKv = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='kv'").get();
  const row = hasKv ? db.prepare('SELECT value FROM kv WHERE key = ?').get('schema_version') as { value: string } | undefined : undefined;
  const version = row ? Number(row.value) : 0;
  if (!Number.isInteger(version) || version < 0 || version > 3) throw new Error('Unsupported database version. Use a compatible TomTrader version; data has not been cleared.');
  if (version === 3) return;
  // v0 → v1 was the initial schema; v1 → v2 only adds the Tom Account paper
  // tables; v2 → v3 only adds the market-cap cache table (CREATE TABLE IF NOT
  // EXISTS), so every step is additive and needs no backup beyond the
  // pre-migration snapshot taken for unversioned databases.
  const hasExistingTables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();
  if (version === 0 && filename !== ':memory:' && hasExistingTables) {
    const directory = path.join(path.dirname(filename), 'migration-backups');
    fs.mkdirSync(directory, { recursive: true });
    db.prepare('VACUUM INTO ?').run(path.join(directory, `before-v1-${Date.now()}.db`));
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(SCHEMA);
    db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('schema_version', '3');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** A consistent SQLite snapshot includes committed WAL data; no raw live-file copying. */
export function snapshotDatabase(filename: string): void {
  snapshotInto(getDb(), filename);
}

function snapshotInto(db: DatabaseSync, filename: string): void {
  db.prepare('VACUUM INTO ?').run(filename);
  fs.chmodSync(filename, 0o600);
}

/* ----------------------------------------------------------------- restore */

export type RestoreErrorCode =
  | 'in-memory'
  | 'too-large'
  | 'not-sqlite'
  | 'corrupt'
  | 'not-backup'
  | 'unsupported-version'
  | 'failed';

export class RestoreError extends Error {
  constructor(readonly code: RestoreErrorCode, message: string, readonly status = 400) {
    super(message);
    this.name = 'RestoreError';
  }
}

export interface RestoreResult {
  ok: true;
  restoredAt: number;
  /** The consistent copy of the database that was replaced. */
  snapshot: string;
  counts: { lists: number; holdings: number; alerts: number };
}

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');
const STAGING_NAME = /\.restore-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

/** Caches are rebuilt from providers, so only user data has to be present. */
const CORE_TABLES = ['watchlist_group', 'holding', 'alert', 'alert_event'];
const PAPER_TABLES = ['paper_account', 'paper_cash', 'paper_position', 'paper_order'];

export const MAX_RESTORE_BYTES = 256 * 1024 * 1024;

/**
 * Create the empty file an upload is streamed into.
 *
 * The upload never has to become a Buffer: a 256 MB backup costs the process a
 * file, not a heap. The file is created next to the database so the final swap
 * is a rename on the same filesystem. The caller owns it until
 * `restoreDatabase` takes it over or `discardRestoreStaging` removes it.
 */
export function createRestoreStaging(): string {
  getDb();
  if (path_ === ':memory:') throw new RestoreError('in-memory', 'An in-memory database cannot be restored.', 409);
  const staged = path.join(path.dirname(path_), `${path.basename(path_)}.restore-${randomUUID()}.tmp`);
  fs.closeSync(fs.openSync(staged, 'wx', 0o600));
  return staged;
}

/**
 * Remove a staging file that was never used — an upload that was too large,
 * failed, or was cut off half-way.
 *
 * Only a file this module created, in the database directory, is ever removed;
 * the snapshots in `restore-backups/` are the reader's history and are never
 * touched here.
 */
export function discardRestoreStaging(staged: string): void {
  try {
    if (STAGING_NAME.test(staged) && path.dirname(staged) === path.dirname(path_)) fs.rmSync(staged, { force: true });
  } catch {
    /* nothing left to clean */
  }
}

/**
 * Replace the live database with an uploaded backup that was streamed to
 * `staged`.
 *
 * Nothing touches the live file until the upload has been proven to be a
 * TomTrader backup on the staged file itself: SQLite header, `PRAGMA
 * integrity_check` and the user tables. Only then is the current database
 * snapshotted, the old handle closed, the stale WAL/SHM removed (a WAL from
 * the previous database must never be replayed onto the new file) and the
 * staged file renamed over the live path in one atomic step. If reopening
 * fails, the snapshot is put back and the reader is left exactly as it was.
 *
 * The whole swap runs under the `restoring` flag, so a request that arrives in
 * the window where the handle is closed gets a retryable error instead of an
 * unhandled failure. `staged` is consumed on success and removed otherwise.
 */
export function restoreDatabase(staged: string, opts: { maxBytes?: number } = {}): RestoreResult {
  getDb(); // resolve the path and make sure a live database exists
  if (path_ === ':memory:') throw new RestoreError('in-memory', 'An in-memory database cannot be restored.', 409);
  if (restoring) throw new DatabaseBusyError();
  const maxBytes = opts.maxBytes ?? MAX_RESTORE_BYTES;

  restoring = true;
  try {
    if (fs.statSync(staged).size > maxBytes) {
      throw new RestoreError('too-large', `The backup is larger than the ${Math.round(maxBytes / 1024 / 1024)} MB limit.`, 413);
    }
    if (!hasSqliteHeader(staged)) throw new RestoreError('not-sqlite', 'The file is not an SQLite database.', 400);
    inspectCandidate(staged);

    const directory = path.dirname(path_);
    const snapshotDirectory = path.join(directory, 'restore-backups');
    fs.mkdirSync(snapshotDirectory, { recursive: true, mode: 0o700 });
    // The name carries a random tail so two restores in the same millisecond
    // cannot aim `VACUUM INTO` at a file that already exists.
    const snapshot = path.join(snapshotDirectory, `before-restore-${Date.now()}-${randomUUID().slice(0, 8)}.db`);
    snapshotInto(openHandle(), snapshot);

    const previous = handle;
    handle = null;
    try {
      previous?.close();
    } catch {
      /* already closed */
    }
    try {
      fs.rmSync(`${path_}-wal`, { force: true });
      fs.rmSync(`${path_}-shm`, { force: true });
      fs.renameSync(staged, path_);
      fs.chmodSync(path_, 0o600);
      const db = openHandle(); // reopens, sets WAL, migrates an older backup forward
      return { ok: true, restoredAt: Date.now(), snapshot, counts: readCounts(db) };
    } catch {
      // Roll back to the snapshot; a reader must never be left without data.
      // If even the rollback fails (a full disk is the real case), the caller
      // still gets the snapshot's location instead of a raw filesystem error,
      // and the `finally` below clears the flag so the database reopens.
      try {
        (handle as DatabaseSync | null)?.close();
      } catch {
        /* already closed */
      }
      handle = null;
      try {
        fs.rmSync(`${path_}-wal`, { force: true });
        fs.rmSync(`${path_}-shm`, { force: true });
        fs.copyFileSync(snapshot, path_);
        fs.chmodSync(path_, 0o600);
        openHandle();
      } catch {
        throw new RestoreError('failed', `The restore failed and the automatic rollback did not complete. Your previous database is kept at ${snapshot}.`, 500);
      }
      throw new RestoreError('failed', 'The backup could not be opened. The original database was restored.', 500);
    }
  } finally {
    restoring = false;
    fs.rmSync(staged, { force: true });
  }
}

/** Read the first bytes of a file and compare them with the SQLite magic. */
function hasSqliteHeader(file: string): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const header = Buffer.alloc(SQLITE_HEADER.byteLength);
    const read = fs.readSync(fd, header, 0, header.byteLength, 0);
    return read === header.byteLength && header.equals(SQLITE_HEADER);
  } finally {
    fs.closeSync(fd);
  }
}

/** Prove a staged copy is a healthy TomTrader backup without touching the live file. */
function inspectCandidate(file: string): void {
  let candidate: DatabaseSync | null = null;
  try {
    candidate = new DatabaseSync(file);
    const check = candidate.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
    if (check.length !== 1 || String(check[0].integrity_check) !== 'ok') {
      throw new RestoreError('corrupt', 'The backup failed its integrity check and was not applied.', 400);
    }
    const tables = new Set((candidate.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((row) => row.name));
    const missing = CORE_TABLES.filter((table) => !tables.has(table));
    if (missing.length) throw new RestoreError('not-backup', `The file is not a TomTrader backup (missing ${missing.join(', ')}).`, 400);
    const stored = tables.has('kv')
      ? (candidate.prepare("SELECT value FROM kv WHERE key = 'schema_version'").get() as { value: string } | undefined)?.value
      : undefined;
    const version = Number(stored);
    if (!stored || !Number.isInteger(version) || version < 1 || version > 3) {
      throw new RestoreError('unsupported-version', 'The backup was written by an unsupported TomTrader version.', 400);
    }
    if (version >= 2) {
      const missingPaper = PAPER_TABLES.filter((table) => !tables.has(table));
      if (missingPaper.length) throw new RestoreError('not-backup', `The file is not a TomTrader backup (missing ${missingPaper.join(', ')}).`, 400);
    }
  } catch (error) {
    if (error instanceof RestoreError) throw error;
    throw new RestoreError('corrupt', 'The backup could not be read as an SQLite database.', 400);
  } finally {
    try {
      candidate?.close();
    } catch {
      /* already closed */
    }
  }
}

function readCounts(db: DatabaseSync): RestoreResult['counts'] {
  const count = (table: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
  return { lists: count('watchlist_group'), holdings: count('holding'), alerts: count('alert') };
}

/* ------------------------------------------------------------------ helpers */

export function kvGet(key: string): string | null {
  const row = getDb().prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function kvSet(key: string, value: string): void {
  getDb()
    .prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value);
}

export function logProviderEvent(provider: string, op: string, outcome: string, detail?: string): void {
  try {
    getDb()
      .prepare('INSERT INTO provider_log (ts, provider, op, outcome, detail) VALUES (?, ?, ?, ?, ?)')
      .run(Date.now(), provider, op, outcome, detail == null ? null : redact(detail));
    // keep the log bounded
    getDb().prepare('DELETE FROM provider_log WHERE id < (SELECT MAX(id) - 2000 FROM provider_log)').run();
  } catch {
    /* logging must never break a data path */
  }
}

export function recentProviderEvents(limit = 60): { ts: number; provider: string; op: string; outcome: string; detail: string | null }[] {
  return getDb()
    .prepare('SELECT ts, provider, op, outcome, detail FROM provider_log ORDER BY ts DESC LIMIT ?')
    .all(limit) as never;
}
