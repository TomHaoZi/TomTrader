'use client';
import { api } from '@/lib/api';
import type { SearchResponse } from '@/shared/api';
import { useCallback,useEffect,useState } from 'react';

export interface InstrumentSearch {
  result: SearchResponse | null;
  error: string | null;
  loading: boolean;
  retry: () => void;
}

/**
 * Debounced `/api/search` for a text field.
 *
 * Three things a search box needs and a plain effect does not have:
 *  - the request is aborted when the query is superseded, so a slow answer for
 *    an old query can never overwrite a newer one, and a closed panel does not
 *    keep a vendor call alive;
 *  - nothing is sent while an IME composition is in progress, because "zh" is
 *    not what the reader is searching for — only the committed text is;
 *  - a failed lookup stays visible with a retry instead of collapsing into
 *    "no results", which is a different and wrong statement.
 *
 * Results are keyed by the query that produced them. Until the current query
 * has an answer the hook reports `loading` with no result, so a row on screen
 * always belongs to the text in the box and Enter cannot open a stale one.
 */
export function useInstrumentSearch(query: string, opts: { enabled?: boolean; delayMs?: number; composing?: boolean } = {}): InstrumentSearch {
  const { enabled = true, delayMs = 180, composing = false } = opts;
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<{ key: string; result: SearchResponse | null; error: string | null }>({ key: '', result: null, error: null });
  const q = query.trim();
  const key = `${attempt}:${q}`;

  useEffect(() => {
    if (!enabled || composing || !q) return;
    const ac = new AbortController();
    const timer = setTimeout(async () => {
      const res = await api.search(q, ac.signal);
      if (ac.signal.aborted) return;
      setSettled({ key, result: res.data, error: res.error });
    }, delayMs);
    return () => {
      ac.abort();
      clearTimeout(timer);
    };
  }, [key, q, enabled, composing, delayMs]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const answered = settled.key === key;
  return {
    result: answered ? settled.result : null,
    error: answered ? settled.error : null,
    loading: enabled && !composing && q !== '' && !answered,
    retry,
  };
}
