import type {
  PaperCash,
  PaperOrder,
  PaperOrderResult,
  PaperPosition,
  PaperSummary,
} from '../shared/api';
import { peek } from './cache';
import { getDb } from './db';
import { convert } from './providers/fx';
import { fx, getSnapshots, resolveInstrument } from './service';
import type { CurrencyCode, DataQuality, Quote } from './types';
import { randomUUID } from 'node:crypto';

/**
 * Tom Account — the built-in paper-trading (simulated) account.
 *
 * Honesty contract (mirrors docs/DATA_ACCURACY.md):
 *  1. It is explicitly simulated. The account is named "Tom Account" in the
 *     UI, but every surface that shows it carries a paper-trading label; no
 *     order ever leaves this machine and no broker is connected.
 *  2. Fills use the last real market quote our providers delivered — never a
 *     synthetic price. If no real quote exists, a market order is rejected
 *     with `no-quote` instead of inventing a fill. Each fill stores which
 *     provider produced the price, the venue timestamp and the quality label.
 *  3. No fees, no slippage, no margin, no short selling, no automatic FX
 *     conversion. Each currency has its own virtual cash wallet; a trade is
 *     paid in the instrument's trading currency. Totals in a display currency
 *     use the same explicit FX table as the Portfolio page and say so.
 *  4. Limit orders stay open until a real quote crosses the limit, are
 *     re-evaluated whenever fresh quotes land, and can be cancelled. Buy
 *     limits reserve cash; sell limits reserve shares.
 */

export const PAPER_ACCOUNT_ID = 'default';
export const PAPER_ACCOUNT_NAME = 'Tom Account';

/** Virtual starting cash per currency. Large enough to trade across markets; not real money. */
export const STARTING_BALANCES: Record<CurrencyCode, number> = {
  USD: 100_000,
  CNY: 1_000_000,
  HKD: 1_000_000,
  JPY: 15_000_000,
  EUR: 100_000,
  GBP: 100_000,
  KRW: 100_000_000,
  TWD: 3_000_000,
  INR: 10_000_000,
  AUD: 150_000,
  BRL: 500_000,
};

export type PaperSide = 'buy' | 'sell';
export type PaperOrderType = 'market' | 'limit';
export type PaperOrderStatus = 'open' | 'filled' | 'cancelled' | 'rejected';

export interface PlaceOrderInput {
  instrumentId: string;
  side: PaperSide;
  type: PaperOrderType;
  quantity: number;
  limitPrice?: number | null;
}

export type PlaceOrderResult =
  | { ok: true; order: PaperOrder }
  | { ok: false; code: string; message: string; order: PaperOrder | null };

interface AccountRow {
  id: string;
  name: string;
  base_currency: string;
  starting_balances: string;
  created_at: number;
  reset_at: number | null;
}

interface CashRow {
  currency: string;
  balance: number;
  reserved: number;
}

interface PositionRow {
  instrument_id: string;
  quantity: number;
  average_cost: number;
  currency: string;
  realized_pnl: number;
  opened_at: number;
  updated_at: number;
}

interface OrderRow {
  id: string;
  instrument_id: string;
  side: string;
  type: string;
  quantity: number;
  limit_price: number | null;
  status: string;
  fill_price: number | null;
  filled_quantity: number;
  currency: string;
  amount: number | null;
  realized_pnl: number | null;
  reason: string | null;
  fill_provider: string | null;
  fill_quote_ts: number | null;
  fill_quote_received: number | null;
  fill_quality: string | null;
  created_at: number;
  updated_at: number;
}

const EPS = 1e-9;

function tx<T>(fn: () => T): T {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Create the account and its starting wallets on first use. Idempotent. */
export function ensurePaperAccount(): AccountRow {
  const db = getDb();
  let row = db.prepare('SELECT * FROM paper_account WHERE id = ?').get(PAPER_ACCOUNT_ID) as AccountRow | undefined;
  if (!row) {
    const now = Date.now();
    tx(() => {
      db.prepare('INSERT INTO paper_account (id, name, base_currency, starting_balances, created_at, reset_at) VALUES (?, ?, ?, ?, ?, NULL)').run(
        PAPER_ACCOUNT_ID,
        PAPER_ACCOUNT_NAME,
        'USD',
        JSON.stringify(STARTING_BALANCES),
        now,
      );
      const insert = db.prepare('INSERT OR IGNORE INTO paper_cash (currency, balance, reserved) VALUES (?, ?, 0)');
      for (const [currency, balance] of Object.entries(STARTING_BALANCES)) insert.run(currency, balance);
    });
    row = db.prepare('SELECT * FROM paper_account WHERE id = ?').get(PAPER_ACCOUNT_ID) as unknown as AccountRow;
  }
  return row;
}

function cashRow(currency: string): CashRow {
  let row = getDb().prepare('SELECT * FROM paper_cash WHERE currency = ?').get(currency) as unknown as CashRow | undefined;
  if (!row) {
    getDb().prepare('INSERT OR IGNORE INTO paper_cash (currency, balance, reserved) VALUES (?, 0, 0)').run(currency);
    row = getDb().prepare('SELECT * FROM paper_cash WHERE currency = ?').get(currency) as unknown as CashRow;
  }
  return row;
}

/** Quantity of an instrument already committed to open sell orders (excluding one order id). */
function reservedShares(instrumentId: string, excludeOrderId?: string): number {
  const rows = getDb().prepare("SELECT id, quantity FROM paper_order WHERE instrument_id = ? AND side = 'sell' AND status = 'open'").all(instrumentId) as unknown as { id: string; quantity: number }[];
  return rows.reduce((sum, r) => (r.id === excludeOrderId ? sum : sum + r.quantity), 0);
}

function rowToOrder(r: OrderRow): PaperOrder {
  return {
    id: r.id,
    instrumentId: r.instrument_id,
    instrument: resolveInstrument(r.instrument_id),
    side: r.side as PaperSide,
    type: r.type as PaperOrderType,
    quantity: r.quantity,
    limitPrice: r.limit_price,
    status: r.status as PaperOrderStatus,
    fillPrice: r.fill_price,
    filledQuantity: r.filled_quantity,
    currency: r.currency as CurrencyCode,
    amount: r.amount,
    realizedPnl: r.realized_pnl,
    reason: r.reason,
    fillSource: r.fill_provider
      ? {
          provider: r.fill_provider,
          exchangeTimestamp: r.fill_quote_ts,
          receivedAt: r.fill_quote_received ?? 0,
          quality: (r.fill_quality ?? 'cached') as DataQuality,
        }
      : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function getOrderRow(id: string): OrderRow | undefined {
  return getDb().prepare('SELECT * FROM paper_order WHERE id = ?').get(id) as OrderRow | undefined;
}

/**
 * Apply a fill to cash, position and the order row. Runs inside the caller's
 * transaction. `fillPrice` is the real quote price used for the fill.
 */
function applyFill(order: OrderRow, fillPrice: number, quote: Quote | null, now: number): void {
  const db = getDb();
  const currency = order.currency;
  const qty = order.quantity;
  const cash = cashRow(currency);
  let realized: number | null = null;

  // Release any cash reserved when a limit buy was placed.
  let reserved = cash.reserved;
  let balance = cash.balance;
  if (order.type === 'limit' && order.side === 'buy' && order.limit_price !== null) {
    reserved = Math.max(0, reserved - qty * order.limit_price);
  }

  if (order.side === 'buy') {
    balance -= qty * fillPrice;
    db.prepare('UPDATE paper_cash SET balance = ?, reserved = ? WHERE currency = ?').run(balance, reserved, currency);
    const pos = db.prepare('SELECT * FROM paper_position WHERE instrument_id = ?').get(order.instrument_id) as PositionRow | undefined;
    if (pos) {
      const newQty = pos.quantity + qty;
      const avg = (pos.quantity * pos.average_cost + qty * fillPrice) / newQty;
      db.prepare('UPDATE paper_position SET quantity = ?, average_cost = ?, updated_at = ? WHERE instrument_id = ?').run(newQty, avg, now, order.instrument_id);
    } else {
      db.prepare('INSERT INTO paper_position (instrument_id, quantity, average_cost, currency, realized_pnl, opened_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)').run(
        order.instrument_id,
        qty,
        fillPrice,
        currency,
        now,
        now,
      );
    }
  } else {
    balance += qty * fillPrice;
    db.prepare('UPDATE paper_cash SET balance = ?, reserved = ? WHERE currency = ?').run(balance, reserved, currency);
    const pos = db.prepare('SELECT * FROM paper_position WHERE instrument_id = ?').get(order.instrument_id) as PositionRow | undefined;
    if (pos) {
      realized = (fillPrice - pos.average_cost) * qty;
      const remaining = pos.quantity - qty;
      // The row is kept at quantity 0 so realised P&L for closed positions
      // stays in the account totals; active-position queries filter it out.
      db.prepare('UPDATE paper_position SET quantity = ?, realized_pnl = realized_pnl + ?, updated_at = ? WHERE instrument_id = ?').run(
        Math.abs(remaining) < EPS ? 0 : remaining,
        realized,
        now,
        order.instrument_id,
      );
    }
  }

  db.prepare('UPDATE paper_order SET status = ?, fill_price = ?, filled_quantity = ?, amount = ?, realized_pnl = ?, fill_provider = ?, fill_quote_ts = ?, fill_quote_received = ?, fill_quality = ?, updated_at = ? WHERE id = ?').run(
    'filled',
    fillPrice,
    qty,
    qty * fillPrice,
    realized,
    quote?.provider ?? null,
    quote?.exchangeTimestamp ?? null,
    quote?.receivedAt ?? null,
    quote?.quality ?? null,
    now,
    order.id,
  );
}

function rejectOrder(id: string, reason: string, now: number): void {
  getDb().prepare("UPDATE paper_order SET status = 'rejected', reason = ?, updated_at = ? WHERE id = ?").run(reason, now, id);
}

function quoteFromCache(instrumentId: string): Quote | null {
  const q = peek<Quote>('quote', instrumentId)?.value ?? null;
  return q && Number.isFinite(q.last) && q.last > 0 ? q : null;
}

/** Does this quote cross the order's limit? */
export function limitCrosses(order: Pick<PaperOrder, 'side' | 'limitPrice'>, last: number): boolean {
  if (order.limitPrice === null || !Number.isFinite(last)) return false;
  return order.side === 'buy' ? last <= order.limitPrice + EPS : last >= order.limitPrice - EPS;
}

/**
 * Place a simulated order. Market orders fill immediately at the latest real
 * quote; limit orders fill immediately when the quote already crosses, and
 * otherwise rest as open orders with cash/shares reserved.
 */
export async function placePaperOrder(input: PlaceOrderInput, opts: { now?: number; quote?: Quote | null } = {}): Promise<PlaceOrderResult> {
  ensurePaperAccount();
  const now = opts.now ?? Date.now();
  const reject = (code: string, message: string, orderRow?: OrderRow): PlaceOrderResult => ({
    ok: false,
    code,
    message,
    order: orderRow ? rowToOrder(orderRow) : null,
  });

  if (!input || typeof input !== 'object') return reject('bad-request', 'Order must be an object.');
  if (input.side !== 'buy' && input.side !== 'sell') return reject('bad-request', 'side must be buy or sell.');
  if (input.type !== 'market' && input.type !== 'limit') return reject('bad-request', 'type must be market or limit.');
  if (typeof input.quantity !== 'number' || !Number.isFinite(input.quantity) || input.quantity <= 0 || input.quantity > 1e9) {
    return reject('bad-quantity', 'Quantity must be a positive number.');
  }
  const instrument = resolveInstrument(String(input.instrumentId ?? ''));
  if (!instrument) return reject('unknown-instrument', 'Unknown instrument.');
  if (input.type === 'limit') {
    if (typeof input.limitPrice !== 'number' || !Number.isFinite(input.limitPrice) || input.limitPrice <= 0) {
      return reject('bad-limit', 'A limit price greater than zero is required for limit orders.');
    }
  }

  // Resolve the real quote to trade against. Market orders require one.
  let quote: Quote | null = null;
  if (opts.quote !== undefined) {
    quote = opts.quote && Number.isFinite(opts.quote.last) && opts.quote.last > 0 ? opts.quote : null;
  } else {
    const snaps = await getSnapshots([instrument.id], { mode: 'await', deadlineMs: 6_000 });
    const q = snaps[0]?.quote ?? null;
    quote = q && Number.isFinite(q.last) && q.last > 0 ? q : null;
  }

  const currency = instrument.currency;
  const db = getDb();
  const id = `po_${randomUUID()}`;
  const limitPrice = input.type === 'limit' ? (input.limitPrice as number) : null;

  return tx((): PlaceOrderResult => {
    // Insert as a pending row first so every attempt (including a rejection)
    // leaves an auditable record in the order history.
    db.prepare(
      'INSERT INTO paper_order (id, instrument_id, side, type, quantity, limit_price, status, currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, instrument.id, input.side, input.type, input.quantity, limitPrice, 'open', currency, now, now);
    const row = getOrderRow(id)!;

    if (input.type === 'market' && !quote) {
      rejectOrder(id, 'no-quote', now);
      return reject('no-quote', 'No real quote is available for this instrument, so the simulated order cannot be filled.', getOrderRow(id));
    }

    const cash = cashRow(currency);
    const available = cash.balance - cash.reserved;
    const buyUnit = input.type === 'market' ? quote!.last : limitPrice!;
    if (input.side === 'buy') {
      const required = input.quantity * buyUnit;
      if (required > available + 1e-6) {
        rejectOrder(id, 'insufficient-cash', now);
        return reject('insufficient-cash', `Not enough virtual ${currency} cash: need ${required.toFixed(2)}, available ${available.toFixed(2)}.`, getOrderRow(id));
      }
    } else {
      const pos = db.prepare('SELECT * FROM paper_position WHERE instrument_id = ?').get(instrument.id) as PositionRow | undefined;
      const held = pos?.quantity ?? 0;
      const free = held - reservedShares(instrument.id, id);
      if (input.quantity > free + 1e-9) {
        rejectOrder(id, 'insufficient-position', now);
        return reject('insufficient-position', `Not enough shares to sell: held ${held}, available to sell ${free}.`, getOrderRow(id));
      }
    }

    if (input.type === 'market') {
      applyFill(row, quote!.last, quote, now);
      return { ok: true, order: rowToOrder(getOrderRow(id)!) };
    }

    // Limit order: fill now when the market already crosses the limit, at the
    // real quote price (price improvement), else rest with reservations.
    if (quote && limitCrosses({ side: input.side, limitPrice }, quote.last)) {
      applyFill(row, quote.last, quote, now);
      return { ok: true, order: rowToOrder(getOrderRow(id)!) };
    }
    if (input.side === 'buy') {
      db.prepare('UPDATE paper_cash SET reserved = reserved + ? WHERE currency = ?').run(input.quantity * limitPrice!, currency);
    }
    return { ok: true, order: rowToOrder(getOrderRow(id)!) };
  });
}

/**
 * Re-check resting limit orders against the latest cached real quotes. Called
 * after every provider refresh and whenever the account is read.
 */
export function evaluateOpenOrders(now = Date.now()): number {
  ensurePaperAccount();
  const open = getDb().prepare("SELECT * FROM paper_order WHERE status = 'open' ORDER BY created_at").all() as unknown as OrderRow[];
  let filled = 0;
  for (const row of open) {
    const quote = quoteFromCache(row.instrument_id);
    if (!quote) continue;
    const order = rowToOrder(row);
    if (!limitCrosses(order, quote.last)) continue;
    tx(() => {
      const fresh = getOrderRow(row.id);
      if (!fresh || fresh.status !== 'open') return;
      applyFill(fresh, quote.last, quote, now);
      filled += 1;
    });
  }
  return filled;
}

export function cancelPaperOrder(id: string, now = Date.now()): { ok: boolean; code: string | null; order: PaperOrder | null } {
  ensurePaperAccount();
  return tx(() => {
    const row = getOrderRow(id);
    if (!row) return { ok: false, code: 'not-found', order: null };
    if (row.status !== 'open') return { ok: false, code: 'not-open', order: rowToOrder(row) };
    if (row.side === 'buy' && row.type === 'limit' && row.limit_price !== null) {
      const cash = cashRow(row.currency);
      const reserved = Math.max(0, cash.reserved - row.quantity * row.limit_price);
      getDb().prepare('UPDATE paper_cash SET reserved = ? WHERE currency = ?').run(reserved, row.currency);
    }
    getDb().prepare("UPDATE paper_order SET status = 'cancelled', updated_at = ? WHERE id = ?").run(now, id);
    return { ok: true, code: null, order: rowToOrder(getOrderRow(id)!) };
  });
}

/** Reset Tom Account to its starting virtual balances. Real user data is untouched. */
export function resetPaperAccount(now = Date.now()): void {
  ensurePaperAccount();
  const db = getDb();
  tx(() => {
    db.exec('DELETE FROM paper_order');
    db.exec('DELETE FROM paper_position');
    db.exec('UPDATE paper_cash SET reserved = 0');
    for (const [currency, balance] of Object.entries(STARTING_BALANCES)) {
      db.prepare('INSERT INTO paper_cash (currency, balance, reserved) VALUES (?, ?, 0) ON CONFLICT(currency) DO UPDATE SET balance = excluded.balance, reserved = 0').run(currency, balance);
    }
    db.prepare('UPDATE paper_account SET reset_at = ? WHERE id = ?').run(now, PAPER_ACCOUNT_ID);
  });
}

export function listPaperOrders(limit = 100): PaperOrder[] {
  ensurePaperAccount();
  const rows = getDb().prepare('SELECT * FROM paper_order ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit) as unknown as OrderRow[];
  return rows.map(rowToOrder);
}

export interface PaperSummaryOptions {
  baseCurrency?: CurrencyCode;
  now?: number;
}

/**
 * Full snapshot of Tom Account: wallets, positions marked at the latest real
 * quotes, open and recent orders, and totals converted to a display currency
 * with the same explicit FX rule the Portfolio page uses.
 */
export async function buildPaperSummary(opts: PaperSummaryOptions = {}): Promise<PaperSummary> {
  const account = ensurePaperAccount();
  const now = opts.now ?? Date.now();
  const baseCurrency = opts.baseCurrency ?? 'USD';
  evaluateOpenOrders(now);

  const db = getDb();
  const cashRows = db.prepare('SELECT * FROM paper_cash ORDER BY currency').all() as unknown as CashRow[];
  const positionRows = db.prepare('SELECT * FROM paper_position ORDER BY updated_at DESC').all() as unknown as PositionRow[];
  const orderRows = db.prepare('SELECT * FROM paper_order ORDER BY created_at DESC, rowid DESC LIMIT 100').all() as unknown as OrderRow[];

  const activePositions = positionRows.filter((p) => p.quantity > EPS);
  const ids = [...new Set([...activePositions.map((p) => p.instrument_id), ...orderRows.filter((o) => o.status === 'open').map((o) => o.instrument_id)])];
  const snapshots = ids.length ? await getSnapshots(ids, { mode: 'stale' }) : [];
  const snapById = new Map(snapshots.map((s) => [s.instrument.id, s]));
  const { rate: fxRate, issue: fxIssue } = await fx();

  const positions: PaperPosition[] = activePositions.map((p) => {
    const instrument = resolveInstrument(p.instrument_id);
    const snap = snapById.get(p.instrument_id) ?? null;
    const quote = snap?.quote ?? null;
    const last = quote && Number.isFinite(quote.last) ? quote.last : null;
    const marketValue = last !== null ? last * p.quantity : null;
    const costBasis = p.average_cost * p.quantity;
    const unrealizedPnl = marketValue !== null ? marketValue - costBasis : null;
    return {
      instrumentId: p.instrument_id,
      instrument,
      quantity: p.quantity,
      averageCost: p.average_cost,
      currency: p.currency as CurrencyCode,
      last,
      quote,
      status: snap?.status ?? null,
      marketValue,
      costBasis,
      unrealizedPnl,
      unrealizedPnlPercent: unrealizedPnl !== null && costBasis > 0 ? (unrealizedPnl / costBasis) * 100 : null,
      realizedPnl: p.realized_pnl,
      marketValueBase: marketValue !== null ? convert(marketValue, p.currency as CurrencyCode, baseCurrency, fxRate) : null,
      weight: null,
    };
  });

  // Totals. Anything whose FX rate is unknown is reported as missing and left
  // out of the converted figure — never silently added at an assumed rate.
  const missingFx = new Set<string>();
  const add = (current: number, amount: number, currency: CurrencyCode): number => {
    const converted = convert(amount, currency, baseCurrency, fxRate);
    if (converted === null) {
      missingFx.add(currency);
      return current;
    }
    return current + converted;
  };
  let cashBase = 0;
  let positionsBase = 0;
  let costBase = 0;
  let unrealizedBase = 0;
  let realizedBase = 0;
  for (const c of cashRows) {
    if (Math.abs(c.balance) < EPS) continue;
    cashBase = add(cashBase, c.balance, c.currency as CurrencyCode);
  }
  for (const p of positions) {
    if (p.marketValue !== null) positionsBase = add(positionsBase, p.marketValue, p.currency);
    costBase = add(costBase, p.costBasis, p.currency);
    if (p.unrealizedPnl !== null) unrealizedBase = add(unrealizedBase, p.unrealizedPnl, p.currency);
  }
  for (const p of positionRows) {
    if (Math.abs(p.realized_pnl) < EPS) continue;
    realizedBase = add(realizedBase, p.realized_pnl, p.currency as CurrencyCode);
  }
  const equityBase = cashBase + positionsBase;

  for (const p of positions) {
    p.weight = p.marketValueBase !== null && positionsBase ? (p.marketValueBase / positionsBase) * 100 : null;
  }

  const cash: PaperCash[] = cashRows.map((c) => ({
    currency: c.currency as CurrencyCode,
    balance: c.balance,
    reserved: c.reserved,
    available: c.balance - c.reserved,
  }));

  const orders = orderRows.map(rowToOrder);
  const starting = JSON.parse(account.starting_balances) as Record<string, number>;

  return {
    account: {
      id: account.id,
      name: account.name,
      simulated: true,
      note: 'Paper trading only — simulated virtual money, fills at real quotes, no orders are sent to any broker.',
      createdAt: account.created_at,
      resetAt: account.reset_at,
    },
    baseCurrency,
    startingBalances: starting as Partial<Record<CurrencyCode, number>>,
    cash,
    positions,
    openOrders: orders.filter((o) => o.status === 'open'),
    orders,
    totals: {
      equityBase,
      cashBase,
      positionsBase,
      costBase,
      unrealizedPnlBase: unrealizedBase,
      realizedPnlBase: realizedBase,
      missingFx: [...missingFx],
    },
    fx: fxRate
      ? {
          rate: fxRate.quotes[baseCurrency] ?? (baseCurrency === 'USD' ? 1 : NaN),
          at: fxRate.sourceAt,
          source: fxRate.provider,
          tier: fxRate.tier,
        }
      : null,
    fxIssue: fxIssue ?? null,
    generatedAt: now,
  };
}

/** Shape returned to the API client after a mutation. */
export function toOrderResult(result: PlaceOrderResult): Omit<PaperOrderResult, 'summary'> {
  return result.ok
    ? { ok: true, order: result.order, code: null, message: null }
    : { ok: false, order: result.order, code: result.code, message: result.message };
}
