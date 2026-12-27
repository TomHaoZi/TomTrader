import type { Locale } from './i18n';
import { t } from './i18n';

/**
 * A wire error, in the reader's language. HTTP status decides the headline
 * (400 bad request, 404 missing, 429/503 busy, 500 ours, null offline);
 * the raw message stays available as the body of the same state block, so
 * technical readers lose nothing while a tablet user is not shown
 * `unknown pool 'JP' — known pools: …` in an English app pretending to be
 * Chinese (device audit, 2026-12-22).
 */
export function apiErrorText(status: number | null, locale: Locale): string {
  switch (true) {
    case status === 400: return t(locale, 'api.badRequest');
    case status === 404: return t(locale, 'api.notFound');
    case status === 429: return t(locale, 'api.rateLimited');
    case status === 503: return t(locale, 'api.unavailable');
    case status !== null && status >= 500: return t(locale, 'api.serverError');
    case status === null: return t(locale, 'api.networkError');
    default: return t(locale, 'api.serverError');
  }
}
