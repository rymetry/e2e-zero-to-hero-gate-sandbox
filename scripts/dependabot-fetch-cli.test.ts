import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = 'owner/repo';
const BASE = '1'.repeat(40);
const HEAD = '2'.repeat(40);
const PR_PATH = `repos/${REPO}/pulls/31`;

function runSkillSync(
  name: string,
  prOverrides: Record<string, unknown> = {},
  changedFiles = ['package.json', 'pnpm-lock.yaml'],
) {
  const pr = {
    number: 31,
    state: 'open',
    draft: false,
    merged: false,
    base: { ref: 'main', sha: BASE },
    head: { ref: 'dependabot/npm', sha: HEAD, repo: { full_name: REPO } },
    user: { login: 'dependabot[bot]', type: 'Bot' },
    commits: 1,
    changed_files: 2,
    ...prOverrides,
  };
  const responses: Record<string, unknown> = {
    [PR_PATH]: pr,
    [`${PR_PATH}/commits?per_page=100&page=1`]: [
      {
        sha: HEAD,
        author: pr.user,
        committer: { login: 'web-flow', type: 'User' },
        commit: { verification: { verified: true, reason: 'valid' } },
      },
    ],
    [`${PR_PATH}/files?per_page=100&page=1`]: changedFiles.map((filename) => ({
      filename,
      status: 'modified',
    })),
  };
  for (const [sha, version] of [
    [BASE, '0.5.5'],
    [HEAD, '0.5.6'],
  ]) {
    const packageJson = { devDependencies: { [name]: version } };
    const lockfile = {
      lockfileVersion: '9.0',
      importers: {
        '.': {
          devDependencies: { [name]: { specifier: version, version } },
        },
      },
      packages: {
        [`${name}@${version}`]: { resolution: { integrity: 'sha512-AAAA=' } },
      },
      snapshots: { [`${name}@${version}`]: {} },
    };
    for (const [path, content] of [
      ['package.json', packageJson],
      ['pnpm-lock.yaml', lockfile],
    ]) {
      responses[`repos/${REPO}/contents/${path}?ref=${sha}`] = {
        type: 'file',
        encoding: 'base64',
        content: Buffer.from(JSON.stringify(content)).toString('base64'),
      };
    }
  }

  const dir = mkdtempSync(join(tmpdir(), 'dependabot-fetch-cli-'));
  try {
    const outputPath = join(dir, 'output');
    const cases = Object.entries(responses).map(([path, response], i) => {
      const file = join(dir, `gh.${i}`);
      writeFileSync(file, JSON.stringify(response));
      return `'${path}') cat "$0".${i} ;;`;
    });
    writeFileSync(
      join(dir, 'gh'),
      `#!/bin/sh
test "$1" = api || exit 1
case "$2" in
${cases.join('\n')}
*) echo "Unexpected API call: $2" >&2; exit 1 ;;
esac
`,
      { mode: 0o700 },
    );
    const result = spawnSync(
      process.execPath,
      ['scripts/dependabot-fetch.mjs', '--mode', 'skill-sync', '--pr', '31'],
      {
        env: {
          PATH: `${dir}:${process.env.PATH ?? ''}`,
          GH_REPO: REPO,
          GITHUB_OUTPUT: outputPath,
        },
        encoding: 'utf8',
        timeout: 5_000,
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    return readFileSync(outputPath, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('dependabot-fetch skill-sync CLI', () => {
  it.each(['@mizchi/mutator', 'e2e'])(
    'publishes %s as a synchronization target',
    (name) => {
      expect(runSkillSync(name)).toBe(
        `synced-packages=${name}\nhas-synced-packages=true\nnpm-files-only=true\n`,
      );
    },
  );

  it('does not trigger skill synchronization for a regular dependency', () => {
    expect(runSkillSync('sharp')).toBe(
      'synced-packages=\nhas-synced-packages=false\nnpm-files-only=true\n',
    );
  });

  it('does not trigger synchronization if the PR is closed', () => {
    expect(runSkillSync('@mizchi/mutator', { state: 'closed' })).toBe(
      'synced-packages=\nhas-synced-packages=false\nnpm-files-only=true\n',
    );
  });

  it('does not trigger synchronization for a fork', () => {
    expect(
      runSkillSync('@mizchi/mutator', {
        head: {
          ref: 'dependabot/npm',
          sha: HEAD,
          repo: { full_name: 'outside/repo' },
        },
      }),
    ).toBe(
      'synced-packages=\nhas-synced-packages=false\nnpm-files-only=true\n',
    );
  });

  it('does not trigger synchronization when the file list is incomplete', () => {
    expect(runSkillSync('@mizchi/mutator', {}, ['package.json'])).toBe(
      'synced-packages=\nhas-synced-packages=false\nnpm-files-only=false\n',
    );
  });
});
