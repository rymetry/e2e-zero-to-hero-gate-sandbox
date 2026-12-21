import { readdirSync, readFileSync } from 'node:fs';
import { sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type BundledDocs,
  docsFileOf,
  importedFiles,
  officialDocsUrls,
  referenceDocsUrls,
  unresolvedDocsUrls,
} from './official-docs';

const SRC_DIR = new URL('../', import.meta.url);
const CHAPTERS_DIR = new URL('../content/chapters/', import.meta.url);
const PAGES_DIR = new URL('../pages/', import.meta.url);
const BUNDLED_DOCS_DIR = new URL(
  '../../node_modules/e2e/docs/',
  import.meta.url,
);

// Windows では区切りが `\` になるので、docs-map.json と同じ `/` にそろえる。
function filesUnder(dir: URL, extension: RegExp): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((path) => extension.test(path))
    .map((path) => path.split(sep).join('/'));
}

const DOCS: BundledDocs = new Map(
  filesUnder(BUNDLED_DOCS_DIR, /\.(mdx|jsx)$/).map((path) => [
    `docs/${path}`,
    readFileSync(new URL(path, BUNDLED_DOCS_DIR), 'utf8'),
  ]),
);

const DOCS_MAP: {
  chapters: Record<string, readonly string[]>;
  pages: Record<string, readonly string[]>;
} = JSON.parse(
  readFileSync(
    new URL('../../tracking/docs-map.json', import.meta.url),
    'utf8',
  ),
);

const DOCS_MAP_ENTRIES = [
  ...Object.entries(DOCS_MAP.chapters).map(
    ([slug, files]) => [`chapters.${slug}`, files] as const,
  ),
  ...Object.entries(DOCS_MAP.pages).map(
    ([page, files]) => [`pages.${page}`, files] as const,
  ),
];

const CHAPTERS = readdirSync(CHAPTERS_DIR)
  .filter((file) => file.endsWith('.mdx'))
  .map((file) => ({
    slug: file.replace(/\.mdx$/, ''),
    source: readFileSync(new URL(file, CHAPTERS_DIR), 'utf8'),
  }));

const PAGES = filesUnder(PAGES_DIR, /\.astro$/).map((file) => ({
  page: file.replace(/\.astro$/, ''),
  source: readFileSync(new URL(file, PAGES_DIR), 'utf8'),
}));

const SITE_SOURCES = filesUnder(SRC_DIR, /\.(astro|mdx|ts)$/)
  .filter((path) => !path.endsWith('.test.ts'))
  .map((path) => ({
    path: `src/${path}`,
    source: readFileSync(new URL(path, SRC_DIR), 'utf8'),
  }));

describe('tracking/docs-map.json', () => {
  it('lists only pages bundled with the locked e2e release', () => {
    expect(DOCS.size).toBeGreaterThan(0);
    expect(DOCS_MAP_ENTRIES.length).toBeGreaterThan(0);

    const missing = Object.fromEntries(
      DOCS_MAP_ENTRIES.map(([key, files]) => [
        key,
        files.filter((file) => !DOCS.has(file)),
      ]).filter(([, files]) => files.length > 0),
    );
    expect(missing).toEqual({});
  });

  it('registers the snippets that each registered page imports in the same entry', () => {
    const imported = DOCS_MAP_ENTRIES.map(([key, files]) => ({
      key,
      files,
      snippets: files.flatMap((file) =>
        importedFiles(file, DOCS.get(file) ?? ''),
      ),
    }));
    expect(imported.some(({ snippets }) => snippets.length > 0)).toBe(true);

    const unregistered = Object.fromEntries(
      imported
        .map(({ key, files, snippets }) => [
          key,
          [...new Set(snippets)].filter((snippet) => !files.includes(snippet)),
        ])
        .filter(([, snippets]) => snippets.length > 0),
    );
    expect(unregistered).toEqual({});
  });

  // import の書き方が変わって importedFiles が拾えなくなると、上の検査は黙って通るので、ここで落とす。
  it('reads an import of every bundled snippet from some bundled page', () => {
    const snippets = [...DOCS.keys()].filter((file) =>
      file.startsWith('docs/snippets/'),
    );
    expect(snippets.length).toBeGreaterThan(0);

    const imported = new Set(
      [...DOCS].flatMap(([file, source]) => importedFiles(file, source)),
    );
    expect(snippets.filter((snippet) => !imported.has(snippet))).toEqual([]);
  });

  it('finds official links in the reference section of every chapter but the TypeScript basics and the setup page, which may have none', () => {
    const required = CHAPTERS.filter(
      ({ slug }) => !['00-typescript-basics', 'setup'].includes(slug),
    );
    expect(required.length).toBeGreaterThan(0);

    expect(
      required
        .filter(({ source }) => referenceDocsUrls(source).length === 0)
        .map(({ slug }) => slug),
    ).toEqual([]);
  });

  it('registers every official page linked anywhere in each chapter for that chapter', () => {
    const linked = CHAPTERS.map(({ slug, source }) => ({
      slug,
      // 同梱 docs に無いページへのリンクは、下のリンクの検査が報告する。
      files: officialDocsUrls(source).flatMap(
        (url) => docsFileOf(url, DOCS) ?? [],
      ),
    }));
    expect(linked.some(({ files }) => files.length > 0)).toBe(true);

    const unregistered = Object.fromEntries(
      linked
        .map(({ slug, files }) => [
          slug,
          [...new Set(files)].filter(
            (file) => !DOCS_MAP.chapters[slug]?.includes(file),
          ),
        ])
        .filter(([, files]) => files.length > 0),
    );
    expect(unregistered).toEqual({});
  });

  // 対象は src/pages/**/*.astro に直書きされた公式リンク。共通コンポーネント（Footer.astro など）と src/lib/errors.ts は対象外。
  it('registers every official page linked from any Astro page and names only existing pages', () => {
    expect(PAGES.length).toBeGreaterThan(0);

    const existingPages = new Set(PAGES.map(({ page }) => page));
    const missingPages = Object.keys(DOCS_MAP.pages).filter(
      (page) => !existingPages.has(page),
    );
    expect(missingPages).toEqual([]);

    const linked = PAGES.map(({ page, source }) => ({
      page,
      files: officialDocsUrls(source).flatMap(
        (url) => docsFileOf(url, DOCS) ?? [],
      ),
    }));
    expect(linked.some(({ files }) => files.length > 0)).toBe(true);

    const unregistered = Object.fromEntries(
      linked
        .map(({ page, files }) => [
          page,
          [...new Set(files)].filter(
            (file) => !DOCS_MAP.pages[page]?.includes(file),
          ),
        ])
        .filter(([, files]) => files.length > 0),
    );
    expect(unregistered).toEqual({});
  });
});

describe('official docs links on the site', () => {
  it('resolves every link to a bundled page and its anchor to one on that page', () => {
    const urls = SITE_SOURCES.flatMap(({ source }) => officialDocsUrls(source));
    expect(urls.some((url) => !url.includes('#'))).toBe(true);
    expect(urls.some((url) => url.includes('#'))).toBe(true);

    const broken = Object.fromEntries(
      SITE_SOURCES.map(({ path, source }) => [
        path,
        unresolvedDocsUrls(officialDocsUrls(source), DOCS),
      ]).filter(([, unresolved]) => unresolved.length > 0),
    );
    expect(broken).toEqual({});
  });
});
