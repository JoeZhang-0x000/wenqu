import { t } from '../shared/i18n.js';
import type { PaperLookup, PaperMeta } from '../shared/types.js';
import { importArxiv, lookupArxiv, parseArxivInput } from './arxiv.js';
import type { Vault } from './vault.js';
import { openPaperLink, type CitationMeta } from './web.js';

/**
 * A paper on arXiv, by its id, or any other paper, by the address it is fetched from: a PDF,
 * or a page about the paper, such as a journal's, a conference's or OpenReview's.
 */
export type PaperLink = { arxivId: string } | { url: string };

const DOI = /^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)?(10\.\d{4,9}\/\S+)$/i;
/** arXiv gives each paper a DOI as well. */
const ARXIV_DOI = /^10\.48550\/arxiv\.(.+)$/i;
/** An address written without its scheme, such as "example.com/paper.pdf". A file name such as "paper.pdf" has no path, so it isn't one. */
const BARE_ADDRESS = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d+)?[/?]/i;
/** A page that leads to another page before its PDF is still worth following, but not forever. */
const MAX_HOPS = 3;

/** Accepts an arXiv id or link, a DOI, or any web address. Returns null for anything else. */
export function parsePaperLink(input: string): PaperLink | null {
  const text = input.trim();
  const arxivId = parseArxivInput(text);
  if (arxivId) return { arxivId };
  const doi = DOI.exec(text)?.[1];
  if (doi) {
    const onArxiv = parseArxivInput(ARXIV_DOI.exec(doi)?.[1] ?? '');
    return onArxiv ? { arxivId: onArxiv } : { url: new URL(`https://doi.org/${doi}`).href };
  }
  const scheme = /^https?:\/\//i.test(text);
  if (!scheme && !BARE_ADDRESS.test(text)) return null;
  try {
    const url = new URL(scheme ? text : `https://${text}`);
    if (url.username || url.password) return null;
    url.hash = '';
    return { url: url.href };
  } catch {
    return null;
  }
}

/** What each input refers to, before anything is downloaded. Only arXiv is asked about its papers. */
export async function lookupPapers(vault: Vault, inputs: string[]): Promise<PaperLookup[]> {
  const parsed = inputs.map((input) => ({ input, link: parsePaperLink(input) }));
  const ids = [...new Set(parsed.flatMap(({ link }) => (link && 'arxivId' in link ? [link.arxivId] : [])))];
  const onArxiv = new Map((ids.length ? await lookupArxiv(vault, ids) : []).map((lookup) => [lookup.input, lookup]));
  const papers = vault.listPapers();
  return parsed.map(({ input, link }): PaperLookup => {
    if (!link) return { input, id: null, status: 'invalid' };
    if ('arxivId' in link) return { ...onArxiv.get(link.arxivId)!, input };
    return { input, id: null, url: link.url, status: 'link', paperId: vault.findSource(link.url, papers)?.id };
  });
}

/** Adds the paper an input refers to, from arXiv or from wherever its PDF is. */
export async function importPaper(vault: Vault, input: string, signal?: AbortSignal): Promise<{ meta: PaperMeta; duplicate: boolean }> {
  const link = parsePaperLink(input);
  if (!link) throw new Error(t('这不是有效的链接、DOI 或 arXiv 编号'));
  if ('arxivId' in link) return importArxiv(vault, link.arxivId, signal);
  const existing = vault.findSource(link.url);
  if (existing) return { meta: existing, duplicate: true };
  const result = await importFromWeb(vault, link.url, signal);
  // So the paper can be named by this link later, even when it was already in the library.
  vault.noteSource(result.meta.id, link.url);
  return result;
}

async function importFromWeb(vault: Vault, url: string, signal?: AbortSignal): Promise<{ meta: PaperMeta; duplicate: boolean }> {
  let meta: CitationMeta = {};
  let next = url;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    // A page can lead to arXiv, whose details are better than any page's.
    const onArxiv = parseArxivInput(next);
    if (onArxiv) return importArxiv(vault, onArxiv, signal);
    const target = await openPaperLink(next, signal, (to) => parseArxivInput(to.href) !== null);
    signal?.throwIfAborted();
    const landed = parseArxivInput(target.url);
    if (landed) return importArxiv(vault, landed, signal);
    // Only arXiv is left for, and that was handled just above.
    if (target.kind === 'left') continue;
    if (target.kind === 'pdf') return vault.importPdf(target.data, pdfName(target.url), { ...meta, sourceUrl: url });
    // The first page is the paper's own, so what it says wins over a later one.
    meta = { ...target.meta, ...meta };
    if (!target.pdfUrl) {
      const links = target.candidates.slice(0, 8);
      throw new Error(
        links.length
          ? t('{url} 不是 PDF，页面里有好几个 PDF，请直接给出论文本身的那一个：{links}', { url: target.url, links: links.join('  ') })
          : t('{url} 不是 PDF，页面里也没有找到论文的 PDF', { url: target.url }),
      );
    }
    next = target.pdfUrl;
  }
  throw new Error(t('{url} 跳转了太多次，没有找到 PDF', { url }));
}

/** The file's own name when it has one, which is only kept as a record. */
function pdfName(address: string): string {
  const last = new URL(address).pathname.split('/').filter(Boolean).pop() ?? '';
  try {
    const name = decodeURIComponent(last);
    return /\.pdf$/i.test(name) ? name : 'paper.pdf';
  } catch {
    return 'paper.pdf';
  }
}
