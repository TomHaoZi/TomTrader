import { redact } from '@/server/redact';
import { ensureBoot } from '@/server/boot';
import { NextResponse } from 'next/server';

export const NO_STORE = {
  'cache-control': 'no-store, max-age=0',
} as const;

export function json(data: unknown, init?: ResponseInit): NextResponse {
  ensureBoot();
  return NextResponse.json(data === undefined ? { ok: true } : data, { ...init, headers: { ...NO_STORE, ...init?.headers } });
}

export function fail(message: string, status = 500): NextResponse {
  return json({ error: message }, { status });
}

export function listParam(value: string | null): string[] {
  if (!value) return [];
  return value
    .split(/[|,]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 400);
}

export function idsFromRequest(req: Request, params: URLSearchParams): Promise<string[]> {
  const fromQuery = listParam(params.get('ids'));
  if (fromQuery.length) return Promise.resolve(fromQuery);
  return req
    .json()
    .then((body: unknown) => {
      const ids = (body as { ids?: unknown })?.ids;
      return Array.isArray(ids) ? [...new Set(ids.filter((id): id is string => typeof id === 'string'))].slice(0, 400) : [];
    })
    .catch(() => [] as string[]);
}

/** A route that throws must still answer with something the client understands. */
/**
 * Routes may signal failure *within* their happy shape — the detail route's
 * `unknown-instrument` is the case that was returning HTTP 200 on a 404
 * (device probe 2026-12-22): a body marker `httpStatus` paired with `error`
 * now really sets the status code. api.ts already reads JSON bodies from
 * non-2xx responses, so clients keep their message and gain the right code.
 */
export async function guarded<T>(fn: () => Promise<T>, label: string): Promise<NextResponse> {
  try {
    ensureBoot();
    const value = await fn();
    const record = value as Record<string, unknown> | null;
    if (record && typeof record === 'object' && typeof record.error === 'string' && typeof record.httpStatus === 'number' && record.httpStatus >= 400 && record.httpStatus <= 599) {
      const body = { ...record };
      delete body.httpStatus;
      return json(body, { status: record.httpStatus as number });
    }
    return json(value);
  } catch (e) {
    const message = redact((e as Error)?.message ?? e);
    // A restore that is swapping the database file marks itself retryable;
    // answer 503 so the client can ask again, instead of an opaque 500 from a
    // handle that was closed underneath the request.
    const retryable = (e as { status?: unknown })?.status === 503;
    return json(
      {
        error: message,
        label,
        retryable,
        generatedAt: Date.now(),
      },
      { status: retryable ? 503 : 500 },
    );
  }
}

/** This single-user local service accepts browser mutations only from its own origin. */
export function mutationAllowed(req: Request): boolean {
  const origin = req.headers.get('origin');
  const url = new URL(req.url);
  // Next normalizes the handler URL's hostname; Host preserves the browser-facing origin.
  const expected = `${url.protocol}//${req.headers.get('host') ?? url.host}`;
  return !origin || origin === expected;
}
