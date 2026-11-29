import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { extractPdf, pageMarkedText } from './pdf.js';

/** Some sites turn away anything that doesn't look like a browser. */
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 wenqu/0.1';
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 30_000;

/** A problem with the address or the page, worded for the agent, which can try something else. */
export class WebError extends Error {}

export interface WebPage {
  /** Where the page ended up, after redirects. */
  url: string;
  title?: string;
  contentType: string;
  /** Readable text, with links written as Markdown so the agent can follow them. */
  text: string;
}

export interface WebHit {
  title: string;
  url: string;
  snippet?: string;
}

// Addresses -------------------------------------------------------------------

/**
 * The agent may be steered by what it reads, so it must not reach this computer or the local network,
 * where the app itself and things like routers live. 198.18.0.0/15 stays open, because proxies running
 * in fake-IP mode answer every lookup from it.
 */
export function isPrivateAddress(address: string): boolean {
  const v4 = isIP(address) === 4 ? address : /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (v4) {
    const [a, b] = v4.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0)
    );
  }
  const v6 = address.toLowerCase();
  return v6 === '::' || v6 === '::1' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || /^ff/.test(v6);
}

/** Only public http(s) addresses, checked again at every redirect. */
export async function checkUrl(input: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(input) ? input : `https://${input}`);
  } catch {
    throw new WebError(`"${input}" is not a web address.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new WebError('Only http and https addresses can be opened.');
  if (url.username || url.password) throw new WebError('Addresses with a user name or password are not opened.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new WebError('Addresses on this computer or the local network are not opened.');
  }
  let addresses: string[];
  try {
    addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  } catch {
    throw new WebError(`Could not find the site ${host}.`);
  }
  if (!addresses.length || addresses.some(isPrivateAddress)) throw new WebError('Addresses on this computer or the local network are not opened.');
  url.hash = '';
  return url;
}

// Fetching ----------------------------------------------------------------------

async function get(input: string, signal?: AbortSignal, init: RequestInit = {}): Promise<{ response: Response; url: URL }> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let url = await checkUrl(input);
  for (let hop = 0; ; hop++) {
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8', ...init.headers },
        redirect: 'manual',
        signal: combined,
      });
    } catch (err) {
      signal?.throwIfAborted();
      if (timeout.aborted) throw new WebError(`${url.host} did not answer within ${TIMEOUT_MS / 1000} seconds.`);
      const cause = (err as Error & { cause?: Error }).cause?.message ?? (err as Error).message;
      throw new WebError(`Could not reach ${url.host}: ${cause}`);
    }
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) return { response, url };
    await response.body?.cancel();
    if (hop >= MAX_REDIRECTS) throw new WebError('The page redirected too many times.');
    url = await checkUrl(new URL(location, url).href);
    // A redirected POST becomes a GET, as browsers do.
    init = { ...init, method: 'GET', body: undefined };
  }
}

async function readBody(response: Response, signal?: AbortSignal): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (declared > MAX_BYTES) throw new WebError(`The page is larger than ${MAX_BYTES / 1024 / 1024} MB.`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    signal?.throwIfAborted();
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new WebError(`The page is larger than ${MAX_BYTES / 1024 / 1024} MB.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function decode(body: Buffer, contentType: string): string {
  const declared = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(body.subarray(0, 4096).toString('latin1'))?.[1];
  try {
    return new TextDecoder(declared ?? 'utf-8').decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
}

/** Opens a page and turns it into text. PDFs come back as their text, with page markers. */
export async function fetchPage(input: string, signal?: AbortSignal): Promise<WebPage> {
  const { response, url } = await get(input, signal, { headers: { Accept: 'text/html,application/xhtml+xml,application/pdf,text/plain;q=0.9,*/*;q=0.5' } });
  if (!response.ok) {
    await response.body?.cancel();
    throw new WebError(`${url.host} answered ${response.status}${response.statusText ? ` ${response.statusText}` : ''}.`);
  }
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  const body = await readBody(response, signal);
  if (contentType.includes('application/pdf') || body.subarray(0, 5).toString('latin1') === '%PDF-') {
    try {
      const { pages, title } = await extractPdf(new Uint8Array(body));
      return { url: url.href, title, contentType: 'application/pdf', text: pageMarkedText(pages, Number.MAX_SAFE_INTEGER).text.trim() };
    } catch {
      throw new WebError('This is a PDF whose text could not be read.');
    }
  }
  const text = decode(body, contentType);
  if (contentType.includes('html') || (!contentType && /^\s*</.test(text))) {
    return { url: url.href, title: htmlTitle(text), contentType: 'text/html', text: htmlToText(text, url) };
  }
  if (/^(text\/|application\/(json|xml|[\w.+-]+\+(json|xml)))/.test(contentType)) {
    return { url: url.href, contentType: contentType.split(';')[0], text };
  }
  throw new WebError(`This is a ${contentType.split(';')[0] || 'file of unknown type'}, which can't be read as text.`);
}

// Reading HTML ------------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', middot: '·', bull: '•',
  copy: '©', reg: '®', trade: '™', times: '×', deg: '°', shy: '',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** A tag, where a quoted attribute may hold a ">", as inline scripts often do. */
const TAG = /<[a-z!\/?](?:[^>"']|"[^"]*"|'[^']*')*>/gi;

const stripTags = (html: string) => decodeEntities(html.replace(TAG, ' ')).replace(/\s+/g, ' ').trim();

function htmlTitle(html: string): string | undefined {
  const raw = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  return raw ? stripTags(raw) || undefined : undefined;
}

/** A readable rendering: block elements become lines, and links keep their address. */
export function htmlToText(html: string, base: URL): string {
  const placeholders: string[] = [];
  const keep = (text: string) => `\u0000${placeholders.push(text) - 1}\u0000`;
  let s = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|template|svg|iframe|head)\b[\s\S]*?<\/\1\s*>/gi, '')
    // Preformatted text, such as a BibTeX citation, keeps its lines.
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner: string) => keep(`\n\`\`\`\n${decodeEntities(inner.replace(TAG, '')).trim()}\n\`\`\`\n`))
    .replace(/<a\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/a>/gi, (_, attrs: string, inner: string) => {
      const label = stripTags(inner);
      const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
      const raw = href ? decodeEntities(href[1] ?? href[2] ?? href[3] ?? '').trim() : '';
      let target: string | undefined;
      try {
        const resolved = raw && !/^(javascript|mailto|tel|data):/i.test(raw) ? new URL(raw, base) : undefined;
        // Links within the same page add nothing to read.
        if (resolved && !(resolved.origin === base.origin && resolved.pathname === base.pathname && resolved.hash)) target = resolved.href;
      } catch {
        target = undefined;
      }
      if (!target) return label ? ` ${label} ` : ' ';
      return ` ${keep(label && label !== target ? `[${label}](${target})` : `<${target}>`)} `;
    })
    .replace(/<img\b[^>]*\balt\s*=\s*"([^"]+)"[^>]*>/gi, (_, alt: string) => ` [image: ${decodeEntities(alt)}] `)
    .replace(/<h([1-6])\b[^>]*>/gi, (_, level: string) => `\n\n${'#'.repeat(Number(level))} `)
    .replace(/<\/h[1-6]>/gi, '\n\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(p|div|section|article|header|footer|main|nav|aside|ul|ol|table|tr|blockquote|figure|figcaption|dl|dt|dd|form)\b[^>]*>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(TAG, ' ');
  s = decodeEntities(s)
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/ {2,}/g, ' ')
    .replace(/^ +| +$/gm, '')
    .replace(/\n{3,}/g, '\n\n');
  // Restored last, so preformatted text keeps its spacing.
  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => placeholders[Number(i)]).replace(/\n{3,}/g, '\n\n').trim();
}

// Searching ---------------------------------------------------------------------

/** Yahoo's result page, whose links go through a redirect that carries the real address after `RU=`. */
export function parseYahooResults(html: string): WebHit[] {
  const hits: WebHit[] = [];
  for (const block of html.split(/<div class="dd [^"]*\balgo\b/).slice(1)) {
    const href = /<a\b[^>]*\bhref="([^"]+)"/i.exec(block)?.[1];
    const title = /<h3\b[^>]*>([\s\S]*?)<\/h3>/i.exec(block)?.[1];
    if (!href || !title) continue;
    let url = decodeEntities(href);
    const wrapped = /\/RU=([^/]+)\//.exec(url)?.[1];
    if (wrapped) {
      try {
        url = decodeURIComponent(wrapped);
      } catch {
        continue;
      }
    }
    // Sponsored results go through an ad click instead.
    if (!/^https?:\/\//.test(url) || /^https?:\/\/[^/]*\.yahoo\.com\//.test(url)) continue;
    const snippet = /class="compText[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block)?.[1];
    hits.push({ title: stripTags(title), url, snippet: snippet ? stripTags(snippet) || undefined : undefined });
  }
  return hits;
}

/** Brave's result page. Its markup changes now and then, so this reads it loosely. */
export function parseBraveResults(html: string): WebHit[] {
  const hits: WebHit[] = [];
  for (const block of html.split(/data-type="web"/).slice(1)) {
    const link = /<a\b[^>]*href="(https?:\/\/[^"]+)"/i.exec(block);
    if (!link) continue;
    const title = /class="title[^"]*"[^>]*title="([^"]*)"/i.exec(block)?.[1] ?? /class="title[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block)?.[1];
    const snippet = /class="(?:generic-snippet|snippet-description)[^"]*"[^>]*>([\s\S]*?)<\/div>\s*(?:<!--[^>]*-->\s*)*<\/div>/i.exec(block)?.[1]
      ?? /class="content[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block)?.[1];
    hits.push({ title: title ? stripTags(title) : decodeEntities(link[1]), url: decodeEntities(link[1]), snippet: snippet ? stripTags(snippet) || undefined : undefined });
  }
  return hits;
}

/** DuckDuckGo's HTML page, whose links go through a redirect that carries the real address. */
export function parseDuckDuckGoResults(html: string): WebHit[] {
  const hits: WebHit[] = [];
  for (const m of html.matchAll(/<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<a[^>]*class="result__a"|$)/gi)) {
    let url = decodeEntities(m[1]);
    try {
      const wrapped = new URL(url, 'https://duckduckgo.com');
      url = wrapped.searchParams.get('uddg') ?? wrapped.href;
    } catch {
      continue;
    }
    if (!/^https?:\/\//.test(url)) continue;
    const snippet = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/i.exec(m[3])?.[1];
    hits.push({ title: stripTags(m[2]), url, snippet: snippet ? stripTags(snippet) : undefined });
  }
  return hits;
}

const unique = (hits: WebHit[]) => hits.filter((hit, i) => hit.title && hits.findIndex((other) => other.url === hit.url) === i);

/**
 * Searches the web without an API key, by reading search engines' result pages. Engines turn away
 * requests that look automated now and then, so each is tried in turn until one has results.
 */
export async function searchWeb(query: string, { maxResults = 10, signal }: { maxResults?: number; signal?: AbortSignal } = {}): Promise<WebHit[]> {
  const page = async (url: string, parse: (html: string) => WebHit[]) => {
    const { response } = await get(url, signal);
    if (!response.ok) {
      await response.body?.cancel();
      throw new WebError(`answered ${response.status}`);
    }
    return parse(decode(await readBody(response, signal), response.headers.get('content-type') ?? ''));
  };
  const engines: [string, () => Promise<WebHit[]>][] = [
    ['Yahoo', () => page(`https://search.yahoo.com/search?p=${encodeURIComponent(query)}`, parseYahooResults)],
    ['Brave', () => page(`https://search.brave.com/search?q=${encodeURIComponent(query)}&source=web`, parseBraveResults)],
    ['DuckDuckGo', async () => {
      const { response } = await get('https://html.duckduckgo.com/html/', signal, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ q: query }).toString(),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new WebError(`answered ${response.status}`);
      }
      return parseDuckDuckGoResults(decode(await readBody(response, signal), response.headers.get('content-type') ?? ''));
    }],
  ];
  const problems: string[] = [];
  for (const [name, run] of engines) {
    try {
      const hits = unique(await run());
      if (hits.length) return hits.slice(0, maxResults);
      problems.push(`${name} returned no results`);
    } catch (err) {
      signal?.throwIfAborted();
      problems.push(`${name}: ${(err as Error).message}`);
    }
  }
  throw new WebError(`The web search found nothing (${problems.join('; ')}). Try other words, or open a page you already know with fetch_url.`);
}
