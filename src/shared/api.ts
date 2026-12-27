import type {
BarInterval,
BarRange,
Bars,
DataQuality,
ExchangeCode,
FeedTier,
Instrument,
InstrumentMetadata,
MarketCode,
MarketStatus,
NewsItem,
Quote,
} from '../server/types';

/** Wire shapes shared by the API routes and the client. One definition, no drift. */

export interface QuoteSnapshot {
  instrument: Instrument;
  quote: Quote | null;
  status: MarketStatus;
  /** Populated when the last fetch for this instrument failed. */
  issue?: {
    provider: string;
    reason: string;
    message: string;
    at: number;
  } | null;
  sparkline?: number[] | null;
}

export interface OverviewResponse {
  generatedAt: number;
  groups: {
    market: MarketCode;
    snapshots: QuoteSnapshot[];
  }[];
  commodities: QuoteSnapshot[];
  currencies: QuoteSnapshot[];
  clock: ClockRow[];
  sources: SourceHealth[];
  /** True when the board has no fresh value for a venue that is trading — see `isServedFromCache`. */
  servedFromCache: boolean;
}

/**
 * True when the board carries nothing a live fetch delivered: every priced row
 * is `cached`/`stale` while at least one venue is trading.
 *
 * `cached` is also the honest label for a venue whose session has finished, so
 * "any cached row" was true at almost every hour of the day and told the reader
 * nothing. One closed venue must not make the page claim the whole board is
 * saved data — each row already carries its own badge. The page-level warning
 * is for the case a reader can act on: a venue is open and we hold no fresh
 * value for it.
 */
export function isServedFromCache(snapshots: Pick<QuoteSnapshot, 'quote' | 'status'>[]): boolean {
  const priced = snapshots.filter((s) => s.quote !== null);
  if (!priced.length) return false;
  const anyOpen = priced.some((s) => s.status.state === 'open');
  const allFromDisk = priced.every((s) => s.quote!.quality === 'cached' || s.quote!.quality === 'stale');
  return anyOpen && allFromDisk;
}

export interface ClockRow {
  exchange: ExchangeCode;
  status: MarketStatus;
  localTime: number;
  /** UTC ms of the open of the current or next session segment. */
  sessionOpenAt: number | null;
  sessionCloseAt: number | null;
  /** Segments for the exchange-local day that contains "now", plus the next day. */
  timeline: { openAt: number; closeAt: number; date: string; earlyClose: boolean; lateOpen: boolean; holiday: string | null }[];
  /**
   * Pre- and post-auction windows of the venue day (empty when the venue has
   * none) — the SAME helper (`extendedWindows`) feeds the status machine and
   * the client-side lite clock, so API consumers and the UI can never drift.
   */
  extendedToday: { openAt: number; closeAt: number; kind: 'pre' | 'after' }[];
  headline: { instrumentId: string; changePercent: number | null } | null;
}

export interface SourceHealth {
  provider: string;
  label: string;
  ok: boolean;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
  consecutiveErrors: number;
  cooldownMs: number;
  /** True while a failed capability's cooldown window is still open right now,
   * even when another capability answers (`ok` can be true at the same time).
   * The server always sends it; older mocked frames may omit it. */
  cooling?: boolean;
  tier: FeedTier;
  note: string;
}

export interface DetailResponse {
  instrument: Instrument;
  snapshot: QuoteSnapshot;
  metadata: InstrumentMetadata | null;
  metadataIssue: string | null;
  related: QuoteSnapshot[];
}

export interface BarsResponse {
  /** The vendor series; null when nothing could be fetched or restored. */
  series: Bars | null;
  issue: string | null;
  /** When `series` is null: the nearest range with stored history, so the
   *  empty state can offer one honest way out instead of a blank canvas. */
  availableRange?: BarRange | null;
  /** Chart-axis encoding applied server-side so the axis reads exchange-local time. */
  axisTimezone: string;
  axisOffsetMinutes: number;
}

export interface SearchResponse {
  query: string;
  results: {
    instrument: Instrument;
    matchedOn: string;
    quote: Quote | null;
    status: MarketStatus | null;
  }[];
  source: 'local' | 'local+vendor' | 'vendor';
  tookMs: number;
  issue: string | null;
  /** True when a remote search leg failed; results shown may be local-list only. */
  degraded?: boolean;
}

export interface HeatmapCell {
  instrumentId: string;
  name: string;
  nameZh: string | null;
  market: MarketCode;
  sector: string;
  changePercent: number | null;
  last: number | null;
  marketCap: number | null;
  /** Weight actually used to size the tile, and what it came from. */
  weight: number;
  weightSource: 'market-cap' | 'equal';
  quality: DataQuality;
}

export interface HeatmapResponse {
  pool: string;
  period: 'intraday' | '5d' | '1m';
  cells: HeatmapCell[];
  /** Present when the pool could only be partly filled. */
  coverage: { requested: number; withData: number; note: string; noteZh: string };
  generatedAt: number;
}

export interface MoversResponse {
  gainers: QuoteSnapshot[];
  losers: QuoteSnapshot[];
  mostActive: QuoteSnapshot[];
  /** Honest sample-size line (device audit 2026-12-22: an EU board of three priced names rendered three 'different' lists of the same three). */
  coverage: { requested: number; withData: number; note: string; noteZh: string };
  generatedAt: number;
}

export interface PortfolioPosition {
  id: string;
  instrument: Instrument;
  quantity: number;
  averageCost: number;
  currency: CurrencyCodeAlias;
  purchasedAt: string;
  quote: QuoteSnapshot | null;
  marketValue: number | null;
  /** Cost basis restated in the valuation currency; null when no rate exists. */
  costInValuation: number | null;
  costBasis: number;
  unrealizedPnl: number | null;
  unrealizedPnlPercent: number | null;
  weight: number | null;
  /** Set when valuation needs an FX rate we do not have. */
  blockedReason: string | null;
}

export type CurrencyCodeAlias = 'USD' | 'CNY' | 'HKD' | 'JPY' | 'EUR' | 'GBP' | 'KRW' | 'TWD' | 'INR' | 'AUD' | 'BRL';

export interface PortfolioSummary {
  positions: PortfolioPosition[];
  totalValue: number | null;
  totalCost: number;
  totalPnl: number | null;
  totalPnlPercent: number | null;
  valuationCurrency: CurrencyCodeAlias;
  fx: { rate: number; at: number; source: string; tier: FeedTier } | null;
  /** Total value if the missing-rate positions were excluded, and why. */
  partialCoverage: { covered: number; uncovered: number; note: string | null };
  byCountry: { market: MarketCode; value: number; weight: number }[];
  bySector: { sector: string; value: number; weight: number }[];
  byCurrency: { currency: string; value: number; weight: number }[];
  generatedAt: number;
  issue: string | null;
}

export interface AlertEvaluation {
  alertId: string;
  instrumentId: string;
  fired: boolean;
  price: number | null;
  detail: string | null;
  skippedReason?: 'cooldown' | 'no-data' | 'disabled' | 'not-armed';
}

/* ------------------------------------------------------------ Tom Account (paper trading) */

export interface PaperCash {
  currency: import('../server/types').CurrencyCode;
  balance: number;
  reserved: number;
  available: number;
}

export interface PaperPosition {
  instrumentId: string;
  instrument: Instrument | null;
  quantity: number;
  averageCost: number;
  currency: import('../server/types').CurrencyCode;
  last: number | null;
  quote: Quote | null;
  status: MarketStatus | null;
  marketValue: number | null;
  costBasis: number;
  unrealizedPnl: number | null;
  unrealizedPnlPercent: number | null;
  realizedPnl: number;
  marketValueBase: number | null;
  weight: number | null;
}

export interface PaperOrder {
  id: string;
  instrumentId: string;
  instrument: Instrument | null;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  quantity: number;
  limitPrice: number | null;
  status: 'open' | 'filled' | 'cancelled' | 'rejected';
  fillPrice: number | null;
  filledQuantity: number;
  currency: import('../server/types').CurrencyCode;
  amount: number | null;
  realizedPnl: number | null;
  reason: string | null;
  fillSource: { provider: string; exchangeTimestamp: number | null; receivedAt: number; quality: DataQuality } | null;
  createdAt: number;
  updatedAt: number;
}

export interface PaperSummary {
  account: { id: string; name: string; simulated: true; note: string; createdAt: number; resetAt: number | null };
  baseCurrency: import('../server/types').CurrencyCode;
  startingBalances: Partial<Record<import('../server/types').CurrencyCode, number>>;
  cash: PaperCash[];
  positions: PaperPosition[];
  openOrders: PaperOrder[];
  orders: PaperOrder[];
  totals: {
    equityBase: number | null;
    cashBase: number | null;
    positionsBase: number | null;
    costBase: number | null;
    unrealizedPnlBase: number | null;
    realizedPnlBase: number | null;
    missingFx: string[];
  };
  fx: { rate: number; at: number; source: string; tier: FeedTier } | null;
  fxIssue: string | null;
  generatedAt: number;
}

export interface PaperOrderResult {
  ok: boolean;
  order: PaperOrder | null;
  code: string | null;
  message: string | null;
  summary: PaperSummary;
}

export interface SseFrame {
  type: 'quotes' | 'status' | 'alert' | 'heartbeat' | 'state';
  at: number;
  quotes?: QuoteSnapshot[];
  alerts?: { alertId: string; instrumentId: string; name: string; detail: string; price: number }[];
  state?: {
    connectedAt: number | null;
    clients?: number;
    pollingIntervalMs: number;
    subscribed: number;
    paused: boolean;
    lastRefreshAt: number | null;
    lastErrorAt: number | null;
    lastError: string | null;
    /**
     * Provider health as of this frame. A first paint answers from cache and
     * refreshes in the background, so the health in that response is whatever
     * the process knew before it started; the frame carries what it knows now.
     */
    sources?: SourceHealth[];
  };
}

/**
 * How many providers have answered at least once. A provider that has never
 * answered is not responding, whatever its enabled flag says.
 */
export function respondingSources(sources: SourceHealth[] | null | undefined): number {
  return (sources ?? []).filter((s) => typeof s.lastSuccessAt === 'number' && s.lastSuccessAt > 0).length;
}

/**
 * Of the sources that have answered, how many can answer right now: one that
 * has succeeded before and sits in the vendor's cooldown is being refused at
 * this moment, and a page must not promise a background refresh that fails.
 */
export function refreshingSources(sources: SourceHealth[] | null | undefined): number {
  return (sources ?? []).filter((s) => typeof s.lastSuccessAt === 'number' && s.lastSuccessAt > 0 && !(typeof s.cooldownMs === 'number' && s.cooldownMs > 0)).length;
}

export type { BarInterval,BarRange,Instrument,InstrumentMetadata,MarketCode,MarketStatus,NewsItem,QuoteSnapshot as Q,Quote };
