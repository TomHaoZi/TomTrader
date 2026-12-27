import { describe, expect, it, vi } from 'vitest';
vi.hoisted(() => { process.env.TOMTRADER_PUBLIC_FEEDS = '1'; });
vi.mock('@/server/http', () => ({ fetchJson: vi.fn() }));
import { fetchJson } from '@/server/http';
import { instrumentById } from '@/server/instruments';
import { frankfurter } from '@/server/providers/frankfurter';

/**
 * The ECB reference-rate chain wired for FX history (device: 1M–1Y charts
 * empty under Yahoo 403, 2026-12-22). Verified against the live endpoint:
 * USD→KRW 1333.26 for 2026-12-21, USD→CNY 6.7042 same day inside the Tencent
 * whUSDCNY spread. One print per business day ⇒ close-only lines, no candles.
 */
describe('ECB Frankfurter FX history', () => {
  it('builds a dated close-only daily series in pair direction', async () => {
    vi.mocked(fetchJson).mockResolvedValue({
      ok: true,
      data: { rates: { '2026-12-18': { KRW: 1335.0 }, '2026-12-19': { KRW: 1342.9 }, '2026-12-21': { KRW: 1333.26 } } },
    } as never);
    const res = await frankfurter.getHistoricalBars(instrumentById('currency:US:USDKRW=X')!, '1M', '1d');
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    expect(res.data.meta.provider).toBe('frankfurter');
    expect(res.data.bars.length).toBe(3);
    const last = res.data.bars.at(-1)!;
    expect(last.close).toBe(1333.26);
    expect(last.open).toBe(last.close); // one ECB print = a line point, not a candle
    expect(last.volume).toBeNull();
    expect(fetchJson).toHaveBeenCalledWith(expect.stringContaining('frankfurter.app'), expect.objectContaining({ query: expect.objectContaining({ base: 'USD', symbols: 'KRW' }) }));
  });

  it('keeps honest limits: weekly shapes and other asset types decline', async () => {
    const wk = await frankfurter.getHistoricalBars(instrumentById('currency:US:USDKRW=X')!, '1Y', '1wk');
    expect(!wk.ok && wk.reason).toBe('unsupported');
    const five = await frankfurter.getHistoricalBars(instrumentById('currency:US:USDKRW=X')!, '5Y', '1wk');
    expect(!five.ok && five.reason).toBe('unsupported');
    const eq = await frankfurter.getHistoricalBars(instrumentById('equity:US:AAPL')!, '1M', '1d');
    expect(!eq.ok && eq.reason).toBe('unsupported');
  });
});
