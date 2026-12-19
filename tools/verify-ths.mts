/**
 * Live check for the keyless 同花顺 public adapter (`ths`, d.10jqka.com.cn).
 * No key, no cache, no fixtures: real network only, isolated in-memory DB.
 * Compares 同花顺 quotes/history against Eastmoney on the same instruments and
 * writes measured results to docs/evidence/ths-keyless.json.
 */
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';

if (process.env.TOMTRADER_PUBLIC_FEEDS !== '1') throw new Error('Run with TOMTRADER_PUBLIC_FEEDS=1 for explicitly enabled local personal research.');
process.env.TOMTRADER_DB = ':memory:';
process.env.TOMTRADER_DATA_MODE = 'personal';
process.env.TOMTRADER_DEMO = '0';

const { instrumentById } = await import('../src/server/instruments');
const { ths, thsCode } = await import('../src/server/providers/ths');
const { eastmoney } = await import('../src/server/providers/eastmoney');

const ids = [
  'equity:CN:600519',
  'equity:CN:300750',
  'equity:CN:000858',
  'index:CN:000001',
  'index:CN:000300',
  'index:CN:000688',
  'index:CN:399001',
  'index:CN:399006',
];
const instruments = ids.map((id) => instrumentById(id)).filter((i): i is NonNullable<typeof i> => Boolean(i));
if (instruments.length !== ids.length) throw new Error(`Missing instruments: ${ids.filter((id) => !instrumentById(id))}`);

const startedAt = Date.now();
const quoteStart = performance.now();
const thsQuotes = await ths.getQuotes(instruments);
const quoteElapsedMs = performance.now() - quoteStart;
console.log(`ths quotes: ${thsQuotes.ok ? thsQuotes.data.length : thsQuotes.reason}/${instruments.length} in ${Math.round(quoteElapsedMs)}ms`);
if (!thsQuotes.ok) throw new Error(`ths.getQuotes failed: ${thsQuotes.reason} ${thsQuotes.message}`);

const east = await eastmoney.getQuotes(instruments);
if (!east.ok) throw new Error(`eastmoney.getQuotes failed: ${east.reason} ${east.message}`);
const eastById = new Map(east.data.map((q) => [q.instrumentId, q]));

const comparisons = thsQuotes.data.map((q) => {
  const other = eastById.get(q.instrumentId) ?? null;
  if (!other) return { id: q.instrumentId, ths: q, eastmoney: null };
  const diffPct = Math.abs(q.last - other.last) / other.last * 100;
  const volDiffPct = q.volume !== null && other.volume !== null && other.volume > 0 ? Math.abs(q.volume - other.volume) / other.volume * 100 : null;
  const skewSeconds = q.exchangeTimestamp && other.exchangeTimestamp ? Math.abs(q.exchangeTimestamp - other.exchangeTimestamp) : null;
  return {
    id: q.instrumentId,
    name: q.vendorName,
    thsLast: q.last,
    eastmoneyLast: other.last,
    differencePercent: diffPct,
    thsVolume: q.volume,
    eastmoneyVolume: other.volume,
    volumeDifferencePercent: volDiffPct,
    skewSeconds,
    thsTimestamp: q.exchangeTimestamp,
    eastmoneyTimestamp: other.exchangeTimestamp,
    thsMarketCap: q.marketCap,
    eastmoneyMarketCap: other.marketCap,
    tier: q.tier,
  };
});
for (const c of comparisons) {
  console.log(`${c.id}: ths=${c.thsLast} em=${c.eastmoneyLast} diff=${c.differencePercent?.toFixed(4)}% volDiff=${c.volumeDifferencePercent === null || c.volumeDifferencePercent === undefined ? 'n/a' : c.volumeDifferencePercent.toFixed(4) + '%'}`);
}

const historyPlans: ['1M' | '1Y' | '5Y' | 'MAX', '1d' | '1wk' | '1mo'][] = [['1M', '1d'], ['1Y', '1d'], ['5Y', '1wk'], ['MAX', '1mo']];
const histories = [];
const moutai = instrumentById('equity:CN:600519')!;
for (const [range, interval] of historyPlans) {
  const start = performance.now();
  const res = await ths.getHistoricalBars(moutai, range, interval);
  const elapsedMs = performance.now() - start;
  if (!res.ok) {
    histories.push({ range, interval, ok: false, reason: res.reason, message: res.message, elapsedMs });
    console.log(`ths history 600519 ${range}/${interval}: ${res.reason} ${res.message}`);
    continue;
  }
  const bars = res.data.bars;
  const ordered = bars.every((b, n) => Number.isFinite(b.close) && b.high >= Math.max(b.open, b.close) && b.low <= Math.min(b.open, b.close) && (n === 0 || b.time > bars[n - 1].time));
  if (!ordered) throw new Error(`Invalid 10jqka bars for ${range}/${interval}`);
  const row: Record<string, unknown> = {
    range,
    interval,
    ok: true,
    provider: res.data.meta.provider,
    tier: res.data.meta.tier,
    adjustment: res.data.adjustment,
    count: bars.length,
    first: bars[0],
    last: bars[bars.length - 1],
    elapsedMs,
  };
  if (interval === '1d') {
    const em = await eastmoney.getHistoricalBars(moutai, range, '1d');
    if (em.ok) {
      const emLast = em.data.bars[em.data.bars.length - 1];
      const thsLast = bars[bars.length - 1];
      // Find the same session on both sides and compare closes (both 前复权).
      const match = em.data.bars.find((b) => b.time === thsLast.time) ?? emLast;
      row.eastmoneyCount = em.data.bars.length;
      row.eastmoneyLastClose = emLast.close;
      row.sameSessionCloseDiffPercent = Math.abs(match.close - thsLast.close) / match.close * 100;
    }
  }
  histories.push(row);
  console.log(`ths history 600519 ${range}/${interval}: ${bars.length} bars, ${res.data.adjustment}${typeof row.sameSessionCloseDiffPercent === 'number' ? `, close diff vs Eastmoney ${(row.sameSessionCloseDiffPercent as number).toFixed(4)}%` : ''}`);
}

const keyless = instruments.filter((i) => thsCode(i));
const evidence = {
  method: 'real network, no key, no cookies, no persisted quotes, isolated in-memory DB',
  provider: 'ths',
  endpointHost: 'd.10jqka.com.cn',
  startedAt,
  completedAt: Date.now(),
  quoteElapsedMs,
  requestedQuotes: instruments.length,
  keylessMapped: keyless.length,
  comparisons,
  histories,
  allPricesWithinOnePercent: comparisons.every((c) => c.differencePercent !== undefined && c.differencePercent <= 1),
};
const dir = process.env.TOMTRADER_EVIDENCE_DIR || 'docs/evidence';
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(`${dir}/ths-keyless.json`, JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({ quotes: comparisons.length, allPricesWithinOnePercent: evidence.allPricesWithinOnePercent, historiesOk: histories.filter((h) => h.ok).length }));
if (!evidence.allPricesWithinOnePercent) process.exitCode = 1;
if (histories.filter((h) => h.ok).length < 2) process.exitCode = 1;
