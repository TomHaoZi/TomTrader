'use client';
import { Block,Page } from '@/components/Page';
import { ChangeText,PriceText,QualityBadge,Sparkline,StateBadge,displayName,missingQuoteLabel } from '@/components/quote';
import { Button,ConfirmDialog,EmptyState,ErrorState,Modal,Segmented,SelectInput,Skeleton} from '@/components/ui';
import { directionOf,formatVolume } from '@/lib/format';
import { useImeComposition,usePendingAction,useShortcutHint } from '@/lib/hooks';
import { marketName,type StringKey } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n-context';
import { useInstrumentSearch } from '@/lib/useInstrumentSearch';
import { useInterest } from '@/lib/useInterest';
import type { WatchlistGroup } from '@/server/types';
import { useLive } from '@/stores/live';
import { usePrefs } from '@/stores/prefs';
import { useUserData } from '@/stores/userdata';
import { ChevronDown,ChevronUp,GripVertical,Pin,Plus,Search,Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useCallback,useEffect,useMemo,useRef,useState } from 'react';

type SortKey = 'manual' | 'name' | 'change' | 'price' | 'market';

/**
 * Watchlists: multiple groups, drag reorder, pinning, table and compact
 * views, all persisted to the local database rather than to a cookie.
 *
 * Drag-and-drop uses native HTML5 events on purpose — no dependency, and the
 * keyboard path (the row stays a link; ordering has an explicit fallback in
 * the row menu) does not regress because a library owns the gestures.
 */
export default function WatchlistPage() {
  const { t, locale } = useI18n();
  const hint = useShortcutHint();
  const groups = useUserData((s) => s.groups);
  const activeId = useUserData((s) => s.activeGroupId);
  const setActive = useUserData((s) => s.setActiveGroup);
  const snapshots = useLive((s) => s.snapshots);
  const view = usePrefs((s) => s.watchlistView);
  const setView = usePrefs((s) => s.set);
  const sortKey = usePrefs((s) => (s.watchlistSort[activeId ?? ''] as SortKey) ?? 'manual');
  const loading = useUserData((s) => s.loading);
  const error = useUserData((s) => s.error);
  const loaded = useRef(false);

  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    void useUserData.getState().load();
  }, []);

  const group = useMemo(() => groups.find((g) => g.id === activeId) ?? groups[0] ?? null, [groups, activeId]);
  const ids = useMemo(() => group?.instrumentIds ?? [], [group]);
  useInterest(ids);

  const rows = useMemo(() => {
    const list = ids.map((id) => snapshots[id]).filter((s): s is NonNullable<typeof s> => Boolean(s));
    if (sortKey === 'manual') {
      const pinned = group?.pinned ?? [];
      return [...list].sort((a, b) => {
        const pa = pinned.indexOf(a.instrument.id);
        const pb = pinned.indexOf(b.instrument.id);
        if (pa !== -1 && pb !== -1) return pa - pb;
        if (pa !== -1) return -1;
        if (pb !== -1) return 1;
        return ids.indexOf(a.instrument.id) - ids.indexOf(b.instrument.id);
      });
    }
    const cmp: Record<Exclude<SortKey, 'manual'>, (a: NonNullable<(typeof list)[number]>, b: NonNullable<(typeof list)[number]>) => number> = {
      name: (a, b) => displayName(a.instrument, locale).localeCompare(displayName(b.instrument, locale)),
      change: (a, b) => (b.quote?.changePercent ?? -999) - (a.quote?.changePercent ?? -999),
      price: (a, b) => (b.quote?.last ?? 0) - (a.quote?.last ?? 0),
      market: (a, b) => a.instrument.market.localeCompare(b.instrument.market) || a.instrument.displaySymbol.localeCompare(b.instrument.displaySymbol),
    };
    return [...list].sort(cmp[sortKey as Exclude<SortKey, 'manual'>]);
  }, [ids, snapshots, sortKey, group?.pinned, locale]);

  const missing = ids.filter((id) => !snapshots[id]);

  return (
    <Page
      title={t('nav.watchlist')}
      subtitle={`${groups.length} ${t('watchlist.groups').toLowerCase()} · ${t('watchlist.saved')}`}
      actions={
        <>
          <Segmented
            size="sm"
            ariaLabel={t('watchlist.view')}
            value={view}
            onChange={(v) => setView('watchlistView', v)}
            options={[
              { value: 'table', label: t('watchlist.view.table') },
              { value: 'compact', label: t('watchlist.view.compact') },
            ]}
          />
          <SelectInput
            ariaLabel={t('watchlist.sortBy')}
            value={sortKey}
            onChange={(v) => setView('watchlistSort', { ...(usePrefs.getState().watchlistSort), [activeId ?? '']: v })}
            options={[
              { value: 'manual', label: t('watchlist.sort.manual') },
              { value: 'name', label: t('watchlist.sort.name') },
              { value: 'change', label: t('watchlist.sort.change') },
              { value: 'price', label: t('watchlist.sort.price') },
              { value: 'market', label: t('watchlist.sort.market') },
            ]}
          />
          <AddSymbol groupId={group?.id ?? null} />
        </>
      }
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {groups.map((g) => (
          <button
            key={g.id}
            type="button"
            onClick={() => setActive(g.id)}
            className={
              g.id === group?.id
                ? 'rounded-full border border-accent bg-accent px-3 py-[5px] text-[12px] font-semibold text-accent-ink'
                : 'rounded-full border border-line bg-surface px-3 py-[5px] text-[12px] font-medium text-ink-muted hover:border-line-strong hover:text-ink'
            }
          >
            {g.name}
            <span className="num ml-1.5 text-[10px] opacity-70">{g.instrumentIds.length}</span>
          </button>
        ))}
        <NewGroupButton />
        {group ? <GroupActions group={group} /> : null}
      </div>

      {loading ? <Skeleton rows={5} /> : null}
      {error ? <ErrorState title={error} onRetry={() => void useUserData.getState().load()} /> : null}

      <Block flush>
        {!group || ids.length === 0 ? (
          <EmptyState title={hint ? t('watchlist.empty', { mod: hint }) : t('watchlist.emptyTouch')} action={<AddSymbol groupId={group?.id ?? null} compact />} />
        ) : view === 'compact' ? (
          <div className="grid grid-cols-2 gap-px bg-line p-px sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
            {rows.map((snap) => (
              <CompactCell key={snap.instrument.id} snapshot={snap} />
            ))}
          </div>
        ) : (
          <WatchlistTable rows={rows} group={group} sortKey={sortKey} />
        )}
        {missing.length ? (
          <p className="border-t border-line px-3 py-1.5 text-[10.5px] text-[var(--t-warn)]">
            {missing.length} {locale === 'zh' ? '个代码尚未取得数据（首次加载或数据源不可用）' : 'symbols have not returned data yet (first load, or the feed is unavailable)'}
          </p>
        ) : null}
      </Block>
    </Page>
  );
}

function WatchlistTable({ rows, group, sortKey }: { rows: NonNullable<ReturnType<typeof useLive.getState>['snapshots'][string]>[]; group: WatchlistGroup; sortKey: SortKey }) {
  const { t, locale } = useI18n();
  const reorder = useUserData((s) => s.reorder);
  const reorderPinned = useUserData((s) => s.reorderPinned);
  const dragId = useRef<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);

  const onDrop = useCallback(
    (targetId: string) => {
      const source = dragId.current;
      dragId.current = null;
      setOverId(null);
      if (!source || source === targetId || sortKey !== 'manual') return;
      const ids = [...group.instrumentIds];
      const from = ids.indexOf(source);
      const to = ids.indexOf(targetId);
      if (from < 0 || to < 0) return;
      ids.splice(to, 0, ...ids.splice(from, 1));
      void reorder(group.id, ids);
    },
    [group, reorder, sortKey],
  );

  /**
   * Dragging is a mouse gesture: HTML5 drag events do not fire from a finger,
   * so the same move is offered as two buttons that a touch screen and a
   * keyboard can both use.
   *
   * A row moves inside its own group — pinned rows among pinned rows, the rest
   * among the rest — because the groups are drawn one above the other. A move
   * across that boundary would change nothing a reader can see, so the button
   * is disabled there and says why instead of pretending to work.
   */
  const onMove = useCallback(
    (id: string, neighbourId: string, withinPinned: boolean) => {
      if (sortKey !== 'manual') return;
      const ids = [...(withinPinned ? group.pinned : group.instrumentIds)];
      const from = ids.indexOf(id);
      const to = ids.indexOf(neighbourId);
      if (from < 0 || to < 0) return;
      ids.splice(to, 0, ...ids.splice(from, 1));
      void (withinPinned ? reorderPinned(group.id, ids) : reorder(group.id, ids));
    },
    [group, reorder, reorderPinned, sortKey],
  );

  return (
    <div className="overflow-x-auto">
      <table data-testid="watchlist-table" className="stack-narrow w-full min-[920px]:min-w-[840px] border-collapse text-[12.5px]">
        <thead>
          <tr className="border-b border-line text-left text-[10px] uppercase tracking-[0.06em] text-ink-faint">
            <th className="w-[26px] px-2 py-2" />
            <th className="px-3 py-2 font-medium">{t('common.symbol')}</th>
            <th className="px-3 py-2 font-medium">{t('common.name')}</th>
            <th className="px-3 py-2 font-medium">{t('common.market')}</th>
            <th className="px-3 py-2 text-right font-medium">{t('common.price')}</th>
            <th className="px-3 py-2 text-right font-medium">{t('common.change')}</th>
            <th className="px-3 py-2 text-right font-medium">{t('common.changePct')}</th>
            <th className="px-3 py-2 text-right font-medium">{t('detail.volume')}</th>
            <th className="px-3 py-2 font-medium">{t('common.status')}</th>
            <th className="w-[104px] px-2 py-2" />
          </tr>
        </thead>
        <tbody>
          {rows.map((snap, index) => {
            const pinned = group.pinned.includes(snap.instrument.id);
            const above = rows[index - 1];
            const below = rows[index + 1];
            const abovePinned = above ? group.pinned.includes(above.instrument.id) : false;
            const belowPinned = below ? group.pinned.includes(below.instrument.id) : false;
            const manual = sortKey === 'manual';
            const canUp = manual && Boolean(above) && abovePinned === pinned;
            const canDown = manual && Boolean(below) && belowPinned === pinned;
            // A move that cannot happen says why, in the tooltip and to a
            // screen reader.
            const upLabel: StringKey = canUp
              ? 'watchlist.moveUp'
              : !above
                ? pinned
                  ? 'watchlist.moveUp.firstPinned'
                  : 'watchlist.moveUp.first'
                : 'watchlist.moveUp.pinnedAbove';
            const downLabel: StringKey = canDown
              ? 'watchlist.moveDown'
              : !below
                ? pinned
                  ? 'watchlist.moveDown.lastPinned'
                  : 'watchlist.moveDown.last'
                : 'watchlist.moveDown.unpin';
            return (
              <tr
                key={snap.instrument.id}
                draggable={sortKey === 'manual'}
                onDragStart={() => {
                  dragId.current = snap.instrument.id;
                }}
                onDragOver={(e) => {
                  if (!dragId.current) return;
                  e.preventDefault();
                  setOverId(snap.instrument.id);
                }}
                onDragLeave={() => setOverId((prev) => (prev === snap.instrument.id ? null : prev))}
                onDrop={() => onDrop(snap.instrument.id)}
                className={
                  overId === snap.instrument.id
                    ? 'border-b border-line bg-accent-soft'
                    : 'border-b border-line-faint last:border-b-0 hover:bg-surface-alt'
                }
              >
                <td className="px-2 py-[5px] text-ink-faint">
                  {sortKey === 'manual' ? <GripVertical size={13} className="cursor-grab" aria-hidden /> : null}
                </td>
                <td className="px-3 py-[5px]">
                  <Link href={`/stocks/${encodeURIComponent(snap.instrument.id)}`} className="num font-semibold text-ink no-underline hover:text-accent">
                    {snap.instrument.displaySymbol}
                  </Link>
                  {pinned ? <Pin size={10} className="ml-1 inline text-accent" aria-hidden /> : null}
                </td>
                <td className="max-w-[220px] truncate px-3 py-[5px] text-ink-secondary">{displayName(snap.instrument, locale)}</td>
                <td className="px-3 py-[5px] text-[11px] text-ink-muted">{marketName(locale, snap.instrument.market)}</td>
                <td className="px-3 py-[5px] text-right"><PriceText snapshot={snap} /></td>
                <td className="px-3 py-[5px] text-right num text-[11.5px] text-ink-muted">
                  {snap.quote?.change !== null && snap.quote?.change !== undefined ? formatSigned(snap.quote.change) : '—'}
                </td>
                <td className="px-3 py-[7px] text-right"><ChangeText snapshot={snap} variant="pill" /></td>
                <td className="num px-3 py-[5px] text-right text-[11.5px] text-ink-muted">{formatVolume(snap.quote?.volume, locale)}</td>
                <td className="px-3 py-[5px]">
                  <div className="flex items-center gap-1.5">
                    <StateBadge status={snap.status} />
                  </div>
                  {snap.quote || !snap.issue ? (
                    <QualityBadge snapshot={snap} className="mt-0.5" />
                  ) : (
                    <p className="mt-0.5 truncate text-[10px] text-ink-faint" title={snap.issue.message}>{missingQuoteLabel(t, snap.issue)}</p>
                  )}
                </td>
                <td className="px-2 py-[5px]">
                  <RowActions
                    groupId={group.id}
                    instrumentId={snap.instrument.id}
                    symbol={snap.instrument.displaySymbol}
                    pinned={pinned}
                    showMoves={manual}
                    canUp={canUp}
                    canDown={canDown}
                    upLabel={upLabel}
                    downLabel={downLabel}
                    onUp={() => above && onMove(snap.instrument.id, above.instrument.id, pinned)}
                    onDown={() => below && onMove(snap.instrument.id, below.instrument.id, pinned)}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Pin and remove are toggles and deletes behind a tap, so each row owns one
 * in-flight guard: a double tap on a touch screen must not unpin what the
 * first tap pinned, or answer 404 for a row that is already gone.
 */
function RowActions({
  groupId,
  instrumentId,
  symbol,
  pinned,
  showMoves,
  canUp,
  canDown,
  upLabel,
  downLabel,
  onUp,
  onDown,
}: {
  groupId: string;
  instrumentId: string;
  symbol: string;
  pinned: boolean;
  showMoves: boolean;
  canUp: boolean;
  canDown: boolean;
  upLabel: StringKey;
  downLabel: StringKey;
  onUp: () => void;
  onDown: () => void;
}) {
  const { t } = useI18n();
  const pin = useUserData((s) => s.togglePin);
  const remove = useUserData((s) => s.removeSymbol);
  const { pending, run } = usePendingAction();
  const [confirmOpen, setConfirmOpen] = useState(false);
  // 20px is a mouse target; a fingertip gets 30px.
  const action = 'flex h-[20px] w-[20px] items-center justify-center rounded-[2px] text-ink-faint hover:bg-surface-inset hover:text-ink disabled:opacity-50 [@media(pointer:coarse)]:h-[30px] [@media(pointer:coarse)]:w-[30px]';
  return (
    <div className="flex items-center justify-end gap-1">
      {showMoves ? (
        <>
          <button type="button" disabled={pending || !canUp} onClick={() => void run(onUp)} title={t(upLabel)} aria-label={t(upLabel)} className={action}>
            <ChevronUp size={12} />
          </button>
          <button type="button" disabled={pending || !canDown} onClick={() => void run(onDown)} title={t(downLabel)} aria-label={t(downLabel)} className={action}>
            <ChevronDown size={12} />
          </button>
        </>
      ) : null}
      <button
        type="button"
        disabled={pending}
        onClick={() => void run(() => pin(groupId, instrumentId))}
        title={pinned ? t('watchlist.unpin') : t('watchlist.pin')}
        aria-label={pinned ? t('watchlist.unpin') : t('watchlist.pin')}
        className={action}
      >
        <Pin size={12} />
      </button>
      <button
        type="button"
        disabled={pending}
        onClick={() => setConfirmOpen(true)}
        title={t('watchlist.remove')}
        aria-label={t('watchlist.remove')}
        className={`${action} hover:text-[var(--t-down)]`}
      >
        <Trash2 size={12} />
      </button>
      <ConfirmDialog
        open={confirmOpen}
        title={t('watchlist.removeConfirmTitle')}
        body={t('watchlist.removeConfirm', { symbol })}
        confirmLabel={t('watchlist.remove')}
        cancelLabel={t('common.cancel')}
        onClose={() => setConfirmOpen(false)}
        onConfirm={() => {
          setConfirmOpen(false);
          void run(() => remove(groupId, instrumentId));
        }}
      />
    </div>
  );
}

function CompactCell({ snapshot }: { snapshot: NonNullable<ReturnType<typeof useLive.getState>['snapshots'][string]> }) {
  const { t, locale } = useI18n();
  return (
    <Link
      href={`/stocks/${encodeURIComponent(snapshot.instrument.id)}`}
      className="flex flex-col gap-1.5 bg-surface p-3 no-underline hover:bg-surface-alt"
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="num text-[11.5px] font-semibold text-ink">{snapshot.instrument.displaySymbol}</span>
        <Sparkline values={snapshot.sparkline} direction={directionOf(snapshot.quote)} width={40} height={12} />
      </div>
      <span className="truncate text-[10.5px] text-ink-faint">{displayName(snapshot.instrument, locale)}</span>
      {/* The card has no badge row, so the missing value would otherwise be a
          lone dash: the same one short sentence the table and the board use. */}
      {!snapshot.quote && snapshot.issue ? (
        <span className="truncate text-[10px] text-ink-faint" title={snapshot.issue.message}>{missingQuoteLabel(t, snapshot.issue)}</span>
      ) : null}
      <div className="flex items-baseline justify-between gap-2">
        <PriceText snapshot={snapshot} size="sm" />
        <ChangeText snapshot={snapshot} variant="pill" size="xs" />
      </div>
    </Link>
  );
}

function AddSymbol({ groupId, compact = false }: { groupId: string | null; compact?: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const add = useUserData((s) => s.addSymbol);
  const { run } = usePendingAction();
  return (
    <>
      <Button size="sm" variant={compact ? 'default' : 'primary'} onClick={() => setOpen(true)} disabled={!groupId}>
        <Plus size={12} /> {t('watchlist.add')}
      </Button>
      <Picker
        open={open}
        onClose={() => setOpen(false)}
        onPick={(id) => {
          if (!groupId) return;
          void run(async () => {
            const ok = await add(groupId, id);
            if (ok) setOpen(false);
          });
        }}
      />
    </>
  );
}

/** Shared instrument picker, search-backed with full result metadata. */
export function Picker({ open, onClose, onPick, title }: { title?: string; open: boolean; onClose: () => void; onPick: (id: string) => void }) {
  const { t, locale } = useI18n();
  const [query, setQuery] = useState('');
  const ime = useImeComposition();
  const [cursor, setCursor] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const { result, error, loading, retry } = useInstrumentSearch(query, { enabled: open, delayMs: 200, composing: ime.composing });


  const choose = (id: string) => {
    onPick(id);
    setQuery('');
    setCursor(0);
  };
  return (
    <Modal open={open} onClose={() => { setQuery(''); setCursor(0); onClose(); }} title={title ?? t('watchlist.add')} width={560}>
      <div data-testid="symbol-picker" className="flex flex-col gap-2">
        <div className="flex items-center gap-2 rounded-[var(--t-radius-sm)] border border-line bg-surface px-2">
          <Search size={13} className="text-ink-faint" />
          <input
            autoFocus
            value={query}
            onChange={(e) => { setQuery(e.target.value); setCursor(0); }}
            onKeyDown={(e) => {
              const rows = result?.results;
              if (ime.isComposingEvent(e) || !rows?.length) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                if (!e.repeat && rows[cursor]) choose(rows[cursor].instrument.id);
              } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const next = (cursor + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
                setCursor(next);
                list.current?.children[next]?.scrollIntoView({ block: 'nearest' });
              }
            }}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
            placeholder={t('search.placeholder')}
            aria-label={t('search.placeholder')}
            className="min-w-0 h-[36px] flex-1 bg-transparent text-[13px] outline-none placeholder:text-ink-faint"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label={t('search.clear')}
              className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[2px] text-[17px] leading-none text-ink-faint hover:text-ink"
            >
              ×
            </button>
          ) : null}
        </div>
        {loading ? <Skeleton rows={5} /> : null}
        {error ? (
          <p role="alert" className="flex flex-wrap items-center gap-2 text-[12px] text-down">
            <span>{t('search.error', { msg: error })}</span>
            <Button size="sm" onClick={retry}>{t('common.retry')}</Button>
          </p>
        ) : null}
        <div ref={list} className="max-h-[320px] overflow-y-auto">
          {(result?.results ?? []).map((row, index) => (
            <button
              key={row.instrument.id}
              type="button"
              data-picker-row={row.instrument.id}
              aria-current={index === cursor ? 'true' : undefined}
              onClick={() => choose(row.instrument.id)}
              className="flex w-full items-center gap-3 border-b border-line-faint px-2 py-2 text-left last:border-b-0 hover:bg-surface-alt aria-current:bg-accent-soft"
            >
              <span className="num w-[76px] shrink-0 text-[12px] font-semibold text-ink">{row.instrument.displaySymbol}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12px] text-ink-secondary">{displayName(row.instrument, locale)}</span>
                <span className="block truncate text-[10.5px] text-ink-faint">
                  {marketName(locale, row.instrument.market)} · {row.instrument.exchange} · {row.instrument.currency}
                </span>
              </span>
              <span className="min-w-[64px] shrink-0 whitespace-nowrap text-right"><PriceText snapshot={{ instrument: row.instrument, quote: row.quote, status: row.status ?? undefined } as never} size="sm" /></span>
            </button>
          ))}
          {result && !result.results.length && !loading && !ime.composing ? <p className="px-2 py-4 text-center text-[12px] text-ink-muted">{t('search.noResults', { q: query })}</p> : null}
        </div>
      </div>
    </Modal>
  );
}

function NewGroupButton() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const { pending, run } = usePendingAction();
  const error = useUserData((s) => s.error);
  const create = useUserData((s) => s.createGroup);
  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        <Plus size={12} /> {t('watchlist.newGroup')}
      </Button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={t('watchlist.newGroup')}
        footer={
          <>
            <Button size="sm" onClick={() => setOpen(false)}>{t('common.cancel')}</Button>
            <Button
              size="sm"
              variant="primary"
              disabled={pending}
              onClick={() => {
                if (!name.trim()) return;
                void run(async () => {
                  const ok = await create(name.trim());
                  if (ok) { setName(''); setOpen(false); }
                });
              }}
            >
              {t('common.save')}
            </Button>
          </>
        }
      >
        <label className="flex flex-col gap-1">
          <span className="text-[11px] uppercase tracking-[0.06em] text-ink-muted">{t('watchlist.groupName')}</span>
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="h-[30px] rounded-[var(--t-radius-sm)] border border-line bg-surface px-2 text-[13px] outline-none focus:border-accent"
          />
        </label>
        {error ? <p role="alert" className="mt-2 text-[12px] text-[var(--t-down)]">{error}</p> : null}
      </Modal>
    </>
  );
}

function GroupActions({ group }: { group: WatchlistGroup }) {
  const { t } = useI18n();
  const { pending, run } = usePendingAction();
  const error = useUserData((s) => s.error);
  const rename = useUserData((s) => s.renameGroup);
  const del = useUserData((s) => s.deleteGroup);
  const [open, setOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [name, setName] = useState(group.name);
  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => { setName(group.name); setOpen(true); }}>
        {t('watchlist.renameGroup')}
      </Button>
      {!group.builtin ? (
        <>
          <Button
            size="sm"
            variant="danger"
            onClick={() => setConfirmOpen(true)}
          >
            {t('watchlist.deleteGroup')}
          </Button>
          <ConfirmDialog
            open={confirmOpen}
            title={t('watchlist.deleteGroup')}
            body={t('watchlist.confirmDeleteGroup')}
            confirmLabel={t('common.delete')}
            cancelLabel={t('common.cancel')}
            onClose={() => setConfirmOpen(false)}
            onConfirm={async () => {
              setConfirmOpen(false);
              await del(group.id);
            }}
          />
        </>
      ) : null}
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={t('watchlist.renameGroup')}
        footer={
          <>
            <Button size="sm" onClick={() => setOpen(false)}>{t('common.cancel')}</Button>
            <Button
              size="sm"
              variant="primary"
              disabled={pending}
              onClick={() => {
                void run(async () => {
                  const ok = await rename(group.id, name);
                  if (ok) setOpen(false);
                });
              }}
            >
              {t('common.save')}
            </Button>
          </>
        }
      >
        <input
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="h-[30px] w-full rounded-[var(--t-radius-sm)] border border-line bg-surface px-2 text-[13px] outline-none focus:border-accent"
        />
        {error ? <p role="alert" className="mt-2 text-[12px] text-[var(--t-down)]">{error}</p> : null}
      </Modal>
    </>
  );
}

function formatSigned(value: number): string {
  const abs = Math.abs(value);
  const digits = abs >= 1000 ? 2 : abs >= 1 ? 2 : 4;
  const sign = value > 0 ? '+' : value < 0 ? '−' : '';
  return `${sign}${abs.toFixed(digits)}`;
}
