'use client';
import { Page } from '@/components/Page';
import { ChangeText,PriceText,StateBadge,displayName } from '@/components/quote';
import { EmptyState,ErrorState,Spinner } from '@/components/ui';
import { useImeComposition } from '@/lib/hooks';
import { assetLabel,marketName } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n-context';
import { useInstrumentSearch } from '@/lib/useInstrumentSearch';
import Link from 'next/link';
import { useRouter,useSearchParams } from 'next/navigation';
import { useRef,useState } from 'react';

/**
 * `/search?q=` exists for three reasons: a keyboard-less entry point on touch,
 * a shareable result URL, and a fallback if the ⌘K palette is unavailable.
 */
export function SearchServerPage() {
  const { t, locale } = useI18n();
  const router = useRouter();
  const params = useSearchParams();
  const q = params.get('q') ?? '';
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [typed, setTyped] = useState<{ q: string; nonEmpty: boolean } | null>(null);
  const ime = useImeComposition();
  // The URL is the query. One request per `q`, cancelled when it changes, so a
  // slow answer for the previous query can never overwrite this one.
  const { result, error, loading, retry } = useInstrumentSearch(q, { delayMs: 0 });
  // The box is uncontrolled and keyed by `q`, so back and forward put the
  // URL's query back in it without an effect that would fight the typist.
  const hasText = typed && typed.q === q ? typed.nonEmpty : q !== '';

  return (
    <Page
      title={t('search.title')}
      subtitle={result ? `${result.results.length} · ${t(`search.source.${result.source}`)} · ${result.tookMs}ms` : undefined}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          // Enter that commits an IME candidate is not a submit.
          if (ime.composing) return;
          const next = (inputRef.current?.value ?? '').trim();
          if (!next) return;
          router.push(`/search?q=${encodeURIComponent(next)}`);
        }}
        className="flex gap-2"
      >
        <div className="relative flex-1">
          <input
            key={q}
            ref={inputRef}
            autoFocus
            defaultValue={q}
            onChange={(e) => setTyped({ q, nonEmpty: e.target.value !== '' })}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && ime.isComposingEvent(e)) e.preventDefault();
            }}
            placeholder={t('search.placeholder')}
            aria-label={t('search.placeholder')}
            className="h-[40px] w-full rounded-[var(--t-radius-sm)] border border-line bg-surface pl-2.5 pr-10 text-[14px] outline-none focus:border-accent"
          />
          {hasText ? (
            <button
              type="button"
              onClick={() => {
                if (inputRef.current) {
                  inputRef.current.value = '';
                  inputRef.current.focus();
                }
                setTyped({ q, nonEmpty: false });
              }}
              aria-label={t('search.clear')}
              className="absolute right-1 top-1/2 flex h-[32px] w-[32px] -translate-y-1/2 items-center justify-center rounded-[2px] text-[18px] leading-none text-ink-faint hover:text-ink"
            >
              ×
            </button>
          ) : null}
        </div>
        <button type="submit" className="h-[40px] shrink-0 rounded-[var(--t-radius-sm)] border border-accent bg-accent px-4 text-[13px] font-medium text-accent-ink">
          {t('search.submit')}
        </button>
      </form>
      {result?.degraded && result.results.length ? <p data-search-degraded className="text-[10.5px] text-[var(--t-warn)]">{t('search.remoteUnavailable')}</p> : null}

      {loading ? <Spinner label={t('search.loading')} /> : null}
      {error && !loading ? <ErrorState title={t('search.error', { msg: error })} onRetry={retry} /> : null}
      {!loading && !error && q && result && !result.results.length ? (
        <EmptyState title={t('search.noResults', { q })} body={t('search.noResultsHint')} />
      ) : null}
      {result?.issue ? <p className="text-[11px] text-[var(--t-warn)]">{t('search.error', { msg: result.issue })}</p> : null}

      <div className="divide-y divide-line rounded-[var(--t-radius)] border border-line bg-surface">
        {(loading ? [] : result?.results ?? []).map((row) => (
          <Link key={row.instrument.id} href={`/stocks/${encodeURIComponent(row.instrument.id)}`} className="flex items-center gap-3 px-3 py-2 no-underline hover:bg-surface-alt">
            <div className="w-[80px] shrink-0">
              <p className="num text-[13px] font-semibold text-ink">{row.instrument.displaySymbol}</p>
              <p className="text-[10px] uppercase text-ink-faint">{assetLabel(locale, row.instrument.assetType)}</p>
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[12.5px] text-ink-secondary">{displayName(row.instrument, locale)}</p>
              <p className="truncate text-[10.5px] text-ink-faint">
                {marketName(locale, row.instrument.market)} · {row.instrument.exchange} · {row.instrument.currency}
              </p>
            </div>
            {row.status ? <StateBadge status={row.status} /> : null}
            <div className="min-w-[70px] shrink-0 whitespace-nowrap text-right"><PriceText snapshot={{ instrument: row.instrument, quote: row.quote, status: row.status ?? undefined } as never} /></div>
            <div className="min-w-[64px] shrink-0 whitespace-nowrap text-right"><ChangeText snapshot={{ instrument: row.instrument, quote: row.quote, status: row.status ?? undefined } as never} showGlyph={false} /></div>
          </Link>
        ))}
      </div>
    </Page>
  );
}
