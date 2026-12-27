import { buildPaperSummary, cancelPaperOrder, placePaperOrder, resetPaperAccount, toOrderResult } from '@/server/paper';
import type { CurrencyCode } from '@/server/types';
import type { NextRequest } from 'next/server';
import { fail, guarded, mutationAllowed } from '../_lib';

export const dynamic = 'force-dynamic';

const BASE_CURRENCIES: CurrencyCode[] = ['USD', 'CNY', 'HKD', 'JPY', 'EUR', 'GBP', 'KRW', 'TWD', 'INR', 'AUD', 'BRL'];

function parseBase(value: unknown): CurrencyCode {
  return typeof value === 'string' && (BASE_CURRENCIES as string[]).includes(value) ? (value as CurrencyCode) : 'USD';
}

/** Tom Account (paper trading): summary of the simulated account. */
export async function GET(req: NextRequest) {
  const baseCurrency = parseBase(new URL(req.url).searchParams.get('currency'));
  return guarded(async () => ({ summary: await buildPaperSummary({ baseCurrency }) }), 'paper');
}

type Body = {
  op?: string;
  requestId?: string;
  resetAt?: number | null;
  instrumentId?: string;
  side?: string;
  type?: string;
  quantity?: number;
  limitPrice?: number | null;
  id?: string;
  currency?: string;
};

export async function POST(req: NextRequest) {
  if (!mutationAllowed(req)) return fail('Cross-origin mutations are not allowed', 403);
  const raw: unknown = await req.json().catch(() => null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('Expected a JSON object', 400);
  const body = raw as Body;
  const baseCurrency = parseBase(body.currency);

  switch (body.op) {
    case 'place': {
      if (typeof body.instrumentId !== 'string' || !body.instrumentId) return fail('instrumentId required', 400);
      if (body.side !== 'buy' && body.side !== 'sell') return fail('side must be buy or sell', 400);
      if (body.type !== 'market' && body.type !== 'limit') return fail('type must be market or limit', 400);
      if (typeof body.quantity !== 'number') return fail('quantity must be a number', 400);
      if (body.limitPrice !== undefined && body.limitPrice !== null && typeof body.limitPrice !== 'number') return fail('limitPrice must be a number', 400);
      return guarded(async () => {
        const result = await placePaperOrder({
          requestId: body.requestId,
          resetAt: body.resetAt,
          instrumentId: body.instrumentId!,
          side: body.side as 'buy' | 'sell',
          type: body.type as 'market' | 'limit',
          quantity: body.quantity as number,
          limitPrice: body.limitPrice ?? null,
        });
        const summary = await buildPaperSummary({ baseCurrency });
        return { ...toOrderResult(result), summary };
      }, 'paper');
    }
    case 'cancel': {
      if (typeof body.id !== 'string' || !body.id) return fail('id required', 400);
      return guarded(async () => {
        const result = cancelPaperOrder(body.id!);
        const summary = await buildPaperSummary({ baseCurrency });
        return { ...result, summary };
      }, 'paper');
    }
    case 'reset': {
      return guarded(async () => {
        resetPaperAccount();
        const summary = await buildPaperSummary({ baseCurrency });
        return { ok: true, summary };
      }, 'paper');
    }
    default:
      return fail(`unknown op ${body.op ?? '(none)'}`, 400);
  }
}
