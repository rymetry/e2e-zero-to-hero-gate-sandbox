import { describe, expect, it } from 'vitest';
import { checkDistLinks, distHtmlRoute } from './dist-links.mjs';

describe('distHtmlRoute', () => {
  it('maps root index, nested directory index, and standalone HTML files to site routes', () => {
    expect(distHtmlRoute('index.html')).toBe('/');
    expect(distHtmlRoute('reference/index.html')).toBe('/reference/');
    expect(distHtmlRoute('chapters/01-setup/index.html')).toBe(
      '/chapters/01-setup/',
    );
    expect(distHtmlRoute('404.html')).toBe('/404.html');
  });
});

describe('checkDistLinks', () => {
  it('passes valid internal routes, same-page anchors, percent-encoded and HTML-escaped &amp; hashes, query strings, and static assets while ignoring non-content blocks and external schemes', () => {
    const htmlByRelPath = new Map<string, string>([
      [
        'index.html',
        [
          '<head>',
          '<link rel="icon" href="/favicon.svg" />',
          '<link rel="stylesheet" href="/_astro/app.css?v=1&amp;x=2" />',
          '<SCRIPT>const x = `<a href="/not-real/"></a><div id="script-id"></div>`;</SCRIPT>',
          '<STYLE>/* <a href="/style-ignored/"></a> */</STYLE>',
          '</head>',
          '<body>',
          '<!-- <a href="/comment-ignored/"></a><div id="comment-id"></div> -->',
          "<a href='#main-content'>skip</a>",
          '<A HREF="/reference/">plain page link</A>',
          '<a href="/reference/#%E3%81%BE%E3%81%A8%E3%82%81">ref</a>',
          '<a href="/reference/#a%26b%26c">percent-encoded ampersands matching escaped id</a>',
          '<a href="/reference/#x&amp;y&amp;z">escaped ampersands matching literal id</a>',
          '<a href="/reference/#step:1">hash containing colon</a>',
          '<a href="https://example.com/out">ext</a>',
          '<a href="mailto:test@example.com">mail</a>',
          '<a href="//cdn.example.com/lib.js">proto-rel</a>',
          '<main id="main-content"><section id=\'hero\'></section></main>',
          '</body>',
        ].join('\n'),
      ],
      [
        'reference/index.html',
        '<main><h2 id="まとめ">Summary</h2><h2 id="a&amp;b&amp;c">Amp</h2><h2 id="x&y&z">RawAmp</h2><h2 id="step:1">Colon</h2><a href="/#hero">home</a></main>',
      ],
    ]);
    const assets = new Set(['favicon.svg', '_astro/app.css']);

    expect(checkDistLinks(htmlByRelPath, assets)).toStrictEqual({
      pages: 2,
      internalLinks: 8,
      samePageAnchors: 1,
      issues: [],
    });
  });

  it('reports missing routes, missing trailing slashes, relative paths, missing anchors, malformed percent-encoding, text-only id strings, and hashes on static assets', () => {
    const htmlByRelPath = new Map<string, string>([
      [
        'index.html',
        [
          '<a href="/reference">missing slash</a>',
          '<a href="/missing/">unknown</a>',
          '<a href="chapters/setup/">relative path</a>',
          '<a href="../setup/">parent relative path</a>',
          '<a href="/reference/#missing-hash">bad remote hash</a>',
          '<a href="/reference/#100%">malformed remote hash</a>',
          '<a href="#script-id">id only inside script</a>',
          '<a href="#text-only-id">id only in prose text</a>',
          '<a href="#100%">malformed local hash</a>',
          '<a href="#">empty hash</a>',
          '<a href="/favicon.svg#frag">hash on asset</a>',
          '<p>In HTML you write id="text-only-id" inside a tag.</p>',
          '<script><div id="script-id"></div></script>',
        ].join('\n'),
      ],
      ['reference/index.html', '<main id="ok"></main>'],
    ]);
    const assets = new Set(['favicon.svg']);

    const report = checkDistLinks(htmlByRelPath, assets);
    expect(report.pages).toBe(2);
    expect(report.internalLinks).toBe(7);
    expect(report.samePageAnchors).toBe(4);
    expect(
      report.issues.map(({ sourceFile, href, kind }) => ({
        sourceFile,
        href,
        kind,
      })),
    ).toStrictEqual([
      { sourceFile: 'index.html', href: '/reference', kind: 'unknown-route' },
      { sourceFile: 'index.html', href: '/missing/', kind: 'unknown-route' },
      {
        sourceFile: 'index.html',
        href: 'chapters/setup/',
        kind: 'relative-path',
      },
      { sourceFile: 'index.html', href: '../setup/', kind: 'relative-path' },
      {
        sourceFile: 'index.html',
        href: '/reference/#missing-hash',
        kind: 'missing-anchor',
      },
      {
        sourceFile: 'index.html',
        href: '/reference/#100%',
        kind: 'invalid-anchor',
      },
      { sourceFile: 'index.html', href: '#script-id', kind: 'missing-anchor' },
      {
        sourceFile: 'index.html',
        href: '#text-only-id',
        kind: 'missing-anchor',
      },
      { sourceFile: 'index.html', href: '#100%', kind: 'invalid-anchor' },
      { sourceFile: 'index.html', href: '#', kind: 'missing-anchor' },
      {
        sourceFile: 'index.html',
        href: '/favicon.svg#frag',
        kind: 'hash-on-asset',
      },
    ]);
    for (const issue of report.issues) {
      expect(issue.detail.length).toBeGreaterThan(0);
    }
  });
});
