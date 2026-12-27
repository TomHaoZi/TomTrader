import { describe, expect, it, vi } from 'vitest';
vi.hoisted(() => { process.env.TOMTRADER_PUBLIC_FEEDS = '1'; process.env.TOMTRADER_DB = ':memory:'; });
vi.mock('@/server/http', () => ({ fetchJson: vi.fn(), raw: vi.fn() }));
import { raw } from '@/server/http';
import { instrumentById } from '@/server/instruments';
import { sina, sinaCode } from '@/server/providers/sina';
import { symbolFor } from '@/server/providers/provider';

/**
 * The device found GC=F/CL=F bars empty with Yahoo 403. Sina's keyless
 * JSONP history was verified live 2026-12-22 against the independent Tencent
 * hf_ quotes (GC close 3631.8 vs quote 3632.19, CL 81.66/81.59, HG 548.55/
 * 548.5) and runs through the latest session; the weekly endpoint answers
 * zero rows, so it stays unsupported rather than approximated.
 */
describe('Sina world-futures history', () => {
  it('maps only the five front months this app carries', () => {
    expect(sinaCode(instrumentById('commodity:US:GC=F')!)).toBe('GC');
    expect(sinaCode(instrumentById('commodity:US:NG=F')!)).toBe('NG');
    expect(sinaCode(instrumentById('equity:US:AAPL')!)).toBeNull();
    expect(sinaCode(instrumentById('currency:US:EURUSD=X')!)).toBeNull();
  });

  it('parses the JSONP daily rows, drops placeholder volumes, keeps the plan label', async () => {
    const body = `/*<script>location.href='//sina.com';</script>*/\nvar t=([{"date":"2026-12-18","open":"3717.500","high":"3720.000","low":"3660.000","close":"3675.200","volume":"0"},{"date":"2026-12-21","open":"3677.900","high":"3690.000","low":"3620.000","close":"3631.800","volume":"0"}]);`;
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 200, headers: new Headers(), body } } as never);
    const res = await sina.getHistoricalBars(instrumentById('commodity:US:GC=F')!, '1M', '1d');
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    expect(res.data.interval).toBe('1d');
    expect(res.data.meta.provider).toBe('sina');
    expect(res.data.bars.length).toBe(2);
    expect(res.data.bars.at(-1)!.close).toBe(3631.8);
    expect(res.data.bars[0].volume).toBeNull(); // '0' volume rows are placeholders
  });

  it('scales the copper series with the same rule as its quote', async () => {
    const body = 'var t=([{"date":"2026-12-18","open":"548.300","high":"550.000","low":"544.000","close":"546.650","volume":"0"},{"date":"2026-12-21","open":"546.450","high":"550.100","low":"545.000","close":"548.550","volume":"0"}]);';
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 200, headers: new Headers(), body } } as never);
    const res = await sina.getHistoricalBars(instrumentById('commodity:US:HG=F')!, '1M', '1d');
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    expect(res.data.bars.at(-1)!.close).toBeCloseTo(5.4855, 6);
  });

  it('parses the TOPIX row captured live 2026-12-22 (last closes the gap to 09:00 JST)', async () => {
    // 3932.89 − 23.20 = 3909.69 (f9) arithmetic self-check; stamp 10:25 Beijing
    // = 11:25 Tokyo, mid-session — the row the device was missing for ^TPX.
    const body = 'var hq_str_znb_TOPIX="日本东证指数,3932.8900,23.20,0.59,,,2026-12-22,10:25:01,3921.6600,3909.6900,3941.4700,3920.1000";';
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 200, headers: new Headers(), body } } as never);
    const res = await sina.getQuotes([instrumentById('index:JP:^TPX')!]);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    const q = res.data[0];
    expect(q.last).toBe(3932.89);
    expect(q.previousClose).toBe(3909.69);
    expect(q.change).toBeCloseTo(23.2, 6);
    expect(q.exchangeTimestamp).toBe(Date.UTC(2026, 11, 22, 2, 25, 1) / 1000);
  });

  it('parses the 13-field CAC row whose prev equals the device Eastmoney print', async () => {
    // Captured 2026-12-22: 8224.0195 − 69.71 = 8154.3101 — exactly the value
    // the tablet saw from Eastmoney the day before. Cross-feed agreement,
    // not a guess.
    const body = 'var hq_str_znb_CAC="法国CAC40,8224.0195,69.71,0.85,9/26/2025,1758859200,2026-12-22,00:29:46,8172.5996,8154.3101,8230.1000,8166.2000";';
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 200, headers: new Headers(), body } } as never);
    const res = await sina.getQuotes([instrumentById('index:FR:^FCHI')!]);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    const q = res.data[0];
    expect(q.last).toBe(8224.0195);
    expect(q.previousClose).toBe(8154.3101);
    expect(q.change).toBeCloseTo(69.71, 6); // the row's own change field
    expect(q.exchangeTimestamp).toBe(Date.UTC(2026, 11, 21, 16, 29, 46) / 1000); // 00:29:46 Beijing
  });

  it('refuses weekly and non-commodity instruments instead of guessing', async () => {
    const wk = await sina.getHistoricalBars(instrumentById('commodity:US:GC=F')!, '1Y', '1wk');
    expect(!wk.ok && wk.reason).toBe('unsupported');
    const eq = await sina.getHistoricalBars(instrumentById('equity:US:AAPL')!, '1M', '1d');
    expect(!eq.ok && eq.reason).toBe('unsupported');
    expect(raw).not.toHaveBeenCalled();
  });
});

describe('Sina znb_ global-index quotes (verified 2026-12-22)', () => {
  it('maps only the cross-checked codes and never the timestamp-less int_ family', () => {
    expect(symbolFor(instrumentById('index:DE:^GDAXI')!, 'sina')).toBe('znb_DAX');
    expect(symbolFor(instrumentById('index:JP:^N225')!, 'sina')).toBe('znb_NKY');
    expect(symbolFor(instrumentById('index:GB:^FTSE')!, 'sina')).toBe('znb_FTSE');
    expect(symbolFor(instrumentById('index:US:^VIX')!, 'sina')).toBe('znb_VIX');
    // Second verified wave (2026-12-22): prev-close fields equal the device's
    // Eastmoney prints to the tick — CAC 8154.31, SENSEX 83654.4, IBOV
    // 165061.41, SX5E 6120.59 — and the rows carry the full 13-field shape.
    expect(symbolFor(instrumentById('index:FR:^FCHI')!, 'sina')).toBe('znb_CAC');
    expect(symbolFor(instrumentById('index:EU:^STOXX')!, 'sina')).toBe('znb_SX5E');
    expect(symbolFor(instrumentById('index:IN:^BSESN')!, 'sina')).toBe('znb_SENSEX');
    expect(symbolFor(instrumentById('index:BR:^BVSP')!, 'sina')).toBe('znb_IBOV');
    expect(symbolFor(instrumentById('index:JP:^TPX')!, 'sina')).toBe('znb_TOPIX');
    // TWII (every candidate empty), RUT and TPX stay unmapped — no verified code.
    expect(symbolFor(instrumentById('index:TW:^TWII')!, 'sina')).toBeNull();
    expect(symbolFor(instrumentById('index:US:^RUT')!, 'sina')).toBeNull();
  });

  it('parses a znb row with Beijing clock — figures equal the independent Tencent ukUKX quote', async () => {
    // Same close captured from qt.gtimg.cn ukUKX minutes earlier:
    // 10753.45 / prev 10684.84 / open 10685.20 / high 10753.45 / low 10661.37.
    const body = 'var hq_str_znb_FTSE="富时100指数,10753.4500,68.61,0.64,,,2026-12-22,00:35:00,10685.2000,10684.8400,10753.4500,10661.3700";';
    vi.mocked(raw).mockResolvedValue({ ok: true, res: { status: 200, headers: new Headers(), body } } as never);
    const res = await sina.getQuotes([instrumentById('index:GB:^FTSE')!, instrumentById('index:TW:^TWII')!]);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    expect(res.data.length).toBe(1); // TWII unmapped stays absent
    const ftse = res.data[0];
    expect(ftse.last).toBe(10753.45);
    expect(ftse.previousClose).toBe(10684.84);
    expect(ftse.change).toBeCloseTo(10753.45 - 10684.84, 4);
    expect(ftse.dayLow).toBe(10661.37);
    // 00:35 Beijing on 2026-12-22 = 16:35 UTC on 2026-12-21 (LSE close) ✓
    expect(ftse.exchangeTimestamp).toBe(Date.UTC(2026, 11, 21, 16, 35) / 1000);
  });
});
