'use client';
import { Block } from '@/components/Page';
import { Button } from '@/components/ui';
import { usePendingAction } from '@/lib/hooks';
import { useI18n } from '@/lib/i18n-context';
import { useEffect, useState } from 'react';

type DesktopStatus = Awaited<ReturnType<NonNullable<Window['tomtraderDesktop']>['status']>>;
type Verification = Awaited<ReturnType<NonNullable<Window['tomtraderDesktop']>['verify']>>;

/** A native bridge call that never settles must not leave the panel locked. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

/**
 * Desktop data-source panel.
 *
 * Three states, all rendered honestly: no native bridge (browser, tablet,
 * Android WebView) says what the desktop app adds instead of showing nothing;
 * a bridge that cannot be read shows the reason with a retry; a working bridge
 * shows the configuration, a verification that either reports partial results
 * or says it failed, and a backup.
 */
export function DesktopDataSettings() {
  const { locale } = useI18n();
  const zh = locale === 'zh';
  const title = zh ? '桌面行情配置' : 'Desktop data sources';
  const [status, setStatus] = useState<DesktopStatus | 'none' | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [verification, setVerification] = useState<Verification | null>(null);
  const [message, setMessage] = useState('');
  const [probe, setProbe] = useState(0);
  // One native dialog at a time: a double tap must not open two file pickers
  // or start a second backup behind the first.
  const configure = usePendingAction();
  const verify = usePendingAction();
  const backup = usePendingAction();
  const busy = configure.pending || verify.pending || backup.pending;

  useEffect(() => {
    const bridge = window.tomtraderDesktop;
    let cancelled = false;
    if (!bridge) {
      // A microtask rather than a synchronous set: the first client render has
      // to match the server's empty output, and a desktop build must never
      // flash the browser-build note.
      void Promise.resolve().then(() => { if (!cancelled) setStatus('none'); });
      return () => { cancelled = true; };
    }
    withTimeout(bridge.status(), 10_000).then(
      (next) => { if (!cancelled) setStatus(next); },
      () => { if (!cancelled) setStatusError(zh ? '无法读取桌面状态，可重试。' : 'Could not read the desktop status. Retry.'); },
    );
    return () => { cancelled = true; };
  }, [probe, zh]);

  if (status === null) {
    return statusError ? <Block title={title}>
      <div className="space-y-2 p-3 text-[12px] text-ink-secondary">
        <p role="alert">{statusError}</p>
        <Button onClick={() => setProbe((n) => n + 1)}>{zh ? '重试' : 'Retry'}</Button>
      </div>
    </Block> : null;
  }
  if (status === 'none') {
    return <Block title={title}>
      <div className="space-y-2 p-3 text-[12px] text-ink-secondary">
        <p data-testid="desktop-data-mode">{zh ? '浏览器 / 平板版本：行情来自本页所连接的服务器。' : 'Browser / tablet build: quotes come from the server this page is served by.'}</p>
        <p className="text-ink-muted">{zh ? '个人 Finnhub Key、系统安全存储与一键备份仅在桌面应用中提供；本页不提供这些开关。' : 'A personal Finnhub key, system secure storage and one-click backup exist only in the desktop app; this build has no such switches.'}</p>
      </div>
    </Block>;
  }
  return <Block title={title}>
    <div className="space-y-3 p-3 text-[12px] text-ink-secondary">
      <p data-testid="desktop-data-mode"><strong>{status.mode === 'demo' ? (zh ? 'Demo · 模拟数据' : 'Demo · synthetic data') : status.mode === 'official' ? 'Finnhub · US quotes only' : (zh ? '公开行情 · 真实数据请求' : 'Public feeds · real source requests')}</strong></p>
      <p>{zh ? '延迟未经核实。连接状态表示本地传输，不代表交易所实时授权。历史图表按各数据源实际可用能力提供，失败不会回退到模拟数据。' : 'Latency unverified. Connected describes local transport, not exchange-grade real-time entitlement. Charts depend on provider capabilities; failures never fall back to synthetic data.'}</p>
      <p>Finnhub: {status.configured ? (zh ? '已配置个人 Key' : 'Personal key configured') : (zh ? '未配置（可选）' : 'Not configured (optional)')} · {status.secureStorage ? (zh ? '系统安全存储可用' : 'System secure storage available') : status.secureStorageChecked ? (zh ? '仅本次会话，不保存明文' : 'Session only; plaintext persistence forbidden') : (zh ? '未检查安全存储；公共行情不需要钥匙串权限' : 'Storage not checked; public feeds need no Keychain access')}</p>
      {status.issue ? <p role="alert">{status.issue}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} onClick={() => { void configure.run(async () => {
          try { await window.tomtraderDesktop?.configure(); }
          catch { setMessage(zh ? '无法打开配置窗口，可稍后重试。' : 'Could not open the configuration window. Retry later.'); }
        }); }}>{zh ? '配置数据源 / Key' : 'Configure sources / Key'}</Button>
        <Button disabled={busy} onClick={() => { void verify.run(async () => {
          try { setVerification(await withTimeout(window.tomtraderDesktop!.verify(), 30_000)); }
          catch { setMessage(zh ? '验证失败或超时，可稍后重试。' : 'Verification failed or timed out. Retry when connectivity returns.'); }
        }); }}>{verify.pending ? (zh ? '验证中…' : 'Checking…') : (zh ? '验证连接' : 'Verify connection')}</Button>
        <Button disabled={busy} onClick={() => { void backup.run(async () => {
          try { const result = await window.tomtraderDesktop!.backup(); if (!result.canceled) setMessage(result.ok ? (zh ? '数据库备份已保存。' : 'Database backup saved.') : (zh ? '备份失败，原始数据未更改。' : 'Backup failed. Original data unchanged.')); }
          catch { setMessage(zh ? '备份失败，原始数据未更改。' : 'Backup failed. Original data unchanged.'); }
        }); }}>{zh ? '备份本地数据…' : 'Back up local data…'}</Button>
      </div>
      <div role="status" className="space-y-1 text-[11px]">
        {message ? <p>{message}</p> : null}
        {verification ? <>
          <p>{verification.synthetic ? (zh ? '仅验证 Demo，未调用真实数据源。' : 'Demo only; no real data source contacted.') : verification.ok ? (verification.partial ? (zh ? '部分数据源可用。' : 'Some sources available.') : (zh ? '真实行情请求已返回。' : 'Real source requests returned.')) : (zh ? '真实行情暂不可用，没有切换为 Demo。' : 'Real sources unavailable. Not switched to Demo.')}</p>
          {verification.checks?.map((check) => <p key={check.id} className="num">{check.id} · {check.provider ?? check.issue} · {check.tier} · quote {check.quoteAt ? new Date(check.quoteAt * 1000).toISOString() : '—'} · received {check.receivedAt ? new Date(check.receivedAt * 1000).toISOString() : '—'}</p>)}
        </> : null}
      </div>
      <p className="text-ink-faint">TomTrader {status.version} · {status.polling}</p>
    </div>
  </Block>;
}
