/**
 * Only `http:` and `https:` links may leave the app.
 *
 * News URLs and company websites arrive from upstream feeds and are stored as
 * they came. A `javascript:` or `data:` URL in an `href` would run when the
 * reader taps it, so anything else has to be rendered as plain text instead of
 * a link.
 */
export function safeExternalUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}
