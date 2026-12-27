import { expect, type Page } from '@playwright/test';
import type { DataQuality, MarketState } from '../../../src/server/types';
import type { OverviewResponse, QuoteSnapshot, SseFrame } from '../../../src/shared/api';

/**
 * The rig for specs that render a controlled overview board: the demo server
 * answers with its own data, and these helpers replace the payload and the
 * stream so a test sees exactly the board state it names.
 */

export async function stubStream(page: Page) {
  // No live frames, so the routed payload is exactly what the page shows —
  // unless a test delivers a frame through the stub, which it can reach.
  await page.addInitScript(() => {
    class TestEventSource {
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        (window as unknown as { __ttStream?: TestEventSource }).__ttStream = this;
        setTimeout(() => this.onopen?.(), 0);
      }
      close() { this.onmessage = null; }
    }
    Object.defineProperty(window, 'EventSource', { value: TestEventSource });
  });
}

/** Hand a frame to the page's stream exactly as the server would. */
export async function deliver(page: Page, frame: SseFrame): Promise<void> {
  await page.evaluate((data) => {
    const stream = (window as unknown as { __ttStream?: { onmessage?: (event: { data: string }) => void } }).__ttStream;
    stream?.onmessage?.({ data });
  }, JSON.stringify(frame));
}

export function stateFrame(sources: OverviewResponse['sources']): SseFrame {
  const at = Date.now();
  return {
    type: 'state',
    at,
    state: { connectedAt: at, pollingIntervalMs: 5000, subscribed: 0, paused: false, lastRefreshAt: at, lastErrorAt: null, lastError: null, sources },
  };
}

export function answered(base: OverviewResponse, count: number): OverviewResponse['sources'] {
  return base.sources.map((s, i) => ({ ...s, ok: i < count, lastAttemptAt: Date.now(), lastSuccessAt: i < count ? Date.now() : null }));
}

/**
 * The tablet's real state at one moment: a source has answered before and is
 * now being refused — `lastSuccessAt` set, the vendor cooling-down clock running.
 */
export function cooling(base: OverviewResponse): OverviewResponse['sources'] {
  return base.sources.map((s, i) => ({ ...s, ok: i < 2, lastAttemptAt: Date.now(), lastSuccessAt: i < 2 ? Date.now() : null, consecutiveErrors: i < 2 ? 5 : 0, cooldownMs: i < 2 ? 300_000 : 0, cooling: i < 2 }));
}

export function silent(base: OverviewResponse): OverviewResponse['sources'] {
  return base.sources.map((s) => ({ ...s, ok: false, lastAttemptAt: null, lastSuccessAt: null }));
}

export function paint(payload: OverviewResponse, pick: (index: number) => { quality: DataQuality; state: MarketState }): OverviewResponse {
  let index = 0;
  const snap = (s: QuoteSnapshot): QuoteSnapshot => {
    const { quality, state } = pick(index++);
    return { ...s, quote: s.quote ? { ...s.quote, quality } : null, status: { ...s.status, state } };
  };
  return {
    ...payload,
    groups: payload.groups.map((g) => ({ ...g, snapshots: g.snapshots.map(snap) })),
    commodities: payload.commodities.map(snap),
    currencies: payload.currencies.map(snap),
  };
}

export async function show(page: Page, payload: OverviewResponse): Promise<void> {
  await stubStream(page);
  await page.route((url) => url.pathname === '/api/overview', (route) => route.fulfill({ json: payload }));
  await page.goto('/');
  // The subtitle only renders once the board is on screen, so the assertions
  // below cannot pass against a still-loading page.
  await expect(page.getByText(/venues trading/)).toBeVisible({ timeout: 30_000 });
}
