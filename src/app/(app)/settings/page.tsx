'use client';
import { DesktopDataSettings } from '@/components/DesktopDataSettings';
import { Block,Page } from '@/components/Page';
import { Button,ConfirmDialog,ErrorState,Segmented,SelectInput } from '@/components/ui';
import { api , ApiError } from '@/lib/api';
import { apiErrorText } from '@/lib/apiError';
import { formatAgo,formatClock } from '@/lib/format';
import { useMediaQuery,useNow,usePendingAction } from '@/lib/hooks';
import { marketName,type StringKey } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n-context';
import { clearAllUserDataLocal } from '@/lib/localReset';
import { useAsync } from '@/lib/useAsync';
import { CALENDAR_VERSION } from '@/server/holidays';
import type { CurrencyCode } from '@/server/types';
import { usePrefs,type TimeZoneMode } from '@/stores/prefs';
import { useUserData } from '@/stores/userdata';
import { useCallback,useEffect,useRef,useState,useSyncExternalStore } from 'react';

type Translate = (key: StringKey, vars?: Record<string, string | number>) => string;

/** The restore endpoint answers with a code; every code has a sentence. */
function restoreErrorText(code: string | undefined, fallback: string | undefined, t: Translate): string {
  const key =
    code === 'too-large' ? 'settings.restoreError.tooLarge'
    : code === 'not-sqlite' ? 'settings.restoreError.notSqlite'
    : code === 'corrupt' ? 'settings.restoreError.corrupt'
    : code === 'not-backup' ? 'settings.restoreError.notBackup'
    : code === 'unsupported-version' ? 'settings.restoreError.unsupported'
    : code === 'in-memory' ? 'settings.restoreError.inMemory'
    : code === 'busy' ? 'settings.restoreError.busy'
    : code === 'failed' || code === 'forbidden' ? 'settings.restoreError.failed'
    : null;
  return key ? t(key) : fallback ?? t('settings.restoreError.failed');
}

/** The runtime never changes after load; `useSyncExternalStore` keeps the
 * server render (null) and the client answer apart without a hydration clash. */
const subscribeOnce = () => () => {};

/**
 * Settings. Everything here is a preference the user can see take effect
 * immediately; the data section below is read-only evidence about where the
 * numbers on the screen came from, which is the part most dashboards leave out.
 */
export default function SettingsPage() {
  const now = useNow() ?? 0;
  const { t, locale, resolvedTheme } = useI18n();
  const prefs = usePrefs();
  const set = usePrefs((s) => s.set);
  // With reduced motion the strip never moves, so the pause choice would be a
  // control that does nothing. It is shown disabled, with the reason.
  const reduceMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [statusNonce, setStatusNonce] = useState(0);
  const [confirmReset, setConfirmReset] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [restoreFile, setRestoreFile] = useState<File | null>(null);
  const [restoreNote, setRestoreNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const restore = usePendingAction();
  const retry = usePendingAction();
  const [retryNote, setRetryNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const status = useAsync(
    useCallback(async () => {
      const res = await api.status();
      // The wrapper answers `{data: null, error}`; without raising it a failed
      // request renders as "loading" for ever.
      if (res.error) throw new ApiError(res.error, res.status);
      return res.data;
    }, []),
    [statusNonce],
  );
  const data = status.data;
  const runtime = useSyncExternalStore(subscribeOnce, () => (window.tomtraderDesktop ? 'desktop' : 'web'), () => null);

  useEffect(() => {
    const id = setInterval(() => {
      if (!document.hidden) setStatusNonce((n) => n + 1);
    }, 30_000);
    return () => clearInterval(id);
  }, []);

  // A countdown must not just tick its own clock: when the soonest cooldown is
  // about to expire, refresh the panel so it reports the retry the pipeline is
  // already making, instead of a stale "cooling down".
  useEffect(() => {
    if (!data) return;
    const pending = data.providers
      .map((p) => p.cooldownMs - Math.max(0, Date.now() - data.generatedAt))
      .filter((ms) => ms > 0);
    if (!pending.length) return;
    const timer = setTimeout(() => setStatusNonce((n) => n + 1), Math.min(...pending) + 500);
    return () => clearTimeout(timer);
  }, [data]);

  // The retry confirmation is transient; the panel behind it is live again.
  useEffect(() => {
    if (!retryNote) return;
    const timer = setTimeout(() => setRetryNote(null), 8_000);
    return () => clearTimeout(timer);
  }, [retryNote]);

  return (
    <Page title={t('settings.title')} subtitle={t('settings.privacy')}>
      <DesktopDataSettings />
      <div className="grid gap-4 xl:grid-cols-2">
        <Block title={t('settings.appearance')}>
          <div className="flex flex-col gap-3 p-3">
            <Row label={t('settings.theme')}>
              <Segmented
                ariaLabel={t('settings.theme')}
                value={prefs.theme}
                onChange={(v) => set('theme', v)}
                options={[
                  { value: 'light', label: t('settings.theme.light') },
                  { value: 'dark', label: t('settings.theme.dark') },
                  { value: 'system', label: t('settings.theme.system') },
                ]}
              />
            </Row>
            <Row label={t('settings.language')}>
              <Segmented
                ariaLabel={t('settings.language')}
                value={prefs.locale}
                onChange={(v) => set('locale', v)}
                options={[
                  { value: 'en', label: 'English' },
                  { value: 'zh', label: '简体中文' },
                ]}
              />
            </Row>
            <Row label={t('settings.tape')} hint={t('settings.tapeHint')}>
              <Segmented
                ariaLabel={t('settings.tape')}
                value={prefs.tickerTapeVisible ? 'on' : 'off'}
                onChange={(v) => set('tickerTapeVisible', v === 'on')}
                options={[
                  { value: 'on', label: t('settings.tape.on') },
                  { value: 'off', label: t('settings.tape.off') },
                ]}
              />
            </Row>
            <Row
              label={t('settings.tapeMotion')}
              hint={
                reduceMotion
                  ? t('settings.tapeMotion.reduced')
                  : prefs.tickerTapeVisible
                    ? t('settings.tapeMotionHint')
                    : t('settings.tapeMotion.hidden')
              }
            >
              <Segmented
                ariaLabel={t('settings.tapeMotion')}
                disabled={reduceMotion || !prefs.tickerTapeVisible}
                value={prefs.tickerTapePaused ? 'paused' : 'running'}
                onChange={(v) => set('tickerTapePaused', v === 'paused')}
                options={[
                  { value: 'running', label: t('settings.tapeMotion.running') },
                  { value: 'paused', label: t('settings.tapeMotion.paused') },
                ]}
              />
            </Row>
            <Row label={t('settings.convention')} hint={locale === 'zh' ? '影响所有涨跌颜色与热力图' : 'Applies to every change cell and the heatmap'}>
              <Segmented
                ariaLabel={t('settings.convention')}
                value={prefs.convention}
                onChange={(v) => set('convention', v)}
                options={[
                  { value: 'intl', label: t('settings.convention.intl') },
                  { value: 'cn', label: t('settings.convention.cn') },
                ]}
              />
            </Row>
            <div className="flex items-center justify-between gap-4 rounded-[var(--t-radius-sm)] border border-line bg-surface-alt px-2 py-1.5">
              <span className="text-[11px] text-ink-muted">{locale === 'zh' ? '预览' : 'preview'}</span>
              <span className="flex items-center gap-3 text-[13px]">
                <span className="num text-[var(--t-up)]">▲ +1.25%</span>
                <span className="num text-[var(--t-down)]">▼ −0.48%</span>
                <span className="num text-[var(--t-flat)]">– 0.00%</span>
              </span>
            </div>
          </div>
        </Block>

        <Block title={t('settings.data')}>
          <div className="flex flex-col gap-3 p-3">
            <Row label={t('settings.timezone')}>
              <SelectInput
                value={prefs.timeZone}
                onChange={(v) => set('timeZone', v as TimeZoneMode)}
                options={[
                  { value: 'local', label: `${t('clock.tz.local')} (${Intl.DateTimeFormat().resolvedOptions().timeZone})` },
                  { value: 'exchange', label: t('clock.tz.exchange') },
                  { value: 'newyork', label: t('clock.tz.newyork') },
                  { value: 'shanghai', label: t('clock.tz.shanghai') },
                  { value: 'utc', label: t('clock.tz.utc') },
                ]}
              />
            </Row>
            <Row label={t('settings.currency')} hint={t('portfolio.valuationCurrency')}>
              <SelectInput
                value={prefs.valuationCurrency}
                onChange={(v) => set('valuationCurrency', v as CurrencyCode)}
                options={['USD', 'CNY', 'HKD', 'EUR', 'JPY', 'GBP', 'KRW', 'AUD'].map((c) => ({ value: c, label: c }))}
              />
            </Row>
            <Row label={t('settings.refresh')} hint={locale === 'zh' ? '自动模式按交易所开闭状态调整频率' : 'Automatic cadence follows each venue’s session state'}>
              <Segmented
                ariaLabel={t('settings.refresh')}
                value={prefs.refreshPolicy}
                onChange={(v) => set('refreshPolicy', v)}
                options={[
                  { value: 'auto', label: t('settings.refresh.auto') },
                  { value: 'slow', label: t('settings.refresh.slow') },
                  { value: 'off', label: t('settings.refresh.off') },
                ]}
              />
            </Row>
            <Row label={t('settings.cache')}>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" onClick={() => setStatusNonce((n) => n + 1)}>{t('common.retry')}</Button>
                <Button size="sm" onClick={() => fileRef.current?.click()}>{t('settings.restoreBackup')}</Button>
                <Button
                  size="sm"
                  variant="danger"
                  onClick={() => setConfirmReset(true)}
                >
                  {t('settings.resetAll')}
                </Button>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".db,application/vnd.sqlite3,application/x-sqlite3"
                  className="hidden"
                  aria-label={t('settings.restoreBackup')}
                  onChange={(e) => {
                    const file = e.target.files?.[0] ?? null;
                    e.target.value = '';
                    setRestoreNote(null);
                    if (file) setRestoreFile(file);
                  }}
                />
              </div>
            </Row>
            {restoreNote ? (
              <p
                role={restoreNote.tone === 'error' ? 'alert' : 'status'}
                className={restoreNote.tone === 'error' ? 'text-[11.5px] text-[var(--t-down)]' : 'text-[11.5px] text-ink-secondary'}
              >
                {restoreNote.text}
              </p>
            ) : null}
          </div>
        </Block>
      </div>

      <Block
        title={t('settings.providers')}
        subtitle={data ? `${t('settings.calendarVersion')} ${CALENDAR_VERSION} · ${t('settings.lastUpdate')} ${formatAgo(data.generatedAt, now, locale)}` : undefined}
        right={<Button size="sm" onClick={() => setStatusNonce((n) => n + 1)}>{t('common.retry')}</Button>}
        flush
      >
        {status.error && !data ? <div className="p-3"><ErrorState title={apiErrorText(status.status, locale)} body={status.error} onRetry={status.reload} /></div> : null}
        {retryNote ? (
          <p
            role={retryNote.tone === 'error' ? 'alert' : 'status'}
            className={`px-3 py-1.5 text-[11px] ${retryNote.tone === 'ok' ? 'text-[var(--t-up-strong)]' : 'text-[var(--t-down-strong)]'}`}
          >
            {retryNote.text}
          </p>
        ) : null}
        {data ? (
          <div className="divide-y divide-line-faint">
            {data.providers.map((provider) => {
              // The panel's numbers age between fetches; the countdown must
              // subtract that age or a 240s hold looks frozen at 240.
              const remainingMs = Math.max(0, provider.cooldownMs - Math.max(0, now - data.generatedAt));
              const cooling = provider.cooldownMs > 0;
              const retryable = cooling || provider.consecutiveErrors > 0;
              return (
              <div key={provider.provider} className="flex flex-wrap items-start gap-3 px-3 py-2.5">
                <span
                  className={`led mt-1 ${!provider.ok ? 'bg-[var(--t-down)]' : remainingMs > 0 ? 'bg-[var(--t-warn)]' : 'bg-[var(--t-up)]'}`}
                  title={!provider.ok ? 'error' : remainingMs > 0 ? 'responding · cooling down' : 'ok'}
                />
                <div className="min-w-[200px] flex-1">
                  <p className="text-[12.5px] font-medium text-ink">{provider.label}</p>
                  <p className="break-words text-[10.5px] leading-relaxed text-ink-muted">{provider.note}</p>
                  <p className="num mt-0.5 text-[10px] text-ink-faint">
                    {provider.lastSuccessAt ? `${t('common.updated')} ${formatClock(provider.lastSuccessAt, 'UTC', locale, { seconds: true })}Z` : t('common.unknown')}
                    {cooling ? ` · ${remainingMs > 0 ? t('settings.coolingDown', { seconds: Math.ceil(remainingMs / 1000) }) : t('settings.cooldownEnded')}` : ''}
                    {provider.consecutiveErrors > 0 ? ` · ${provider.consecutiveErrors} consecutive errors` : ''}
                  </p>
                </div>
                <div className="w-[168px] shrink-0 text-right">
                  <p className="text-[10.5px] text-ink-muted">{t('quality.tier')}: <span className="num">{provider.tier}</span></p>
                  {provider.lastError ? (
                    <p
                      className={`mt-0.5 break-words text-[10px] leading-snug ${!provider.ok ? 'text-[var(--t-down)]' : 'text-ink-faint'}`}
                      title={!provider.ok ? undefined : (locale === 'zh' ? '该数据源仍在响应其它能力，此为另一能力的最近失败' : 'This source still answers on its other capability; the failure is scoped elsewhere')}
                    >
                      {provider.ok && provider.cooling ? `${locale === 'zh' ? '部分能力受限 · ' : 'partial · '}` : ''}{provider.lastError}
                    </p>
                  ) : null}
                  {retryable ? (
                    <Button
                      size="sm"
                      className="mt-1 [@media(pointer:coarse)]:h-[36px]"
                      disabled={retry.pending}
                      onClick={() => {
                        void retry.run(async () => {
                          const res = await api.statusRetry(provider.provider);
                          if (res.error) {
                            setRetryNote({ tone: 'error', text: `${provider.label}: ${res.error}` });
                            return;
                          }
                          setRetryNote({ tone: 'ok', text: t('settings.retryCleared', { provider: provider.label }) });
                          setStatusNonce((n) => n + 1);
                        });
                      }}
                    >
                      {t('settings.retryNow')}
                    </Button>
                  ) : null}
                </div>
              </div>
              );
            })}

            <div className="grid gap-x-6 gap-y-1 px-3 py-2.5 text-[11px] sm:grid-cols-2 lg:grid-cols-3">
              <Stat label="stream" value={data.hub.clients ? `${data.hub.clients} client(s)` : 'idle'} />
              <Stat label="poll interval" value={data.hub.pollingIntervalMs ? `${(data.hub.pollingIntervalMs / 1000).toFixed(0)}s` : '—'} />
              <Stat label="subscribed" value={String(data.hub.subscribed)} />
              <Stat label="cache entries" value={String(data.cache.entries)} />
              <Stat label="in flight" value={String(data.cache.flights)} />
              <Stat label="universe" value={`${data.universe.size} instruments`} />
              <Stat label="database" value={data.dbPath || ':memory:'} mono />
              <Stat label="demo mode" value={data.demoMode ? 'ON' : 'off'} />
              <Stat label="last refresh" value={data.hub.lastRefreshAt ? formatClock(data.hub.lastRefreshAt, 'UTC', locale, { seconds: true }) : '—'} />
            </div>

            {data.recentEvents.length ? (
              <details className="px-3 py-2">
                <summary className="cursor-pointer text-[11px] text-ink-muted">{t('common.showMore')} — {data.recentEvents.length} provider events</summary>
                <ul className="num mt-1.5 max-h-[180px] space-y-0.5 overflow-y-auto break-words text-[10px] text-ink-faint">
                  {data.recentEvents.slice(0, 25).map((e, i) => (
                    <li key={i}>
                      {formatClock(e.ts, 'UTC', locale, { seconds: true })}Z {e.provider}/{e.op} → {e.outcome}
                      {e.detail ? ` · ${e.detail}` : ''}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </div>
        ) : status.error ? null : (
          <p className="px-3 py-4 text-[12px] text-ink-muted">{t('common.loading')}</p>
        )}
      </Block>

      <Block title={t('settings.about')}>
        <div className="flex flex-col gap-2 p-3 text-[12px] leading-relaxed text-ink-secondary">
          <p>
            <strong className="font-semibold text-ink">TomTrader</strong> — {t('app.tagline')}{runtime === 'desktop' ? ' · desktop RC' : runtime === 'web' ? (locale === 'zh' ? ' · 网页版' : ' · web build') : ''}
          </p>
          <p>{t('settings.aboutBody')}</p>
          <p className="text-[11px] text-ink-muted">
            {locale === 'zh'
              ? '本机构成的行情来自未公开延迟说明的免费数据源，因此界面永远不会出现“实时”标签，除非接入已获授权的供应商。完整的数据来源、延迟与许可说明见 docs/MARKET_DATA_PROVIDERS.md。'
              : 'Quotes come from free endpoints whose latency the vendors do not document, so the UI will never show a “Real-time” badge unless a licensed provider is connected. Sources, delays and licensing are listed in docs/MARKET_DATA_PROVIDERS.md.'}
          </p>
          <p className="text-[11px] text-ink-faint">
            {Object.entries({ en: 'English', zh: '简体中文' }).length} languages · {resolvedTheme} · {marketName(locale, 'US')} {formatClock(now, 'America/New_York', locale, { seconds: true })}
          </p>
        </div>
      </Block>
      <ConfirmDialog
        open={confirmReset}
        title={t('settings.resetAll')}
        body={t('settings.confirmReset')}
        confirmLabel={t('settings.resetAll')}
        cancelLabel={t('common.cancel')}
        onClose={() => setConfirmReset(false)}
        onConfirm={() => {
          setConfirmReset(false);
          clearAllUserDataLocal();
          prefs.reset();
          setStatusNonce((n) => n + 1);
        }}
      />
      <ConfirmDialog
        open={restoreFile !== null}
        title={t('settings.restoreConfirmTitle')}
        body={restoreFile ? t('settings.restoreConfirm', { name: restoreFile.name }) : undefined}
        confirmLabel={t('settings.restoreConfirmLabel')}
        cancelLabel={t('common.cancel')}
        onClose={() => setRestoreFile(null)}
        onConfirm={() => {
          const file = restoreFile;
          if (!file) return;
          void restore.run(async () => {
            try {
              const res = await fetch('/api/backup/restore', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file });
              const payload = (await res.json().catch(() => null)) as { ok?: boolean; code?: string; error?: string; counts?: { lists: number; holdings: number; alerts: number } } | null;
              if (!res.ok || !payload?.ok) {
                setRestoreNote({ tone: 'error', text: restoreErrorText(payload?.code, payload?.error, t) });
                return;
              }
              // Lists, holdings, alerts and the Tom Account now live in the
              // restored file; nothing on screen may keep describing the old one.
              await useUserData.getState().load();
              await useUserData.getState().loadAlerts();
              setStatusNonce((n) => n + 1);
              setRestoreNote({ tone: 'ok', text: t('settings.restoreDone', payload.counts ?? { lists: 0, holdings: 0, alerts: 0 }) });
            } catch {
              setRestoreNote({ tone: 'error', text: t('settings.restoreError.network') });
            } finally {
              setRestoreFile(null);
            }
          });
        }}
      />
    </Page>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-[180px] flex-1">
        <p className="text-[12.5px] text-ink">{label}</p>
        {hint ? <p className="mt-0.5 text-[10.5px] leading-snug text-ink-faint">{hint}</p> : null}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function Stat({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-2 border-b border-line-faint py-0.5 last:border-b-0">
      <span className="text-[10.5px] uppercase tracking-[0.04em] text-ink-faint">{label}</span>
      <span className={`${mono ? 'font-mono text-[10.5px]' : 'num'} truncate text-right text-[11.5px] text-ink-secondary`} title={value}>
        {value}
      </span>
    </div>
  );
}
