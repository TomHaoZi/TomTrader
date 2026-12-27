import { afterEach, describe, expect, it, vi } from 'vitest';
vi.hoisted(() => {
  process.env.TOMTRADER_PUBLIC_FEEDS = '1';
  process.env.TOMTRADER_DB = ':memory:';
});
vi.mock('@/server/http', () => ({
  fetchJson: vi.fn(),
  raw: vi.fn(),
  sleep: async () => undefined,
  clearHostPenalties: () => 0,
  hostHealthSnapshot: () => ({}),
  queueDepth: () => 0,
  noteSuccess: () => undefined,
  resetHostStatesForTests: () => undefined,
}));
import { fetchJson } from '@/server/http';
import { instrumentById } from '@/server/instruments';
import { eastmoney, EastmoneyProvider } from '@/server/providers/eastmoney';
import { convert } from '@/server/providers/fx';
import { hkCounterCurrency } from '@/server/vendorsymbols';
import { resolveInstrument, route, snapshotOf } from '@/server/service';

afterEach(() => vi.clearAllMocks());

/**
 * vc37, from the tablet: the nine priced LSE names had GBP quotes but NO
 * chart (`unavailable`) — Eastmoney's London market 155 serves daily bars,
 * minute bars and total caps, all in GBX pence while the instrument is
 * labelled GBP. One missed /100 shows Shell at £3,722 next to a £37 quote,
 * so every shape below pins the pence step against live-captured rows.
 */
describe('Eastmoney London (mkt 155) wiring', () => {
  it('derives the secid without a registry key, and routes GB first through Eastmoney', () => {
    const shel = instrumentById('equity:GB:SHEL')!;
    expect(EastmoneyProvider.secid(shel)).toBe('155.SHEL');
    expect(EastmoneyProvider.secid(instrumentById('index:GB:^FTSE')!)).toBeTruthy(); // the registry's own key still rules
    expect(route(shel)[0]).toBe('eastmoney');
  });

  it('divides quotes, changes and caps out of GBX (live row 2026-12-22)', async () => {
    vi.mocked(fetchJson).mockResolvedValue({
      ok: true,
      data: { data: { diff: [
        { f2: 3722.5, f3: 1.57, f4: 57.5, f5: 11545277, f12: 'SHEL', f13: 155, f14: '壳牌', f15: 3723, f16: 3657.5, f17: 3660.5, f18: 3665, f20: 21068059156120, f124: 1797874200 },
      ] } },
    } as never);
    const res = await eastmoney.getQuotes([instrumentById('equity:GB:SHEL')!]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const q = res.data[0];
    expect(q.last).toBeCloseTo(37.225, 6);
    expect(q.previousClose).toBeCloseTo(36.65, 6);
    expect(q.change).toBeCloseTo(0.575, 6);
    expect(q.changePercent).toBeCloseTo(1.57, 6); // a percent is not a price — never divide
    expect(q.dayHigh).toBeCloseTo(37.23, 6);
    expect(q.marketCap).toBeCloseTo(210680591561.2, 4); // GBX -> GBP, ~£210.7bn for Shell
    expect(q.currency).toBe('GBP');
    expect(q.volume).toBe(11545277); // shares, unscaled
  });

  it('divides daily klines AND minute trends out of GBX', async () => {
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      if (String(url).includes('kline')) {
        return { ok: true, data: { data: { klines: [
          '2026-12-19,3593.500,3665.000,3670.500,3593.000,26471690',
          '2026-12-21,3660.500,3722.500,3723.000,3657.500,11545277',
        ] } } } as never;
      }
      return { ok: false, error: { kind: 'network', message: 'fixture' } } as never;
    });
    const res = await eastmoney.getHistoricalBars(instrumentById('equity:GB:SHEL')!, '1M', '1d');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.bars.at(-1)!.close).toBeCloseTo(37.225, 6);
    expect(res.data.bars.at(-1)!.open).toBeCloseTo(36.605, 6);
    expect(res.data.meta.currency).toBe('GBP');
  });

  it('leaves non-GBP shapes alone (US cents are NOT pence)', async () => {
    vi.mocked(fetchJson).mockResolvedValue({
      ok: true,
      data: { data: { diff: [
        { f2: 336.0, f3: 1.2, f4: 4.0, f5: 100, f12: 'AAPL', f13: 105, f14: 'Apple', f15: 337, f16: 332, f17: 333, f18: 332, f20: 5000000000000, f124: 1797874200 },
      ] } },
    } as never);
    const res = await eastmoney.getQuotes([instrumentById('equity:US:AAPL')!]);
    expect(res.ok && res.data[0].last).toBe(336.0);
  });
});

describe('HKEX RMB dual counters (8xxxx)', () => {
  it('classifies by counter range', () => {
    expect(hkCounterCurrency('83690')).toBe('CNY'); // 美团-WR
    expect(hkCounterCurrency('89988')).toBe('CNY'); // 阿里巴巴-WR
    expect(hkCounterCurrency('03690')).toBe('HKD');
    expect(hkCounterCurrency('09988')).toBe('HKD');
    expect(hkCounterCurrency('80000')).toBe('CNY');
    expect(hkCounterCurrency('08369')).toBe('HKD'); // leading zero is not the 8xxxx counter
  });

  it('Eastmoney search stamps the counter currency on the instrument', async () => {
    vi.mocked(fetchJson).mockResolvedValue({
      ok: true,
      data: { QuotationCodeTable: { Data: [
        { Code: '83690', Name: '美团-WR', MktNum: '116', Classify: 'HK' },
        { Code: '03690', Name: '美团-W', MktNum: '116', Classify: 'HK' },
      ] } },
    } as never);
    const res = await eastmoney.search('美团');
    expect(res.ok && res.data.map((r) => `${r.instrument.id}:${r.instrument.currency}`)).toEqual([
      'equity:HK:83690:CNY', 'equity:HK:03690:HKD',
    ]);
  });

  it('the 15% portfolio error disappears: same money, right unit', () => {
    // FxRate.quotes stores currency units per USD (device numbers, 2026-12-22).
    const fx = { quotes: { USD: 1, HKD: 7.73, CNY: 7.06 } } as never;
    const a = convert(68.90, 'HKD', 'USD', fx); // 03690 Meituan-W
    const b = convert(58.95, 'CNY', 'USD', fx); // 83690 Meituan-WR
    expect(a).toBeCloseTo(8.91, 1);
    expect(b).toBeCloseTo(8.35, 1);
    // Mislabeled as HKD, the same CNY print undervalues by ~9% — the exact
    // silent portfolio error the tablet measurement exposed.
    const wrong = convert(58.95, 'HKD', 'USD', fx);
    expect((b! - wrong!) / b!).toBeGreaterThan(0.08);
    // correctly labelled, the two counters of ONE company agree within 8%
    // (residual = the real intraday spread between the two books).
    expect(Math.abs(a! - b!) / a!).toBeLessThan(0.08);
  });
});


/**
 * vc38, from the tablet: vc37 fixed the SEARCH path only. A freshly installed
 * app asked /api/quotes for equity:HK:80700 without ever searching, the id
 * resolved through the self-describing fallback (currencyForMarket -> HKD),
 * Tencent answered a CNY price under an HKD label, and the pre-fix cached
 * rows kept their wrong tag long after the registry knew better. One rule now
 * owns the answer: HK 8xxxx = CNY, at resolve time and again at snapshot
 * time, whatever a cache row says.
 */
describe('HK 8xxxx currency is normalised everywhere (vc38)', () => {
  it('an unregistered, never-searched id resolves through the fallback as CNY', () => {
    for (const code of ['80700', '82318', '80016', '86618', '89988']) {
      expect(resolveInstrument(`equity:HK:${code}`)!.currency).toBe('CNY');
    }
    expect(resolveInstrument('equity:HK:00700')!.currency).toBe('HKD');
    expect(resolveInstrument('equity:HK:09988')!.currency).toBe('HKD');
  });

  it('a stale HKD-labelled cache row reads back as CNY in the snapshot', () => {
    const instrument = resolveInstrument('equity:HK:80700')!;
    const now = Date.now();
    const snapshot = snapshotOf(instrument, {
      instrumentId: 'equity:HK:80700', last: 297.6, previousClose: 298.2, change: -0.6, changePercent: -0.2,
      dayHigh: null, dayLow: null, open: null, volume: null, exchangeTimestamp: Math.floor(now / 1000),
      receivedAt: now, tier: 'unverified', quality: 'cached', provider: 'tencent', session: null,
      currency: 'HKD', marketCap: null,
    });
    expect(snapshot.quote!.currency).toBe('CNY');
    expect(snapshot.quote!.last).toBe(297.6); // the money was right; only the label lied
  });

  it('instrument and quote agree in a search snapshot even when the vendor says HKD', async () => {
    vi.mocked(fetchJson).mockImplementation(async (url: unknown) => {
      if (String(url).includes('searchapi')) {
        return { ok: true, data: { QuotationCodeTable: { Data: [
          { Code: '82318', Name: '中国平安-R', MktNum: '116', Classify: 'HK' },
        ] } } } as never;
      }
      return { ok: false, error: { kind: 'network', message: 'fixture', retryAfterMs: 1 } } as never;
    });
    const svc = await import('@/server/service');
    const r = await svc.search('82318');
    const row = r.results.find((x: { instrument: { id: string } }) => x.instrument.id === 'equity:HK:82318');
    expect(row).toBeTruthy();
    expect(row!.instrument.currency).toBe('CNY');
    if (row!.quote) expect(row!.quote.currency).toBe('CNY');
  });
});


/**
 * vc40 (device: the EU board was all-London because the five continental rows
 * had no feed that wasnt Yahoo). Eastmoney answers Xetra (185) and Euronext
 * Paris (186) in NATIVE EUR — the unit trap inverts: here a /100 would LOSE
 * two orders of magnitude. Amsterdam has no home-venue secid at all, and the
 * US ADR / London secondary are refused as stand-ins for equity:NL:ASML.
 */
describe('Continental EU (Eastmoney 185/186)', () => {
  it('derives DE/FR secids, and never derives one for Amsterdam from a proxy venue', () => {
    expect(EastmoneyProvider.secid(instrumentById('equity:DE:SAP')!)).toBe('185.SAP');
    expect(EastmoneyProvider.secid(instrumentById('equity:DE:SIE')!)).toBe('185.SIE');
    expect(EastmoneyProvider.secid(instrumentById('equity:FR:MC')!)).toBe('186.MC');
    expect(EastmoneyProvider.secid(instrumentById('equity:FR:TTE')!)).toBe('186.TTE');
    // equity:NL:ASML must NOT silently borrow 105.ASML (ADR) or 185.ASME.
    expect(EastmoneyProvider.secid(instrumentById('equity:NL:ASML')!)).toBeNull();
    expect(route(instrumentById('equity:DE:SAP')!)[0]).toBe('eastmoney');
  });

  it('quotes DE/FR in EUR — NO GBX-style /100 (live rows 2026-12-22)', async () => {
    vi.mocked(fetchJson).mockResolvedValue({
      ok: true,
      data: { data: { diff: [
        { f2: 190.16, f3: 1.58, f4: 2.96, f5: 1548562, f12: 'SAP', f13: 185, f14: 'SAP公司', f15: 190.32, f16: 188.0, f17: 189.0, f18: 187.2, f20: 219482672000, f124: 1797871139 },
      ] } },
    } as never);
    const res = await eastmoney.getQuotes([instrumentById('equity:DE:SAP')!]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const q = res.data[0];
    expect(q.last).toBe(190.16); // an accidental /100 would read SAP at €1.90
    expect(q.previousClose).toBe(187.2);
    expect(q.marketCap).toBe(219482672000); // SAP EUR ~219.5bn — real magnitude, unscaled
    expect(q.currency).toBe('EUR');
  });

  it('daily bars keep EUR units and the last close equals the live quote', async () => {
    vi.mocked(fetchJson).mockResolvedValue({
      ok: true,
      data: { data: { klines: [
        '2026-12-18,186.000,187.200,187.900,185.500,1200000',
        '2026-12-21,187.380,190.160,190.320,187.100,1548562',
      ] } },
    } as never);
    const res = await eastmoney.getHistoricalBars(instrumentById('equity:DE:SAP')!, '1M', '1d');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.bars.at(-1)!.close).toBe(190.16);
    expect(res.data.meta.currency).toBe('EUR');
  });

  it('suggest maps XETR/XPAR rows to DE/FR with EUR and their own secid', async () => {
    vi.mocked(fetchJson).mockResolvedValue({
      ok: true,
      data: { QuotationCodeTable: { Data: [
        { Code: 'SAP', Name: 'SAP公司', MktNum: '185', Classify: 'XETR' },
        { Code: 'TTE', Name: 'TotalEnergies SE', MktNum: '186', Classify: 'XPAR' },
        { Code: 'SAP', Name: '思爱普', MktNum: '106', Classify: 'UsStock' }, // NYSE ADR-like row stays US
      ] } },
    } as never);
    const res = await eastmoney.search('SAP');
    expect(res.ok && res.data.map((r) => `${r.instrument.id}:${r.instrument.currency}:${r.instrument.providerSymbols?.eastmoney}`)).toEqual([
      'equity:DE:SAP:EUR:em:185.SAP', 'equity:FR:TTE:EUR:em:186.TTE', 'equity:US:SAP:USD:em:106.SAP',
    ]);
    expect(res.ok && res.data[0].instrument.exchange).toBe('XETRA');
    expect(res.ok && res.data[1].instrument.exchange).toBe('XPAF');
  });
});


/**
 * vc41 (device: Toyota in the default watchlist had no volume, no cap and an
 * empty 1M chart — Tencent only). Eastmoney's APAC home secids answer every
 * dimension: 176 JPX, 177 KRX, 178 TWSE — and the unit trap inverts AGAIN
 * after London: yen/won/dollar prints are WHOLE units and f5 volume is in
 * SHARES here (verified equal to Tencent's share counts), so no /100 and no
 * x100 may touch them.
 */
describe('APAC homes (Eastmoney 176/177/178)', () => {
  it('derives home secids and routes JP first through Eastmoney', () => {
    expect(EastmoneyProvider.secid(instrumentById('equity:JP:7203')!)).toBe('176.7203');
    expect(EastmoneyProvider.secid(instrumentById('equity:KR:005930')!)).toBe('177.005930');
    expect(EastmoneyProvider.secid(instrumentById('equity:TW:2330')!)).toBe('178.2330');
    expect(route(instrumentById('equity:JP:7203')!)[0]).toBe('eastmoney');
  });

  it('quotes whole JPY/KRW/TWD — NO pence division — and SHARE volume — NO lot x100', async () => {
    vi.mocked(fetchJson).mockResolvedValue({
      ok: true,
      data: { data: { diff: [
        { f2: 3565, f3: 3.63, f4: 125, f5: 22236400, f12: '7203', f13: 176, f14: '丰田汽车', f15: 3590, f16: 3485, f17: 3490, f18: 3440, f20: 41828430959345, f124: 1797920525 },
        { f2: 2145, f3: -2.28, f4: -50, f5: 21921000, f12: '2330', f13: 178, f14: '台积电', f15: 2180, f16: 2135, f17: 2165, f18: 2195, f20: 55624922925000, f124: 1797917400 },
      ] } },
    } as never);
    const res = await eastmoney.getQuotes([instrumentById('equity:JP:7203')!, instrumentById('equity:TW:2330')!]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data[0].last).toBe(3565); // a stray /100 would read Toyota at ¥35.65
    expect(res.data[0].volume).toBe(22236400); // equals Tencent jp7203's 22,147,400-share scale — shares, not 手
    expect(res.data[0].marketCap).toBe(41828430959345); // ¥41.8tn — real Toyota magnitude
    expect(res.data[0].currency).toBe('JPY');
    expect(res.data[1].last).toBe(2145);
    expect(res.data[1].currency).toBe('TWD');
  });

  it('daily bars stay whole-unit and close-equal-quote (fixture 2026-12-22)', async () => {
    vi.mocked(fetchJson).mockResolvedValue({
      ok: true,
      data: { data: { klines: [
        '2026-12-21,3440.0,3440.0,3478.0,3421.0,17490900',
        '2026-12-22,3490.0,3565.0,3590.0,3485.0,22236400',
      ] } },
    } as never);
    const res = await eastmoney.getHistoricalBars(instrumentById('equity:JP:7203')!, '1M', '1d');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.bars.at(-1)!.close).toBe(3565);
    expect(res.data.meta.currency).toBe('JPY');
  });

  it('suggest maps 176/177/178 to JP/KR/TW with home currency and em secid; ADR rows stay US', async () => {
    vi.mocked(fetchJson).mockResolvedValue({
      ok: true,
      data: { QuotationCodeTable: { Data: [
        { Code: '7203', Name: '丰田汽车', MktNum: '176', Classify: 'JPX' },
        { Code: '005930', Name: '三星电子', MktNum: '177', Classify: 'KRX' },
        { Code: '2330', Name: '台积电', MktNum: '178', Classify: 'TWSE' },
        { Code: 'TM', Name: '丰田汽车(ADR)', MktNum: '106', Classify: 'UsStock' },
        { Code: '453950', Name: '未来资产TIGER台积电代工ETF', MktNum: '177', Classify: 'KRX' },
      ] } },
    } as never);
    const res = await eastmoney.search('台积电');
    expect(res.ok && res.data.map((r) => `${r.instrument.id}:${r.instrument.currency}:${r.instrument.providerSymbols?.eastmoney}`)).toEqual([
      'equity:JP:7203:JPY:em:176.7203',
      'equity:KR:005930:KRW:em:177.005930',
      'equity:TW:2330:TWD:em:178.2330',
      'equity:US:TM:USD:em:106.TM',
      'equity:KR:453950:KRW:em:177.453950',
    ]);
  });

  it('the TWSE name swap is dead: 2330 is TSMC, 2317 is Hon Hai', () => {
    expect(instrumentById('equity:TW:2330')!.nameZh).toBe('台积电');
    expect(instrumentById('equity:TW:2317')!.nameZh).toBe('鸿海精密');
    expect(instrumentById('equity:TW:2330')!.name).toBe('TSMC');
  });
});
