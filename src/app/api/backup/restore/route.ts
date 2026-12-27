import { MAX_RESTORE_BYTES, DatabaseBusyError, RestoreError, createRestoreStaging, discardRestoreStaging, restoreDatabase } from '@/server/db';
import { clearMemoryCache } from '@/server/cache';
import { streamBodyToFile } from '@/server/limitedBody';
import { forgetSnapshots } from '@/server/realtime';
import { mutationAllowed } from '../../_lib';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Restore a database backup.
 *
 * The body is the raw `.db` file. It is never held in memory: it is streamed
 * to a staging file next to the database with a hard size cap, so a wrong file
 * (a movie, a zip) is refused while it arrives rather than after it has been
 * buffered. The database layer then proves the staged file is a healthy
 * TomTrader backup, snapshots the current database and swaps atomically; this
 * route only clears the in-memory caches that still describe the old file.
 *
 * Whatever happens — a refused file, a dropped connection, a swap that is
 * already running — the staging file is removed in `finally`, and the
 * snapshots in `restore-backups/` are never touched.
 */
export async function POST(request: Request) {
  if (!mutationAllowed(request)) return Response.json({ error: 'Cross-origin mutations are not allowed', code: 'forbidden' }, { status: 403 });
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MAX_RESTORE_BYTES) return Response.json({ error: 'The backup is too large.', code: 'too-large' }, { status: 413 });

  let staged: string;
  try {
    staged = createRestoreStaging();
  } catch (error) {
    return failure(error);
  }
  try {
    const written = await streamBodyToFile(request.body, staged, MAX_RESTORE_BYTES);
    if (written === 'too-large') return Response.json({ error: 'The backup is too large.', code: 'too-large' }, { status: 413 });
    const result = restoreDatabase(staged);
    clearMemoryCache();
    forgetSnapshots();
    return Response.json(result, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    return failure(error);
  } finally {
    discardRestoreStaging(staged);
  }
}

function failure(error: unknown): Response {
  if (error instanceof RestoreError) return Response.json({ error: error.message, code: error.code }, { status: error.status });
  // A second restore, or a request that arrived while the first one was
  // swapping the file: nothing is wrong with the reader's backup, so say so
  // and invite a retry instead of answering 500.
  if (error instanceof DatabaseBusyError) {
    return Response.json({ error: error.message, code: 'busy', retryable: true }, { status: 503, headers: { 'cache-control': 'no-store' } });
  }
  return Response.json({ error: 'The backup could not be restored. The original database was not modified.', code: 'failed' }, { status: 500 });
}
