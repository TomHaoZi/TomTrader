import { HEATMAP_POOLS } from '@/server/instruments';
import { getSnapshots,movers } from '@/server/service';
import type { MoversResponse } from '@/shared/api';
import type { NextRequest } from 'next/server';
import { fail, guarded } from '../_lib';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const pool = req.nextUrl.searchParams.get('pool') ?? 'US';
  // Same contract as /api/heatmap (device probe 2026-12-22: `pool=JP` answered
  // the US board with a 200): an unknown pool is a request error, never a
  // silent substitution of another market's data.
  if (!HEATMAP_POOLS.some((p) => p.key === pool)) return fail(`unknown pool '${pool}' — known pools: ${HEATMAP_POOLS.map((p) => p.key).join(', ')}`, 400);
  return guarded(async () => {
    const ids = HEATMAP_POOLS.find((p) => p.key === pool)!.ids;
    // 'stale' answered the tablet's first post-restart movers call with the
    // three long-cached London names while six live-verified rows were still
    // uncached (3/14, seconds before the hub caught up — 2026-12-22).
    // first-run waits once when the pool is meaningfully empty, then this and
    // every later call paints from cache.
    await getSnapshots(ids, { mode: 'first-run', deadlineMs: 4_000 });
    const result = movers(ids);
    return { ...result, generatedAt: Date.now() } satisfies MoversResponse;
  }, 'movers');
}
