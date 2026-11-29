import { describe, expect, it } from 'vitest';
import { checkUrl, decodeEntities, htmlToText, isPrivateAddress, parseBraveResults, parseDuckDuckGoResults, parseYahooResults } from '../src/server/web';

const base = new URL('https://inference-rsi.com/');

describe('reading pages', () => {
  it('keeps links, headings and preformatted citations, and drops scripts', () => {
    const html = `<html><head><title>X</title><style>.a{}</style></head><body>
      <nav><a href="#top">Top</a></nav>
      <h2>Built for <em>evolving</em> workloads.</h2>
      <p><a href="https://arxiv.org/abs/2611.12304">Technical report ↗</a> &amp; <a href="/devweek/">Dev week</a></p>
      <button onclick="navigator.clipboard.writeText(x).then(()=>{this.textContent='Copied'})">Copy</button>
      <pre><code>@misc{kang2026,
  eprint={2611.12304},
  url={https://arxiv.org/abs/2611.12304},
}</code></pre>
      <script>alert("<p>hi</p>")</script>
    </body></html>`;
    const text = htmlToText(html, base);
    expect(text).toContain('## Built for evolving workloads.');
    expect(text).toContain('[Technical report ↗](https://arxiv.org/abs/2611.12304) & [Dev week](https://inference-rsi.com/devweek/)');
    expect(text).toContain('eprint={2611.12304},\n  url={https://arxiv.org/abs/2611.12304},');
    expect(text).toContain('Copy');
    expect(text).not.toContain('Copied');
    expect(text).not.toContain('alert');
    expect(text).not.toContain('#top');
  });

  it('decodes entities', () => {
    expect(decodeEntities('a &lt;b&gt; &#x4E2D;&#25991; &mdash; &bogus;')).toBe('a <b> 中文 — &bogus;');
  });
});

describe('addresses', () => {
  it.each([
    ['127.0.0.1', true], ['10.1.2.3', true], ['172.20.0.1', true], ['192.168.1.1', true], ['169.254.169.254', true],
    ['100.100.1.1', true], ['0.0.0.0', true], ['::1', true], ['fd00::1', true], ['fe80::1', true], ['::ffff:127.0.0.1', true],
    ['8.8.8.8', false], ['198.18.2.213', false], ['2606:4700::1111', false],
  ])('%s is private: %s', (address, expected) => {
    expect(isPrivateAddress(address)).toBe(expected);
  });

  it.each(['http://localhost:4317/api', 'http://127.0.0.1/', 'http://[::1]/', 'http://printer.local/', 'file:///etc/passwd', 'http://user:pw@example.com/'])(
    'refuses %s',
    async (url) => {
      await expect(checkUrl(url)).rejects.toThrow();
    },
  );
});

describe('search results', () => {
  it('reads Yahoo, unwrapping its redirect and skipping ads', () => {
    const html = `
      <div class="dd algo algo-sr relsrch Sr"><div class="compTitle"><a href="https://r.search.yahoo.com/_ylt=A/RV=2/RE=1/RO=10/RU=https%3a%2f%2finference-rsi.com%2f/RK=2/RS=x-"><span>inference-rsi.com</span><h3 class="title"><span>Evolving Infra &mdash; Infrastructure</span></h3></a></div><div class="compText aAbs"><p><b>Agents</b> evolve.</p></div></div>
      <div class="dd algo ads"><a href="https://r.search.yahoo.com/cbclk/x"><h3>Ad</h3></a></div>`;
    expect(parseYahooResults(html)).toEqual([{ title: 'Evolving Infra — Infrastructure', url: 'https://inference-rsi.com/', snippet: 'Agents evolve.' }]);
  });

  it('reads Brave', () => {
    const html = `<div class="snippet" data-pos="0" data-type="web"><a href="https://inference-rsi.com/" class="l1"><cite>inference-rsi.com</cite><div class="title search-snippet-title" title="Evolving Infra">Evolving Infra</div></a><div class="generic-snippet"><div class="content">Agents <strong>evolve</strong>.</div></div></div>`;
    expect(parseBraveResults(html)).toEqual([{ title: 'Evolving Infra', url: 'https://inference-rsi.com/', snippet: 'Agents evolve .' }]);
  });

  it('reads DuckDuckGo, unwrapping its redirect', () => {
    const html = `<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Finference-rsi.com%2F&amp;rut=x">Evolving <b>Infra</b></a><a class="result__snippet" href="x">Agents evolve.</a>`;
    expect(parseDuckDuckGoResults(html)).toEqual([{ title: 'Evolving Infra', url: 'https://inference-rsi.com/', snippet: 'Agents evolve.' }]);
  });
});
