import { search } from '@/server/service';
import type { NextRequest } from 'next/server';
import { fail, guarded } from '../_lib';

export const dynamic = 'force-dynamic';

/** Far longer than any ticker or company name; a longer query is a mistake, not a search. */
const MAX_QUERY = 100;

export async function GET(req: NextRequest) {
  const q = (req.nextUrl.searchParams.get('q') ?? '').trim();
  if (q.length > MAX_QUERY) return fail(`query must be at most ${MAX_QUERY} characters`, 400);
  return guarded(() => search(q, 12), 'search');
}
