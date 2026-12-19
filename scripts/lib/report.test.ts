import { describe, expect, it } from 'vitest';
import type { DocsFiles } from './docs-tree.mjs';
import type { Release } from './releases.mjs';
import { buildReport } from './report.mjs';

const LOCK = {
  $comment: 'lock for tests',
  e2e: 'e2e@0.25.0',
  '@e2e-dev/web': '@e2e-dev/web@0.17.0',
};

const DOCS_MAP = {
  chapters: {
    setup: ['docs/quickstart.mdx'],
    '03-expect': ['docs/reference/expect.mdx'],
    '14-mcp': ['docs/mcp-server.mdx', 'docs/reference/mcp.mdx'],
  },
  pages: { reference: ['docs/reference/expect.mdx'] },
};

const DOCS_TREES: { tag: string; files: DocsFiles }[] = [
  {
    tag: 'e2e@0.25.0',
    files: {
      'docs/docs.json': 'nav-1',
      'docs/quickstart.mdx': 'quickstart-1',
      'docs/mcp-server.mdx': 'mcp-server-1',
      'docs/legacy.mdx': 'legacy-1',
      'docs/examples/skill/e2e.config.ts': 'skill-1',
      'docs/reference/expect.mdx': 'expect-1',
      'docs/snippets/install.jsx': 'install-1',
    },
  },
  {
    tag: 'e2e@0.26.0',
    files: {
      'docs/docs.json': 'nav-2',
      'docs/quickstart.mdx': 'quickstart-1',
      'docs/reference/expect.mdx': 'expect-2',
      'docs/snippets/install.jsx': 'install-2',
      'docs/guides/agentmail.mdx': 'guide-1',
      'docs/electron.mdx': 'electron-1',
      'docs/reference/mcp.mdx': 'mcp-1',
      'docs/examples/electron/e2e.config.ts': 'example-1',
      'docs/snippets/note.mdx': 'note-1',
    },
  },
  {
    tag: 'e2e@0.26.1',
    files: {
      'docs/docs.json': 'nav-2',
      'docs/quickstart.mdx': 'quickstart-2',
      'docs/reference/expect.mdx': 'expect-2',
      'docs/snippets/install.jsx': 'install-2',
      'docs/electron.mdx': 'electron-1',
      'docs/reference/mcp.mdx': 'mcp-1',
      'docs/examples/electron/e2e.config.ts': 'example-1',
      'docs/snippets/note.mdx': 'note-1',
      'docs/integrations/agentmail.mdx': 'agentmail-1',
    },
  },
];

function release(
  name: string,
  tag: string,
  publishedAt: string,
  notes: string,
): Release {
  return {
    package: name,
    tag,
    publishedAt,
    url: `https://example.test/releases/${tag}`,
    notes,
  };
}

const RELEASES = [
  release('e2e', 'e2e@0.26.0', '2026-11-30T16:48:09Z', 'e2e 0.26.0 のノート\n'),
  release('e2e', 'e2e@0.26.1', '2026-12-02T13:37:03Z', '  \n'),
  release(
    '@e2e-dev/web',
    '@e2e-dev/web@0.17.1',
    '2026-11-29T10:00:00Z',
    'web 0.17.1 のノート',
  ),
];

const EXPECTED_MARKDOWN = `# 新しいリリース

前提: \`e2e@0.25.0\`, \`@e2e-dev/web@0.17.0\`

> [!WARNING]
> 削除されたページ（\`e2e@0.25.0\` → \`e2e@0.26.1\`）
>
> - \`docs/mcp-server.mdx\`: 14-mcp
> - \`docs/legacy.mdx\`: （対応表に無し）

> [!WARNING]
> 対応表（tracking/docs-map.json）にない新規ページ（\`e2e@0.25.0\` → \`e2e@0.26.1\`）
>
> - \`docs/electron.mdx\`
> - \`docs/integrations/agentmail.mdx\`

---

## e2e@0.26.0（2026-11-30）

https://example.test/releases/e2e@0.26.0

### リリースノート

e2e 0.26.0 のノート

### docs の差分（\`e2e@0.25.0\` → \`e2e@0.26.0\`）

https://github.com/e2e-inc/e2e/compare/e2e@0.25.0...e2e@0.26.0

| 変更 | ファイル | 影響する章・ページ |
| --- | --- | --- |
| 削除 | \`docs/mcp-server.mdx\` | 14-mcp |
| 削除 | \`docs/legacy.mdx\` | （対応表に無し） |
| 削除 | \`docs/examples/skill/e2e.config.ts\` | （対応表に無し） |
| 追加 | \`docs/guides/agentmail.mdx\` | （対応表に無し） |
| 追加 | \`docs/electron.mdx\` | （対応表に無し） |
| 追加 | \`docs/reference/mcp.mdx\` | 14-mcp |
| 追加 | \`docs/examples/electron/e2e.config.ts\` | （対応表に無し） |
| 追加 | \`docs/snippets/note.mdx\` | （対応表に無し） |
| 変更 | \`docs/docs.json\` | （対応表に無し） |
| 変更 | \`docs/reference/expect.mdx\` | 03-expect, /reference/ |
| 変更 | \`docs/snippets/install.jsx\` | （対応表に無し） |

---

## e2e@0.26.1（2026-12-02）

https://example.test/releases/e2e@0.26.1

### リリースノート

（本文なし）

### docs の差分（\`e2e@0.26.0\` → \`e2e@0.26.1\`）

https://github.com/e2e-inc/e2e/compare/e2e@0.26.0...e2e@0.26.1

| 変更 | ファイル | 影響する章・ページ |
| --- | --- | --- |
| 削除 | \`docs/guides/agentmail.mdx\` | （対応表に無し） |
| 追加 | \`docs/integrations/agentmail.mdx\` | （対応表に無し） |
| 変更 | \`docs/quickstart.mdx\` | setup |

---

## @e2e-dev/web@0.17.1（2026-11-29）

https://example.test/releases/@e2e-dev/web@0.17.1

### リリースノート

web 0.17.1 のノート`;

const NOTES_OMITTED =
  '（文字数の上限を超えるため省略。全文は上のリンクを参照）';
const tableOmitted = (from: string, to: string) =>
  `（文字数の上限を超えるため表を省略。全件は README の手順で \`${from}\` と \`${to}\` を比べて確認）`;

function build(releases: Release[], maxChars?: number) {
  return buildReport({
    lock: LOCK,
    releases,
    docsTrees: DOCS_TREES,
    docsMap: DOCS_MAP,
    maxChars,
  });
}

describe('buildReport', () => {
  it('reports NO_NEW_RELEASES with no tags when nothing is newer than the lock', () => {
    expect(
      buildReport({
        lock: LOCK,
        releases: [],
        docsTrees: [],
        docsMap: DOCS_MAP,
      }),
    ).toEqual({ tags: [], title: '', markdown: 'NO_NEW_RELEASES' });
  });

  it('lists every target tag, the page warnings, the release notes and each docs step', () => {
    expect(build(RELEASES)).toEqual({
      tags: ['e2e@0.26.0', 'e2e@0.26.1', '@e2e-dev/web@0.17.1'],
      title: 'e2e リリース追従: e2e@0.26.1 / @e2e-dev/web@0.17.1',
      markdown: EXPECTED_MARKDOWN,
    });
  });

  it('reports releases of other packages without docs steps or page warnings', () => {
    const markdown = buildReport({
      lock: LOCK,
      releases: [
        release(
          '@e2e-dev/web',
          '@e2e-dev/web@0.17.2',
          '2026-12-02T13:37:08Z',
          'web fix',
        ),
      ],
      docsTrees: [],
      docsMap: DOCS_MAP,
    }).markdown;

    expect(markdown).toBe(`# 新しいリリース

前提: \`e2e@0.25.0\`, \`@e2e-dev/web@0.17.0\`

---

## @e2e-dev/web@0.17.2（2026-12-02）

https://example.test/releases/@e2e-dev/web@0.17.2

### リリースノート

web fix`);
  });

  it('says so when a docs step changes no tracked file', () => {
    const markdown = buildReport({
      lock: LOCK,
      releases: [release('e2e', 'e2e@0.25.1', '2026-11-26T00:00:00Z', 'fix')],
      docsTrees: [
        { tag: 'e2e@0.25.0', files: { 'docs/quickstart.mdx': 'same' } },
        { tag: 'e2e@0.25.1', files: { 'docs/quickstart.mdx': 'same' } },
      ],
      docsMap: DOCS_MAP,
    }).markdown;

    expect(markdown).toBe(`# 新しいリリース

前提: \`e2e@0.25.0\`, \`@e2e-dev/web@0.17.0\`

---

## e2e@0.25.1（2026-11-26）

https://example.test/releases/e2e@0.25.1

### リリースノート

fix

### docs の差分（\`e2e@0.25.0\` → \`e2e@0.25.1\`）

https://github.com/e2e-inc/e2e/compare/e2e@0.25.0...e2e@0.25.1

英語原本の docs に変更はありません。`);
  });

  describe('with a character limit', () => {
    const longNotes = (tag: string) =>
      `${tag} の変更点\n\n${'- 長い説明の行\n'.repeat(40)}`;
    const releases = RELEASES.map((entry) => ({
      ...entry,
      notes: longNotes(entry.tag),
    }));
    const oldestFirst = ['@e2e-dev/web@0.17.1', 'e2e@0.26.0', 'e2e@0.26.1'];
    const full = build(releases).markdown;
    const minimal = build(releases, 1).markdown;

    function sectionOf(markdown: string, tag: string) {
      const section = markdown
        .split('\n\n---\n\n')
        .find((part) => part.startsWith(`## ${tag}（`));
      if (!section) throw new Error(`no section for ${tag}`);
      return section;
    }

    function omissions(markdown: string) {
      return {
        notes: oldestFirst.map((tag) =>
          sectionOf(markdown, tag).includes(NOTES_OMITTED),
        ),
        tables: [
          ['e2e@0.25.0', 'e2e@0.26.0'],
          ['e2e@0.26.0', 'e2e@0.26.1'],
        ].map(([from, to]) =>
          sectionOf(markdown, to).includes(tableOmitted(from, to)),
        ),
      };
    }

    it('keeps the report whole when it fits exactly', () => {
      expect(build(releases, full.length).markdown).toBe(full);
      expect(omissions(full)).toEqual({
        notes: [false, false, false],
        tables: [false, false],
      });
    });

    it('omits the notes of the oldest release first, even when it is listed last', () => {
      const markdown = build(releases, full.length - 1).markdown;

      expect(omissions(markdown)).toEqual({
        notes: [true, false, false],
        tables: [false, false],
      });
      expect(markdown.length).toBeLessThanOrEqual(full.length - 1);
    });

    it('collapses the docs tables oldest first only after every release note is omitted', () => {
      const seen = new Set<string>();
      for (let limit = minimal.length; limit <= full.length; limit += 1) {
        const markdown = build(releases, limit).markdown;
        const { notes, tables } = omissions(markdown);

        expect(markdown.length).toBeLessThanOrEqual(limit);
        expect(notes).toEqual([...notes].sort().reverse());
        expect(tables).toEqual([...tables].sort().reverse());
        if (tables.includes(true)) expect(notes).toEqual([true, true, true]);
        seen.add(JSON.stringify({ notes, tables }));
      }

      expect(seen).toContain(
        JSON.stringify({ notes: [true, true, true], tables: [true, false] }),
      );
    });

    it('keeps every tag heading, warning and link, and names the tags of each omitted table, when even the shortest form is over the limit', () => {
      const report = build(releases, 1);

      expect(omissions(report.markdown)).toEqual({
        notes: [true, true, true],
        tables: [true, true],
      });
      expect(report.tags).toEqual([
        'e2e@0.26.0',
        'e2e@0.26.1',
        '@e2e-dev/web@0.17.1',
      ]);
      for (const line of [
        '## e2e@0.26.0（2026-11-30）',
        '## e2e@0.26.1（2026-12-02）',
        '## @e2e-dev/web@0.17.1（2026-11-29）',
        'https://example.test/releases/e2e@0.26.0',
        'https://example.test/releases/e2e@0.26.1',
        'https://example.test/releases/@e2e-dev/web@0.17.1',
        'https://github.com/e2e-inc/e2e/compare/e2e@0.25.0...e2e@0.26.0',
        'https://github.com/e2e-inc/e2e/compare/e2e@0.26.0...e2e@0.26.1',
        '（文字数の上限を超えるため表を省略。全件は README の手順で `e2e@0.25.0` と `e2e@0.26.0` を比べて確認）',
        '（文字数の上限を超えるため表を省略。全件は README の手順で `e2e@0.26.0` と `e2e@0.26.1` を比べて確認）',
        '> - `docs/mcp-server.mdx`: 14-mcp',
        '> - `docs/legacy.mdx`: （対応表に無し）',
        '> - `docs/electron.mdx`',
        '> - `docs/integrations/agentmail.mdx`',
      ]) {
        expect(report.markdown.split('\n')).toContain(line);
      }
    });

    it.each([
      ['shorter than', 'fix'],
      ['as long as', 'z'.repeat(NOTES_OMITTED.length)],
    ])(
      'keeps an older note %s its placeholder and omits the newer one',
      (_, olderNotes) => {
        const expected = `# 新しいリリース

前提: \`e2e@0.25.0\`, \`@e2e-dev/web@0.17.0\`

---

## e2e@0.25.1（2026-11-26）

https://example.test/releases/e2e@0.25.1

### リリースノート

${olderNotes}

---

## e2e@0.25.2（2026-11-27）

https://example.test/releases/e2e@0.25.2

### リリースノート

${NOTES_OMITTED}`;

        expect(
          buildReport({
            lock: LOCK,
            releases: [
              release('e2e', 'e2e@0.25.1', '2026-11-26T00:00:00Z', olderNotes),
              release(
                'e2e',
                'e2e@0.25.2',
                '2026-11-27T00:00:00Z',
                'y'.repeat(400),
              ),
            ],
            docsTrees: [],
            docsMap: DOCS_MAP,
            maxChars: expected.length,
          }).markdown,
        ).toBe(expected);
      },
    );

    const manyPages = (prefix: string) =>
      Array.from(
        { length: 500 },
        (_, index) => `docs/${prefix}-${String(index).padStart(3, '0')}.mdx`,
      );
    const filesOf = (paths: string[]) =>
      Object.fromEntries(paths.map((path) => [path, `blob-${path}`]));
    const collapsed = (count: number, from: string, to: string) =>
      `> ${count} 件（文字数の上限を超えるため一覧を省略。全件は README の手順で \`${from}\` と \`${to}\` を比べて確認）
> https://github.com/e2e-inc/e2e/compare/${from}...${to}`;

    it('collapses a page warning to its count, the first and last docs tags, and their compare link after the notes and tables', () => {
      const deleted = manyPages('guides/deleted-guide');
      const report = buildReport({
        lock: LOCK,
        releases: [
          release('e2e', 'e2e@0.26.0', '2026-11-30T16:48:09Z', 'short notes'),
          release('e2e', 'e2e@0.26.1', '2026-12-02T13:37:03Z', 'short notes'),
        ],
        docsTrees: [
          { tag: 'e2e@0.25.0', files: filesOf(deleted) },
          { tag: 'e2e@0.26.0', files: {} },
          { tag: 'e2e@0.26.1', files: {} },
        ],
        docsMap: { chapters: { '03-expect': deleted }, pages: {} },
        maxChars: 20000,
      });

      expect(report.markdown).toBe(`# 新しいリリース

前提: \`e2e@0.25.0\`, \`@e2e-dev/web@0.17.0\`

> [!WARNING]
> 削除されたページ（\`e2e@0.25.0\` → \`e2e@0.26.1\`）
>
${collapsed(500, 'e2e@0.25.0', 'e2e@0.26.1')}

---

## e2e@0.26.0（2026-11-30）

https://example.test/releases/e2e@0.26.0

### リリースノート

short notes

### docs の差分（\`e2e@0.25.0\` → \`e2e@0.26.0\`）

https://github.com/e2e-inc/e2e/compare/e2e@0.25.0...e2e@0.26.0

${tableOmitted('e2e@0.25.0', 'e2e@0.26.0')}

---

## e2e@0.26.1（2026-12-02）

https://example.test/releases/e2e@0.26.1

### リリースノート

short notes

### docs の差分（\`e2e@0.26.0\` → \`e2e@0.26.1\`）

https://github.com/e2e-inc/e2e/compare/e2e@0.26.0...e2e@0.26.1

英語原本の docs に変更はありません。`);
      expect(report.tags).toEqual(['e2e@0.26.0', 'e2e@0.26.1']);
    });

    it('keeps a page warning listed when collapsing it would not shorten the report', () => {
      const added = manyPages('integrations/new-integration');
      const report = buildReport({
        lock: LOCK,
        releases: [
          release('e2e', 'e2e@0.26.0', '2026-11-30T16:48:09Z', 'short notes'),
        ],
        docsTrees: [
          { tag: 'e2e@0.25.0', files: { 'docs/legacy.mdx': 'legacy-1' } },
          { tag: 'e2e@0.26.0', files: filesOf(added) },
        ],
        docsMap: DOCS_MAP,
        maxChars: 1000,
      });

      expect(report.markdown.split('\n\n---\n\n')[0]).toBe(`# 新しいリリース

前提: \`e2e@0.25.0\`, \`@e2e-dev/web@0.17.0\`

> [!WARNING]
> 削除されたページ（\`e2e@0.25.0\` → \`e2e@0.26.0\`）
>
> - \`docs/legacy.mdx\`: （対応表に無し）

> [!WARNING]
> 対応表（tracking/docs-map.json）にない新規ページ（\`e2e@0.25.0\` → \`e2e@0.26.0\`）
>
${collapsed(500, 'e2e@0.25.0', 'e2e@0.26.0')}`);
      expect(report.markdown.length).toBeLessThanOrEqual(1000);
    });
  });
});
