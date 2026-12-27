import { HEATMAP_POOLS } from '@/server/instruments';
import { buildHeatmap } from '@/server/service';
import type { HeatmapResponse } from '@/shared/api';
import type { NextRequest } from 'next/server';
import { fail,guarded } from '../_lib';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const pool = req.nextUrl.searchParams.get('pool') ?? 'US';
  const periodRaw = req.nextUrl.searchParams.get('period') ?? 'intraday';
  // `?pool=JP` used to render the US board (32 cells) because an unknown key
  // silently fell back to the first pool (device probe 2026-12-22). Refuse
  // instead of showing one market under another market's label.
  if (!HEATMAP_POOLS.some((p) => p.key === pool)) return fail(`unknown pool '${pool}' — known pools: ${HEATMAP_POOLS.map((p) => p.key).join(', ')}`, 400);
  if (!['intraday', '5d', '1m'].includes(periodRaw)) return fail(`unknown period '${periodRaw}'`, 400);
  const period = periodRaw as 'intraday' | '5d' | '1m';
  return guarded(async () => {
    const { cells, coverage } = await buildHeatmap(pool, period);
    return {
      pool,
      period,
      cells,
      coverage,
      generatedAt: Date.now(),
    } satisfies HeatmapResponse;
  }, 'heatmap');
}
