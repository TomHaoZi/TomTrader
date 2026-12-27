/**
 * Status-aware polling backoff (vc31 requirement).
 *
 * While a vendor cools down (429/503) or the device is offline (status null),
 * hammering it at the base cadence both wastes the tablet's radio and keeps
 * the outage alive server-side. Each hostile round doubles the wait up to a
 * hard 8× cap; a single healthy 200, a user-triggered reload, or a
 * client-error code (400/404 — more often will not fix a wrong parameter)
 * returns the loop to base immediately.
 */
export class PollBackoff {
  private misses = 0;
  constructor(private readonly baseMs: number, private readonly maxFactor = 8) {
    if (maxFactor < 1) throw new RangeError('maxFactor must be >= 1');
  }

  feedback(status: number | null): void {
    if (status === 429 || status === 503 || status === null) this.misses = Math.min(this.misses + 1, 3);
    else this.misses = 0;
  }

  get delayMs(): number {
    return Math.min(this.baseMs * 2 ** this.misses, this.baseMs * this.maxFactor);
  }

  get backedOff(): boolean {
    return this.misses > 0;
  }

  reset(): void {
    this.misses = 0;
  }
}

/**
 * Wake the loop when the device obviously can again — the network just came
 * back (`online`) or the reader returned to the tab (`visibilitychange` →
 * visible). One debounced tick merges rapid toggles (airplane-mode flapping,
 * alt-tab spam) into a single immediate round; returns a teardown.
 */
export function onWake(cb: () => void, debounceMs = 800): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const fire = () => {
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      cb();
    }, debounceMs);
  };
  const online = () => fire();
  const visible = () => {
    if (typeof document !== 'undefined' && !document.hidden) fire();
  };
  if (typeof window !== 'undefined') window.addEventListener('online', online);
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', visible);
  return () => {
    if (typeof window !== 'undefined') window.removeEventListener('online', online);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', visible);
    if (timer !== null) clearTimeout(timer);
  };
}
