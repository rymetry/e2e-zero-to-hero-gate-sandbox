import { describe, expect, it } from 'vitest';
import {
  type ChapterTsSnippet,
  extractChapterTsSnippets,
  formatSnippetDiagnostics,
  planVirtualWorkspace,
  resolveSetupConfigFallback,
} from './chapter-ts-snippets';

describe('extractChapterTsSnippets', () => {
  it('extracts titled ts, typescript, and mts fences across backticks, tildes, and line endings', () => {
    const lfSource = [
      '# Chapter',
      '',
      '```ts title="tests/a.ts"',
      'export const a = 1;',
      '```',
      '',
      "~~~TypeScript title='scripts/b.mts' `tilde-info-allows-backticks`",
      'export const b = 2;',
      '~~~',
      '',
      '  ```MTS   TITLE=c.ts',
      'export const c = 3;',
      '  ```   ',
      '',
      '``` ts title="spaced-lang.ts"',
      'export const d = 4;',
      '```',
    ].join('\n');

    const crlfSource = lfSource.replace(/\n/g, '\r\n');

    const expected: ChapterTsSnippet[] = [
      {
        chapterSlug: '01-sample',
        rawTitle: 'tests/a.ts',
        normalizedPath: 'tests/a.ts',
        bodyStartLine: 4,
        code: 'export const a = 1;',
      },
      {
        chapterSlug: '01-sample',
        rawTitle: 'scripts/b.mts',
        normalizedPath: 'scripts/b.mts',
        bodyStartLine: 8,
        code: 'export const b = 2;',
      },
      {
        chapterSlug: '01-sample',
        rawTitle: 'c.ts',
        normalizedPath: 'c.ts',
        bodyStartLine: 12,
        code: 'export const c = 3;',
      },
      {
        chapterSlug: '01-sample',
        rawTitle: 'spaced-lang.ts',
        normalizedPath: 'spaced-lang.ts',
        bodyStartLine: 16,
        code: 'export const d = 4;',
      },
    ];

    expect(extractChapterTsSnippets('01-sample', lfSource)).toEqual({
      snippets: expected,
      issues: [],
    });
    expect(extractChapterTsSnippets('01-sample', crlfSource)).toEqual({
      snippets: expected,
      issues: [],
    });
  });

  it('enforces CommonMark fence boundaries, char matching, trailing text, backticks in info strings, and unclosed fences', () => {
    const source = [
      '``ts title="too-short-backtick.ts"',
      'const ignored1 = 1;',
      '``',
      '',
      '~~ts title="too-short-tilde.ts"',
      'const ignored2 = 2;',
      '~~',
      '',
      '```ts title="inline-backtick.ts" `not-a-fence`',
      '',
      '````ts title="nested.ts"',
      '```',
      '~~~',
      '```` ts',
      'export const kept = 1;',
      '````',
      '',
      '```ts title="longer-close.ts"',
      'export const ok = 2;',
      '`````',
      '',
      '~~~ts title="tilde-with-backticks-inside.ts"',
      '```',
      'export const fromTilde = 3;',
      '~~~',
      '',
      '~~~~ts title="nested-tilde.ts"',
      '~~~',
      'export const nestedTilde = 4;',
      '~~~~',
      '',
      '```ts title="inline-trailing-fence-chars.ts"',
      'const marker = "```";',
      'const tail = ```',
      '```',
      '',
      '```ts title="empty.ts"',
      '```',
      '',
      '```ts title="unclosed-at-eof.ts"',
      'export const unclosed = 4;',
    ].join('\n');

    expect(extractChapterTsSnippets('02-fences', source)).toEqual({
      snippets: [
        {
          chapterSlug: '02-fences',
          rawTitle: 'nested.ts',
          normalizedPath: 'nested.ts',
          bodyStartLine: 12,
          code: ['```', '~~~', '```` ts', 'export const kept = 1;'].join('\n'),
        },
        {
          chapterSlug: '02-fences',
          rawTitle: 'longer-close.ts',
          normalizedPath: 'longer-close.ts',
          bodyStartLine: 19,
          code: 'export const ok = 2;',
        },
        {
          chapterSlug: '02-fences',
          rawTitle: 'tilde-with-backticks-inside.ts',
          normalizedPath: 'tilde-with-backticks-inside.ts',
          bodyStartLine: 23,
          code: ['```', 'export const fromTilde = 3;'].join('\n'),
        },
        {
          chapterSlug: '02-fences',
          rawTitle: 'nested-tilde.ts',
          normalizedPath: 'nested-tilde.ts',
          bodyStartLine: 28,
          code: ['~~~', 'export const nestedTilde = 4;'].join('\n'),
        },
        {
          chapterSlug: '02-fences',
          rawTitle: 'inline-trailing-fence-chars.ts',
          normalizedPath: 'inline-trailing-fence-chars.ts',
          bodyStartLine: 33,
          code: ['const marker = "```";', 'const tail = ```'].join('\n'),
        },
        {
          chapterSlug: '02-fences',
          rawTitle: 'empty.ts',
          normalizedPath: 'empty.ts',
          bodyStartLine: 38,
          code: '',
        },
      ],
      issues: [
        {
          kind: 'unclosed-fence',
          chapterSlug: '02-fences',
          fenceLine: 40,
        },
      ],
    });
  });

  it.each([
    {
      label: 'non-TS bash fence',
      source: ['# Heading', '```bash', 'echo hi'].join('\n'),
      fenceLine: 2,
    },
    {
      label: 'untitled tilde fence',
      source: ['line 1', 'line 2', '~~~', 'plain text'].join('\n'),
      fenceLine: 3,
    },
  ])(
    'reports unclosed-fence at the exact fenceLine when a $label reaches EOF',
    ({ source, fenceLine }) => {
      expect(extractChapterTsSnippets('02-unclosed', source)).toEqual({
        snippets: [],
        issues: [
          {
            kind: 'unclosed-fence',
            chapterSlug: '02-unclosed',
            fenceLine,
          },
        ],
      });
    },
  );

  it('ignores MDX comments outside code fences while keeping comment-like syntax inside fences and exact line numbers', () => {
    const source = [
      '{/* ```ts title="single-line-comment.ts" */}',
      '{/*{/**/}',
      '{/*',
      'comment line before fenced block',
      '```ts title="multiline-comment.ts"',
      'const bad: number = "ignored";',
      '```',
      '*/} {/* reopened-on-same-line',
      '```ts title="reopened-comment.ts"',
      'const alsoIgnored = 1;',
      '```',
      '*/}{/* adjacent-reopen',
      '```ts title="adjacent-reopen.ts"',
      'const alsoIgnored2 = 2;',
      '```',
      '*/}',
      '{/*}',
      '```ts title="overlap-does-not-close.ts"',
      'const stillCommented = 3;',
      '```',
      '*/}',
      '```ts title="literal-comment-inside.ts"',
      "const open = '{/* not an mdx comment';",
      '```',
      '',
      '```ts title="after-literal.ts"',
      'export const lineCheck = 42;',
      '```',
      '',
      '{/* unclosed-comment',
      '```ts title="swallowed-by-unclosed.ts"',
      'export const never = 0;',
      '```',
    ].join('\n');

    expect(extractChapterTsSnippets('03-comments', source)).toEqual({
      snippets: [
        {
          chapterSlug: '03-comments',
          rawTitle: 'literal-comment-inside.ts',
          normalizedPath: 'literal-comment-inside.ts',
          bodyStartLine: 23,
          code: "const open = '{/* not an mdx comment';",
        },
        {
          chapterSlug: '03-comments',
          rawTitle: 'after-literal.ts',
          normalizedPath: 'after-literal.ts',
          bodyStartLine: 27,
          code: 'export const lineCheck = 42;',
        },
      ],
      issues: [
        {
          kind: 'unclosed-comment',
          chapterSlug: '03-comments',
          commentLine: 30,
        },
      ],
    });
  });

  it('skips inline code spans containing {/* while still opening real comments after valid spans or unclosed backticks', () => {
    const cleanSource = [
      '`{/*` at line start',
      'Inline `{/*` comment marker',
      '``{/*`` double backticks',
      '`` `{/*` `` double backticks wrapping single backticks',
      '`{/*` `{/*` adjacent inline spans',
      '`a` text `{/*` earlier span before comment marker span',
      '`` `{/*` unclosed double backtick followed by single-tick span',
      '{/* ` */} backtick inside active comment does not keep comment open',
      '{/* comment with `backtick` stays open across lines',
      '```ts title="hidden-by-comment-with-backtick.ts"',
      'export const hiddenByBacktick = 0;',
      '```',
      '*/}',
      '`{/*` {/* real single-line comment */}',
      '```ts title="still-extracted.ts"',
      'export const kept = 1;',
      '```',
      '`{/*` {/* real multiline comment',
      '```ts title="commented-after-span.ts"',
      'export const hidden = 2;',
      '```',
      '*/}',
      '```ts title="after-real-comment.ts"',
      'export const after = 3;',
      '```',
      '`x` `12345{/*`',
      '``{/*` ``',
      'x ```{/*```',
    ].join('\n');

    expect(extractChapterTsSnippets('03-inline', cleanSource)).toEqual({
      snippets: [
        {
          chapterSlug: '03-inline',
          rawTitle: 'still-extracted.ts',
          normalizedPath: 'still-extracted.ts',
          bodyStartLine: 16,
          code: 'export const kept = 1;',
        },
        {
          chapterSlug: '03-inline',
          rawTitle: 'after-real-comment.ts',
          normalizedPath: 'after-real-comment.ts',
          bodyStartLine: 24,
          code: 'export const after = 3;',
        },
      ],
      issues: [],
    });

    const unclosedSingleTick = [
      'text `{/* unclosed single backtick leaves comment open',
      '```ts title="swallowed-single.ts"',
      'export const never = 1;',
      '```',
    ].join('\n');

    expect(
      extractChapterTsSnippets('03-unclosed-tick', unclosedSingleTick),
    ).toEqual({
      snippets: [],
      issues: [
        {
          kind: 'unclosed-comment',
          chapterSlug: '03-unclosed-tick',
          commentLine: 1,
        },
      ],
    });

    const unclosedDoubleTick = [
      'intro line',
      '``{/*` double backtick cannot match single backtick',
      '```ts title="swallowed-double.ts"',
      'export const never = 2;',
      '```',
    ].join('\n');

    expect(
      extractChapterTsSnippets('03-unclosed-double', unclosedDoubleTick),
    ).toEqual({
      snippets: [],
      issues: [
        {
          kind: 'unclosed-comment',
          chapterSlug: '03-unclosed-double',
          commentLine: 2,
        },
      ],
    });
  });

  it('reports container-fence for titled TS fences inside blockquotes or lists and ignores untitled, non-TS, invalid-info, or commented ones', () => {
    const source = [
      '> ```ts title="foo.ts"',
      '> export const a = 1;',
      '> ```',
      '',
      '> > ~~~mts title="bar.mts"',
      '> > export const b = 2;',
      '> > ~~~',
      '',
      '  >\t>```TypeScript title="baz.ts"',
      '  >\t>```',
      '',
      '> ~~~ts title="tilde-with-backtick.ts" `allowed`',
      '> ~~~',
      '',
      '> ```ts title=""',
      '> ```',
      '',
      '> ```ts',
      '> const untitled = 1;',
      '> ```',
      '',
      '> ```bash title="ignored.ts"',
      '> echo hi',
      '> ```',
      '',
      '> ```ts title="a.ts" `backtick-in-info`',
      '> ```',
      '',
      '> ```ts title=true',
      '> ```',
      '',
      '{/*',
      '> ```ts title="commented-quote.ts"',
      '*/}',
      '',
      'note > ```ts title="inline-gt.ts"',
      'note - ```ts title="inline-dash.ts"',
      '-```ts title="no-space-after-dash.ts"',
      '1.```ts title="no-space-after-num.ts"',
      '',
      '> ````ts title="four-backtick.ts"',
      '> ````',
      '',
      '> ~~~~ts title="four-tilde.ts"',
      '> ~~~~',
      '',
      '- ```ts title="dash-list.ts"',
      '+ ```ts title="plus-list.ts"',
      '*\t```ts title="star-tab-list.ts"',
      '1. ```ts title="ordered-dot.ts"',
      '10) ```ts title="ordered-paren.ts"',
      '> - ```ts title="quote-dash.ts"',
      '  - ```ts title="indented-dash.ts"',
      '-  ```ts title="multi-space-list.ts"',
    ].join('\n');

    expect(extractChapterTsSnippets('03-container', source)).toEqual({
      snippets: [],
      issues: [
        {
          kind: 'container-fence',
          chapterSlug: '03-container',
          fenceLine: 1,
        },
        {
          kind: 'container-fence',
          chapterSlug: '03-container',
          fenceLine: 5,
        },
        {
          kind: 'container-fence',
          chapterSlug: '03-container',
          fenceLine: 9,
        },
        {
          kind: 'container-fence',
          chapterSlug: '03-container',
          fenceLine: 12,
        },
        {
          kind: 'container-fence',
          chapterSlug: '03-container',
          fenceLine: 15,
        },
        {
          kind: 'container-fence',
          chapterSlug: '03-container',
          fenceLine: 41,
        },
        {
          kind: 'container-fence',
          chapterSlug: '03-container',
          fenceLine: 44,
        },
        {
          kind: 'container-fence',
          chapterSlug: '03-container',
          fenceLine: 47,
        },
        {
          kind: 'container-fence',
          chapterSlug: '03-container',
          fenceLine: 48,
        },
        {
          kind: 'container-fence',
          chapterSlug: '03-container',
          fenceLine: 49,
        },
        {
          kind: 'container-fence',
          chapterSlug: '03-container',
          fenceLine: 50,
        },
        {
          kind: 'container-fence',
          chapterSlug: '03-container',
          fenceLine: 51,
        },
        {
          kind: 'container-fence',
          chapterSlug: '03-container',
          fenceLine: 52,
        },
        {
          kind: 'container-fence',
          chapterSlug: '03-container',
          fenceLine: 53,
        },
        {
          kind: 'container-fence',
          chapterSlug: '03-container',
          fenceLine: 54,
        },
      ],
    });
  });

  it('reports nested-titled-fence when an unclosed or parity-flipped fence swallows a titled TS opening fence', () => {
    const source = [
      '```bash',
      'pnpm test',
      '',
      '```ts title="swallowed-plain.ts"',
      'export const a = 1;',
      '```',
      '',
      '```bash',
      '- ```ts title="swallowed-list.ts"',
      '```ts',
      '```bash title="ignored.ts"',
      '```ts title="bad-info.ts" `backtick`',
      '```',
      '',
      '- ```ts title="list-a.ts"',
      '  export const listA = 1;',
      '  ```',
      '',
      '```ts title="after-list.ts"',
      'export const afterList = 2;',
      '```',
    ].join('\n');

    expect(extractChapterTsSnippets('03-nested', source)).toEqual({
      snippets: [],
      issues: [
        {
          kind: 'nested-titled-fence',
          chapterSlug: '03-nested',
          fenceLine: 4,
        },
        {
          kind: 'nested-titled-fence',
          chapterSlug: '03-nested',
          fenceLine: 9,
        },
        {
          kind: 'container-fence',
          chapterSlug: '03-nested',
          fenceLine: 15,
        },
        {
          kind: 'nested-titled-fence',
          chapterSlug: '03-nested',
          fenceLine: 19,
        },
      ],
    });
  });

  it('matches Expressive Code MetaOptions string parsing and ignores untitled or non-TS fences', () => {
    const source = [
      '```bash title="ターミナル"',
      'npx e2e run',
      '```',
      '```tsx title="App.tsx"',
      'export const App = () => null;',
      '```',
      '```',
      'plain block',
      '```',
      '```ts',
      'const excerpt = 1;',
      '```',
      '```ts ins="title=fake.ts" mark=\'title=fake2.ts\' "x title=positional.ts" subtitle="not-title.ts" foo/title="not-delimited.ts"',
      'const stillExcerpt = 2;',
      '```',
      '```ts title title=true title=false title=/a.ts/ title={1-2}',
      'const nonStringTitle = 3;',
      '```',
      '```ts showLineNumbers title = "first.ts" title = second.ts title=true frame=none',
      'export const lastUnquoted = 4;',
      '```',
      '```ts title=first.ts title="second.ts"',
      'export const lastQuoted = 5;',
      '```',
      '```ts title="a.ts" title=\'b.ts\'',
      'export const lastSingleQuoted = 6;',
      '```',
      '```ts title="quote\\"mid\\"name.ts"',
      'export const escapedDoubleQuote = 7;',
      '```',
      "```ts title='quote\\'mid\\'name.ts'",
      'export const escapedSingleQuote = 8;',
      '```',
    ].join('\n');

    expect(extractChapterTsSnippets('04-meta', source)).toEqual({
      snippets: [
        {
          chapterSlug: '04-meta',
          rawTitle: 'second.ts',
          normalizedPath: 'second.ts',
          bodyStartLine: 20,
          code: 'export const lastUnquoted = 4;',
        },
        {
          chapterSlug: '04-meta',
          rawTitle: 'second.ts',
          normalizedPath: 'second.ts',
          bodyStartLine: 23,
          code: 'export const lastQuoted = 5;',
        },
        {
          chapterSlug: '04-meta',
          rawTitle: 'b.ts',
          normalizedPath: 'b.ts',
          bodyStartLine: 26,
          code: 'export const lastSingleQuoted = 6;',
        },
        {
          chapterSlug: '04-meta',
          rawTitle: 'quote"mid"name.ts',
          normalizedPath: 'quote"mid"name.ts',
          bodyStartLine: 29,
          code: 'export const escapedDoubleQuote = 7;',
        },
        {
          chapterSlug: '04-meta',
          rawTitle: "quote'mid'name.ts",
          normalizedPath: "quote'mid'name.ts",
          bodyStartLine: 32,
          code: 'export const escapedSingleQuote = 8;',
        },
      ],
      issues: [],
    });
  });

  it.each([
    { label: 'empty title', meta: 'title=""', expectedRaw: '' },
    { label: 'whitespace-only title', meta: 'title="   "', expectedRaw: '   ' },
    {
      label: 'leading whitespace',
      meta: 'title=" a.ts"',
      expectedRaw: ' a.ts',
    },
    {
      label: 'trailing whitespace',
      meta: 'title="a.ts "',
      expectedRaw: 'a.ts ',
    },
    {
      label: 'segment with surrounding whitespace',
      meta: 'title="tests/ .ts"',
      expectedRaw: 'tests/ .ts',
    },
    {
      label: 'escaped backslash in quoted title',
      meta: 'title="tests\\\\a.ts"',
      expectedRaw: 'tests\\a.ts',
    },
    {
      label: 'backslash in unquoted title',
      meta: 'title=tests\\a.ts',
      expectedRaw: 'tests\\a.ts',
    },
    {
      label: 'leading slash',
      meta: 'title="/tests/a.ts"',
      expectedRaw: '/tests/a.ts',
    },
    {
      label: 'trailing slash',
      meta: 'title="tests/a.ts/"',
      expectedRaw: 'tests/a.ts/',
    },
    {
      label: 'empty segment',
      meta: 'title="tests//a.ts"',
      expectedRaw: 'tests//a.ts',
    },
    {
      label: 'dot segment at start',
      meta: 'title="./a.ts"',
      expectedRaw: './a.ts',
    },
    {
      label: 'dot segment inside path',
      meta: 'title="tests/./a.ts"',
      expectedRaw: 'tests/./a.ts',
    },
    {
      label: 'parent segment at start',
      meta: 'title="../a.ts"',
      expectedRaw: '../a.ts',
    },
    {
      label: 'parent segment inside path',
      meta: 'title="tests/../a.ts"',
      expectedRaw: 'tests/../a.ts',
    },
    {
      label: 'non-ts extension (.js)',
      meta: 'title="tests/a.js"',
      expectedRaw: 'tests/a.js',
    },
    {
      label: 'non-ts extension (.tsx)',
      meta: 'title="tests/a.tsx"',
      expectedRaw: 'tests/a.tsx',
    },
    {
      label: 'uppercase extension (.TS)',
      meta: 'title="tests/a.TS"',
      expectedRaw: 'tests/a.TS',
    },
    {
      label: 'non-path Japanese label',
      meta: 'title="例: 書き換え前"',
      expectedRaw: '例: 書き換え前',
    },
    {
      label: 'quoted title with trailing non-whitespace characters',
      meta: 'title="joined.ts"extra',
      expectedRaw: '"joined.ts"extra',
    },
    { label: 'bare .ts', meta: 'title=".ts"', expectedRaw: '.ts' },
    { label: 'bare .mts', meta: 'title=".mts"', expectedRaw: '.mts' },
    {
      label: 'bare .ts under directory',
      meta: 'title="tests/.ts"',
      expectedRaw: 'tests/.ts',
    },
    {
      label: 'bare .mts under prefix',
      meta: 'title="my-e2e-hands-on/.mts"',
      expectedRaw: 'my-e2e-hands-on/.mts',
    },
  ])('reports invalid-title issue for $label', ({ meta, expectedRaw }) => {
    const source = ['', `\`\`\`ts ${meta}`, 'const x = 1;', '```'].join('\n');

    expect(extractChapterTsSnippets('05-invalid', source)).toEqual({
      snippets: [],
      issues: [
        {
          kind: 'invalid-title',
          chapterSlug: '05-invalid',
          rawTitle: expectedRaw,
          fenceLine: 2,
        },
      ],
    });
  });

  it('reports comment-titled-fence for bare TS/MTS filename comments in the first 4 body lines of untitled TS fences', () => {
    const source = [
      '```ts',
      '// tests/line1.ts',
      'export const a = 1;',
      '```',
      '',
      '```TypeScript',
      '/* scripts/block.mts */',
      'export const b = 2;',
      '```',
      '',
      '~~~MTS',
      '  //\ttests/spaced.ts\t ',
      '~~~',
      '',
      '```TS ins={1}',
      '\t/*\tscripts/meta.mts\t*/  ',
      'export const d = 4;',
      '```',
      '',
      '```ts title=true',
      '/*compact.ts*/',
      '```',
      '',
      '```ts',
      '// e2e.config.ts（抜粋）',
      'const first = 1;',
      '',
      '// tests/fourth-line.ts',
      '// tests/fifth-line-ignored.ts',
      '```',
      '',
      '```ts',
      '// tests/first-hit.ts',
      '// tests/second-hit.ts',
      '```',
      '',
      '```ts',
      '// my-e2e-hands-on/e2e.config.ts',
      '```',
      '',
      '```ts',
      '//nospace.ts',
      '```',
    ].join('\n');

    expect(extractChapterTsSnippets('06-comment-title', source)).toEqual({
      snippets: [],
      issues: [
        {
          kind: 'comment-titled-fence',
          chapterSlug: '06-comment-title',
          commentPath: 'tests/line1.ts',
          fenceLine: 1,
          commentLine: 2,
        },
        {
          kind: 'comment-titled-fence',
          chapterSlug: '06-comment-title',
          commentPath: 'scripts/block.mts',
          fenceLine: 6,
          commentLine: 7,
        },
        {
          kind: 'comment-titled-fence',
          chapterSlug: '06-comment-title',
          commentPath: 'tests/spaced.ts',
          fenceLine: 11,
          commentLine: 12,
        },
        {
          kind: 'comment-titled-fence',
          chapterSlug: '06-comment-title',
          commentPath: 'scripts/meta.mts',
          fenceLine: 15,
          commentLine: 16,
        },
        {
          kind: 'comment-titled-fence',
          chapterSlug: '06-comment-title',
          commentPath: 'compact.ts',
          fenceLine: 20,
          commentLine: 21,
        },
        {
          kind: 'comment-titled-fence',
          chapterSlug: '06-comment-title',
          commentPath: 'tests/fourth-line.ts',
          fenceLine: 24,
          commentLine: 28,
        },
        {
          kind: 'comment-titled-fence',
          chapterSlug: '06-comment-title',
          commentPath: 'tests/first-hit.ts',
          fenceLine: 32,
          commentLine: 33,
        },
        {
          kind: 'comment-titled-fence',
          chapterSlug: '06-comment-title',
          commentPath: 'my-e2e-hands-on/e2e.config.ts',
          fenceLine: 37,
          commentLine: 38,
        },
        {
          kind: 'comment-titled-fence',
          chapterSlug: '06-comment-title',
          commentPath: 'nospace.ts',
          fenceLine: 41,
          commentLine: 42,
        },
      ],
    });
  });

  it('ignores excerpt notes, invalid paths, lines beyond line 4, non-TS fences, and titled fences for comment-titled-fence', () => {
    const source = [
      '```ts',
      '// e2e.config.ts（抜粋）',
      'const a = 1;',
      '```',
      '',
      '```ts',
      '// tests/a.ts に足す',
      'const b = 2;',
      '```',
      '',
      '```ts',
      '// See tests/a.ts',
      '/* a.ts（抜粋） */',
      '/* a.ts */ const inlineAfter = 1;',
      'const inlineBefore = 1; // a.ts',
      '```',
      '',
      '```ts',
      '// .ts',
      '/* .mts */',
      '// ../a.ts',
      '// https://example.com/a.ts',
      '```',
      '',
      '```ts',
      '// foo.js',
      '//',
      '/* */',
      '```',
      '',
      '```ts',
      'const line1 = 1;',
      'const line2 = 2;',
      'const line3 = 3;',
      'const line4 = 4;',
      '// tests/fifth-line.ts',
      '```',
      '',
      '```js',
      '// scripts/run.ts',
      '```',
      '',
      '```bash',
      '// tests/ignored.ts',
      '```',
      '',
      '```',
      '// tests/plain.ts',
      '```',
      '',
      '```ts title="tests/explicit.ts"',
      '// tests/explicit.ts',
      'export const explicit = 1;',
      '```',
    ].join('\n');

    expect(extractChapterTsSnippets('06-comment-ignored', source)).toEqual({
      snippets: [
        {
          chapterSlug: '06-comment-ignored',
          rawTitle: 'tests/explicit.ts',
          normalizedPath: 'tests/explicit.ts',
          bodyStartLine: 52,
          code: ['// tests/explicit.ts', 'export const explicit = 1;'].join(
            '\n',
          ),
        },
      ],
      issues: [],
    });

    const invalidTitledSource = [
      '```ts title=""',
      '// tests/still-invalid-title.ts',
      '```',
    ].join('\n');

    expect(
      extractChapterTsSnippets(
        '06-invalid-title-priority',
        invalidTitledSource,
      ),
    ).toEqual({
      snippets: [],
      issues: [
        {
          kind: 'invalid-title',
          chapterSlug: '06-invalid-title-priority',
          rawTitle: '',
          fenceLine: 1,
        },
      ],
    });
  });
});

describe('planVirtualWorkspace', () => {
  it('plans virtual paths, directories, default .ts shim, setupConfigPath, and cross-chapter isolation', () => {
    const setupConfig: ChapterTsSnippet = {
      chapterSlug: 'setup',
      rawTitle: 'my-e2e-hands-on/e2e.config.ts',
      normalizedPath: 'e2e.config.ts',
      bodyStartLine: 45,
      code: 'export default {};',
    };
    const setupSmoke: ChapterTsSnippet = {
      chapterSlug: 'setup',
      rawTitle: 'my-e2e-hands-on/tests/smoke.e2e.ts',
      normalizedPath: 'tests/smoke.e2e.ts',
      bodyStartLine: 93,
      code: 'export const smoke = true;',
    };
    const otherConfig: ChapterTsSnippet = {
      chapterSlug: '12-ci',
      rawTitle: 'e2e.config.ts',
      normalizedPath: 'e2e.config.ts',
      bodyStartLine: 10,
      code: 'export default { other: true };',
    };

    const plan = planVirtualWorkspace([setupConfig, setupSmoke, otherConfig], {
      virtualRoot: '/repo/__virtual__/',
      shimCode: 'declare module "@ai-sdk/google" {}',
    });

    expect(plan.issues).toEqual([]);
    expect(plan.setupConfigPath).toBe('/repo/__virtual__/setup/e2e.config.ts');
    expect(plan.rootNames).toEqual([
      '/repo/__virtual__/__shims__.ts',
      '/repo/__virtual__/setup/e2e.config.ts',
      '/repo/__virtual__/setup/tests/smoke.e2e.ts',
      '/repo/__virtual__/12-ci/e2e.config.ts',
    ]);
    expect(plan.files.get('/repo/__virtual__/__shims__.ts')).toEqual({
      kind: 'shim',
      code: 'declare module "@ai-sdk/google" {}',
    });
    expect(plan.files.get('/repo/__virtual__/setup/e2e.config.ts')).toEqual({
      kind: 'snippet',
      snippet: setupConfig,
    });
    expect(plan.files.get('/repo/__virtual__/12-ci/e2e.config.ts')).toEqual({
      kind: 'snippet',
      snippet: otherConfig,
    });
    expect([...plan.directories].sort()).toEqual([
      '/repo/__virtual__',
      '/repo/__virtual__/12-ci',
      '/repo/__virtual__/setup',
      '/repo/__virtual__/setup/tests',
    ]);
  });

  it('always places the shim at __shims__.ts and leaves setupConfigPath undefined when setup/e2e.config.ts is absent', () => {
    const nonSetupConfig: ChapterTsSnippet = {
      chapterSlug: '01-setup',
      rawTitle: 'e2e.config.ts',
      normalizedPath: 'e2e.config.ts',
      bodyStartLine: 5,
      code: 'export default {};',
    };
    const setupOtherFile: ChapterTsSnippet = {
      chapterSlug: 'setup',
      rawTitle: 'tests/smoke.e2e.ts',
      normalizedPath: 'tests/smoke.e2e.ts',
      bodyStartLine: 15,
      code: 'export const x = 1;',
    };

    const plan = planVirtualWorkspace([nonSetupConfig, setupOtherFile], {
      virtualRoot: '/virtual',
      shimCode: '// shim',
    });

    expect(plan.setupConfigPath).toBeUndefined();
    expect(plan.rootNames).toEqual([
      '/virtual/__shims__.ts',
      '/virtual/01-setup/e2e.config.ts',
      '/virtual/setup/tests/smoke.e2e.ts',
    ]);
    expect([...plan.directories].sort()).toEqual([
      '/virtual',
      '/virtual/01-setup',
      '/virtual/setup',
      '/virtual/setup/tests',
    ]);

    const emptyPlan = planVirtualWorkspace([], {
      virtualRoot: '/empty-virtual',
      shimCode: '// shim',
    });
    expect(emptyPlan.rootNames).toEqual(['/empty-virtual/__shims__.ts']);
    expect([...emptyPlan.directories]).toEqual(['/empty-virtual']);
  });

  it('reports duplicate-file issues within the same chapter without overwriting the first snippet', () => {
    const first: ChapterTsSnippet = {
      chapterSlug: '09-auth',
      rawTitle: 'my-e2e-hands-on/e2e.config.ts',
      normalizedPath: 'e2e.config.ts',
      bodyStartLine: 12,
      code: 'export const version = 1;',
    };
    const duplicate: ChapterTsSnippet = {
      chapterSlug: '09-auth',
      rawTitle: 'e2e.config.ts',
      normalizedPath: 'e2e.config.ts',
      bodyStartLine: 48,
      code: 'export const version = 2;',
    };

    const plan = planVirtualWorkspace([first, duplicate], {
      virtualRoot: '/virtual',
      shimCode: '',
    });

    expect(plan.issues).toEqual([
      {
        kind: 'duplicate-file',
        chapterSlug: '09-auth',
        rawTitle: 'e2e.config.ts',
        normalizedPath: 'e2e.config.ts',
        firstLine: 12,
        duplicateLine: 48,
      },
    ]);
    expect(plan.rootNames).toEqual([
      '/virtual/__shims__.ts',
      '/virtual/09-auth/e2e.config.ts',
    ]);
    expect(plan.files.get('/virtual/09-auth/e2e.config.ts')).toEqual({
      kind: 'snippet',
      snippet: first,
    });
  });
});

describe('resolveSetupConfigFallback', () => {
  const virtualRoot = '/repo/__virtual__';
  const setupConfigPath = '/repo/__virtual__/setup/e2e.config.ts';

  it.each([
    {
      containingFile: '/repo/__virtual__/12-ci/e2e.merge.config.ts',
      specifier: './e2e.config',
    },
    {
      containingFile: '/repo/__virtual__/12-ci/e2e.merge.config.ts',
      specifier: './e2e.config.ts',
    },
    {
      containingFile: '/repo/__virtual__/12-ci/tests/sub/spec.e2e.ts',
      specifier: '../../e2e.config',
    },
    {
      containingFile: '/repo/__virtual__/12-ci/tests/spec.e2e.ts',
      specifier: '../e2e.config.ts',
    },
    {
      containingFile: '/repo/__virtual__/12-ci/e2e.merge.config.ts',
      specifier: './sub/../e2e.config.ts',
    },
    {
      containingFile: '/repo/__virtual__/a/e2e.merge.config.ts',
      specifier: './e2e.config',
    },
  ])(
    'resolves $specifier from $containingFile to setup e2e.config.ts',
    ({ containingFile, specifier }) => {
      expect(
        resolveSetupConfigFallback(
          containingFile,
          specifier,
          `${virtualRoot}/`,
          setupConfigPath,
        ),
      ).toBe(setupConfigPath);
    },
  );

  it.each([
    {
      label: 'setupConfigPath is undefined',
      containingFile: '/repo/__virtual__/12-ci/e2e.merge.config.ts',
      specifier: './e2e.config',
      configPath: undefined,
    },
    {
      label: 'bare specifier',
      containingFile: '/repo/__virtual__/12-ci/e2e.merge.config.ts',
      specifier: 'e2e.config',
      configPath: setupConfigPath,
    },
    {
      label: 'absolute specifier',
      containingFile: '/repo/__virtual__/12-ci/e2e.merge.config.ts',
      specifier: '/e2e.config.ts',
      configPath: setupConfigPath,
    },
    {
      label:
        'containingFile outside virtualRoot traversing into virtual chapter',
      containingFile: '/repo/__outside__/12-ci/e2e.merge.config.ts',
      specifier: '../../__virtual__/12-ci/e2e.config.ts',
      configPath: setupConfigPath,
    },
    {
      label:
        'containingFile directly under virtualRoot referencing matching prefix dir',
      containingFile: '/repo/__virtual__/x.ts',
      specifier: './x.t/e2e.config.ts',
      configPath: setupConfigPath,
    },
    {
      label: 'containingFile sharing only prefix without slash',
      containingFile: '/repo/__virtual__2/12-ci/e2e.merge.config.ts',
      specifier: './e2e.config',
      configPath: setupConfigPath,
    },
    {
      label: 'containingFile directly under virtualRoot (shim)',
      containingFile: '/repo/__virtual__/__shims__.ts',
      specifier: './e2e.config',
      configPath: setupConfigPath,
    },
    {
      label: 'containingFile inside setup chapter',
      containingFile: '/repo/__virtual__/setup/tests/smoke.e2e.ts',
      specifier: '../e2e.config',
      configPath: setupConfigPath,
    },
    {
      label: 'specifier escapes chapter root to virtualRoot',
      containingFile: '/repo/__virtual__/12-ci/e2e.merge.config.ts',
      specifier: '../e2e.config.ts',
      configPath: setupConfigPath,
    },
    {
      label: 'specifier escapes chapter root into setup chapter',
      containingFile: '/repo/__virtual__/12-ci/e2e.merge.config.ts',
      specifier: '../setup/e2e.config.ts',
      configPath: setupConfigPath,
    },
    {
      label: 'target stays in a subdirectory instead of chapter root',
      containingFile: '/repo/__virtual__/12-ci/tests/sub/a.ts',
      specifier: '../e2e.config.ts',
      configPath: setupConfigPath,
    },
    {
      label: 'target is a different config file (.js)',
      containingFile: '/repo/__virtual__/12-ci/e2e.merge.config.ts',
      specifier: './e2e.config.js',
      configPath: setupConfigPath,
    },
    {
      label: 'target is non-existent config extension (.mts)',
      containingFile: '/repo/__virtual__/12-ci/e2e.merge.config.ts',
      specifier: './e2e.config.mts',
      configPath: setupConfigPath,
    },
    {
      label: 'target is an unrelated module',
      containingFile: '/repo/__virtual__/12-ci/e2e.merge.config.ts',
      specifier: './helper.ts',
      configPath: setupConfigPath,
    },
  ])(
    'returns undefined when $label',
    ({ containingFile, specifier, configPath }) => {
      expect(
        resolveSetupConfigFallback(
          containingFile,
          specifier,
          virtualRoot,
          configPath,
        ),
      ).toBeUndefined();
    },
  );
});

describe('formatSnippetDiagnostics', () => {
  it('maps snippet, shim, external, and fileless diagnostics with exact MDX lines and columns', () => {
    const snippet: ChapterTsSnippet = {
      chapterSlug: '16-core-and-multi-session',
      rawTitle: 'my-e2e-hands-on/scripts/core-agent.ts',
      normalizedPath: 'scripts/core-agent.ts',
      bodyStartLine: 402,
      code: 'export const x = 1;',
    };
    const plan = planVirtualWorkspace([snippet], {
      virtualRoot: '/repo/__virtual__',
      shimCode: 'declare module "@ai-sdk/google" {}',
    });

    const formatted = formatSnippetDiagnostics(
      [
        {
          code: 2339,
          message: "Property 'replayed' does not exist.",
          filePath:
            '/repo/__virtual__/16-core-and-multi-session/scripts/core-agent.ts',
          line: 29,
          character: 38,
        },
        {
          code: 2345,
          message: 'Line-only diagnostic.',
          filePath:
            '/repo/__virtual__/16-core-and-multi-session/scripts/core-agent.ts',
          line: 0,
        },
        {
          code: 2307,
          message: 'File-only diagnostic.',
          filePath:
            '/repo/__virtual__/16-core-and-multi-session/scripts/core-agent.ts',
        },
        {
          code: 2305,
          message: "No exported member 'MissingType'.",
          filePath: '/repo/__virtual__/__shims__.ts',
          line: 1,
          character: 16,
        },
        {
          code: 2304,
          message: "Cannot find name 'UnknownGlobal'.",
          filePath: '/repo/node_modules/pkg/index.d.ts',
          line: 4,
          character: 2,
        },
        {
          code: 6053,
          message: 'Global compiler error.',
        },
        {
          code: 6054,
          message: 'Global compiler error with line.',
          line: 0,
          character: 0,
        },
      ],
      plan.files,
    );

    expect(formatted).toStrictEqual([
      {
        code: 'TS2339',
        chapter: '16-core-and-multi-session',
        file: 'my-e2e-hands-on/scripts/core-agent.ts',
        line: 431,
        column: 39,
        message: "Property 'replayed' does not exist.",
        text: "src/content/chapters/16-core-and-multi-session.mdx:431:39 (my-e2e-hands-on/scripts/core-agent.ts) [TS2339]: Property 'replayed' does not exist.",
      },
      {
        code: 'TS2345',
        chapter: '16-core-and-multi-session',
        file: 'my-e2e-hands-on/scripts/core-agent.ts',
        line: 402,
        message: 'Line-only diagnostic.',
        text: 'src/content/chapters/16-core-and-multi-session.mdx:402 (my-e2e-hands-on/scripts/core-agent.ts) [TS2345]: Line-only diagnostic.',
      },
      {
        code: 'TS2307',
        chapter: '16-core-and-multi-session',
        file: 'my-e2e-hands-on/scripts/core-agent.ts',
        message: 'File-only diagnostic.',
        text: 'src/content/chapters/16-core-and-multi-session.mdx (my-e2e-hands-on/scripts/core-agent.ts) [TS2307]: File-only diagnostic.',
      },
      {
        code: 'TS2305',
        chapter: '__shims__',
        file: '__shims__.ts',
        line: 2,
        column: 17,
        message: "No exported member 'MissingType'.",
        text: "__shims__ (__shims__.ts:2:17) [TS2305]: No exported member 'MissingType'.",
      },
      {
        code: 'TS2304',
        chapter: '<external>',
        file: '/repo/node_modules/pkg/index.d.ts',
        line: 5,
        column: 3,
        message: "Cannot find name 'UnknownGlobal'.",
        text: "<external> (/repo/node_modules/pkg/index.d.ts:5:3) [TS2304]: Cannot find name 'UnknownGlobal'.",
      },
      {
        code: 'TS6053',
        chapter: '<global>',
        file: '',
        message: 'Global compiler error.',
        text: '<global> [TS6053]: Global compiler error.',
      },
      {
        code: 'TS6054',
        chapter: '<global>',
        file: '',
        line: 1,
        column: 1,
        message: 'Global compiler error with line.',
        text: '<global> [TS6054]: Global compiler error with line.',
      },
    ]);
  });

  it('uses sourceFilePath in diagnostic text when provided on a snippet', () => {
    const plan = planVirtualWorkspace(
      [
        {
          chapterSlug: 'src/pages/reference.astro',
          sourceFilePath: 'src/pages/reference.astro',
          rawTitle: 'tests/broken.ts',
          normalizedPath: 'tests/broken.ts',
          bodyStartLine: 10,
          code: 'const x: number = "bad";',
        },
      ],
      { virtualRoot: '/repo/__virtual__', shimCode: '' },
    );

    const formatted = formatSnippetDiagnostics(
      [
        {
          code: 2322,
          message: "Type 'string' is not assignable to type 'number'.",
          filePath:
            '/repo/__virtual__/src/pages/reference.astro/tests/broken.ts',
          line: 0,
          character: 6,
        },
      ],
      plan.files,
    );

    expect(formatted).toStrictEqual([
      {
        code: 'TS2322',
        chapter: 'src/pages/reference.astro',
        file: 'tests/broken.ts',
        line: 10,
        column: 7,
        message: "Type 'string' is not assignable to type 'number'.",
        text: "src/pages/reference.astro:10:7 (tests/broken.ts) [TS2322]: Type 'string' is not assignable to type 'number'.",
      },
    ]);
  });
});
