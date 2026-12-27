'use client';
import { Block,Page } from '@/components/Page';
import { StateBadge } from '@/components/quote';
import { ErrorState,Spinner } from '@/components/ui';
import { api , ApiError } from '@/lib/api';
import { apiErrorText } from '@/lib/apiError';
import { formatClock,formatPrice } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { useI18n } from '@/lib/i18n-context';
import { useAsync } from '@/lib/useAsync';
import { useInterest } from '@/lib/useInterest';
import type { ExchangeCode } from '@/server/types';
import { useCallback } from 'react';

interface MarketsResponse {
  rows: {
    code: ExchangeCode;
    name: string;
    nameZh: string;
    country: string;
    countryZh: string;
    timezone: string;
    city: string;
    currency: string;
    sessions: { open: string; close: string }[];
    supportsExtendedHours: boolean;
    partialCalendar: boolean;
    partial: boolean;
    note: string | null;
    status: import('@/server/types').MarketStatus;
    headline: { id: string; name: string; quote: import('@/server/types').Quote | null }[];
    nextClosures: { date: string; name: string; nameZh: string; confidence: string }[];
  }[];
  calendarVersion: string;
  generatedAt: number;
}

/**
 * Markets reference: sessions in the venue's own clock, live status, the
 * headline index for each venue, and the next dates we believe it is closed —
 * each closure carrying its own confidence label rather than a blanket claim.
 */
export default function MarketsPage() {
  const now = useNow() ?? 0;
  const { t, locale, zoneOf } = useI18n();
  // A failed request must not render as a table with no venues.
  const load = useAsync(
    useCallback(async () => {
      const res = await api.markets();
      if (res.error) throw new ApiError(res.error, res.status);
      return res.data as MarketsResponse | null;
    }, []),
    [],
  );
  const rows = load.data?.rows ?? [];
  useInterest(rows.flatMap((r) => r.headline.map((h) => h.id)));

  return (
    <Page
      title={t('markets.title')}
      subtitle={
        load.data
          ? `${rows.length} venues · ${t('markets.calendar')} ${load.data.calendarVersion}`
          : load.loading
            ? t('common.loading')
            : t('common.error')
      }
    >
      {load.error ? <ErrorState title={t('common.error')} body={`${apiErrorText(load.status, locale)} (${load.error})`} onRetry={load.reload} /> : null}

      {load.error && !rows.length ? null : (
      <Block flush>
        {/* vc52 (portrait tablet, 720 CSS px): the 880 px table used to clip its
            two rightmost columns — calendar and currency — off-screen with no
            scroll affordance, and the session column wrapped mid-time. Wide
            screens keep the table; narrow and portrait screens get one card
            per venue with every field stacked vertically and nowrap times. */}
        <div className="min-[920px]:overflow-x-auto min-[920px]:block hidden">
          <table className="w-full min-w-[880px] border-collapse text-[12px]">
            <thead>
              <tr className="border-b border-line text-left text-[10px] uppercase tracking-[0.06em] text-ink-faint">
                <th className="px-3 py-2 font-medium">{t('markets.exchange')}</th>
                <th className="px-3 py-2 font-medium">{t('markets.status')}</th>
                <th className="px-3 py-2 font-medium">{t('markets.session')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('markets.headline')}</th>
                <th className="px-3 py-2 font-medium">{t('markets.calendar')}</th>
                <th className="px-3 py-2 font-medium">{t('markets.currency')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const zone = row.timezone;
                const lead = row.headline[0];
                return (
                  <tr key={row.code} className="border-b border-line-faint align-top last:border-b-0 hover:bg-surface-alt">
                    <td className="px-3 py-2">
                      <p className="font-medium text-ink">{locale === 'zh' ? row.nameZh : row.name}</p>
                      <p className="text-[10.5px] text-ink-faint">
                        {locale === 'zh' ? row.countryZh : row.country} · {row.city} · <span className="num">{zone}</span>
                      </p>
                      <p className="num text-[10.5px] text-ink-muted">{formatClock(now, zone, locale, { seconds: true })}</p>
                    </td>
                    <td className="px-3 py-2">
                      <StateBadge status={row.status} showReason />
                      <p className="num mt-1 text-[10.5px] text-ink-faint">
                        {row.status.nextOpenAt ? `${t('clock.nextOpen')} ${formatClock(row.status.nextOpenAt, zone, locale)}` : '—'}
                      </p>
                    </td>
                    <td className="num px-3 py-2 text-ink-secondary">
                      {row.sessions.map((s, i) => (
                        <div key={i}>
                          {s.open}–{s.close}
                        </div>
                      ))}
                      {row.supportsExtendedHours ? <div className="text-[10px] text-ink-faint">{locale === 'zh' ? '含盘前/盘后' : 'incl. pre/post'}</div> : null}
                    </td>
                    <td className="px-3 py-2 text-right">
                      {lead?.quote ? (
                        <>
                          <p className="num text-ink">{formatPrice(lead.quote.last, { assetType: 'index', currency: row.currency as never }, locale, { symbol: false })?.text}</p>
                          <p className="num text-[10.5px] text-ink-faint">{lead.name}</p>
                        </>
                      ) : (
                        <span className="text-[11px] text-ink-faint">{t('common.unavailable')}</span>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      {row.nextClosures.length === 0 ? (
                        <span className="text-[10.5px] text-ink-faint">{t('markets.noUpcoming')}</span>
                      ) : (
                        <ul className="space-y-0.5">
                          {row.nextClosures.slice(0, 3).map((c) => (
                            <li key={c.date} className="num text-[10.5px] text-ink-muted">
                              <span className="text-ink-secondary">{c.date}</span> {locale === 'zh' ? c.nameZh : c.name}
                              {c.confidence === 'best-effort' ? <span className="ml-1 text-[var(--t-warn)]">{t('markets.confidence.best-effort')}</span> : null}
                            </li>
                          ))}
                        </ul>
                      )}
                      {row.partialCalendar ? <p className="mt-1 text-[10px] text-[var(--t-warn)]">{row.note ?? t('markets.confidenceNote')}</p> : null}
                    </td>
                    <td className="num px-3 py-2 text-right text-ink-secondary">{row.currency}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="flex flex-col divide-y divide-line-faint min-[920px]:hidden">
          {rows.map((row) => {
            const zone = row.timezone;
            const lead = row.headline[0];
            return (
              <section key={row.code} data-market-card={row.code} className="flex flex-col gap-1.5 px-3 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-medium text-ink">{locale === 'zh' ? row.nameZh : row.name}</p>
                    <p className="text-[10.5px] text-ink-faint">
                      {locale === 'zh' ? row.countryZh : row.country} · {row.city} · <span className="num">{zone}</span>
                    </p>
                    <p className="num text-[10.5px] text-ink-muted">{formatClock(now, zone, locale, { seconds: true })}</p>
                  </div>
                  <StateBadge status={row.status} showReason />
                </div>
                <dl className="grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11.5px]">
                  <dt className="text-[10px] uppercase tracking-[0.06em] text-ink-faint pt-0.5">{t('markets.session')}</dt>
                  <dd className="num text-ink-secondary">
                    <span className="inline-flex flex-col">
                      {row.sessions.map((sn, i) => <span key={i} className="whitespace-nowrap">{sn.open}–{sn.close}</span>)}
                    </span>
                    {row.supportsExtendedHours ? <span className="block text-[10px] text-ink-faint">{locale === 'zh' ? '含盘前/盘后' : 'incl. pre/post'}</span> : null}
                    {row.status.nextOpenAt ? <span className="num block text-[10.5px] text-ink-faint">{t('clock.nextOpen')} {formatClock(row.status.nextOpenAt, zone, locale)}</span> : null}
                  </dd>
                  <dt className="text-[10px] uppercase tracking-[0.06em] text-ink-faint pt-0.5">{t('markets.headline')}</dt>
                  <dd className="text-right num">
                    {lead?.quote ? (
                      <>
                        <span className="text-ink">{formatPrice(lead.quote.last, { assetType: 'index', currency: row.currency as never }, locale, { symbol: false })?.text}</span>
                        <span className="block text-[10.5px] text-ink-faint">{lead.name} · {row.currency}</span>
                      </>
                    ) : (
                      <span className="text-[11px] text-ink-faint">{t('common.unavailable')} · {row.currency}</span>
                    )}
                  </dd>
                  <dt className="text-[10px] uppercase tracking-[0.06em] text-ink-faint pt-0.5">{t('markets.calendar')}</dt>
                  <dd>
                    {row.nextClosures.length === 0 ? (
                      <span className="text-[10.5px] text-ink-faint">{t('markets.noUpcoming')}</span>
                    ) : (
                      <ul className="space-y-0.5">
                        {row.nextClosures.slice(0, 3).map((c) => (
                          <li key={c.date} className="num text-[10.5px] text-ink-muted whitespace-nowrap overflow-hidden text-ellipsis">
                            <span className="text-ink-secondary">{c.date}</span> {locale === 'zh' ? c.nameZh : c.name}
                            {c.confidence === 'best-effort' ? <span className="ml-1 text-[var(--t-warn)]">{t('markets.confidence.best-effort')}</span> : null}
                          </li>
                        ))}
                      </ul>
                    )}
                    {row.partialCalendar ? <p className="mt-1 text-[10px] text-[var(--t-warn)]">{row.note ?? t('markets.confidenceNote')}</p> : null}
                  </dd>
                </dl>
              </section>
            );
          })}
        </div>
      </Block>
      )}

      <p className="text-[10.5px] leading-relaxed text-ink-faint">
        {t('markets.confidenceNote')} {'·'} {zoneOf() && t('clock.legend')}
      </p>

      {load.loading && !rows.length ? <Spinner label={t('common.loading')} /> : null}
    </Page>
  );
}
