'use client';
import { useCallback,useEffect,useRef,useState,useSyncExternalStore } from 'react';

/**
 * A shared ticking clock.
 *
 * Dozens of "updated 3 minutes ago" labels must not each own an interval: one
 * subscriber list, one timer, and the timer stops while the tab is hidden so a
 * backgrounded terminal costs nothing.
 */

type Listener = (now: number) => void;
const listeners = new Set<Listener>();
let timer: ReturnType<typeof setInterval> | null = null;
let current = Date.now();

function tick(): void {
  current = Date.now();
  for (const l of listeners) l(current);
}

function ensureTimer(): void {
  if (timer || typeof window === 'undefined') return;
  timer = setInterval(() => {
    if (document.hidden) return;
    tick();
  }, 1000);
  document.addEventListener('visibilitychange', tick);
}

function subscribeClock(listener: () => void): () => void {
  ensureTimer();
  listeners.add(listener);
  tick();
  return () => {
    listeners.delete(listener);
    if (!listeners.size && timer) {
      clearInterval(timer);
      timer = null;
      document.removeEventListener('visibilitychange', tick);
    }
  };
}

export function useNow(intervalMs = 1000): number | null {
  return useSyncExternalStore(subscribeClock, () => Math.floor(current / intervalMs) * intervalMs, () => null);
}

/**
 * Remembers the previous formatted string so a price cell can tint only the
 * digits that actually moved. `null` on the first render means "no flash",
 * which is why a freshly mounted table never strobes.
 */
export function usePrevious<T>(value: T): T | null {
  const [pair, setPair] = useState<{ current: T; previous: T | null }>({ current: value, previous: null });
  if (!Object.is(pair.current, value)) setPair({ current: value, previous: pair.current });
  return pair.previous;
}

export function useFlashDirection(next: string | null, prev: string | null): 'up' | 'down' | null {
  const [dir, setDir] = useState<'up' | 'down' | null>(null);
  const keyRef = useRef<string | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (next === null || prev === null || keyRef.current === next) return;
    const before = Number(prev.replace(/[^\d.eE+-]/g, ''));
    const after = Number(next.replace(/[^\d.eE+-]/g, ''));
    if (!Number.isFinite(before) || !Number.isFinite(after) || before === after) {
      keyRef.current = next;
      return;
    }
    // Start the transient CSS price flash after the committed value changes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDir(after > before ? 'up' : 'down');
    keyRef.current = next;
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    timeoutRef.current = setTimeout(() => setDir(null), 900);
    return () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    };
  }, [next, prev]);

  return dir;
}

export function useMounted(): boolean {
  return useSyncExternalStore(subscribeMounted, () => true, () => false);
}

const subscribeMounted = () => () => {};

/**
 * Subscribe to a CSS media query without re-rendering storms or SSR mismatch.
 * Used by wide-reference surfaces (heatmap, market clock) that pick a height
 * based on how much vertical room the device has, instead of forcing a desktop
 * block onto a phone. Server snapshot returns the default so first paint is
 * stable.
 */
export function useMediaQuery(query: string, defaultValue = false): boolean {
  const subscribe = useCallback(
    (notify: () => void) => {
      if (typeof window === 'undefined' || !window.matchMedia) return () => {};
      const mql = window.matchMedia(query);
      mql.addEventListener('change', notify);
      return () => mql.removeEventListener('change', notify);
    },
    [query],
  );
  const getSnapshot = useCallback(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return defaultValue;
    return window.matchMedia(query).matches;
  }, [query, defaultValue]);
  return useSyncExternalStore(subscribe, getSnapshot, () => defaultValue);
}

/**
 * Which modifier a keyboard shortcut should advertise, or null when the device
 * has no keyboard to advertise to.
 *
 * Touch-first devices (phones, tablets, Android WebViews) get null so the UI
 * hides the hint instead of printing a Mac key on a tablet; macOS gets ⌘ and
 * everything else Ctrl. The server snapshot is null so the first paint matches
 * hydration, and the coarse-pointer query is subscribed to because a 2-in-1
 * switches between touch and keyboard.
 */
export type ShortcutModifier = 'meta' | 'ctrl';

const COARSE_POINTER = '(pointer: coarse)';

function detectShortcutModifier(): ShortcutModifier | null {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return null;
  if (window.matchMedia?.(COARSE_POINTER).matches) return null;
  const platform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || '';
  return /mac|iphone|ipad|ipod/i.test(platform) ? 'meta' : 'ctrl';
}

function subscribeShortcutModifier(notify: () => void): () => void {
  if (typeof window === 'undefined' || !window.matchMedia) return () => {};
  const mql = window.matchMedia(COARSE_POINTER);
  mql.addEventListener('change', notify);
  return () => mql.removeEventListener('change', notify);
}

export function useShortcutModifier(): ShortcutModifier | null {
  return useSyncExternalStore(subscribeShortcutModifier, detectShortcutModifier, () => null);
}

/**
 * The modifier key as it reads inside a sentence — `⌘`, `Ctrl+` — or null on a
 * touch screen, where no keyboard shortcut should be advertised at all.
 */
export function useShortcutHint(): string | null {
  const shortcut = useShortcutModifier();
  return shortcut === null ? null : shortcut === 'meta' ? '⌘' : 'Ctrl+';
}

/**
 * One write at a time per control.
 *
 * A touch screen delivers two taps where a mouse delivers one click, and the
 * second one lands before React has re-rendered a disabled button. The ref
 * closes that window synchronously; `pending` drives the disabled state. A
 * toggle sent twice comes back unchanged, and a second delete answers 404 and
 * rolls the row back with an error the reader never caused.
 */
export function usePendingAction(): { pending: boolean; run: (action: () => unknown) => Promise<void> } {
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const run = useCallback(async (action: () => unknown) => {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    try {
      await action();
    } finally {
      busy.current = false;
      setPending(false);
    }
  }, []);
  return { pending, run };
}

/**
 * Viewport height that follows rotation and window resizes.
 *
 * A chart sized from `window.innerHeight` at render time keeps its old height
 * after a tablet rotates, because a resize does not re-render React.
 */
function subscribeViewport(notify: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener('resize', notify);
  return () => window.removeEventListener('resize', notify);
}

export function useViewportHeight(): number | null {
  return useSyncExternalStore(subscribeViewport, () => window.innerHeight, () => null);
}

function subscribeVisibility(notify: () => void): () => void {
  if (typeof document === 'undefined') return () => {};
  document.addEventListener('visibilitychange', notify);
  return () => document.removeEventListener('visibilitychange', notify);
}

/** True while the tab is in the background, so timers and animations can stop. */
export function useDocumentHidden(): boolean {
  return useSyncExternalStore(subscribeVisibility, () => document.hidden, () => false);
}

/**
 * IME composition state for a text input.
 *
 * While a Chinese, Japanese or Korean keyboard is composing, every keystroke is
 * an intermediate pinyin/kana string and Enter commits a candidate. React's
 * `onChange` cannot tell the two apart, so the caller uses `composing` to hold
 * requests and `isComposingEvent` to leave Enter and the arrow keys alone.
 */
export function useImeComposition(): {
  composing: boolean;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  isComposingEvent: (event: { nativeEvent?: { isComposing?: boolean }; keyCode?: number }) => boolean;
} {
  const [composing, setComposing] = useState(false);
  const active = useRef(false);
  return {
    composing,
    onCompositionStart: () => {
      active.current = true;
      setComposing(true);
    },
    onCompositionEnd: () => {
      active.current = false;
      setComposing(false);
    },
    // Some engines report `isComposing` on the native event only, and older
    // WebViews report keyCode 229 instead; either one means "not a real key".
    isComposingEvent: (event) => active.current || event.nativeEvent?.isComposing === true || event.keyCode === 229,
  };
}
