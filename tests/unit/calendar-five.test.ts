import { describe, expect, it } from 'vitest';
import { extendedWindows, getMarketStatus } from '@/server/marketstatus';

/**
 * The five boards the tablet's clock returned as `unavailable` (2026-12-22):
 * their holiday tables are now cross-checked against the exchanges' official
 * 2026 calendars (see tools/verify-calendar.mts), so the clock must speak
 * open/closed with bilingual event words like every other venue.
 */
describe('KRX/TWSE/NSE/BSE/BVMF live statuses', () => {
  it('KRX opens 09:00–15:30 KST', () => {
    expect(getMarketStatus('KRX', Date.UTC(2026, 11, 23, 1, 30)).state).toBe('open'); // 10:30 KST
    expect(getMarketStatus('KRX', Date.UTC(2026, 11, 23, 7, 0)).state).toBe('closed'); // 16:00 KST
    expect(getMarketStatus('KRX', Date.UTC(2026, 11, 23, 7, 0)).nextEventLabelZh).toBeTruthy();
  });
  it('TWSE runs 09:30–13:30 TST', () => {
    expect(getMarketStatus('TWSE', Date.UTC(2026, 11, 23, 1, 45)).state).toBe('open'); // 09:45
    expect(getMarketStatus('TWSE', Date.UTC(2026, 11, 23, 5, 45)).state).toBe('closed'); // 13:45
  });
  it('NSE/BSE run 09:15–15:30 IST and Chuseok shuts Seoul', () => {
    expect(getMarketStatus('NSE', Date.UTC(2026, 11, 23, 4, 0)).state).toBe('open'); // 09:30 IST
    expect(getMarketStatus('BSE', Date.UTC(2026, 11, 23, 10, 30)).state).toBe('closed'); // 16:00 IST
    const t = getMarketStatus('KRX', Date.UTC(2026, 8, 25, 1, 0)); // Fri 2026-09-25 KST
    expect(t.state).toBe('holiday');
    expect(t.reason).toMatch(/Chuseok/i);
  });
  it('B3 Ash Wednesday opens 13:00 BRT, not the usual 10:00', () => {
    // The late-open half day the model used to miss (10:00–13:00 read `open`
    // while the board traded nothing).
    const before = getMarketStatus('BVMF', Date.UTC(2026, 1, 18, 13, 30)); // 10:30 BRT
    expect(before.state).toBe('closed');
    expect(before.reason).toMatch(/Ash Wednesday/i);
    expect(before.nextOpenAt).toBe(Date.UTC(2026, 1, 18, 16, 0)); // 13:00 BRT
    expect(before.isHalfDay).toBe(true);
    const running = getMarketStatus('BVMF', Date.UTC(2026, 1, 18, 17, 0)); // 14:00 BRT
    expect(running.state).toBe('open');
    expect(running.isHalfDay).toBe(true);
  });

  it("B3's close follows New York DST: 17:55 BRT winter, 16:55 BRT summer", () => {
    // B3 circular (verified 2026-12-22): the equity session ends one hour
    // earlier while NY is on daylight saving — per-DAY offset, no dates.
    expect(getMarketStatus('BVMF', Date.UTC(2026, 11, 23, 20, 30)).state).toBe('open'); // 17:30 winter BRT
    expect(getMarketStatus('BVMF', Date.UTC(2026, 11, 23, 21, 0)).state).toBe('closed'); // 18:00 BRT — past 17:55
    expect(getMarketStatus('BVMF', Date.UTC(2026, 6, 6, 19, 30)).state).toBe('open'); // 16:30 summer BRT
    expect(getMarketStatus('BVMF', Date.UTC(2026, 6, 6, 20, 0)).state).toBe('closed'); // 17:00 BRT — past 16:55
  });

  it('B3 pré-abertura: 09:45–10:00 BRT reads pre-market, not closed', () => {
    // B3's opening auction per its Oct-2026 circular (verified 2026-12-22).
    const before = getMarketStatus('BVMF', Date.UTC(2026, 11, 23, 12, 40)); // 09:40 BRT
    expect(before.state).toBe('closed');
    const auction = getMarketStatus('BVMF', Date.UTC(2026, 11, 23, 12, 50)); // 09:50 BRT
    expect(auction.state).toBe('pre-market');
    const live = getMarketStatus('BVMF', Date.UTC(2026, 11, 23, 13, 10)); // 10:10 BRT
    expect(live.state).toBe('open');
    // Holidays still win over the auction window.
    expect(getMarketStatus('BVMF', Date.UTC(2026, 11, 25, 13, 0)).state).toBe('holiday');
  });

  it('B3 closing call: 17:55–18:00 BRT winter, 16:55–17:00 summer — same NY link', () => {
    const winter = extendedWindows('BVMF', '2026-12-23');
    const wAfter = winter.find((w) => w.kind === 'after')!;
    expect(wAfter.openAt).toBe(Date.UTC(2026, 11, 23, 20, 55)); // 17:55 close
    expect(wAfter.closeAt).toBe(Date.UTC(2026, 11, 23, 21, 0)); // 18:00 call end
    const summer = extendedWindows('BVMF', '2026-07-06');
    const sAfter = summer.find((w) => w.kind === 'after')!;
    expect(sAfter.openAt).toBe(Date.UTC(2026, 6, 6, 19, 55)); // 16:55 close
    expect(sAfter.closeAt).toBe(Date.UTC(2026, 6, 6, 20, 0)); // 17:00 call end
    // The auction window sits between the pre band and the regular open.
    const ash = extendedWindows('BVMF', '2026-02-18');
    expect(ash.map((w) => [w.kind, w.openAt, w.closeAt])).toEqual([
      ['pre', Date.UTC(2026, 1, 18, 15, 45), Date.UTC(2026, 1, 18, 16, 0)],
      ['after', Date.UTC(2026, 1, 18, 20, 55), Date.UTC(2026, 1, 18, 21, 0)],
    ]);
  });

  it('BVMF trades 10:00–17:00 BRT (UTC-3, no DST)', () => {
    expect(getMarketStatus('BVMF', Date.UTC(2026, 11, 23, 13, 30)).state).toBe('open'); // 10:30 BRT
    expect(getMarketStatus('BVMF', Date.UTC(2026, 11, 23, 21, 0)).state).toBe('closed'); // 18:00 BRT
  });
});
