import { afterEach, expect, it, vi } from 'vitest';
vi.hoisted(() => {
  process.env.TOMTRADER_DB = ':memory:';
  process.env.TOMTRADER_DEMO = '0';
  process.env.TOMTRADER_PUBLIC_FEEDS = '1';
  delete process.env.HITHINK_FINANCE_API_KEY;
  delete process.env.FINNHUB_API_KEY;
});
import { resolveInstrument, snapshotOf } from '@/server/service';
import type { Quote } from '@/server/types';

/**
 * A row with no quote has to say why. "Unavailable" on its own does not tell a
 * reader whether a source exists that could answer, so the snapshot carries
 * which sources cover the symbol and whether any of them answered.
 */

const feeds = process.env.TOMTRADER_PUBLIC_FEEDS;
afterEach(() => { process.env.TOMTRADER_PUBLIC_FEEDS = feeds; });

it('names the sources that cover a symbol which has not answered', () => {
  const snap = snapshotOf(resolveInstrument('index:US:^RUT')!, null, 1_700_000_000_000);
  expect(snap.issue).toMatchObject({ reason: 'no-answer', provider: 'yahoo' });
});

it('says so when no enabled source covers the symbol at all', () => {
  process.env.TOMTRADER_PUBLIC_FEEDS = '0';
  const snap = snapshotOf(resolveInstrument('index:US:^RUT')!, null, 1_700_000_000_000);
  expect(snap.issue).toMatchObject({ reason: 'no-provider', provider: 'none' });
});

it('leaves a priced snapshot without an issue', () => {
  const apple = resolveInstrument('equity:US:AAPL')!;
  const quote: Quote = {
    instrumentId: apple.id,
    last: 100,
    previousClose: 99,
    change: 1,
    changePercent: 1,
    dayHigh: null,
    dayLow: null,
    open: null,
    volume: null,
    exchangeTimestamp: null,
    receivedAt: 1_700_000_000_000,
    tier: 'delayed-15',
    quality: 'delayed',
    provider: 'yahoo',
    session: null,
    currency: 'USD',
  };
  expect(snapshotOf(apple, quote, 1_700_000_000_000).issue).toBeNull();
});
