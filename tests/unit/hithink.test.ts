import { hithink,hithinkCode,hithinkFailure,parseHithinkBar,parseHithinkSnapshot } from '@/server/providers/hithink';
import type { Instrument } from '@/server/types';
import { afterEach,describe,expect,it } from 'vitest';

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

const szseStock: Instrument = { ...moutai, id: 'equity:CN:300750', displaySymbol: '300750', exchange: 'XSHE', vendorSymbol: '300750.SZ' };

describe('hithink adapter', () => {
  afterEach(() => {
    delete process.env.HITHINK_FINANCE_API_KEY;
  });

  it('derives complete thscodes for Shanghai and Shenzhen instruments only', () => {
    expect(hithinkCode(moutai)).toBe('600519.SH');
    expect(hithinkCode(sseIndex)).toBe('000001.SH');
    expect(hithinkCode(szseStock)).toBe('300750.SZ');
    // Venues and asset classes outside the public A-share surface are refused.
    expect(hithinkCode({ ...moutai, market: 'HK', exchange: 'HKEX', displaySymbol: '00700' })).toBeNull();
    expect(hithinkCode({ ...moutai, assetType: 'etf', displaySymbol: '510300' })).toBeNull();
    // A prefix/exchange disagreement is not silently resolved.
    expect(hithinkCode({ ...moutai, displaySymbol: '000001', exchange: 'CNE' })).toBe('000001.SZ');
  });

  it('maps snapshot rows: ms timestamp to seconds, percent as percent, no zero-filling', () => {
    const byCode = new Map([
      ['600519.SH', moutai],
      ['000001.SH', sseIndex],
    ]);
    const quotes = parseHithinkSnapshot(
      [
        {
          thscode: '600519.SH',
          ticker: '600519',
          last_price: 1277.8,
          price_change: 21.8,
          price_change_ratio_pct: 1.735669,
          open_price: 1252.08,
          high_price: 1282,
          low_price: 1250.21,
          prev_price: 1256,
          volume: 3098875,
          turnover: 3937375200,
        },
        // Null last price must be dropped, never shown as 0.
        { thscode: '000001.SH', last_price: null, prev_price: 3375.85 },
        // Unknown codes are ignored.
        { thscode: '999999.SH', last_price: 10 },
      ],
      byCode,
      'unverified',
      1_784_275_991_000,
      1_784_275_999_000,
    );
    expect(quotes).toHaveLength(1);
    const q = quotes[0];
    expect(q.instrumentId).toBe('equity:CN:600519');
    expect(q.provider).toBe('hithink');
    expect(q.last).toBe(1277.8);
    expect(q.previousClose).toBe(1256);
    expect(q.changePercent).toBeCloseTo(1.735669, 5);
    expect(q.volume).toBe(3098875);
    expect(q.currency).toBe('CNY');
    expect(q.tier).toBe('unverified');
    // Vendor timestamp is milliseconds; Quote.exchangeTimestamp is epoch seconds.
    expect(q.exchangeTimestamp).toBe(1_784_275_991);
    expect(q.exchangeTimestamp!).toBeLessThan(1e11);
    expect(q.receivedAt).toBe(1_784_275_999_000);
  });

  it('derives change from previous close when the vendor omits it', () => {
    const [q] = parseHithinkSnapshot(
      [{ thscode: '600519.SH', last_price: 110, prev_price: 100 }],
      new Map([['600519.SH', moutai]]),
      'unverified',
      null,
    );
    expect(q.change).toBeCloseTo(10, 6);
    expect(q.changePercent).toBeCloseTo(10, 6);
    expect(q.exchangeTimestamp).toBeNull();
  });

  it('parses daily bars from Shanghai-midnight millisecond stamps', () => {
    // 2024-05-20 00:00 Asia/Shanghai == 2024-05-19T16:00:00Z
    const bar = parseHithinkBar({
      date_ms: 1_716_134_400_000,
      open_price: 1611.602,
      high_price: 1626.602,
      low_price: 1601.722,
      close_price: 1602.612,
      volume: 3142572,
      turnover: 5401389334.87,
    });
    expect(bar).not.toBeNull();
    expect(bar!.time).toBe(1_716_134_400);
    expect(new Date(bar!.time * 1000).toISOString()).toBe('2024-05-19T16:00:00.000Z');
    expect(bar!.close).toBe(1602.612);
    // Rows missing a price are rejected, not zero-filled.
    expect(parseHithinkBar({ date_ms: 1_716_134_400_000, open_price: null, high_price: 1, low_price: 1, close_price: 1 })).toBeNull();
  });

  it('maps the documented business error codes to honest failure reasons', () => {
    expect(hithinkFailure(2001, 'unauthenticated').reason).toBe('no-key');
    expect(hithinkFailure(2003, 'invalid key').reason).toBe('no-key');
    expect(hithinkFailure(2004, 'not entitled').reason).toBe('unsupported');
    expect(hithinkFailure(3001, 'unknown target').reason).toBe('not-found');
    expect(hithinkFailure(1002, 'bad param').reason).toBe('unsupported');
    expect(hithinkFailure(5001, 'upstream').reason).toBe('network');
    const limited = hithinkFailure(4001, 'rate_limited', 429);
    expect(limited.reason).toBe('rate-limited');
    const daily = hithinkFailure(4001, 'daily_limited', 429);
    expect(daily.reason).toBe('rate-limited');
    expect(daily.retryAfterMs).toBeGreaterThan(3_600_000);
  });

  it('reports no-key instead of calling the network when the key is absent', async () => {
    delete process.env.HITHINK_FINANCE_API_KEY;
    const res = await hithink.getQuotes([moutai]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('no-key');
      expect(res.message).toContain('HITHINK_FINANCE_API_KEY');
    }
    const bars = await hithink.getHistoricalBars(moutai, '3M', '1d');
    expect(bars.ok).toBe(false);
    if (!bars.ok) expect(bars.reason).toBe('no-key');
  });

  it('stays at unverified tier unless the operator sets a documented tier', () => {
    delete process.env.HITHINK_FEED_TIER;
    expect(hithink.declaredTier('CN')).toBe('unverified');
    process.env.HITHINK_FEED_TIER = 'realtime';
    expect(hithink.declaredTier('CN')).toBe('realtime');
    process.env.HITHINK_FEED_TIER = 'nonsense';
    expect(hithink.declaredTier('CN')).toBe('unverified');
    delete process.env.HITHINK_FEED_TIER;
  });
});
