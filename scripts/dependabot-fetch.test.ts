import { describe, expect, it, vi } from 'vitest';
import { fetchLiveDependabotPrContext } from './dependabot-fetch.mjs';
import { evaluateDependabotPolicy } from './lib/dependabot-policy.mjs';

const exec = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFileSync: exec }));

describe('fetchLiveDependabotPrContext', () => {
  const path = 'repos/owner/repo/pulls/31';
  const fetchContext = () => fetchLiveDependabotPrContext('owner/repo', 31);

  it.each(['commits', 'files'])(
    'rejects a malformed %s page even when the previous page matched the reported total',
    (source) => {
      const requests: string[] = [];
      exec.mockImplementation((_bin, [, url]) => {
        requests.push(url);
        if (url === path)
          return JSON.stringify({ commits: 100, changed_files: 100 });
        if (url === `${path}/${source}?per_page=100&page=2`) return '{}';
        if (url.endsWith('page=2')) return '[]';
        return JSON.stringify(
          Array.from({ length: 100 }, (_, i) => ({ filename: `file-${i}` })),
        );
      });
      expect(fetchContext).toThrow(
        `${path}/${source} の応答が配列ではありません (page=2)`,
      );
      expect(requests.at(-1)).toBe(`${path}/${source}?per_page=100&page=2`);
    },
  );

  it('accepts an empty final page and preserves both paths of a rename', () => {
    const files = Array.from({ length: 99 }, (_, i) => ({
      filename: `file-${i}`,
      status: 'modified',
    }));
    exec.mockImplementation((_bin, [, url]) => {
      if (url === path)
        return JSON.stringify({ commits: 1, changed_files: 100 });
      if (url === `${path}/commits?per_page=100&page=1`) return '[{}]';
      if (url === `${path}/files?per_page=100&page=1`)
        return JSON.stringify([
          ...files,
          { filename: 'file-99', status: 'renamed', previous_filename: 'old' },
        ]);
      if (url === `${path}/files?per_page=100&page=2`) return '[]';
      throw new Error(`Unexpected call: ${url}`);
    });
    const result = fetchContext();
    expect(result.diffTruncated).toBe(false);
    expect(result.changedFiles).toEqual([
      ...files.map((f) => f.filename),
      'file-99',
      'old',
    ]);
  });
});

describe('fetchLiveDependabotPrContext policy inputs', () => {
  const path = 'repos/owner/repo/pulls/31';
  const baseSha = '1'.repeat(40);
  const headSha = '2'.repeat(40);
  const oldActionSha = '3'.repeat(40);
  const actionSha = '4'.repeat(40);
  const blobSha = '5'.repeat(40);
  const tagSha = '6'.repeat(40);
  const workflow = '.github/workflows/ci.yml';
  const tagsPath = 'repos/actions/checkout/git/ref/tags/v7.0.2';
  const tagPath = `repos/actions/checkout/git/tags/${tagSha}`;
  const verifiedCommit = {
    sha: headSha,
    author: { login: 'dependabot[bot]', type: 'Bot' },
    committer: { login: 'web-flow', type: 'User' },
    commit: { verification: { verified: true, reason: 'valid' } },
  };
  const baseWorkflow = `jobs:\n  build:\n    steps:\n      - uses: actions/checkout@${oldActionSha} # v7.0.1\n`;
  const headWorkflow = `jobs:\n  build:\n    steps:\n      - uses: actions/checkout@${actionSha} # v7.0.2\n`;
  const pr = {
    state: 'open',
    number: 31,
    node_id: 'PR_node31',
    draft: false,
    merged: false,
    base: { ref: 'main', sha: baseSha },
    head: {
      ref: 'dependabot/actions',
      sha: headSha,
      repo: { full_name: 'owner/repo' },
    },
    user: { login: 'dependabot[bot]', type: 'Bot' },
    commits: 1,
    changed_files: 1,
    auto_merge: null,
  };

  function fixture(overrides: Record<string, unknown> = {}) {
    const responses: Record<string, unknown> = {
      [path]: pr,
      [`${path}/commits?per_page=100&page=1`]: [verifiedCommit],
      [`${path}/files?per_page=100&page=1`]: [
        { filename: workflow, status: 'modified' },
      ],
      [`repos/owner/repo/contents/${workflow}?ref=${baseSha}`]: {
        type: 'file',
        encoding: 'base64',
        content: Buffer.from(baseWorkflow).toString('base64'),
      },
      [`repos/owner/repo/contents/${workflow}?ref=${headSha}`]: {
        type: 'file',
        encoding: 'none',
        content: '',
        sha: blobSha,
      },
      [`repos/owner/repo/git/blobs/${blobSha}`]: {
        encoding: 'base64',
        content: Buffer.from(headWorkflow).toString('base64'),
      },
      [tagsPath]: {
        ref: 'refs/tags/v7.0.2',
        object: { type: 'tag', sha: tagSha },
      },
      [tagPath]: { object: { type: 'commit', sha: actionSha } },
      ...overrides,
    };
    exec.mockImplementation((bin, args) => {
      if (
        bin !== 'gh' ||
        args[0] !== 'api' ||
        !Object.hasOwn(responses, args[1])
      ) {
        throw new Error(`Unexpected call: ${bin} ${args.join(' ')}`);
      }
      return JSON.stringify(responses[args[1]]);
    });
    return fetchLiveDependabotPrContext('owner/repo', 31);
  }

  it('permits a signed patch update only after fetching the exact workflow revisions and peeling the expected tag', () => {
    const result = fixture();
    expect(result.ecosystemData).toEqual({
      workflowFiles: [
        {
          path: workflow,
          baseContent: baseWorkflow,
          headContent: headWorkflow,
        },
      ],
    });
    expect(result.resolvedTagShas).toEqual({
      'actions/checkout@v7.0.2': actionSha,
    });
    expect(evaluateDependabotPolicy(result)).toMatchObject({
      eligible: true,
      reasonCode: 'ELIGIBLE_GITHUB_ACTIONS',
    });
  });

  it('preserves approval-denying metadata when GitHub reports an unverified commit', () => {
    const result = fixture({
      [`${path}/commits?per_page=100&page=1`]: [
        {
          ...verifiedCommit,
          commit: { verification: { verified: false, reason: 'valid' } },
        },
      ],
    });
    expect(evaluateDependabotPolicy(result)).toMatchObject({
      eligible: false,
      reasonCode: 'UNVERIFIED_OR_FOREIGN_COMMIT',
    });
  });

  it('preserves an existing merge reservation while collecting policy input', () => {
    const autoMerge = {
      enabled_at: '2026-12-19T10:00:00Z',
      merge_method: 'squash',
    };
    const result = fixture({ [path]: { ...pr, auto_merge: autoMerge } });
    expect(result.pr.autoMerge).toEqual(autoMerge);
  });

  const change = { filename: workflow, status: 'modified' };
  it.each([
    ['missing entry', 2, [change]],
    ['missing name', 2, [change, {}]],
    ['missing file status', 1, [{ filename: workflow }]],
    [
      'hidden old path',
      1,
      [{ ...change, previous_filename: 'src/content/other.mdx' }],
    ],
    ['duplicate name', 2, [change, change]],
    ['missing previous name', 1, [{ ...change, status: 'renamed' }]],
    ['missing count', undefined, [change]],
    ['invalid count', '1', [change]],
    ['stale count', 0, [change]],
  ] as const)('refuses an incomplete file list (%s)', (_name, count, files) => {
    const result = fixture({
      [path]: { ...pr, changed_files: count },
      [`${path}/files?per_page=100&page=1`]: files,
    });
    expect(evaluateDependabotPolicy(result)).toMatchObject({
      eligible: false,
      reasonCode: 'DIFF_TRUNCATED',
    });
    expect(result.ecosystemData).toBeNull();
  });

  it.each([
    ['duplicate', [verifiedCommit, verifiedCommit]],
    ['missing head', [{ ...verifiedCommit, sha: baseSha }]],
    ['missing SHA', [{ ...verifiedCommit, sha: undefined }, verifiedCommit]],
  ] as const)(
    'refuses a misleading signed commit list (%s)',
    (_name, commits) => {
      const result = fixture({
        [path]: { ...pr, commits: commits.length },
        [`${path}/commits?per_page=100&page=1`]: commits,
      });
      expect(evaluateDependabotPolicy(result)).toMatchObject({
        eligible: false,
        reasonCode: 'COMMIT_LIST_MISMATCH',
      });
    },
  );

  it.each([
    { ref: 'refs/tags/v7.0.20', object: { type: 'commit', sha: actionSha } },
    { ref: 'refs/tags/v7.0.2', object: { type: 'blob', sha: actionSha } },
    { ref: 'refs/tags/v7.0.2', object: { type: 'commit', sha: oldActionSha } },
  ])('rejects non-matching tag or commit identity from GitHub: %j', (tag) => {
    const result = fixture({ [tagsPath]: tag });
    expect(evaluateDependabotPolicy(result)).toMatchObject({
      eligible: false,
      reasonCode: 'ACTION_TAG_SHA_MISMATCH',
    });
  });
});
