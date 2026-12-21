import fs from 'node:fs';
import { performance } from 'node:perf_hooks';

/**
 * Local latency probe for the runnable app (no synthetic quotes are created).
 *
 *   TT_BASE=http://127.0.0.1:3100 npx tsx tools/measure-latency.mts
 *
 * Measures, against a running TomTrader server on real (or demo) feeds:
 *  1. time from opening the SSE stream to the first `quotes` frame, and the
 *     freshness fields carried by that real snapshot;
 *  2. `/api/quotes?mode=await` round trips (first call may hit the vendor);
 *  3. `/api/paper` summary read latency;
 *  4. optionally (`TT_PROBE_ORDERS=1`) one simulated market order, one resting
 *     limit order and its cancellation, then cancellation only — it never
 *     resets the account. Run it against an isolated TOMTRADER_DB.
 *
 * Results are written to docs/evidence/latency.json.
 */

const base = process.env.TT_BASE ?? 'http://127.0.0.1:3100';
const probeOrders = process.env.TT_PROBE_ORDERS === '1';

interface StreamCheck {
  status?: number;
  firstFrameMs?: number;
  symbol?: string;
  last?: number | null;
  provider?: string | null;
  quality?: string | null;
  exchangeTimestamp?: number | null;
  receivedAt?: number | null;
  serverFrameAt?: number | null;
  error?: string;
}

interface OrderShape {
  id?: string;
  status?: string;
  fillPrice?: number | null;
  fillSource?: { provider?: string; quality?: string; receivedAt?: number } | null;
}

interface PaperResponse {
  ok?: boolean;
  code?: string | null;
  order?: OrderShape | null;
  data?: { ok?: boolean; code?: string | null; order?: OrderShape | null };
  summary?: { account?: { name?: string }; totals?: { equityBase?: number | null } };
}

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const start = performance.now();
  const value = await fn();
  return { ms: performance.now() - start, value };
}

function round(ms: number): number {
  return Math.round(ms * 10) / 10;
}

const checks: Record<string, unknown> = {};

async function probeStream(): Promise<StreamCheck> {
  const client = `latency-probe-${Math.random().toString(36).slice(2)}`;
  const symbol = 'equity:US:AAPL';
  const t0 = performance.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15_000);
  try {
    const res = await fetch(`${base}/api/stream?client=${client}&ids=${encodeURIComponent(symbol)}`, { signal: ac.signal });
    const reader = res.body?.getReader();
    if (!reader) return { status: res.status, error: 'no response body' };
    const dec = new TextDecoder();
    let buf = '';
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx = buf.indexOf('\n\n');
      while (idx !== -1) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
        if (dataLine) {
          const frame = JSON.parse(dataLine.slice(6)) as {
            type?: string;
            at?: number;
            quotes?: { instrument: { displaySymbol: string }; quote?: { last?: number; provider?: string; quality?: string; exchangeTimestamp?: number | null; receivedAt?: number } | null }[];
          };
          const q = frame.quotes?.[0];
          if (frame.type === 'quotes' && q) {
            return {
              status: res.status,
              firstFrameMs: Math.round(performance.now() - t0),
              symbol: q.instrument.displaySymbol,
              last: q.quote?.last ?? null,
              provider: q.quote?.provider ?? null,
              quality: q.quote?.quality ?? null,
              exchangeTimestamp: q.quote?.exchangeTimestamp ?? null,
              receivedAt: q.quote?.receivedAt ?? null,
              serverFrameAt: frame.at ?? null,
            };
          }
        }
        idx = buf.indexOf('\n\n');
      }
    }
    return { status: res.status, error: 'no quotes frame within 15s' };
  } catch (e) {
    return { error: String((e as Error)?.message ?? e) };
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
}

checks.streamFirstQuote = await probeStream();

{
  const ids = 'equity:US:AAPL,equity:CN:600519,index:US:^GSPC';
  const samples: number[] = [];
  let sample: unknown = null;
  for (let i = 0; i < 5; i++) {
    const { ms, value } = await timed(async () => {
      const r = await fetch(`${base}/api/quotes?ids=${encodeURIComponent(ids)}&mode=await`);
      return (await r.json()) as { snapshots?: { instrument: { id: string; displaySymbol: string }; quote?: { last?: number; provider?: string; quality?: string } | null }[] };
    });
    samples.push(round(ms));
    if (i === 0) {
      sample = (value.snapshots ?? []).map((s) => ({
        id: s.instrument.id,
        symbol: s.instrument.displaySymbol,
        last: s.quote?.last ?? null,
        provider: s.quote?.provider ?? null,
        quality: s.quote?.quality ?? null,
      }));
    }
  }
  checks.quotesAwait = { samplesMs: samples, firstResponse: sample };
}

{
  const samples: number[] = [];
  let initial: unknown = null;
  for (let i = 0; i < 5; i++) {
    const { ms, value } = await timed(async () => {
      const r = await fetch(`${base}/api/paper?currency=USD`);
      return (await r.json()) as PaperResponse;
    });
    samples.push(round(ms));
    if (i === 0) initial = { account: value.summary?.account?.name ?? null, equityBase: value.summary?.totals?.equityBase ?? null };
  }
  checks.paperSummaryGet = { samplesMs: samples, initial };
}

if (probeOrders) {
  const placedMarket = await timed(async () => {
    const r = await fetch(`${base}/api/paper`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'place', instrumentId: 'equity:US:AAPL', side: 'buy', type: 'market', quantity: 1, currency: 'USD' }),
    });
    return (await r.json()) as PaperResponse;
  });
  const marketOrder = placedMarket.value.order ?? placedMarket.value.data?.order ?? null;
  checks.paperMarketOrder = {
    ms: round(placedMarket.ms),
    ok: Boolean(placedMarket.value.ok ?? placedMarket.value.data?.ok),
    status: marketOrder?.status ?? null,
    fillPrice: marketOrder?.fillPrice ?? null,
    fillSource: marketOrder?.fillSource ?? null,
    code: placedMarket.value.code ?? placedMarket.value.data?.code ?? null,
  };

  const placedLimit = await timed(async () => {
    const r = await fetch(`${base}/api/paper`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'place', instrumentId: 'equity:US:AAPL', side: 'buy', type: 'limit', quantity: 1, limitPrice: 0.01, currency: 'USD' }),
    });
    return (await r.json()) as PaperResponse;
  });
  const limitOrder = placedLimit.value.order ?? placedLimit.value.data?.order ?? null;
  let cancelOk = false;
  let cancelMs = 0;
  if (limitOrder?.id) {
    const cancelled = await timed(async () => {
      const r = await fetch(`${base}/api/paper`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'cancel', id: limitOrder.id, currency: 'USD' }),
      });
      return (await r.json()) as PaperResponse;
    });
    cancelOk = Boolean(cancelled.value.ok ?? cancelled.value.data?.ok);
    cancelMs = round(cancelled.ms);
  }
  checks.paperLimitAndCancel = {
    placeMs: round(placedLimit.ms),
    placeStatus: limitOrder?.status ?? null,
    cancelMs,
    cancelOk,
  };
}

const report = {
  recordedAt: new Date().toISOString(),
  node: process.version,
  base,
  mode: probeOrders ? 'reads + simulated paper orders (no reset)' : 'reads only',
  note: 'Local HTTP probe against the running app. Market order checks place one simulated Tom Account fill; run against an isolated TOMTRADER_DB. Values are what real providers returned at probe time, not guarantees.',
  checks,
};
fs.mkdirSync('docs/evidence', { recursive: true });
fs.writeFileSync('docs/evidence/latency.json', JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
