import { createRequire } from 'node:module';
import path from 'node:path';
import { dbPath,recentProviderEvents } from '@/server/db';
import { CALENDAR_VERSION } from '@/server/holidays';
import { hubState } from '@/server/realtime';
import { diagnostics,PROVIDERS,providerConfigured,resetProviderBackoff } from '@/server/service';
import type { ProviderId } from '@/server/types';
import { fail,guarded,json } from '../_lib';

export const dynamic = 'force-dynamic';

/** Data-source panel: what is connected, what is cooling down, what it costs us. */
export async function GET() {
  return guarded(
    () =>
      Promise.resolve({
        ...diagnostics(),
        hub: hubState(),
        calendarVersion: CALENDAR_VERSION,
        runtime: { pid: process.pid, node: process.versions.node, sqlite: process.versions.sqlite ?? 'builtin', desktop: Boolean(process.env.TOMTRADER_DESKTOP_TOKEN),
          cwd: process.cwd(), nextModule: createRequire(path.join(process.cwd(), 'package.json')).resolve('next') },
        configuration: { finnhubConfigured: Boolean(process.env.FINNHUB_API_KEY), hithinkConfigured: Boolean(process.env.HITHINK_FINANCE_API_KEY?.trim()), publicFeedsEnabled: process.env.TOMTRADER_PUBLIC_FEEDS === '1' },
        dbPath: dbPath(),
        recentEvents: recentProviderEvents(40),
        generatedAt: Date.now(),
      }),
    'status',
  );
}

/**
 * Manual recovery: `POST {op:'retry', provider}` clears that provider's
 * waiting timers and wakes the pipeline. It changes no history and no other
 * provider, so an accidental tap costs one vendor round trip.
 */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as { op?: unknown; provider?: unknown } | null;
  if (!body || body.op !== 'retry') return fail('unknown op', 400);
  const provider = typeof body.provider === 'string' ? body.provider : '';
  if (!(provider in PROVIDERS)) return fail('unknown provider', 400);
  // A source without a key (or with the public feeds switched off) has no
  // waiting state to clear; a retry against it could only fail again.
  if (!providerConfigured(provider as ProviderId)) return fail('not-configured: this source has no key, or its feed is switched off in settings', 400);
  return json({ ok: true, provider, ...resetProviderBackoff(provider as ProviderId) });
}
