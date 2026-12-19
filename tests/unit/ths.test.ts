import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/server/http', () => ({ fetchJson: vi.fn(), raw: vi.fn() }));
import { raw } from '@/server/http';
import { instrumentById } from '@/server/instruments';
import { parseThsJsonp, parseThsLine, parseThsRealhead, ths, thsCode } from '@/server/providers/ths';
import type { Instrument } from '@/server/types';

const moutai: Instrument = {
  id: 'equity:CN:600519',
  displaySymbol: '600519',
  vendorSymbol: '600519.SS',
  name: 'Kweichow Moutai',
  nameZh: '贵州茅台',
  assetType: 'equity',
  market: 'CN',
  exchange: 'CNE',
  currency: 'CNY',
};

const sseIndex: Instrument = {
  ...moutai,
  id: 'index:CN:000001',
  displaySymbol: '000001',
  vendorSymbol: '000001.SS',
  name: 'SSE Composite',
  assetType: 'index',
};

function jsonp(callback: string, body: unknown): string {
  return `${callback}(${JSON.stringify(body)})`;
}

const realhead600519 = {
  items: {
    '402': '1250081601.00',
    '407': '1250081601.00',
    '6': '1486.40',
    '7': '1490.00',
    '8': '1522.00',
    '9': '1486.60',
    '10': '1516.44',
    '13': '3347004.00',
    '19': '5044426000.00',
    '69': '1635.04',
    '70': '1337.76',
    '264648': '30.040',
    '199112': '2.02',
    '3475914': '1895673700000.000',
    name: 'XD贵州茅台',
  },
  name: 'XD贵州茅台',
  updateTime: '2026-12-18 15:30',
};

const realheadIndex = {
  items: { '6': '3616.04', '7': '3625.95', '8': '3641.24', '9': '3603.73', '10': '3619.74', '13': '42300935000.00', '19': '620427170000.00', '264648': '3.700', '199112': '0.10' },
  name: '上证指数',
  updateTime: '2026-12-18 15:00',
};

const line2026 =
  '20261217,1482.40,1498.50,1480.46,1486.40,2390963,3616596300.00,0.191,,1800.00,2675520;' +
  '20261218,1490.00,1522.00,1486.60,1516.44,3347004,5044426000.00,0.268,,1300.00,1971372';

beforeEach(() => {
  process.env.TOMTRADER_PUBLIC_FEEDS = '1';
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  delete process.env.TOMTRADER_PUBLIC_FEEDS;
});

describe('ths keyless public adapter', () => {
  it('derives 10jqka codes for CN equities/ETFs and the mapped CN indices only', () => {
    expect(thsCode(moutai)).toBe('hs_600519');
    expect(thsCode({ ...moutai, id: 'equity:CN:300750', displaySymbol: '300750', exchange: 'XSHE' })).toBe('hs_300750');
    expect(thsCode({ ...moutai, id: 'etf:CN:510300', assetType: 'etf', displaySymbol: '510300' })).toBe('hs_510300');
    expect(thsCode(sseIndex)).toBe('hs_1A0001');
    expect(thsCode(instrumentById('index:CN:000300')!)).toBe('hs_1B0300');
    expect(thsCode(instrumentById('index:CN:000688')!)).toBe('hs_1B0688');
    expect(thsCode(instrumentById('index:CN:399001')!)).toBe('hs_399001');
    expect(thsCode(instrumentById('index:CN:399006')!)).toBe('hs_399006');
    // Outside the keyless surface or ambiguous: refused, never guessed.
    expect(thsCode({ ...moutai, market: 'HK', exchange: 'HKEX', displaySymbol: '00700' })).toBeNull();
    expect(thsCode({ ...moutai, market: 'US', exchange: 'XNAS', displaySymbol: 'AAPL' })).toBeNull();
    expect(thsCode({ ...sseIndex, displaySymbol: '000016' })).toBeNull();
    expect(thsCode({ ...moutai, displaySymbol: '000001', exchange: 'CNE' })).toBeNull();
  });

  it('unwraps JSONP envelopes and rejects anything else', () => {
    expect(parseThsJsonp('cb({"a":1});')).toEqual({ a: 1 });
    expect(parseThsJsonp('cb({"a":1})')).toEqual({ a: 1 });
    expect(parseThsJsonp('<html>blocked</html>')).toBeNull();
    expect(parseThsJsonp('cb(not json)')).toBeNull();
  });

  it('maps a realhead payload to a quote: fields, Beijing timestamp, shares volume, market cap', () => {
    const q = parseThsRealhead(moutai, realhead600519, 1_797_600_000_000)!;
    expect(q).not.toBeNull();
    expect(q.provider).toBe('ths');
    expect(q.tier).toBe('unverified');
    expect(q.currency).toBe('CNY');
    expect(q.last).toBe(1516.44);
    expect(q.previousClose).toBe(1486.4);
    expect(q.open).toBe(1490);
    expect(q.dayHigh).toBe(1522);
    expect(q.dayLow).toBe(1486.6);
    expect(q.change).toBeCloseTo(30.04, 6);
    expect(q.changePercent).toBeCloseTo(2.02, 6);
    expect(q.volume).toBe(3347004);
    expect(q.marketCap).toBe(1895673700000);
    expect(q.vendorName).toBe('XD贵州茅台');
    // 2026-12-18 15:30 Asia/Shanghai == 2026-12-18T07:30:00Z
    expect(q.exchangeTimestamp).toBe(Date.parse('2026-12-18T07:30:00Z') / 1000);
    expect(q.receivedAt).toBe(1_797_600_000_000);
  });

  it('keeps index quotes raw and drops rows without a last price', () => {
    const q = parseThsRealhead(sseIndex, realheadIndex)!;
    expect(q.last).toBe(3619.74);
    expect(q.changePercent).toBeCloseTo(0.1, 6);
    expect(q.volume).toBe(42300935000);
    expect(q.marketCap).toBeNull(); // index aggregate caps are never shown as a security market cap
    expect(parseThsRealhead(moutai, { items: { '10': '' }, name: 'x' })).toBeNull();
    expect(parseThsRealhead(moutai, null)).toBeNull();
    // Vendor change fields missing → derived from previous close; nothing zero-filled.
    const derived = parseThsRealhead(moutai, { items: { '10': '110', '6': '100' }, updateTime: '' })!;
    expect(derived.change).toBeCloseTo(10, 6);
    expect(derived.changePercent).toBeCloseTo(10, 6);
    expect(derived.exchangeTimestamp).toBeNull();
    expect(derived.volume).toBeNull();
  });

  it('parses line rows as date,open,high,low,close,volume in Asia/Shanghai midnight seconds', () => {
    const bars = parseThsLine(moutai, `${line2026};bad;20261340,1,2,0.5,1,1;20261219700,10,5,6,7,1`);
    expect(bars).toHaveLength(2);
    expect(bars[0]).toEqual({
      time: Date.parse('2026-12-16T16:00:00Z') / 1000,
      open: 1482.4,
      high: 1498.5,
      low: 1480.46,
      close: 1486.4,
      volume: 2390963,
    });
    expect(bars[1].close).toBe(1516.44);
    expect(bars[1].volume).toBe(3347004);
  });

  it('is gated by the public-feeds switch', async () => {
    process.env.TOMTRADER_PUBLIC_FEEDS = '0';
    expect(await ths.getQuotes([moutai])).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(await ths.getHistoricalBars(moutai, '3M', '1d')).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(raw).not.toHaveBeenCalled();
  });

  it('fetches quotes per symbol, skips a 404 symbol, and stops on a rate limit', async () => {
    vi.mocked(raw)
      .mockResolvedValueOnce({ ok: true, res: { status: 200, headers: new Headers(), body: jsonp('quotebridge_v6_realhead_hs_600519_last', realhead600519) } })
      .mockResolvedValueOnce({ ok: false, error: { kind: 'http', status: 404, message: '404 from d.10jqka.com.cn', attempts: 1 } })
      .mockResolvedValueOnce({ ok: true, res: { status: 200, headers: new Headers(), body: jsonp('quotebridge_v6_realhead_hs_1A0001_last', realheadIndex) } });
    const res = await ths.getQuotes([moutai, { ...moutai, id: 'equity:CN:600000', displaySymbol: '600000' }, sseIndex]);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    expect(res.data.map((q) => q.instrumentId)).toEqual(['equity:CN:600519', 'index:CN:000001']);
    expect(raw).toHaveBeenCalledTimes(3);
    expect(vi.mocked(raw).mock.calls[0][0]).toBe('https://d.10jqka.com.cn/v6/realhead/hs_600519/last.js');
    expect(vi.mocked(raw).mock.calls[0][1]).toMatchObject({ headers: expect.objectContaining({ Referer: 'https://stockpage.10jqka.com.cn/' }), retries: 1 });

    vi.mocked(raw).mockReset();
    vi.mocked(raw).mockResolvedValueOnce({ ok: false, error: { kind: 'rate-limit', message: '403 from d.10jqka.com.cn', retryAfterMs: 60_000, attempts: 1 } });
    const limited = await ths.getQuotes([moutai]);
    expect(limited).toMatchObject({ ok: false, reason: 'rate-limited', retryAfterMs: 60_000 });
    expect(raw).toHaveBeenCalledTimes(1); // never retries around a refusal
  });

  it('serves daily history from the line endpoint and restricts unsupported ranges', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-19T08:00:00Z'));
    vi.mocked(raw).mockResolvedValue({
      ok: true,
      res: { status: 200, headers: new Headers(), body: jsonp('quotebridge_v6_line_hs_600519_01_last80', { data: line2026 }) },
    });
    const res = await ths.getHistoricalBars(moutai, '3M', '1d');
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    expect(vi.mocked(raw).mock.calls[0][0]).toBe('https://d.10jqka.com.cn/v6/line/hs_600519/01/last80.js');
    expect(res.data.adjustment).toBe('dividend-adjusted');
    expect(res.data.meta.provider).toBe('ths');
    expect(res.data.meta.tier).toBe('unverified');
    expect(res.data.bars).toHaveLength(2);

    for (const [range, interval] of [['1D', '5m'], ['1M', '1m'], ['5Y', '1d'], ['1M', '1wk'], ['1M', '1mo']] as const) {
      expect(await ths.getHistoricalBars(moutai, range, interval)).toMatchObject({ ok: false, reason: 'unsupported' });
    }
    expect(raw).toHaveBeenCalledTimes(1);

    // Indices are unadjusted, and weekly history comes from the 11 segment.
    vi.mocked(raw).mockResolvedValue({
      ok: true,
      res: { status: 200, headers: new Headers(), body: jsonp('quotebridge_v6_line_hs_1A0001_11_last', { data: line2026 }) },
    });
    const weekly = await ths.getHistoricalBars(sseIndex, '5Y', '1wk');
    expect(weekly.ok).toBe(true);
    if (weekly.ok) {
      expect(weekly.data.adjustment).toBe('raw');
      expect(weekly.data.adjusted).toBe(false);
    }
    expect(vi.mocked(raw).mock.calls[1][0]).toBe('https://d.10jqka.com.cn/v6/line/hs_1A0001/11/last.js');
  });
});
