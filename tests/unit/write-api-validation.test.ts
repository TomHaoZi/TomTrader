import { describe, expect, it, vi } from 'vitest';
vi.hoisted(() => {
  process.env.TOMTRADER_DB = ':memory:';
  process.env.TOMTRADER_DEMO = '1';
  process.env.TOMTRADER_PUBLIC_FEEDS = '0';
});
import { NextRequest } from 'next/server';
import { POST as alertsPost } from '@/app/api/alerts/route';
import { POST as paperPost } from '@/app/api/paper/route';
import { POST as portfolioPost } from '@/app/api/portfolio/route';
import { GET as searchGet } from '@/app/api/search/route';
import { POST as watchlistPost } from '@/app/api/watchlist/route';

/**
 * Every write route is called directly with hostile bodies. A parameter that
 * cannot produce a truthful record must be refused with a 4xx that names the
 * field, never accepted into a silent no-op or a 500 from the database.
 */

type Handler = (req: NextRequest) => Promise<Response>;

function send(handler: Handler, body: unknown, origin = 'http://localhost:3000'): Promise<Response> {
  return handler(
    new NextRequest('http://localhost:3000/api/write', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
}

async function problem(res: Response, status: number, match: RegExp): Promise<void> {
  expect(res.status).toBe(status);
  expect(((await res.json()) as { error?: string }).error).toMatch(match);
}

describe('write API boundary validation', () => {
  it('answers malformed and cross-origin bodies before touching the database', async () => {
    await problem(await send(watchlistPost, '[]'), 400, /Expected a JSON object/);
    await problem(await send(watchlistPost, 'not json at all'), 400, /Expected a JSON object/);
    await problem(await send(watchlistPost, { op: 'create', name: 'x' }, 'http://evil.example'), 403, /Cross-origin/);
  });

  it('refuses a watchlist insert position that is not a whole number', async () => {
    const base = { op: 'add', groupId: 'g', instrumentId: 'equity:US:AAPL' };
    await problem(await send(watchlistPost, { ...base, position: 1.5 }), 400, /position must be a non-negative integer/);
    await problem(await send(watchlistPost, { ...base, position: -1 }), 400, /position must be a non-negative integer/);
    await problem(await send(watchlistPost, { ...base, position: '2' }), 400, /position must be a non-negative integer/);
  });

  it('refuses a rename with no name instead of silently renaming the list', async () => {
    await problem(await send(watchlistPost, { op: 'rename', groupId: 'g' }), 400, /name required/);
    await problem(await send(watchlistPost, { op: 'rename', groupId: 'g', name: '   ' }), 400, /name must contain/);
  });

  it('refuses alert thresholds that can never be crossed', async () => {
    const base = { op: 'create', instrumentId: 'equity:US:AAPL' };
    await problem(await send(alertsPost, { ...base, condition: { type: 'price-above', threshold: 0 } }), 400, /threshold must be greater than zero/);
    await problem(await send(alertsPost, { ...base, condition: { type: 'price-below', threshold: -5 } }), 400, /threshold must be greater than zero/);
    await problem(await send(alertsPost, { ...base, condition: { type: 'change-percent-above', threshold: -3 } }), 400, /threshold must not be negative/);
    await problem(await send(alertsPost, { ...base, condition: { type: 'price-above', threshold: '5' } }), 400, /threshold must be a number/);
    await problem(await send(alertsPost, { ...base, condition: { type: 'price-above', threshold: 10 }, cooldownMinutes: 1441 }), 400, /cooldown must be between/);
    await problem(await send(alertsPost, { ...base, condition: { type: 'price-above', threshold: 10 }, cooldownMinutes: -1 }), 400, /cooldown must be between/);
    // Self-describing ids such as `equity:US:NOPE` are accepted by design; a
    // malformed id is what has no instrument behind it.
    await problem(await send(alertsPost, { op: 'create', instrumentId: 'not-an-id', condition: { type: 'price-above', threshold: 10 } }), 404, /unknown instrument/);
  });

  it('accepts a valid alert and a valid holding', async () => {
    const alert = await send(alertsPost, { op: 'create', instrumentId: 'equity:US:AAPL', condition: { type: 'price-above', threshold: 250 }, cooldownMinutes: 30 });
    expect(alert.status).toBe(200);
    expect(((await alert.json()) as { id?: string }).id).toBeTruthy();

    const holding = await send(portfolioPost, { op: 'add', instrumentId: 'equity:US:AAPL', quantity: 10, averageCost: 150, currency: 'USD', purchasedAt: '2026-01-05' });
    expect(holding.status).toBe(200);
    expect(await holding.json()).toMatchObject({ instrument_id: 'equity:US:AAPL', quantity: 10, average_cost: 150 });
  });

  it('refuses holdings outside the recordable range', async () => {
    const base = { op: 'add', instrumentId: 'equity:US:AAPL', currency: 'USD', purchasedAt: '2026-01-05' };
    await problem(await send(portfolioPost, { ...base, quantity: 1e13, averageCost: 10 }), 400, /quantity must be at most 1e12/);
    await problem(await send(portfolioPost, { ...base, quantity: 10, averageCost: 1e13 }), 400, /average cost must be at most 1e12/);
    await problem(await send(portfolioPost, { ...base, quantity: 0, averageCost: 10 }), 400, /quantity must be a positive number/);
    await problem(await send(portfolioPost, { ...base, quantity: -1, averageCost: 10 }), 400, /quantity must be a positive number/);
    await problem(await send(portfolioPost, { ...base, quantity: 10, averageCost: 10, currency: 'JPY' }), 400, /holding currency must match/);
    await problem(await send(portfolioPost, { ...base, quantity: 10, averageCost: 10, purchasedAt: '2026-02-30' }), 400, /purchase date must be YYYY-MM-DD/);
    await problem(await send(portfolioPost, { ...base, quantity: 10, averageCost: 10, instrumentId: 'not-an-id' }), 400, /unknown instrument/);
    await problem(await send(portfolioPost, { op: 'update', id: 'missing', quantity: 2 }), 404, /holding not found/);
    await problem(await send(portfolioPost, { op: 'import', holdings: 'nope' }), 400, /holdings must be an array/);
    await problem(await send(portfolioPost, { op: 'nope' }), 400, /unknown op/);
  });

  it('refuses a search query longer than any ticker or company name', async () => {
    const ok = await searchGet(new NextRequest('http://localhost:3000/api/search?q=AAPL'));
    expect(ok.status).toBe(200);
    await problem(await searchGet(new NextRequest(`http://localhost:3000/api/search?q=${'a'.repeat(101)}`)), 400, /at most 100 characters/);
  });

  it('keeps Tom Account rejections inside the response instead of failing the request', async () => {
    const rejected = await send(paperPost, { op: 'place', instrumentId: 'equity:US:AAPL', side: 'buy', type: 'limit', quantity: -5, limitPrice: 100 });
    expect(rejected.status).toBe(200);
    expect(await rejected.json()).toMatchObject({ ok: false, code: 'bad-quantity' });
    await problem(await send(paperPost, { op: 'place', instrumentId: 'equity:US:AAPL', side: 'buy', type: 'limit', quantity: '5', limitPrice: 100 }), 400, /quantity must be a number/);
    await problem(await send(paperPost, { op: 'place', instrumentId: 'equity:US:AAPL', side: 'hold', type: 'market', quantity: 1 }), 400, /side must be buy or sell/);
    await problem(await send(paperPost, { op: 'cancel' }), 400, /id required/);
  });
});
