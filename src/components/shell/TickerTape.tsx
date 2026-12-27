'use client';
import { stockHref } from '@/components/quote';
import { directionGlyph,directionOf,formatPercent,formatPrice } from '@/lib/format';
import { useDocumentHidden,useMediaQuery } from '@/lib/hooks';
import { useI18n } from '@/lib/i18n-context';
import { useInterest } from '@/lib/useInterest';
import { ALL_INDEX_IDS } from '@/server/instruments';
import { useLive } from '@/stores/live';
import { usePrefs } from '@/stores/prefs';
import { Pause,Play } from 'lucide-react';
import Link from 'next/link';
import { memo,useMemo } from 'react';

/**
 * The tape. It is the most characteristic surface of a market terminal, so it
 * earns a permanent row — but it is slow, hairline-bordered, pauses on hover,
 * and never re-renders the whole strip: each item is memoised on its own quote.
 *
 * Every item opens the instrument it names. The second copy of the strip exists
 * only to make the loop seamless, so it is hidden from assistive technology and
 * taken out of the tab order. Whether the strip is shown at all is a stored
 * preference: closing it must not be undone by the next reload, and Settings
 * brings it back.
 *
 * A moving link is hard to hit with a finger, so the strip can be stopped with
 * a control that stays visible on a touch screen. Stopping it is a stored
 * choice too, independent of hiding it. Where the reader asked for reduced
 * motion the strip never moves and the control would do nothing, so it is not
 * offered.
 */
export function TickerTape() {
  const { t } = useI18n();
  const snapshots = useLive((s) => s.snapshots);
  const visible = usePrefs((s) => s.tickerTapeVisible);
  const paused = usePrefs((s) => s.tickerTapePaused);
  const setPref = usePrefs((s) => s.set);
  const hidden = useDocumentHidden();
  const reduceMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  useInterest(ALL_INDEX_IDS);

  const items = useMemo(
    () => ALL_INDEX_IDS.map((id) => snapshots[id]).filter((s): s is NonNullable<typeof s> => Boolean(s?.quote)),
    [snapshots],
  );

  if (!visible || items.length < 4) return null;

  return (
    <div
      className="tape-host relative flex h-[26px] shrink-0 items-center overflow-hidden border-b border-line bg-surface"
      data-paused={hidden || paused ? 'true' : undefined}
      aria-label={t('shell.indexTape')}
    >
      <div className="tape-track items-center" role="presentation">
        {[0, 1].map((copy) => (
          <div key={copy} className="flex items-center" aria-hidden={copy === 1 ? true : undefined}>
            {items.map((snap) => (
              <TapeItem key={`${copy}-${snap.instrument.id}`} snapshot={snap} duplicate={copy === 1} />
            ))}
          </div>
        ))}
      </div>
      {/* Hover reveals the controls on a desktop; a touch device has no hover,
          so they stay visible there instead of being invisible tap targets.
          Keyboard focus reveals them too, which is why the group uses
          focus-within rather than per-button focus. */}
      <div className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-1 opacity-0 transition-opacity focus-within:opacity-100 [.tape-host:hover_&]:opacity-100 [@media(pointer:coarse)]:opacity-100">
        {reduceMotion ? null : (
          <button
            type="button"
            onClick={() => setPref('tickerTapePaused', !paused)}
            // A toggle button keeps one label and reports its state through
            // aria-pressed; the tooltip names the action a click will take.
            aria-pressed={paused}
            aria-label={t('shell.pauseTape')}
            title={paused ? t('shell.resumeTape') : t('shell.pauseTape')}
            data-testid="tape-pause"
            className="flex h-[24px] w-[24px] items-center justify-center rounded-[2px] border border-line bg-surface text-ink-faint hover:text-ink"
          >
            {paused ? <Play size={11} aria-hidden /> : <Pause size={11} aria-hidden />}
          </button>
        )}
        <button
          type="button"
          onClick={() => setPref('tickerTapeVisible', false)}
          className="flex h-[24px] w-[24px] items-center justify-center rounded-[2px] border border-line bg-surface text-[11px] leading-none text-ink-faint hover:text-ink"
          aria-label={t('shell.hideTape')}
          data-testid="tape-hide"
        >
          ×
        </button>
      </div>
    </div>
  );
}

const TapeItem = memo(function TapeItem({ snapshot, duplicate }: { snapshot: NonNullable<ReturnType<typeof useLive.getState>['snapshots'][string]>; duplicate: boolean }) {
  const { locale } = useI18n();
  const quote = snapshot.quote;
  if (!quote || !Number.isFinite(quote.last)) return null;
  const dir = directionOf(quote);
  const color = dir === 'up' ? 'var(--t-up)' : dir === 'down' ? 'var(--t-down)' : 'var(--t-flat)';
  return (
    <Link
      href={stockHref(snapshot.instrument)}
      // A seamless-loop copy must not become a second keyboard stop or a
      // second announcement of the same instrument.
      aria-hidden={duplicate ? true : undefined}
      tabIndex={duplicate ? -1 : undefined}
      className="flex h-full items-center gap-1.5 whitespace-nowrap border-r border-line-faint px-3 text-[11px] no-underline hover:bg-surface-alt"
    >
      <span className="font-medium text-ink-secondary">{snapshot.instrument.displaySymbol}</span>
      <span className="num text-ink">{formatPrice(quote.last, snapshot.instrument, locale, { symbol: false })?.text}</span>
      <span className="num" style={{ color }}>
        {directionGlyph(dir, 'intl')}
        {formatPercent(quote.changePercent, locale)}
      </span>
    </Link>
  );
});
