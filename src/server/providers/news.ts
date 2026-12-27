import { fetchJson,raw } from '../http';
import type { CapabilityResult,NewsItem } from '../types';
import { err,ok } from '../types';
import { publicFeedsEnabled } from './access';

/**
 * Market news.
 *
 * Licensing is the reason this file looks the way it does.
 *
 *  - Google News RSS was tested and rejected: its own `<copyright>` block
 *    states the feed is "made available solely for the purpose of rendering
 *    Google News results within a personal feed reader for personal,
 *    non-commercial use. Any other use of the feed is expressly prohibited."
 *    Embedding it in a product would breach that, so it is not used.
 *  - The Federal Reserve press-release feed is a US Government work,
 *    redistribute-friendly, and is the most authoritative "market event"
 *    source available without a key.
 *  - Eastmoney's 7×24 wire is the same public web endpoint the rest of the
 *    China coverage uses. Headlines are Chinese; the item keeps its source
 *    label and a link to the original article, and TomTrader stores nothing
 *    beyond the headline metadata for display.
 *  - Per-symbol news comes from Yahoo's public search endpoint when the feed
 *    is reachable, tagged with its publisher and original URL.
 *
 * Nothing here is rewritten, summarised or invented. If a source returns
 * nothing, the UI says so.
 */

const EM_WIRE = 'https://np-weblist.eastmoney.com/comm/web/getFastNewsList';
const EM_COLUMN = 'https://np-listapi.eastmoney.com/comm/web/getNewsByColumns';
const FED_RSS = 'https://www.federalreserve.gov/feeds/press_all.xml';
/** Column 350 is Eastmoney's global finance column; 102 is the 7×24 wire. */
const EM_GLOBAL_COLUMN = '350';

interface EmWireItem {
  code?: string;
  title?: string;
  summary?: string;
  showTime?: string;
  uniqueUrl?: string;
  /**
   * Codes the editor attached to the item. The wire sends a comma-separated
   * string, the column feed sends an array of objects — both shapes occur, so
   * neither is assumed.
   */
  stockList?: string | { code?: string; name?: string }[];
}

export async function getMarketWire(limit = 30): Promise<CapabilityResult<NewsItem[]>> {
  if (!publicFeedsEnabled()) return err('unsupported', 'Public news adapter disabled; data rights not confirmed.');
  const res = await fetchJson<{ data?: { fastNewsList?: EmWireItem[] } }>(EM_WIRE, {
    query: {
      client: 'web',
      biz: 'web_724',
      fastColumn: '102',
      pageSize: Math.min(limit, 50),
      sortEnd: '',
      req_trace: String(Date.now()),
    },
    retries: 2,
    timeoutMs: 10_000,
    headers: { Referer: 'https://finance.eastmoney.com/' },
  });
  if (!res.ok) return err(res.error.local ? 'backpressure' : res.error.kind === 'rate-limit' ? 'rate-limited' : 'network', res.error.message, res.error.retryAfterMs);
  const items = (res.data.data?.fastNewsList ?? []).map((n) => emItem(n, 'Eastmoney 7×24 wire'));
  return ok(items);
}

export async function getGlobalFinanceNews(limit = 20): Promise<CapabilityResult<NewsItem[]>> {
  if (!publicFeedsEnabled()) return err('unsupported', 'Public news adapter disabled; data rights not confirmed.');
  const res = await fetchJson<{ data?: { list?: EmWireItem[] } }>(EM_COLUMN, {
    query: {
      client: 'web',
      biz: 'web_news_col',
      column: EM_GLOBAL_COLUMN,
      order: 1,
      needInteractData: 0,
      page_index: 1,
      page_size: Math.min(limit, 30),
      req_trace: String(Date.now()),
    },
    retries: 2,
    timeoutMs: 10_000,
    headers: { Referer: 'https://finance.eastmoney.com/' },
  });
  if (!res.ok) return err(res.error.local ? 'backpressure' : res.error.kind === 'rate-limit' ? 'rate-limited' : 'network', res.error.message, res.error.retryAfterMs);
  return ok((res.data.data?.list ?? []).map((n) => emItem(n, 'Eastmoney finance')));
}

function symbolList(value: EmWireItem['stockList']): string[] {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.map((v) => (typeof v === 'string' ? v : (v.code ?? v.name ?? ''))).filter(Boolean).slice(0, 8);
  }
  return value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
    .slice(0, 8);
}

/**
 * The wire's own detail URL if the feed carries one; failing that, Eastmoney's
 * article path built from the story code (`202612223960584566` →
 * `finance.eastmoney.com/a/<code>.html`) — verified live on 2026-12-22: the
 * page answers 200 and contains the item's own headline. No shape, no link:
 * the portal front page was never a story address.
 */
function emNewsUrl(n: EmWireItem): string | null {
  const direct = n.uniqueUrl?.trim();
  if (direct && /^https?:\/\//i.test(direct) && !/^https?:\/\/(www\.)?finance\.eastmoney\.com\/?$/i.test(direct)) {
    return direct.replace(/^http:/i, 'https:');
  }
  if (n.code && /^\d{14,}$/.test(n.code)) return `https://finance.eastmoney.com/a/${n.code}.html`;
  return null;
}

/**
 * Per-symbol news via Eastmoney's own search host (search-api-web) — probed
 * LIVE 2026-12-22 for US (AAPL), CN (贵州茅台), HK (腾讯控股) and DE (思爱普):
 * sorted by time, each row carries date/title/content/mediaName/url. This is
 * what the tablet never got: the per-symbol leg was Yahoo-only and Yahoo is
 * 403 on the mainland, so every /api/news?id= answer was
 * `symbol feed: rate-limited`. Items are tagged with the requested symbol —
 * a keyword-search attribution, honest as long as the UI names the source,
 * which it does (each row prints its mediaName).
 */
const EM_SEARCH = 'https://search-api-web.eastmoney.com/search/jsonp';

interface EmArticle {
  date?: string;
  title?: string;
  content?: string;
  mediaName?: string;
  url?: string;
  code?: string;
}

export async function getSymbolNews(instrument: { displaySymbol: string; name: string; nameZh: string | null }, count = 10): Promise<CapabilityResult<NewsItem[]>> {
  if (!publicFeedsEnabled()) return err('unsupported', 'Public news adapter disabled; data rights not confirmed.');
  const keyword = (instrument.nameZh || instrument.name || instrument.displaySymbol).trim();
  if (!keyword) return err('not-found', 'Nothing to search for this instrument.');
  const param = JSON.stringify({
    uid: '',
    keyword,
    type: ['cmsArticleWebOld'],
    client: 'web',
    clientVersion: 'curr',
    clientType: 'web',
    param: { cmsArticleWebOld: { searchScope: 'all', sort: 'default', count: Math.min(Math.max(count * 2, 12), 48), pageindex: 1, preTag: '', postTag: '' } },
  });
  const res = await raw(EM_SEARCH, {
    query: { cb: 'tt_probe', param },
    retries: 1,
    timeoutMs: 4_000,
    headers: { Referer: 'https://so.eastmoney.com/' },
  });
  if (!res.ok) return err(res.error.local ? 'backpressure' : res.error.kind === 'rate-limit' ? 'rate-limited' : 'network', res.error.message, res.error.retryAfterMs);
  if (res.res.status !== 200) return err('network', `Eastmoney search returned HTTP ${res.res.status}`);
  let body = res.res.body.trim();
  if (body.startsWith('tt_probe(')) body = body.slice('tt_probe('.length);
  if (body.endsWith(');')) body = body.slice(0, -2); else if (body.endsWith(')')) body = body.slice(0, -1);
  let parsed: { result?: { cmsArticleWebOld?: EmArticle[] } };
  try {
    parsed = JSON.parse(body);
  } catch {
    return err('parse-error', 'Eastmoney search answered non-JSON');
  }
  // Relevance, then freshness (vc45 follow-up): cmsArticleWebOld is a FULL-TEXT
  // search, and a Tokyo query once led with a Philippines EV story that merely
  // mentioned 丰田 in passing. Articles whose TITLE carries the company's own
  // name or code lead; body-only mentions sink below title hits but above
  // anonymous filler; same-title duplicates collapse. No invention — every row
  // still shows its real publisher.
  const rawTerms = [instrument.nameZh, instrument.name, instrument.displaySymbol];
  // '丰田汽车' must match a '丰田' headline: strip the boilerplate suffixes
  // Chinese listings bolt onto company names, keeping any 2+ character core.
  const suffixes = ['汽车', '集团', '控股', '股份', '公司', '银行', '国际', '技术', '电子', '能源', '半导体', '精密', '通信', '工业', '中国', '矿业界', '酒业'];
  const terms = new Set<string>();
  for (const t of rawTerms) {
    const v = (t ?? '').trim().toLowerCase();
    if (v.length < 2) continue;
    terms.add(v);
    let core = v;
    for (const suf of suffixes) {
      if (core.length - suf.length >= 2 && core.endsWith(suf)) core = core.slice(0, -suf.length);
    }
    if (core.length >= 2 && core !== v) terms.add(core);
  }
  const seenTitles = new Set<string>();
  const scored: { item: NewsItem; score: number }[] = [];
  for (const a of parsed.result?.cmsArticleWebOld ?? []) {
    const title = decodeEntities((a.title ?? '').replace(/<[^>]+>/g, '')).trim();
    const stamp = a.date ? Date.parse(a.date.replace(' ', 'T') + '+08:00') : NaN;
    if (!title || !Number.isFinite(stamp)) continue;
    const url = a.url && /^https?:\/\//i.test(a.url) ? a.url.replace(/^http:/i, 'https:') : null;
    const tLow = title.toLowerCase();
    const cLow = (a.content ?? '').toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (tLow.includes(term)) score += 100;
      else if (cLow.includes(term)) score += 10;
    }
    const tKey = tLow.replace(/\s+/g, '').slice(0, 40);
    if (tKey && seenTitles.has(tKey)) continue;
    if (tKey) seenTitles.add(tKey);
    scored.push({
      score,
      item: {
        id: `emsearch:${a.code ?? stamp}:${title.slice(0, 24)}`,
        title,
        publisher: decodeEntities(a.mediaName ?? 'Eastmoney search'),
        publishedAt: stamp,
        url,
        summary: a.content ? decodeEntities(a.content.replace(/<[^>]+>/g, '')).slice(0, 220) : null,
        symbols: [instrument.displaySymbol],
        category: 'symbol',
        thumbnail: null,
        provider: 'eastmoney',
      },
    });
  }
  scored.sort((x, y) => y.score - x.score || y.item.publishedAt - x.item.publishedAt);
  return ok(scored.map((x) => x.item));
}

/**
 * Sina Finance's public roll feeds (feed.mix.sina.com.cn) — no key, answers
 * from the mainland even when every Yahoo door is shut (verified 2026-12-22:
 * lid 2510 股市即时滚动 / 2516 财经要闻, title+url+ctime+summary fields).
 * These are GLOBAL category streams; they only ever enter a symbol page via
 * explicit title/summary mention matching in getNews, never as pretended
 * per-symbol coverage.
 */
const SINA_ROLL = 'https://feed.mix.sina.com.cn/api/roll/get';
const SINA_LIDS = ['2510', '2516'];

interface SinaRollItem {
  title?: string;
  url?: string;
  ctime?: string | number;
  summary?: string;
  intro?: string;
}

export async function getSinaRolls(limitPerFeed = 30): Promise<CapabilityResult<NewsItem[]>> {
  if (!publicFeedsEnabled()) return err('unsupported', 'Public news adapter disabled; data rights not confirmed.');
  const out: NewsItem[] = [];
  let okAny = false;
  for (const lid of SINA_LIDS) {
    const res = await fetchJson<{ result?: { data?: SinaRollItem[] } }>(SINA_ROLL, {
      query: { pageid: '153', lid, num: Math.min(limitPerFeed, 50) },
      retries: 1,
      timeoutMs: 6_000,
      headers: { Referer: 'https://finance.sina.com.cn/' },
    });
    if (!res.ok) continue;
    okAny = true;
    for (const a of res.data.result?.data ?? []) {
      const title = decodeEntities((a.title ?? '').trim());
      const stamp = typeof a.ctime === 'number' ? a.ctime * 1000 : Date.parse(String(a.ctime ?? ''));
      if (!title || !Number.isFinite(stamp)) continue;
      out.push({
        id: `sinaroll:${a.url ?? stamp}:${title.slice(0, 24)}`,
        title,
        publisher: '新浪财经滚动',
        publishedAt: stamp,
        url: a.url && /^https?:\/\//i.test(a.url) ? a.url : null,
        summary: a.summary || a.intro ? decodeEntities(String(a.summary ?? a.intro)).slice(0, 220) : null,
        symbols: [],
        category: 'wire',
        thumbnail: null,
        provider: 'sina',
      });
    }
  }
  if (!okAny) return err('network', 'Sina roll feeds did not answer.');
  out.sort((a, b) => b.publishedAt - a.publishedAt);
  return ok(out);
}

/** Mention-match global stream items to an instrument by name/code core — the
 *  last honest resort when the dedicated symbol feed is rate-limited. */
export function mentionsInstrument(item: NewsItem, names: string[], displaySymbol: string): boolean {
  const hay = `${item.title} ${item.summary ?? ''}`.toLowerCase();
  if (names.some((n) => n.length >= 2 && hay.includes(n.toLowerCase()))) return true;
  return /^[A-Z]{2,5}$/.test(displaySymbol) && new RegExp(`\\b${displaySymbol}\\b`).test(hay);
}

function emItem(n: EmWireItem, publisher: string): NewsItem {
  const stamp = n.showTime ? Date.parse(n.showTime.replace(' ', 'T') + '+08:00') : NaN;
  return {
    id: `em:${n.code ?? n.showTime ?? Math.random().toString(36)}`,
    title: decodeEntities((n.title ?? n.summary ?? '').trim()),
    publisher,
    publishedAt: stamp,
    url: emNewsUrl(n),
    summary: n.summary && n.summary.trim() !== n.title?.trim() ? decodeEntities(n.summary.trim()) : null,
    symbols: symbolList(n.stockList),
    category: 'wire',
    thumbnail: null,
    provider: 'eastmoney',
  };
}

export async function getPolicyNews(): Promise<CapabilityResult<NewsItem[]>> {
  const res = await raw(FED_RSS, { retries: 2, timeoutMs: 12_000 });
  if (!res.ok) return err(res.error.local ? 'backpressure' : res.error.kind === 'rate-limit' ? 'rate-limited' : 'network', res.error.message, res.error.retryAfterMs);
  const items = parseRss(res.res.body).map((r) => ({
    id: `fed:${r.link ?? r.title}`,
    title: decodeEntities(r.title ?? '').replace(/^Federal Reserve Board\s*-\s*/i, ''),
    publisher: 'Federal Reserve Board',
    publishedAt: r.pubDate ? Date.parse(r.pubDate) : NaN,
    link: r.link ?? 'https://www.federalreserve.gov/newsevents.htm',
    category: r.category ?? 'policy',
    description: r.description,
  }));
  return ok(
    items.filter((i) => i.title && Number.isFinite(i.publishedAt) && /^https:\/\//.test(i.link)).map((i) => ({
      id: i.id,
      title: i.title,
      publisher: i.publisher,
      publishedAt: i.publishedAt,
      url: i.link,
      symbols: [],
      category: i.category,
      thumbnail: null,
      provider: 'calendar' as const,
    })),
  );
}

/* -------------------------------------------------------------------- rss */

export interface RssItem {
  title: string | null;
  link: string | null;
  pubDate: string | null;
  description: string | null;
  category: string | null;
}

/**
 * Deliberately small RSS reader: these feeds are flat item lists, so a full
 * XML parser would be more surface area than the job needs. Anything outside
 * `<item>` is ignored, CDATA is unwrapped, entities decoded.
 */
export function parseRss(xml: string): RssItem[] {
  const blocks = xml.split(/<item[\s>]/i).slice(1);
  return blocks.map((block) => {
    const chunk = block.split(/<\/item>/i)[0];
    const field = (name: string) => {
      const m = new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i').exec(chunk);
      if (!m) return null;
      const raw = m[1].trim();
      const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(raw);
      return decodeEntities(cdata ? cdata[1].trim() : raw);
    };
    return {
      title: field('title'),
      link: field('link'),
      pubDate: field('pubDate'),
      description: field('description'),
      category: field('category'),
    };
  });
}

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
  '&mdash;': '—',
  '&ndash;': '–',
  '&hellip;': '…',
  '&rsquo;': '’',
  '&lsquo;': '‘',
  '&ldquo;': '“',
  '&rdquo;': '”',
};

export function decodeEntities(input: string): string {
  let out = input;
  for (const [entity, ch] of Object.entries(ENTITIES)) out = out.split(entity).join(ch);
  out = out.replace(/&#(\d+);/g, (_m, code: string) => String.fromCodePoint(Number(code)));
  out = out.replace(/&#x([0-9a-f]+);/gi, (_m, code: string) => String.fromCodePoint(parseInt(code, 16)));
  // Strip tags that some feeds leave inside titles.
  return out.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}
