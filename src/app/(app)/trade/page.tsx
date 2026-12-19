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
import { useCallback,useEffect,useMemo,useState,Suspense } from 'react';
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

function money(value: number | null | undefined, currency: string, locale: 'en' | 'zh', digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  try {
    return new Intl.NumberFormat(locale === 'zh' ? 'zh-CN' : 'en-US', { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
  } catch {
    return `${value.toFixed(digits)} ${currency}`;
  }
}

function plain(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return new Intl.NumberFormat('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 6 }).format(Number(value.toFixed(digits)));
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
  const snapshots = useLive((s) => s.snapshots);

  const reload = useCallback(async (currency: CurrencyCode = baseCurrency) => {
    const res = await api.paper.get(currency);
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
    void (async () => {
      const res = await api.paper.get(baseCurrency);
      if (cancelled) return;
      if (res.data?.summary) {
        setSummary(res.data.summary);
        setLoadError(null);
      } else {
        setLoadError(res.error ?? 'Unable to load Tom Account');
      }
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [baseCurrency]);

  const positionIds = useMemo(() => summary?.positions.map((p) => p.instrumentId) ?? [], [summary]);
  useInterest(positionIds);
  useInterest(selectedId ? [selectedId] : []);

  // Resolve the selected symbol into an Instrument: live store first, then the
  // curated local universe, then a one-off quotes lookup for dynamic symbols.
  const localInstrument = selectedId ? resolveLocalInstrument(selectedId) : null;
  const instrument: Instrument | null = selectedId ? snapshots[selectedId]?.instrument ?? fetched[selectedId] ?? localInstrument : null;
  useEffect(() => {
    if (!selectedId || snapshots[selectedId]?.instrument || fetched[selectedId] || resolveLocalInstrument(selectedId)) return;
    let cancelled = false;
    void api.quotes([selectedId]).then((res) => {
      const inst = res.data?.snapshots?.[0]?.instrument ?? null;
      if (!cancelled && inst) setFetched((prev) => ({ ...prev, [selectedId]: inst }));
    });
    return () => { cancelled = true; };
  }, [selectedId, snapshots, fetched]);
  const liveSnap = selectedId ? snapshots[selectedId] : undefined;
  const quote = liveSnap?.quote ?? null;
  const last = quote && Number.isFinite(quote.last) ? quote.last : null;
  const currency = instrument?.currency ?? 'USD';
  const cashRow = summary?.cash.find((c) => c.currency === currency);
  const heldQty = summary?.positions.find((p) => p.instrumentId === selectedId)?.quantity ?? 0;

  const qtyNum = Number(quantity);
  const limitNum = Number(limitPrice);
  const effectivePrice = orderType === 'market' ? last : Number.isFinite(limitNum) && limitNum > 0 ? limitNum : null;
  const estimate = Number.isFinite(qtyNum) && qtyNum > 0 && effectivePrice !== null ? qtyNum * effectivePrice : null;

  const submit = async () => {
    setFeedback(null);
    if (!selectedId || !instrument) { setFeedback({ tone: 'error', text: t('trade.needSymbol') }); return; }
    if (!Number.isFinite(qtyNum) || qtyNum <= 0) { setFeedback({ tone: 'error', text: t('trade.needQuantity') }); return; }
    if (orderType === 'limit' && (!Number.isFinite(limitNum) || limitNum <= 0)) { setFeedback({ tone: 'error', text: t('trade.needLimit') }); return; }
    setBusy(true);
    const res = await api.paper.post({
      op: 'place',
      instrumentId: selectedId,
      side,
      type: orderType,
      quantity: qtyNum,
      limitPrice: orderType === 'limit' ? limitNum : null,
      currency: baseCurrency,
    });
    setBusy(false);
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
    } else {
      const code = res.data?.code ?? (res.error ? 'request-failed' : 'generic');
      const key = ERROR_KEYS[code];
      setFeedback({ tone: 'error', text: key ? t(key) : t('trade.error.generic', { code }) });
    }
  };

  const cancelOrder = async (id: string) => {
    setBusy(true);
    const res = await api.paper.post({ op: 'cancel', id, currency: baseCurrency });
    setBusy(false);
    if (res.data?.summary) setSummary(res.data.summary);
    if (res.data?.ok) setFeedback({ tone: 'info', text: t('trade.cancelled') });
  };

  const resetAccount = async () => {
    if (!window.confirm(t('trade.resetConfirm'))) return;
    setBusy(true);
    const res = await api.paper.post({ op: 'reset', currency: baseCurrency });
    setBusy(false);
    if (res.data?.summary) setSummary(res.data.summary);
    setFeedback({ tone: 'info', text: t('trade.resetDone') });
  };

  const fmtTime = (ms: number) => new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-GB', { timeZone: zoneOf(), month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(ms);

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
              <PositionsBlock summary={summary} t={t} locale={locale} onPick={(id) => { setSelectedId(id); setFeedback(null); }} />
              <OpenOrdersBlock summary={summary} t={t} locale={locale} busy={busy} onCancel={(id) => void cancelOrder(id)} />
              <OrdersBlock summary={summary} t={t} locale={locale} fmtTime={fmtTime} />
            </div>

            <div className="flex min-w-0 flex-col gap-4">
              <Block title={t('trade.ticket')} subtitle={t('trade.account')}>
                <div className="flex flex-col gap-3 p-4">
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
                      onClick={() => setSide('buy')}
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
                      onClick={() => setSide('sell')}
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
                      onChange={(v) => setOrderType(v)}
                      options={[
                        { value: 'market', label: t('trade.market') },
                        { value: 'limit', label: t('trade.limit') },
                      ]}
                    />
                  </div>

                  <label className="flex flex-col gap-1">
                    <span className="text-[11.5px] font-medium text-ink-muted">{t('trade.quantity')}</span>
                    <input
                      data-testid="paper-quantity"
                      type="number"
                      inputMode="decimal"
                      min="0"
                      step="any"
                      value={quantity}
                      onChange={(e) => setQuantity(e.target.value)}
                      placeholder="0"
                      className="num h-[38px] rounded-[var(--t-radius-sm)] border border-line bg-surface px-3 text-[15px] font-semibold text-ink outline-none focus:border-accent focus:ring-1 focus:ring-accent/40"
                    />
                  </label>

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
                        onChange={(e) => setLimitPrice(e.target.value)}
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
                  </dl>

                  <button
                    type="button"
                    data-testid="paper-submit"
                    disabled={busy}
                    onClick={() => void submit()}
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
                  <p className="text-[10.5px] leading-relaxed text-ink-faint">{t('trade.note')}</p>
                </div>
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
          setSelectedId(id);
          setFeedback(null);
          setPickerOpen(false);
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
                        onClick={() => onPick(p.instrumentId)}
                        className="rounded-full border border-line px-2.5 py-1 text-[11px] font-semibold text-ink-secondary hover:border-accent hover:text-accent"
                      >
                        {t('nav.trade')}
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

function OpenOrdersBlock({ summary, t, locale, busy, onCancel }: { summary: PaperSummary; t: T; locale: 'en' | 'zh'; busy: boolean; onCancel: (id: string) => void }) {
  const snaps = useLive((s) => s.snapshots);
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
              {summary.openOrders.map((o) => {
                const inst = o.instrument;
                const last = snaps[o.instrumentId]?.quote?.last ?? null;
                return (
                  <tr key={o.id} data-order-row={o.id} className="border-b border-line-faint last:border-b-0 hover:bg-surface-alt">
                    <td className="px-4 py-2.5">
                      <p className="num text-[12.5px] font-bold text-ink">{inst?.displaySymbol ?? o.instrumentId}</p>
                      <p className="truncate text-[11px] text-ink-muted">{inst ? displayName(inst, locale) : o.instrumentId}</p>
                    </td>
                    <td className="px-3 py-2.5"><SideTag side={o.side} t={t} /></td>
                    <td className="num px-3 py-2.5 text-right text-ink">{plain(o.quantity, 4)}</td>
                    <td className="num px-3 py-2.5 text-right text-ink">{o.limitPrice !== null ? money(o.limitPrice, o.currency, locale) : '—'}</td>
                    <td className="num px-3 py-2.5 text-right text-ink-muted">{last !== null ? money(last, o.currency, locale) : '—'}</td>
                    <td className="px-4 py-2.5 text-right">
                      <button
                        type="button"
                        data-testid="paper-cancel"
                        disabled={busy}
                        onClick={() => onCancel(o.id)}
                        className="rounded-full border border-line px-2.5 py-1 text-[11px] font-semibold text-ink-secondary hover:border-[var(--t-down)] hover:text-[var(--t-down)] disabled:opacity-50"
                      >
                        {t('trade.cancel')}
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
