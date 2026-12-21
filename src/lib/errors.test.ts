import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { type ChapterPart, formatChapterDisplayTitle } from './chapter-utils';
import {
  ERROR_ENTRIES,
  type ErrorCategory,
  type ErrorEntry,
  filterErrorEntries,
} from './errors';
import { errorCodesInTables } from './official-docs';

const CHAPTERS_DIR = new URL('../content/chapters/', import.meta.url);

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
}

// 公式のエラーコード一覧と、そのうち逆引きに載せないと決めたコード。
const ERROR_CODES = readJson<{
  source: string;
  codes: readonly string[];
  notInReverseLookup: readonly string[];
}>('../../tracking/error-codes.json');
const RELEASE_LOCK = readJson<{ e2e: string }>(
  '../../tracking/release.lock.json',
);
const BUNDLED_ERRORS_MDX = readFileSync(
  new URL('../../node_modules/e2e/docs/reference/errors.mdx', import.meta.url),
  'utf8',
);

function frontmatterValue(source: string, key: string): string {
  const frontmatter = source.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
  const match = frontmatter.match(
    new RegExp(`^${key}:\\s*(["']?)(.*)\\1\\s*$`, 'm'),
  );
  if (!match) throw new Error(`frontmatter has no ${key}`);
  return match[2];
}

const CHAPTERS = readdirSync(CHAPTERS_DIR)
  .filter((file) => file.endsWith('.mdx'))
  .map((file) => {
    const source = readFileSync(new URL(file, CHAPTERS_DIR), 'utf8');
    return {
      slug: file.replace(/\.mdx$/, ''),
      // 逆引きページの「関連章」の表記。サイトの章タイトルと同じ規則で組み立てる。
      label: formatChapterDisplayTitle(
        {
          part: frontmatterValue(source, 'part') as ChapterPart,
          chapterNumber: frontmatterValue(source, 'chapterNumber'),
          title: frontmatterValue(source, 'title'),
        },
        ' ',
      ),
      source,
    };
  });

describe('ERROR_ENTRIES', () => {
  const codes = ERROR_ENTRIES.map((entry) => entry.code);

  it('contains unique error codes covering all categories', () => {
    expect(new Set(codes).size).toBe(codes.length);

    const categories = new Set(ERROR_ENTRIES.map((entry) => entry.category));
    expect(categories).toEqual(
      new Set<ErrorCategory>([
        'setup',
        'locator',
        'agent',
        'runtime',
        'config',
      ]),
    );
  });

  it('tracks the error codes of the e2e release the curriculum targets', () => {
    expect(ERROR_CODES.source).toBe(
      `${RELEASE_LOCK.e2e} docs/reference/errors.mdx`,
    );
  });

  it('lists each code of the bundled errors.mdx once', () => {
    const bundled = errorCodesInTables(BUNDLED_ERRORS_MDX);
    expect(bundled.length).toBeGreaterThan(0);
    expect(new Set(ERROR_CODES.codes).size).toBe(ERROR_CODES.codes.length);
    expect([...ERROR_CODES.codes].sort()).toEqual(bundled.sort());
  });

  it('splits the official codes between the reverse lookup and the recorded omissions', () => {
    expect(ERROR_CODES.codes.length).toBeGreaterThan(0);
    const split = [...codes, ...ERROR_CODES.notInReverseLookup];
    const duplicated = split.filter(
      (code, index) => split.indexOf(code) !== index,
    );
    const unofficial = split.filter(
      (code) => !ERROR_CODES.codes.includes(code),
    );
    const missing = ERROR_CODES.codes.filter((code) => !split.includes(code));
    expect(duplicated, 'duplicated').toEqual([]);
    expect(unofficial, 'not in the official table').toEqual([]);
    expect(missing, 'neither in the reverse lookup nor omitted').toEqual([]);
  });

  it('lists every official error code the chapters mention', () => {
    const mentioned = ERROR_CODES.codes.filter((code) =>
      CHAPTERS.some(({ source }) => new RegExp(`\\b${code}\\b`).test(source)),
    );
    expect(mentioned.length).toBeGreaterThan(0);
    expect(mentioned.filter((code) => !codes.includes(code))).toEqual([]);
  });

  it("links each entry to an existing chapter under that chapter's label", () => {
    expect(CHAPTERS.length).toBeGreaterThan(0);

    for (const entry of ERROR_ENTRIES) {
      const chapter = CHAPTERS.find((item) => item.slug === entry.chapterSlug);
      expect(chapter, entry.code).toBeDefined();
      expect(entry.chapterLabel, entry.code).toBe(chapter?.label);
    }
  });

  it('has non-empty fields without em-dashes or spaced en-dashes', () => {
    expect(ERROR_ENTRIES.length).toBeGreaterThan(0);

    for (const entry of ERROR_ENTRIES) {
      for (const value of [
        entry.code,
        entry.symptom,
        entry.cause,
        entry.fix,
        entry.chapterSlug,
        entry.chapterLabel,
      ]) {
        expect(value.trim().length).toBeGreaterThan(0);
        expect(value).not.toContain('\u2014');
        expect(value).not.toContain(' \u2013 ');
      }
    }
  });
});

describe('filterErrorEntries', () => {
  const sampleEntries: readonly ErrorEntry[] = [
    {
      code: 'ALPHA_CODE',
      category: 'setup',
      symptom: 'SymptomAlpha text',
      cause: 'CauseAlpha reason',
      fix: 'FixAlpha remedy',
      chapterSlug: '01-setup-and-first-run',
      chapterLabel: 'Ch 1',
    },
    {
      code: 'BETA_CODE',
      category: 'locator',
      symptom: 'SymptomBeta text',
      cause: 'CauseBeta reason',
      fix: 'FixBeta remedy',
      chapterSlug: '02-locators',
      chapterLabel: 'Ch 2',
    },
    {
      code: 'GAMMA_CODE',
      category: 'agent',
      symptom: 'SymptomGamma text',
      cause: 'CauseGamma reason',
      fix: 'FixGamma remedy',
      chapterSlug: '06-agent-steps',
      chapterLabel: 'Ch 6',
    },
  ];

  it('returns all entries when query is blank and category is all', () => {
    expect(filterErrorEntries(sampleEntries, '', 'all')).toEqual(sampleEntries);
    expect(filterErrorEntries(sampleEntries, '   ', 'all')).toEqual(
      sampleEntries,
    );
  });

  it('filters strictly by category when query is empty', () => {
    expect(filterErrorEntries(sampleEntries, '', 'locator')).toEqual([
      sampleEntries[1],
    ]);
  });

  it('matches case-insensitively and trims query across code, symptom, cause, and fix', () => {
    expect(filterErrorEntries(sampleEntries, '  alpha_code  ', 'all')).toEqual([
      sampleEntries[0],
    ]);
    expect(filterErrorEntries(sampleEntries, 'SYMPTOMBETA', 'all')).toEqual([
      sampleEntries[1],
    ]);
    expect(filterErrorEntries(sampleEntries, 'causegamma', 'all')).toEqual([
      sampleEntries[2],
    ]);
    expect(filterErrorEntries(sampleEntries, 'FIXBETA', 'all')).toEqual([
      sampleEntries[1],
    ]);
  });

  it('applies category and query together', () => {
    expect(filterErrorEntries(sampleEntries, 'alpha', 'setup')).toEqual([
      sampleEntries[0],
    ]);
    expect(filterErrorEntries(sampleEntries, 'alpha', 'locator')).toEqual([]);
    expect(filterErrorEntries(sampleEntries, 'nonexistent', 'all')).toEqual([]);
  });
});
