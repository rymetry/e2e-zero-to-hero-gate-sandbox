import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractChapterTsSnippets } from './chapter-ts-snippets';
import {
  assembleTitledTestFile,
  extractChapterLineRefs,
  type LineRefCorpus,
  verifyChapterLineRefs,
} from './curriculum-line-refs';

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const CHAPTERS_DIR = join(REPO_ROOT, 'src', 'content', 'chapters');
const SOLUTIONS_DIR = join(REPO_ROOT, 'solutions');

describe('extractChapterLineRefs', () => {
  it('extracts file:line and file:line:col references with selector kind and nearest preceding action', () => {
    const source = [
      'npx e2e run locator.tap tests/01-setup/example.e2e.ts:4',
      'open_session { test: "tests/09-auth/billing.e2e.ts:29" }',
      "open_session { test: 'tests/09-auth/billing.e2e.ts:30' }",
      'Failed  tests/08-debugging/broken.e2e.ts:12 > test name',
      '❯ tests/08-debugging/broken.e2e.ts:19:16',
      'step 1 `app.open` "/todos" tests/01-setup/example.e2e.ts:5',
      'step 2 locator.fill "getByLabel(\'New\')" tests/08-debugging/fixed.e2e.ts:8',
      'first app.open then expect.toContainText tests/03-expect/expect.e2e.ts:14',
      'compare `locator.tap` vs `agent.assert` on tests/06-agent/agent.e2e.ts:9',
      'skip non-ref https://example.com:8080/foo.ts and foo/bar.js:3',
      'scripts/helper.mts:2 app.open',
      'ignore attached /abs/a.ts:1 and tests/a.ts:1suffix',
    ].join('\n');

    expect(extractChapterLineRefs('08-debugging', source)).toStrictEqual([
      {
        chapterSlug: '08-debugging',
        sourceLine: 1,
        filePath: 'tests/01-setup/example.e2e.ts',
        targetLine: 4,
        kind: 'test-selector',
      },
      {
        chapterSlug: '08-debugging',
        sourceLine: 2,
        filePath: 'tests/09-auth/billing.e2e.ts',
        targetLine: 29,
        kind: 'test-selector',
      },
      {
        chapterSlug: '08-debugging',
        sourceLine: 3,
        filePath: 'tests/09-auth/billing.e2e.ts',
        targetLine: 30,
        kind: 'test-selector',
      },
      {
        chapterSlug: '08-debugging',
        sourceLine: 4,
        filePath: 'tests/08-debugging/broken.e2e.ts',
        targetLine: 12,
        kind: 'test-selector',
      },
      {
        chapterSlug: '08-debugging',
        sourceLine: 5,
        filePath: 'tests/08-debugging/broken.e2e.ts',
        targetLine: 19,
        targetColumn: 16,
        kind: 'code-line',
      },
      {
        chapterSlug: '08-debugging',
        sourceLine: 6,
        filePath: 'tests/01-setup/example.e2e.ts',
        targetLine: 5,
        kind: 'code-line',
        expectedAction: 'app.open',
      },
      {
        chapterSlug: '08-debugging',
        sourceLine: 7,
        filePath: 'tests/08-debugging/fixed.e2e.ts',
        targetLine: 8,
        kind: 'code-line',
        expectedAction: 'locator.fill',
      },
      {
        chapterSlug: '08-debugging',
        sourceLine: 8,
        filePath: 'tests/03-expect/expect.e2e.ts',
        targetLine: 14,
        kind: 'code-line',
        expectedAction: 'expect.toContainText',
      },
      {
        chapterSlug: '08-debugging',
        sourceLine: 9,
        filePath: 'tests/06-agent/agent.e2e.ts',
        targetLine: 9,
        kind: 'code-line',
        expectedAction: 'agent.assert',
      },
      {
        chapterSlug: '08-debugging',
        sourceLine: 11,
        filePath: 'scripts/helper.mts',
        targetLine: 2,
        kind: 'code-line',
      },
    ]);
  });

  it('does not classify a code-line reference as test-selector when an unrelated similar path appears in open_session', () => {
    const mismatchLine =
      'open_session { test: "tests/a.e2eXts:3" } tests/a.e2e.ts:3';
    expect(extractChapterLineRefs('01-demo', mismatchLine)).toStrictEqual([
      {
        chapterSlug: '01-demo',
        sourceLine: 1,
        filePath: 'tests/a.e2e.ts',
        targetLine: 3,
        kind: 'code-line',
      },
    ]);
  });
});

describe('assembleTitledTestFile', () => {
  it('appends top-level untitled test blocks including commented or meta-tagged fences, and stops at another titled file or switched path', () => {
    const skippedFirst = `${'test'}.skip('1. first', async () => {});`;
    const skippedSecond = `${'test'}.skip('2. second', async () => {});`;
    const mdx = [
      "```ts title='tests/08-debugging/broken.e2e.ts'",
      "import { test } from 'e2e';",
      '',
      skippedFirst,
      '```',
      '',
      'Ignore non-matching tests/08-debugging/fixed.e2e.ts.bak and /abs/tests/08-debugging/fixed.e2e.ts.',
      '```ts {2}',
      '// tests/08-debugging/fixed.e2e.ts is the fixed counterpart',
      skippedSecond,
      '```',
      '',
      '```ts',
      "  test('indented snippet inside describe is ignored', async () => {});",
      '```',
      '',
      '```ts',
      'const helperOnly = 1;',
      '```',
      '',
      'References to tests/08-debugging/broken.e2e.ts keep assembling.',
      '',
      '````ts',
      "test('3. third', async () => {});",
      '````',
      '',
      'See /foo',
      'tests/08-debugging/fixed.e2e.mts for step mode.',
      '',
      '```ts',
      "test('unrelated screen.pause snippet', async () => {});",
      '```',
      '',
      '```ts title="tests/08-debugging/other.e2e.ts"',
      "test('other file', async () => {});",
      '```',
    ].join('\n');

    expect(
      assembleTitledTestFile(mdx, 'tests/08-debugging/broken.e2e.ts'),
    ).toBe(
      [
        "import { test } from 'e2e';",
        '',
        skippedFirst,
        '',
        '// tests/08-debugging/fixed.e2e.ts is the fixed counterpart',
        skippedSecond,
        '',
        "test('3. third', async () => {});",
      ].join('\n'),
    );
    expect(assembleTitledTestFile(mdx, 'tests/08-debugging/other.e2e.ts')).toBe(
      "test('other file', async () => {});",
    );
    expect(
      assembleTitledTestFile(mdx, 'tests/08-debugging/missing.e2e.ts'),
    ).toBeUndefined();
  });

  it('stops appending untitled blocks as soon as another titled TS fence appears', () => {
    const mdx = [
      '```ts title="tests/02/a.e2e.ts"',
      "test('a1', async () => {});",
      '```',
      '',
      '```ts title="tests/02/b.e2e.ts"',
      "test('b1', async () => {});",
      '```',
      '',
      '```ts',
      "test('b2', async () => {});",
      '```',
    ].join('\n');

    expect(assembleTitledTestFile(mdx, 'tests/02/a.e2e.ts')).toBe(
      "test('a1', async () => {});",
    );
    expect(assembleTitledTestFile(mdx, 'tests/02/b.e2e.ts')).toBe(
      ["test('b1', async () => {});", '', "test('b2', async () => {});"].join(
        '\n',
      ),
    );
  });
});

describe('verifyChapterLineRefs', () => {
  const sampleCode = [
    "import { expect, test } from 'e2e';",
    '',
    '// comment line',
    '/* block comment */',
    ' * continuation',
    "test('sample', async ({ app, screen, agent }) => {",
    "\tawait app.open('/todos');",
    "  await screen.getByLabel('New').fill('Milk');",
    "  await screen.getByRole('button', 'Add').tap();",
    "  await screen.getByRole('button', 'Save').click();",
    "  await screen.getByRole('status').waitFor();",
    "  await agent.act('add a todo');",
    "  await agent.assert('todo is visible');",
    "  await expect(screen.getByRole('status')).toBeVisible();",
    "  await expect(screen.getByRole('status')).toHaveText('1');",
    "  await expect(screen.getByRole('status')).toContainText('1');",
    "  await helper(test('nested call is not a declaration'));",
    '});',
  ].join('\n');

  const corpus: LineRefCorpus = {
    byChapter: new Map([
      [
        '01-setup',
        new Map([
          ['e2e.config.ts', 'export default { first: true };'],
          ['tests/01-setup/example.e2e.ts', sampleCode],
          ['tests/01-setup/dup.e2e.ts', 'const chapterExact = 1;'],
          ['extra/dup.e2e.ts', 'const extraDup = 1;\nconst line2 = 2;'],
          ['custom/solo.e2e.ts', 'const soloLine = 1;'],
          ['a/amb.e2e.ts', 'const a = 1;'],
          ['b/amb.e2e.ts', 'const b = 1;'],
        ]),
      ],
      [
        '02-other',
        new Map([
          [
            'e2e.config.ts',
            'export default { second: true };\nconst line2 = 2;',
          ],
          ['tests/02-other/unique.e2e.ts', sampleCode],
          ['other-only.config.ts', 'export default {};'],
          ['tests/shared/cross-dup.e2e.ts', 'const sharedA = 1;'],
        ]),
      ],
      [
        '03-third',
        new Map([['tests/shared/cross-dup.e2e.ts', 'const sharedB = 1;']]),
      ],
    ]),
    solutions: new Map([
      [
        'tests/01-setup/fixed.e2e.ts',
        "import { test } from 'e2e';\nconst x = 1;",
      ],
      ['tests/01-setup/helper.mts', 'export const helper = 1;'],
    ]),
  };

  it('passes valid references across all 10 actions, chapter-scoped files, unique suffixes, solutions, and cross-chapter paths', () => {
    const mdx = [
      'e2e.config.ts:1',
      'npx e2e run tests/01-setup/example.e2e.ts:6',
      'example.e2e.ts:1:1',
      'example.e2e.ts:18:3',
      'app.open example.e2e.ts:7:2',
      'locator.fill example.e2e.ts:8',
      'locator.tap example.e2e.ts:9',
      'locator.click example.e2e.ts:10',
      'locator.waitFor example.e2e.ts:11',
      'agent.act example.e2e.ts:12',
      'agent.assert example.e2e.ts:13',
      'expect.toBeVisible example.e2e.ts:14',
      'expect.toHaveText example.e2e.ts:15',
      'expect.toContainText example.e2e.ts:16',
      'dup.e2e.ts:1',
      'solo.e2e.ts:1',
      'fixed.e2e.ts:2',
      'helper.mts:1',
      'tests/02-other/unique.e2e.ts:6',
    ].join('\n');

    const refs = extractChapterLineRefs('01-setup', mdx);
    expect(verifyChapterLineRefs(refs, corpus)).toStrictEqual([]);
  });

  it('keeps identically named files and bare solution filenames isolated per chapter', () => {
    expect(
      verifyChapterLineRefs(
        extractChapterLineRefs('01-setup', 'e2e.config.ts:2\ndup.e2e.ts:2'),
        corpus,
      ).map((i) => i.kind),
    ).toStrictEqual(['line-out-of-range', 'line-out-of-range']);
    expect(
      verifyChapterLineRefs(
        extractChapterLineRefs(
          '02-other',
          'fixed.e2e.ts:2\n01-setup/fixed.e2e.ts:2',
        ),
        corpus,
      ).map((i) => i.kind),
    ).toStrictEqual(['missing-file', 'missing-file']);
    expect(
      verifyChapterLineRefs(
        extractChapterLineRefs('02-other', 'tests/01-setup/fixed.e2e.ts:2'),
        corpus,
      ),
    ).toStrictEqual([]);
  });

  it('reports every failure kind including ambiguous suffixes, bare cross-chapter refs, ambiguous cross-chapter refs, tab columns, mid-line test calls, and all 10 action mismatches', () => {
    const mdx = [
      'tests/missing.e2e.ts:1',
      '01-setup/example.e2e.ts:1',
      'amb.e2e.ts:1',
      'other-only.config.ts:1',
      'tests/shared/cross-dup.e2e.ts:1',
      'example.e2e.ts:0',
      'example.e2e.ts:19',
      'example.e2e.ts:2',
      'example.e2e.ts:3',
      'example.e2e.ts:4',
      'example.e2e.ts:5',
      'example.e2e.ts:7:0',
      'example.e2e.ts:7:1',
      'example.e2e.ts:8:1',
      'example.e2e.ts:18:4',
      'npx e2e run tests/01-setup/example.e2e.ts:17',
      '`app.open` example.e2e.ts:8',
      '`locator.fill` example.e2e.ts:7',
      '`locator.tap` example.e2e.ts:7',
      '`locator.click` example.e2e.ts:7',
      '`locator.waitFor` example.e2e.ts:7',
      '`agent.act` example.e2e.ts:7',
      '`agent.assert` example.e2e.ts:7',
      '`expect.toBeVisible` example.e2e.ts:7',
      '`expect.toHaveText` example.e2e.ts:7',
      '`expect.toContainText` example.e2e.ts:7',
    ].join('\n');

    const refs = extractChapterLineRefs('01-setup', mdx);
    const issues = verifyChapterLineRefs(refs, corpus);
    expect(
      issues.map((issue) => ({ line: issue.ref.sourceLine, kind: issue.kind })),
    ).toStrictEqual([
      { line: 1, kind: 'missing-file' },
      { line: 2, kind: 'missing-file' },
      { line: 3, kind: 'missing-file' },
      { line: 4, kind: 'missing-file' },
      { line: 5, kind: 'missing-file' },
      { line: 6, kind: 'line-out-of-range' },
      { line: 7, kind: 'line-out-of-range' },
      { line: 8, kind: 'blank-or-comment-line' },
      { line: 9, kind: 'blank-or-comment-line' },
      { line: 10, kind: 'blank-or-comment-line' },
      { line: 11, kind: 'blank-or-comment-line' },
      { line: 12, kind: 'invalid-column' },
      { line: 13, kind: 'invalid-column' },
      { line: 14, kind: 'invalid-column' },
      { line: 15, kind: 'invalid-column' },
      { line: 16, kind: 'not-a-test-declaration' },
      { line: 17, kind: 'action-mismatch' },
      { line: 18, kind: 'action-mismatch' },
      { line: 19, kind: 'action-mismatch' },
      { line: 20, kind: 'action-mismatch' },
      { line: 21, kind: 'action-mismatch' },
      { line: 22, kind: 'action-mismatch' },
      { line: 23, kind: 'action-mismatch' },
      { line: 24, kind: 'action-mismatch' },
      { line: 25, kind: 'action-mismatch' },
      { line: 26, kind: 'action-mismatch' },
    ]);
    for (const issue of issues) {
      expect(issue.detail.length).toBeGreaterThan(0);
    }
  });
});

const INCREMENTAL_CHAPTER_FILES: ReadonlyArray<
  readonly [chapterSlug: string, filePath: string]
> = [['08-debugging', 'tests/08-debugging/broken.e2e.ts']];

describe('curriculum chapter :line references', () => {
  it('resolves every file:line reference across all chapters without inflating broken.e2e.ts or other chapters', () => {
    const chapterFiles = readdirSync(CHAPTERS_DIR)
      .filter((file) => file.endsWith('.mdx'))
      .sort();
    expect(chapterFiles.length).toBeGreaterThan(0);

    const byChapter = new Map<string, Map<string, string>>();
    const sourcesBySlug = new Map<string, string>();
    const allRefs = [];

    for (const file of chapterFiles) {
      const slug = file.replace(/\.mdx$/, '');
      const source = readFileSync(join(CHAPTERS_DIR, file), 'utf8');
      sourcesBySlug.set(slug, source);
      const { snippets } = extractChapterTsSnippets(slug, source);
      byChapter.set(
        slug,
        new Map(
          snippets.map((snippet) => [snippet.normalizedPath, snippet.code]),
        ),
      );
      allRefs.push(...extractChapterLineRefs(slug, source));
    }

    for (const [slug, filePath] of INCREMENTAL_CHAPTER_FILES) {
      const source = sourcesBySlug.get(slug);
      expect(source).toBeDefined();
      const assembled = source
        ? assembleTitledTestFile(source, filePath)
        : undefined;
      expect(assembled).toBeDefined();
      if (assembled !== undefined) {
        byChapter.get(slug)?.set(filePath, assembled);
      }
    }

    const brokenCode = byChapter
      .get('08-debugging')
      ?.get('tests/08-debugging/broken.e2e.ts');
    expect(brokenCode).toBeDefined();
    expect(brokenCode?.split('\n').length).toBe(52);

    const browserMatchersCode = byChapter
      .get('03-expect')
      ?.get('tests/03-expect/browser-matchers.e2e.ts');
    expect(browserMatchersCode?.split('\n').length).toBe(20);

    const solutions = new Map<string, string>();
    for (const entry of readdirSync(SOLUTIONS_DIR, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile() || !/\.m?ts$/.test(entry.name)) continue;
      const fullPath = join(entry.parentPath, entry.name);
      const rel = fullPath
        .slice(SOLUTIONS_DIR.length)
        .replaceAll('\\', '/')
        .replace(/^\/+/, '');
      solutions.set(`tests/${rel}`, readFileSync(fullPath, 'utf8'));
    }

    expect(allRefs.length).toBeGreaterThan(0);
    expect(
      allRefs.some(
        (ref) =>
          ref.chapterSlug === '14-coding-agents-mcp-bug-bash' &&
          ref.filePath === 'tests/09-authentication/billing.e2e.ts' &&
          ref.targetLine === 29 &&
          ref.kind === 'test-selector',
      ),
    ).toBe(true);
    expect(
      allRefs.some(
        (ref) =>
          ref.chapterSlug === '08-debugging' &&
          ref.filePath === 'tests/08-debugging/broken.e2e.ts' &&
          ref.targetLine === 50,
      ),
    ).toBe(true);
    expect(
      verifyChapterLineRefs(allRefs, { byChapter, solutions }),
    ).toStrictEqual([]);
  });
});
