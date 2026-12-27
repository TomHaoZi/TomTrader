'use client';
import './trade.css';
import { Picker } from '@/app/(app)/watchlist/page';
import { Block,Page } from '@/components/Page';
import { ChangeText,PriceText,QualityBadge,displayName } from '@/components/quote';
import { Button,ConfirmDialog,ErrorState,Segmented,SelectInput,Skeleton,Spinner } from '@/components/ui';
import { api } from '@/lib/api';
import { resolveInstrument as resolveLocalInstrument } from '@/lib/clientInstruments';
import { cn } from '@/lib/cn';
import { formatPrice } from '@/lib/format';
import { useShortcutModifier } from '@/lib/hooks';
import { qualityLabel,type StringKey } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n-context';
import { useInterest } from '@/lib/useInterest';
import type { CurrencyCode,Instrument } from '@/server/types';
import type { PaperOrder,PaperPosition,PaperSummary } from '@/shared/api';
import { useLive } from '@/stores/live';
import { useCallback,useEffect,useMemo,useRef,useState,Suspense } from 'react';
import type { FormEvent } from 'react';
import { useSearchParams } from 'next/navigation';
import { ArrowLeftRight,RotateCcw,Search,Wallet } from 'lucide-react';

/**
 * Tom Account — paper trading.
 *
 * The screen is laid out like the Tiger Trade "Trade" tab: account summary on
 * top, an order ticket on the right, positions and orders below. Every number
 * comes from the server-side paper engine: simulated cash, fills at the last
 * real quote, explicit FX conversion for the display currency. The account is
 * always labelled as simulated.
 */

const CURRENCIES: CurrencyCode[] = ['USD', 'CNY', 'HKD', 'JPY', 'EUR', 'GBP', 'KRW', 'TWD', 'INR', 'AUD', 'BRL'];

const ERROR_KEYS: Record<string, StringKey> = {
  'account-reset': 'trade.changed',
  'no-quote': 'trade.error.no-quote',
  'insufficient-cash': 'trade.error.insufficient-cash',
  'insufficient-position': 'trade.error.insufficient-position',
  'unknown-instrument': 'trade.error.unknown-instrument',
  'bad-quantity': 'trade.error.bad-quantity',
  'bad-limit': 'trade.error.bad-limit',
};

const moneyFormatters = new Map<string, Intl.NumberFormat>();
const plainFormatter = new Intl.NumberFormat('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 10 });

function money(value: number | null | undefined, currency: string, locale: 'en' | 'zh', digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  try {
    const key = `${locale}|${currency}|${digits}`;
    let formatter = moneyFormatters.get(key);
    if (!formatter) {
      formatter = new Intl.NumberFormat(locale === 'zh' ? 'zh-CN' : 'en-US', { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits });
      moneyFormatters.set(key, formatter);
    }
    return formatter.format(value);
  } catch {
    return `${value.toFixed(digits)} ${currency}`;
  }
}

function plain(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return plainFormatter.format(Number(value.toFixed(digits)));
}

/** Floor a quantity to 8 decimals so a "Max" order never exceeds the balance. */
function trimQty(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '';
  const floored = Math.floor(value * 100_000_000) / 100_000_000;
  return floored > 0 ? String(Number(floored.toFixed(8))) : '';
}

// randomUUID is absent on non-secure LAN origins (for example a tablet).
function newRequestId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
}

// Remove only floating-point subtraction noise. Never truncate a user's
// fractional position to the precision used by the percentage shortcuts.
function fullSize(value: number): string {
  const rounded = Number(value.toPrecision(15));
  return String(Math.abs(rounded - value) <= value * Number.EPSILON ? rounded : value);
}

function signedText(value: number | null | undefined, currency: string, locale: 'en' | 'zh'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = money(Math.abs(value), currency, locale);
  return value > 0 ? `+${abs}` : value < 0 ? `−${abs}` : abs;
}

export default function TradePage() {
  return (
    <Suspense fallback={<div className="flex items-center justify-center py-20"><Spinner /></div>}>
      <TradeRoute />
    </Suspense>
  );
}

function TradeRoute() {
  const search = useSearchParams();
  return <TradeScreen key={search.toString()} />;
}

function TradeScreen() {
  const { t, locale, zoneOf } = useI18n();
  // "Enter submits" describes a key a tablet does not have; shown only where
  // a keyboard exists (a coarse pointer answers null).
  const shortcut = useShortcutModifier();
  const search = useSearchParams();
  const [baseCurrency, setBaseCurrency] = useState<CurrencyCode>('USD');
  const [summary, setSummary] = useState<PaperSummary | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(search.get('symbol'));
  const [side, setSide] = useState<'buy' | 'sell'>(search.get('side') === 'sell' ? 'sell' : 'buy');
  const [orderType, setOrderType] = useState<'market' | 'limit'>('market');
  const [quantity, setQuantity] = useState('');
  const [limitPrice, setLimitPrice] = useState('');
  const [action, setAction] = useState<'place' | 'reset' | 'cancel' | null>(null);
  const busy = action !== null;
  const [retry, setRetry] = useState<{ requestId: string; resetAt: number | null } | null>(null);
  const [noticeAt, setNoticeAt] = useState<'place' | 'cancel' | 'reset'>('place');
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error' | 'info'; text: string } | null>(null);
  const clearDraftFeedback = () => { setRetry(null); setFeedback(null); };
  const [pickerOpen, setPickerOpen] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [fetched, setFetched] = useState<Record<string, Instrument>>({});
  const liveSnap = useLive((s) => (selectedId ? s.snapshots[selectedId] : undefined));
  const liveInstrument = liveSnap?.instrument;
  const busyRef = useRef(false);
  const reloadSeq = useRef(0);
  const formRef = useRef<HTMLFormElement | null>(null);
  const quantityRef = useRef<HTMLInputElement | null>(null);

  const reload = useCallback(async (currency: CurrencyCode = baseCurrency) => {
    if (busyRef.current) return;
    const seq = ++reloadSeq.current;
    const res = await api.paper.get(currency);
    if (seq !== reloadSeq.current) return;
    if (res.data?.summary) {
      setSummary(res.data.summary);
      setLoadError(null);
    } else {
      setLoadError(res.error ?? 'Unable to load Tom Account');
    }
    setLoading(false);
  }, [baseCurrency]);

  const invalidate = useCallback(() => { reloadSeq.current++; }, []);
  useEffect(() => {
    const refresh = () => { if (!document.hidden) void reload(); };
    const timer = setTimeout(refresh, 0);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearTimeout(timer);
      invalidate();
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [reload, invalidate]);

  const positionIds = useMemo(() => summary?.positions.map((p) => p.instrumentId) ?? [], [summary]);
  useInterest(positionIds);
  useInterest(selectedId ? [selectedId] : []);
  const openOrderIds = useMemo(() => summary?.openOrders.map((o) => o.instrumentId) ?? [], [summary]);
  useInterest(openOrderIds);

  // Refresh marks/P&L while the page is open, but only when a quote we
  // actually hold or have a working order on changes, and at most a few times
  // a second so the live stream never floods the account endpoint.
  const trackedKey = useMemo(() => {
    const ids = new Set<string>([...positionIds, ...openOrderIds]);
    return [...ids].sort().join(',');
  }, [positionIds, openOrderIds]);
  useEffect(() => {
    if (!trackedKey) return;
    const ids = trackedKey.split(',');
    const signature = () => {
      const snaps = useLive.getState().snapshots;
      return ids
        .map((id) => {
          const q = snaps[id]?.quote;
          return q ? `${id}:${q.last}:${q.receivedAt}` : id;
        })
        .join('|');
    };
    let last = signature();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = () => {
      const next = signature();
      if (next === last) return;
      last = next;
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void reload();
      }, 400);
    };
    const unsubscribe = useLive.subscribe(check);
    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, [trackedKey, reload]);

  // Resolve the selected symbol into an Instrument: live store first, then the
  // curated local universe, then a one-off quotes lookup for dynamic symbols.
  const localInstrument = useMemo(() => (selectedId ? resolveLocalInstrument(selectedId) : null), [selectedId]);
  const instrument: Instrument | null = selectedId ? liveInstrument ?? fetched[selectedId] ?? localInstrument : null;
  useEffect(() => {
    if (!selectedId || liveInstrument || fetched[selectedId] || localInstrument) return;
    let cancelled = false;
    void api.quotes([selectedId]).then((res) => {
      const inst = res.data?.snapshots?.[0]?.instrument ?? null;
      if (!cancelled && inst) setFetched((prev) => ({ ...prev, [selectedId]: inst }));
    });
    return () => { cancelled = true; };
  }, [selectedId, liveInstrument, fetched, localInstrument]);
  const quote = liveSnap?.quote ?? null;
  const last = quote && quote.quality !== 'stale' && quote.quality !== 'unavailable' && Number.isFinite(quote.last) && quote.last > 0 ? quote.last : null;
  const currency = instrument?.currency ?? 'USD';
  const cashRow = summary?.cash.find((c) => c.currency === currency);
  const heldQty = summary?.positions.find((p) => p.instrumentId === selectedId)?.quantity ?? 0;
  const reservedSellQty = useMemo(
    () => (summary?.openOrders ?? []).filter((o) => o.instrumentId === selectedId && o.side === 'sell').reduce((sum, o) => sum + o.quantity, 0),
    [summary, selectedId],
  );
  const sellableQty = Math.max(0, heldQty - reservedSellQty);

  const qtyNum = Number(quantity);
  const limitNum = Number(limitPrice);
  const effectivePrice = orderType === 'market' ? last : Number.isFinite(limitNum) && limitNum > 0 ? limitNum : null;
  const estimate = Number.isFinite(qtyNum) && qtyNum > 0 && effectivePrice !== null ? qtyNum * effectivePrice : null;

  // Largest quantity the wallet/holdings can cover right now. Uses the limit
  // price for limit orders, otherwise the live last price.
  const sizingPrice = effectivePrice;
  const maxQty = side === 'buy'
    ? cashRow && sizingPrice !== null && sizingPrice > 0 ? cashRow.available / sizingPrice : 0
    : sellableQty;
  const delta = side === 'buy' ? (cashRow?.available ?? 0) - (estimate ?? 0) : sellableQty - qtyNum;
  const remaining = Math.abs(delta) < 1e-9 ? 0 : delta;
  const over = !!instrument && qtyNum > 0 && remaining < -1e-9;
  const updatingCurrency = summary !== null && summary.baseCurrency !== baseCurrency;
  const locked = busy || updatingCurrency;

  const focusTicket = useCallback(() => {
    requestAnimationFrame(() => {
      formRef.current?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' });
      quantityRef.current?.focus({ preventScroll: true });
    });
  }, []);

  const pickInstrument = useCallback((id: string) => {
    setSelectedId(id);
    setQuantity('');
    setRetry(null);
    setFeedback(null);
    const snap = useLive.getState().snapshots[id];
    const lastPrice = snap?.quote?.quality === 'stale' ? null : snap?.quote?.last;
    setLimitPrice(orderType === 'limit' && lastPrice && Number.isFinite(lastPrice) ? String(lastPrice) : '');
  }, [orderType]);

  const pickFromPosition = useCallback((id: string) => {
    setSide('sell');
    pickInstrument(id);
    focusTicket();
  }, [pickInstrument, focusTicket]);

  function changeSide(next: 'buy' | 'sell') {
    if (side === next) return;
    setSide(next);
    setQuantity('');
    clearDraftFeedback();
  }

  function changeOrderType(next: 'market' | 'limit') {
    if (next === orderType) return;
    setOrderType(next);
    clearDraftFeedback();
    setLimitPrice(next === 'limit' && last !== null ? String(last) : '');
  }

  // A transport failure is not a rejection. Retry only on user action, with
  // the original key and account generation, never by issuing a new order.
  async function mutate(op: 'place' | 'reset' | 'cancel', body: Record<string, unknown> = {}) {
    if (busyRef.current || locked || !summary) return;
    busyRef.current = true;
    reloadSeq.current++;
    setNoticeAt(op);
    setAction(op);
    setFeedback(null);
    try {
      const identity = op === 'place' ? retry ?? { requestId: newRequestId(), resetAt: summary.account.resetAt } : null;
      const { data } = await api.paper.post({ op, ...body, ...identity, currency: baseCurrency });
      if (data?.summary) {
        setSummary(data.summary);
        setLoadError(null);
      }
      if (!data || typeof data.ok !== 'boolean' || (op === 'place' && data.ok && !data.order)) {
        if (identity) setRetry(identity);
        setFeedback({ tone: 'error', text: t(op === 'place' ? 'trade.pending' : op === 'cancel' ? 'trade.cancelFailed' : 'trade.resetFailed') });
        return;
      }
      if (identity) setRetry(null);
      if (!data.ok) {
        const code = data.code ?? 'generic';
        const key = ERROR_KEYS[code];
        if (code === 'account-reset') setQuantity('');
        setFeedback({ tone: 'error', text: op === 'reset' ? t('trade.resetFailed') : op === 'cancel' ? t(code === 'not-open' || code === 'not-found' ? 'trade.notOpen' : 'trade.cancelFailed') : key ? t(key) : t('trade.error.generic', { code }) });
        return;
      }
      if (op === 'reset') {
        setRetry(null);
        setQuantity('');
        setLimitPrice('');
        setOrderType('market');
        setFeedback({ tone: 'info', text: t('trade.resetDone') });
      } else if (op === 'cancel') {
        setFeedback({ tone: 'info', text: t('trade.cancelled') });
      } else if (data.order && instrument) {
        const order = data.summary?.orders.find(o => o.id === data.order?.id) ?? data.order;
        setQuantity('');
        if (order.status === 'filled' && order.fillPrice !== null) {
          const price = formatPrice(order.fillPrice, instrument, locale)?.text ?? String(order.fillPrice);
          setFeedback({ tone: 'ok', text: t('trade.orderFilled', { qty: plain(order.quantity, 10), symbol: instrument.displaySymbol, price }) });
        } else {
          setFeedback({ tone: 'info', text: t(order.status === 'cancelled' ? 'trade.cancelled' : 'trade.orderResting') });
        }
        requestAnimationFrame(() => quantityRef.current?.focus({ preventScroll: true }));
      }
    } finally {
      busyRef.current = false;
      setAction(null);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busyRef.current || locked) return;
    setNoticeAt('place');
    if (!selectedId || !instrument) { setFeedback({ tone: 'error', text: t('trade.needSymbol') }); return; }
    if (!Number.isFinite(qtyNum) || qtyNum <= 0) { setFeedback({ tone: 'error', text: t('trade.needQuantity') }); return; }
    if (qtyNum <= 1e-9 || qtyNum > 1e9) { setFeedback({ tone: 'error', text: t('trade.error.bad-quantity') }); return; }
    if (orderType === 'limit' && (!Number.isFinite(limitNum) || limitNum <= 0)) { setFeedback({ tone: 'error', text: t('trade.needLimit') }); return; }
    void mutate('place', { instrumentId: selectedId, side, type: orderType, quantity: qtyNum, limitPrice: orderType === 'limit' ? limitNum : null });
  }

  const zone = zoneOf();
  const timeFormatter = useMemo(() => new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-GB', { timeZone: zone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }), [locale, zone]);
  const fmtTime = useCallback((ms: number) => timeFormatter.format(ms), [timeFormatter]);

  const notice = feedback && (
    <p data-testid="paper-feedback" role="status" className={cn(
      'rounded-[var(--t-radius-sm)] px-3 py-2 text-xs font-medium',
      noticeAt === 'place' && 'mx-4 mb-3',
      feedback.tone === 'ok' && 'bg-[var(--tt-green-soft)] text-[var(--tt-green-strong)]',
      feedback.tone === 'error' && 'bg-[var(--tt-red-soft)] text-[var(--tt-red-strong)]',
      feedback.tone === 'info' && 'bg-accent-soft text-ink',
    )}>{feedback.text}</p>
  );

  return (
    <Page
      wide
      title={t('trade.title')}
      subtitle={
        <span className="flex flex-wrap items-center gap-2">
          <span>{t('trade.note')}</span>
        </span>
      }
      actions={
        <>
          <SelectInput
            ariaLabel={t('trade.baseCurrency')}
            disabled={busy}
            value={baseCurrency}
            onChange={(v) => setBaseCurrency(v)}
            options={CURRENCIES.map((c) => ({ value: c, label: c }))}
            className="h-[30px] text-[12px]"
          />
          <Button size="sm" variant="default" onClick={() => setConfirmReset(true)} disabled={locked || !summary} data-testid="paper-reset">
            <RotateCcw size={12} /> {t('trade.reset')}
          </Button>
        </>
      }
    >
      <div data-testid="trade-page" className="flex flex-col gap-4">
        {noticeAt === 'reset' && notice}
        {loadError && !summary ? <ErrorState title={t('common.error')} body={loadError} onRetry={() => void reload(baseCurrency)} /> : null}
        {loading && !summary ? <Skeleton rows={6} /> : null}
        {updatingCurrency && !loadError && <span role="status" className="text-xs text-ink-muted">{t('common.loading')}</span>}
        {loadError && summary ? <div role="alert" className="flex items-center gap-3 text-sm text-ink-secondary">{t('trade.refreshFailed')} <Button size="sm" onClick={() => void reload()}>{t('common.retry')}</Button></div> : null}
        {summary ? (
          <div className="trade-desk">
            <AccountCard summary={summary} t={t} locale={locale} fmtTime={fmtTime} />
            <div className="trade-ticket min-w-0">
              <Block title={t('trade.ticket')} right={instrument ? <QualityBadge snapshot={liveSnap} /> : null}>
                <form ref={formRef} data-testid="paper-ticket" onSubmit={submit} aria-busy={busy} noValidate>
                  <fieldset disabled={locked} className="flex min-w-0 flex-col gap-3 px-4 pb-4">
                  {/* Symbol */}
                  {instrument ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--t-radius-sm)] bg-surface-alt px-3 py-2.5">
                      <div className="min-w-0">
                        <p className="truncate text-[13.5px] font-bold text-ink">{displayName(instrument, locale)}</p>
                        <p className="num text-[11px] text-ink-muted">{instrument.displaySymbol} · {instrument.exchange} · {instrument.currency}</p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <div className="text-right">
                          <PriceText snapshot={liveSnap ?? null} size="sm" />
                          <div className="mt-0.5"><ChangeText snapshot={liveSnap ?? null} variant="pill" size="xs" /></div>
                        </div>
                        <button type="button" data-testid="paper-change" onClick={() => setPickerOpen(true)} className="rounded-[var(--t-radius-sm)] border border-line bg-surface px-2 py-1 text-[11px] font-semibold text-ink-secondary hover:border-line-strong hover:text-ink">
                          {t('trade.change')}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      data-testid="paper-pick-symbol"
                      onClick={() => setPickerOpen(true)}
                      className="flex h-[52px] items-center justify-center gap-2 rounded-[var(--t-radius-sm)] border border-dashed border-line-strong bg-surface-alt text-[13px] font-semibold text-ink-secondary hover:border-accent hover:text-accent"
                    >
                      <Search size={14} /> {t('trade.pickSymbol')}
                    </button>
                  )}

                  {/* Side */}
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      data-testid="paper-buy"
                      aria-pressed={side === 'buy'}
                      onClick={() => changeSide('buy')}
                      className={cn(
                        'h-[36px] rounded-[var(--t-radius-sm)] text-[13px] font-bold transition-colors',
                        side === 'buy' ? 'bg-[var(--t-up)] text-white' : 'bg-surface-inset text-ink-muted hover:text-ink',
                      )}
                    >
                      {t('trade.buy')}
                    </button>
                    <button
                      type="button"
                      data-testid="paper-sell"
                      aria-pressed={side === 'sell'}
                      onClick={() => changeSide('sell')}
                      className={cn(
                        'h-[36px] rounded-[var(--t-radius-sm)] text-[13px] font-bold transition-colors',
                        side === 'sell' ? 'bg-[var(--t-down)] text-white' : 'bg-surface-inset text-ink-muted hover:text-ink',
                      )}
                    >
                      {t('trade.sell')}
                    </button>
                  </div>

                  {/* Type */}
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11.5px] font-medium text-ink-muted">{t('trade.type')}</span>
                    <Segmented
                      size="sm"
                      ariaLabel={t('trade.type')}
                      disabled={locked}
                      value={orderType}
                      onChange={(v) => changeOrderType(v)}
                      options={[
                        { value: 'market', label: t('trade.market') },
                        { value: 'limit', label: t('trade.limit') },
                      ]}
                    />
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="paper-quantity" className="text-[12px] font-medium text-ink-secondary">{t('trade.quantity')}</label>
                    <input
                      id="paper-quantity"
                      ref={quantityRef}
                      data-testid="paper-quantity"
                      aria-label={t('trade.quantity')}
                      type="number"
                      inputMode="decimal"
                      min="0"
                      step="any"
                      value={quantity}
                      onChange={(e) => { setQuantity(e.target.value); clearDraftFeedback(); }}
                      placeholder="0"
                      className="num h-[38px] rounded-[var(--t-radius-sm)] border border-line bg-surface px-3 text-[15px] font-semibold text-ink outline-none focus:border-accent focus:ring-1 focus:ring-accent/40"
                    />
                    <div className="grid grid-cols-4 gap-1.5" role="group" aria-label={t('trade.quantity')}>
                      {[25, 50, 75, 100].map(pct => {
                        const size = Math.min(1e9, maxQty * (pct / 100));
                        const value = side === 'sell' && pct === 100 && size > 1e-9 ? fullSize(size) : trimQty(size);
                        return <button key={pct} type="button" data-testid={`paper-qty-${pct === 100 ? 'max' : pct}`}
                          disabled={!value} title={value || undefined}
                          onClick={() => { setQuantity(value); clearDraftFeedback(); }}
                          className="num min-h-8 rounded-md border border-line text-xs font-semibold text-ink-secondary hover:border-accent hover:bg-accent-soft disabled:opacity-45">
                          {pct === 100 ? t('trade.maxQty') : `${pct}%`}
                        </button>;
                      })}
                    </div>
                  </div>

                  {orderType === 'limit' ? (
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between">
                        <label htmlFor="paper-limit-price" className="text-[12px] font-medium text-ink-secondary">{t('trade.limitPrice')} ({currency})</label>
                        {last !== null && <button type="button" className="min-h-7 text-xs font-semibold text-ink-secondary underline decoration-accent underline-offset-4" onClick={() => { setLimitPrice(String(last)); clearDraftFeedback(); }}>{t('trade.latest')}</button>}
                      </div>
                      <input
                        id="paper-limit-price"
                        data-testid="paper-limit-price"
                        type="number"
                        inputMode="decimal"
                        min="0"
                        step="any"
                        value={limitPrice}
                        onChange={(e) => { setLimitPrice(e.target.value); clearDraftFeedback(); }}
                        placeholder={last !== null ? String(last) : '0'}
                        className="num h-[38px] rounded-[var(--t-radius-sm)] border border-line bg-surface px-3 text-[15px] font-semibold text-ink outline-none focus:border-accent focus:ring-1 focus:ring-accent/40"
                      />
                    </div>
                  ) : null}
                  {instrument && last === null && <p className="text-xs text-ink-secondary">{t('trade.quoteHint')}</p>}
                  <dl className="flex flex-col gap-1.5 rounded-[var(--t-radius-sm)] bg-surface-alt px-3 py-2.5 text-[11.5px]">
                    <div className="flex justify-between gap-2">
                      <dt className="text-ink-muted">{t('trade.estimated')}</dt>
                      <dd className="num font-semibold text-ink">{estimate !== null ? money(estimate, currency, locale) : '—'}</dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-ink-muted">{t('trade.availableCash', { currency })}</dt>
                      <dd className="num font-semibold text-ink">{cashRow ? money(cashRow.available, currency, locale) : '—'}</dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-ink-muted">{t('trade.held')}</dt>
                      <dd className="num font-semibold text-ink">{instrument ? `${plain(heldQty, 10)} ${instrument.displaySymbol}` : '—'}</dd>
                    </div>
                    {side === 'sell' || reservedSellQty > 0 ? (
                      <div className="flex justify-between gap-2">
                        <dt className="text-ink-muted">{t('trade.sellable')}</dt>
                        <dd className="num font-semibold text-ink">{instrument ? `${plain(sellableQty, 10)} ${instrument.displaySymbol}` : plain(sellableQty, 10)}</dd>
                      </div>
                    ) : null}
                    {estimate !== null && instrument && <div className="flex justify-between gap-2 border-t border-line pt-2">
                      <dt className="text-ink-secondary">{t(side === 'buy' ? 'trade.afterBuy' : 'trade.afterSell')}</dt>
                      <dd className={cn('num font-semibold', over ? 'text-[var(--tt-red-strong)]' : 'text-ink')}>{side === 'buy' ? money(remaining, currency, locale) : plain(remaining, 10)}</dd>
                    </div>}
                  </dl>
                  {over && <p className="text-xs text-[var(--tt-red-strong)]" role="status">{t(side === 'buy' ? 'trade.error.insufficient-cash' : 'trade.error.insufficient-position')}</p>}
                  <button
                    type="submit"
                    data-testid="paper-submit"
                    disabled={locked}
                    title={shortcut ? t('trade.enterHint') : undefined}
                    className={cn(
                      'inline-flex h-[42px] items-center justify-center gap-2 rounded-[var(--t-radius-sm)] text-[14px] font-bold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50',
                      side === 'buy' ? 'bg-[var(--t-up)]' : 'bg-[var(--t-down)]',
                    )}
                  >
                    <ArrowLeftRight size={15} />
                    {action === 'place' ? t('trade.submitting') : action ? t('trade.working') : retry ? t('trade.retryOrder') : side === 'buy' ? t('trade.submitBuy', { symbol: instrument?.displaySymbol ?? '' }) : t('trade.submitSell', { symbol: instrument?.displaySymbol ?? '' })}
                  </button>

                  </fieldset>
                  {noticeAt === 'place' && notice}
                  {shortcut && <p className="px-4 pb-3 text-right text-[11px] text-ink-muted">{t('trade.enterHint')} ↵</p>}
                </form>
              </Block>
            </div>
            <div className="trade-ledger flex min-w-0 flex-col gap-3">
              <PositionsBlock summary={summary} t={t} locale={locale} busy={locked} onPick={pickFromPosition} />
              {noticeAt === 'cancel' && notice}
              <OpenOrdersBlock summary={summary} t={t} locale={locale} busy={locked} onCancel={(id) => void mutate('cancel', { id })} />
              <OrdersBlock summary={summary} t={t} locale={locale} fmtTime={fmtTime} />
            </div>
            <div className="trade-wallets flex min-w-0 flex-col gap-3">
              <WalletsBlock summary={summary} t={t} locale={locale} />
              <Block title={t('trade.rulesTitle')}>
                <ul className="flex flex-col gap-1.5 px-4 pb-4 text-[11.5px] leading-relaxed text-ink-muted">
                  <li>{t('trade.rule1')}</li>
                  <li>{t('trade.rule2')}</li>
                  <li>{t('trade.rule3')}</li>
                </ul>
              </Block>
            </div>
          </div>
        ) : null}
      </div>

      <Picker
        title={t('trade.pickSymbol')}
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onPick={(id) => {
          pickInstrument(id);
          setPickerOpen(false);
          focusTicket();
        }}
      />

      <ConfirmDialog
        open={confirmReset}
        title={t('trade.reset')}
        body={t('trade.resetConfirm')}
        confirmLabel={t('trade.reset')}
        cancelLabel={t('common.cancel')}
        onClose={() => setConfirmReset(false)}
        onConfirm={() => {
          setConfirmReset(false);
          void mutate('reset');
        }}
      />
    </Page>
  );
}

type T = (k: StringKey, vars?: Record<string, string | number>) => string;

function AccountCard({ summary, t, locale, fmtTime }: { summary: PaperSummary; t: T; locale: 'en' | 'zh'; fmtTime: (ms: number) => string }) {
  const totals = summary.totals;
  const base = summary.baseCurrency;
  const up = (v: number | null) => (v === null || v === 0 ? 'text-ink' : v > 0 ? 'text-[var(--t-up)]' : 'text-[var(--t-down)]');
  return (
    <section className="trade-account tt-card overflow-hidden">
      <div className="trade-valuation px-4 py-4 md:px-5">
        <div className="min-w-0">
          <p className="flex items-center gap-2 text-[11.5px] font-semibold text-ink-muted">
            <Wallet size={13} className="text-accent" />
            {t('trade.account')}
            <span className="rounded-full bg-accent-soft px-2 py-[1px] text-[10px] font-bold uppercase tracking-[0.04em] text-accent">{t('trade.simulated')}</span>
          </p>
          <p data-testid="paper-equity" className="num mt-1.5 text-[32px] font-bold leading-none tracking-[-0.02em] text-ink">
            {totals.equityBase !== null ? money(totals.equityBase, base, locale) : '—'}
          </p>
          <p className="mt-1.5 text-[11px] text-ink-muted">
            {t(totals.missingFx.length ? 'trade.partial' : 'trade.equity')} · {t('trade.inCurrency', { currency: base })}
            {summary.fx ? ` · ${t('trade.fxNote', { source: summary.fx.source, time: fmtTime(summary.fx.at), tier: summary.fx.tier })}` : ''}
          </p>
        </div>
        <div data-testid="account-metrics" className="trade-metrics">
          <Metric label={t('trade.cash')} value={totals.cashBase !== null ? money(totals.cashBase, base, locale) : '—'} />
          <Metric label={t('trade.positionsValue')} value={totals.positionsBase !== null ? money(totals.positionsBase, base, locale) : '—'} />
          <Metric label={t('trade.unrealized')} value={signedText(totals.unrealizedPnlBase, base, locale)} valueClass={up(totals.unrealizedPnlBase)} />
          <Metric label={t('trade.realized')} value={signedText(totals.realizedPnlBase, base, locale)} valueClass={up(totals.realizedPnlBase)} />
        </div>
      </div>
      {!summary.fx ? (
        <p className="border-t border-line bg-surface-alt px-4 py-2 text-[11px] text-[var(--t-warn)]">{t('trade.fxUnavailable')}</p>
      ) : null}
      {totals.missingFx.length ? (
        <p className="border-t border-line bg-surface-alt px-4 py-2 text-[11px] text-[var(--t-warn)]">{t('trade.fxMissing', { currencies: totals.missingFx.join(', ') })}</p>
      ) : null}
      {totals.equityBase === null && <p className="border-t border-line bg-warn-soft px-4 py-2 text-xs text-ink-secondary">{t('trade.missingMarks')}</p>}
    </section>
  );
}

function Metric({ label, value, valueClass }: { label: string; value: string; valueClass?: string }) {
  return (
    <div>
      <p className="text-[10.5px] font-medium uppercase tracking-[0.05em] text-ink-faint">{label}</p>
      <p className={cn('num mt-0.5 text-[15px] font-bold', valueClass ?? 'text-ink')}>{value}</p>
    </div>
  );
}

function PositionsBlock({ summary, t, locale, busy, onPick }: { busy: boolean; summary: PaperSummary; t: T; locale: 'en' | 'zh'; onPick: (id: string) => void }) {
  return (
    <Block title={`${t('trade.positions')} · ${summary.positions.length}`}>
      {summary.positions.length === 0 ? (
        <p className="px-4 pb-4 text-[12px] text-ink-muted">{t('trade.noPositions')}</p>
      ) : (
        <div className="overflow-x-auto">
          <table data-testid="paper-positions" className="trade-table w-full border-collapse text-[12.5px]">
            <thead>
              <tr className="border-y border-line text-left text-[10.5px] uppercase tracking-[0.05em] text-ink-faint">
                <th className="px-4 py-2 font-medium">{t('common.symbol')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('trade.col.qty')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('trade.col.avgCost')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('trade.col.last')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('trade.col.marketValue')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('trade.unrealized')}</th>
                <th className="px-4 py-2 text-right font-medium" />
              </tr>
            </thead>
            <tbody>
              {summary.positions.map((p: PaperPosition) => {
                const inst = p.instrument;
                const dirClass = p.unrealizedPnl === null ? 'text-ink-muted' : p.unrealizedPnl > 0 ? 'text-[var(--t-up)]' : p.unrealizedPnl < 0 ? 'text-[var(--t-down)]' : 'text-ink-muted';
                return (
                  <tr key={p.instrumentId} data-position-row={p.instrumentId} className="border-b border-line-faint last:border-b-0 hover:bg-surface-alt">
                    <td className="px-4 py-2.5">
                      <p className="num text-[12.5px] font-bold text-ink">{inst?.displaySymbol ?? p.instrumentId}</p>
                      <p className="truncate text-[11px] text-ink-muted">{inst ? displayName(inst, locale) : p.instrumentId} · {p.currency}</p>
                    </td>
                    <td data-label={t('trade.col.qty')} className="num px-3 py-2.5 text-right font-medium text-ink">{plain(p.quantity, 10)}</td>
                    <td data-label={t('trade.col.avgCost')} className="num px-3 py-2.5 text-right text-ink-secondary">{inst ? formatPrice(p.averageCost, inst, locale, { symbol: false })?.text ?? plain(p.averageCost) : plain(p.averageCost)}</td>
                    <td data-label={t('trade.col.last')} className="num px-3 py-2.5 text-right text-ink">{inst && p.last !== null ? formatPrice(p.last, inst, locale, { symbol: false })?.text ?? plain(p.last) : '—'}</td>
                    <td data-label={t('trade.col.marketValue')} className="num px-3 py-2.5 text-right font-semibold text-ink">{money(p.marketValue, p.currency, locale)}</td>
                    <td data-label={t('trade.unrealized')} className={cn('num px-3 py-2.5 text-right font-semibold', dirClass)}>
                      {signedText(p.unrealizedPnl, p.currency, locale)}
                      {p.unrealizedPnlPercent !== null ? <span className="ml-1 text-[11px] font-medium">({p.unrealizedPnlPercent > 0 ? '+' : ''}{p.unrealizedPnlPercent.toFixed(2)}%)</span> : null}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <button
                        type="button"
                        disabled={busy}
                        data-testid="paper-position-trade"
                        onClick={() => onPick(p.instrumentId)}
                        className="rounded-full border border-line px-2.5 py-1 text-[11px] font-semibold text-ink-secondary transition-colors hover:border-[var(--t-down)] hover:text-[var(--t-down)]"
                      >
                        {t('trade.sell')}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Block>
  );
}

const STATUS_KEYS: Record<PaperOrder['status'], StringKey> = {
  open: 'trade.status.open',
  filled: 'trade.status.filled',
  cancelled: 'trade.status.cancelled',
  rejected: 'trade.status.rejected',
};

function SideTag({ side, t }: { side: 'buy' | 'sell'; t: T }) {
  return (
    <span className={cn('rounded-[6px] px-1.5 py-[2px] text-[10.5px] font-bold uppercase tracking-[0.03em] text-white', side === 'buy' ? 'bg-[var(--t-up)]' : 'bg-[var(--t-down)]')}>
      {side === 'buy' ? t('trade.buy') : t('trade.sell')}
    </span>
  );
}

function OpenOrderRow({ order, t, locale, busy, onCancel }: { order: PaperOrder; t: T; locale: 'en' | 'zh'; busy: boolean; onCancel: (id: string) => void }) {
  const last = useLive((s) => s.snapshots[order.instrumentId]?.quote?.last ?? null);
  const inst = order.instrument;
  return (
    <tr data-order-row={order.id} className="border-b border-line-faint last:border-b-0 hover:bg-surface-alt">
      <td className="px-4 py-2.5">
        <p className="num text-[12.5px] font-bold text-ink">{inst?.displaySymbol ?? order.instrumentId}</p>
        <p className="truncate text-[11px] text-ink-muted">{inst ? displayName(inst, locale) : order.instrumentId}</p>
      </td>
      <td data-label={t('trade.col.side')} className="px-3 py-2.5"><SideTag side={order.side} t={t} /></td>
      <td data-label={t('trade.col.qty')} className="num px-3 py-2.5 text-right text-ink">{plain(order.quantity, 10)}</td>
      <td data-label={t('trade.limitPrice')} className="num px-3 py-2.5 text-right text-ink">{order.limitPrice !== null ? money(order.limitPrice, order.currency, locale) : '—'}</td>
      <td data-label={t('trade.col.last')} className="num px-3 py-2.5 text-right text-ink-muted">{last !== null ? money(last, order.currency, locale) : '—'}</td>
      <td className="px-4 py-2.5 text-right">
        <button
          type="button"
          data-testid="paper-cancel"
          disabled={busy}
          onClick={() => onCancel(order.id)}
          className="rounded-full border border-line px-2.5 py-1 text-[11px] font-semibold text-ink-secondary hover:border-[var(--t-down)] hover:text-[var(--t-down)] disabled:opacity-50"
        >
          {t('trade.cancel')}
        </button>
      </td>
    </tr>
  );
}

function OpenOrdersBlock({ summary, t, locale, busy, onCancel }: { summary: PaperSummary; t: T; locale: 'en' | 'zh'; busy: boolean; onCancel: (id: string) => void }) {
  return (
    <Block title={`${t('trade.openOrders')} · ${summary.openOrders.length}`}>
      {summary.openOrders.length === 0 ? (
        <p className="px-4 pb-4 text-[12px] text-ink-muted">{t('trade.noOpenOrders')}</p>
      ) : (
        <div className="overflow-x-auto">
          <table data-testid="paper-open-orders" className="trade-table w-full border-collapse text-[12.5px]">
            <thead>
              <tr className="border-y border-line text-left text-[10.5px] uppercase tracking-[0.05em] text-ink-faint">
                <th className="px-4 py-2 font-medium">{t('common.symbol')}</th>
                <th className="px-3 py-2 font-medium">{t('trade.col.side')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('trade.col.qty')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('trade.limitPrice')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('trade.col.last')}</th>
                <th className="px-4 py-2 text-right font-medium" />
              </tr>
            </thead>
            <tbody>
              {summary.openOrders.map((o) => (
                <OpenOrderRow key={o.id} order={o} t={t} locale={locale} busy={busy} onCancel={onCancel} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Block>
  );
}

function OrdersBlock({ summary, t, locale, fmtTime }: { summary: PaperSummary; t: T; locale: 'en' | 'zh'; fmtTime: (ms: number) => string }) {
  const rows = summary.orders.filter((o) => o.status !== 'open');
  return (
    <Block title={`${t('trade.orderHistory')} · ${rows.length}`}>
      {rows.length === 0 ? (
        <p className="px-4 pb-4 text-[12px] text-ink-muted">{t('trade.noOrders')}</p>
      ) : (
        <div className="overflow-x-auto">
          <table data-testid="paper-orders" className="trade-table w-full border-collapse text-[12.5px]">
            <thead>
              <tr className="border-y border-line text-left text-[10.5px] uppercase tracking-[0.05em] text-ink-faint">
                <th className="px-4 py-2 font-medium">{t('trade.col.time')}</th>
                <th className="px-3 py-2 font-medium">{t('common.symbol')}</th>
                <th className="px-3 py-2 font-medium">{t('trade.col.side')}</th>
                <th className="px-3 py-2 font-medium">{t('trade.col.type')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('trade.col.qty')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('trade.col.fill')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('trade.col.status')}</th>
                <th className="px-4 py-2 text-right font-medium">{t('trade.realized')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((o) => {
                const inst = o.instrument;
                const fillLabel = o.fillPrice !== null && inst ? formatPrice(o.fillPrice, inst, locale)?.text ?? plain(o.fillPrice) : '—';
                return (
                  <tr key={o.id} data-order-row={o.id} className="border-b border-line-faint last:border-b-0 hover:bg-surface-alt">
                    <td data-label={t('trade.col.time')} className="num px-4 py-2.5 text-[11.5px] text-ink-muted">{fmtTime(o.createdAt)}</td>
                    <td className="px-3 py-2.5">
                      <p className="num text-[12.5px] font-bold text-ink">{inst?.displaySymbol ?? o.instrumentId}</p>
                      <p className="truncate text-[11px] text-ink-muted">{inst ? displayName(inst, locale) : o.instrumentId}</p>
                    </td>
                    <td data-label={t('trade.col.side')} className="px-3 py-2.5"><SideTag side={o.side} t={t} /></td>
                    <td data-label={t('trade.col.type')} className="px-3 py-2.5 text-[11.5px] text-ink-secondary">
                      {o.type === 'market' ? t('trade.market') : `${t('trade.limit')} ${o.limitPrice !== null ? money(o.limitPrice, o.currency, locale) : ''}`}
                    </td>
                    <td data-label={t('trade.col.qty')} className="num px-3 py-2.5 text-right text-ink">{plain(o.quantity, 10)}</td>
                    <td data-label={t('trade.col.fill')} className="num px-3 py-2.5 text-right text-ink" title={o.fillSource ? t('trade.fillAt', { provider: o.fillSource.provider }) : undefined}>{fillLabel}{o.fillSource && <span className="block text-[10px] text-ink-muted">{o.fillSource.provider} · {qualityLabel(locale, o.fillSource.quality)}</span>}</td>
                    <td data-label={t('trade.col.status')} className="px-3 py-2.5 text-right">
                      <span
                        className={cn(
                          'rounded-full px-2 py-[2px] text-[10.5px] font-semibold',
                          o.status === 'filled' && 'bg-[var(--t-up-soft)] text-[var(--t-up-strong)]',
                          o.status === 'rejected' && 'bg-[var(--t-down-soft)] text-[var(--t-down-strong)]',
                          o.status === 'cancelled' && 'bg-surface-inset text-ink-muted',
                        )}
                        title={o.reason ?? undefined}
                      >
                        {t(STATUS_KEYS[o.status])}
                      </span>
                      {o.reason && ERROR_KEYS[o.reason] && <p className="mt-1 text-[11px] text-ink-secondary">{t(ERROR_KEYS[o.reason])}</p>}
                    </td>
                    <td data-label={t('trade.realized')} className={cn('num px-4 py-2.5 text-right text-[12px]', o.realizedPnl === null ? 'text-ink-faint' : o.realizedPnl > 0 ? 'text-[var(--t-up)]' : o.realizedPnl < 0 ? 'text-[var(--t-down)]' : 'text-ink-muted')}>
                      {o.realizedPnl !== null ? signedText(o.realizedPnl, o.currency, locale) : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Block>
  );
}

function WalletsBlock({ summary, t, locale }: { summary: PaperSummary; t: T; locale: 'en' | 'zh' }) {
  const rows = summary.cash.filter((c) => Math.abs(c.balance) > 1e-9 || Math.abs(c.reserved) > 1e-9);
  return (
    <Block title={t('trade.wallets')}>
      <div className="overflow-x-auto" data-testid="paper-wallets">
        <table className="trade-table w-full border-collapse text-[12px]">
        <thead>
          <tr className="border-y border-line text-left text-[10.5px] uppercase tracking-[0.05em] text-ink-faint">
            <th className="px-4 py-2 font-medium">{t('common.currency')}</th>
            <th className="px-3 py-2 text-right font-medium">{t('trade.balance')}</th>
            <th className="px-3 py-2 text-right font-medium">{t('trade.free')}</th>
            <th className="px-4 py-2 text-right font-medium">{t('trade.reserved')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c.currency} data-wallet-row={c.currency} className="border-b border-line-faint last:border-b-0">
              <td className="px-4 py-2 font-bold text-ink">{c.currency}</td>
              <td data-label={t('trade.balance')} className="num px-3 py-2 text-right font-semibold text-ink">{money(c.balance, c.currency, locale)}</td>
              <td data-label={t('trade.free')} className="num px-3 py-2 text-right text-ink-secondary">{money(c.available, c.currency, locale)}</td>
              <td data-label={t('trade.reserved')} className="num px-4 py-2 text-right text-ink-muted">{c.reserved > 0 ? money(c.reserved, c.currency, locale) : '—'}</td>
            </tr>
          ))}
        </tbody>
        </table>
      </div>
    </Block>
  );
}
