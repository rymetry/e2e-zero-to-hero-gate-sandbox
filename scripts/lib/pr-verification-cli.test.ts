import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fetchProductionDeploymentsGraphql } from '../pr-verification-check.mjs';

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
  environment: 'sandbox-step4-3224b27',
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

const shared = '9'.repeat(40);
const raceBody = `### 差分検証メモ

| 項目 | 内容 |
| --- | --- |
| 前回配信 SHA | ${shared} |
| base SHA | ${firstBase} |
| head SHA | ${prs[0].head.sha} |
| 保留解除基準 | CE_1 |
| 影響範囲と選定理由 | 手順変更 |
| 公開前必須結果 | 合格 |
| 確認結果・証跡リンク | pnpm test 合格 |
| 未検証の必須項目と理由 | なし |
| 公開前判定 | 公開可能 |`;

function runGuide(
  event = 'schedule',
  jobs?: unknown,
  mode = 'sweep',
  otherDeployments: unknown[] = [],
) {
  const race = mode.startsWith('race');
  const targets = race ? [{ ...prs[0], body: raceBody }] : prs;
  const issue = {
    number: 80,
    state: 'CLOSED',
    stateReason: 'COMPLETED',
    author: { login: 'owner' },
    timelineItems: {
      totalCount: 1,
      nodes: [
        {
          id: 'CE_1',
          createdAt: '2025-01-01T00:00:00Z',
          actor: { login: 'owner' },
          closer: null,
        },
      ],
    },
  };
  const audit = {
    body: raceBody,
    baseRefOid: firstBase,
    headRefOid: prs[0].head.sha,
    author: { login: 'owner' },
    createdAt: '2025-01-02T00:00:00Z',
    lastEditedAt: null,
    userContentEdits: { totalCount: 0, nodes: [] },
  };
  const history = race
    ? {
        ...deployment,
        commitOid: firstBase,
        payload: { ...deployment.payload, targetSha: firstBase },
      }
    : deployment;
  const range = (sha: string) => {
    const commits = [
      shared,
      ...(mode.endsWith('outage') ? ['a'.repeat(40), 'b'.repeat(40)] : []),
      sha,
    ].map((sha) => ({ sha }));
    return JSON.stringify({
      status: 'ahead',
      total_commits: commits.length,
      commits,
      files: [],
    });
  };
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
case "$MODE:$2" in
  transient:*/commits/*/pulls*)
      count=0
      while read -r call; do
        case "$call" in */commits/*/pulls*) count=$((count + 1)) ;; esac
      done < "$CALLS"
      if [ "$count" -le 3 ]; then echo 'gh: failed (HTTP 502)' >&2; exit 1; fi
    ;;
esac
case "$2" in
  */actions/workflows/dependabot-auto-merge.yml)
    case "$MODE" in
      disabled) echo '{"state":"disabled_manually"}' ;;
      unavailable) echo 'private error detail' >&2; exit 1 ;;
      *) echo '{"state":"active"}' ;;
    esac ;;
  */actions/variables/DEPENDABOT_AUTO_MERGE_PAUSED) echo '{"value":"false"}' ;;
  */actions/runs/52/jobs*) ${jobs ? `echo '${JSON.stringify(jobs)}'` : "echo 'gh: unavailable (HTTP 503)' >&2; exit 1"} ;;
  graphql)
    case "$*" in
      *timelineItems*) echo '{"data":{"repository":{"nameWithOwner":"owner/repo","issue":${JSON.stringify(issue)}}}}' ;;
      *userContentEdits*)
        if [ "$MODE" = race-graphql ]; then
          echo '{"errors":[{"type":"RATE_LIMITED","message":"private GraphQL details"}]}'
          echo 'private stderr' >&2
          exit 1
        fi
        printf '%s\\n' '{"data":{"repository":{"pullRequest":${JSON.stringify(audit)}}}}' ;;
      *) echo '{"data":{"repository":{"deployments":{"pageInfo":{"hasNextPage":false},"nodes":${JSON.stringify([...otherDeployments, history])}}}}}' ;;
    esac ;;
  */check-runs*) echo '{"total_count":1,"check_runs":[{"id":1,"name":"check","head_sha":"${prs[0].head.sha}","app":{"id":15368},"status":"completed","conclusion":"success"}]}' ;;
  *page=2) echo '[]' ;;
  */pulls\\?state=open*) printf '%s\\n' '${JSON.stringify(targets)}' ;;
  ${targets.map((pr) => `*/pulls/${pr.number}) printf '%s\\n' '${JSON.stringify(pr)}' ;;`).join('\n  ')}
  */comments*) echo '[]' ;;
  */pulls/*/commits*) echo '[{"sha":"${prs[2].head.sha}","author":{"login":"dependabot[bot]","type":"Bot"},"committer":{"login":"web-flow"},"commit":{"verification":{"verified":true,"reason":"valid"}}}]' ;;
  */pulls/3/files*) echo '[{"filename":"tools/wrangler/package.json","status":"modified"}]' ;;
  */files*) echo '[{"filename":"README.md","status":"modified"}]' ;;
  */compare/${shared}...${firstBase})
    if [ "$MODE" = race-error ]; then echo 'gh: failed (HTTP 502)' >&2; exit 1; fi
    echo '{"status":"ahead","merge_base_commit":{"sha":"${shared}"}}' ;;
  */compare/${live}...${firstBase}) echo '${range(firstBase)}' ;;
  */compare/${live}...${secondBase}) echo '${range(secondBase)}' ;;
  ${mode === 'outage' ? "*/commits/*/pulls*) echo 'gh: failed (HTTP 403)' >&2; exit 1 ;;" : ''}
  ${mode === 'server-outage' ? "*/commits/*/pulls*) echo 'gh: failed (HTTP 503)' >&2; exit 1 ;;" : ''}
  */commits/${shared}/pulls*)
    if [ "$MODE" = partial ]; then echo 'gh: failed (HTTP 502)' >&2; exit 1; fi
    echo '[{"number":77,"base":{"ref":"main"},"merged_at":"2026-12-18T01:00:00Z"}]' ;;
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
          MODE: mode,
          DEPENDABOT_AUTO_MERGE_PAUSED: mode === 'paused' ? 'true' : '',
          RELEASE_HOLD_ISSUE_NUMBER: '80',
          GH_REPO: 'owner/repo',
          CALLS: calls,
          GITHUB_EVENT_NAME: event,
          GITHUB_EVENT_PATH: eventFile,
        },
      },
    );
    expect(result.status, result.stderr).toBe(mode.endsWith('outage') ? 1 : 0);
    return { ...result, calls: readFileSync(calls, 'utf8').trim().split('\n') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('PR guide CLI', () => {
  it.each([
    ['disabled', '停止中（ワークフローが無効）'],
    ['paused', '停止中（停止変数を設定済み）'],
    ['unavailable', '確認不能'],
    ['active', '有効'],
  ])(
    'shows the repository auto-merge setting only for the bot, even on a manual update: %s',
    (mode, label) => {
      const { stdout } = runGuide('schedule', undefined, mode);
      expect(stdout.match(/\| Dependabot 自動マージ設定 \| .+ \|/g)).toEqual([
        `| Dependabot 自動マージ設定 | ${label} |`,
      ]);
      expect(stdout).toContain('DEPLOY_WRANGLER_DIR_CHANGED');
      expect(stdout).not.toContain('private error detail');
      expect(stdout).not.toContain('自動マージの対象依存です');
    },
  );

  it('compares each base once and looks up each shared commit once', () => {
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
      [shared, firstBase, secondBase].map(
        (sha) => `${sha}/pulls?per_page=100&page=1`,
      ),
    );
    for (const pr of prs)
      expect(stdout).toContain(`| 対象 SHA（head） | \`${pr.head.sha}\` |`);
    expect(stdout).toContain('DEPLOY_WRANGLER_DIR_CHANGED');
    expect(stdout).not.toContain('Dependabot 自動配信条件に依存');
  });

  it('recognizes a concurrent deployment up to the base after the audited decision', () => {
    const { calls, stdout } = runGuide('schedule', undefined, 'race');
    expect(stdout).toContain('| マージ後の自動配信見込み | 自動配信対象（');
    expect(calls.filter((path) => path.includes('/compare/'))).toEqual([
      `repos/{owner}/{repo}/compare/${shared}...${firstBase}`,
    ]);
  });

  const failed = {
    ...deployment,
    databaseId: 124,
    latestStatus: { state: 'FAILURE' },
  };
  const invalidRecord =
    '配信と停止確認に必要な sandbox-step4-3224b27 の配信記録が不正です';
  it.each([
    [
      'unknown schema',
      { payload: { ...failed.payload, schema: 'unknown' } },
      invalidRecord,
    ],
    ['unknown state', { latestStatus: { state: 'UNKNOWN' } }, invalidRecord],
    ['mismatched SHA', { commitOid: secondBase }, invalidRecord],
    [
      'duplicate ID',
      { databaseId: deployment.databaseId },
      'sandbox-step4-3224b27 の配信記録が不正です（ID の重複または欠損）',
    ],
    [
      'missing status state',
      { latestStatus: {} },
      'GitHub Deployment の最新ステータスが不明です',
    ],
  ] as const)(
    'rejects a deployment with %s alongside a valid live deployment',
    (_, change, message) => {
      const { stdout, stderr } = runGuide('schedule', undefined, 'race', [
        { ...failed, ...change },
      ]);
      expect(stdout).toContain(
        '| マージ後の自動配信見込み | マージのみ（理由: 本番配信履歴が未取得） |',
      );
      expect(stderr).toContain(message);
    },
  );

  it('accepts an earlier failed deployment with a JSON-encoded payload', () => {
    const { stdout } = runGuide('schedule', undefined, 'race', [
      { ...failed, payload: JSON.stringify(failed.payload) },
    ]);
    expect(stdout).toContain('| マージ後の自動配信見込み | 自動配信対象（');
  });

  it('leaves eligibility pending if the recorded deployment cannot be compared to the live deployment', () => {
    const { stdout } = runGuide('schedule', undefined, 'race-error');
    expect(stdout).toContain('| マージ後の自動配信見込み | 配信ゲート確認待ち');
    expect(stdout).toContain('HTTP 502');
  });

  it('shows a safe GraphQL error code when gh exits unsuccessfully without printing stderr', () => {
    const { stdout, stderr } = runGuide('schedule', undefined, 'race-graphql');
    expect(stdout).toContain('| マージ後の自動配信見込み | 配信ゲート確認待ち');
    expect(stdout).toContain('PR #1 GraphQL RATE_LIMITED');
    expect([stdout, stderr].join('\n')).not.toContain('private');
  });

  it('recovers from three transient server errors without skipping any affected PR', () => {
    const { calls, stdout, stderr } = runGuide(
      'schedule',
      undefined,
      'transient',
    );
    const lookups = calls.filter(
      (path) => path.includes('/commits/') && path.endsWith('page=1'),
    );
    expect(lookups).toEqual(
      [shared, shared, shared, shared, firstBase, secondBase].map(
        (sha) =>
          `repos/{owner}/{repo}/commits/${sha}/pulls?per_page=100&page=1`,
      ),
    );
    expect(stdout.match(/未配信 PR（2 件）/g)).toHaveLength(3);
    expect(stdout).not.toContain('HTTP 502');
    expect(stderr.match(/HTTP 502/g)).toHaveLength(3);
  });

  it('shares a failed lookup after exhausting the server retry budget', () => {
    const { calls, stdout } = runGuide('schedule', undefined, 'partial');
    expect(
      calls.filter((path) => path.includes(`/commits/${shared}/pulls`)),
    ).toHaveLength(4);
    expect(stdout.match(/未配信の累積範囲.*HTTP 502/g)).toHaveLength(3);
    expect(stdout.match(/未配信 PR（1 件）/g)).toHaveLength(3);
  });

  it.each([
    ['outage', 403, 3],
    ['server-outage', 503, 6],
  ] as const)(
    'stops repeated failures across bases and fails the sweep: %s',
    (mode, status, attempts) => {
      const { calls, stdout, stderr } = runGuide('schedule', undefined, mode);
      expect(
        calls.filter(
          (path) => path.includes('/commits/') && path.includes('/pulls?'),
        ),
      ).toHaveLength(attempts);
      expect(
        stdout.match(/未配信の累積範囲.*確認不能.*照会を中断/g),
      ).toHaveLength(3);
      expect(stderr).toContain('PR 照会を中断');
      expect(stderr).toContain(`HTTP ${status}`);
    },
  );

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

describe('PR guide recovery evidence', () => {
  const description =
    'v1 recovery=exclude-failed target=123 run=456 reason=verified';
  const record = {
    ...deployment,
    payload: { schema: 'unsupported' },
    latestStatus: { state: 'FAILURE', description },
  };
  const receipt = {
    state: 'failure',
    description,
    creator: { login: 'github-actions[bot]' },
    log_url: 'https://github.com/owner/repo/actions/runs/456',
  };
  const failed = { state: 'failure', description: 'failed' };
  function load(statuses: unknown[]) {
    return fetchProductionDeploymentsGraphql('owner', 'repo', ([, path]) => {
      if (path === 'graphql')
        return {
          data: {
            repository: {
              deployments: {
                nodes: [record],
                pageInfo: { hasNextPage: false },
              },
            },
          },
        };
      if (
        path === 'repos/owner/repo/deployments/123/statuses?per_page=100&page=1'
      )
        return statuses;
      throw new Error(path);
    });
  }

  it('allows an audited failure when GraphQL and the complete REST history agree', () => {
    expect(load([receipt, failed]).map((d) => d.id)).toEqual([123]);
  });
  it.each([
    [[], 'missing status'],
    [[{ ...receipt, creator: { login: 'another' } }, failed], 'wrong author'],
    [
      [
        {
          ...receipt,
          log_url: 'https://github.com/owner/repo/actions/runs/457',
        },
        failed,
      ],
      'another run',
    ],
    [[receipt, failed, { state: 'success' }], 'hidden success'],
  ] as const)(
    'does not promise eligibility when the audit trail is unusable (%j, %s)',
    (statuses, _reason) => {
      expect(() => load([...statuses])).toThrow('RECOVERY_STATUS');
    },
  );
});
