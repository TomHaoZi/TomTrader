import type {
AlertEvaluation,
ClockRow,
HeatmapCell,
OverviewResponse,
QuoteSnapshot,
SearchResponse,
SourceHealth,
} from '../shared/api';
import { isServedFromCache } from '../shared/api';
import {
  TTL,
  cacheStats,
peek,
persistAll,
persistBars,
persistFx,
persistMarketCap,
persistMeta,
persistNews,
put,
restoreBars,
restoreFx,
restoreMarketCap,
restoreMeta,
restoreQuotes
} from './cache';
import { getDb,logProviderEvent } from './db';
import { EXCHANGES } from './exchanges';
import { classifyFreshness } from './freshness';
import { clearHostPenalties,hostHealthSnapshot,queueDepth } from './http';
import {
ALL_INDEX_IDS,
BY_ID,
FEATURED_IDS,
HEATMAP_POOLS,
OVERVIEW_GROUPS,
UNIVERSE,
} from './instruments';
import { addDaysToLocalDate,extendedWindows,getMarketStatus,planDay,zoned } from './marketstatus';
import { calendarVerified } from './holidays';
import { redact } from './redact';
import { publicFeedsEnabled } from './providers/access';
import { demo } from './providers/demo';
import { eastmoney, EastmoneyProvider, fetchMarketCap } from './providers/eastmoney';
import { finnhub } from './providers/finnhub';
import { hithink,hithinkApiKey,hithinkCode } from './providers/hithink';
import { getFxRates } from './providers/fx';
import { getMarketWire,getPolicyNews ,getSymbolNews, getSinaRolls, mentionsInstrument} from './providers/news';
import { RANGE_PLAN,symbolFor,type MarketDataProvider } from './providers/provider';
import { tencent,tencentCode } from './providers/tencent';
import { frankfurter } from './providers/frankfurter';
import { cboe, cboeSymbols } from './providers/cboe';
import { sina,sinaCode } from './providers/sina';
import { ths,thsCode } from './providers/ths';
import { yahoo } from './providers/yahoo';
import type {
Bar,
BarInterval,
BarRange,
Bars,
CapabilityResult,
CurrencyCode,
ExchangeCode,
FxRate,
Instrument,
InstrumentMetadata,
MarketCode,
MarketStatus,
NewsItem,
PriceAlert,
ProviderId,
Quote,
SearchResult,
} from './types';
import { err } from './types';
import { withDeadline } from './util';
import {assertInstrumentId,currencyForMarket,normalizeCurrency,hkCounterCurrency} from './vendorsymbols';

/* --------------------------------------------------------------------------
 * Provider registry and routing
 * ----------------------------------------------------------------------- */

const DEMO_MODE = process.env.TOMTRADER_DEMO === '1';

export const PROVIDERS: Partial<Record<ProviderId, MarketDataProvider>> = {
  hithink,
  finnhub,
  yahoo,
  eastmoney,
  tencent,
  sina,
  frankfurter,
  cboe,
  ths,
  demo,
};

export function isDemoMode(): boolean {
  return DEMO_MODE;
}

/**
 * Provider order per market. The first provider that answers wins; the rest
 * are failover. Eastmoney is preferred for the markets it covers because it
 * prints fresher A-share/HK data than Yahoo's, and both are `unverified` tiers
 * so neither can claim liveness.
 */
export function route(instrument: Instrument): ProviderId[] {
  if (DEMO_MODE) return BY_ID.has(instrument.id) || readRegistry(instrument.id) ? ['demo'] : [];
  const official: ProviderId[] = [
    ...(hithinkApiKey() && hithinkCode(instrument) ? (['hithink'] as ProviderId[]) : []),
    ...(process.env.FINNHUB_API_KEY && instrument.market === 'US' && ['equity', 'etf'].includes(instrument.assetType) ? (['finnhub'] as ProviderId[]) : []),
  ];
  if (!publicFeedsEnabled()) return official;
  const hasEast = Boolean(EastmoneyProvider.secid(instrument)); // includes derived LSE 155.* keys
  const hasTencent = Boolean(tencentCode(instrument));
  const hasSina = Boolean(sinaCode(instrument) || symbolFor(instrument, 'sina'));
  const hasThs = Boolean(thsCode(instrument));
  // Personal mode: use the batched source verified on this host before per-symbol Yahoo reads.
  // 同花顺 public quotes are one request per symbol, so they sit after the
  // batched Eastmoney/Tencent feeds as a free, keyless failover.
  const isFx = instrument.assetType === 'currency';
  return compactOrder([...official, hasEast ? 'eastmoney' : null, hasTencent ? 'tencent' : null, isFx ? 'frankfurter' : null, hasSina ? 'sina' : null, cboeSymbols.has(instrument.id) ? 'cboe' : null, hasThs ? 'ths' : null, 'yahoo']);
}

/** De-duplicated provider order, dropping feeds that have no symbol for this instrument. */
function compactOrder(list: (ProviderId | null)[]): ProviderId[] {
  const out: ProviderId[] = [];
  for (const id of list) {
    if (!id) continue;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

export interface HealthRecord {
  provider: ProviderId;
  label: string;
  ok: boolean;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
  consecutiveErrors: number;
  cooldownMs: number;
  /**
   * A live hold right now: some capability failed and its cooldown window has
   * not elapsed at read time. `ok` says a capability answers; `cooling` says
   * another one is being refused at this moment (device report 2026-12-22:
   * eastmoney served `ok: true` next to `cooldownMs: 60000` and read as
   * fully healthy to anyone trusting the flag alone).
   */
  cooling: boolean;
}

/** One gate per provider capability (`eastmoney:quotes`, `eastmoney:history`, …). */
const operationHealth = new Map<string, HealthRecord>();
/**
 * Rate-limit holds live PER OP CLASS, not per provider (vc47): one 429 from
 * search-api-web (symbol news) used to park ALL Eastmoney work — including
 * the healthy np-weblist wire on the very same request — behind the same
 * hold, which is how the tablet saw `symbol feed; yahoo wire; wire` all
 * rate-limited at once. Quotes/history keep a shared core class (same hosts
 * and quota); side paths isolate themselves.
 */
const providerThrottle = new Map<string, { until: number; message: string }>();
function throttleScope(op: string): string {
  return op.startsWith('getQuotes') || op.startsWith('getHistoricalBars') || op === 'getMarketCap' ? 'core' : op;
}

function blankRecord(provider: ProviderId): HealthRecord {
  return {
    provider,
    label: PROVIDERS[provider]?.label ?? provider,
    ok: false,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastError: null,
    consecutiveErrors: 0,
    cooldownMs: 0,
    cooling: false,
  };
}

function gateOf(provider: ProviderId, op: string): HealthRecord {
  const key = `${provider}:${op.split(':')[0]}`;
  let gate = operationHealth.get(key);
  if (!gate) {
    gate = blankRecord(provider);
    gate.ok = true;
    operationHealth.set(key, gate);
  }
  return gate;
}

/**
 * Provider-level view: the union of its capability gates.
 *
 * Quote and history hosts fail independently, so the provider record must not
 * be whichever capability happened to run last. Overwriting it let a failing
 * history call erase a successful quote fetch, and the overview then reported
 * "0 sources responding" while live prices were on screen. A provider is
 * responding while any capability is healthy; the last error stays visible —
 * through a cooldown reset as well — until some call actually succeeds.
 */
export function aggregateHealth(provider: ProviderId, gates: HealthRecord[]): HealthRecord {
  const record = blankRecord(provider);
  let healthy = false;
  let cooling = false;
  let latestFailure: HealthRecord | null = null;
  const now = Date.now();
  // vc50 (device): the panel showed `cooling=false yet cooldownMs=55355`
  // forever — record.cooldownMs used to be the MAX of raw stored ladders.
  // It is now strictly the LIVE remaining hold: expired windows read 0,
  // a recovered gate reads 0, and an active one ticks down (throttle holds
  // included). Nothing displayed can contradict `cooling` anymore.
  let liveCooldown = 0;
  for (const gate of gates) {
    if (gate.lastAttemptAt !== null) record.lastAttemptAt = Math.max(record.lastAttemptAt ?? 0, gate.lastAttemptAt);
    if (gate.lastSuccessAt !== null) record.lastSuccessAt = Math.max(record.lastSuccessAt ?? 0, gate.lastSuccessAt);
    record.consecutiveErrors = Math.max(record.consecutiveErrors, gate.consecutiveErrors);
    if (!gate.ok && gate.lastAttemptAt !== null && !gate.ok) liveCooldown = Math.max(liveCooldown, gate.cooldownMs - (now - gate.lastAttemptAt));
    if (gate.ok && gate.lastSuccessAt !== null) healthy = true;
    // Decay the ladder against the attempt clock: a 60s window written minutes
    // ago is over, and must not keep the provider dressed as cooling forever.
    if (!gate.ok && gate.lastAttemptAt !== null && now - gate.lastAttemptAt < gate.cooldownMs) cooling = true;
    if (gate.lastError !== null && (latestFailure === null || (gate.lastAttemptAt ?? 0) > (latestFailure.lastAttemptAt ?? 0))) latestFailure = gate;
  }
  for (const [key, hold] of providerThrottle) {
    if (key.startsWith(`${provider}:`)) liveCooldown = Math.max(liveCooldown, hold.until - now);
  }
  record.cooldownMs = Math.max(0, Math.round(liveCooldown));
  record.ok = healthy;
  record.cooling = liveCooldown > 0;
  void cooling;
  record.lastError = latestFailure?.lastError ?? null;
  return record;
}

function providerRecord(provider: ProviderId): HealthRecord {
  return aggregateHealth(provider, [...operationHealth.values()].filter((gate) => gate.provider === provider));
}

/**
 * Display composition `reason: message` — but vendor layers already prefix
 * their own messages (the throttle note stored by a previous failure carries
 * `rate-limited: ...`), and the device showed the doubled
 * `rate-limited: rate-limited: Yahoo feed throttled` in the search issue
 * (2026-12-22). One prefix, never two.
 */
export function composeReason(reason: string, message: string): string {
  return message.startsWith(`${reason}: `) ? message : `${reason}: ${message}`;
}

/**
 * Provider guard: cooldown + health bookkeeping.
 *
 * Skipping a provider that just failed is not pessimism, it is what keeps the
 * page usable: while a vendor is throttling us, every remaining request is
 * better spent on the providers that still answer, and the instruments we
 * cannot refresh keep their cached values with an honest `stale`/`cached`
 * label plus the reason in `snapshot.issue`.
 */
/**
 * True when a cached quote still vouches for this id — memory first, then the
 * persisted row (the device's ghost-issue case: a disk-restored number with
 * no memory entry let a late yahoo note attach anyway, 2026-12-22).
 */
function quoteIsFreshNow(id: string, nowMs = Date.now()): boolean {
  const instrument = resolveInstrument(id);
  if (!instrument) return false;
  const entry = peek<Quote>('quote', id);
  if (entry) return quoteCacheIsFresh(entry, instrument, nowMs);
  const persisted = restoreQuotes([id])?.get(id);
  if (!persisted) return false;
  // Restored rows carry no absolute expiry; the same open-aware rule the
  // stale path uses for them decides whether the number still vouches.
  const open = marketStatusFor(instrument.exchange, nowMs).state === 'open';
  return nowMs - persisted.storedAt < quoteTtl(persisted.value, open);
}

/** Gate key → epoch ms of the last recorded failure, for burst coalescing. */
const lastFailureAt = new Map<string, number>();

async function callProvider<T>(
  provider: ProviderId,
  op: string,
  fn: () => Promise<CapabilityResult<T>>,
): Promise<CapabilityResult<T>> {
  const throttle = providerThrottle.get(`${provider}:${throttleScope(op)}`);
  if (throttle && throttle.until > Date.now()) {
    const remaining = throttle.until - Date.now();
    // Surface the hold in the gate too: the overview and the panel read the
    // gate, and a rate-limit that skips the call must report the same wait
    // there rather than the milder one from the previous network error.
    const gate = gateOf(provider, op);
    gate.cooldownMs = Math.max(gate.cooldownMs, remaining);
    return err('rate-limited', throttle.message, remaining);
  }
  // Quote and history hosts can fail independently. A history socket failure
  // must not disable working quotes; an explicit rate-limit still pauses the
  // entire vendor conservatively and preserves its Retry-After.
  const gate = gateOf(provider, op);
  if (!gate.ok && gate.cooldownMs > 0 && gate.lastAttemptAt && Date.now() - gate.lastAttemptAt < gate.cooldownMs) {
    const remaining = gate.cooldownMs - (Date.now() - gate.lastAttemptAt);
    return err('rate-limited', `cooling down ${Math.ceil(remaining / 1000)}s after ${gate.lastError ?? 'provider failure'}`, remaining);
  }
  gate.lastAttemptAt = Date.now();
  const result = await fn().catch((e): CapabilityResult<T> => err('network', String((e as Error)?.message ?? e)));
  if (!result.ok && ['unsupported', 'not-found', 'no-key'].includes(result.reason)) {
    logProviderEvent(provider, op, result.reason, result.message);
    return result;
  }
  // LOCAL backpressure (vc49 device): our own queue lane timed out — the vendor
  // never refused us. Locking Eastmoney for a minute for a queue WE built
  // starved quotes, news and metadata across every market (the tablet's
  // 7-detail cold start fell to bare partials for ~60 s, and refresh=1 could
  // not recover). Light, op-scoped backoff; vendor health stays clean.
  if (!result.ok && result.reason === 'backpressure') {
    const gate = gateOf(provider, op);
    gate.lastError = composeReason(result.reason, result.message);
    gate.cooldownMs = Math.max(3_000, Math.min(5_000, result.retryAfterMs || 5_000));
    logProviderEvent(provider, op, 'backpressure', result.message);
    return result;
  }
  if (result.ok) {
    gate.ok = true;
    gate.lastSuccessAt = Date.now();
    gate.lastError = null;
    gate.consecutiveErrors = 0;
    gate.cooldownMs = 0;
  } else {
    // Burst coalescing (device cold start, 2026-12-22): the overview fires
    // quotes, sparkline bars and news through this gate at once. Concurrent
    // calls pass the cooldown check together and every leg of one network
    // moment records its own failure — the panel then reads `6 consecutive
    // errors` from a vendor storm that refused us ONCE. A second failure on
    // the same gate within five seconds is the same moment: count it once.
    const nowMs = Date.now();
    // Measured against the PREVIOUS failure (`lastAttemptAt` is this call's own
    // start, set before the vendor round) — spaced real attempts keep their
    // ladder, only same-moment concurrent legs coalesce.
    const failKey = `${provider}:${op}`;
    const prevFail = lastFailureAt.get(failKey);
    const burst = gate.consecutiveErrors > 0 && prevFail !== undefined && nowMs - prevFail < 5_000;
    if (!burst) gate.consecutiveErrors += 1;
    lastFailureAt.set(failKey, nowMs);
    gate.lastError = redact(composeReason(result.reason, result.message));
    // A rate-limit is the vendor asking for a break: honour it with the long
    // ladder (and Retry-After when given). A plain network failure — the empty
    // replies a home connection throws during a momentary Eastmoney refusal —
    // must NOT harden into a five-minute lockout; cap it at one minute so a
    // brief outage costs one skipped poll, and the reader recovers on the next
    // request instead of seeing `unavailable` long after the vendor returned.
    gate.cooldownMs =
      result.reason === 'rate-limited'
        ? Math.max(result.retryAfterMs ?? 0, 30_000, Math.min(60_000 * gate.consecutiveErrors, 5 * 60_000))
        : Math.max(result.retryAfterMs ?? 0, 5_000, Math.min(15_000 * gate.consecutiveErrors, 60_000));
    gate.ok = false;
    if (result.reason === 'rate-limited') providerThrottle.set(`${provider}:${throttleScope(op)}`, { until: Date.now() + gate.cooldownMs, message: gate.lastError });
    logProviderEvent(provider, op, result.reason, result.message);
  }
  return result;
}

/**
 * Does this source have anything it could actually call? Mirrors the enabled
 * view of `providerHealth`: demo needs demo mode, the keyed APIs need keys,
 * the public feeds need the switch. A retry against anything else can only
 * fail, and the UI must not offer it as a way out.
 */
export function providerConfigured(provider: ProviderId): boolean {
  if (provider === 'demo') return DEMO_MODE;
  if (provider === 'finnhub') return Boolean(process.env.FINNHUB_API_KEY);
  if (provider === 'hithink') return Boolean(hithinkApiKey());
  return publicFeedsEnabled();
}

export function providerHealth(): SourceHealth[] {
  const host = hostHealthSnapshot();
  const ids = Object.keys(PROVIDERS) as ProviderId[];
  return ids.map((id) => {
    const h = providerRecord(id);
    const enabled = providerConfigured(id);
    const p = PROVIDERS[id]!;
    const queue = Object.entries(host)
      .filter(([k]) => k.includes('yahoo') && id === 'yahoo' ? true : k.includes('eastmoney') && id === 'eastmoney' ? true : k.includes('fuyao.aicubes.cn') && id === 'hithink' ? true : k.includes('d.10jqka.com.cn') && id === 'ths')
      .reduce((n, [, v]) => n + v.running + v.queued, 0);
    return {
      provider: id,
      label: p.label,
      ok: enabled && h.ok && h.lastSuccessAt !== null,
      lastAttemptAt: h.lastAttemptAt,
      lastSuccessAt: h.lastSuccessAt,
      lastError: enabled ? h.lastError : id === 'finnhub' ? 'FINNHUB_API_KEY not configured' : id === 'hithink' ? 'HITHINK_FINANCE_API_KEY not configured' : id === 'demo' ? 'Demo disabled' : 'Public adapter disabled; data rights not confirmed',
      consecutiveErrors: h.consecutiveErrors,
      cooldownMs: h.cooldownMs,
      cooling: h.cooling,
      tier: id === 'hithink' ? p.declaredTier('CN') : p.declaredTier('US'),
      note:
        id === 'hithink' ? 'Official keyed API (同花顺金融数据, fuyao.aicubes.cn). A-share stocks and indices only: snapshot quotes, daily 1M–1Y history and ticker search. No HK/US/minute data in public scope. Set HITHINK_FEED_TIER only to what your account documents; default unverified.' : id === 'finnhub' ? 'Official keyed API. US equities and ETFs only; account entitlements apply. REST polling, no upstream push. Latency unverified unless configured from account documentation.' : id === 'yahoo'
          ? `Unofficial public endpoints. No documented latency or quota. Queue depth ${queue}.`
          : id === 'eastmoney'
            ? 'Public web endpoints for China A-shares, Hong Kong, London (155 — GBX divided by 100 to match GBP labels) the continental venues Xetra (185) and Euronext Paris (186), and the APAC homes JPX (176), KRX (177) and TWSE (178), all verified live 2026-12-22: quotes, daily and minute bars, total caps, prices cross-checked to the penny. DE/FR/JP/KR/TW answer in native units (JPY/KRW/TWD whole yen-won-dollars, volume in SHARES) — only London needs the GBX /100. Amsterdam has no home-venue code (only the US ADR and a London secondary exist), so equity:NL:ASML is never stood in. Suggest host feeds symbol discovery AND per-symbol news via the search-article endpoint (the per-symbol news leg that was dead on the tablet, fixed vc45). stock/get also answers fundamentals (cap/PE/EPS/52-week/currency) for the metadata panel, and CN/HK ids derive their secid numerically so a never-searched code still quotes, charts, and reads metadata. HK 8xxxx RMB counters are valued in CNY. Volume normalised from 手 to shares.'
            : id === 'tencent'
          ? 'Public quote endpoint used as failover. It does not supply volume (units are not documented per market), so volume shows as “—” when Tencent is the only responder.'
          : id === 'cboe'
          ? 'CBOE daily VIX archive (owner-published CSV, no key, verified 2026-12-22: 12/21 close 17.00 against the Sina 16.99 live quote, FRED agrees). Daily closes only, allow-listed to ^VIX — Tencent us.VIX is frozen at 2026-12-07 and refuses to become a chart.'
          : id === 'frankfurter'
          ? 'ECB daily reference rates via api.frankfurter.app (no key, dated series verified 2026-12-22). Currency pairs only, one 16:00-CET print per business day: bars are close-only lines, never candles. No quotes, no weekly/monthly aggregation, no weekend rows (the ECB has none).'
          : id === 'sina'
          ? 'Keyless public endpoints (hq.sinajs.cn, stock2.finance.sina.com.cn). Quotes: znb_* global indices with full OHLC + Beijing stamps, cross-checked tick-for-tick against Tencent — wired: ^VIX, ^TPX (znb_TOPIX, 3932.89 − 23.20 = prev f9 on the live row), plus fallbacks for FTSE/DAX/Nikkei/KOSPI/ASX; rejected: the timestamp-less int_* family and the six-field short znb_TPX/znb_NIFTY rows (no prev close, no OHLC, stale embedded epoch). History: daily bars for the five COMEX/NYMEX front months, cross-checked against the Tencent hf_ quotes 2026-12-22. No weekly (zero rows), no symbols beyond the verified lists.'
          : id === 'ths'
          ? '同花顺 keyless public web endpoints (d.10jqka.com.cn), no key or account needed. A-share stocks/ETFs and main CN indices: quotes, daily/weekly/monthly history; paced serially as failover after the primary quote feeds.'
          : 'Synthetic data. Nothing shown from this provider is real market data.',
    };
  });
}

/** Which queue hosts belong to which provider, for penalty clearing. */
const PROVIDER_HOST_KEYS: Partial<Record<ProviderId, string>> = {
  yahoo: 'yahoo',
  eastmoney: 'eastmoney',
  tencent: 'gtimg',
  sina: 'sina',
  frankfurter: 'frankfurter',
  cboe: 'cboe',
  ths: '10jqka',
  hithink: 'aicubes',
  finnhub: 'finnhub',
};

/**
 * Clear one provider's waiting timers so the next attempt actually reaches the
 * vendor: capability gates reopen, the rate-limit hold lifts, and host
 * penalties are erased. The failure history stays on display — the next call
 * either proves the vendor recovered or immediately re-arms a fresh cooldown.
 */
export function resetProviderBackoff(provider: ProviderId): { gates: number; hosts: number } {
  let gates = 0;
  for (const gate of operationHealth.values()) {
    if (gate.provider !== provider) continue;
    if (!gate.ok || gate.cooldownMs > 0) gates++;
    gate.ok = true;
    gate.cooldownMs = 0;
  }
  for (const key of [...providerThrottle.keys()]) if (key.startsWith(`${provider}:`)) providerThrottle.delete(key);
  const key = PROVIDER_HOST_KEYS[provider];
  const hosts = key ? clearHostPenalties((host) => host.includes(key)) : 0;
  // Wake the pipeline so it runs a tick with the reopened gates: if the vendor
  // is back, the page sees the result without waiting for the next schedule.
  for (const listener of quoteRefreshListeners) { try { listener(); } catch { /* a client cannot fail a reset */ } }
  return { gates, hosts };
}

/* --------------------------------------------------------------------------
 * Instrument resolution
 * ----------------------------------------------------------------------- */

const dynamic = new Map<string, Instrument>();

/**
 * `equity:HK:0700.HK` style ids: the device (2026-12-22) asked for Tencent
 * Holdings through its Yahoo spelling and got a bare inferred instrument —
 * no Eastmoney/Tencent/THS mapping, so even the generic five-day daily
 * rescue had nothing to work with. Alias table hits resolve to the canonical
 * row the vendor codes live on.
 */
const ALIAS_IDS = new Map<string, string>();
const ALIAS_IDS_ANY_MARKET = new Map<string, string>();
for (const inst of UNIVERSE) {
  for (const alias of [inst.displaySymbol, inst.vendorSymbol ?? '', ...(inst.aliases ?? [])]) {
    if (!alias) continue;
    ALIAS_IDS.set(`${inst.market}:${alias.toLowerCase()}`, inst.id);
    const anyKey = `${inst.assetType}:${alias.toLowerCase()}`;
    // Only unique symbols get the cross-market fallback — a collision between
    // two DIFFERENT instruments stays unresolved rather than guessing which
    // market the caller meant; a symbol its own row lists twice is not one.
    const prev = ALIAS_IDS_ANY_MARKET.get(anyKey);
    if (prev === undefined) ALIAS_IDS_ANY_MARKET.set(anyKey, inst.id);
    else if (prev !== inst.id) ALIAS_IDS_ANY_MARKET.delete(anyKey);
  }
}

export function resolveInstrument(id: string): Instrument | null {
  const known = BY_ID.get(id) ?? dynamic.get(id);
  if (known) return known;
  if (!assertInstrumentId(id)) return null;
  {
    const parts0 = id.split(':');
    const symbol = parts0.length > 2 ? parts0.slice(2).join(':').toLowerCase() : '';
    const aliased = (parts0.length > 2 ? ALIAS_IDS.get(`${parts0[1]}:${symbol}`) : undefined)
      ?? (parts0[0] ? ALIAS_IDS_ANY_MARKET.get(`${parts0[0]}:${symbol}`) : undefined);
    if (aliased && aliased !== id) {
      const canonical = BY_ID.get(aliased);
      if (canonical && (!parts0[0] || canonical.assetType === parts0[0])) return canonical;
    }
  }
  // `equity:US:AAPL` style ids are self-describing: accept them so a symbol a
  // user searched for keeps working after a restart, even before the registry
  // row has been written.
  const parts = id.split(':');
  const assetType = parts[0] as Instrument['assetType'];
  const market = parts[1] as MarketCode;
  const symbol = parts.slice(2).join(':');
  if (!assetType || !market || !symbol || !EXCHANGES[exchangeFor(market)]) return null;
  const inferred: Instrument = {
    id,
    displaySymbol: symbol,
    vendorSymbol: symbol,
    providerSymbols: { yahoo: symbol },
    name: symbol,
    nameZh: null,
    assetType,
    market,
    exchange: exchangeFor(market),
    currency: market === 'HK' ? hkCounterCurrency(symbol) : currencyForMarket(market),
  };
  const persisted = readRegistry(id);
  const resolved = persisted ?? inferred;
  // A self-describing HK 8xxxx id is the RMB counter EVEN IF an older build
  // persisted it (or a vendor labelled it) as HKD — the vc37 fix only covered
  // the search path, and the fresh-installed tablet showed 80700/82318/80016/
  // 86618 as HKD straight from /api/quotes (device audit, 2026-12-22: 347.6
  // HKD vs 297.6 'HKD' = the same stock, one 0.856 currency cross apart).
  if (resolved.market === 'HK' && (resolved.assetType === 'equity' || resolved.assetType === 'etf')) {
    const right = hkCounterCurrency(resolved.displaySymbol);
    if (resolved.currency !== right) resolved.currency = right;
  }
  dynamic.set(id, resolved);
  return resolved;
}

function exchangeFor(market: MarketCode): ExchangeCode {
  const map: Partial<Record<MarketCode, ExchangeCode>> = {
    US: 'XNYS',
    CN: 'CNE',
    HK: 'HKEX',
    JP: 'XTKS',
    KR: 'KRX',
    TW: 'TWSE',
    IN: 'NSE',
    AU: 'ASX',
    DE: 'XETRA',
    FR: 'XPAF',
    GB: 'XLON',
    NL: 'XEUR',
    EU: 'XEUR',
    BR: 'BVMF',
    FX: 'OTC',
  };
  return map[market] ?? 'OTC';
}

function readRegistry(id: string): Instrument | null {
  try {
    const row = getDb().prepare('SELECT payload FROM instrument_registry WHERE id = ?').get(id) as { payload: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.payload) as Instrument;
  } catch {
    return null;
  }
}

/** Remember a vendor-discovered instrument so watchlists survive restarts. */
export function registerInstrument(instrument: Instrument): void {
  if (!assertInstrumentId(instrument.id)) return;
  dynamic.set(instrument.id, instrument);
  try {
    getDb()
      .prepare(
        `INSERT INTO instrument_registry (id, payload, created_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET payload = excluded.payload`,
      )
      .run(instrument.id, JSON.stringify(instrument), Date.now());
  } catch (e) {
    logProviderEvent('calendar', 'register-instrument', 'parse-error', String((e as Error).message));
  }
}

/**
 * Enrich an instrument from a quote we already have — carefully.
 *
 * Vendor feeds return the trading name *in their own locale*: Eastmoney sends
 * 苹果 for Apple, Yahoo sends "Apple". Neither is wrong, but overwriting the
 * curated English name with a Chinese one (or the reverse) would make the
 * interface language a side effect of which feed happened to answer. So the
 * vendor name only fills a gap, and it lands in the field for its own script.
 */
function enrichFromQuote(instrument: Instrument, quote: Quote): Instrument {
  const vendor = quote.vendorName?.trim();
  if (!vendor) return instrument;
  const cjk = /[\u3400-\u9fff]/.test(vendor);
  // A pure number or ticker-shaped string is not a name (some feeds put the
  // previous close in the name field).
  if (/^[\d.,%\-]+$/.test(vendor)) return instrument;

  if (cjk && !instrument.nameZh) {
    const merged = { ...instrument, nameZh: vendor };
    dynamic.set(instrument.id, merged);
    return merged;
  }
  if (!cjk && (instrument.name === instrument.displaySymbol || !instrument.name)) {
    const merged = { ...instrument, name: vendor };
    dynamic.set(instrument.id, merged);
    return merged;
  }
  return instrument;
}

/* --------------------------------------------------------------------------
 * Snapshots: quote + venue status + honest freshness
 * ----------------------------------------------------------------------- */

const statusCache = new Map<string, { at: number; status: MarketStatus }>();

/**
 * FX has no exchange calendar: reporting `Exchange calendar has not been
 * verified` for every currency row (device overview 2026-12-22) called a
 * living 24×5 market unavailable. The honest model is the interbank window
 * itself — closed from Friday 22:00 UTC (New York 17:00 EST) to Sunday
 * 22:00 UTC; daylight saving shifts each edge about an hour, so boundaries
 * are labelled approximate and no venue-zone countdown is fabricated.
 */
function otcStatus(nowMs: number): MarketStatus {
  const at = new Date(nowMs);
  const day = at.getUTCDay();
  const hour = at.getUTCHours();
  const closed = (day === 5 && hour >= 22) || day === 6 || (day === 0 && hour < 22);
  const twentyTwoUtc = (daysFromToday: number) => Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + daysFromToday, 22);
  if (!closed) {
    const toFriday = (5 - day + 7) % 7;
    let closeAt = twentyTwoUtc(toFriday);
    if (nowMs >= closeAt) closeAt = twentyTwoUtc(toFriday + 7);
    return { exchange: 'OTC', state: 'open', nextOpenAt: closeAt + 2 * 86_400_000, nextCloseAt: closeAt, nextEventLabel: 'interbank weekend ~22:00 UTC Fri', nextEventLabelZh: '银行间休市约周五 22:00 UTC', isHalfDay: false, reason: null, sessionSource: 'fallback' };
  }
  const openAt = day === 0 ? twentyTwoUtc(0) : twentyTwoUtc(day === 6 ? 1 : 2);
  return { exchange: 'OTC', state: 'closed', nextOpenAt: openAt, nextCloseAt: openAt + 5 * 86_400_000, nextEventLabel: 'FX reopen ~22:00 UTC Sun', nextEventLabelZh: '外汇重开约周日 22:00 UTC', isHalfDay: false, reason: '24×5 interbank market; weekend window is approximate (DST ±1 h)', sessionSource: 'fallback' };
}

export function marketStatusFor(exchange: ExchangeCode, nowMs: number): MarketStatus {
  if (exchange === 'OTC') return otcStatus(nowMs);
  const bucket = Math.floor(nowMs / 30_000);
  const key = `${exchange}@${bucket}`;
  const hit = statusCache.get(key);
  if (hit) return hit.status;
  const status = getMarketStatus(exchange, nowMs);
  if (statusCache.size > 400) statusCache.clear();
  statusCache.set(key, { at: nowMs, status });
  return status;
}

/**
 * Why an instrument has no quote at all. "Unavailable" on its own is not an
 * answer a reader can act on: the two honest ones are that no enabled data
 * source covers the symbol, and that the sources which do have not answered.
 */
function missingQuoteIssue(instrument: Instrument, nowMs: number): NonNullable<QuoteSnapshot['issue']> {
  const covering = route(instrument);
  if (!covering.length) {
    return { provider: 'none', reason: 'no-provider', message: 'No enabled data source covers this instrument.', at: nowMs };
  }
  return { provider: covering.join(','), reason: 'no-answer', message: `No answer for this instrument from ${covering.join(', ')}.`, at: nowMs };
}

export function snapshotOf(instrument: Instrument, quote: Quote | null, nowMs = Date.now()): QuoteSnapshot {
  const status = marketStatusFor(instrument.exchange, nowMs);
  if (!quote) {
    return { instrument, quote: null, status, issue: missingQuoteIssue(instrument, nowMs) };
  }
  const freshness = classifyFreshness({
    tier: quote.tier,
    receivedAt: quote.receivedAt,
    exchangeTimestamp: quote.exchangeTimestamp,
    marketOpen: status.state === 'open',
    // A midday break keeps today's prints "delayed"; only a finished session
    // turns them into "cached".
    inSessionWindow: venueInSessionWindow(instrument.exchange, nowMs),
    nowMs,
  });
  const enriched = enrichFromQuote(instrument, quote);
  return {
    instrument: enriched,
    // The instrument row is the authority on trading currency; a cached or
    // vendor row wearing the wrong label (the pre-vc37 HKD stamp on 8xxxx
    // RMB counters) is corrected at read time rather than shown mislabelled
    // until the TTL expires.
    quote: { ...quote, quality: freshness.quality, currency: instrument.currency },
    status,
    issue: null,
  };
}

/* --------------------------------------------------------------------------
 * Quote fetching
 * ----------------------------------------------------------------------- */

export interface QuoteIssue {
  provider: string;
  reason: string;
  message: string;
  at: number;
}

interface RefreshResult {
  quotes: Map<string, Quote>;
  issues: Map<string, QuoteIssue>;
}

const quoteRefreshListeners = new Set<() => void>();
/** Notify the stream after a background vendor response has actually reached the cache. */
export function onQuotesRefreshed(listener: () => void): () => void {
  quoteRefreshListeners.add(listener);
  return () => { quoteRefreshListeners.delete(listener); };
}

const groupFlights = new Map<string, Promise<RefreshResult>>();

/** Test-visible counters for the vc45 latency work. */
export const latencyCounters = { supersetChecks: 0, supersetReuses: 0, persistFlushes: 0 };

/**
 * Fetch a batch of quotes, splitting by provider so one HTTP call covers as
 * many instruments as possible. Failover: if the preferred provider for a
 * market fails, the next one in `route()` is tried for those instruments only.
 */
/**
 * Does this provider have a key for this instrument? Yahoo and Eastmoney are
 * mapped explicitly in `instruments.ts`; Tencent derives its code from the
 * market and symbol, so it needs its own predicate rather than a symbol map.
 */
function canServe(instrument: Instrument, providerId: ProviderId): boolean {
  if (providerId === 'finnhub') return instrument.market === 'US' && ['equity', 'etf'].includes(instrument.assetType);
  if (providerId === 'hithink') return Boolean(hithinkCode(instrument));
  if (providerId === 'tencent') return Boolean(tencentCode(instrument));
  if (providerId === 'ths') return Boolean(thsCode(instrument));
  return Boolean(symbolFor(instrument, providerId));
}

/** `interactive` marks a fetch that a rendered page is waiting on. */
export async function refreshQuotes(ids: string[], opts: { interactive?: boolean } = {}): Promise<RefreshResult> {
  void opts;
  const key = ids.slice().sort().join(',');
  const existing = groupFlights.get(key);
  if (existing) return existing;
  latencyCounters.supersetChecks++;
  // SUPERSET reuse (vc45 cold-start audit): the boot hub round asks for the
  // whole board; movers/heatmap then asked for their own pools and started a
  // SECOND vendor round for ids the first round was already fetching —
  // duplicate provider calls, duplicate cache writes, and (on the tablet's
  // SQLite) duplicate persistence, all within the same few seconds. If an
  // in-flight round already covers every id we want, ride it and project.
  const wanted = new Set(ids);
  for (const [flightKey, flight] of groupFlights) {
    if (flightKey === key) continue;
    const covers = flightKey.split(',');
    if (covers.length <= wanted.size) continue;
    if (ids.every((id) => covers.includes(id))) {
      latencyCounters.supersetReuses++;
      return flight.then((full) => {
        const quotes = new Map<string, Quote>();
        const issues = new Map<string, QuoteIssue>();
        for (const id of ids) {
          const q = full.quotes.get(id);
          if (q) quotes.set(id, q);
          const i = full.issues.get(id);
          if (i) issues.set(id, i);
        }
        return { quotes, issues };
      });
    }
  }

  const p = (async (): Promise<RefreshResult> => {
    const quotes = new Map<string, Quote>();
    const issues = new Map<string, QuoteIssue>();
    const instruments = ids.map(resolveInstrument).filter((i): i is Instrument => Boolean(i));

    // Group every instrument by its first-choice provider.
    const byProvider = new Map<ProviderId, Instrument[]>();
    for (const instrument of instruments) {
      const [first] = route(instrument);
      if (!first) { issues.set(instrument.id, { provider: 'configuration', reason: 'no-key', message: 'No authorized provider configured for this market. Cached data may be shown; configure sources in desktop Settings or the web server environment.', at: Date.now() }); continue; }
      const list = byProvider.get(first) ?? [];
      list.push(instrument);
      byProvider.set(first, list);
    }

    const leftovers: Instrument[] = [];

    // Provider groups run concurrently. Sequentially, one throttled feed would
    // starve every other market on the page and the request budget would be
    // spent waiting on a vendor we already know is refusing us.
    // Batch caching (vc43 latency audit): the whole round used to write the
    // cache ONLY after every provider group settled — one yahoo retry ladder
    // behind an EU pool held the tablet's already-arrived Eastmoney prices
    // hostage, and the heatmap's 6.05 s first paint was waiting on the
    // SLOWEST leg, not on its own tiles. Each group now lands the moment it
    // returns, so first-run readers can leave as soon as coverage is in.
    const cachedBatch = new Set<string>();
    // ONE disk flush per round: cacheNow used to call persistAll per provider
    // group (5-8 fsync-bound writes/round on the tablet's SQLite); rows now
    // queue and a single trailing timer (or the final flush) writes once.
    const pendingPersist = new Map<string, Quote>();
    let persistTimer: ReturnType<typeof setTimeout> | null = null;
    const flushPersist = () => {
      if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
      if (!pendingPersist.size) return;
      const batch = [...pendingPersist.values()];
      pendingPersist.clear();
      latencyCounters.persistFlushes++;
      persistAll(batch);
    };
    const cacheNow = (list: Quote[]) => {
      const fresh = list.filter((q) => Number.isFinite(q.last) && !cachedBatch.has(q.instrumentId));
      if (!fresh.length) return;
      for (const q of fresh) { cachedBatch.add(q.instrumentId); pendingPersist.set(q.instrumentId, q); }
      if (!persistTimer) persistTimer = setTimeout(flushPersist, 250);
      const tradingNow = new Set(
        fresh.filter((q) => { const ins = resolveInstrument(q.instrumentId); return ins && marketStatusFor(ins.exchange, Date.now()).state === 'open'; }).map((q) => q.instrumentId),
      );
      for (const q of fresh) {
        put('quote', q.instrumentId, q, tradingNow.has(q.instrumentId) ? quoteTtl(q, true) : quoteTtl(q, false), q.provider);
        lastIssues.delete(q.instrumentId);
      }
      for (const listener of quoteRefreshListeners) { try { listener(); } catch { /* a client cannot fail vendor persistence */ } }
    };

    const groupResults = await Promise.all(
      [...byProvider.entries()].map(async ([providerId, list]) => {
        const provider = PROVIDERS[providerId];
        if (!provider?.capabilities.quotes) return { providerId, list, quotes: [] as Quote[], issue: null as QuoteIssue | null };
        const res = await callProvider(providerId, 'getQuotes', () => provider.getQuotes(list));
        if (res.ok) {
          const got = res.data.filter((q) => Number.isFinite(q.last));
          cacheNow(got);
          return { providerId, list, quotes: got, issue: null };
        }
        return {
          providerId,
          list,
          quotes: [] as Quote[],
          issue: { provider: providerId, reason: res.reason, message: res.message, at: Date.now() } as QuoteIssue,
        };
      }),
    );

    for (const group of groupResults) {
      for (const q of group.quotes) quotes.set(q.instrumentId, q);
      if (group.issue) {
        for (const instrument of group.list) {
          if (!quotes.has(instrument.id)) {
            leftovers.push(instrument);
            issues.set(instrument.id, group.issue);
          }
        }
      } else {
        const covered = new Set(group.quotes.map((q) => q.instrumentId));
        for (const instrument of group.list) if (!covered.has(instrument.id)) leftovers.push(instrument);
      }
    }

    // Failover pass — batched per fallback provider, not per instrument.
    // Looping one request per symbol turned a throttled primary into 30
    // sequential calls, which is how a heatmap panel could take 20 seconds.
    const outstanding = dedupeInstruments(leftovers).filter((i) => !quotes.has(i.id));
    for (const providerId of ['eastmoney', 'tencent', 'sina', 'ths', 'yahoo'] as ProviderId[]) {
      const pending = outstanding.filter((i) => !quotes.has(i.id) && route(i).includes(providerId) && route(i)[0] !== providerId && canServe(i, providerId));
      if (!pending.length) continue;
      const provider = PROVIDERS[providerId];
      if (!provider?.capabilities.quotes) continue;
      const res = await callProvider(providerId, 'getQuotes:failover', () => provider.getQuotes(pending));
      if (res.ok) {
        const got = res.data.filter((q) => Number.isFinite(q.last));
        for (const q of got) {
          quotes.set(q.instrumentId, q);
          issues.delete(q.instrumentId);
        }
        cacheNow(got);
      } else {
        for (const instrument of pending) {
          if (quotes.has(instrument.id)) continue;
          const earlier = issues.get(instrument.id);
          // Attribution on full-chain failure (device ^TWII report, 2026-12-22):
          // when the primary is already blamed and a fallback ALSO fails, say
          // both — the panel read `yahoo: 403` alone while Eastmoney's refusal
          // started the chain, hiding how deep the outage went.
          issues.set(
            instrument.id,
            earlier
              ? { ...earlier, message: `${earlier.message}; fallback ${providerId}: ${res.reason}` }
              : { provider: providerId, reason: res.reason, message: res.message, at: Date.now() },
          );
        }
      }
    }

    cacheNow([...quotes.values()]); // memory-caches anything missed; queues the rest
    flushPersist(); // one coalesced disk write per round, on the spot

    return { quotes, issues };
  })().finally(() => groupFlights.delete(key));

  groupFlights.set(key, p);
  return p;
}

/** Is the venue between the first open and the last close of its own today? */
export function venueInSessionWindow(exchange: ExchangeCode, nowMs: number): boolean {
  const info = EXCHANGES[exchange];
  if (!info) return false;
  const today = zoned(nowMs, info.timezone).date;
  for (const date of [shiftLocalDate(today, -1), today, shiftLocalDate(today, 1)]) {
    const plan = planDay(exchange, date);
    if (plan.closure !== 'none' || !plan.segments.length) continue;
    if (nowMs >= plan.segments[0].openAt && nowMs < plan.segments[plan.segments.length - 1].closeAt) return true;
  }
  return false;
}

/** A long overnight/lunch TTL must never suppress refresh after the venue reopens. */
function quoteCacheIsFresh(entry: { value: Quote; storedAt: number; expiresAt: number }, instrument: Instrument, now: number): boolean {
  const open = marketStatusFor(instrument.exchange, now).state === 'open';
  return entry.expiresAt > now && now - entry.storedAt < quoteTtl(entry.value, open);
}

function quoteTtl(q: Quote, open: boolean): number {
  if (!open) return TTL.quoteClosed;
  if (q.provider === 'eastmoney' || q.provider === 'hithink' || q.provider === 'ths') return TTL.quoteOpenCn;
  return TTL.quoteOpen;
}

function dedupeInstruments(list: Instrument[]): Instrument[] {
  const seen = new Set<string>();
  const out: Instrument[] = [];
  for (const i of list) {
    if (seen.has(i.id)) continue;
    seen.add(i.id);
    out.push(i);
  }
  return out;
}

export interface SnapshotOptions {
  /**
   * `await` blocks on the vendor (detail pages, small batches).
   * `stale` answers immediately from memory/disk and refreshes in the
   * background, which is what the overview and watchlist need for fast paint.
   */
  mode: 'await' | 'stale' | 'first-run';
  /** Request budget for the vendor round trip. */
  deadlineMs?: number;
}

const inFlightStale = new Set<string>();

export async function getSnapshots(ids: string[], opts: SnapshotOptions): Promise<QuoteSnapshot[]> {
  const now = Date.now();
  const out = new Map<string, QuoteSnapshot>();
  const needsNetwork: string[] = [];

  if (opts.mode === 'stale' || opts.mode === 'first-run') {
    let freshCount = 0;
    let emptyCount = 0;
    const persisted = ids.every((id) => peek('quote', id)) ? null : restoreQuotes(ids);
    for (const id of ids) {
      const instrument = resolveInstrument(id);
      if (!instrument) continue;
      const fresh = peek<Quote>('quote', id);
      if (fresh && quoteCacheIsFresh(fresh, instrument, now)) {
        out.set(id, snapshotOf(instrument, fresh.value, now));
        continue;
      }
      const stored = fresh?.value ?? persisted?.get(id)?.value ?? null;
      if (stored) {
        freshCount++;
        // Serve the known value immediately, marked stale/cached by the
        // classifier, and refresh behind the response.
        out.set(id, snapshotOf(instrument, stored, now));
      } else {
        emptyCount++;
        out.set(id, snapshotOf(instrument, null, now));
      }
      needsNetwork.push(id);
    }
    // On a genuinely cold start there is nothing to show, so a short wait for
    // the vendor is better than an empty board: the UI then paints real values
    // and every later navigation is served from cache.
    // A HALF-cold board is still a cold board (the tablet's first EU request
    // painted 3/14 with the old cached trio, then 9/14 seconds later —
    // 2026-12-22): freshCount counted the stale rows, so the wait never
    // triggered for names that were NEVER cached. Wait when a meaningful
    // slice (>20%, floor of three) has nothing at all.
    if (opts.mode === 'first-run' && needsNetwork.length && (freshCount === 0 || emptyCount >= Math.max(3, Math.ceil(ids.length * 0.2)))) {
      const cap = opts.deadlineMs ?? 3_500;
      const t0 = Date.now();
      const flight = refreshQuotes(needsNetwork);
      let settled = false;
      flight.then(() => { settled = true; }, () => { settled = true; });
      // Coverage-first (vc43): the tablet's 6.05 s first EU heatmap waited on
      // the SLOWEST failover leg while its own twelve tiles had been cached for
      // seconds. Feedable ids (a primary that is not the mainland-dead Yahoo)
      // release the response as soon as they are ALL cached; anything still
      // missing — genuinely unpriceable names — continues behind the response.
      const feedable = needsNetwork.filter((id) => {
        const ins = resolveInstrument(id);
        return ins && route(ins)[0] !== 'yahoo';
      });
      let covered = false;
      if (feedable.length) {
        while (!settled && Date.now() - t0 < cap) {
          if (feedable.every((id) => peek<Quote>('quote', id))) { covered = true; break; }
          await new Promise((r) => setTimeout(r, 100));
        }
        if (!settled && feedable.every((id) => peek<Quote>('quote', id))) covered = true;
      }
      if (covered && !settled) {
        for (const id of needsNetwork) {
          const e = peek<Quote>('quote', id);
          if (e) out.set(id, snapshotOf(resolveInstrument(id)!, e.value, Date.now()));
        }
        // The flight keeps running: late legs (issues, stragglers) land in the
        // cache and the next read sees them.
        flight.catch(() => undefined);
      } else {
        const { value } = await withDeadline(flight, Math.max(1, cap - (Date.now() - t0)), { quotes: new Map(), issues: new Map() });
        for (const [id, q] of value.quotes) out.set(id, snapshotOf(resolveInstrument(id)!, q, Date.now()));
        for (const [id, issue] of value.issues) lastIssues.set(id, issue);
      }
    }

    // A successful first-run wait already populated the cache. Retry only
    // outstanding IDs rather than immediately fetching the whole batch twice.
    const pending = needsNetwork.filter((id) => {
      const entry = peek<Quote>('quote', id);
      const instrument = resolveInstrument(id);
      return !(entry && instrument && quoteCacheIsFresh(entry, instrument, Date.now()));
    });
    if (pending.length && !inFlightStale.has(pending.join(','))) {
      const group = pending.join(',');
      inFlightStale.add(group);
      void refreshQuotes(pending)
        .then((r) => {
          // Cross-flight races write issues AFTER a fresher flight already
          // cached a quote — a number that a cache still vouches for must
          // not inherit the ghost of a leg that lost the race.
          for (const [id, issue] of r.issues) if (!quoteIsFreshNow(id)) lastIssues.set(id, issue);
          for (const q of r.quotes.values()) lastIssues.delete(q.instrumentId);
        })
        .finally(() => inFlightStale.delete(group));
    }
    // Attach the most recent failure so the UI can explain a frozen number —
    // and ONLY a frozen one. The device caught the alternative (2026-12-22):
    // ten indices carrying a Yahoo 403 recorded by an older flight while a
    // current Eastmoney quote sat in the same snapshot; overlapping flights
    // for different pages write `lastIssues` in completion order, so a late
    // failure from a losing vendor can post-date a fresher success.
    for (const [id, issue] of lastIssues) {
      const snap = out.get(id);
      if (snap) snap.issue = issueForSnapshot(id, snap, issue, now);
    }
    return ids.map((id) => out.get(id)).filter((s): s is QuoteSnapshot => Boolean(s));
  }

  // await mode — bounded, because a throttled vendor must not turn into a
  // 60-second page. Whatever arrived by the deadline is returned, and the
  // refresh keeps running behind it.
  const freshIds = ids.filter((id) => {
    const hit = peek<Quote>('quote', id);
    const instrument = resolveInstrument(id);
    return !(hit && instrument && quoteCacheIsFresh(hit, instrument, now));
  });
  if (freshIds.length) {
    const { value: r, timedOut } = await withDeadline(refreshQuotes(freshIds), opts.deadlineMs ?? 4_500, {
      quotes: new Map<string, Quote>(),
      issues: new Map<string, QuoteIssue>(),
    });
    for (const [id, issue] of r.issues) if (!quoteIsFreshNow(id)) lastIssues.set(id, issue);
    for (const q of r.quotes.values()) lastIssues.delete(q.instrumentId);
    if (timedOut) {
      for (const id of freshIds) {
        if (!r.quotes.has(id)) {
          lastIssues.set(id, { provider: 'pipeline', reason: 'timeout', message: 'vendor did not answer inside the request budget', at: Date.now() });
        }
      }
    }
  }
  const map = restoreQuotes(ids);
  for (const id of ids) {
    const instrument = resolveInstrument(id);
    if (!instrument) continue;
    const hit = peek<Quote>('quote', id)?.value ?? map.get(id)?.value ?? null;
    const snap = snapshotOf(instrument, hit, Date.now());
    snap.issue = issueForSnapshot(id, snap, lastIssues.get(id) ?? null, Date.now());
    out.set(id, snap);
  }
  return ids.map((id) => out.get(id)).filter((s): s is QuoteSnapshot => Boolean(s));
}

/**
 * An issue explains a number the reader cannot refresh, not every vendor that
 * ever refused an instrument. While the displayed quote is still inside its
 * cache window, a straggler failure from a losing provider is telemetry, not
 * news — dropping it here keeps `snapshot.issue` meaning "this number may be
 * stale" across every chain (eastmoney, tencent, sina, ths, yahoo alike).
 * Once the quote ages out, the failure returns and explains the freeze.
 */
function issueForSnapshot(id: string, snap: QuoteSnapshot, issue: QuoteSnapshot['issue'], nowMs: number): QuoteSnapshot['issue'] {
  if (!issue) return null;
  if (!snap.quote) return issue;
  // Completion-order race: overlapping flights (one page batched through
  // eastmoney, another per-symbol through yahoo) write success and failure in
  // whichever order they resolve. A quote RECEIVED after the failure is the
  // newer truth and retires the note; a quote OLDER than the failure is the
  // frozen number the note exists to explain.
  if (snap.quote.receivedAt >= (issue.at ?? 0)) return null;
  return quoteIsFreshNow(id, nowMs) ? null : issue;
}

const lastIssues = new Map<string, QuoteSnapshot['issue']>();

/* --------------------------------------------------------------------------
 * History
 * -------------------------------------------------------------------------- */

/**
 * When a range came back with nothing, offer the reader the nearest range that
 * actually has stored history — memory cache and persisted rows only, never a
 * fresh network call. Minute ranges ask for daily ones first: an instrument
 * without minute data (a fresh index, a feed that does not serve them) should
 * land on its daily chart, not on an empty canvas.
 */
export function barsFallbackRange(instrument: Instrument, requested: BarRange): BarRange | null {
  const order: BarRange[] =
    requested === '1D' || requested === '5D'
      ? ['1M', '3M', '6M', 'YTD', '1Y']
      : ['3M', '1M', '6M', 'YTD', '1Y', '5D'];
  for (const range of order) {
    if (range === requested) continue;
    const interval = RANGE_PLAN[range].yahooInterval;
    if (peek<Bars>(`bars`, `${instrument.id}|${range}|${interval}`) ?? restoreBars(instrument.id, range, interval)) return range;
  }
  return null;
}

export async function getBars(
  id: string,
  range: BarRange,
  interval?: BarInterval,
  opts: { await?: boolean } = {},
): Promise<{ bars: Bars | null; issue: string | null }> {
  const instrument = resolveInstrument(id);
  if (!instrument) return { bars: null, issue: 'unknown-instrument' };
  const plan = RANGE_PLAN[range];
  const useInterval = interval ?? plan.yahooInterval;
  const key = `${id}|${range}|${useInterval}`;

  const hit = peek<Bars>('bars', key);
  if (hit && hit.expiresAt > Date.now() && Date.now() - hit.storedAt < intradayTtl(useInterval, instrument) && intervalsCompatible(hit.value.interval, useInterval)) {
    // Guarded on the read path as well, because rows written before the unit
    // fix are still on disk and would keep drawing a 59th-century axis.
    return { bars: assertBarTimesAreSeconds(hit.value, hit.provider as never), issue: null };
  }
  if (hit && opts.await !== true) {
    void fetchAndCacheBars(instrument, range, useInterval, key);
    return { bars: polishCachedSeries(hit.value, instrument), issue: null };
  }
  const persisted = restoreBars(id, range, useInterval);
  if (persisted && opts.await !== true && Date.now() - persisted.storedAt < 6 * 3_600_000) {
    const repaired = polishCachedSeries(assertBarTimesAreSeconds(persisted.value, persisted.provider as never), instrument);
    put('bars', key, repaired, 0, persisted.provider, persisted.storedAt);
    void fetchAndCacheBars(instrument, range, useInterval, key);
    return { bars: repaired, issue: null };
  }
  return fetchAndCacheBars(instrument, range, useInterval, key);
}

/**
 * Unit invariant: `Bar.time` is epoch *seconds* — the type says so, but two of
 * these vendors answer in milliseconds and one answers in seconds, and a
 * 1000× error silently moves a chart into the 59th century rather than
 * throwing. So the boundary checks it, corrects what it can recognise, and
 * logs what it had to fix.
 */
export function assertBarTimesAreSeconds(series: Bars, provider: ProviderId): Bars {
  const sample = series.bars[series.bars.length - 1]?.time ?? 0;
  // Anything above ~1e12 is a millisecond stamp for dates after 1973.
  const looksMs = Math.abs(sample) > 1e12;
  if (!looksMs) return series;
  logProviderEvent(provider, 'bar-times', 'corrected-ms-to-s', `last bar ${sample}`);
  const divisor = 1000;
  const bars = series.bars.map((b) => ({ ...b, time: Math.round(b.time / divisor) }));
  return { ...series, bars, meta: { ...series.meta, lastBarAt: bars.length ? Math.round((series.meta.lastBarAt ?? 0) / divisor) : null } };
}

function intradayTtl(interval: BarInterval, instrument: Instrument): number {
  const open = marketStatusFor(instrument.exchange, Date.now()).state === 'open';
  if (interval === '1d' || interval === '1wk' || interval === '1mo') return open ? TTL.barsDailyOpen : TTL.barsDailyClosed;
  return open ? TTL.barsIntradayOpen : TTL.barsIntradayClosed;
}

/**
 * The interval the rows actually measure. Feeds answer intraday requests at
 * whatever granularity they hold — a `5m` request served by a minute feed
 * returns 1-minute bars — and a chart that labels them `5m` lies in every
 * tooltip. Median spacing snapped to the supported labels; null when there
 * are too few bars to know.
 */
export function measuredInterval(bars: Bar[]): BarInterval | null {
  if (bars.length < 2) return null;
  const gaps = bars.slice(1).map((b, i) => b.time - bars[i].time).filter((g) => g > 0).sort((a, b) => a - b);
  if (!gaps.length) return null;
  const median = gaps[Math.floor(gaps.length / 2)];
  if (median <= 120) return '1m';
  if (median <= 480) return '5m';
  if (median <= 1_260) return '15m';
  if (median <= 4_800) return '1h';
  if (median <= 1.7 * 86_400) return '1d';
  if (median <= 10 * 86_400) return '1wk';
  return '1mo';
}

/**
 * A cache row written for a 5m request may honestly carry `1m` bars. Any
 * pair of minute-level labels substitutes for one another on the read path
 * (the chart treats them the same); daily and coarser stays strict, because
 * a weekly series served for a daily request is exactly the wrong answer.
 */
const INTRADAY_LABELS: BarInterval[] = ['1m', '5m', '15m', '1h'];
function intervalsCompatible(stored: BarInterval, requested: BarInterval): boolean {
  return stored === requested || (INTRADAY_LABELS.includes(stored) && INTRADAY_LABELS.includes(requested));
}

/**
 * Read-path backstop for rows written before the fetch-path relabeling (and
 * for any provider regression): whatever is about to be served gets its
 * label from its own rows, and a cached minute series gets the same trailing
 * session sweep the live parser applies. Idempotent, and it keeps a cache
 * that slipped through the normalisation gate from lying.
 */
function relabelSeries(series: Bars): Bars {
  const truth = measuredInterval(series.bars);
  // Intraday only: a five-day window of daily bars measures a 3-day median
  // over two rows, and snapping THAT to `1wk` would replace an honest `1d`
  // with a fiction. Coarse labels stay what the range planned.
  return truth && INTRADAY_LABELS.includes(truth) && truth !== series.interval && INTRADAY_LABELS.includes(series.interval)
    ? { ...series, interval: truth }
    : series;
}

const minuteFormatters = new Map<string, Intl.DateTimeFormat>();
function localMinuteOfDay(epochSec: number, tz: string): number {
  let fmt = minuteFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    minuteFormatters.set(tz, fmt);
  }
  const parts = fmt.formatToParts(new Date(epochSec * 1000));
  return Number(parts.find((x) => x.type === 'hour')?.value ?? 0) * 60 + Number(parts.find((x) => x.type === 'minute')?.value ?? 0);
}

/**
 * Sweep minutes stamped past the venue's close out of a cached minute series:
 * frozen stub rows (unchanged price, no volume) are dropped, rows carrying
 * movement — the closing auction the device feed mis-stamps as `1831` — are
 * clamped onto the auction boundary instead of stretching the axis. Mirrors
 * what `parseTencentMinuteGroups` does to live rows; cached rows written by
 * an older or buggier parse get the same treatment on read.
 */
export function polishCachedSeries(series: Bars, instrument: Instrument): Bars {
  // Clean the tail BEFORE measuring: the mis-stamped rows are exactly what
  // would poison the spacing median and get the series labelled `1d`.
  const measured = measuredInterval(series.bars);
  const looksIntraday = INTRADAY_LABELS.includes(series.interval) || (measured !== null && INTRADAY_LABELS.includes(measured));
  let cleaned = series;
  if (looksIntraday && series.bars.length >= 2) {
    const exchange = EXCHANGES[instrument.exchange];
    const sessions = exchange?.sessions;
    const last = sessions?.[sessions.length - 1];
    if (exchange && last) {
      const endMin = last.afterCloseMin ?? last.closeMin;
      const kept: Bar[] = [];
      for (const bar of series.bars) {
        const minute = localMinuteOfDay(bar.time, exchange.timezone);
        if (minute <= endMin) {
          kept.push(bar);
          continue;
        }
        const previous = kept[kept.length - 1];
        const frozen = previous !== undefined && bar.close === previous.close && (bar.volume === null || bar.volume === 0);
        if (frozen) continue;
        kept.push({ ...bar, time: bar.time - (minute - endMin) * 60 });
      }
      if (kept.length !== series.bars.length || !kept.every((b, i) => b === series.bars[i])) {
        const deduped = [...new Map(kept.map((b) => [b.time, b])).values()].sort((a, b) => a.time - b.time);
        cleaned = { ...series, bars: deduped, meta: { ...series.meta, lastBarAt: deduped.at(-1)?.time ?? series.meta.lastBarAt } };
      }
    }
  }
  return relabelSeries(cleaned);
}

const barFlights = new Map<string, Promise<{ bars: Bars | null; issue: string | null }>>();

async function fetchAndCacheBars(instrument: Instrument, range: BarRange, interval: BarInterval, key: string) {
  const existing = barFlights.get(key);
  if (existing) return existing;
  const p = (async () => {
    for (const providerId of route(instrument)) {
      const provider = PROVIDERS[providerId];
      if (!provider?.capabilities.historicalBars) continue;
      // Capability pre-skip (vc51): an adapter that could not answer THIS
      // instrument's history is passed over silently instead of burning a
      // request and writing an `unsupported` event on every chart load.
      if (provider.supportsHistory && !provider.supportsHistory(instrument)) continue;
      const res = await callProvider(providerId, 'getHistoricalBars', () =>
        provider.getHistoricalBars(instrument, range, interval),
      );
      if (res.ok && res.data.bars.length >= 2) {
        const checked = assertBarTimesAreSeconds(res.data, providerId);
        // Label the series by what the rows actually are, not by what was
        // asked for: a minute feed answering a 5m request must not ship `5m`.
        // Intraday-to-intraday only — sparse daily windows measure misleading
        // medians and their plan-assigned label is the honest one.
        const truth = measuredInterval(checked.bars);
        const honest = truth && truth !== checked.interval && INTRADAY_LABELS.includes(truth) && INTRADAY_LABELS.includes(checked.interval)
          ? { ...checked, interval: truth }
          : checked;
        put('bars', key, honest, intradayTtl(interval, instrument), providerId);
        persistBars(honest);
        return { bars: honest, issue: null };
      }
    }
    // No minute chain answered a five-day request. For US names no verified
    // five-day minute feed exists (Tencent `day/query` wants sh/sz/hk codes,
    // `mkline` refuses this host, `usMinute` ignores `days`) — so serve the
    // five most recent DAILY bars from the verified `usfqkline` path instead
    // of an empty chart. Honest granularity (`1d`), no fabricated minutes.
    if (range === '5D' && INTRADAY_LABELS.includes(interval)) {
      const rescue = await getBars(instrument.id, '5D', '1d', { await: true });
      if (rescue.bars) return { bars: rescue.bars, issue: null };
    }
    const stale = peek<Bars>('bars', key)?.value ?? restoreBars(instrument.id, range, interval)?.value ?? null;
    if (stale) return { bars: polishCachedSeries(assertBarTimesAreSeconds(stale, 'yahoo'), instrument), issue: 'refresh-failed' };
    return { bars: stale, issue: stale ? 'refresh-failed' : 'unavailable' };
  })().finally(() => barFlights.delete(key));
  barFlights.set(key, p);
  return p;
}

/** Cheap trend line for index cards: last 30 daily closes from cache only. */
export function sparklineFromCache(id: string, points = 30): number[] | null {
  for (const key of [`${id}|3M|1d`, `${id}|1M|1d`, `${id}|6M|1d`, `${id}|1Y|1d`]) {
    const [barsId, range, interval] = key.split('|');
    const hit = peek<Bars>('bars', key)?.value ?? restoreBars(barsId, range, interval)?.value;
    if (!hit) continue;
    const closes = hit.bars.slice(-points).map((b) => b.close);
    if (closes.length >= 5) return closes;
  }
  return null;
}

/**
 * Background trend-line warm-up.
 *
 * Deliberately low-intensity: a burst of 25 history fetches on a feed that
 * allows one request per 250 ms would otherwise sit in front of every user
 * request for six seconds. So this walks the list in small batches on a timer
 * and stops as soon as the queue in front of it grows.
 */
export async function ensureSparklines(ids: string[], opts: { batchSize?: number; gapMs?: number } = {}): Promise<void> {
  const batchSize = opts.batchSize ?? 4;
  const gapMs = opts.gapMs ?? 1_200;
  const pending = ids.filter((id) => resolveInstrument(id) && !sparklineFromCache(id));
  for (let i = 0; i < pending.length; i += batchSize) {
    // Back off if interactive traffic is queued on any host.
    while (queueDepth() > 3) await new Promise((r) => setTimeout(r, 400));
    const slice = pending.slice(i, i + batchSize);
    await Promise.all(slice.map((id) => getBars(id, '3M', '1d', { await: false })));
    if (i + batchSize < pending.length) await new Promise((r) => setTimeout(r, gapMs));
  }
}

/* --------------------------------------------------------------------------
 * Metadata
 * ----------------------------------------------------------------------- */

type MetadataResult = { meta: InstrumentMetadata | null; issue: string | null };
const metadataFlights = new Map<string, Promise<MetadataResult>>();
const metadataFailures = new Map<string, { until: number; result: MetadataResult }>();

/** Optional fundamentals must never hold a quote/chart page hostage. */
export async function getMetadata(id: string, opts: { mode?: 'await' | 'stale' } = {}): Promise<MetadataResult> {
  const instrument = resolveInstrument(id);
  if (!instrument) return { meta: null, issue: 'unknown-instrument' };
  const hit = peek<InstrumentMetadata>('meta', id);
  if (hit && hit.expiresAt > Date.now() && !isPartialMeta(hit.value)) {
    const profileMiss = (instrument.assetType === 'equity' || instrument.assetType === 'etf') && !hasProfileBlock(hit.value);
    // A FUNDAMENTALS-complete record whose F10 leg failed used to freeze for 12
    // hours with description:null (device Moutai, vc50 audit — the F10 host
    // itself answers fine; it lost one race). Anything older than 3 s re-arms
    // a quiet background upgrade instead of trusting the hole forever.
    if (!(profileMiss && Date.now() - hit.value.receivedAt > 3_000)) return { meta: hit.value, issue: null };
  }
  // A PARTIAL (quote-synthesised) record must not become a ten-minute prison
  // (vc47 device: two gate-overflowed stocks served only a market cap until
  // the cache aged out). Reads still return it immediately — the panel keeps
  // upgrading in the background, and its cache life is 25 s anyway.
  const failure = metadataFailures.get(id);
  if (failure && failure.until > Date.now()) return failure.result;
  metadataFailures.delete(id);
  let flight = metadataFlights.get(id);
  if (!flight) {
    flight = refreshMetadata(instrument).catch((error) => {
      console.warn('[metadata] refresh failed:', redact(String(error)));
      return { meta: hit?.value ?? null, issue: 'unavailable' } satisfies MetadataResult;
    }).then((result) => {
      if (result.issue && result.issue !== 'partial') {
        // 15 s, not 60 (vc46 device): a transient EM socket refusal locked the
        // metadata panel to `unavailable` for a full minute of fast cached
        // 16–29 ms non-answers — the tablet read that as a permanent void.
        metadataFailures.set(id, { until: Date.now() + 15_000, result });
        if (metadataFailures.size > 128) metadataFailures.delete(metadataFailures.keys().next().value!);
      }
      return result;
    }).finally(() => metadataFlights.delete(id));
    metadataFlights.set(id, flight);
  }
  if (opts.mode === 'stale') {
    const persisted = hit ?? restoreMeta(id);
    if (persisted) return { meta: persisted.value, issue: hit && isPartialMeta(hit.value) && hit.expiresAt > Date.now() ? 'partial' : 'refreshing' };
    // First paint on a never-seen instrument: the quote cache already proves
    // the cap and previous close — show them NOW, full profile arrives on the
    // next read (device audit: null metadata until a slow vendor round lands).
    const q = peek<Quote>('quote', id);
    const synth = q && q.expiresAt > Date.now() && q.value ? synthMetaFromQuote(instrument, q.value) : null;
    return { meta: synth, issue: 'refreshing' };
  }
  return flight;
}

/** Did the profile half of the answer simply not arrive (queue, hiccup)? */
function hasProfileBlock(m: InstrumentMetadata): boolean {
  return m.description !== null || m.employees !== null || m.founded !== null || m.website !== null;
}

/** A quote-synthesised record has NONE of the vendor-profile dimensions. */
function isPartialMeta(m: InstrumentMetadata): boolean {
  return m.description === null && m.peRatio === null && m.eps === null && m.week52High === null && m.founded === null && m.employees === null && (m.marketCap !== null || m.previousClose !== null);
}

/** The honest subset a live QUOTE proves: cap, previous close, vendor name. */
function synthMetaFromQuote(instrument: Instrument, q: Quote): InstrumentMetadata | null {
  if (!Number.isFinite(q.last)) return null;
  if (q.marketCap === null && q.previousClose === null) return null;
  return {
    instrumentId: instrument.id,
    name: instrument.name,
    nameZh: q.vendorName ?? instrument.nameZh,
    description: null,
    sector: instrument.sector ?? null,
    industry: instrument.industry ?? null,
    headquarters: null,
    website: null,
    founded: null,
    employees: null,
    currency: instrument.currency,
    exchange: instrument.exchange,
    fullExchangeName: null,
    marketCap: q.marketCap ?? null,
    peRatio: null,
    eps: null,
    dividendYield: null,
    week52High: null,
    week52Low: null,
    averageVolume: null,
    previousClose: q.previousClose ?? null,
    sharesOutstanding: null,
    provider: q.provider,
    receivedAt: q.receivedAt,
  };
}

async function refreshMetadata(instrument: Instrument): Promise<MetadataResult> {
  const id = instrument.id;
  for (const providerId of route(instrument)) {
    const provider = PROVIDERS[providerId];
    if (!provider?.getMetadata) continue;
    const res = await callProvider(providerId, 'getMetadata', () => provider.getMetadata!(instrument));
    if (res.ok) {
      const profileMiss = (instrument.assetType === 'equity' || instrument.assetType === 'etf') && !hasProfileBlock(res.data);
      // half-complete answers (fundamentals in, biography missing) age out in
      // 10 minutes, not 12 hours — the upgrade path stays cheap and automatic
      put('meta', id, res.data, profileMiss ? 10 * 60_000 : TTL.meta, providerId);
      persistMeta(res.data);
      if (res.data.sector || res.data.industry) {
        registerInstrument({ ...instrument, sector: res.data.sector ?? instrument.sector, industry: res.data.industry ?? instrument.industry });
      }
      return { meta: res.data, issue: null };
    }
  }
  // No provider answered the full profile — but a live QUOTE already carries
  // verified facts (cap, previous close, currency, provider stamp). Synthesise
  // the honest subset from it (vc46: the tablet sat on `metadata: null` while
  // the same screen displayed the market cap in the header): short TTL so the
  // real profile replaces it the moment the vendor recovers.
  const quoteCache = peek<Quote>('quote', id);
  const synth = quoteCache?.value ? synthMetaFromQuote(instrument, quoteCache.value) : null;
  if (synth) {
    // NEVER DOWNGRADE (vc48 device): a gate-overflowed refresh used to overwrite
    // a cached FULL record with the bare quote-subset — caps survived, F10 and
    // valuations were erased, and 25-second partial loops made the loss
    // permanent across visits. If a deeper record exists in memory or on disk
    // (even expired), keep every field it proves and only refresh the
    // quote-derived numbers.
    const priorHit = peek<InstrumentMetadata>('meta', id);
    const prior = priorHit?.value ?? restoreMeta(id)?.value;
    if (prior && !isPartialMeta(prior)) {
      const merged: InstrumentMetadata = {
        ...prior,
        marketCap: synth.marketCap ?? prior.marketCap,
        previousClose: synth.previousClose ?? prior.previousClose,
        nameZh: prior.nameZh ?? synth.nameZh,
      };
      put('meta', id, merged, Math.max((priorHit?.expiresAt ?? 0) - Date.now(), 5 * 60_000), merged.provider);
      return { meta: merged, issue: null };
    }
    put('meta', id, synth, 25_000, synth.provider);
    // 'partial' is a promise, not an error: deeper fields get fetched the
    // moment the queue allows, and every read re-arms that upgrade.
    return { meta: synth, issue: 'partial' };
  }
  const persisted = restoreMeta(id);
  return { meta: persisted?.value ?? null, issue: persisted ? 'refresh-failed' : 'unavailable' };
}

/* --------------------------------------------------------------------------
 * Search
 * ----------------------------------------------------------------------- */

const ALIAS_INDEX = buildAliasIndex();

function buildAliasIndex(): Map<string, string> {
  const map = new Map<string, string>();
  for (const instrument of UNIVERSE) {
    for (const key of [instrument.displaySymbol, instrument.vendorSymbol, ...(instrument.aliases ?? []), instrument.name, instrument.nameZh]) {
      if (!key) continue;
      map.set(normalizeKey(key), instrument.id);
    }
  }
  return map;
}

function normalizeKey(s: string): string {
  return s.toLowerCase().replace(/\.us$/, '').replace(/[^a-z0-9一-龥]/g, '');
}

export async function search(queryRaw: string, limit = 12): Promise<SearchResponse> {
  const started = Date.now();
  const query = queryRaw.trim();
  if (!query) return { query, results: [], source: 'local', tookMs: 0, issue: null };

  const local = localSearch(query, limit);
  const seen = new Set(local.map((r) => r.instrument.id));
  let source: SearchResponse['source'] = 'local';
  let issue: string | null = null;
  let remoteFailed = false;
  let remoteOkAny = false;

  // Ask the vendor when the local universe is thin for this query. A keyless
  // search endpoint is the only place TomTrader discovers new instruments.
  const exactLocal = local.some((r) => r.instrument.displaySymbol.toLowerCase() === query.toLowerCase() || r.instrument.aliases?.some((a) => a.toLowerCase() === query.toLowerCase()));
  // Mainland-resilient order (device audit, 2026-12-22): Eastmoney's suggest
  // host answers Chinese/HK/US even while push2 refuses and Yahoo 403s; sina
  // backs it for A/US; yahoo follows for everything else.
  const vendorIds: ProviderId[] = [
    ...(publicFeedsEnabled() ? (['eastmoney', 'sina', 'yahoo'] as ProviderId[]) : []),
    ...(hithinkApiKey() ? (['hithink'] as ProviderId[]) : []),
  ];
  if (local.length < limit && !DEMO_MODE && !exactLocal) {
    // Legs run CONCURRENTLY (vc43 latency audit): serial 1.5s deadlines meant
    // the palette could wait 4.5s when Eastmoney answered slowly — on a keyboard
    // that is a dead search box. Wall time is now max(leg) with priority kept by
    // merging in trust order afterwards.
    const legs = await Promise.all(
      vendorIds.filter((vendorId) => PROVIDERS[vendorId]?.search).map(async (vendorId) => {
        const provider = PROVIDERS[vendorId]!;
        const { value: res } = await withDeadline(callProvider(vendorId, 'search', () => provider.search!(query)), 2_000, err<SearchResult[]>('network', 'Symbol discovery timed out; local matches shown.'));
        return res;
      }),
    );
    for (const res of legs) {
      if (local.length >= limit) break;
      if (res.ok) {
        // An empty 200 PROVES the remote suggester is reachable — that is the
        // whole difference between 'TOPIX has no A/HK/US listing' and 'the
        // mainland network ate Yahoo' (the tablet showed the busy hint for the
        // healthy case, 2026-12-22).
        remoteOkAny = true;
        if (res.data.length) source = local.length ? 'local+vendor' : 'vendor';
        for (const found of res.data) {
          const instrument = toRegisteredInstrument(found);
          if (!instrument || seen.has(instrument.id)) continue;
          seen.add(instrument.id);
          local.push({ instrument, matchedOn: found.matchedOn, lastQuoteAt: null });
          if (local.length >= limit) break;
        }
      } else {
        remoteFailed = true;
        if (!issue) issue = composeReason(res.reason, res.message);
      }
    }
  }

  const top = local.slice(0, limit);
  const snapshots = await getSnapshots(
    top.map((r) => r.instrument.id),
    { mode: top.length > 4 ? 'stale' : 'await' },
  );
  const byId = new Map(snapshots.map((s) => [s.instrument.id, s]));

  return {
    query,
    results: top.map((r) => {
      const snap = byId.get(r.instrument.id);
      return {
        instrument: snap?.instrument ?? r.instrument,
        matchedOn: r.matchedOn,
        quote: snap?.quote ?? null,
        status: snap?.status ?? marketStatusFor(r.instrument.exchange, Date.now()),
      };
    }),
    source,
    tookMs: Date.now() - started,
    // A wire complaint from a cooling vendor is NOT news when results are in
    // hand (the tablet saw `rate-limited: Yahoo feed throttled; retrying in
    // 1680s` shipped next to a perfectly good TOPIX hit, 2026-12-22).
    // `degraded` tells the UI "this is local-only" — the client then words it
    // in the reader's language instead of pasting English telemetry. Raw issue
    // survives only for genuinely empty responses.
    issue: top.length ? null : issue,
    // 'degraded' means: a remote leg was attempted, NONE answered, and the
    // board is built-in-list only. One healthy vendor (even with zero rows —
    // 'TOPIX' is not listed where the mainland feeds look) clears the flag;
    // the reader is told 'remote busy' only when it genuinely is.
    degraded: vendorIds.length > 0 && remoteFailed && !remoteOkAny,
  };
}

function toRegisteredInstrument(found: SearchResult): Instrument | null {
  // HKEX's RMB counters (8xxxx, -R/-WR) trade in CNY whatever a vendor labels
  // them (the tablet valued Meituan-WR's 58.95 CNY as HKD — a silent ~15%
  // portfolio error, device audit 2026-12-22). The code range is authoritative.
  if (found.instrument.market === 'HK') found.instrument.currency = hkCounterCurrency(found.instrument.displaySymbol);
  if (!found.instrument.providerSymbols?.eastmoney && (found.instrument.market === 'CN' || found.instrument.market === 'HK')) {
    // Vendor search gives a Yahoo spelling; we also want the Eastmoney key so
    // Chinese listings route to the fresher feed. A finder that already
    // carried its own secid (Eastmoney suggest) is never second-guessed —
    // deriving from the Yahoo spelling is what once crossed 83690 into 00116.
    const east = eastmoneyKeyFor(found.instrument);
    if (east) found.instrument.providerSymbols = { ...found.instrument.providerSymbols, eastmoney: `em:${east}` };
  }
  if (found.instrument.assetType === 'index' && !BY_ID.has(found.instrument.id)) return null;
  registerInstrument(found.instrument);
  return found.instrument;
}

function eastmoneyKeyFor(instrument: Instrument): string | null {
  const y = symbolFor(instrument, 'yahoo');
  if (!y) return null;
  if (instrument.market === 'CN') {
    if (y.endsWith('.SS')) return `1.${y.slice(0, -3)}`;
    if (y.endsWith('.SZ')) return `0.${y.slice(0, -3)}`;
    return null;
  }
  if (instrument.market === 'HK') {
    const digits = y.split('.')[0];
    if (!/^\d+$/.test(digits)) return null;
    return `116.${digits.padStart(5, '0')}`;
  }
  return null;
}

export function localSearch(query: string, limit: number): SearchResult[] {
  const key = normalizeKey(query);
  if (!key) return [];
  const scored: { instrument: Instrument; score: number; matchedOn: SearchResult['matchedOn'] }[] = [];

  for (const instrument of UNIVERSE) {
    let score = 0;
    let matchedOn: SearchResult['matchedOn'] = 'name';
    const display = normalizeKey(instrument.displaySymbol);
    const vendor = instrument.vendorSymbol ? normalizeKey(instrument.vendorSymbol) : '';
    const name = normalizeKey(instrument.name);
    const nameZh = instrument.nameZh ? normalizeKey(instrument.nameZh) : '';

    if (display === key || vendor === key) {
      score = 100;
      matchedOn = 'symbol';
    } else if (ALIAS_INDEX.get(key) === instrument.id) {
      score = 90;
      matchedOn = 'alias';
    } else if (display.startsWith(key) || vendor.startsWith(key)) {
      score = 70;
      matchedOn = 'symbol';
    } else if (name.startsWith(key) || nameZh.startsWith(key)) {
      score = 55;
      matchedOn = 'name';
    } else if (name.includes(key) || nameZh.includes(key)) {
      score = 35;
      matchedOn = 'name';
    } else if (normalizeKey(EXCHANGES[instrument.exchange].name).startsWith(key) || normalizeKey(instrument.market).startsWith(key)) {
      score = 20;
      matchedOn = 'exchange';
    }
    if (!score) continue;
    // Indices and large caps should not lose to an obscure match on the same word.
    if (instrument.assetType === 'index') score += 6;
    if (instrument.assetType === 'commodity' || instrument.assetType === 'currency') score -= 4;
    scored.push({ instrument, score, matchedOn });
  }

  scored.sort((a, b) => b.score - a.score || a.instrument.displaySymbol.localeCompare(b.instrument.displaySymbol));
  return scored.slice(0, limit).map((s) => ({ instrument: s.instrument, matchedOn: s.matchedOn, lastQuoteAt: null }));
}

/* --------------------------------------------------------------------------
 * Overview / clock / movers
 * ----------------------------------------------------------------------- */

export async function buildOverview(opts: { mode: SnapshotOptions['mode']; deadlineMs?: number }): Promise<OverviewResponse> {
  const now = Date.now();
  const ids = [...ALL_INDEX_IDS, ...FEATURED_IDS];

  /**
   * A cold database has nothing to show, so the first request of a fresh
   * install waits briefly for the vendor instead of painting a board full of
   * "Unavailable" cells. Once anything is stored, the same request becomes
   * cache-first again and the poller owns the refresh.
   */
  const mode: SnapshotOptions['mode'] = opts.mode === 'stale' && !hasAnyStoredQuote() ? 'first-run' : opts.mode;
  const snapshots = await getSnapshots(ids, { mode, deadlineMs: opts.deadlineMs });
  const byId = new Map(snapshots.map((s) => [s.instrument.id, s]));

  // Currency cards fall back to the FX reference table when the quote feed is
  // unavailable. The pair then carries the FX source's own tier (usually
  // end-of-day) and timestamp, so it is visibly a different kind of number
  // from a ticked FX quote — it is not presented as live.
  await backfillCurrencies(byId, now);

  const groups = OVERVIEW_GROUPS.map((g) => ({
    market: g.market,
    snapshots: g.instrumentIds.map((id) => withSparkline(byId.get(id))).filter((s): s is QuoteSnapshot => Boolean(s)),
  }));

  const commodities = FEATURED_IDS.filter((id) => id.startsWith('commodity:')).map((id) => withSparkline(byId.get(id)));
  const currencies = FEATURED_IDS.filter((id) => id.startsWith('currency:')).map((id) => withSparkline(byId.get(id)));

  // The board is what `byId` holds after the currency backfill, not the raw
  // fetch result: a pair priced from the FX table is a delivered value too.
  const servedFromCache = isServedFromCache([...byId.values()]);

  return {
    generatedAt: now,
    groups,
    commodities: commodities.filter((s): s is QuoteSnapshot => Boolean(s)),
    currencies: currencies.filter((s): s is QuoteSnapshot => Boolean(s)),
    clock: buildClock(now),
    sources: providerHealth(),
    servedFromCache,
  };
}

function hasAnyStoredQuote(): boolean {
  try {
    const row = getDb().prepare('SELECT COUNT(*) AS n FROM quote_cache').get() as { n: number };
    return Number(row?.n ?? 0) > 0;
  } catch {
    return false;
  }
}

/**
 * Derives an FX pair's quote from the stored rate table. Only pairs of the
 * form USD/XXX and XXX/USD are derivable; anything else stays unavailable,
 * because inventing a cross from rates we do not have would be exactly the
 * kind of silent approximation this project rules out.
 */
async function backfillCurrencies(byId: Map<string, QuoteSnapshot>, nowMs: number): Promise<void> {
  const missing = [...byId.values()].filter(
    (s) => s.instrument.assetType === 'currency' && (!s.quote || !Number.isFinite(s.quote.last)),
  );
  if (!missing.length) return;
  const { rate } = await fx();
  if (!rate) return;
  for (const snap of missing) {
    const pair = (snap.instrument.displaySymbol || '').replace('=X', '');
    const from = pair.slice(0, 3);
    const to = pair.slice(3, 6);
    const rFrom = rate.quotes[from as CurrencyCode] ?? (from === 'USD' ? 1 : null);
    const rTo = rate.quotes[to as CurrencyCode] ?? (to === 'USD' ? 1 : null);
    if (!rFrom || !rTo) continue;
    const value = rTo / rFrom;
    const quote: Quote = {
      instrumentId: snap.instrument.id,
      last: value,
      previousClose: null,
      change: null,
      changePercent: null,
      dayHigh: null,
      dayLow: null,
      open: null,
      volume: null,
      exchangeTimestamp: Math.round(rate.sourceAt / 1000),
      receivedAt: rate.receivedAt,
      tier: rate.tier,
      quality: 'cached',
      provider: rate.provider,
      session: null,
      currency: snap.instrument.currency,
    };
    byId.set(snap.instrument.id, snapshotOf(snap.instrument, quote, nowMs));
  }
}

function withSparkline(snap: QuoteSnapshot | undefined): QuoteSnapshot | null {
  if (!snap) return null;
  if (snap.instrument.assetType !== 'index' && snap.instrument.assetType !== 'commodity' && snap.instrument.assetType !== 'currency') {
    return snap;
  }
  return { ...snap, sparkline: sparklineFromCache(snap.instrument.id) };
}

export function buildClock(now = Date.now(), exchanges?: ExchangeCode[]): ClockRow[] {
  const list = exchanges ?? (Object.keys(EXCHANGES) as ExchangeCode[]).filter((e) => e !== 'OTC');
  return list.map((exchange) => {
    const info = EXCHANGES[exchange];
    const status = marketStatusFor(exchange, now);
    const today = zoned(now, info.timezone).date;
    const timeline = [shiftLocalDate(today, -1), today, shiftLocalDate(today, 1)]
      .map((date) => {
        const plan = planDay(exchange, date);
        return plan.segments.map((seg) => ({
          openAt: seg.openAt,
          closeAt: seg.closeAt,
          date,
          earlyClose: seg.earlyClose,
          lateOpen: seg.lateOpen,
          holiday: plan.reason,
        }));
      })
      .flat();

    // The index that represents this venue, for the clock's headline number.
    const group = OVERVIEW_GROUPS.find((g) => g.market === inferMarketFor(exchange));
    const headlineId = group?.instrumentIds[0] ?? null;
    const head = headlineId ? peek<Quote>('quote', headlineId)?.value ?? restoreQuotes([headlineId]).get(headlineId)?.value ?? null : null;

    const todaysPlan = planDay(exchange, today);
    const segment = todaysPlan.segments.find((s) => s.openAt <= now && s.closeAt > now) ?? null;
    // One shared engine (`extendedWindows`) feeds the status machine, this API
    // row, and the client clock ribbons — no contract drift (device audit,
    // 2026-12-22). Unverified calendars publish no bands.
    const extendedToday = calendarVerified(exchange, today) ? extendedWindows(exchange, today, todaysPlan) : [];

    return {
      exchange,
      status,
      extendedToday,
      localTime: now,
      sessionOpenAt: segment?.openAt ?? null,
      sessionCloseAt: segment?.closeAt ?? null,
      timeline,
      headline: headlineId ? { instrumentId: headlineId, changePercent: head?.changePercent ?? null } : null,
    };
  });
}

function inferMarketFor(exchange: ExchangeCode): MarketCode {
  const map: Partial<Record<ExchangeCode, MarketCode>> = {
    XNYS: 'US',
    XNAS: 'US',
    ARCX: 'US',
    CNE: 'CN',
    XSHE: 'CN',
    HKEX: 'HK',
    XTKS: 'JP',
    KRX: 'KR',
    TWSE: 'TW',
    NSE: 'IN',
    BSE: 'IN',
    ASX: 'AU',
    XETRA: 'DE',
    XEUR: 'EU',
    XLON: 'GB',
    XPAF: 'FR',
    BVMF: 'BR',
  };
  return map[exchange] ?? 'US';
}

/** Local calendar arithmetic, independent of any zone. */
export function shiftLocalDate(date: string, days: number): string {
  return addLocalDays(date, days);
}

function addLocalDays(date: string, days: number): string {
  return addDaysToLocalDate(date, days);
}

export function movers(poolIds: string[]): { gainers: QuoteSnapshot[]; losers: QuoteSnapshot[]; mostActive: QuoteSnapshot[]; coverage: { requested: number; withData: number; note: string; noteZh: string } } {
  const snaps = poolIds
    .map((id) => {
      const instrument = resolveInstrument(id);
      const quote = peek<Quote>('quote', id)?.value ?? restoreQuotes([id]).get(id)?.value ?? null;
      if (!instrument || !quote || quote.changePercent === null) return null;
      return snapshotOf(instrument, quote);
    })
    .filter((s): s is QuoteSnapshot => Boolean(s));

  const sorted = [...snaps].sort((a, b) => (b.quote!.changePercent ?? 0) - (a.quote!.changePercent ?? 0));
  const byVolume = [...snaps].sort((a, b) => (b.quote!.volume ?? 0) - (a.quote!.volume ?? 0));
  const coverage = snaps.length < 8
    ? {
        requested: poolIds.length,
        withData: snaps.length,
        note: `Small sample: ${snaps.length} of ${poolIds.length} names priced — the three lists may overlap.`,
        noteZh: `样本较小:${poolIds.length} 只中 ${snaps.length} 只在线,三个榜单可能重叠。`,
      }
    : {
        requested: poolIds.length,
        withData: snaps.length,
        note: `${snaps.length} of ${poolIds.length} names priced.`,
        noteZh: `${poolIds.length} 只中 ${snaps.length} 只在线。`,
      };
  return {
    coverage,
    gainers: sorted.slice(0, 6),
    losers: sorted.slice(-6).reverse(),
    mostActive: byVolume.slice(0, 6),
  };
}

/* --------------------------------------------------------------------------
 * Heatmap
 * ----------------------------------------------------------------------- */

/** Latest known market cap for an instrument: memory cache, then persisted rows. */
export function storedMarketCap(id: string): number | null {
  const hit = peek<{ cap: number; at: number }>('marketCap', id);
  if (hit && hit.expiresAt > Date.now()) return hit.value.cap;
  const row = restoreMarketCap(id);
  if (!row) return null;
  put('marketCap', id, { cap: row.cap, at: row.updatedAt }, Math.max(60_000, row.updatedAt + 7 * 24 * 3_600_000 - Date.now()), row.provider);
  return row.cap;
}

/**
 * Size tiles by the caps we actually have. All present: pure market-cap areas.
 * None: equal weights. Partially missing — the tablet's usual state while the
 * cap feed warms up — the unknown instruments share the pool's median cap: a
 * stated fallback that keeps the known relationships honest instead of
 * discarding real caps because one listing lacks one. `weightSource` stays
 * 'equal' so a tile never claims a fabricated number as its own value.
 */
export function applyMarketCapWeights(cells: HeatmapCell[]): void {
  const missing = cells.filter((c) => c.marketCap === null);
  if (!missing.length) return;
  if (missing.length === cells.length) {
    for (const cell of cells) { cell.weight = 1; cell.weightSource = 'equal'; }
    return;
  }
  const caps = cells.flatMap((c) => (c.marketCap === null ? [] : [c.marketCap])).sort((a, b) => a - b);
  const median = caps[Math.floor(caps.length / 2)] ?? 1;
  for (const cell of missing) { cell.weight = median; cell.weightSource = 'equal'; }
}

let marketCapRun = false;
let marketCapLastRun = 0;

/**
 * Market cap belongs to the listing, not to the quote feed: when the batch
 * endpoint does not carry it — or the quote itself came from Tencent — ask the
 * single-symbol endpoint for every instrument still missing one. Fire and
 * forget, at most once per five minutes: tiles fill in on the next look, and
 * the fetch runs under its own capability gate, so quote failures never cool
 * it down and vice versa.
 */
export function enrichMarketCaps(ids: string[]): Promise<void> | void {
  if (DEMO_MODE || !publicFeedsEnabled() || marketCapRun) return;
  if (Date.now() - marketCapLastRun < 5 * 60_000) return;
  marketCapLastRun = Date.now();
  marketCapRun = true;
  return (async () => {
    try {
      for (const id of ids.slice(0, 120)) {
        const instrument = resolveInstrument(id);
        if (!instrument || instrument.assetType === 'index') continue;
        const res = await callProvider('eastmoney', 'getMarketCap', () => fetchMarketCap(instrument));
        // A refusal or a cooldown means the endpoint is not answering today:
        // stop the round at once. Looping to the end of the pool would stack
        // twenty consecutive errors on the provider and drag its health panel
        // down for a cap the quotes already cannot answer for.
        if (!res.ok) break;
        if (res.data === null) continue; // a listing without a cap is not a failure
        put('marketCap', id, { cap: res.data, at: Date.now() }, 24 * 3_600_000, 'eastmoney');
        persistMarketCap({ instrumentId: id, cap: res.data, currency: instrument.currency, provider: 'eastmoney', updatedAt: Date.now() });
      }
    } finally {
      marketCapRun = false;
    }
  })();
}

export async function buildHeatmap(poolKey: string, period: 'intraday' | '5d' | '1m'): Promise<{
  cells: HeatmapCell[];
  coverage: { requested: number; withData: number; note: string; noteZh: string };
}> {
  const pool = HEATMAP_POOLS.find((p) => p.key === poolKey) ?? HEATMAP_POOLS[0];
  // The intraday view is made of quotes the poller already keeps warm, so a
  // warm board paints from cache instantly. A COLD start has nothing cached
  // though, and `stale` answered the tablet's first heatmap request with a
  // silent zero-cell board (2026-12-22, ~10 s until the background poll
  // landed) — so an empty first paint waits briefly like the overview does.
  const snapshots = await getSnapshots(pool.ids, period === 'intraday' ? { mode: 'first-run', deadlineMs: 6_000 } : { mode: 'await' });

  const changes = new Map<string, number | null>();
  if (period !== 'intraday') {
    const range: BarRange = period === '5d' ? '5D' : '1M';
    await Promise.all(
      pool.ids.slice(0, 40).map(async (id) => {
        const { bars } = await getBars(id, range, '1d');
        if (!bars || bars.bars.length < 2) return;
        const first = bars.bars[0].close;
        const last = bars.bars[bars.bars.length - 1].close;
        if (first) changes.set(id, ((last - first) / first) * 100);
      }),
    );
  }

  const cells: HeatmapCell[] = [];
  let missingMarketCap = 0;
  for (const snap of snapshots) {
    const quote = snap.quote;
    if (!quote) continue;
    const change = period === 'intraday' ? quote.changePercent : changes.get(snap.instrument.id) ?? null;
    if (change === null || change === undefined) continue;
    // A cap from the quote, the instrument row, or the dedicated cap feed —
    // in that order, so a Tencent quote no longer costs the map its areas.
    const cap = quote.marketCap ?? snap.instrument.marketCap ?? storedMarketCap(snap.instrument.id) ?? null;
    if (cap === null) missingMarketCap += 1;
    cells.push({
      instrumentId: snap.instrument.id,
      name: snap.instrument.name,
      nameZh: snap.instrument.nameZh,
      market: snap.instrument.market,
      sector: snap.instrument.sector ?? 'Unclassified',
      changePercent: change,
      last: Number.isFinite(quote.last) ? quote.last : null,
      marketCap: cap,
      weight: cap ?? 1,
      weightSource: cap ? 'market-cap' : 'equal',
      quality: quote.quality,
    });
  }

  // Ask for the caps this pool is missing; the next look may size by them.
  if (missingMarketCap > 0) void enrichMarketCaps(cells.filter((c) => c.marketCap === null).map((c) => c.instrumentId));
  applyMarketCapWeights(cells);
  const partialMissing = missingMarketCap > 0 && missingMarketCap < cells.length;

  const note =
    cells.length === 0
      ? 'No provider answered for this pool yet; the board refills on the next poll.'
      : missingMarketCap > 0
        ? partialMissing
          ? `Fallback tiles: ${missingMarketCap} of ${cells.length} instruments lack market cap and are sized at the pool median. Coverage ${cells.length}/${pool.ids.length}.`
          : `Equal-area tiles: ${missingMarketCap} of ${cells.length} instruments lack market cap. Coverage ${cells.length}/${pool.ids.length}.`
        : cells.length < pool.ids.length
          ? `Pool covers ${cells.length} of ${pool.ids.length} listed instruments; the rest had no change data.`
          : `Curation note: this pool is a liquid large- and mid-cap sample, not the whole exchange.`;
  const noteZh =
    cells.length === 0
      ? '该板块暂无数据源应答；下一次轮询会自动补齐。'
      : missingMarketCap > 0
        ? partialMissing
          ? `回退拼块：${cells.length} 只中有 ${missingMarketCap} 只缺市值，按板块中位数着色。覆盖 ${cells.length}/${pool.ids.length}。`
          : `等面积拼块：${cells.length} 只中有 ${missingMarketCap} 只缺市值。覆盖 ${cells.length}/${pool.ids.length}。`
        : cells.length < pool.ids.length
          ? `板块收录 ${pool.ids.length} 只，本次有涨跌数据 ${cells.length} 只；其余暂无数据。`
          : `说明：此板块为大盘/中盘活跃样本，非交易所全部标的。`;

  return { cells, coverage: { requested: pool.ids.length, withData: cells.length, note, noteZh } };
}

/* --------------------------------------------------------------------------
 * Alerts
 * ----------------------------------------------------------------------- */

/**
 * Threshold crossing with arming and a cooldown.
 *
 * Arming means a price-above alert only re-arms once the price has come back
 * below the threshold, so a market that hovers on the line fires once, not
 * once per poll. The cooldown is a second, independent guard.
 */
export function evaluateAlert(alert: PriceAlert, snap: QuoteSnapshot, now = Date.now()): AlertEvaluation {
  const base = { alertId: alert.id, instrumentId: alert.instrumentId };
  if (!alert.enabled) return { ...base, fired: false, price: snap.quote?.last ?? null, detail: null, skippedReason: 'disabled' };
  const quote = snap.quote;
  if (!quote || !Number.isFinite(quote.last)) return { ...base, fired: false, price: null, detail: null, skippedReason: 'no-data' };

  if (quote.quality === 'stale' || quote.quality === 'unavailable') return { ...base, fired: false, price: quote.last, detail: null, skippedReason: 'no-data' };
  const price = quote.last;
  const crossed = crossesThreshold(alert, quote);
  const detail = describeCrossing(snap, alert, quote);
  if (detail === null) {
    // Conditions that need data we do not have must never fire silently.
    return { ...base, fired: false, price, detail: null, skippedReason: 'no-data' };
  }

  if (!crossed) {
    // Coming back through the level re-arms the alert.
    return { ...base, fired: false, price, detail: null, skippedReason: 'not-armed' };
  }
  if (!alert.armed) return { ...base, fired: false, price, detail, skippedReason: 'not-armed' };
  if (alert.lastTriggeredAt && now - alert.lastTriggeredAt < alert.cooldownMinutes * 60_000) {
    return { ...base, fired: false, price, detail, skippedReason: 'cooldown' };
  }
  return { ...base, fired: true, price, detail };
}

/** Pure threshold predicate — shared by the fire path and the re-arm path. */
export function crossesThreshold(alert: PriceAlert, quote: Quote): boolean {
  const c = alert.condition;
  switch (c.type) {
    case 'price-above':
      return Number.isFinite(quote.last) && quote.last >= c.threshold;
    case 'price-below':
      return Number.isFinite(quote.last) && quote.last <= c.threshold;
    case 'change-percent-above':
      return (quote.changePercent ?? -Infinity) >= c.threshold;
    case 'change-percent-below':
      return (quote.changePercent ?? Infinity) <= -Math.abs(c.threshold);
    default:
      return false;
  }
}

/** Human-readable trigger description, or null when the condition is unsupported. */
export function describeCrossing(snap: QuoteSnapshot, alert: PriceAlert, quote: Quote): string | null {
  const c = alert.condition;
  const symbol = snap.instrument.displaySymbol;
  switch (c.type) {
    case 'price-above':
      return `${symbol} ${fmtRaw(quote.last)} ≥ ${fmtRaw(c.threshold)}`;
    case 'price-below':
      return `${symbol} ${fmtRaw(quote.last)} ≤ ${fmtRaw(c.threshold)}`;
    case 'change-percent-above':
      return `${symbol} day change ${fmtRaw(quote.changePercent ?? 0)}% ≥ ${fmtRaw(c.threshold)}%`;
    case 'change-percent-below':
      return `${symbol} day change ${fmtRaw(quote.changePercent ?? 0)}% ≤ −${fmtRaw(Math.abs(c.threshold))}%`;
    case 'five-two-week-high':
    case 'five-two-week-low':
      return null;
  }
}

function fmtRaw(n: number): string {
  return Math.abs(n) >= 1000 ? n.toFixed(2) : n.toFixed(Math.abs(n) < 1 ? 4 : 2);
}

/* --------------------------------------------------------------------------
 * FX
 * ----------------------------------------------------------------------- */

export async function fx(): Promise<{ rate: FxRate | null; issue: string | null }> {
  const hit = peek<FxRate>('fx', 'USD');
  if (hit && hit.expiresAt > Date.now()) return { rate: hit.value, issue: null };
  if (hit) {
    void fetchFx();
    return { rate: hit.value, issue: null };
  }
  const persisted = restoreFx('USD');
  if (persisted) {
    put('fx', 'USD', persisted.value, 0, persisted.provider, persisted.storedAt);
    void fetchFx();
    return { rate: persisted.value, issue: null };
  }
  return fetchFx();
}

let fxFight: Promise<{ rate: FxRate | null; issue: string | null }> | null = null;

function fetchFx() {
  if (!fxFight) {
    fxFight = (async () => {
      const res = await callProvider('fx-open.er-api', 'getFxRates', () => getFxRates());
      if (res.ok) {
        put('fx', 'USD', res.data, TTL.fx, res.data.provider);
        persistFx(res.data);
        return { rate: res.data, issue: null };
      }
      return { rate: peek<FxRate>('fx', 'USD')?.value ?? null, issue: res.message };
    })().finally(() => {
      fxFight = null;
    });
  }
  return fxFight;
}

/* --------------------------------------------------------------------------
 * News
 * ----------------------------------------------------------------------- */

export async function getNews(instrumentId: string | null, limit = 24): Promise<{ items: NewsItem[]; issue: string | null }> {
  // The tablet asked /api/news?limit=5 and got 30 (2026-12-22): the cache-hit
  // path returned the whole stored pool and never consulted `limit` again.
  // Sanitise once up front, keep a pool wider than any single request in the
  // cache, and slice on EVERY return.
  const width = Number.isFinite(limit) && limit >= 1 ? Math.min(Math.trunc(limit), 48) : 24;
  const key = instrumentId ?? 'market';
  // The pool caches WITH its issue (device audit vc45): a rate-limited empty
  // answer used to be stored bare, and the second request read `issue: null`
  // off a four-line failure — the failure was silently laundered into a
  // confident nothing.
  type NewsPool = { items: NewsItem[]; issue: string | null };
  const hit = peek<NewsPool>('news', key);
  if (hit && hit.expiresAt > Date.now()) return { items: hit.value.items.slice(0, width), issue: hit.value.issue };

  const problems: string[] = [];
  let items: NewsItem[] = [];

  let matchedFromGlobal: number | null = null;
  if (!DEMO_MODE) {
    // 1. global streams FIRST (vc47): they answer even while the per-symbol
    // endpoints are throttled, and double as the mention-matching fallback —
    // on the tablet the home IP took search-api-web's 429 AND the old code's
    // provider-wide throttle, so the wire reported rate-limited next to a
    // perfectly healthy global /api/news.
    const wire = publicFeedsEnabled() ? await callProvider('eastmoney', 'getMarketWire', () => getMarketWire(30)) : err<NewsItem[]>('unsupported', 'Wire requires data rights confirmation');
    if (wire.ok) items = items.concat(wire.data);
    else problems.push(`wire: ${wire.reason}`);
    const policy = await callProvider('calendar', 'getPolicyNews', () => getPolicyNews());
    if (policy.ok) items = items.concat(policy.data);
    else problems.push(`policy: ${policy.reason}`);

    // 2. per-symbol headlines — Eastmoney search, then Yahoo on a tight budget.
    if (instrumentId && publicFeedsEnabled()) {
      const instrument = resolveInstrument(instrumentId);
      if (instrument) {
        const symbolItems: NewsItem[] = [];
        const em = await withDeadline(callProvider('eastmoney', 'getSymbolNews', () => getSymbolNews(instrument, 12)), 4_500, err<NewsItem[]>('network', 'Symbol news timed out.'));
        if (em.value.ok) symbolItems.push(...em.value.data);
        else problems.push(`symbol feed: ${em.value.reason}`);
        if (!symbolItems.length) {
          const ys = await withDeadline(callProvider('yahoo', 'getNews', () => yahoo.getNews!(instrument, 10)), 1_200, err<NewsItem[]>('network', 'timed out'));
          if (ys.value.ok) symbolItems.push(...ys.value.data);
          else problems.push(`yahoo wire: ${ys.value.reason}`);
        }
        if (!symbolItems.length) {
          // 3. honest degradation (vc47): no dedicated feed answered — match the
          // REAL global streams (Eastmoney wire, Sina rolls, policy) by the
          // company's name core or code. Nothing is invented: only stories
          // whose title/summary genuinely mention the company survive, tagged
          // and reported with their true publisher.
          const roll = await callProvider('sina', 'getSinaRolls', () => getSinaRolls(40));
          if (!roll.ok) problems.push(`sina roll: ${roll.reason}`);
          const suffixes = ['汽车', '集团', '控股', '股份', '公司', '银行', '国际', '技术', '电子', '能源', '半导体', '精密', '通信', '工业', '中国'];
          const names = new Set<string>();
          for (const raw of [instrument.nameZh, instrument.name]) {
            const v = (raw ?? '').trim();
            if (v.length >= 2) names.add(v);
            let core = v;
            for (const suf of suffixes) if (core.length - suf.length >= 2 && core.endsWith(suf)) core = core.slice(0, -suf.length);
            if (core.length >= 2) names.add(core);
          }
          const pool = [...(wire.ok ? wire.data : []), ...(roll.ok ? roll.data : []), ...(policy.ok ? policy.data : [])];
          const matched = pool.filter((n) => mentionsInstrument(n, [...names], instrument.displaySymbol));
          if (matched.length) {
            symbolItems.push(...matched.map((n) => ({ ...n, symbols: [...n.symbols, instrument.displaySymbol] })));
            matchedFromGlobal = matched.length;
          }
        }
        items = symbolItems.concat(items);
      }
    }
  } else {
    return { items: [], issue: 'unsupported-in-demo' };
  }

  const seen = new Set<string>();
  const deduped = items
    .filter((n) => {
      const k = normalizeKey(n.title).slice(0, 60);
      // A story without a deep link stays: the UI expands its dispatch instead
      // of linking somewhere dishonest. Only a non-http(s) URL is erased.
      if (!k || seen.has(k) || !Number.isFinite(n.publishedAt)) return false;
      if (instrumentId) { const symbol = resolveInstrument(instrumentId)?.displaySymbol; if (!symbol || !n.symbols.some((s) => s.toLowerCase() === symbol.toLowerCase() || s === instrumentId)) return false; }
      seen.add(k);
      return true;
    })
    .map((n) => ({ ...n, url: typeof n.url === 'string' && /^https?:\/\//i.test(n.url) ? n.url : null }))
    .sort((a, b) => b.publishedAt - a.publishedAt);

  const pool = deduped.slice(0, Math.max(width, 30));
  const degradeNote = matchedFromGlobal !== null && pool.length
    ? `dedicated symbol feed busy — ${matchedFromGlobal} item${matchedFromGlobal === 1 ? '' : 's'} matched from global streams by company name`
    : null;
  const poolIssue = pool.length === 0 ? problems.join('; ') || 'empty' : [degradeNote, problems.length ? problems.join('; ') : null].filter(Boolean).join('; ') || null;
  // Failures re-ask quickly (15 s) but re-report HONESTLY; empty failures are
  // never persisted — a disk-written nothing survives restarts and launders
  // the issue all over again.
  put('news', key, { items: pool, issue: poolIssue }, pool.length ? TTL.news : 15_000, 'mixed');
  if (pool.length) persistNews(key, pool);
  return { items: pool.slice(0, width), issue: poolIssue };
}

/* --------------------------------------------------------------------------
 * Diagnostics
 * ----------------------------------------------------------------------- */

export function diagnostics() {
  return {
    cache: cacheStats(),
    providers: providerHealth(),
    universe: { size: UNIVERSE.length, featured: FEATURED_IDS.length, heatmapPools: HEATMAP_POOLS.map((p) => ({ key: p.key, size: p.ids.length })) },
    demoMode: DEMO_MODE,
    currencyOf: (id: string) => resolveInstrument(id)?.currency ?? null,
  };
}

export function normalizeCurrencyPublic(raw: string | undefined, market: MarketCode) {
  return normalizeCurrency(raw, currencyForMarket(market));
}
