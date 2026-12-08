import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetApiPacing } from '../src/server/arxiv';
import { importPaper, lookupPapers, parsePaperLink } from '../src/server/link';
import { Vault } from '../src/server/vault';
import { readPaperPage } from '../src/server/web';

// Every site resolves to a public address, so no request depends on the network.
vi.mock('node:dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '93.184.215.14', family: 4 }]) }));

const pdf = readFileSync(join(__dirname, 'fixtures', 'cpn.pdf'));

describe('parsePaperLink', () => {
  it.each([
    ['1706.03762', { arxivId: '1706.03762' }],
    ['https://arxiv.org/pdf/1706.03762v5', { arxivId: '1706.03762v5' }],
    ['doi:10.1145/3442188.3445922', { url: 'https://doi.org/10.1145/3442188.3445922' }],
    ['10.1145/3442188.3445922', { url: 'https://doi.org/10.1145/3442188.3445922' }],
    ['https://doi.org/10.48550/arXiv.2005.14165', { arxivId: '2005.14165' }],
    ['https://openreview.net/forum?id=abc#reviews', { url: 'https://openreview.net/forum?id=abc' }],
    ['https://aclanthology.org/2023.acl-long.1.pdf', { url: 'https://aclanthology.org/2023.acl-long.1.pdf' }],
    ['example.com/papers/x.pdf', { url: 'https://example.com/papers/x.pdf' }],
    ['http://some.university.edu/~me/thesis.pdf', { url: 'http://some.university.edu/~me/thesis.pdf' }],
  ])('reads %s', (input, link) => {
    expect(parsePaperLink(input)).toEqual(link);
  });

  it.each(['', 'hello', 'paper.pdf', 'ftp://example.com/x.pdf', 'file:///Users/me/x.pdf', 'https://me:secret@example.com/x.pdf', 'attention-is-all-you-need-1a2b3c'])(
    'rejects %s',
    (input) => {
      expect(parsePaperLink(input)).toBeNull();
    },
  );
});

describe('readPaperPage', () => {
  const base = new URL('https://proceedings.example.org/paper/42');

  it('reads the citation tags publishers write', () => {
    const html = `<html><head>
      <meta name="citation_title" content="Attention Is All You &amp; Need">
      <meta name="citation_author" content="Vaswani, Ashish">
      <meta content="Noam Shazeer" name="citation_author">
      <meta name="citation_publication_date" content="2017/06/12">
      <meta name="citation_abstract" content="The dominant <i>sequence</i> models.">
      <meta name="citation_pdf_url" content="/paper/42.pdf">
    </head><body><a href="/supplement.pdf">Supplement</a><a href="/other.pdf">Other</a></body></html>`;
    expect(readPaperPage(html, base)).toMatchObject({
      meta: { title: 'Attention Is All You & Need', authors: ['Ashish Vaswani', 'Noam Shazeer'], year: 2017, abstract: 'The dominant sequence models.' },
      pdfUrl: 'https://proceedings.example.org/paper/42.pdf',
    });
  });

  it('takes a PDF the page offers as its own, or a link labelled PDF', () => {
    expect(readPaperPage('<link rel="alternate" type="application/pdf" href="full.pdf">', base).pdfUrl).toBe('https://proceedings.example.org/paper/full.pdf');
    const labelled = '<a href="/a.pdf">Slides</a> <a href="/pdf?id=42">[PDF]</a> <a href="/b.pdf">Poster</a>';
    expect(readPaperPage(labelled, base).pdfUrl).toBe('https://proceedings.example.org/pdf?id=42');
    expect(readPaperPage('<a href="/files/x.pdf">Download PDF</a>', base).pdfUrl).toBe('https://proceedings.example.org/files/x.pdf');
  });

  it('takes the only paper a page links to, and counts an arXiv paper once', () => {
    const project = '<a href="https://arxiv.org/abs/2401.00001">Paper</a> <a href="https://arxiv.org/pdf/2401.00001v2">pdf here</a> <a href="https://github.com/a/b">Code</a>';
    expect(readPaperPage(project, base)).toMatchObject({ pdfUrl: 'https://arxiv.org/abs/2401.00001', candidates: ['https://arxiv.org/abs/2401.00001'] });
  });

  it('picks nothing when there are several to choose from', () => {
    const page = readPaperPage('<a href="/one.pdf">One</a> <a href="/two.pdf">Two</a> <a href="javascript:void(0)">x.pdf</a>', base);
    expect(page.pdfUrl).toBeUndefined();
    expect(page.candidates).toEqual(['https://proceedings.example.org/one.pdf', 'https://proceedings.example.org/two.pdf']);
  });
});

describe('importing from a link', () => {
  let root: string;
  let vault: Vault;
  let routes: Record<string, () => Response>;
  const fetched: string[] = [];

  const page = (html: string) => () => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  const file = (type = 'application/pdf') => () => new Response(pdf, { headers: { 'content-type': type } });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'wenqu-link-'));
    vault = new Vault(root);
    routes = {};
    fetched.length = 0;
    resetApiPacing();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        fetched.push(url);
        return routes[url]?.() ?? new Response('Not here', { status: 404, statusText: 'Not Found' });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  });

  it('adds any PDF, even one sent as a plain download, and knows the link afterwards', async () => {
    routes['https://files.example.edu/~me/paper.pdf'] = file('application/octet-stream');
    const { meta, duplicate } = await importPaper(vault, 'https://files.example.edu/~me/paper.pdf');
    expect(duplicate).toBe(false);
    expect(vault.getPaper(meta.id)).toMatchObject({ sourceUrl: 'https://files.example.edu/~me/paper.pdf', sourceName: 'paper.pdf' });

    fetched.length = 0;
    expect(await importPaper(vault, 'files.example.edu/~me/paper.pdf')).toMatchObject({ duplicate: true, meta: { id: meta.id } });
    expect(fetched).toEqual([]);
  });

  it("follows a paper's page to its PDF, keeping the page's details", async () => {
    routes['https://openreview.net/forum?id=abc'] = page(`<meta name="citation_title" content="A Better Title">
      <meta name="citation_author" content="Doe, Jane"><meta name="citation_online_date" content="2024/01/20">
      <meta name="citation_pdf_url" content="https://openreview.net/pdf?id=abc">`);
    routes['https://openreview.net/pdf?id=abc'] = file();
    const { meta } = await importPaper(vault, 'https://openreview.net/forum?id=abc');
    expect(vault.getPaper(meta.id)).toMatchObject({
      title: 'A Better Title',
      authors: ['Jane Doe'],
      year: 2024,
      sourceUrl: 'https://openreview.net/forum?id=abc',
      sourceName: 'paper.pdf',
    });
    expect(vault.findSource('https://openreview.net/forum?id=abc')?.id).toBe(meta.id);
  });

  it('says which PDFs a page has when it can not tell which is the paper', async () => {
    routes['https://lab.example.com/'] = page('<a href="/a.pdf">A</a><a href="/b.pdf">B</a>');
    await expect(importPaper(vault, 'https://lab.example.com/')).rejects.toThrow(/https:\/\/lab\.example\.com\/a\.pdf {2}https:\/\/lab\.example\.com\/b\.pdf/);
    routes['https://lab.example.com/empty'] = page('<p>Nothing here</p>');
    await expect(importPaper(vault, 'https://lab.example.com/empty')).rejects.toThrow(/no PDF|没有找到/);
  });

  it('reports what the site answered', async () => {
    await expect(importPaper(vault, 'https://journal.example.com/missing.pdf')).rejects.toThrow('journal.example.com answered 404 Not Found.');
  });

  it('says so when a site only lets people in a browser through, rather than trying to get past it', async () => {
    routes['https://reviews.example.net/forum?id=abc'] = () => new Response(null, { status: 302, headers: { location: '/challenge?redirect=%2Fforum%3Fid%3Dabc' } });
    routes['https://reviews.example.net/challenge?redirect=%2Fforum%3Fid%3Dabc'] = page('<title>Checking your browser</title><script>solve()</script>');
    await expect(importPaper(vault, 'https://reviews.example.net/forum?id=abc')).rejects.toThrow(/reviews\.example\.net.*(browser|浏览器)/);
    routes['https://cdn.example.org/x.pdf'] = () => new Response('<title>Just a moment...</title>', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
    await expect(importPaper(vault, 'https://cdn.example.org/x.pdf')).rejects.toThrow(/cdn\.example\.org.*(browser|浏览器)/);
    expect(fetched.filter((url) => url.includes('challenge'))).toHaveLength(1);
  });

  it('never reaches this computer or the local network', async () => {
    await expect(importPaper(vault, 'http://127.0.0.1:4317/api/papers')).rejects.toThrow(/local network/);
    expect(fetched).toEqual([]);
  });

  it('sends a page that leads to arXiv on to arXiv, and remembers the link there too', async () => {
    routes['https://doi.org/10.1000/xyz'] = () => new Response(null, { status: 302, headers: { location: 'https://arxiv.org/abs/2401.00001' } });
    routes['https://export.arxiv.org/api/query?id_list=2401.00001'] = () =>
      new Response(`<feed><entry><id>http://arxiv.org/abs/2401.00001v1</id><title>On arXiv</title><author><name>A</name></author></entry></feed>`);
    routes['https://arxiv.org/pdf/2401.00001'] = file();
    const { meta } = await importPaper(vault, 'doi:10.1000/xyz');
    expect(vault.getPaper(meta.id)).toMatchObject({ title: 'On arXiv', arxivId: '2401.00001v1', sourceUrl: 'https://doi.org/10.1000/xyz' });
  });

  it('looks up a mix of inputs, asking only arXiv about its own', async () => {
    routes['https://export.arxiv.org/api/query?id_list=2401.00001&max_results=1'] = () =>
      new Response(`<feed><entry><id>http://arxiv.org/abs/2401.00001v1</id><title>On arXiv</title><author><name>A</name></author></entry></feed>`);
    routes['https://files.example.edu/a.pdf'] = file();
    const added = (await importPaper(vault, 'https://files.example.edu/a.pdf')).meta.id;
    fetched.length = 0;
    const results = await lookupPapers(vault, ['arXiv:2401.00001', 'https://files.example.edu/a.pdf', 'https://example.org/new.pdf', 'nonsense']);
    expect(results).toEqual([
      expect.objectContaining({ input: 'arXiv:2401.00001', id: '2401.00001', status: 'found' }),
      expect.objectContaining({ input: 'https://files.example.edu/a.pdf', id: null, status: 'link', paperId: added }),
      expect.objectContaining({ input: 'https://example.org/new.pdf', id: null, status: 'link', url: 'https://example.org/new.pdf', paperId: undefined }),
      { input: 'nonsense', id: null, status: 'invalid' },
    ]);
    expect(fetched).toEqual(['https://export.arxiv.org/api/query?id_list=2401.00001&max_results=1']);
  });
});
