import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const live = '1'.repeat(40);
const firstBase = '2'.repeat(40);
const secondBase = '3'.repeat(40);
const prs = [firstBase, firstBase, secondBase].map((sha, index) => ({
  number: index + 1,
  state: 'open',
  changed_files: 1,
  user: {
    login: index === 2 ? 'dependabot[bot]' : 'owner',
    type: index === 2 ? 'Bot' : 'User',
  },
  base: { ref: 'main', sha },
  head: {
    sha: String(index + 4).repeat(40),
    repo: { full_name: 'owner/repo' },
  },
  commits: 1,
}));
const deployment = {
  databaseId: 123,
  commitOid: live,
  environment: 'production-release',
  payload: {
    schema: 'deploy-record-v2',
    deployMode: 'forward',
    targetSha: live,
    deployRequestId: 'req-guide',
  },
  latestStatus: {
    state: 'SUCCESS',
    description: 'v1 at=2026-12-19T00:30:00Z ver=cf-v1 dep=cf-d1',
  },
};

function runGuide(event = 'schedule', jobs?: unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-guide-'));
  try {
    const eventFile = join(dir, 'event.json');
    writeFileSync(
      eventFile,
      JSON.stringify({
        workflow_run: {
          name: 'Deploy Production',
          path: '.github/workflows/deploy-production.yml',
          id: 52,
          run_attempt: 2,
          event: 'schedule',
          status: 'completed',
          conclusion: 'success',
        },
      }),
    );
    writeFileSync(
      join(dir, 'gh'),
      `#!/bin/sh
echo "$2" >> "$CALLS"
case "$2" in
  */actions/runs/52/jobs*) ${jobs ? `echo '${JSON.stringify(jobs)}'` : "echo 'gh: unavailable (HTTP 503)' >&2; exit 1"} ;;
  graphql) echo '{"data":{"repository":{"deployments":{"pageInfo":{"hasNextPage":false},"nodes":[${JSON.stringify(deployment)}]}}}}' ;;
  *page=2) echo '[]' ;;
  */pulls\\?state=open*) echo '${JSON.stringify(prs)}' ;;
  ${prs.map((pr) => `*/pulls/${pr.number}) echo '${JSON.stringify(pr)}' ;;`).join('\n  ')}
  */comments*) echo '[]' ;;
  */pulls/*/commits*) echo '[{"author":{"login":"dependabot[bot]","type":"Bot"},"committer":{"login":"web-flow"},"commit":{"verification":{"verified":true,"reason":"valid"}}}]' ;;
  */pulls/3/files*) echo '[{"filename":".github/wrangler/package.json","status":"modified"}]' ;;
  */files*) echo '[{"filename":"README.md","status":"modified"}]' ;;
  */compare/*) echo '{"status":"ahead","total_commits":1,"commits":[{"sha":"'"\${2##*.}"'"}],"files":[]}' ;;
  */commits/*/pulls*) echo '[{"number":88,"base":{"ref":"main"},"merged_at":"2026-12-19T01:00:00Z"}]' ;;
  *) echo "unexpected $2" >&2; exit 1 ;;
esac
`,
      { mode: 0o700 },
    );
    const calls = join(dir, 'calls');
    const result = spawnSync(
      process.execPath,
      ['scripts/pr-verification-check.mjs', '--all-open', '--dry-run'],
      {
        encoding: 'utf8',
        env: {
          PATH: dir,
          GH_REPO: 'owner/repo',
          CALLS: calls,
          GITHUB_EVENT_NAME: event,
          GITHUB_EVENT_PATH: eventFile,
        },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    return { ...result, calls: readFileSync(calls, 'utf8').trim().split('\n') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('PR guide CLI', () => {
  it('reuses comparisons and commit lookups only for equal live/base pairs', () => {
    const { calls, stdout } = runGuide();
    expect(
      calls
        .filter((path) => path.includes('/compare/'))
        .map((path) => path.split('/compare/')[1]),
    ).toEqual([`${live}...${firstBase}`, `${live}...${secondBase}`]);
    expect(
      calls
        .filter((path) => path.includes('/commits/') && path.endsWith('page=1'))
        .map((path) => path.split('/commits/')[1]),
    ).toEqual(
      [firstBase, secondBase].map((sha) => `${sha}/pulls?per_page=100&page=1`),
    );
    for (const pr of prs)
      expect(stdout).toContain(`| 対象 SHA（head） | \`${pr.head.sha}\` |`);
    expect(stdout).toContain('DEPLOY_WRANGLER_DIR_CHANGED');
    expect(stdout).not.toContain('Dependabot 自動配信条件に依存');
  });

  const skipped = {
    id: 1,
    run_id: 52,
    run_attempt: 2,
    name: 'deploy',
    status: 'completed',
    conclusion: 'skipped',
  };
  it('skips the sweep only for a confirmed skipped scheduled deployment', () => {
    const { calls } = runGuide('workflow_run', {
      total_count: 1,
      jobs: [skipped],
    });
    expect(calls).toEqual([
      'repos/{owner}/{repo}/actions/runs/52/jobs?per_page=100&page=1',
    ]);
  });
  it.each([
    { total_count: 1, jobs: [{ ...skipped, conclusion: 'success' }] },
    { total_count: 1, jobs: [{ ...skipped, run_attempt: 1 }] },
    { total_count: 2, jobs: [skipped] },
    { total_count: 0, jobs: [] },
  ])(
    'refreshes all PRs when a scheduled deployment ran or cannot be excluded ($total_count)',
    (jobs) => {
      expect(runGuide('workflow_run', jobs).stdout).toContain('PR #3: create');
    },
  );
  it('reports the affected run and HTTP status and refreshes on jobs API failure', () => {
    const result = runGuide('workflow_run');
    expect(result.stderr).toContain('run #52');
    expect(result.stderr).toContain('HTTP 503');
    expect(result.stdout).toContain('PR #3: create');
  });
});
