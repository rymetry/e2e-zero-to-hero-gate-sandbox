import { describe, expect, it } from 'vitest';
import {
  anchorsOf,
  docsFileOf,
  errorCodesInTables,
  importedFiles,
  officialDocsUrls,
  referenceDocsUrls,
  unresolvedDocsUrls,
} from './official-docs';

describe('errorCodesInTables', () => {
  const mdx = [
    'Text that mentions `OUTSIDE_TABLE` is not a row.',
    '',
    '| Code | When it happens | Class |',
    '| --- | --- | --- |',
    '| `ALPHA_FAILED` | Mentions `IN_SECOND_CELL` | test |',
    '  | `BETA_2_FAILED` | Something | configuration |  ',
    '',
    '| Field | Description |',
    '| --- | --- |',
    '| `NOT_A_CODE_TABLE` | A table under another header |',
    '| `code` | Lowercase |',
    '',
    '|  Code  | Usual cause |',
    '| --- | --- |',
    '| `GAMMA_FAILED`, `ALPHA_FAILED` | Both codes in one cell |',
  ].join('\n');

  it('lists the first-cell codes of every Code table once, in order of appearance', () => {
    expect(errorCodesInTables(mdx)).toEqual([
      'ALPHA_FAILED',
      'BETA_2_FAILED',
      'GAMMA_FAILED',
    ]);
  });

  it('ignores a table whose first header is not Code, even right after a Code table', () => {
    const afterCodeTable = [
      '| Code | When it happens |',
      '| --- | --- |',
      '| `ALPHA_FAILED` | Something |',
      'A paragraph that ends with a pipe `PROSE_CODE` |',
      '| Variable | Meaning |',
      '| --- | --- |',
      '| `E2E_VARIABLE` | Not an error code |',
    ].join('\n');

    expect(errorCodesInTables(afterCodeTable)).toEqual(['ALPHA_FAILED']);
  });

  it('returns no codes when there is no Code table', () => {
    expect(errorCodesInTables('| Class | Exit code |\n| --- | --- |')).toEqual(
      [],
    );
  });
});

describe('officialDocsUrls', () => {
  it('lists each official docs URL once, in order of appearance, without the text around it', () => {
    const source = [
      '- [CLI](https://e2e.com/docs/reference/cli#e2e-cache): 説明。',
      '<a href="https://e2e.com/docs">公式ドキュメント</a>',
      '[MCP](https://e2e.com/docs/reference/mcp#test_lines) と https://e2e.com/docs/ci/github-actions。',
      '[CLI](https://e2e.com/docs/reference/cli) は同じページでもアンカーが無い別の URL。',
      '[同じ URL](https://e2e.com/docs/reference/cli#e2e-cache)',
      '[トップ](https://e2e.com) と [TypeScript](https://www.typescriptlang.org/docs/handbook)',
    ].join('\n');

    expect(officialDocsUrls(source)).toEqual([
      'https://e2e.com/docs/reference/cli#e2e-cache',
      'https://e2e.com/docs',
      'https://e2e.com/docs/reference/mcp#test_lines',
      'https://e2e.com/docs/ci/github-actions',
      'https://e2e.com/docs/reference/cli',
    ]);
  });

  it('takes each URL up to the markup around it, with its query and file suffix', () => {
    const source = [
      '[CLI](https://e2e.com/docs/reference/cli?lang=en#does-not-exist)',
      "href: 'https://e2e.com/docs/explore.bak',",
      '<a href="https://e2e.com/docs/web#viewports">Web</a>',
      '<https://e2e.com/docs/ci>',
      'https://e2e.com/docs/cache と `https://e2e.com/docs/tools`',
    ].join('\n');

    expect(officialDocsUrls(source)).toEqual([
      'https://e2e.com/docs/reference/cli?lang=en#does-not-exist',
      'https://e2e.com/docs/explore.bak',
      'https://e2e.com/docs/web#viewports',
      'https://e2e.com/docs/ci',
      'https://e2e.com/docs/cache',
      'https://e2e.com/docs/tools',
    ]);
  });

  it('keeps the parentheses and apostrophes inside a URL, up to the quote, angle bracket or unmatched parenthesis that closes it', () => {
    const source = [
      '[探索](https://e2e.com/docs/explore?q=run(test)#does-not-exist)',
      '[入れ子](https://e2e.com/docs/explore?q=f((a))#nested)',
      "[探索](https://e2e.com/docs/explore?q=it's#does-not-exist)",
      '(see https://e2e.com/docs/cache)',
      "link('https://e2e.com/docs/ci')",
      '<a href="https://e2e.com/docs/explore?q=run)#in-quotes">探索</a>',
      '[探索](<https://e2e.com/docs/explore?q=run)#in-angle-brackets>)',
    ].join('\n');

    expect(officialDocsUrls(source)).toEqual([
      'https://e2e.com/docs/explore?q=run(test)#does-not-exist',
      'https://e2e.com/docs/explore?q=f((a))#nested',
      "https://e2e.com/docs/explore?q=it's#does-not-exist",
      'https://e2e.com/docs/cache',
      'https://e2e.com/docs/ci',
      'https://e2e.com/docs/explore?q=run)#in-quotes',
      'https://e2e.com/docs/explore?q=run)#in-angle-brackets',
    ]);
  });

  it('returns no URLs when the text links nowhere in the official docs', () => {
    expect(officialDocsUrls('[トップ](https://e2e.com)')).toEqual([]);
  });
});

describe('referenceDocsUrls', () => {
  it('reads only the reference section, up to the next level-2 heading', () => {
    const chapter = [
      '## 一緒にやってみる',
      '',
      '[本文のリンク](https://e2e.com/docs/quickstart)',
      '## 参考ドキュメント',
      '',
      '- [CLI](https://e2e.com/docs/reference/cli#e2e-cache): 説明。',
      '### 補足',
      '- [Web](https://e2e.com/docs/web)',
      '## 自分でやってみる',
      '[後の節のリンク](https://e2e.com/docs/explore)',
    ].join('\n');

    expect(referenceDocsUrls(chapter)).toEqual([
      'https://e2e.com/docs/reference/cli#e2e-cache',
      'https://e2e.com/docs/web',
    ]);
  });

  it('reads up to the last line when the reference section ends the chapter', () => {
    const chapter = [
      '## 参考ドキュメント',
      '- 補足: https://e2e.com/docs/web',
      '- [CI](https://e2e.com/docs/ci)',
    ].join('\n');

    expect(referenceDocsUrls(chapter)).toEqual([
      'https://e2e.com/docs/web',
      'https://e2e.com/docs/ci',
    ]);
  });

  it.each([
    [
      'trailing spaces',
      '## 参考ドキュメント  \n- [Web](https://e2e.com/docs/web)\n## 次',
    ],
    [
      'CRLF line endings',
      '## 参考ドキュメント\r\n- [Web](https://e2e.com/docs/web)\r\n## 次\r\n- [CI](https://e2e.com/docs/ci)',
    ],
  ])('finds the section heading written with %s', (_, chapter) => {
    expect(referenceDocsUrls(chapter)).toEqual(['https://e2e.com/docs/web']);
  });

  it('returns no URLs for a chapter without the reference section', () => {
    const chapter = [
      '[本文のリンク](https://e2e.com/docs/quickstart)',
      '## 参考ドキュメント（別の節）',
      '[別の節のリンク](https://e2e.com/docs/web)',
    ].join('\n');

    expect(referenceDocsUrls(chapter)).toEqual([]);
  });
});

describe('docsFileOf', () => {
  const docs = new Map([
    ['docs/index.mdx', ''],
    ['docs/reference/cli.mdx', ''],
    ['docs/integrations/index.mdx', ''],
  ]);

  it.each([
    ['https://e2e.com/docs', 'docs/index.mdx'],
    ['https://e2e.com/docs/reference/cli', 'docs/reference/cli.mdx'],
    ['https://e2e.com/docs/reference/cli#e2e-cache', 'docs/reference/cli.mdx'],
    ['https://e2e.com/docs/integrations', 'docs/integrations/index.mdx'],
    [
      'https://e2e.com/docs/reference/cli?lang=en#e2e-cache',
      'docs/reference/cli.mdx',
    ],
  ])('resolves %s to %s', (url, file) => {
    expect(docsFileOf(url, docs)).toBe(file);
  });

  it.each([
    'https://e2e.com/docs/browser',
    'https://e2e.com/docs/reference/cli.bak',
    'https://e2e.com/docsearch',
  ])('returns undefined for %s, which is not bundled', (url) => {
    expect(docsFileOf(url, docs)).toBeUndefined();
  });
});

describe('anchorsOf', () => {
  it('slugs level 1 to 4 headings and collects the ids of HTML elements, outside code blocks', () => {
    const mdx = [
      '# Page title',
      '`e2e run` at the start of a line is inline code, not a code block.',
      'A code block starts with a ``` line.',
      "## Explore a pull request's change",
      '### `agent.act`',
      '#### `--max-sessions`',
      '##### Roles on the web',
      '###### Deeper',
      '#### `e2e cache`',
      '## `name`, `version`',
      '### `test_lines`',
      '### Tools',
      '#### `tools`',
      '## Tools',
      '#no-space',
      '<a id="artifacts" /><a id="console-output" />',
      '<ShowMore id="bug-bash-steps">',
      '<VideoCard',
      '  id="4_9z6QWShLc"',
      '/>',
      '<div data-testid="todo" data-id="row">',
      '<span class="note" id="after-another-attribute">',
      '<a',
      'id="written-over-lines"',
      '/>',
      '````markdown',
      '## Inside a four-backtick block',
      '```ts',
      '<a id="in-nested-code" />',
      '```',
      '## Still inside',
      '````',
      '  ```bash',
      '  <a id="in-indented-code" />',
      '  ```',
      '## After the blocks',
    ].join('\n');

    expect(anchorsOf(mdx)).toEqual([
      'page-title',
      'explore-a-pull-requests-change',
      'agent-act',
      'max-sessions',
      'e2e-cache',
      'name-version',
      'test_lines',
      'tools',
      'tools-2',
      'tools-3',
      'after-the-blocks',
      'artifacts',
      'console-output',
      'after-another-attribute',
      'written-over-lines',
    ]);
  });
});

describe('importedFiles', () => {
  it('resolves the relative imports of a page at the docs root to paths under docs/, in order', () => {
    const mdx = [
      '---',
      'title: Quickstart',
      '---',
      '',
      "import { ModelProvider } from './snippets/model-provider.jsx';",
      "import { Video } from './snippets/video.jsx';",
      '',
      '## Install',
    ].join('\n');

    expect(importedFiles('docs/quickstart.mdx', mdx)).toEqual([
      'docs/snippets/model-provider.jsx',
      'docs/snippets/video.jsx',
    ]);
  });

  it('resolves a parent-relative import of a page in a subdirectory to the same snippets directory', () => {
    const mdx =
      "import { SetupPrompt } from '../snippets/setup-prompt-card.jsx';";

    expect(importedFiles('docs/ci/github-actions.mdx', mdx)).toEqual([
      'docs/snippets/setup-prompt-card.jsx',
    ]);
  });

  it('reads only import statements outside code blocks that name a relative path', () => {
    const mdx = [
      "Other pages write `import { Video } from './snippets/video.jsx';` to show a clip.",
      '```ts',
      "import { Example } from '../snippets/in-code.jsx';",
      '```',
      "import { Tabs } from 'mintlify';",
      "import { ShowMore } from '../snippets/show-more.jsx';",
    ].join('\n');

    expect(importedFiles('docs/ci/github-actions.mdx', mdx)).toEqual([
      'docs/snippets/show-more.jsx',
    ]);
  });

  it('returns no files for a page that imports nothing', () => {
    const mdx = '## `e2e run`\nimport here is a word in a sentence.';

    expect(importedFiles('docs/reference/cli.mdx', mdx)).toEqual([]);
  });

  it('reads double-quoted relative imports and ignores mismatched or unclosed quotes', () => {
    const mdx = [
      'import { Video } from "./snippets/video.jsx";',
      'import { SetupPrompt } from "../snippets/setup-prompt-card.jsx";',
      'import { SingleThenDouble } from \'./snippets/single-then-double.jsx";',
      'import { DoubleThenSingle } from "./snippets/double-then-single.jsx\';',
      "import { MismatchedSingle } from './snippets/mismatched-single.jsx\"; // don't match",
      'import { MismatchedDouble } from "./snippets/mismatched-double.jsx\'; // say "hi"',
      "import { Unclosed } from './snippets/unclosed.jsx",
      "const note = 'later';",
    ].join('\n');

    expect(importedFiles('docs/ci/github-actions.mdx', mdx)).toEqual([
      'docs/ci/snippets/video.jsx',
      'docs/snippets/setup-prompt-card.jsx',
    ]);
  });

  it('takes only the first specifier on a line and ignores relative paths inside trailing comments or later lines', () => {
    const mdx = [
      "import { Video } from './snippets/video.jsx'; // moved from './snippets/old-video.jsx'",
      'import { Card } from "./snippets/card.jsx"; // moved from "./snippets/old-card.jsx"',
      "import { Tabs } from 'mintlify'; // copied from './snippets/tabs.jsx'",
      'import { Frame } from "mintlify"; // copied from "./snippets/frame.jsx"',
      'import { Note } from "mintlify"; // copied from \'./snippets/note.jsx\'',
      'import prose on one line',
      "from './snippets/next-line.jsx';",
    ].join('\n');

    expect(importedFiles('docs/quickstart.mdx', mdx)).toEqual([
      'docs/snippets/video.jsx',
      'docs/snippets/card.jsx',
    ]);
  });

  it('requires a ./ or ../ prefix with a path and ignores other dot-prefixed specifiers', () => {
    const mdx = [
      "import { Hidden } from '.foo';",
      "import { DotPackage } from '.foo/bar.jsx';",
      "import { DoubleDotPackage } from '..foo/bar.jsx';",
      "import { TripleDot } from '.../snippets/triple.jsx';",
      "import { CurrentDir } from './';",
      "import { ParentDir } from '../';",
      "import { Current } from './snippets/current.jsx';",
      "import { Parent } from '../snippets/parent.jsx';",
    ].join('\n');

    expect(importedFiles('docs/ci/github-actions.mdx', mdx)).toEqual([
      'docs/ci/snippets/current.jsx',
      'docs/snippets/parent.jsx',
    ]);
  });
});

describe('unresolvedDocsUrls', () => {
  const docs = new Map([
    ['docs/index.mdx', '# Home'],
    ['docs/reference/cli.mdx', '#### `e2e cache`\n##### Positional arguments'],
    ['docs/integrations/index.mdx', '## Hosted browsers'],
    [
      'docs/agents.mdx',
      "---\ntitle: Agents\n---\nimport { Video } from './snippets/video.jsx';\n## Personas",
    ],
    [
      'docs/ci/github-actions.mdx',
      [
        "import { SetupPrompt } from '../snippets/setup-prompt-card.jsx';",
        "import { Missing } from './not-bundled.jsx';",
        "Other pages write `import { Video } from '../snippets/video.jsx';` to show a clip.",
        '```ts',
        "import { Example } from '../snippets/in-code.jsx';",
        '```',
        '## Web',
      ].join('\n'),
    ],
    [
      'docs/snippets/video.jsx',
      'export const Video = () => <div id="clip" />;',
    ],
    ['docs/snippets/setup-prompt-card.jsx', '<div id="setup-prompt-content">'],
    ['docs/snippets/in-code.jsx', '<div id="from-code-example">'],
  ]);

  it('keeps the URLs whose page, or anchor on the page and its imported snippets, is not bundled', () => {
    const urls = [
      'https://e2e.com/docs',
      'https://e2e.com/docs/reference/cli#e2e-cache',
      'https://e2e.com/docs/reference/cli#positional-arguments',
      'https://e2e.com/docs/integrations#hosted-browsers',
      'https://e2e.com/docs/browser',
      'https://e2e.com/docs/agents#clip',
      'https://e2e.com/docs/agents#personas',
      'https://e2e.com/docs/agents#setup-prompt-content',
      'https://e2e.com/docs/ci/github-actions#setup-prompt-content',
      'https://e2e.com/docs/ci/github-actions#web',
      'https://e2e.com/docs/ci/github-actions#from-code-example',
      'https://e2e.com/docs/ci/github-actions#clip',
      'https://e2e.com/docs/reference/cli?lang=en#e2e-cache',
      'https://e2e.com/docs/reference/cli?lang=en#does-not-exist',
    ];

    expect(unresolvedDocsUrls(urls, docs)).toEqual([
      'https://e2e.com/docs/reference/cli#positional-arguments',
      'https://e2e.com/docs/browser',
      'https://e2e.com/docs/agents#setup-prompt-content',
      'https://e2e.com/docs/ci/github-actions#from-code-example',
      'https://e2e.com/docs/ci/github-actions#clip',
      'https://e2e.com/docs/reference/cli?lang=en#does-not-exist',
    ]);
  });
});
