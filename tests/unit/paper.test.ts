process.env.TOMTRADER_DB = ':memory:';

import { clearMemoryCache,put } from '@/server/cache';
import { resetDbForTests } from '@/server/db';
import {
buildPaperSummary,
cancelPaperOrder,
ensurePaperAccount,
evaluateOpenOrders,
limitCrosses,
PAPER_ACCOUNT_NAME,
placePaperOrder,
resetPaperAccount,
STARTING_BALANCES,
} from '@/server/paper';
import type { CurrencyCode, Quote } from '@/server/types';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';

const T0 = Date.parse('2026-12-18T15:00:00Z');

function quote(instrumentId: string, last: number, currency: CurrencyCode, extra: Partial<Quote> = {}): Quote {
  return {
    instrumentId,
    last,
    previousClose: last,
    change: 0,
    changePercent: 0,
    dayHigh: last,
    dayLow: last,
    open: last,
    volume: 1000,
    exchangeTimestamp: Math.floor(T0 / 1000),
    receivedAt: T0,
    tier: 'unverified',
    quality: 'cached',
    provider: 'eastmoney',
    session: null,
    currency,
    ...extra,
  };
}

const AAPL = 'equity:US:AAPL';
const MOUTAI = 'equity:CN:600519';

describe('Tom Account paper trading', () => {
  beforeEach(() => {
    resetDbForTests();
    clearMemoryCache();
    // Offline by construction: FX falls back to a network table when public
    // feeds are off, and these tests must never depend on the internet.
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('offline');
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('exists by default as "Tom Account" with virtual starting cash in each currency', () => {
    const account = ensurePaperAccount();
    expect(account.name).toBe(PAPER_ACCOUNT_NAME);
    expect(PAPER_ACCOUNT_NAME).toBe('Tom Account');
    expect(account.base_currency).toBe('USD');
    // Idempotent: calling again does not reset anything.
    expect(ensurePaperAccount().created_at).toBe(account.created_at);
    expect(STARTING_BALANCES.USD).toBe(100_000);
  });

  it('fills a market buy at the supplied real quote and records the fill source', async () => {
    const q = quote(AAPL, 200, 'USD');
    const res = await placePaperOrder({ instrumentId: AAPL, side: 'buy', type: 'market', quantity: 10 }, { quote: q, now: T0 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.order.status).toBe('filled');
    expect(res.order.fillPrice).toBe(200);
    expect(res.order.amount).toBe(2000);
    expect(res.order.fillSource).toMatchObject({ provider: 'eastmoney', exchangeTimestamp: Math.floor(T0 / 1000), quality: 'cached' });

    const summary = await buildPaperSummary({ baseCurrency: 'USD', now: T0 });
    const usd = summary.cash.find((c) => c.currency === 'USD')!;
    expect(usd.balance).toBe(98_000);
    expect(usd.reserved).toBe(0);
    expect(summary.positions).toHaveLength(1);
    expect(summary.positions[0]).toMatchObject({ instrumentId: AAPL, quantity: 10, averageCost: 200, currency: 'USD', costBasis: 2000 });
    expect(summary.account.simulated).toBe(true);
    expect(summary.account.name).toBe('Tom Account');
  });

  it('averages cost across buys and realises P&L on sells at the real quote', async () => {
    await placePaperOrder({ instrumentId: AAPL, side: 'buy', type: 'market', quantity: 10 }, { quote: quote(AAPL, 100, 'USD'), now: T0 });
    await placePaperOrder({ instrumentId: AAPL, side: 'buy', type: 'market', quantity: 10 }, { quote: quote(AAPL, 120, 'USD'), now: T0 + 1 });
    let summary = await buildPaperSummary({ baseCurrency: 'USD', now: T0 + 2 });
    expect(summary.positions[0].averageCost).toBeCloseTo(110, 9);
    expect(summary.cash.find((c) => c.currency === 'USD')!.balance).toBeCloseTo(100_000 - 1000 - 1200, 6);

    const sell = await placePaperOrder({ instrumentId: AAPL, side: 'sell', type: 'market', quantity: 4 }, { quote: quote(AAPL, 130, 'USD'), now: T0 + 3 });
    expect(sell.ok).toBe(true);
    if (sell.ok) expect(sell.order.realizedPnl).toBeCloseTo((130 - 110) * 4, 9);
    summary = await buildPaperSummary({ baseCurrency: 'USD', now: T0 + 4 });
    expect(summary.positions[0].quantity).toBe(16);
    expect(summary.positions[0].realizedPnl).toBeCloseTo(80, 9);
    expect(summary.totals.realizedPnlBase).toBeCloseTo(80, 9);
  });

  it('rejects sells larger than the position and keeps a rejected order record', async () => {
    const res = await placePaperOrder({ instrumentId: AAPL, side: 'sell', type: 'market', quantity: 1 }, { quote: quote(AAPL, 200, 'USD'), now: T0 });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('insufficient-position');
    expect(res.order?.status).toBe('rejected');
    const summary = await buildPaperSummary({ baseCurrency: 'USD', now: T0 });
    expect(summary.orders.some((o) => o.status === 'rejected' && o.reason === 'insufficient-position')).toBe(true);
  });

  it('rejects buys that exceed available virtual cash (in the instrument currency)', async () => {
    const res = await placePaperOrder({ instrumentId: MOUTAI, side: 'buy', type: 'market', quantity: 10_000 }, { quote: quote(MOUTAI, 1500, 'CNY'), now: T0 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('insufficient-cash');
    // USD cash cannot pay for a CNY trade: no silent FX conversion.
    const usd = await placePaperOrder({ instrumentId: MOUTAI, side: 'buy', type: 'market', quantity: 1 }, { quote: quote(MOUTAI, 2_000_000, 'CNY'), now: T0 });
    expect(usd.ok).toBe(false);
  });

  it('refuses to fill a market order without a real quote', async () => {
    const res = await placePaperOrder({ instrumentId: AAPL, side: 'buy', type: 'market', quantity: 1 }, { quote: null, now: T0 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('no-quote');
    const summary = await buildPaperSummary({ baseCurrency: 'USD', now: T0 });
    expect(summary.cash.find((c) => c.currency === 'USD')!.balance).toBe(100_000);
    expect(summary.positions).toHaveLength(0);
  });

  it('rests a buy limit, reserves cash, fills at the real quote when crossed, and can be cancelled', async () => {
    const placed = await placePaperOrder({ instrumentId: AAPL, side: 'buy', type: 'limit', quantity: 5, limitPrice: 180 }, { quote: quote(AAPL, 200, 'USD'), now: T0 });
    expect(placed.ok).toBe(true);
    if (!placed.ok) return;
    expect(placed.order.status).toBe('open');
    let summary = await buildPaperSummary({ baseCurrency: 'USD', now: T0 + 1 });
    let usd = summary.cash.find((c) => c.currency === 'USD')!;
    expect(usd.balance).toBe(100_000);
    expect(usd.reserved).toBe(900);
    expect(usd.available).toBe(99_100);
    expect(summary.openOrders).toHaveLength(1);

    // A quote that has not crossed leaves the order open.
    put('quote', AAPL, quote(AAPL, 190, 'USD'), 60_000, 'eastmoney');
    expect(evaluateOpenOrders(T0 + 2)).toBe(0);
    expect(limitCrosses({ side: 'buy', limitPrice: 180 }, 190)).toBe(false);

    // A quote at or below the limit fills the order at the real quote price.
    put('quote', AAPL, quote(AAPL, 176, 'USD'), 60_000, 'eastmoney');
    expect(evaluateOpenOrders(T0 + 3)).toBe(1);
    summary = await buildPaperSummary({ baseCurrency: 'USD', now: T0 + 4 });
    usd = summary.cash.find((c) => c.currency === 'USD')!;
    expect(usd.reserved).toBe(0);
    expect(usd.balance).toBeCloseTo(100_000 - 5 * 176, 6);
    expect(summary.positions[0].quantity).toBe(5);
    expect(summary.positions[0].averageCost).toBe(176);
    expect(summary.openOrders).toHaveLength(0);

    // Cancelling an open order releases reserved cash.
    const second = await placePaperOrder({ instrumentId: AAPL, side: 'buy', type: 'limit', quantity: 2, limitPrice: 150 }, { quote: quote(AAPL, 200, 'USD'), now: T0 + 5 });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    summary = await buildPaperSummary({ baseCurrency: 'USD', now: T0 + 6 });
    expect(summary.cash.find((c) => c.currency === 'USD')!.reserved).toBe(300);
    const cancelled = cancelPaperOrder(second.order.id, T0 + 7);
    expect(cancelled.ok).toBe(true);
    expect(cancelled.order?.status).toBe('cancelled');
    summary = await buildPaperSummary({ baseCurrency: 'USD', now: T0 + 8 });
    expect(summary.cash.find((c) => c.currency === 'USD')!.reserved).toBe(0);
  });

  it('reserves shares for resting sell limits and fills when the quote crosses upward', async () => {
    await placePaperOrder({ instrumentId: AAPL, side: 'buy', type: 'market', quantity: 10 }, { quote: quote(AAPL, 100, 'USD'), now: T0 });
    const sell = await placePaperOrder({ instrumentId: AAPL, side: 'sell', type: 'limit', quantity: 6, limitPrice: 130 }, { quote: quote(AAPL, 100, 'USD'), now: T0 + 1 });
    expect(sell.ok).toBe(true);
    if (!sell.ok) return;
    expect(sell.order.status).toBe('open');
    // Reserved shares cannot be sold twice.
    const over = await placePaperOrder({ instrumentId: AAPL, side: 'sell', type: 'limit', quantity: 5, limitPrice: 130 }, { quote: quote(AAPL, 100, 'USD'), now: T0 + 2 });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.code).toBe('insufficient-position');

    put('quote', AAPL, quote(AAPL, 131, 'USD'), 60_000, 'eastmoney');
    expect(evaluateOpenOrders(T0 + 3)).toBe(1);
    const summary = await buildPaperSummary({ baseCurrency: 'USD', now: T0 + 4 });
    expect(summary.positions[0].quantity).toBe(4);
    expect(summary.positions[0].realizedPnl).toBeCloseTo((131 - 100) * 6, 9);
    expect(summary.cash.find((c) => c.currency === 'USD')!.balance).toBeCloseTo(100_000 - 1000 + 131 * 6, 6);
    expect(summary.openOrders).toHaveLength(0);
  });

  it('resets Tom Account to its starting balances without touching anything else', async () => {
    await placePaperOrder({ instrumentId: AAPL, side: 'buy', type: 'market', quantity: 10 }, { quote: quote(AAPL, 100, 'USD'), now: T0 });
    resetPaperAccount(T0 + 5);
    const summary = await buildPaperSummary({ baseCurrency: 'USD', now: T0 + 6 });
    expect(summary.positions).toHaveLength(0);
    expect(summary.orders).toHaveLength(0);
    expect(summary.cash.find((c) => c.currency === 'USD')!.balance).toBe(100_000);
    expect(summary.account.resetAt).toBe(T0 + 5);
  });

  it('reports missing FX rates instead of silently adding currencies', async () => {
    await placePaperOrder({ instrumentId: MOUTAI, side: 'buy', type: 'market', quantity: 100 }, { quote: quote(MOUTAI, 1200, 'CNY'), now: T0 });
    const summary = await buildPaperSummary({ baseCurrency: 'USD', now: T0 + 1 });
    expect(summary.fx).toBeNull();
    // Without an FX table the CNY wallet and position cannot become USD; they
    // are listed in missingFx and the USD-only total excludes them.
    expect(summary.totals.missingFx).toContain('CNY');
    expect(summary.totals.cashBase).toBe(100_000);
    expect(summary.totals.equityBase).toBe(100_000);
    expect(summary.cash.find((c) => c.currency === 'CNY')!.balance).toBe(1_000_000 - 120_000);
  });
});
