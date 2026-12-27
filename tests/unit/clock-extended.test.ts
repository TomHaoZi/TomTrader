import { describe, expect, it, vi } from 'vitest';
vi.hoisted(() => { process.env.TOMTRADER_DB = ':memory:'; process.env.TOMTRADER_PUBLIC_FEEDS = '1'; });
import { buildClock } from '@/server/clockClient';

describe('clock lanes carry extended windows', () => {
  it('US venues ship pre AND after bands; Brazil ships the auction; closed days ship none', () => {
    const rows = buildClock(Date.UTC(2026, 11, 23, 12, 0), ['XNYS', 'BVMF', 'HKEX', 'XTKS']); // Wednesday 12:00 UTC
    const xnys = rows.find((r) => r.exchange === 'XNYS')!;
    const kinds = xnys.extendedToday.map((w) => w.kind);
    expect(kinds).toContain('pre');
    expect(kinds).toContain('after');
    const pre = xnys.extendedToday.find((w) => w.kind === 'pre')!;
    expect(pre.openAt).toBe(Date.UTC(2026, 11, 23, 9, 0)); // 04:00 EST
    expect(pre.closeAt).toBe(Date.UTC(2026, 11, 23, 14, 30)); // regular open
    const bvmf = rows.find((r) => r.exchange === 'BVMF')!;
    expect(bvmf.extendedToday.map((w) => w.kind)).toEqual(['pre', 'after']); // auction + closing call
    const hk = rows.find((r) => r.exchange === 'HKEX')!;
    expect(hk.extendedToday.length).toBeGreaterThanOrEqual(1);
    // Christmas: no windows for a venue that is closed all day.
    const xmas = buildClock(Date.UTC(2026, 11, 25, 12, 0), ['XNYS']).find((r) => r.exchange === 'XNYS')!;
    expect(xmas.extendedToday).toEqual([]);
  });
});
