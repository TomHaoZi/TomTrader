import { buildClock } from '@/server/service';
import { guarded } from '../_lib';

export const dynamic = 'force-dynamic';

export async function GET() {
  // The clock API is the FULL authoritative venue set — identical to
  // `overview.clock`; screens slice for display (device audit 2026-12-22: the
  // two endpoints answered 13 vs 17 rows from a leftover display subset).
  return guarded(async () => ({ rows: buildClock(Date.now()), generatedAt: Date.now() }), 'clock');
}
