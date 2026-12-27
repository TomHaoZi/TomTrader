'use client';
import { Kbd } from '@/components/ui';
import { cn } from '@/lib/cn';
import { useNow,useShortcutModifier } from '@/lib/hooks';
import { buildClock } from '@/server/clockClient';
import { formatClock } from '@/lib/format';
import { marketName } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n-context';
import { EXCHANGES } from '@/server/exchanges';
import type { ExchangeCode } from '@/server/types';
import { useLive } from '@/stores/live';
import { usePrefs } from '@/stores/prefs';
import { Moon,PanelRightOpen,Search,Settings,Sun } from 'lucide-react';
import Link from 'next/link';
import { useMemo } from 'react';

/**
 * Top bar. 44px, three zones: identity, search, live-status.
 *
 * The status cluster answers the three questions a terminal user asks first:
 * is my data moving, how many venues are open, and what time is it where the
 * market I care about lives.
 */
export function TopBar() {
  const { t, locale, resolvedTheme, localZone } = useI18n();
  const theme = usePrefs((s) => s.theme);
  const set = usePrefs((s) => s.set);
  const connection = useLive((s) => s.connection);
  const shortcut = useShortcutModifier();
  const panelOpen = usePrefs((s) => s.contextPanelOpen);
  const clock = useNow();
  const clockBucket = clock === null ? null : Math.floor(clock / 30_000);
  // Venue state is independent of which quote rows this route subscribes to.
  // A stock-detail page with no index snapshots must not say all markets closed.
  const openVenues = useMemo(() => {
    const rows = clockBucket === null ? [] : buildClock(clockBucket * 30_000);
    return { open: rows.filter((row) => row.state === 'open').length, total: rows.length };
  }, [clockBucket]);

  const connectionTone =
    connection === 'open' ? 'bg-[var(--t-up)]' : connection === 'paused' ? 'bg-[var(--t-warn)]' : connection === 'connecting' ? 'bg-[var(--t-flat)]' : 'bg-[var(--t-down)]';
  const connectionLabel =
    connection === 'open'
      ? t('shell.connected')
      : connection === 'connecting'
        ? t('shell.reconnecting')
        : connection === 'paused'
          ? t('shell.paused')
          : connection === 'backoff'
            ? t('shell.reconnecting')
            : t('shell.offline');

  return (
    <header className="flex h-[46px] shrink-0 items-center gap-3 border-b border-line bg-surface px-3">
      <div className="flex items-center gap-2.5">
        <Wordmark />
        <span className="hidden text-[11.5px] text-ink-faint lg:inline">{t('app.tagline')}</span>
      </div>

      <Link
        href="/search"
        className="group ml-2 hidden h-[32px] min-w-0 flex-1 items-center gap-2 rounded-full border border-transparent bg-surface-inset px-3 text-[12.5px] text-ink-muted hover:border-line-strong hover:bg-surface md:flex lg:max-w-[440px]"
        aria-label={t('search.title')}
      >
        <Search size={14} className="shrink-0" />
        <span className="truncate">{t('shell.searchPlaceholder')}</span>
        {shortcut ? (
          <span className="ml-auto hidden items-center gap-1 sm:flex">
            <Kbd>{shortcut === 'meta' ? '⌘' : 'Ctrl'}</Kbd>
            <Kbd>K</Kbd>
          </span>
        ) : null}
      </Link>

      <div className="ml-auto flex items-center gap-2.5">
        {/* Touch affordance for search. The full search box only renders from
            `md` up; on phones it is hidden, but /search is explicitly built as
            the keyboard-less entry point — so expose it as an icon button. */}
        <Link
          href="/search"
          className="flex h-[30px] w-[30px] items-center justify-center rounded-full border border-transparent text-ink-muted hover:bg-surface-inset hover:text-ink md:hidden"
          aria-label={t('search.title')}
          title={t('shell.searchPlaceholder')}
        >
          <Search size={16} />
        </Link>

        <div className="hidden items-center gap-1.5 text-[11px] text-ink-muted sm:flex" title={t('overview.subtitle', { open: openVenues.open, total: openVenues.total, at: '' }).trim()}>
          <span className={cn('led', openVenues.open > 0 && 'pulse-dot')} style={{ background: openVenues.open ? 'var(--t-up)' : 'var(--t-flat)' }} />
          <span className="num">
            {openVenues.total === 0 ? t('common.loading') : openVenues.open === 0
              ? t('status.allClosed')
              : openVenues.open === 1
                ? t('status.oneOpen')
                : t('status.marketsOpen', { n: openVenues.open })}
          </span>
        </div>

        <div className="hidden items-center gap-1.5 xl:flex" title={clock === null ? '' : formatClock(clock, localZone, locale, { seconds: true })}>
          <span className="num text-[11px] tabular-nums text-ink-secondary">{clock === null ? '—' : formatClock(clock, localZone, locale)}</span>
          <span className="text-[10px] uppercase text-ink-faint">{localZone.split('/').pop()?.replace(/_/g, ' ')}</span>
        </div>

        <div className="flex items-center gap-1.5 rounded-full border border-line bg-surface-alt px-2.5 py-[4px]" data-testid="connection-pill" title={`${connectionLabel} · ${t('settings.providers')}`}>
          <span className={cn('led', connection === 'open' && 'pulse-dot', connectionTone)} />
          <span className="hidden text-[11px] text-ink-muted sm:inline">{connectionLabel}</span>
        </div>

        {/* The panel's own close button is the only other control for it, so
            without this a hidden panel could never come back. */}
        {!panelOpen ? (
          <button
            type="button"
            onClick={() => set('contextPanelOpen', true)}
            className="hidden h-[30px] w-[30px] items-center justify-center rounded-full border border-transparent text-ink-muted hover:bg-surface-inset hover:text-ink xl:flex"
            aria-label={t('shell.showPanel')}
            title={t('shell.showPanel')}
          >
            <PanelRightOpen size={15} />
          </button>
        ) : null}

        <button
          type="button"
          onClick={() => set('theme', resolvedTheme === 'dark' ? 'light' : 'dark')}
          className="flex h-[30px] w-[30px] items-center justify-center rounded-full border border-transparent text-ink-muted hover:bg-surface-inset hover:text-ink"
          aria-label={t('settings.theme')}
          title={theme === 'system' ? t('settings.theme.system') : t('settings.theme')}
        >
          {resolvedTheme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
        </button>

        <Link
          href="/settings"
          className="flex h-[30px] w-[30px] items-center justify-center rounded-full border border-transparent text-ink-muted hover:bg-surface-inset hover:text-ink"
          aria-label={t('nav.settings')}
        >
          <Settings size={15} />
        </Link>
      </div>
    </header>
  );
}

function Wordmark() {
  return (
    <Link href="/" className="flex items-center gap-2 no-underline" aria-label="TomTrader">
      <span aria-hidden className="flex h-[24px] w-[24px] items-center justify-center rounded-[8px] bg-accent shadow-[0_4px_10px_-4px_rgba(255,106,0,0.7)]">
        {/* The mark is a two-bar candlestick: subject matter, not decoration. */}
        <svg width="13" height="13" viewBox="0 0 11 11" fill="none" aria-hidden>
          <rect x="1.4" y="3.2" width="2.4" height="5.4" fill="#ffffff" />
          <rect x="2.4" y="1.4" width="0.5" height="8.2" fill="#ffffff" />
          <rect x="6.2" y="1.6" width="2.4" height="6.2" fill="#ffffff" opacity="0.78" />
          <rect x="7.2" y="0.6" width="0.5" height="8.8" fill="#ffffff" opacity="0.78" />
        </svg>
      </span>
      <span className="text-[15px] font-bold tracking-[-0.02em] text-ink">TomTrader</span>
    </Link>
  );
}

export function venueLabel(code: ExchangeCode, locale: 'en' | 'zh'): string {
  const info = EXCHANGES[code];
  return locale === 'zh' ? info.nameZh : info.name;
}

export function marketLabelFor(code: ExchangeCode, locale: 'en' | 'zh'): string {
  const map: Partial<Record<ExchangeCode, string>> = { XNYS: 'US', XNAS: 'US', ARCX: 'US', CNE: 'CN', XSHE: 'CN', HKEX: 'HK', XTKS: 'JP', KRX: 'KR', TWSE: 'TW', NSE: 'IN', BSE: 'IN', ASX: 'AU', XETRA: 'DE', XEUR: 'EU', XLON: 'GB', XPAF: 'FR', BVMF: 'BR' };
  const market = map[code];
  return market ? marketName(locale, market) : venueLabel(code, locale);
}
