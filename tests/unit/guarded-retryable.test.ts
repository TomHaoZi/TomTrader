import { describe, expect, it, vi } from 'vitest';

/**
 * A route that throws must still answer with something the client can act on.
 * While a restore is swapping the database file the connection is refused on
 * purpose; that has to reach the client as a retryable 503, not as a 500 that
 * looks like the reader's backup is broken.
 */

vi.mock('@/server/boot', () => ({ ensureBoot: () => undefined }));

describe('guarded', () => {
  it('answers 503 and marks the failure retryable when a restore is in progress', async () => {
    const { guarded } = await import('@/app/api/_lib');
    const busy = Object.assign(new Error('A backup restore is in progress.'), { status: 503 });
    const response = await guarded(async () => {
      throw busy;
    }, 'test');
    expect(response.status).toBe(503);
    const payload = (await response.json()) as { error?: string; label?: string; retryable?: boolean };
    expect(payload.retryable).toBe(true);
    expect(payload.label).toBe('test');
    expect(payload.error).toContain('restore is in progress');
  });

  it('still answers 500 for an ordinary failure', async () => {
    const { guarded } = await import('@/app/api/_lib');
    const response = await guarded(async () => {
      throw new Error('boom');
    }, 'test');
    expect(response.status).toBe(500);
    const payload = (await response.json()) as { retryable?: boolean };
    expect(payload.retryable).toBe(false);
  });
});
