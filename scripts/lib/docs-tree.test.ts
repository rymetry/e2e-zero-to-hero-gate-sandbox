import { describe, expect, it } from 'vitest';
import {
  diffTrees,
  type GitTree,
  isPublicPage,
  isTracked,
  readDocsTree,
  targetsFor,
} from './docs-tree.mjs';

describe('isTracked', () => {
  it.each([
    'docs/quickstart.mdx',
    'docs/docs.json',
    'docs/ci/github-actions.mdx',
    'docs/examples/core/chat.e2e.ts',
    'docs/frameworks/nextjs.mdx',
    'docs/guides/agentmail.mdx',
    'docs/integrations/resend.mdx',
    'docs/migrate/playwright.mdx',
    'docs/reference/test.mdx',
    'docs/snippets/install.jsx',
  ])('tracks the English source %s', (path) => {
    expect(isTracked(path)).toBe(true);
  });

  it.each([
    'docs/ja/quickstart.mdx',
    'docs/ja/reference/test.mdx',
    'docs/id/ci/gitlab.mdx',
    'docs/images/og/cover.png',
    'docs/logo-black.png',
    'docs/package.json',
    'docs/quickstart.md',
    'docs/docs.json.bak',
    'docs/reference',
    'docs/referenced/test.mdx',
    'packages/e2e/docs/quickstart.mdx',
    'README.mdx',
  ])('ignores %s', (path) => {
    expect(isTracked(path)).toBe(false);
  });
});

describe('isPublicPage', () => {
  it.each([
    ['docs/quickstart.mdx', true],
    ['docs/reference/test.mdx', true],
    ['docs/examples/web/README.mdx', true],
    ['docs/snippets/note.mdx', false],
    ['docs/snippets/install.jsx', false],
    ['docs/docs.json', false],
    ['docs/examples/core/chat.e2e.ts', false],
    ['docs/ja/quickstart.mdx', false],
  ])('classifies %s as a public page: %s', (path, expected) => {
    expect(isPublicPage(path)).toBe(expected);
  });
});

function fakeTrees(trees: Record<string, GitTree>) {
  const requests: string[] = [];
  const getTree = (ref: string, recursive: boolean) => {
    const key = `${ref} recursive=${recursive}`;
    requests.push(key);
    const tree = trees[key];
    if (!tree) throw new Error(`unexpected request: ${key}`);
    return tree;
  };
  return { getTree, requests };
}

describe('readDocsTree', () => {
  it('maps the tracked blobs of a complete tree to their blob SHA', () => {
    const { getTree, requests } = fakeTrees({
      'e2e@0.26.1 recursive=true': {
        truncated: false,
        tree: [
          { path: 'docs', type: 'tree', sha: 'docs-tree' },
          { path: 'docs/quickstart.mdx', type: 'blob', sha: 'quickstart' },
          { path: 'docs/examples/core', type: 'tree', sha: 'core-tree' },
          { path: 'docs/reference/test.mdx', type: 'blob', sha: 'test' },
          { path: 'docs/ja/quickstart.mdx', type: 'blob', sha: 'ja' },
          { path: 'packages/e2e/package.json', type: 'blob', sha: 'pkg' },
        ],
      },
    });

    expect(readDocsTree('e2e@0.26.1', getTree)).toEqual({
      'docs/quickstart.mdx': 'quickstart',
      'docs/reference/test.mdx': 'test',
    });
    expect(requests).toEqual(['e2e@0.26.1 recursive=true']);
  });

  it('re-fetches the docs subtree when the full tree is truncated', () => {
    const { getTree, requests } = fakeTrees({
      'e2e@0.26.1 recursive=true': {
        truncated: true,
        tree: [{ path: 'docs/partial.mdx', type: 'blob', sha: 'partial' }],
      },
      'e2e@0.26.1 recursive=false': {
        truncated: false,
        tree: [
          { path: 'README.md', type: 'blob', sha: 'readme' },
          { path: 'docs', type: 'tree', sha: 'docs-tree' },
        ],
      },
      'docs-tree recursive=true': {
        truncated: false,
        tree: [
          { path: 'docs.json', type: 'blob', sha: 'nav' },
          { path: 'examples/core', type: 'tree', sha: 'core-tree' },
          { path: 'snippets/install.jsx', type: 'blob', sha: 'install' },
          { path: 'ja/docs.json', type: 'blob', sha: 'ja-nav' },
        ],
      },
    });

    expect(readDocsTree('e2e@0.26.1', getTree)).toEqual({
      'docs/docs.json': 'nav',
      'docs/snippets/install.jsx': 'install',
    });
    expect(requests).toEqual([
      'e2e@0.26.1 recursive=true',
      'e2e@0.26.1 recursive=false',
      'docs-tree recursive=true',
    ]);
  });

  it('fails when the docs subtree is truncated as well', () => {
    const { getTree } = fakeTrees({
      'e2e@0.26.1 recursive=true': { truncated: true, tree: [] },
      'e2e@0.26.1 recursive=false': {
        truncated: false,
        tree: [{ path: 'docs', type: 'tree', sha: 'docs-tree' }],
      },
      'docs-tree recursive=true': {
        truncated: true,
        tree: [{ path: 'quickstart.mdx', type: 'blob', sha: 'quickstart' }],
      },
    });

    expect(() => readDocsTree('e2e@0.26.1', getTree)).toThrow(
      'e2e@0.26.1 の docs/ を Git Trees API から取り切れませんでした（truncated）。差分を出せないため中断します',
    );
  });

  it('fails when a truncated tree has no docs directory', () => {
    const { getTree } = fakeTrees({
      'e2e@0.26.1 recursive=true': { truncated: true, tree: [] },
      'e2e@0.26.1 recursive=false': {
        truncated: false,
        tree: [{ path: 'packages', type: 'tree', sha: 'packages-tree' }],
      },
    });

    expect(() => readDocsTree('e2e@0.26.1', getTree)).toThrow(
      'e2e@0.26.1 の docs/ を Git Trees API から取り切れませんでした',
    );
  });
});

describe('diffTrees', () => {
  it('splits the paths into added, modified and deleted by blob SHA', () => {
    const before = {
      'docs/kept.mdx': 'same',
      'docs/changed.mdx': 'old',
      'docs/removed.mdx': 'gone',
    };
    const after = {
      'docs/changed.mdx': 'new',
      'docs/kept.mdx': 'same',
      'docs/new.mdx': 'fresh',
    };

    expect(diffTrees(before, after)).toEqual({
      added: ['docs/new.mdx'],
      modified: ['docs/changed.mdx'],
      deleted: ['docs/removed.mdx'],
    });
  });
});

describe('targetsFor', () => {
  const docsMap = {
    chapters: {
      setup: ['docs/quickstart.mdx'],
      '03-expect': ['docs/reference/expect.mdx'],
      '10-api-testing': [
        'docs/reference/request.mdx',
        'docs/reference/expect.mdx',
      ],
    },
    pages: {
      errors: ['docs/reference/errors.mdx'],
      reference: ['docs/reference/expect.mdx'],
    },
  };

  it('lists the chapters and then the site pages that read the file', () => {
    expect(targetsFor('docs/reference/expect.mdx', docsMap)).toEqual([
      '03-expect',
      '10-api-testing',
      '/reference/',
    ]);
  });

  it('is empty for a file no chapter or page reads', () => {
    expect(targetsFor('docs/electron.mdx', docsMap)).toEqual([]);
  });
});
