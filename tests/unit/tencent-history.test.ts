import { afterEach, describe, expect, it, vi } from 'vitest';
vi.hoisted(() => { process.env.TOMTRADER_PUBLIC_FEEDS = '1'; });
vi.mock('@/server/http', () => ({ fetchJson: vi.fn(), raw: vi.fn() }));
import { fetchJson, raw } from '@/server/http';
import { instrumentById } from '@/server/instruments';
import { parseTencentHistory, parseTencentMinuteGroups, tencent, tencentCode } from '@/server/providers/tencent';

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });
const rows = [['2026-11-09', '100', '101', '102', '99', '20'], ['2026-11-10', '101', '102', '103', '100', '30']];

describe('Tencent history fallback', () => {
  it('normalizes valid CN lots but retains unknown HK/US volume as null', () => {
    const source = [['2026-11-09', '100'], rows[1], ['2026-11-09', '', '101', '102', '99', '10'], rows[0], rows[0], ['2026-02-30', 1, 1, 1, 1, 1]];
    const cn = parseTencentHistory(source, 'Asia/Shanghai', 100);
    expect(cn).toHaveLength(2);
    expect(cn[0].time).toBe(Date.parse('2026-11-08T16:00:00Z') / 1000);
    expect(cn[0].volume).toBe(2000);
    expect(parseTencentHistory(rows, 'Asia/Shanghai', 1)[0].volume).toBe(20); // STAR values are already shares.
    expect(parseTencentHistory(rows, 'America/New_York', null)[0].volume).toBeNull();
  });
  it('uses actual returned adjustment and does not manufacture intraday candles', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-11T08:00:00Z'));
    vi.mocked(fetchJson).mockResolvedValue({ ok: true, data: { code: 0, data: { hk00700: { day: rows } } } } as never);
    const instrument = instrumentById('equity:HK:00700')!;
    const response = await tencent.getHistoricalBars(instrument, '1M', '1d');
    expect(response.ok).toBe(true);
    if (!response.ok) throw new Error(response.message);
    expect(response.data.adjustment).toBe('raw');
    expect(response.data.meta.provider).toBe('tencent');
    expect(response.data.meta.tier).toBe('unverified');
    expect(response.data.bars[0].volume).toBeNull();
    // 1D intraday is now served by the verified minute feeds instead of being
    // refused — this is the tablet's AAPL/000001 1D fix. Shapes the feed has
    // not been observed for (a 1-hour bar) still come back `unsupported`.
    vi.mocked(fetchJson).mockResolvedValueOnce({ ok: true, data: { code: 0, data: { hk00700: { data: { date: '20261111', data: ['0930 380.0 1000 380000', '0931 380.4 2600 989000'] } } } } } as never);
    const intraday = await tencent.getHistoricalBars(instrument, '1D', '5m');
    expect(intraday.ok).toBe(true);
    expect(await tencent.getHistoricalBars(instrument, '1M', '1h')).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(fetchJson).toHaveBeenCalledTimes(2);
  });
  it('resolves authoritative US listing suffixes instead of accepting the misleading unsuffixed history', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-11T08:00:00Z'));
    const fields = Array(51).fill('');
    fields[1] = 'Apple'; fields[2] = 'AAPL.OQ'; fields[3] = '102'; fields[4] = '101'; fields[30] = '20261110160000';
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 200, headers: new Headers(), body: `v_usAAPL="${fields.join('~')}";` } });
    vi.mocked(fetchJson).mockResolvedValue({ ok: true, data: { code: 0, data: { 'usAAPL.OQ': { qfqday: rows } } } } as never);
    const response = await tencent.getHistoricalBars(instrumentById('equity:US:AAPL')!, '1M', '1d');
    expect(response.ok).toBe(true);
    expect(fetchJson).toHaveBeenCalledWith(expect.stringContaining('usfqkline/get'), expect.objectContaining({ query: { param: 'usAAPL.OQ,day,,,40,qfq' } }));
    if (response.ok) expect(response.data.adjustment).toBe('dividend-adjusted');
  });
});

describe('Tencent market cap (field 45, 亿 units)', () => {
  function feedLine(key: string, over: Record<number, string>): string {
    const f = Array.from({ length: 73 }, (_, i) => over[i] ?? '');
    return `v_${key}="${f.join('~')}";`;
  }
  it('converts the 亿 unit for a US equity and leaves indices alone', async () => {
    const body =
      feedLine('usAAPL', { 1: '苹果', 2: 'AAPL.OQ', 3: '340.93', 4: '337.76', 5: '338.08', 30: '2026-12-22 00:15:03', 31: '3.17', 32: '0.94', 33: '341.20', 34: '337.90', 45: '49544.56809', 46: 'Apple Inc.' }) +
      feedLine('us.INX', { 1: '标普500', 2: '.INX', 3: '7342.11', 4: '7301.33', 5: '7357.82', 30: '2026-12-22 00:15:03', 31: '40.78', 32: '0.56', 33: '7362.00', 34: '7331.10', 44: '570935.57', 45: '635890.80' });
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 200, headers: new Headers(), body } } as never);
    const res = await tencent.getQuotes([instrumentById('equity:US:AAPL')!, instrumentById('index:US:^GSPC')!]);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    const apple = res.data.find((q) => q.instrumentId === 'equity:US:AAPL')!;
    const spx = res.data.find((q) => q.instrumentId === 'index:US:^GSPC')!;
    // 49544.56809 × 1e8 ≈ price × the feed's total-share field, as the reader
    // verified on the device.
    expect(apple.marketCap).toBeCloseTo(4.954456809e12, 3);
    // Indices carry a constituent aggregate (or blanks) in that field: never a cap.
    expect(spx.marketCap).toBeNull();
    // The quote itself still works — the index is now servable by Tencent.
    expect(spx.last).toBe(7342.11);
  });

  it('treats an empty or zero field 45 as missing rather than a value', async () => {
    const body = feedLine('sh600519', { 1: '贵州茅台', 2: '600519', 3: '1500.93', 4: '1516.44', 5: '1520.00', 30: '2026-12-21 15:00:00', 31: '-15.51', 32: '-1.02', 33: '1526.50', 34: '1492.10', 45: '18762.85' });
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 200, headers: new Headers(), body } } as never);
    const res = await tencent.getQuotes([instrumentById('equity:CN:600519')!]);
    if (!res.ok) throw new Error(res.message);
    expect(res.data[0].marketCap).toBeCloseTo(1.876285e12, 3);
    const zeros = feedLine('sh600519', { 1: 'x', 2: '600519', 3: '1500.93', 4: '1516.44', 30: '2026-12-21 15:00:00', 45: '0' });
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 200, headers: new Headers(), body: zeros } } as never);
    const res2 = await tencent.getQuotes([instrumentById('equity:CN:600519')!]);
    if (!res2.ok) throw new Error(res2.message);
    expect(res2.data[0].marketCap).toBeNull();
  });
});

describe('Tencent intraday and five-day feeds', () => {
  it('builds US 1D from usMinute rows in New York time, line-shaped', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-21T20:00:00Z'));
    vi.mocked(fetchJson).mockResolvedValue({ ok: true, data: { code: 0, data: { usAAPL: { data: { date: '20261221', data: ['0930 338.08 622474', '0931 338.08 1904782', '0932 338.51 2089102'] } } } } } as never);
    const res = await tencent.getHistoricalBars(instrumentById('equity:US:AAPL')!, '1D', '5m');
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    // 09:30 New York = 14:30 UTC in December.
    expect(res.data.bars.map((b) => b.time)).toEqual([
      Date.UTC(2026, 11, 21, 14, 30) / 1000,
      Date.UTC(2026, 11, 21, 14, 31) / 1000,
      Date.UTC(2026, 11, 21, 14, 32) / 1000,
    ]);
    // One price per minute: the bar is a line, never a fabricated candle body.
    expect(res.data.bars[0]).toMatchObject({ open: 338.08, high: 338.08, low: 338.08, close: 338.08 });
    // US minute-volume units are undocumented: the difference is real but the
    // unit is unknown, so the bar says so.
    expect(res.data.bars[1].volume).toBeNull();
    expect(res.data.adjusted).toBe(false);
    expect(res.data.meta.provider).toBe('tencent');
  });

  it('builds CN 1D from minute/query in Beijing time with lot scaling', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-21T07:30:00Z'));
    vi.mocked(fetchJson).mockResolvedValue({ ok: true, data: { code: 0, data: { sh600519: { data: { date: '20261221', data: ['0930 1500.00 3950989 4211929698.90', '0931 1501.00 18133212 22888644516.50'] } } } } } as never);
    const res = await tencent.getHistoricalBars(instrumentById('equity:CN:600519')!, '1D', '5m');
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    expect(res.data.bars[0].time).toBe(Date.UTC(2026, 11, 21, 1, 30) / 1000);
    expect(res.data.bars[0].volume).toBe(3950989 * 100);
    expect(res.data.bars[1].volume).toBe((18133212 - 3950989) * 100);
  });

  it('yields null — never a negative bar — when the running total goes down', () => {
    const bars = parseTencentMinuteGroups([{ date: '20261221', data: ['0930 3613.73 3950989 1', '0931 3620.16 18133212 2', '0932 3623.91 18000000 3'] }], 'Asia/Shanghai', 100);
    expect(bars[0].volume).toBe(3950989 * 100);
    expect(bars[1].volume).toBe((18133212 - 3950989) * 100);
    expect(bars[2].volume).toBeNull();
  });

  it('splices five date groups from day/query in order', () => {
    const bars = parseTencentMinuteGroups([
      { date: '20261218', data: ['0930 10 100 1000', '0931 11 190 1900'] },
      { date: '20261219', data: ['0930 12 80 800'] },
    ], 'Asia/Shanghai', 1);
    expect(bars.map((b) => b.time)).toEqual([
      Date.UTC(2026, 11, 18, 1, 30) / 1000,
      Date.UTC(2026, 11, 18, 1, 31) / 1000,
      Date.UTC(2026, 11, 19, 1, 30) / 1000,
    ]);
    // Each day's cumulative restarts: the first row of a day keeps its raw value.
    expect(bars.map((b) => b.volume)).toEqual([100, 90, 80]);
  });

  it('reports refused feeds as vendor errors and empty shapes as not-found', async () => {
    vi.mocked(fetchJson).mockResolvedValueOnce({ ok: false, error: { kind: 'network', message: 'fixture: refused' } } as never);
    const a = await tencent.getHistoricalBars(instrumentById('equity:US:AAPL')!, '1D', '5m');
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.reason).toBe('network');
    vi.mocked(fetchJson).mockResolvedValueOnce({ ok: true, data: { code: 0, data: { usAAPL: { data: { date: '', data: [] } } } } } as never);
    const b = await tencent.getHistoricalBars(instrumentById('equity:US:AAPL')!, '1D', '5m');
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.reason).toBe('not-found');
  });
});

describe('Tencent trailing-session rows (device feed, verified 2026-12-22)', () => {
  it('clamps a closing-auction row whose stamp runs past the session, and drops frozen stubs', () => {
    // hkHSI literally ends `1559 … 1831` — the 18:31 row carries the real
    // auction volume (the running total keeps growing) but an unusable stamp.
    // sh600519 continues 15:01…15:30 with the totals frozen at the 15:00
    // values: no trades, pure stub rows.
    const hk = parseTencentMinuteGroups([
      { date: '20261221', data: ['1559 22201.370 17009287 1', '1601 22210.000 17500000 2', '1831 22214.800 17961376 3'] },
    // Multiplier 1 here only to see the delta arithmetic; the index path itself passes null and keeps volume null.
    ], 'Asia/Hong_Kong', 1, 16 * 60 + 10);
    expect(hk.map((b) => b.time)).toEqual([
      Date.UTC(2026, 11, 21, 7, 59) / 1000,
      Date.UTC(2026, 11, 21, 8, 1) / 1000,
      Date.UTC(2026, 11, 21, 8, 10) / 1000, // 18:31 clamps to the auction close, value kept
    ]);
    expect(hk[2].volume).toBe(17961376 - 17500000);
    const cn = parseTencentMinuteGroups([
      { date: '20261221', data: ['1459 1500.93 29180 1', '1500 1500.93 29180 1', '1501 1500.93 29180 1', '1530 1500.93 29180 1'] },
    ], 'Asia/Shanghai', 100, 15 * 60);
    expect(cn.map((b) => b.time)).toEqual([
      Date.UTC(2026, 11, 21, 6, 59) / 1000,
      Date.UTC(2026, 11, 21, 7, 0) / 1000,
    ]);
  });

  it('maps ^DJI to the us.DJI code verified against quote, usMinute and usfqkline', () => {
    expect(tencentCode(instrumentById('index:US:^DJI')!)).toBe('us.DJI');
  });
});

  it('answers US index daily bars from the live-verified table code with no quote round (device 1M gap, 2026-12-22)', async () => {
    // `.DJI` never enters the canonical vocabulary (the regex wants letters
    // before the dot), so demanding a canonical dropped every Tencent US index
    // from daily history while `usfqkline?param=us.DJI,day,...` answers 200
    // with rows through 2026-12-21, verified from here the same day.
    let fqklineParam = '';
    vi.mocked(fetchJson).mockImplementation((async (url: unknown, opts?: { query?: Record<string, string> }) => {
      if (String(url).includes('usfqkline')) {
        fqklineParam = String(opts?.query?.param);
        return { ok: true, data: { code: 0, data: { 'us.DJI': { day: rows } } } } as never;
      }
      return { ok: false, error: { kind: 'network', message: 'fixture: unexpected call' } } as never;
    }) as never);
    vi.mocked(raw).mockRejectedValue(new Error('the tc entry is already verified; no quote round may run'));
    const res = await tencent.getHistoricalBars(instrumentById('index:US:^DJI')!, '3M', '1d');
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    expect(res.data.bars.length).toBeGreaterThan(1);
    expect(fqklineParam.startsWith('us.DJI,day,')).toBe(true);
  });

describe('Tencent hf_ futures and wh_ FX families (captured live 2026-12-22)', () => {
  it('maps the verified codes only — USDKRW has none and stays unmapped', () => {
    expect(tencentCode(instrumentById('commodity:US:GC=F')!)).toBe('hf_GC');
    expect(tencentCode(instrumentById('commodity:US:NG=F')!)).toBe('hf_NG');
    expect(tencentCode(instrumentById('currency:US:EURUSD=X')!)).toBe('whEURUSD');
    expect(tencentCode(instrumentById('currency:US:USDHKD=X')!)).toBe('whUSDHKD');
    expect(tencentCode(instrumentById('currency:US:USDKRW=X')!)).toBeNull();
  });

  it('parses comma-shaped futures rows and tilde-shaped FX rows with Beijing clocks', async () => {
    const body = [
      'v_hf_GC="3636.24,-1.13,3636.80,3637.00,3708.00,3629.40,03:59:00,3677.90,3677.90,0,4,1,2026-12-22,纽约黄金";',
      'v_whEURUSD="310~欧元美元~EURUSD~1.0700~0~20261222040045~1.0665~1.0669~1.0718~1.0668~1.0701~1.0702~0.0035~0.33~-0.57~-1.46~-2.42~-6.66~-8.90~1.2065~1.0662~2026-12-21";',
    ].join('\n');
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 200, headers: new Headers(), body } } as never);
    const res = await tencent.getQuotes([instrumentById('commodity:US:GC=F')!, instrumentById('currency:US:EURUSD=X')!]);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    const gc = res.data.find((q) => q.instrumentId === 'commodity:US:GC=F')!;
    expect(gc.last).toBe(3636.24);
    expect(gc.previousClose).toBe(3677.9);
    expect(gc.change).toBeCloseTo(3636.24 - 3677.9, 6); // arithmetic self-check the family was verified by
    expect(gc.changePercent).toBeCloseTo(-1.13, 6);
    expect(gc.exchangeTimestamp).toBe(Date.UTC(2026, 11, 21, 19, 59) / 1000); // 03:59 Beijing
    const fx = res.data.find((q) => q.instrumentId === 'currency:US:EURUSD=X')!;
    expect(fx.last).toBe(1.07);
    expect(fx.previousClose).toBe(1.0665);
    expect(fx.change).toBeCloseTo(0.0035, 6);
    expect(fx.dayHigh).toBe(1.0718);
    expect(fx.dayLow).toBe(1.0668);
    expect(fx.exchangeTimestamp).toBe(Date.UTC(2026, 11, 21, 20, 0, 45) / 1000); // 04:00:45 Beijing
    expect(fx.volume).toBeNull();
    expect(fx.marketCap).toBeNull();
  });

  it('refuses a malformed futures line instead of manufacturing a quote', async () => {
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 200, headers: new Headers(), body: 'v_hf_GC="0,,x";' } } as never);
    const res = await tencent.getQuotes([instrumentById('commodity:US:GC=F')!]);
    expect(res.ok && res.data.length).toBe(0);
  });
});

describe('verified quote families (device coverage round, 2026-12-22)', () => {
  it('serves FX daily bars from the fqkline wh rows and refuses the unprobed weekly shape', async () => {
    let param = '';
    vi.mocked(fetchJson).mockImplementation((async (url: unknown, opts?: { query?: Record<string, string> }) => {
      param = String(opts?.query?.param);
      return { ok: true, data: { code: 0, data: { whEURUSD: { day: [
        ['2026-12-18', '1.0761', '1.0698', '1.0763', '1.0693', '0'],
        ['2026-12-19', '1.0698', '1.0720', '1.0730', '1.0690', '0'],
      ] } } } } as never;
    }) as never);
    const res = await tencent.getHistoricalBars(instrumentById('currency:US:EURUSD=X')!, '1M', '1d');
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    expect(param.startsWith('whEURUSD,day,')).toBe(true);
    expect(res.data.bars.at(-1)!.close).toBe(1.072);
    const wk = await tencent.getHistoricalBars(instrumentById('currency:US:EURUSD=X')!, '1Y', '1wk');
    expect(!wk.ok && wk.reason).toBe('unsupported');
  });

  it('scales London pence to GBP, leaves JP/KR native, and withholds unverified market caps', async () => {
    const f: string[] = [];
    f[0] = '300'; f[1] = 'Shell Plc'; f[2] = 'SHEL'; f[3] = '3722.50'; f[4] = '3665.00'; f[5] = '3660.50';
    f[30] = '2026-12-21 17:15:00'; f[31] = '57.50'; f[32] = '1.57'; f[33] = '3723.00'; f[34] = '3657.50'; f[45] = '999';
    const jp: string[] = [];
    jp[0] = '351'; jp[2] = '7203.T'; jp[3] = '3440'; jp[4] = '3314'; jp[30] = '2026-12-21 14:30:00'; jp[31] = '126'; jp[32] = '3.8'; jp[45] = '12345';
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 200, headers: new Headers(), body: `v_ukSHEL="${f.join('~')}";v_jp7203="${jp.join('~')}";` } } as never);
    const res = await tencent.getQuotes([instrumentById('equity:GB:SHEL')!, instrumentById('equity:JP:7203')!]);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    const shell = res.data.find((q) => q.instrumentId === 'equity:GB:SHEL')!;
    expect(shell.last).toBeCloseTo(37.225, 6);
    expect(shell.previousClose).toBeCloseTo(36.65, 6);
    expect(shell.change).toBeCloseTo(0.575, 6);
    expect(shell.changePercent).toBeCloseTo(1.57, 6); // percentages are scale-free
    expect(shell.marketCap).toBeNull();
    const toyota = res.data.find((q) => q.instrumentId === 'equity:JP:7203')!;
    expect(toyota.last).toBe(3440);
    expect(toyota.marketCap).toBeNull(); // field 45 semantics are only verified for US/CN/HK
  });

  it('never divides index points by 100 — the vc24 ^FTSE=107.53 device regression', async () => {
    // ukUKX prints POINTS (10753.45, matching znb_FTSE to the tick); only
    // GBX-priced stocks/ETFs get the pence scale.
    const f: string[] = [];
    f[0] = '300'; f[1] = '富时100'; f[2] = 'UKX'; f[3] = '10753.45'; f[4] = '10684.84'; f[5] = '10685.20';
    f[30] = '2026-12-21 16:35:29'; f[31] = '68.61'; f[32] = '0.64'; f[33] = '10753.45'; f[34] = '10661.37';
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 200, headers: new Headers(), body: `v_ukUKX="${f.join('~')}";` } } as never);
    const res = await tencent.getQuotes([instrumentById('index:GB:^FTSE')!]);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    expect(res.data[0].last).toBe(10753.45);
    expect(res.data[0].previousClose).toBe(10684.84);
  });

  it('scales COMEX copper from cents to USD on the quote family', async () => {
    const body = 'v_hf_HG="548.84,0.70,549.05,549.15,554.60,546.20,03:58:26,545.00,546.45,0,8,5,2026-12-22,美铜";';
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 200, headers: new Headers(), body } } as never);
    const res = await tencent.getQuotes([instrumentById('commodity:US:HG=F')!]);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    expect(res.data[0].last).toBeCloseTo(5.4884, 6);
    expect(res.data[0].previousClose).toBeCloseTo(5.45, 6);
    expect(res.data[0].changePercent).toBeCloseTo(0.7, 6); // percents never scale
  });
});
