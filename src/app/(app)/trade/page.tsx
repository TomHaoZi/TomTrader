'use client';
import { Picker } from '@/app/(app)/watchlist/page';
import { Block,Page } from '@/components/Page';
import { ChangeText,PriceText,displayName } from '@/components/quote';
import { Button,ErrorState,Segmented,SelectInput,Spinner } from '@/components/ui';
import { api } from '@/lib/api';
import { resolveInstrument as resolveLocalInstrument } from '@/lib/clientInstruments';
import { cn } from '@/lib/cn';
import { formatPrice } from '@/lib/format';
import type { StringKey } from '@/lib/i18n';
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
  'no-quote': 'trade.error.no-quote',
  'insufficient-cash': 'trade.error.insufficient-cash',
  'insufficient-position': 'trade.error.insufficient-position',
  'unknown-instrument': 'trade.error.unknown-instrument',
  'bad-quantity': 'trade.error.bad-quantity',
  'bad-limit': 'trade.error.bad-limit',
};

const moneyFormatters = new Map<string, Intl.NumberFormat>();
const plainFormatter = new Intl.NumberFormat('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 6 });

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

/** Floor a quantity to 4 decimals so a "Max" order never exceeds the balance. */
function trimQty(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '';
  const floored = Math.floor(value * 10_000) / 10_000;
  return floored > 0 ? String(Number(floored.toFixed(4))) : '';
}

function signedText(value: number | null | undefined, currency: string, locale: 'en' | 'zh'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = money(Math.abs(value), currency, locale);
  return value > 0 ? `+${abs}` : value < 0 ? `−${abs}` : abs;
}

export default function TradePage() {
  return (
    <Suspense fallback={<div className="flex items-center justify-center py-20"><Spinner /></div>}>
      <TradeScreen />
    </Suspense>
  );
}

function TradeScreen() {
  const { t, locale, zoneOf } = useI18n();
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
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error' | 'info'; text: string } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [fetched, setFetched] = useState<Record<string, Instrument>>({});
  const liveSnap = useLive((s) => (selectedId ? s.snapshots[selectedId] : undefined));
  const liveInstrument = liveSnap?.instrument;
  const busyRef = useRef(false);
  const reloadSeq = useRef(0);
  const formRef = useRef<HTMLFormElement | null>(null);
  const quantityRef = useRef<HTMLInputElement | null>(null);

  const reload = useCallback(async (currency: CurrencyCode = baseCurrency) => {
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

  useEffect(() => {
    let cancelled = false;
    const seq = ++reloadSeq.current;
    void api.paper.get(baseCurrency).then((res) => {
      if (cancelled || seq !== reloadSeq.current) return;
      if (res.data?.summary) {
        setSummary(res.data.summary);
        setLoadError(null);
      } else {
        setLoadError(res.error ?? 'Unable to load Tom Account');
      }
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [baseCurrency]);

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
  const last = quote && Number.isFinite(quote.last) ? quote.last : null;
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
  const sizingPrice = orderType === 'limit' && Number.isFinite(limitNum) && limitNum > 0 ? limitNum : last;
  const maxQty = side === 'buy'
    ? cashRow && sizingPrice !== null && sizingPrice > 0 ? cashRow.available / sizingPrice : 0
    : sellableQty;

  const focusTicket = useCallback(() => {
    requestAnimationFrame(() => {
      formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      quantityRef.current?.focus({ preventScroll: true });
    });
  }, []);

  const pickInstrument = useCallback((id: string) => {
    setSelectedId(id);
    setFeedback(null);
    const snap = useLive.getState().snapshots[id];
    const lastPrice = snap?.quote?.last;
    setLimitPrice(orderType === 'limit' && lastPrice && Number.isFinite(lastPrice) ? String(lastPrice) : '');
  }, [orderType]);

  const pickFromPosition = useCallback((id: string) => {
    setSide('sell');
    pickInstrument(id);
    focusTicket();
  }, [pickInstrument, focusTicket]);

  const changeOrderType = useCallback((next: 'market' | 'limit') => {
    setOrderType(next);
    setFeedback((prev) => (prev?.tone === 'error' ? null : prev));
    if (next === 'limit' && limitPrice.trim() === '' && last !== null) setLimitPrice(String(last));
  }, [limitPrice, last]);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busyRef.current) return;
    setFeedback(null);
    if (!selectedId || !instrument) { setFeedback({ tone: 'error', text: t('trade.needSymbol') }); return; }
    if (!Number.isFinite(qtyNum) || qtyNum <= 0) { setFeedback({ tone: 'error', text: t('trade.needQuantity') }); return; }
    if (orderType === 'limit' && (!Number.isFinite(limitNum) || limitNum <= 0)) { setFeedback({ tone: 'error', text: t('trade.needLimit') }); return; }
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await api.paper.post({
        op: 'place',
        instrumentId: selectedId,
        side,
        type: orderType,
        quantity: qtyNum,
        limitPrice: orderType === 'limit' ? limitNum : null,
        currency: baseCurrency,
      });
      reloadSeq.current += 1;
      if (res.data?.summary) setSummary(res.data.summary);
      if (res.data?.ok && res.data.order) {
        const order = res.data.order as PaperOrder;
        setQuantity('');
        if (order.status === 'filled' && order.fillPrice !== null) {
          setFeedback({
            tone: 'ok',
            text: t('trade.orderFilled', {
              qty: plain(order.quantity, 4),
              symbol: instrument.displaySymbol,
              price: formatPrice(order.fillPrice, instrument, locale)?.text ?? String(order.fillPrice),
            }),
          });
        } else {
          setFeedback({ tone: 'info', text: t('trade.orderResting') });
        }
        requestAnimationFrame(() => quantityRef.current?.focus({ preventScroll: true }));
      } else {
        const code = res.data?.code ?? (res.error ? 'request-failed' : 'generic');
        const key = ERROR_KEYS[code];
        setFeedback({ tone: 'error', text: key ? t(key) : t('trade.error.generic', { code }) });
      }
    } catch {
      setFeedback({ tone: 'error', text: t('trade.error.generic', { code: 'network' }) });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const cancelOrder = async (id: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await api.paper.post({ op: 'cancel', id, currency: baseCurrency });
      reloadSeq.current += 1;
      if (res.data?.summary) setSummary(res.data.summary);
      if (res.data?.ok) setFeedback({ tone: 'info', text: t('trade.cancelled') });
    } catch {
      setFeedback({ tone: 'error', text: t('trade.error.generic', { code: 'network' }) });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const resetAccount = async () => {
    if (!window.confirm(t('trade.resetConfirm'))) return;
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await api.paper.post({ op: 'reset', currency: baseCurrency });
      reloadSeq.current += 1;
      if (res.data?.summary) setSummary(res.data.summary);
      setFeedback({ tone: 'info', text: t('trade.resetDone') });
    } catch {
      setFeedback({ tone: 'error', text: t('trade.error.generic', { code: 'network' }) });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const zone = zoneOf();
  const timeFormatter = useMemo(() => new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-GB', { timeZone: zone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }), [locale, zone]);
  const fmtTime = useCallback((ms: number) => timeFormatter.format(ms), [timeFormatter]);

  return (
    <Page
      wide
      title={t('trade.title')}
      subtitle={
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-ink">{t('trade.account')}</span>
          <span className="rounded-full bg-accent-soft px-2 py-[1px] text-[10.5px] font-bold uppercase tracking-[0.04em] text-accent">{t('trade.paperTag')}</span>
          <span className="hidden sm:inline">{t('trade.note')}</span>
        </span>
      }
      actions={
        <>
          <SelectInput
            ariaLabel={t('trade.baseCurrency')}
            value={baseCurrency}
            onChange={(v) => setBaseCurrency(v)}
            options={CURRENCIES.map((c) => ({ value: c, label: c }))}
            className="h-[30px] text-[12px]"
          />
          <Button size="sm" variant="default" onClick={() => void resetAccount()} disabled={busy} data-testid="paper-reset">
            <RotateCcw size={12} /> {t('trade.reset')}
          </Button>
        </>
      }
    >
      <div data-testid="trade-page" className="flex flex-col gap-4">
        {loadError && !summary ? <ErrorState title={t('common.error')} body={loadError} onRetry={() => void reload(baseCurrency)} /> : null}
        {loading && !summary ? <div className="flex justify-center py-16"><Spinner label={t('common.loading')} /></div> : null}
        {summary ? (
          <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
            <div className="flex min-w-0 flex-col gap-4">
              <AccountCard summary={summary} t={t} locale={locale} fmtTime={fmtTime} />
              <PositionsBlock summary={summary} t={t} locale={locale} onPick={pickFromPosition} />
              <OpenOrdersBlock summary={summary} t={t} locale={locale} busy={busy} onCancel={(id) => void cancelOrder(id)} />
              <OrdersBlock summary={summary} t={t} locale={locale} fmtTime={fmtTime} />
            </div>

            <div className="flex min-w-0 flex-col gap-4">
              <Block title={t('trade.ticket')} subtitle={t('trade.account')}>
                <form ref={formRef} data-testid="paper-ticket" onSubmit={(e) => void submit(e)} className="flex flex-col gap-3 p-4" noValidate>
                  {/* Symbol */}
                  {instrument ? (
                    <div className="flex items-center justify-between gap-2 rounded-[var(--t-radius-sm)] bg-surface-alt px-3 py-2.5">
                      <div className="min-w-0">
                        <p className="truncate text-[13.5px] font-bold text-ink">{displayName(instrument, locale)}</p>
                        <p className="num text-[11px] text-ink-muted">{instrument.displaySymbol} · {instrument.exchange} · {instrument.currency}</p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <div className="text-right">
                          <PriceText snapshot={liveSnap ?? null} size="sm" />
                          <div className="mt-0.5"><ChangeText snapshot={liveSnap ?? null} variant="pill" size="xs" /></div>
                        </div>
                        <button type="button" onClick={() => setPickerOpen(true)} className="rounded-[var(--t-radius-sm)] border border-line bg-surface px-2 py-1 text-[11px] font-semibold text-ink-secondary hover:border-line-strong hover:text-ink">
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
                      onClick={() => { setSide('buy'); setFeedback((prev) => (prev?.tone === 'error' ? null : prev)); }}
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
                      onClick={() => { setSide('sell'); setFeedback((prev) => (prev?.tone === 'error' ? null : prev)); }}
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
                      value={orderType}
                      onChange={(v) => changeOrderType(v)}
                      options={[
                        { value: 'market', label: t('trade.market') },
                        { value: 'limit', label: t('trade.limit') },
                      ]}
                    />
                  </div>

                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11.5px] font-medium text-ink-muted">{t('trade.quantity')}</span>
                      <div className="flex items-center gap-1" role="group" aria-label={t('trade.quantity')}>
                        {[0.25, 0.5, 0.75].map((pct) => (
                          <button
                            key={pct}
                            type="button"
                            data-testid={`paper-qty-${pct * 100}`}
                            disabled={busy || maxQty <= 0}
                            onClick={() => { setQuantity(trimQty(maxQty * pct)); setFeedback((prev) => (prev?.tone === 'error' ? null : prev)); }}
                            className="rounded-[var(--t-radius-sm)] border border-line bg-surface px-1.5 py-[2px] text-[10.5px] font-semibold text-ink-secondary transition-colors hover:border-accent hover:text-accent disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            {pct * 100}%
                          </button>
                        ))}
                        <button
                          type="button"
                          data-testid="paper-qty-max"
                          disabled={busy || maxQty <= 0}
                          onClick={() => { setQuantity(trimQty(maxQty)); setFeedback((prev) => (prev?.tone === 'error' ? null : prev)); }}
                          className="rounded-[var(--t-radius-sm)] border border-line bg-surface px-1.5 py-[2px] text-[10.5px] font-semibold text-ink-secondary transition-colors hover:border-accent hover:text-accent disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          {t('trade.maxQty')}
                        </button>
                      </div>
                    </div>
                    <input
                      ref={quantityRef}
                      data-testid="paper-quantity"
                      aria-label={t('trade.quantity')}
                      type="number"
                      inputMode="decimal"
                      min="0"
                      step="any"
                      value={quantity}
                      onChange={(e) => { setQuantity(e.target.value); setFeedback((prev) => (prev?.tone === 'error' ? null : prev)); }}
                      placeholder="0"
                      className="num h-[38px] rounded-[var(--t-radius-sm)] border border-line bg-surface px-3 text-[15px] font-semibold text-ink outline-none focus:border-accent focus:ring-1 focus:ring-accent/40"
                    />
                  </div>

                  {orderType === 'limit' ? (
                    <label className="flex flex-col gap-1">
                      <span className="text-[11.5px] font-medium text-ink-muted">{t('trade.limitPrice')} ({currency})</span>
                      <input
                        data-testid="paper-limit-price"
                        type="number"
                        inputMode="decimal"
                        min="0"
                        step="any"
                        value={limitPrice}
                        onChange={(e) => { setLimitPrice(e.target.value); setFeedback((prev) => (prev?.tone === 'error' ? null : prev)); }}
                        placeholder={last !== null ? String(last) : '0'}
                        className="num h-[38px] rounded-[var(--t-radius-sm)] border border-line bg-surface px-3 text-[15px] font-semibold text-ink outline-none focus:border-accent focus:ring-1 focus:ring-accent/40"
                      />
                    </label>
                  ) : null}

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
                      <dd className="num font-semibold text-ink">{instrument ? `${plain(heldQty, 4)} ${instrument.displaySymbol}` : '—'}</dd>
                    </div>
                    {reservedSellQty > 0 ? (
                      <div className="flex justify-between gap-2">
                        <dt className="text-ink-muted">{t('trade.sellable')}</dt>
                        <dd className="num font-semibold text-ink">{instrument ? `${plain(sellableQty, 4)} ${instrument.displaySymbol}` : plain(sellableQty, 4)}</dd>
                      </div>
                    ) : null}
                  </dl>

                  <button
                    type="submit"
                    data-testid="paper-submit"
                    disabled={busy}
                    title={t('trade.enterHint')}
                    className={cn(
                      'inline-flex h-[42px] items-center justify-center gap-2 rounded-[var(--t-radius-sm)] text-[14px] font-bold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50',
                      side === 'buy' ? 'bg-[var(--t-up)]' : 'bg-[var(--t-down)]',
                    )}
                  >
                    <ArrowLeftRight size={15} />
                    {busy ? t('trade.submitting') : side === 'buy' ? t('trade.submitBuy', { symbol: instrument?.displaySymbol ?? '' }) : t('trade.submitSell', { symbol: instrument?.displaySymbol ?? '' })}
                  </button>

                  {feedback ? (
                    <p
                      data-testid="paper-feedback"
                      role="status"
                      className={cn(
                        'rounded-[var(--t-radius-sm)] px-3 py-2 text-[12px] font-medium',
                        feedback.tone === 'ok' && 'bg-[var(--t-up-soft)] text-[var(--t-up-strong)]',
                        feedback.tone === 'error' && 'bg-[var(--t-down-soft)] text-[var(--t-down-strong)]',
                        feedback.tone === 'info' && 'bg-accent-soft text-accent',
                      )}
                    >
                      {feedback.text}
                    </p>
                  ) : null}
                  <p className="flex items-start justify-between gap-2 text-[10.5px] leading-relaxed text-ink-faint">
                    <span>{t('trade.note')}</span>
                    <span className="shrink-0 whitespace-nowrap rounded-[4px] border border-line px-1.5 py-[1px] font-medium">{t('trade.enterHint')} ↵</span>
                  </p>
                </form>
              </Block>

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
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onPick={(id) => {
          pickInstrument(id);
          setPickerOpen(false);
          focusTicket();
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
    <section className="tt-card overflow-hidden">
      <div className="flex flex-wrap items-end justify-between gap-4 px-4 py-4 md:px-5">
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
            {t('trade.equity')} · {t('trade.inCurrency', { currency: base })}
            {summary.fx ? ` · ${t('trade.fxNote', { source: summary.fx.source, time: fmtTime(summary.fx.at), tier: summary.fx.tier })}` : ''}
          </p>
        </div>
        <div className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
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
      <p className="border-t border-line bg-surface-alt px-4 py-2 text-[11px] leading-relaxed text-ink-muted">{summary.account.note}</p>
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

function PositionsBlock({ summary, t, locale, onPick }: { summary: PaperSummary; t: T; locale: 'en' | 'zh'; onPick: (id: string) => void }) {
  return (
    <Block
      title={`${t('trade.positions')} · ${summary.positions.length}`}
      flush
      right={<span className="pr-4 text-[10.5px] text-ink-faint">{t('trade.account')}</span>}
    >
      {summary.positions.length === 0 ? (
        <p className="px-4 pb-4 text-[12px] text-ink-muted">{t('trade.noPositions')}</p>
      ) : (
        <div className="overflow-x-auto">
          <table data-testid="paper-positions" className="w-full min-w-[720px] border-collapse text-[12.5px]">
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
                    <td className="num px-3 py-2.5 text-right font-medium text-ink">{plain(p.quantity, 4)}</td>
                    <td className="num px-3 py-2.5 text-right text-ink-secondary">{inst ? formatPrice(p.averageCost, inst, locale, { symbol: false })?.text ?? plain(p.averageCost) : plain(p.averageCost)}</td>
                    <td className="num px-3 py-2.5 text-right text-ink">{inst && p.last !== null ? formatPrice(p.last, inst, locale, { symbol: false })?.text ?? plain(p.last) : '—'}</td>
                    <td className="num px-3 py-2.5 text-right font-semibold text-ink">{money(p.marketValue, p.currency, locale)}</td>
                    <td className={cn('num px-3 py-2.5 text-right font-semibold', dirClass)}>
                      {signedText(p.unrealizedPnl, p.currency, locale)}
                      {p.unrealizedPnlPercent !== null ? <span className="ml-1 text-[11px] font-medium">({p.unrealizedPnlPercent > 0 ? '+' : ''}{p.unrealizedPnlPercent.toFixed(2)}%)</span> : null}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <button
                        type="button"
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
      <td className="px-3 py-2.5"><SideTag side={order.side} t={t} /></td>
      <td className="num px-3 py-2.5 text-right text-ink">{plain(order.quantity, 4)}</td>
      <td className="num px-3 py-2.5 text-right text-ink">{order.limitPrice !== null ? money(order.limitPrice, order.currency, locale) : '—'}</td>
      <td className="num px-3 py-2.5 text-right text-ink-muted">{last !== null ? money(last, order.currency, locale) : '—'}</td>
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
    <Block title={`${t('trade.openOrders')} · ${summary.openOrders.length}`} flush>
      {summary.openOrders.length === 0 ? (
        <p className="px-4 pb-4 text-[12px] text-ink-muted">{t('trade.noOpenOrders')}</p>
      ) : (
        <div className="overflow-x-auto">
          <table data-testid="paper-open-orders" className="w-full min-w-[620px] border-collapse text-[12.5px]">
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
    <Block title={`${t('trade.orderHistory')} · ${rows.length}`} flush>
      {rows.length === 0 ? (
        <p className="px-4 pb-4 text-[12px] text-ink-muted">{t('trade.noOrders')}</p>
      ) : (
        <div className="overflow-x-auto">
          <table data-testid="paper-orders" className="w-full min-w-[760px] border-collapse text-[12.5px]">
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
                    <td className="num px-4 py-2.5 text-[11.5px] text-ink-muted">{fmtTime(o.createdAt)}</td>
                    <td className="px-3 py-2.5">
                      <p className="num text-[12.5px] font-bold text-ink">{inst?.displaySymbol ?? o.instrumentId}</p>
                      <p className="truncate text-[11px] text-ink-muted">{inst ? displayName(inst, locale) : o.instrumentId}</p>
                    </td>
                    <td className="px-3 py-2.5"><SideTag side={o.side} t={t} /></td>
                    <td className="px-3 py-2.5 text-[11.5px] text-ink-secondary">
                      {o.type === 'market' ? t('trade.market') : `${t('trade.limit')} ${o.limitPrice !== null ? money(o.limitPrice, o.currency, locale) : ''}`}
                    </td>
                    <td className="num px-3 py-2.5 text-right text-ink">{plain(o.quantity, 4)}</td>
                    <td className="num px-3 py-2.5 text-right text-ink" title={o.fillSource ? t('trade.fillAt', { provider: o.fillSource.provider }) : undefined}>{fillLabel}</td>
                    <td className="px-3 py-2.5 text-right">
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
                    </td>
                    <td className={cn('num px-4 py-2.5 text-right text-[12px]', o.realizedPnl === null ? 'text-ink-faint' : o.realizedPnl > 0 ? 'text-[var(--t-up)]' : o.realizedPnl < 0 ? 'text-[var(--t-down)]' : 'text-ink-muted')}>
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
    <Block title={t('trade.wallets')} flush>
      <table className="w-full border-collapse text-[12px]">
        <thead>
          <tr className="border-y border-line text-left text-[10.5px] uppercase tracking-[0.05em] text-ink-faint">
            <th className="px-4 py-2 font-medium">{t('common.currency')}</th>
            <th className="px-3 py-2 text-right font-medium">{t('trade.equity')}</th>
            <th className="px-3 py-2 text-right font-medium">{t('trade.free')}</th>
            <th className="px-4 py-2 text-right font-medium">{t('trade.reserved')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c.currency} data-wallet-row={c.currency} className="border-b border-line-faint last:border-b-0">
              <td className="px-4 py-2 font-bold text-ink">{c.currency}</td>
              <td className="num px-3 py-2 text-right font-semibold text-ink">{money(c.balance, c.currency, locale)}</td>
              <td className="num px-3 py-2 text-right text-ink-secondary">{money(c.available, c.currency, locale)}</td>
              <td className="num px-4 py-2 text-right text-ink-muted">{c.reserved > 0 ? money(c.reserved, c.currency, locale) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Block>
  );
}
