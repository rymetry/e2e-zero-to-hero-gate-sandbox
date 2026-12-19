import { describe, expect, it } from 'vitest';
import {
  DEPLOY_MUTATING_JOB_NAMES,
  DEPLOY_RECORD_ENVIRONMENT,
  DEPLOY_RECORD_SCHEMA,
  DEPLOY_WORKFLOW_PATHS,
  deriveLiveDeploymentState,
  EXPECTED_WORKER_NAME,
  evaluateCloudflareRecovery,
  evaluateHoldIssue,
  evaluateManualDeployHoldGate,
  evaluateManualReconcileOverride,
  evaluateNormalPrRelease,
  evaluateStopConfirmation,
  formatSuccessStatusDescription,
  GITHUB_ACTIONS_APP_ID,
  isSha40,
  PHASE_CF_DISPATCH_STARTED,
  PHASE_PRE_FENCE,
  parseCanonicalPrMemo,
  parseCloudflareApiList,
  parseDeploymentPayload,
  parseStrictIsoMs,
  parseStructuredKeyValues,
  REQUIRED_CHECK_NAME,
  resolveExplicitDecisionTimestamp,
  selectHighestEligibleCommit,
  validateRollbackTarget,
  validateStaticAssetsWranglerConfig,
  verifyArtifactManifestBinding,
  verifyReferencedEvidence,
} from './deploy-gate.mjs';

const REPO = 'rymetry/e2e-zero-to-hero';
const OWNERS = ['rymetry'];

const SHA_D0 = '0'.repeat(40);
const SHA_A = '1'.repeat(40);
const SHA_B = '2'.repeat(40);
const SHA_B_HEAD = 'b'.repeat(40);
const SHA_C = '3'.repeat(40);
const SHA_C_HEAD = 'c'.repeat(40);
const SHA_D = '4'.repeat(40);
const SHA_D_HEAD = 'd'.repeat(40);
const SHA_E = '5'.repeat(40);
const SHA_E_HEAD = 'e'.repeat(40);
const TREE_1 = 'a'.repeat(40);
const TREE_2 = 'f'.repeat(40);
const CHAIN = [SHA_D0, SHA_A, SHA_B, SHA_C, SHA_D, SHA_E];

function isAncestorInChain(anc: string, desc: string): boolean | null {
  const ai = CHAIN.indexOf(anc);
  const di = CHAIN.indexOf(desc);
  if (ai === -1 || di === -1) return null;
  return ai <= di;
}

function makePrBody({
  desc = 'Update docs',
  lastDep = SHA_A,
  base = SHA_A,
  head = SHA_B_HEAD,
  holdEventId = 'CE_RELEASE_2',
  impact = '運用スクリプトのみ',
  evidence = 'CI pass ([run](https://github.com/rymetry/e2e-zero-to-hero/actions/runs/9001))',
  unverified = 'なし',
  decision = '公開可能',
}: Partial<{
  desc: string;
  lastDep: string;
  base: string;
  head: string;
  holdEventId: string;
  impact: string;
  evidence: string;
  unverified: string;
  decision: string;
}> = {}) {
  return [
    '## 変更内容',
    '',
    desc,
    '',
    '### 差分検証メモ',
    '',
    '| 項目 | 内容 |',
    '| --- | --- |',
    `| 前回配信 SHA | \`${lastDep}\` |`,
    `| base SHA | \`${base}\` |`,
    `| head SHA | \`${head}\` |`,
    `| 保留解除基準 | \`${holdEventId}\` |`,
    `| 影響範囲と選定理由 | ${impact} |`,
    `| 確認結果・証跡リンク | ${evidence} |`,
    `| 未検証の必須項目と理由 | ${unverified} |`,
    `| 公開前判定 | ${decision} |`,
    '',
    '## 関連 Issue',
    '',
    'Refs #77',
  ].join('\n');
}

function makeReleasedHold(
  id = 'CE_RELEASE_2',
  createdAt = '2026-12-19T02:00:00Z',
) {
  return evaluateHoldIssue(
    {
      repo: REPO,
      number: 99,
      isPullRequest: false,
      author: 'rymetry',
      state: 'CLOSED',
      stateReason: 'COMPLETED',
      latestClosedEvent: {
        id,
        createdAt,
        actor: 'rymetry',
        closer: null,
      },
    },
    { expectedRepo: REPO, expectedIssueNumber: 99, owners: OWNERS },
  );
}

function makeLiveState(
  sha = SHA_A,
  cfDeployedAt = '2026-12-19T01:00:00Z',
  extraDeployments: Parameters<typeof deriveLiveDeploymentState>[0] = [],
) {
  return deriveLiveDeploymentState([
    {
      databaseId: 100,
      environment: DEPLOY_RECORD_ENVIRONMENT,
      sha,
      payload: {
        schema: DEPLOY_RECORD_SCHEMA,
        deployMode: 'forward',
        deployRequestId: 'fwd-100',
        targetSha: sha,
        cfDeployedAt,
      },
      latestState: 'SUCCESS',
      latestDescription: formatSuccessStatusDescription({
        cfDeployedAt,
        cfVersionId: 'ver-a',
        cfDeploymentId: 'dep-a',
      }),
    },
    ...extraDeployments,
  ]);
}

describe('parseStrictIsoMs / isSha40 / parseStructuredKeyValues', () => {
  it('厳格な ISO 時刻と 40 桁 SHA のみ受理する', () => {
    expect(parseStrictIsoMs('2026-12-19T02:00:00Z')).toBe(
      Date.parse('2026-12-19T02:00:00Z'),
    );
    expect(parseStrictIsoMs('2026-12-19')).toBeNull();
    expect(parseStrictIsoMs('not-a-date')).toBeNull();
    expect(parseStrictIsoMs(null)).toBeNull();

    expect(isSha40(SHA_A)).toBe(true);
    expect(isSha40('1'.repeat(39))).toBe(false);
    expect(isSha40('A'.repeat(40))).toBe(false);
  });

  it('構造化メッセージの重複キーや不正トークンを拒否する', () => {
    expect(
      parseStructuredKeyValues('v1 deployRequestId=req-1 targetSha=abc'),
    ).toEqual({
      ok: true,
      fields: { deployRequestId: 'req-1', targetSha: 'abc' },
    });
    expect(
      parseStructuredKeyValues('deployRequestId=req-1 deployRequestId=req-2'),
    ).toEqual({ ok: false, reason: 'DUPLICATE_KEY' });
    expect(parseStructuredKeyValues('deployRequestId=')).toEqual({
      ok: false,
      reason: 'MALFORMED_TOKEN',
    });
    expect(parseStructuredKeyValues('   ')).toEqual({
      ok: false,
      reason: 'MESSAGE_EMPTY',
    });
    expect(parseStructuredKeyValues('bad$key=1')).toEqual({
      ok: false,
      reason: 'INVALID_KEY',
    });

    const doubleEncoded = JSON.stringify(
      JSON.stringify({ schema: DEPLOY_RECORD_SCHEMA, targetSha: SHA_A }),
    );
    expect(parseDeploymentPayload(doubleEncoded)).toEqual({
      schema: DEPLOY_RECORD_SCHEMA,
      targetSha: SHA_A,
    });
    expect(parseDeploymentPayload('[]')).toBeNull();
    expect(parseDeploymentPayload('{invalid')).toBeNull();
  });

  it('exports stable release-gate protocol constants', () => {
    expect(DEPLOY_RECORD_ENVIRONMENT).toBe('production-release');
    expect(DEPLOY_RECORD_SCHEMA).toBe('deploy-record-v2');
    expect(REQUIRED_CHECK_NAME).toBe('check');
    expect(GITHUB_ACTIONS_APP_ID).toBe(15368);
    expect(EXPECTED_WORKER_NAME).toBe('e2e-zero-to-hero');
    expect(PHASE_PRE_FENCE).toBe('pre-fence');
    expect(PHASE_CF_DISPATCH_STARTED).toBe('cf-dispatch-started');
    expect(DEPLOY_WORKFLOW_PATHS).toEqual([
      '.github/workflows/deploy-production.yml',
      '.github/workflows/deploy-production-manual.yml',
    ]);
  });

  it('parseStrictIsoMs trims whitespace, accepts fractional seconds and numeric offsets, and rejects expanded years or invalid dates', () => {
    const baseMs = Date.parse('2026-12-19T02:00:00Z');
    expect(parseStrictIsoMs('  2026-12-19T02:00:00Z  ')).toBe(baseMs);
    expect(parseStrictIsoMs('2026-12-19T02:00:00.123Z')).toBe(baseMs + 123);
    expect(parseStrictIsoMs('2026-12-19T11:00:00+09:00')).toBe(baseMs);
    expect(parseStrictIsoMs('2026-12-19T02:00:00-05:30')).toBe(
      Date.parse('2026-12-19T07:30:00Z'),
    );

    expect(parseStrictIsoMs('+002026-12-19T02:00:00Z')).toBeNull();
    expect(parseStrictIsoMs('2026-12-19T02:00:00Z+09:00')).toBeNull();
    expect(parseStrictIsoMs('2026-13-45T99:99:99Z')).toBeNull();
    expect(parseStrictIsoMs(1700000000000)).toBeNull();
  });

  it('isSha40 rejects leading/trailing characters and non-string objects whose toString looks like a SHA', () => {
    expect(isSha40(`x${SHA_A}`)).toBe(false);
    expect(isSha40(`${SHA_A}x`)).toBe(false);
    expect(isSha40(null)).toBe(false);
    expect(isSha40({ toString: () => SHA_A })).toBe(false);
  });

  it('parseDeploymentPayload handles objects, rejects triple-encoded strings, primitives, and null', () => {
    const plain = { schema: 'deploy-record-v2', targetSha: SHA_A };
    expect(parseDeploymentPayload(plain)).toEqual(plain);
    expect(parseDeploymentPayload(JSON.stringify(plain))).toEqual(plain);

    const tripleEncoded = JSON.stringify(JSON.stringify(JSON.stringify(plain)));
    expect(parseDeploymentPayload(tripleEncoded)).toBeNull();
    expect(parseDeploymentPayload(null)).toBeNull();
    expect(parseDeploymentPayload('null')).toBeNull();
    expect(parseDeploymentPayload(123)).toBeNull();
    expect(parseDeploymentPayload('123')).toBeNull();
    expect(parseDeploymentPayload('')).toBeNull();
    expect(parseDeploymentPayload('   ')).toBeNull();
  });

  it('parseStructuredKeyValues rejects non-strings, leading equals, and bare tokens while handling repeated whitespace', () => {
    expect(parseStructuredKeyValues(null)).toEqual({
      ok: false,
      reason: 'MESSAGE_NOT_STRING',
    });
    expect(parseStructuredKeyValues(42)).toEqual({
      ok: false,
      reason: 'MESSAGE_NOT_STRING',
    });
    expect(parseStructuredKeyValues('=value')).toEqual({
      ok: false,
      reason: 'MALFORMED_TOKEN',
    });
    expect(parseStructuredKeyValues('baretoken')).toEqual({
      ok: false,
      reason: 'MALFORMED_TOKEN',
    });
    expect(
      parseStructuredKeyValues('v1   deployRequestId=req-1\t  targetSha=abc'),
    ).toEqual({
      ok: true,
      fields: { deployRequestId: 'req-1', targetSha: 'abc' },
    });
  });

  it('formatSuccessStatusDescription trims cfDeployedAt, validates each argument, and enforces the 140-character boundary', () => {
    expect(
      formatSuccessStatusDescription({
        cfDeployedAt: '  2026-12-19T02:00:00Z  ',
        cfVersionId: 'ver-1',
        cfDeploymentId: 'dep-1',
      }),
    ).toBe('v1 at=2026-12-19T02:00:00Z ver=ver-1 dep=dep-1');

    expect(() =>
      formatSuccessStatusDescription({
        cfDeployedAt: '2026-12-19',
        cfVersionId: 'ver-1',
        cfDeploymentId: 'dep-1',
      }),
    ).toThrow('無効な cfDeployedAt です: 2026-12-19');

    for (const badVersion of [null as unknown as string, '', 'ver 1']) {
      expect(() =>
        formatSuccessStatusDescription({
          cfDeployedAt: '2026-12-19T02:00:00Z',
          cfVersionId: badVersion,
          cfDeploymentId: 'dep-1',
        }),
      ).toThrow(`無効な cfVersionId です: ${badVersion}`);
    }

    for (const badDep of [null as unknown as string, '', 'dep 1']) {
      expect(() =>
        formatSuccessStatusDescription({
          cfDeployedAt: '2026-12-19T02:00:00Z',
          cfVersionId: 'ver-1',
          cfDeploymentId: badDep,
        }),
      ).toThrow(`無効な cfDeploymentId です: ${badDep}`);
    }

    // 'v1 at=2026-12-19T02:00:00Z ver= dep=' は 36 文字なので 52 + 52 でちょうど 140 文字
    const exact140 = formatSuccessStatusDescription({
      cfDeployedAt: '2026-12-19T02:00:00Z',
      cfVersionId: 'v'.repeat(52),
      cfDeploymentId: 'd'.repeat(52),
    });
    expect(exact140).toHaveLength(140);
    expect(exact140).toBe(
      `v1 at=2026-12-19T02:00:00Z ver=${'v'.repeat(52)} dep=${'d'.repeat(52)}`,
    );

    expect(() =>
      formatSuccessStatusDescription({
        cfDeployedAt: '2026-12-19T02:00:00Z',
        cfVersionId: 'v'.repeat(53),
        cfDeploymentId: 'd'.repeat(52),
      }),
    ).toThrow(
      'Deployment Status description が 140 文字上限を超えました (141 文字)',
    );
  });
});

describe('evaluateHoldIssue & evaluateStopConfirmation', () => {
  it('直接クローズ（closer === null）のみ RELEASED とし、Closes # 自動クローズや不正 Issue は配信停止にする', () => {
    const released = makeReleasedHold();
    expect(released.kind).toBe('RELEASED');
    expect(released.blocksDeploy).toBe(false);
    expect(released.holdEventId).toBe('CE_RELEASE_2');

    const autoClosed = evaluateHoldIssue(
      {
        repo: REPO,
        number: 99,
        isPullRequest: false,
        author: 'rymetry',
        state: 'CLOSED',
        stateReason: 'COMPLETED',
        latestClosedEvent: {
          id: 'CE_AUTO',
          createdAt: '2026-12-19T02:00:00Z',
          actor: 'rymetry',
          closer: { __typename: 'PullRequest' },
        },
      },
      { expectedRepo: REPO, expectedIssueNumber: 99, owners: OWNERS },
    );
    expect(autoClosed.kind).toBe('CLOSED_UNTRUSTED');
    expect(autoClosed.blocksDeploy).toBe(true);

    const fetchErr = evaluateHoldIssue(
      { fetchError: true },
      { expectedRepo: REPO, expectedIssueNumber: 99, owners: OWNERS },
    );
    expect(fetchErr.kind).toBe('INVALID_OR_UNAVAILABLE');
    expect(fetchErr.blocksDeploy).toBe(true);

    const wrongPr = evaluateHoldIssue(
      {
        repo: REPO,
        number: 99,
        isPullRequest: true,
        author: 'rymetry',
        state: 'OPEN',
      },
      { expectedRepo: REPO, expectedIssueNumber: 99, owners: OWNERS },
    );
    expect(wrongPr.kind).toBe('INVALID_OR_UNAVAILABLE');
  });

  it('停止確認は管理 Issue 不正で STOP_INDETERMINATE、同 run 別ジョブは除外せず自分の (runId, jobId) のみ除外する', () => {
    const invalidHold = evaluateHoldIssue(
      { fetchError: true },
      { expectedRepo: REPO, expectedIssueNumber: 99, owners: OWNERS },
    );
    expect(
      evaluateStopConfirmation({
        holdState: invalidHold,
        deployments: [],
        activeDeployJobs: [],
      }).status,
    ).toBe('STOP_INDETERMINATE');

    const openHold = evaluateHoldIssue(
      {
        repo: REPO,
        number: 99,
        isPullRequest: false,
        author: 'rymetry',
        state: 'OPEN',
      },
      { expectedRepo: REPO, expectedIssueNumber: 99, owners: OWNERS },
    );

    // 同じ runId=500 でも別 jobId=2 は除外しない
    const siblingJobInSameRun = evaluateStopConfirmation({
      holdState: openHold,
      deployments: [],
      activeDeployJobs: [
        {
          workflowPath: DEPLOY_WORKFLOW_PATHS[1],
          runId: 500,
          jobId: 1,
          jobName: 'deploy',
          status: 'in_progress',
        },
        {
          workflowPath: DEPLOY_WORKFLOW_PATHS[1],
          runId: 500,
          jobId: 2,
          jobName: 'deploy',
          status: 'in_progress',
        },
      ],
      excludeSelf: { runId: 500, jobId: 1 },
    });
    expect(siblingJobInSameRun.status).toBe('STOP_PENDING_IN_FLIGHT');
    expect(siblingJobInSameRun.otherActiveJobs).toHaveLength(1);

    // 別 workflow の active deploy ジョブがある場合も STOP_PENDING_IN_FLIGHT
    const otherWorkflowJob = evaluateStopConfirmation({
      holdState: openHold,
      deployments: [],
      activeDeployJobs: [
        {
          workflowPath: DEPLOY_WORKFLOW_PATHS[0],
          runId: 499,
          jobId: 9,
          jobName: 'deploy',
          status: 'in_progress',
        },
        {
          workflowPath: DEPLOY_WORKFLOW_PATHS[1],
          runId: 500,
          jobId: 1,
          jobName: 'deploy',
          status: 'in_progress',
        },
      ],
      excludeSelf: { runId: 500, jobId: 1 },
    });
    expect(otherWorkflowJob.status).toBe('STOP_PENDING_IN_FLIGHT');

    // 未確定 Deployment がある場合も STOP_PENDING_IN_FLIGHT
    const unresolvedDep = evaluateStopConfirmation({
      holdState: openHold,
      deployments: [
        {
          databaseId: 888,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          payload: { schema: DEPLOY_RECORD_SCHEMA },
          latestState: 'queued',
        },
      ],
      activeDeployJobs: [
        {
          workflowPath: DEPLOY_WORKFLOW_PATHS[1],
          runId: 500,
          jobId: 1,
          jobName: 'deploy',
          status: 'in_progress',
        },
      ],
      excludeSelf: { runId: 500, jobId: 1 },
    });
    expect(unresolvedDep.status).toBe('STOP_PENDING_IN_FLIGHT');
    expect(unresolvedDep.unresolvedDeploymentIds).toEqual([888]);

    // 正しい Issue が OPEN・未確定 0・自ジョブ以外の実行中 0 のみ STOP_CONFIRMED
    const confirmed = evaluateStopConfirmation({
      holdState: openHold,
      deployments: [
        {
          databaseId: 889,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          payload: { schema: DEPLOY_RECORD_SCHEMA },
          latestState: 'success',
        },
      ],
      activeDeployJobs: [
        {
          workflowPath: DEPLOY_WORKFLOW_PATHS[1],
          runId: 500,
          jobId: 1,
          jobName: 'deploy',
          status: 'in_progress',
        },
      ],
      excludeSelf: { runId: 500, jobId: 1 },
    });
    expect(confirmed.status).toBe('STOP_CONFIRMED');
  });

  it('evaluateHoldIssue validates every availability, metadata, OPEN, RELEASED, and CLOSED_UNTRUSTED clause with exact fields', () => {
    const opts = {
      expectedRepo: REPO,
      expectedIssueNumber: 99,
      owners: OWNERS,
    };
    const unavailableExpected = {
      kind: 'INVALID_OR_UNAVAILABLE',
      blocksDeploy: true,
      reason: 'HOLD_ISSUE_UNAVAILABLE',
      holdEventId: null,
      holdReleasedAt: null,
      holdReleasedMs: null,
    };
    expect(evaluateHoldIssue(null, opts)).toEqual(unavailableExpected);
    expect(evaluateHoldIssue(undefined, opts)).toEqual(unavailableExpected);
    expect(
      evaluateHoldIssue(
        {
          fetchError: true,
          repo: REPO,
          number: 99,
          isPullRequest: false,
          author: 'rymetry',
          state: 'OPEN',
        },
        opts,
      ),
    ).toEqual(unavailableExpected);

    const baseClosedIssue = {
      fetchError: false,
      repo: REPO,
      number: 99,
      isPullRequest: false,
      author: 'rymetry',
      state: 'closed',
      stateReason: 'completed',
      latestClosedEvent: {
        id: '  CE_RELEASE_2  ',
        createdAt: '  2026-12-19T02:00:00Z  ',
        actor: 'rymetry',
        closer: null,
      },
    };
    expect(evaluateHoldIssue(baseClosedIssue, opts)).toEqual({
      kind: 'RELEASED',
      blocksDeploy: false,
      reason: 'HOLD_RELEASED',
      holdEventId: 'CE_RELEASE_2',
      holdReleasedAt: '2026-12-19T02:00:00Z',
      holdReleasedMs: Date.parse('2026-12-19T02:00:00Z'),
    });

    const invalidExpected = {
      kind: 'INVALID_OR_UNAVAILABLE',
      blocksDeploy: true,
      reason: 'HOLD_ISSUE_INVALID',
      holdEventId: null,
      holdReleasedAt: null,
      holdReleasedMs: null,
    };
    for (const badMeta of [
      { isPullRequest: true },
      { repo: 'other-org/e2e-zero-to-hero' },
      { number: 100 },
      { author: null },
      { author: 'outsider' },
    ]) {
      expect(
        evaluateHoldIssue({ ...baseClosedIssue, ...badMeta }, opts),
      ).toEqual(invalidExpected);
    }

    expect(
      evaluateHoldIssue({ ...baseClosedIssue, state: 'open' }, opts),
    ).toEqual({
      kind: 'OPEN',
      blocksDeploy: true,
      reason: 'HOLD_OPEN',
      holdEventId: null,
      holdReleasedAt: null,
      holdReleasedMs: null,
    });

    const untrustedExpected = {
      kind: 'CLOSED_UNTRUSTED',
      blocksDeploy: true,
      reason: 'HOLD_CLOSED_UNTRUSTED',
      holdEventId: null,
      holdReleasedAt: null,
      holdReleasedMs: null,
    };
    const validEvent = baseClosedIssue.latestClosedEvent;
    for (const badClosed of [
      { state: null },
      { state: 'UNKNOWN' },
      { stateReason: 'NOT_PLANNED' },
      { stateReason: null },
      { latestClosedEvent: null },
      { latestClosedEvent: { ...validEvent, id: null } },
      { latestClosedEvent: { ...validEvent, id: '' } },
      { latestClosedEvent: { ...validEvent, id: '   ' } },
      { latestClosedEvent: { ...validEvent, actor: null } },
      { latestClosedEvent: { ...validEvent, actor: 'outsider' } },
      {
        latestClosedEvent: {
          ...validEvent,
          closer: { __typename: 'PullRequest' },
        },
      },
      { latestClosedEvent: { ...validEvent, createdAt: 'not-iso' } },
    ]) {
      expect(
        evaluateHoldIssue({ ...baseClosedIssue, ...badClosed }, opts),
      ).toEqual(untrustedExpected);
    }
  });

  it('evaluateStopConfirmation handles fetch errors, CLOSED_UNTRUSTED, RELEASED, deployment/job filters, and excludeSelf boundaries', () => {
    const opts = {
      expectedRepo: REPO,
      expectedIssueNumber: 99,
      owners: OWNERS,
    };
    const openHold = evaluateHoldIssue(
      {
        repo: REPO,
        number: 99,
        isPullRequest: false,
        author: 'rymetry',
        state: 'OPEN',
      },
      opts,
    );
    const releasedHold = makeReleasedHold();
    const unavailableHold = evaluateHoldIssue({ fetchError: true }, opts);
    const untrustedHold = evaluateHoldIssue(
      {
        repo: REPO,
        number: 99,
        isPullRequest: false,
        author: 'rymetry',
        state: 'CLOSED',
        stateReason: 'NOT_PLANNED',
        latestClosedEvent: null,
      },
      opts,
    );

    expect(
      evaluateStopConfirmation({
        holdState: unavailableHold,
        deployments: [],
        activeDeployJobs: [],
      }),
    ).toEqual({
      status: 'STOP_INDETERMINATE',
      reason: 'HOLD_ISSUE_UNAVAILABLE',
      unresolvedDeploymentIds: [],
      otherActiveJobs: [],
    });

    expect(
      evaluateStopConfirmation({
        holdState: untrustedHold,
        deployments: [],
        activeDeployJobs: [],
      }),
    ).toEqual({
      status: 'STOP_INDETERMINATE',
      reason: 'HOLD_CLOSED_UNTRUSTED',
      unresolvedDeploymentIds: [],
      otherActiveJobs: [],
    });

    expect(
      evaluateStopConfirmation({
        holdState: openHold,
        deployments: [],
        deploymentsFetchError: true,
        activeDeployJobs: [],
      }),
    ).toEqual({
      status: 'STOP_INDETERMINATE',
      reason: 'STATE_FETCH_ERROR',
      unresolvedDeploymentIds: [],
      otherActiveJobs: [],
    });

    expect(
      evaluateStopConfirmation({
        holdState: releasedHold,
        deployments: [],
        deploymentsFetchError: true,
        activeDeployJobs: [],
      }),
    ).toEqual({
      status: 'STOP_INDETERMINATE',
      reason: 'STATE_FETCH_ERROR',
      unresolvedDeploymentIds: [],
      otherActiveJobs: [],
    });

    expect(
      evaluateStopConfirmation({
        holdState: openHold,
        deployments: [],
        activeDeployJobs: [],
        jobsFetchError: true,
      }),
    ).toEqual({
      status: 'STOP_INDETERMINATE',
      reason: 'STATE_FETCH_ERROR',
      unresolvedDeploymentIds: [],
      otherActiveJobs: [],
    });

    expect(
      evaluateStopConfirmation({
        holdState: releasedHold,
        deployments: [],
        activeDeployJobs: [],
      }),
    ).toEqual({
      status: 'NOT_ON_HOLD',
      reason: 'HOLD_RELEASED',
      unresolvedDeploymentIds: [],
      otherActiveJobs: [],
    });

    // 未確定 4 状態（null / in_progress / queued / pending）を個別に検出
    for (const [id, latestState] of [
      [101, null],
      [102, 'IN_PROGRESS'],
      [103, 'QUEUED'],
      [104, 'PENDING'],
    ] as const) {
      expect(
        evaluateStopConfirmation({
          holdState: openHold,
          deployments: [
            {
              databaseId: id,
              environment: 'production-release',
              payload: { schema: 'deploy-record-v2' },
              latestState,
            },
          ],
          activeDeployJobs: [],
        }),
      ).toEqual({
        status: 'STOP_PENDING_IN_FLIGHT',
        reason: 'IN_FLIGHT_DEPLOY_EXISTS',
        unresolvedDeploymentIds: [id],
        otherActiveJobs: [],
      });
    }

    // 別環境・別スキーマ・payload null・終端状態・非配信ワークフロー・完了ジョブは無視して STOP_CONFIRMED
    expect(
      evaluateStopConfirmation({
        holdState: openHold,
        deployments: [
          {
            databaseId: 201,
            environment: 'preview',
            payload: { schema: 'deploy-record-v2' },
            latestState: 'in_progress',
          },
          {
            databaseId: 202,
            environment: 'production-release',
            payload: { schema: 'deploy-record-v1' },
            latestState: 'in_progress',
          },
          {
            databaseId: 203,
            environment: 'production-release',
            payload: null,
            latestState: 'in_progress',
          },
          {
            databaseId: 204,
            environment: 'production-release',
            payload: { schema: 'deploy-record-v2' },
            latestState: 'failure',
          },
        ],
        activeDeployJobs: [
          {
            workflowPath: '.github/workflows/ci.yml',
            runId: 600,
            jobId: 10,
            jobName: 'check',
            status: 'in_progress',
          },
          {
            workflowPath: '.github/workflows/deploy-production.yml',
            runId: 601,
            jobId: 11,
            jobName: 'deploy',
            status: 'completed',
          },
        ],
      }),
    ).toEqual({
      status: 'STOP_CONFIRMED',
      reason: 'HOLD_OPEN_AND_NO_IN_FLIGHT',
      unresolvedDeploymentIds: [],
      otherActiveJobs: [],
    });

    // excludeSelf === null のとき対象ワークフロー 2 本の実行中ジョブをすべて保持する
    const activeAutoJob = {
      workflowPath: '.github/workflows/deploy-production.yml',
      runId: 700,
      jobId: 1,
      jobName: 'deploy',
      status: 'IN_PROGRESS',
    };
    const activeManualJob = {
      workflowPath: '.github/workflows/deploy-production-manual.yml',
      runId: 701,
      jobId: 1,
      jobName: 'rollback',
      status: 'IN_PROGRESS',
    };
    expect(
      evaluateStopConfirmation({
        holdState: openHold,
        deployments: [],
        activeDeployJobs: [activeAutoJob, activeManualJob],
        excludeSelf: null,
      }),
    ).toEqual({
      status: 'STOP_PENDING_IN_FLIGHT',
      reason: 'IN_FLIGHT_DEPLOY_EXISTS',
      unresolvedDeploymentIds: [],
      otherActiveJobs: [activeAutoJob, activeManualJob],
    });

    // 別 runId で同じ jobId=1 のジョブは除外しない
    expect(
      evaluateStopConfirmation({
        holdState: openHold,
        deployments: [],
        activeDeployJobs: [activeAutoJob, activeManualJob],
        excludeSelf: { runId: 701, jobId: 1 },
      }),
    ).toEqual({
      status: 'STOP_PENDING_IN_FLIGHT',
      reason: 'IN_FLIGHT_DEPLOY_EXISTS',
      unresolvedDeploymentIds: [],
      otherActiveJobs: [activeAutoJob],
    });
  });
});

describe('deriveLiveDeploymentState', () => {
  it('Cloudflare 実配信時刻のみで稼働版を並べ、遅延補完で後退せず、時刻欠損時はフェイルクローズする', () => {
    const state = deriveLiveDeploymentState([
      {
        databaseId: 200,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        sha: SHA_A,
        payload: {
          schema: DEPLOY_RECORD_SCHEMA,
          deployMode: 'forward',
          deployRequestId: 'fwd-a',
          targetSha: SHA_A,
        },
        latestState: 'SUCCESS',
        latestDescription: formatSuccessStatusDescription({
          cfDeployedAt: '2026-12-19T01:00:00Z', // 古い実配信（ID が大きく後から補完）
          cfVersionId: 'ver-a',
          cfDeploymentId: 'dep-a',
        }),
      },
      {
        databaseId: 150,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        sha: SHA_B,
        payload: {
          schema: DEPLOY_RECORD_SCHEMA,
          deployMode: 'forward',
          deployRequestId: 'fwd-b',
          targetSha: SHA_B,
        },
        latestState: 'SUCCESS',
        latestDescription: formatSuccessStatusDescription({
          cfDeployedAt: '2026-12-19T02:00:00Z', // 新しい実配信
          cfVersionId: 'ver-b',
          cfDeploymentId: 'dep-b',
        }),
      },
      // 別環境（Environment 自動生成など）は無視する
      {
        databaseId: 999,
        environment: 'production',
        sha: SHA_C,
        payload: {},
        latestState: 'SUCCESS',
        latestDescription: '',
      },
    ]);
    expect(state.ok).toBe(true);
    expect(state.lastDeployed?.sha).toBe(SHA_B);

    // cfDeployedAt が欠損した success レコードは GitHub 時刻で代用せず失敗する
    const missingCfTime = deriveLiveDeploymentState([
      {
        databaseId: 300,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        sha: SHA_A,
        payload: {
          schema: DEPLOY_RECORD_SCHEMA,
          deployMode: 'forward',
          deployRequestId: 'fwd-missing',
          targetSha: SHA_A,
        },
        latestState: 'SUCCESS',
        latestDescription: 'manual success without cfDeployedAt',
      },
    ]);
    expect(missingCfTime.ok).toBe(false);
    expect(missingCfTime.reason).toBe('MISSING_OR_INVALID_CF_DEPLOYED_AT');
  });

  it('deriveLiveDeploymentState tracks unresolved states, validates SHAs, handles baseline fallback, breaks ties by databaseId, and isolates lastRollback', () => {
    expect(deriveLiveDeploymentState([])).toEqual({
      ok: true,
      reason: 'OK',
      lastDeployed: null,
      lastRollback: null,
      unresolved: [],
      succeeded: [],
    });

    // 未確定 4 状態・無視対象（別環境・別スキーマ・payload null・failure）・同刻 databaseId タイブレーク・rollback 分離
    const mixed = deriveLiveDeploymentState([
      {
        databaseId: 10,
        environment: 'production-release',
        sha: SHA_A,
        payload: { schema: 'deploy-record-v2', targetSha: SHA_A },
        latestState: null,
      },
      {
        databaseId: 11,
        environment: 'production-release',
        sha: SHA_A,
        payload: { schema: 'deploy-record-v2', targetSha: SHA_A },
        latestState: 'IN_PROGRESS',
      },
      {
        databaseId: 12,
        environment: 'production-release',
        sha: SHA_A,
        payload: { schema: 'deploy-record-v2', targetSha: SHA_A },
        latestState: 'QUEUED',
      },
      {
        databaseId: 13,
        environment: 'production-release',
        sha: SHA_A,
        payload: { schema: 'deploy-record-v2', targetSha: SHA_A },
        latestState: 'PENDING',
      },
      {
        databaseId: 14,
        environment: 'production-release',
        sha: SHA_A,
        payload: { schema: 'deploy-record-v2', targetSha: SHA_A },
        latestState: 'FAILURE',
      },
      {
        databaseId: 15,
        environment: 'other-env',
        sha: SHA_E,
        payload: { schema: 'deploy-record-v2', targetSha: SHA_E },
        latestState: 'SUCCESS',
        latestDescription: formatSuccessStatusDescription({
          cfDeployedAt: '2026-12-19T09:00:00Z',
          cfVersionId: 'ver-e',
          cfDeploymentId: 'dep-e',
        }),
      },
      {
        databaseId: 16,
        environment: 'production-release',
        sha: SHA_E,
        payload: { schema: 'deploy-record-v1', targetSha: SHA_E },
        latestState: 'SUCCESS',
        latestDescription: formatSuccessStatusDescription({
          cfDeployedAt: '2026-12-19T09:00:00Z',
          cfVersionId: 'ver-e',
          cfDeploymentId: 'dep-e',
        }),
      },
      {
        databaseId: 17,
        environment: 'production-release',
        sha: SHA_E,
        payload: null,
        latestState: 'SUCCESS',
        latestDescription: formatSuccessStatusDescription({
          cfDeployedAt: '2026-12-19T09:00:00Z',
          cfVersionId: 'ver-e',
          cfDeploymentId: 'dep-e',
        }),
      },
      {
        databaseId: 210,
        environment: 'production-release',
        sha: SHA_A,
        payload: {
          schema: 'deploy-record-v2',
          deployMode: 'rollback',
          deployRequestId: 'rb-210',
          targetSha: SHA_A,
          rollbackFromSha: SHA_D,
          rollbackToVersionId: 'ver-a',
        },
        latestState: 'SUCCESS',
        latestDescription: formatSuccessStatusDescription({
          cfDeployedAt: '2026-12-19T02:00:00Z',
          cfVersionId: 'ver-a',
          cfDeploymentId: 'dep-rb-210',
        }),
      },
      {
        databaseId: 205,
        environment: 'production-release',
        sha: SHA_B,
        payload: {
          schema: 'deploy-record-v2',
          deployMode: 'forward',
          deployRequestId: 'fwd-205',
          targetSha: SHA_B,
        },
        latestState: 'SUCCESS',
        latestDescription: formatSuccessStatusDescription({
          cfDeployedAt: '2026-12-19T02:00:00Z',
          cfVersionId: 'ver-b',
          cfDeploymentId: 'dep-205',
        }),
      },
      {
        databaseId: 300,
        environment: 'production-release',
        sha: SHA_D0,
        payload: {
          schema: 'deploy-record-v2',
          targetSha: SHA_D0,
        },
        latestState: 'SUCCESS',
        latestDescription: 'v1 at=2026-12-19T01:00:00Z',
      },
      {
        databaseId: 180,
        environment: 'production-release',
        sha: SHA_C,
        payload: {
          schema: 'deploy-record-v2',
          deployMode: 'forward',
          deployRequestId: 'fwd-180',
          targetSha: SHA_C,
        },
        latestState: 'SUCCESS',
        latestDescription: formatSuccessStatusDescription({
          cfDeployedAt: '2026-12-19T03:00:00Z',
          cfVersionId: 'ver-c',
          cfDeploymentId: 'dep-180',
        }),
      },
    ]);
    expect(mixed.ok).toBe(true);
    expect(mixed.reason).toBe('OK');
    expect(mixed.unresolved.map((d) => d.databaseId)).toEqual([10, 11, 12, 13]);
    expect(mixed.succeeded?.map((d) => d.databaseId)).toEqual([
      300, 205, 210, 180,
    ]);
    expect(mixed.succeeded?.[0]).toEqual({
      databaseId: 300,
      sha: SHA_D0,
      deployMode: 'unknown',
      deployRequestId: '',
      rollbackFromSha: null,
      rollbackToVersionId: null,
      cfVersionId: null,
      cfDeploymentId: null,
      cfDeployedAt: '2026-12-19T01:00:00Z',
      cfDeployedMs: Date.parse('2026-12-19T01:00:00Z'),
    });
    expect(mixed.lastDeployed?.databaseId).toBe(180);
    expect(mixed.lastDeployed?.cfVersionId).toBe('ver-c');
    expect(mixed.lastDeployed?.cfDeploymentId).toBe('dep-180');
    expect(mixed.lastRollback).toEqual({
      databaseId: 210,
      sha: SHA_A,
      deployMode: 'rollback',
      deployRequestId: 'rb-210',
      rollbackFromSha: SHA_D,
      rollbackToVersionId: 'ver-a',
      cfVersionId: 'ver-a',
      cfDeploymentId: 'dep-rb-210',
      cfDeployedAt: '2026-12-19T02:00:00Z',
      cfDeployedMs: Date.parse('2026-12-19T02:00:00Z'),
    });

    // forward のみの場合 lastRollback は null
    const forwardOnly = makeLiveState(SHA_A);
    expect(forwardOnly.ok).toBe(true);
    expect(forwardOnly.lastRollback).toBeNull();

    // baseline のみ description 欠損時に payload.cfDeployedAt へフォールバックできる
    const baseline = deriveLiveDeploymentState([
      {
        databaseId: 400,
        environment: 'production-release',
        sha: SHA_A,
        payload: {
          schema: 'deploy-record-v2',
          deployMode: 'baseline',
          deployRequestId: 'base-400',
          targetSha: SHA_A,
          cfDeployedAt: '2026-12-19T00:30:00Z',
        },
        latestState: 'SUCCESS',
        latestDescription: null,
      },
    ]);
    expect(baseline.ok).toBe(true);
    expect(baseline.lastDeployed).toEqual({
      databaseId: 400,
      sha: SHA_A,
      deployMode: 'baseline',
      deployRequestId: 'base-400',
      rollbackFromSha: null,
      rollbackToVersionId: null,
      cfVersionId: null,
      cfDeploymentId: null,
      cfDeployedAt: '2026-12-19T00:30:00Z',
      cfDeployedMs: Date.parse('2026-12-19T00:30:00Z'),
    });

    // forward は payload.cfDeployedAt があっても description の at= がなければ拒否する
    expect(
      deriveLiveDeploymentState([
        {
          databaseId: 401,
          environment: 'production-release',
          sha: SHA_A,
          payload: {
            schema: 'deploy-record-v2',
            deployMode: 'forward',
            deployRequestId: 'fwd-401',
            targetSha: SHA_A,
            cfDeployedAt: '2026-12-19T00:30:00Z',
          },
          latestState: 'SUCCESS',
          latestDescription: '',
        },
      ]),
    ).toEqual({
      ok: false,
      reason: 'MISSING_OR_INVALID_CF_DEPLOYED_AT',
      lastDeployed: null,
      lastRollback: null,
      unresolved: [],
    });

    // baseline でも payload.cfDeployedAt が欠損していれば拒否する
    expect(
      deriveLiveDeploymentState([
        {
          databaseId: 402,
          environment: 'production-release',
          sha: SHA_A,
          payload: {
            schema: 'deploy-record-v2',
            deployMode: 'baseline',
            deployRequestId: 'base-402',
            targetSha: SHA_A,
            cfDeployedAt: null,
          },
          latestState: 'SUCCESS',
          latestDescription: null,
        },
      ]),
    ).toEqual({
      ok: false,
      reason: 'MISSING_OR_INVALID_CF_DEPLOYED_AT',
      lastDeployed: null,
      lastRollback: null,
      unresolved: [],
    });

    // forward でも description の at= が不正 ISO なら拒否する
    expect(
      deriveLiveDeploymentState([
        {
          databaseId: 405,
          environment: 'production-release',
          sha: SHA_A,
          payload: {
            schema: 'deploy-record-v2',
            deployMode: 'forward',
            targetSha: SHA_A,
          },
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=not-iso ver=v1 dep=d1',
        },
      ]),
    ).toEqual({
      ok: false,
      reason: 'MISSING_OR_INVALID_CF_DEPLOYED_AT',
      lastDeployed: null,
      lastRollback: null,
      unresolved: [],
    });

    // 不正 SHA や targetSha 不一致は INVALID_SUCCESS_DEPLOYMENT_SHA でフェイルクローズする
    expect(
      deriveLiveDeploymentState([
        {
          databaseId: 403,
          environment: 'production-release',
          sha: 'not-a-sha',
          payload: {
            schema: 'deploy-record-v2',
            deployMode: 'forward',
            targetSha: 'not-a-sha',
          },
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T01:00:00Z',
        },
      ]),
    ).toEqual({
      ok: false,
      reason: 'INVALID_SUCCESS_DEPLOYMENT_SHA',
      lastDeployed: null,
      lastRollback: null,
      unresolved: [],
    });

    expect(
      deriveLiveDeploymentState([
        {
          databaseId: 404,
          environment: 'production-release',
          sha: SHA_A,
          payload: {
            schema: 'deploy-record-v2',
            deployMode: 'forward',
            targetSha: SHA_B,
          },
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T01:00:00Z',
        },
      ]),
    ).toEqual({
      ok: false,
      reason: 'INVALID_SUCCESS_DEPLOYMENT_SHA',
      lastDeployed: null,
      lastRollback: null,
      unresolved: [],
    });
  });
});

describe('parseCanonicalPrMemo & resolveExplicitDecisionTimestamp', () => {
  it('証跡リンク表示名や誤字訂正だけでは再判定時刻を進めず、明示的な再判定（新規・保留→可能・最新解除ID更新）のみ有効にする', () => {
    const tuple = {
      holdEventId: 'CE_RELEASE_2',
      baseSha: SHA_A,
      headSha: SHA_B_HEAD,
      lastDeployedSha: SHA_A,
    };

    // 1. 解除前に既に同じ 5 タプルだった PR の「確認結果・証跡リンク」表示名だけを解除後に変更 -> 時刻は作成時刻のまま
    const beforeBody = makePrBody({
      evidence:
        '[旧表示](https://github.com/rymetry/e2e-zero-to-hero/actions/runs/9001)',
    });
    const afterRenameOnly = makePrBody({
      evidence:
        '[新表示](https://github.com/rymetry/e2e-zero-to-hero/actions/runs/9001)',
    });
    const linkRenameRes = resolveExplicitDecisionTimestamp({
      repoFullName: REPO,
      body: afterRenameOnly,
      createdAt: '2026-12-19T01:30:00Z',
      lastEditedAt: '2026-12-19T02:10:00Z',
      mergedAt: '2026-12-19T02:20:00Z',
      author: 'rymetry',
      editor: 'rymetry',
      editsTotalCount: 2,
      edits: [
        {
          createdAt: '2026-12-19T02:10:00Z',
          deletedAt: null,
          editor: 'rymetry',
          diff: afterRenameOnly,
        },
        {
          createdAt: '2026-12-19T01:30:00Z',
          deletedAt: null,
          editor: 'rymetry',
          diff: beforeBody,
        },
      ],
      owners: OWNERS,
      expectedTuple: tuple,
    });
    expect(linkRenameRes.ok).toBe(true);
    if (linkRenameRes.ok) {
      expect(linkRenameRes.decisionEstablishedAt).toBe('2026-12-19T01:30:00Z');
    }

    // 2. 解除前は旧解除 ID (CE_RELEASE_1) → 解除後に最新 CE_RELEASE_2 へ明示更新 → 成立時刻は更新時刻になる
    const oldHoldIdBody = makePrBody({ holdEventId: 'CE_RELEASE_1' });
    const newHoldIdBody = makePrBody({ holdEventId: 'CE_RELEASE_2' });
    const explicitUpdateRes = resolveExplicitDecisionTimestamp({
      repoFullName: REPO,
      body: newHoldIdBody,
      createdAt: '2026-12-19T01:30:00Z',
      lastEditedAt: '2026-12-19T02:10:00Z',
      mergedAt: '2026-12-19T02:20:00Z',
      author: 'rymetry',
      editor: 'rymetry',
      editsTotalCount: 2,
      edits: [
        {
          createdAt: '2026-12-19T02:10:00Z',
          deletedAt: null,
          editor: 'rymetry',
          diff: newHoldIdBody,
        },
        {
          createdAt: '2026-12-19T01:30:00Z',
          deletedAt: null,
          editor: 'rymetry',
          diff: oldHoldIdBody,
        },
      ],
      owners: OWNERS,
      expectedTuple: tuple,
    });
    expect(explicitUpdateRes.ok).toBe(true);
    if (explicitUpdateRes.ok) {
      expect(explicitUpdateRes.decisionEstablishedAt).toBe(
        '2026-12-19T02:10:00Z',
      );
    }

    // 3. 公開保留 → 公開可能への変更後に誤字修正をしても、成立時刻は公開可能へ変えた時刻のまま
    const holdBody = makePrBody({ decision: '公開保留（確認中）' });
    const releasableBody = makePrBody({ desc: 'Tpyo', decision: '公開可能' });
    const typoFixedBody = makePrBody({ desc: 'Typo', decision: '公開可能' });
    const holdToReleasable = resolveExplicitDecisionTimestamp({
      repoFullName: REPO,
      body: typoFixedBody,
      createdAt: '2026-12-19T01:30:00Z',
      lastEditedAt: '2026-12-19T02:15:00Z',
      mergedAt: '2026-12-19T02:20:00Z',
      author: 'rymetry',
      editor: 'rymetry',
      editsTotalCount: 3,
      edits: [
        {
          createdAt: '2026-12-19T02:15:00Z',
          deletedAt: null,
          editor: 'rymetry',
          diff: typoFixedBody,
        },
        {
          createdAt: '2026-12-19T02:10:00Z',
          deletedAt: null,
          editor: 'rymetry',
          diff: releasableBody,
        },
        {
          createdAt: '2026-12-19T01:30:00Z',
          deletedAt: null,
          editor: 'rymetry',
          diff: holdBody,
        },
      ],
      owners: OWNERS,
      expectedTuple: tuple,
    });
    expect(holdToReleasable.ok).toBe(true);
    if (holdToReleasable.ok) {
      expect(holdToReleasable.decisionEstablishedAt).toBe(
        '2026-12-19T02:10:00Z',
      );
    }

    // 4. マージ後編集・履歴削除・非オーナー編集はすべて拒否
    expect(
      resolveExplicitDecisionTimestamp({
        repoFullName: REPO,
        body: newHoldIdBody,
        createdAt: '2026-12-19T02:05:00Z',
        lastEditedAt: '2026-12-19T02:20:00Z', // 境界同時刻
        mergedAt: '2026-12-19T02:20:00Z',
        author: 'rymetry',
        editor: 'rymetry',
        editsTotalCount: 1,
        edits: [
          {
            createdAt: '2026-12-19T02:20:00Z',
            deletedAt: null,
            editor: 'rymetry',
            diff: newHoldIdBody,
          },
        ],
        owners: OWNERS,
        expectedTuple: tuple,
      }),
    ).toEqual({ ok: false, reason: 'EDITED_AT_OR_AFTER_MERGE' });

    expect(
      resolveExplicitDecisionTimestamp({
        repoFullName: REPO,
        body: newHoldIdBody,
        createdAt: '2026-12-19T02:05:00Z',
        lastEditedAt: '2026-12-19T02:10:00Z',
        mergedAt: '2026-12-19T02:20:00Z',
        author: 'rymetry',
        editor: 'rymetry',
        editsTotalCount: 1,
        edits: [
          {
            createdAt: '2026-12-19T02:10:00Z',
            deletedAt: '2026-12-19T02:12:00Z',
            editor: 'rymetry',
            diff: newHoldIdBody,
          },
        ],
        owners: OWNERS,
        expectedTuple: tuple,
      }),
    ).toEqual({ ok: false, reason: 'EDIT_REVISION_DELETED' });
  });

  it('複数の ### 差分検証メモ見出しや重複行を拒否し、証跡コメント ID / Actions run URL を抽出する', () => {
    const body = makePrBody({
      evidence:
        '詳細 #issuecomment-501 と https://github.com/rymetry/e2e-zero-to-hero/actions/runs/7777',
    });
    const parsed = parseCanonicalPrMemo(body, REPO);
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.memo) {
      expect(parsed.memo.evidenceRefs).toEqual([
        { kind: 'comment', commentId: 501, repo: REPO },
        { kind: 'run', runId: 7777, repo: REPO },
      ]);
    }
    expect(parseCanonicalPrMemo(`${body}\n\n### 差分検証メモ\n`, REPO)).toEqual(
      { ok: false, reason: 'MULTIPLE_MEMO_SECTIONS' },
    );
  });

  it('parseCanonicalPrMemo enforces empty/missing/duplicate guards, table syntax boundaries, backtick trimming, and same-repo deduplicated refs', () => {
    expect(parseCanonicalPrMemo(null, REPO)).toEqual({
      ok: false,
      reason: 'EMPTY_PR_BODY',
    });
    expect(parseCanonicalPrMemo('', REPO)).toEqual({
      ok: false,
      reason: 'EMPTY_PR_BODY',
    });
    expect(parseCanonicalPrMemo('   \n\t  ', REPO)).toEqual({
      ok: false,
      reason: 'EMPTY_PR_BODY',
    });

    for (const missingHeading of [
      '## 変更内容\n本文のみ',
      'prefix ### 差分検証メモ\n| 項目 | 内容 |\n',
      '### 差分検証メモ（補足）\n| 項目 | 内容 |\n',
    ]) {
      expect(parseCanonicalPrMemo(missingHeading, REPO)).toEqual({
        ok: false,
        reason: 'MISSING_MEMO_SECTION',
      });
    }

    // 見出し行の連続空白・末尾空白・直後テーブル・インデント行・不正行無視・サブ表のヘッダ/区切りスキップ・次見出しでの打ち切り
    const richBody = [
      '###  差分検証メモ   ',
      '注記 ## 途中見出しは区切りにしない',
      '| 項目 | 内容 |',
      '| -  -  - | --- |',
      `  | 前回配信 SHA | \` ${SHA_A} \` |  `,
      `| base SHA | \`${SHA_A}\` |`,
      `| head SHA | \`${SHA_B_HEAD}\` |`,
      '| 保留解除基準 | ` CE_RELEASE_2 ` |',
      '| 影響範囲と選定理由 | `a` と `b` |',
      '| 確認結果・証跡リンク | 変更 `foo` |',
      '| 未検証の必須項目と理由 | なし |',
      '| 公開前判定 | 公開可能 |',
      '| 項目だけ |',
      '| 前回配信 SHA | 末尾パイプなし',
      'x前回配信 SHA | 先頭パイプなし |',
      '| 項目 | 補足 |',
      '| -  -  - | --- |',
      '| 補足確認 | OK |',
      '## 次のセクション',
      '| 公開前判定 | 公開保留 |',
    ].join('\n');
    const richParsed = parseCanonicalPrMemo(richBody, REPO);
    expect(richParsed).toEqual({
      ok: true,
      memo: {
        lastDeployedSha: SHA_A,
        baseSha: SHA_A,
        headSha: SHA_B_HEAD,
        holdEventId: 'CE_RELEASE_2',
        impactSummary: '`a` と `b`',
        evidenceCell: '変更 `foo`',
        unverifiedCell: 'なし',
        decision: '公開可能',
        evidenceRefs: [],
        externalEvidenceUrls: [],
      },
    });

    // 表のない空メモセクションは 8 項目すべて空文字・証跡 0 件で返す
    expect(parseCanonicalPrMemo('### 差分検証メモ\n\nメモのみ', REPO)).toEqual({
      ok: true,
      memo: {
        lastDeployedSha: '',
        baseSha: '',
        headSha: '',
        holdEventId: '',
        impactSummary: '',
        evidenceCell: '',
        unverifiedCell: '',
        decision: '',
        evidenceRefs: [],
        externalEvidenceUrls: [],
      },
    });

    // 重複行と、先頭/末尾に -- を含む通常キーの重複は DUPLICATE_MEMO_ROW で拒否する
    expect(
      parseCanonicalPrMemo(
        '### 差分検証メモ\n| 公開前判定 | 公開可能 |\n| 公開前判定 | 公開可能 |',
        REPO,
      ),
    ).toEqual({ ok: false, reason: 'DUPLICATE_MEMO_ROW' });
    expect(
      parseCanonicalPrMemo(
        '### 差分検証メモ\n| --注記 | A |\n| --注記 | B |',
        REPO,
      ),
    ).toEqual({ ok: false, reason: 'DUPLICATE_MEMO_ROW' });
    expect(
      parseCanonicalPrMemo(
        '### 差分検証メモ\n| 注記-- | A |\n| 注記-- | B |',
        REPO,
      ),
    ).toEqual({ ok: false, reason: 'DUPLICATE_MEMO_ROW' });

    // フル URL（pull/issues）・短縮参照・run URL の重複排除と別リポジトリ除外
    const refsBody = makePrBody({
      evidence: [
        `https://github.com/${REPO}/pull/80#issuecomment-1234`,
        `https://github.com/${REPO}/pull/80#issuecomment-1234`,
        `https://github.com/${REPO}/issues/99#issuecomment-5678`,
        'https://github.com/other/repo/pull/1#issuecomment-9999',
        '#issuecomment-1234',
        '#issuecomment-501',
        '#issuecomment-501',
        `https://github.com/${REPO}/actions/runs/7777`,
        `https://github.com/${REPO}/actions/runs/7777`,
        'https://github.com/other/repo/actions/runs/8888',
      ].join(' '),
    });
    const refsParsed = parseCanonicalPrMemo(refsBody, REPO);
    expect(refsParsed.ok).toBe(true);
    if (refsParsed.ok && refsParsed.memo) {
      expect(refsParsed.memo.evidenceRefs).toEqual([
        { kind: 'comment', commentId: 1234, repo: REPO },
        { kind: 'comment', commentId: 5678, repo: REPO },
        { kind: 'comment', commentId: 501, repo: REPO },
        { kind: 'run', runId: 7777, repo: REPO },
      ]);
      expect(refsParsed.memo.externalEvidenceUrls).toEqual([
        'https://github.com/other/repo/pull/1#issuecomment-9999',
        'https://github.com/other/repo/actions/runs/8888',
      ]);
    }
  });

  it('resolveExplicitDecisionTimestamp enforces every author/editor/timestamp/history guard and exact tuple transitions', () => {
    const tuple = {
      holdEventId: 'CE_RELEASE_2',
      baseSha: SHA_A,
      headSha: SHA_B_HEAD,
      lastDeployedSha: SHA_A,
    };
    const validBody = makePrBody();
    const baseInput = {
      repoFullName: REPO,
      body: validBody,
      createdAt: '2026-12-19T02:05:00Z',
      lastEditedAt: null as string | null,
      mergedAt: '2026-12-19T02:20:00Z',
      author: 'rymetry' as string | null,
      editor: null as string | null,
      edits: [] as {
        createdAt: string | null;
        deletedAt: string | null;
        editor: string | null;
        diff: string | null;
      }[],
      editsTotalCount: 0,
      owners: OWNERS,
      expectedTuple: tuple,
    };

    // 未編集 PR は createdAt をそのまま返す（境界 1 秒前も通過）
    expect(
      resolveExplicitDecisionTimestamp({
        ...baseInput,
        createdAt: '2026-12-19T02:19:59Z',
      }),
    ).toEqual({
      ok: true,
      reason: 'UNEDITED_CREATED_AT',
      decisionEstablishedAt: '2026-12-19T02:19:59Z',
      decisionEstablishedMs: Date.parse('2026-12-19T02:19:59Z'),
    });

    // 作成者・編集者・時刻・履歴のフェイルクローズ
    expect(
      resolveExplicitDecisionTimestamp({ ...baseInput, author: null }),
    ).toEqual({ ok: false, reason: 'UNTRUSTED_AUTHOR' });
    expect(
      resolveExplicitDecisionTimestamp({ ...baseInput, author: 'outsider' }),
    ).toEqual({ ok: false, reason: 'UNTRUSTED_AUTHOR' });
    expect(
      resolveExplicitDecisionTimestamp({ ...baseInput, editor: 'outsider' }),
    ).toEqual({ ok: false, reason: 'UNTRUSTED_EDITOR' });
    expect(
      resolveExplicitDecisionTimestamp({ ...baseInput, createdAt: 'bad' }),
    ).toEqual({ ok: false, reason: 'INVALID_PR_TIMESTAMPS' });
    expect(
      resolveExplicitDecisionTimestamp({ ...baseInput, mergedAt: 'bad' }),
    ).toEqual({ ok: false, reason: 'INVALID_PR_TIMESTAMPS' });
    expect(
      resolveExplicitDecisionTimestamp({
        ...baseInput,
        createdAt: '2026-12-19T02:20:00Z',
      }),
    ).toEqual({ ok: false, reason: 'CREATED_AT_OR_AFTER_MERGE' });
    expect(
      resolveExplicitDecisionTimestamp({
        ...baseInput,
        lastEditedAt: 'bad-date',
      }),
    ).toEqual({ ok: false, reason: 'EDITED_AT_OR_AFTER_MERGE' });
    expect(
      resolveExplicitDecisionTimestamp({ ...baseInput, editsTotalCount: 1.5 }),
    ).toEqual({ ok: false, reason: 'UNPROVABLE_EDIT_HISTORY' });
    expect(
      resolveExplicitDecisionTimestamp({ ...baseInput, editsTotalCount: 1 }),
    ).toEqual({ ok: false, reason: 'UNPROVABLE_EDIT_HISTORY' });

    const oneEdit = {
      createdAt: '2026-12-19T02:10:00Z',
      deletedAt: null,
      editor: 'rymetry',
      diff: validBody,
    };
    expect(
      resolveExplicitDecisionTimestamp({
        ...baseInput,
        lastEditedAt: '2026-12-19T02:10:00Z',
        editor: 'rymetry',
        editsTotalCount: 1,
        edits: [{ ...oneEdit, editor: null }],
      }),
    ).toEqual({ ok: false, reason: 'UNTRUSTED_EDIT_HISTORY' });
    expect(
      resolveExplicitDecisionTimestamp({
        ...baseInput,
        lastEditedAt: '2026-12-19T02:10:00Z',
        editor: 'rymetry',
        editsTotalCount: 1,
        edits: [{ ...oneEdit, editor: 'outsider' }],
      }),
    ).toEqual({ ok: false, reason: 'UNTRUSTED_EDIT_HISTORY' });
    expect(
      resolveExplicitDecisionTimestamp({
        ...baseInput,
        lastEditedAt: '2026-12-19T02:10:00Z',
        editor: 'rymetry',
        editsTotalCount: 1,
        edits: [{ ...oneEdit, createdAt: 'not-iso' }],
      }),
    ).toEqual({ ok: false, reason: 'POST_MERGE_EDIT' });
    // lastEditedAt がマージ前でも edit.createdAt がマージ同時刻なら POST_MERGE_EDIT
    expect(
      resolveExplicitDecisionTimestamp({
        ...baseInput,
        lastEditedAt: '2026-12-19T02:10:00Z',
        editor: 'rymetry',
        editsTotalCount: 1,
        edits: [{ ...oneEdit, createdAt: '2026-12-19T02:20:00Z' }],
      }),
    ).toEqual({ ok: false, reason: 'POST_MERGE_EDIT' });
    expect(
      resolveExplicitDecisionTimestamp({
        ...baseInput,
        lastEditedAt: '2026-12-19T02:10:00Z',
        editor: 'rymetry',
        editsTotalCount: 1,
        edits: [{ ...oneEdit, diff: null }],
      }),
    ).toEqual({ ok: false, reason: 'UNPROVABLE_EDIT_DIFF' });

    expect(
      resolveExplicitDecisionTimestamp({
        ...baseInput,
        body: makePrBody({ decision: '公開保留' }),
      }),
    ).toEqual({ ok: false, reason: 'DECISION_TUPLE_MISMATCH' });

    // 3 件のスナップショットのうち最新（chronological.at(-1)）のみ不一致なら EDIT_SNAPSHOT_MISMATCH
    expect(
      resolveExplicitDecisionTimestamp({
        ...baseInput,
        lastEditedAt: '2026-12-19T02:15:00Z',
        editor: 'rymetry',
        editsTotalCount: 3,
        edits: [
          {
            createdAt: '2026-12-19T02:15:00Z',
            deletedAt: null,
            editor: 'rymetry',
            diff: makePrBody({ decision: '公開保留' }),
          },
          {
            createdAt: '2026-12-19T02:10:00Z',
            deletedAt: null,
            editor: 'rymetry',
            diff: validBody,
          },
          {
            createdAt: '2026-12-19T02:06:00Z',
            deletedAt: null,
            editor: 'rymetry',
            diff: makePrBody({ decision: '公開保留' }),
          },
        ],
      }),
    ).toEqual({ ok: false, reason: 'EDIT_SNAPSHOT_MISMATCH' });

    // 初期本文からタプル成立済みなら createdAt（初回 edit 時刻とは別値）を返す
    expect(
      resolveExplicitDecisionTimestamp({
        ...baseInput,
        createdAt: '2026-12-19T01:25:00Z',
        lastEditedAt: '2026-12-19T02:10:00Z',
        editor: 'rymetry',
        editsTotalCount: 2,
        edits: [
          {
            createdAt: '2026-12-19T02:10:00Z',
            deletedAt: null,
            editor: 'rymetry',
            diff: makePrBody({ desc: 'Updated prose' }),
          },
          {
            createdAt: '2026-12-19T01:30:00Z',
            deletedAt: null,
            editor: 'rymetry',
            diff: validBody,
          },
        ],
      }),
    ).toEqual({
      ok: true,
      reason: 'INITIAL_BODY_ESTABLISHED',
      decisionEstablishedAt: '2026-12-19T01:25:00Z',
      decisionEstablishedMs: Date.parse('2026-12-19T01:25:00Z'),
    });

    // 初回ドラフト（メモなし）および baseSha / headSha / lastDeployedSha 各項目の更新で EXPLICIT_DECISION_UPDATE
    for (const priorBody of [
      '初期ドラフト（メモなし）',
      makePrBody({ base: SHA_D0 }),
      makePrBody({ head: SHA_C_HEAD }),
      makePrBody({ lastDep: SHA_D0 }),
    ]) {
      expect(
        resolveExplicitDecisionTimestamp({
          ...baseInput,
          createdAt: '2026-12-19T01:25:00Z',
          lastEditedAt: '2026-12-19T02:10:00Z',
          editor: 'rymetry',
          editsTotalCount: 2,
          edits: [
            {
              createdAt: '2026-12-19T02:10:00Z',
              deletedAt: null,
              editor: 'rymetry',
              diff: validBody,
            },
            {
              createdAt: '2026-12-19T01:30:00Z',
              deletedAt: null,
              editor: 'rymetry',
              diff: priorBody,
            },
          ],
        }),
      ).toEqual({
        ok: true,
        reason: 'EXPLICIT_DECISION_UPDATE',
        decisionEstablishedAt: '2026-12-19T02:10:00Z',
        decisionEstablishedMs: Date.parse('2026-12-19T02:10:00Z'),
      });
    }
  });
});

describe('evaluateNormalPrRelease & selectHighestEligibleCommit', () => {
  const validEvidence = {
    commentsById: new Map(),
    runsById: new Map([
      [9001, { exists: true, status: 'completed', conclusion: 'success' }],
    ]),
  };

  function makeValidPr(overrides: Record<string, unknown> = {}) {
    return {
      number: 80,
      body: makePrBody(),
      createdAt: '2026-12-19T02:05:00Z',
      lastEditedAt: null,
      mergedAt: '2026-12-19T02:10:00Z',
      mergedBy: 'rymetry',
      mergeCommitSha: SHA_B,
      firstParentSha: SHA_A,
      baseSha: SHA_A,
      headSha: SHA_B_HEAD,
      mergeTreeSha: TREE_1,
      headTreeSha: TREE_1,
      author: 'rymetry',
      editor: null,
      edits: [],
      editsTotalCount: 0,
      requiredCheckPassed: true,
      ...overrides,
    };
  }

  it('適格な通常 PR（観点 18 公開時必須待ち含む）を許可し、古い base・tree 不一致・参照証跡消失を拒否する', () => {
    const hold = makeReleasedHold();
    const live = makeLiveState(SHA_A);

    const ok = evaluateNormalPrRelease({
      repoFullName: REPO,
      pr: makeValidPr({
        body: makePrBody({
          unverified: '観点 18（X-14・公開時必須）はデプロイ後に確認',
        }),
      }),
      evidenceContext: validEvidence,
      holdState: hold,
      liveState: live,
      isAncestorFn: isAncestorInChain,
      owners: OWNERS,
    });
    expect(ok.ok).toBe(true);

    // 隔離環境 PR #3 相当: 記録 base とマージ第一親が異なる（879c7ac vs 1aa5bc0）
    const staleBase = evaluateNormalPrRelease({
      repoFullName: REPO,
      pr: makeValidPr({
        mergeCommitSha: SHA_C,
        firstParentSha: SHA_B,
        baseSha: SHA_A,
        body: makePrBody({ base: SHA_A, head: SHA_B_HEAD }),
      }),
      evidenceContext: validEvidence,
      holdState: hold,
      liveState: live,
      isAncestorFn: isAncestorInChain,
      owners: OWNERS,
    });
    expect(staleBase.ok).toBe(false);
    expect(staleBase.reason).toBe('MERGE_FIRST_PARENT_MISMATCH');

    // tree 不一致を拒否
    const treeMismatch = evaluateNormalPrRelease({
      repoFullName: REPO,
      pr: makeValidPr({ mergeTreeSha: TREE_2 }),
      evidenceContext: validEvidence,
      holdState: hold,
      liveState: live,
      isAncestorFn: isAncestorInChain,
      owners: OWNERS,
    });
    expect(treeMismatch.ok).toBe(false);
    expect(treeMismatch.reason).toBe('MERGE_TREE_MISMATCH');

    // 参照コメントが消えたら古い別コメントへ戻らず即拒否
    const deletedRef = evaluateNormalPrRelease({
      repoFullName: REPO,
      pr: makeValidPr({
        body: makePrBody({ evidence: '証跡 #issuecomment-500' }),
      }),
      evidenceContext: {
        commentsById: new Map([
          [
            400,
            {
              exists: true,
              author: 'rymetry',
              editor: null,
              createdAt: '2026-12-19T02:01:00Z',
              lastEditedAt: null,
              edits: [],
              editsTotalCount: 0,
              body: '合格',
            },
          ],
          [500, { exists: false, body: null }],
        ]),
        runsById: new Map(),
      },
      holdState: hold,
      liveState: live,
      isAncestorFn: isAncestorInChain,
      owners: OWNERS,
    });
    expect(deletedRef.ok).toBe(false);
    expect(deletedRef.reason).toBe('EVIDENCE_COMMENT_MISSING');
  });

  it('切り戻し後の旧候補 D を「保留解除境界単独」と「切り戻し境界単独」で別々に拒否し、新累積 PR E を許可する', () => {
    // ケース A: 保留解除境界単独（lastRollback なし、mergedAt <= holdReleasedAt）
    const holdAfter = makeReleasedHold('CE_AFTER_RB', '2026-12-19T05:00:00Z');
    const liveA = makeLiveState(SHA_A, '2026-12-19T01:00:00Z');
    const rejectedByHold = evaluateNormalPrRelease({
      repoFullName: REPO,
      pr: makeValidPr({
        mergeCommitSha: SHA_D,
        firstParentSha: SHA_C,
        baseSha: SHA_C,
        headSha: SHA_D_HEAD,
        createdAt: '2026-12-19T02:10:00Z',
        mergedAt: '2026-12-19T03:00:00Z',
        body: makePrBody({
          lastDep: SHA_A,
          base: SHA_C,
          head: SHA_D_HEAD,
          holdEventId: 'CE_AFTER_RB',
        }),
      }),
      evidenceContext: validEvidence,
      holdState: holdAfter,
      liveState: liveA,
      isAncestorFn: isAncestorInChain,
      owners: OWNERS,
    });
    expect(rejectedByHold.ok).toBe(false);
    expect(rejectedByHold.reason).toBe('MERGED_BEFORE_HOLD_RELEASE');

    // ケース B: 切り戻し境界単独（保留解除境界は通過するが lastRollback が D を拒否）
    const holdEarly = makeReleasedHold('CE_EARLY', '2026-12-19T02:00:00Z');
    const liveAfterRollback = makeLiveState(SHA_A, '2026-12-19T01:00:00Z', [
      {
        databaseId: 250,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        sha: SHA_A,
        payload: {
          schema: DEPLOY_RECORD_SCHEMA,
          deployMode: 'rollback',
          deployRequestId: 'rb-250',
          targetSha: SHA_A,
          rollbackFromSha: SHA_D,
          rollbackToVersionId: 'ver-a',
        },
        latestState: 'SUCCESS',
        latestDescription: formatSuccessStatusDescription({
          cfDeployedAt: '2026-12-19T04:00:00Z',
          cfVersionId: 'ver-a',
          cfDeploymentId: 'dep-rb-a',
        }),
      },
    ]);
    const rejectedByRollbackOnly = evaluateNormalPrRelease({
      repoFullName: REPO,
      pr: makeValidPr({
        mergeCommitSha: SHA_D,
        firstParentSha: SHA_C,
        baseSha: SHA_C,
        headSha: SHA_D_HEAD,
        createdAt: '2026-12-19T02:10:00Z',
        mergedAt: '2026-12-19T03:00:00Z',
        body: makePrBody({
          lastDep: SHA_A,
          base: SHA_C,
          head: SHA_D_HEAD,
          holdEventId: 'CE_EARLY',
        }),
      }),
      evidenceContext: validEvidence,
      holdState: holdEarly,
      liveState: liveAfterRollback,
      isAncestorFn: isAncestorInChain,
      owners: OWNERS,
    });
    expect(rejectedByRollbackOnly.ok).toBe(false);
    expect(rejectedByRollbackOnly.reason).toBe('ROLLED_BACK_CANDIDATE');

    // ケース C: 切り戻し・解除後に新しい累積 PR E (A..E) は許可される
    const freshE = evaluateNormalPrRelease({
      repoFullName: REPO,
      pr: makeValidPr({
        mergeCommitSha: SHA_E,
        firstParentSha: SHA_D,
        baseSha: SHA_D,
        headSha: SHA_E_HEAD,
        createdAt: '2026-12-19T05:10:00Z',
        mergedAt: '2026-12-19T05:20:00Z',
        body: makePrBody({
          lastDep: SHA_A,
          base: SHA_D,
          head: SHA_E_HEAD,
          holdEventId: 'CE_AFTER_RB',
        }),
      }),
      evidenceContext: validEvidence,
      holdState: holdAfter,
      liveState: liveAfterRollback,
      isAncestorFn: isAncestorInChain,
      owners: OWNERS,
    });
    expect(freshE.ok).toBe(true);
  });

  it('共通選定ロジックは古い base を拒否し最新 base の通常 PR を選び、保留中未検証変更の Dependabot 経由配信も防ぐ', () => {
    const hold = makeReleasedHold();
    const live = makeLiveState(SHA_A);

    // [C(最新 base で適格), B(古い base で不適格)] -> C を選定
    const pickNormal = selectHighestEligibleCommit({
      repoFullName: REPO,
      commitsNewestFirst: [SHA_C, SHA_B],
      commitMap: new Map([
        [
          SHA_B,
          {
            kind: 'normal-pr',
            normalPr: makeValidPr({
              number: 81,
              mergeCommitSha: SHA_B,
              firstParentSha: SHA_A,
              baseSha: SHA_D0, // 古い base
              body: makePrBody({ base: SHA_D0, head: SHA_B_HEAD }),
            }),
            evidenceContext: validEvidence,
          },
        ],
        [
          SHA_C,
          {
            kind: 'normal-pr',
            normalPr: makeValidPr({
              number: 82,
              mergeCommitSha: SHA_C,
              firstParentSha: SHA_B,
              baseSha: SHA_B,
              headSha: SHA_C_HEAD,
              body: makePrBody({
                lastDep: SHA_A,
                base: SHA_B,
                head: SHA_C_HEAD,
              }),
            }),
            evidenceContext: validEvidence,
          },
        ],
      ]),
      holdState: hold,
      liveState: live,
      isAncestorFn: isAncestorInChain,
      owners: OWNERS,
    });
    expect(pickNormal.eligible).toBe(true);
    expect(pickNormal.targetSha).toBe(SHA_C);
    expect(pickNormal.prNumber).toBe(82);

    // 保留中マージの未検証通常 PR B の上に Dependabot PR C が載った場合は Dependabot 自動配信を拒否
    const blockedDepOverUnverified = selectHighestEligibleCommit({
      repoFullName: REPO,
      commitsNewestFirst: [SHA_C, SHA_B],
      commitMap: new Map([
        [
          SHA_B,
          {
            kind: 'normal-pr',
            normalPr: makeValidPr({
              number: 81,
              mergeCommitSha: SHA_B,
              createdAt: '2026-12-19T01:10:00Z',
              mergedAt: '2026-12-19T01:20:00Z', // 保留中にマージ
              body: makePrBody({ decision: '公開保留' }),
            }),
            evidenceContext: validEvidence,
          },
        ],
        [
          SHA_C,
          {
            kind: 'dependabot-pr',
            dependabot: {
              prNumber: 83,
              mergedAt: '2026-12-19T02:10:00Z',
              firstParentSha: SHA_B,
              baseSha: SHA_B,
              headSha: SHA_C_HEAD,
              mergeTreeSha: TREE_1,
              headTreeSha: TREE_1,
              requiredCheckPassed: true,
              policyEligible: true,
              policyReasonCode: 'NPM_ELIGIBLE',
            },
          },
        ],
      ]),
      holdState: hold,
      liveState: live,
      isAncestorFn: isAncestorInChain,
      owners: OWNERS,
    });
    expect(blockedDepOverUnverified.eligible).toBe(false);
    expect(blockedDepOverUnverified.reason).toBe(
      'UNVERIFIED_NON_DEPENDABOT_IN_RANGE',
    );
  });

  it('evaluateNormalPrRelease enforces all fail-closed preconditions, memo content checks, boundaries, and concurrent race rules', () => {
    const hold = makeReleasedHold();
    const openHold = evaluateHoldIssue(
      {
        repo: REPO,
        number: 99,
        isPullRequest: false,
        author: 'rymetry',
        state: 'OPEN',
      },
      { expectedRepo: REPO, expectedIssueNumber: 99, owners: OWNERS },
    );
    const unavailableHold = evaluateHoldIssue(
      { fetchError: true },
      { expectedRepo: REPO, expectedIssueNumber: 99, owners: OWNERS },
    );
    const live = makeLiveState(SHA_A);

    const run = (overrides: Record<string, unknown> = {}) =>
      evaluateNormalPrRelease({
        repoFullName: REPO,
        pr: makeValidPr(),
        evidenceContext: validEvidence,
        holdState: hold,
        liveState: live,
        isAncestorFn: isAncestorInChain,
        owners: OWNERS,
        ...overrides,
      });

    // 正常通過時の戻り値契約（expectedHoldEventId 一致含む）
    const eligible = run({ expectedHoldEventId: 'CE_RELEASE_2' });
    expect(eligible).toMatchObject({
      ok: true,
      reason: 'ELIGIBLE',
      intentionalSkip: false,
      decisionEstablishedAt: '2026-12-19T02:05:00Z',
      decisionEstablishedMs: Date.parse('2026-12-19T02:05:00Z'),
    });

    // 保留状態・expectedHoldEventId ドリフト・稼働状態前提
    expect(run({ holdState: openHold })).toEqual({
      ok: false,
      reason: 'HOLD_OPEN',
      intentionalSkip: true,
    });
    expect(run({ holdState: unavailableHold })).toEqual({
      ok: false,
      reason: 'HOLD_ISSUE_UNAVAILABLE',
      intentionalSkip: false,
    });
    expect(run({ expectedHoldEventId: 'CE_DRIFT' })).toEqual({
      ok: false,
      reason: 'HOLD_EVENT_ID_DRIFT',
      intentionalSkip: false,
    });
    expect(
      run({
        liveState: {
          ok: false,
          reason: 'MISSING_OR_INVALID_CF_DEPLOYED_AT',
          lastDeployed: null,
          lastRollback: null,
          unresolved: [],
        },
      }),
    ).toEqual({
      ok: false,
      reason: 'MISSING_OR_INVALID_CF_DEPLOYED_AT',
      intentionalSkip: false,
    });
    expect(run({ liveState: deriveLiveDeploymentState([]) })).toEqual({
      ok: false,
      reason: 'BASELINE_NOT_ESTABLISHED',
      intentionalSkip: false,
    });
    expect(
      run({
        liveState: makeLiveState(SHA_A, '2026-12-19T01:00:00Z', [
          {
            databaseId: 901,
            environment: 'production-release',
            sha: SHA_B,
            payload: { schema: 'deploy-record-v2', targetSha: SHA_B },
            latestState: 'queued',
          },
        ]),
      }),
    ).toEqual({
      ok: false,
      reason: 'UNRESOLVED_IN_FLIGHT_DEPLOYMENT',
      intentionalSkip: false,
    });

    // マージ SHA 形式チェック（4 項目を個別に違反）
    for (const badShas of [
      { mergeCommitSha: 'bad' },
      { baseSha: 'bad' },
      { headSha: 'bad' },
      { firstParentSha: null },
    ]) {
      expect(run({ pr: makeValidPr(badShas) })).toEqual({
        ok: false,
        reason: 'INVALID_MERGE_SHAS',
        intentionalSkip: false,
      });
    }

    // git 履歴欠損・既配信・マージ権限・CI チェック・第一親・ツリー・非子孫
    expect(run({ isAncestorFn: () => null })).toEqual({
      ok: false,
      reason: 'GIT_HISTORY_UNAVAILABLE',
      intentionalSkip: false,
    });
    expect(run({ liveState: makeLiveState(SHA_C) })).toEqual({
      ok: false,
      reason: 'ALREADY_SUPERSEDED',
      intentionalSkip: true,
    });
    expect(run({ pr: makeValidPr({ mergedBy: null }) })).toEqual({
      ok: false,
      reason: 'MERGED_BY_NOT_OWNER',
      intentionalSkip: false,
    });
    expect(run({ pr: makeValidPr({ mergedBy: 'outsider' }) })).toEqual({
      ok: false,
      reason: 'MERGED_BY_NOT_OWNER',
      intentionalSkip: false,
    });
    expect(run({ pr: makeValidPr({ requiredCheckPassed: false }) })).toEqual({
      ok: false,
      reason: 'REQUIRED_CI_CHECK_NOT_PASSED',
      intentionalSkip: false,
    });
    expect(run({ pr: makeValidPr({ firstParentSha: SHA_D0 }) })).toEqual({
      ok: false,
      reason: 'MERGE_FIRST_PARENT_MISMATCH',
      intentionalSkip: false,
    });
    expect(
      run({
        pr: makeValidPr({ mergeTreeSha: 'bad-tree', headTreeSha: 'bad-tree' }),
      }),
    ).toEqual({
      ok: false,
      reason: 'MERGE_TREE_MISMATCH',
      intentionalSkip: false,
    });
    expect(
      run({
        pr: makeValidPr({ mergeTreeSha: TREE_1, headTreeSha: TREE_2 }),
      }),
    ).toEqual({
      ok: false,
      reason: 'MERGE_TREE_MISMATCH',
      intentionalSkip: false,
    });
    expect(
      run({
        isAncestorFn: () => false,
      }),
    ).toEqual({
      ok: false,
      reason: 'NOT_DESCENDANT_OF_LAST_DEPLOYED',
      intentionalSkip: false,
    });

    // PR メモ構文・判定値・タプル項目・内容検証（validateMemoContent）
    expect(run({ pr: makeValidPr({ body: 'メモなし' }) })).toEqual({
      ok: false,
      reason: 'MISSING_MEMO_SECTION',
      intentionalSkip: false,
    });
    expect(
      run({
        pr: makeValidPr({ body: makePrBody({ decision: '公開保留（待機）' }) }),
      }),
    ).toEqual({
      ok: false,
      reason: 'PR_DECISION_HOLD',
      intentionalSkip: true,
    });
    expect(
      run({
        pr: makeValidPr({
          body: makePrBody({ decision: '要確認（公開保留）' }),
        }),
      }),
    ).toEqual({
      ok: false,
      reason: 'PR_DECISION_NOT_RELEASABLE',
      intentionalSkip: false,
    });
    expect(
      run({ pr: makeValidPr({ body: makePrBody({ holdEventId: 'CE_OLD' }) }) }),
    ).toEqual({
      ok: false,
      reason: 'HOLD_EVENT_ID_MISMATCH',
      intentionalSkip: false,
    });
    expect(
      run({ pr: makeValidPr({ body: makePrBody({ base: SHA_D0 }) }) }),
    ).toEqual({
      ok: false,
      reason: 'RECORDED_BASE_SHA_MISMATCH',
      intentionalSkip: false,
    });
    expect(
      run({ pr: makeValidPr({ body: makePrBody({ head: SHA_C_HEAD }) }) }),
    ).toEqual({
      ok: false,
      reason: 'RECORDED_HEAD_SHA_MISMATCH',
      intentionalSkip: false,
    });
    expect(
      run({ pr: makeValidPr({ body: makePrBody({ lastDep: 'not-sha' }) }) }),
    ).toEqual({
      ok: false,
      reason: 'RECORDED_LAST_DEPLOYED_SHA_INVALID',
      intentionalSkip: false,
    });

    for (const [fieldOverrides, expectedReason] of [
      [{ impact: '' }, 'IMPACT_SUMMARY_MISSING'],
      [{ impact: 'tbd' }, 'IMPACT_SUMMARY_MISSING'],
      [{ evidence: '' }, 'EVIDENCE_INVALID_OR_FAILED'],
      [{ evidence: '(未記入)' }, 'EVIDENCE_INVALID_OR_FAILED'],
      [{ evidence: 'todo: 後で確認' }, 'EVIDENCE_INVALID_OR_FAILED'],
      [{ unverified: '' }, 'UNVERIFIED_FIELD_MISSING'],
      [{ unverified: '例: なし' }, 'UNVERIFIED_FIELD_MISSING'],
      [{ unverified: '観点 12 未実施' }, 'REQUIRED_ITEMS_UNVERIFIED'],
      [{ unverified: '項目Aはなし' }, 'REQUIRED_ITEMS_UNVERIFIED'],
      [{ unverified: 'なし（残りあり）' }, 'REQUIRED_ITEMS_UNVERIFIED'],
    ] as const) {
      expect(
        run({ pr: makeValidPr({ body: makePrBody(fieldOverrides) }) }),
      ).toEqual({
        ok: false,
        reason: expectedReason,
        intentionalSkip: false,
      });
    }

    // 許容される未検証欄パターン（大文字 NONE・観点 18 空白あり/なし）
    for (const allowedUnverified of ['NONE', '観点 18 のみ', '観点18のみ']) {
      expect(
        run({
          pr: makeValidPr({
            body: makePrBody({ unverified: allowedUnverified }),
          }),
        }),
      ).toMatchObject({ ok: true, reason: 'ELIGIBLE', intentionalSkip: false });
    }

    // 判定時刻検証の失敗伝播と保留解除境界（=== を拒否・+1 秒を通過）
    expect(run({ pr: makeValidPr({ author: 'outsider' }) })).toEqual({
      ok: false,
      reason: 'UNTRUSTED_AUTHOR',
      intentionalSkip: false,
    });
    expect(
      run({
        pr: makeValidPr({
          createdAt: '2026-12-19T01:59:00Z',
          mergedAt: '2026-12-19T02:00:00Z',
        }),
      }),
    ).toEqual({
      ok: false,
      reason: 'MERGED_BEFORE_HOLD_RELEASE',
      intentionalSkip: true,
    });
    expect(
      run({
        pr: makeValidPr({
          createdAt: '2026-12-19T02:00:00Z',
          mergedAt: '2026-12-19T02:00:01Z',
        }),
      }),
    ).toEqual({
      ok: false,
      reason: 'DECISION_BEFORE_HOLD_RELEASE',
      intentionalSkip: false,
    });
    expect(
      run({
        pr: makeValidPr({
          createdAt: '2026-12-19T02:00:01Z',
          mergedAt: '2026-12-19T02:00:02Z',
        }),
      }),
    ).toMatchObject({ ok: true, reason: 'ELIGIBLE', intentionalSkip: false });

    // 切り戻し境界: 祖先一致のみ / 時刻境界一致のみ を個別に拒否
    const liveWithRollback = makeLiveState(SHA_A, '2026-12-19T01:00:00Z', [
      {
        databaseId: 260,
        environment: 'production-release',
        sha: SHA_A,
        payload: {
          schema: 'deploy-record-v2',
          deployMode: 'rollback',
          deployRequestId: 'rb-260',
          targetSha: SHA_A,
          rollbackFromSha: SHA_D,
          rollbackToVersionId: 'ver-a',
        },
        latestState: 'SUCCESS',
        latestDescription: formatSuccessStatusDescription({
          cfDeployedAt: '2026-12-19T04:00:00Z',
          cfVersionId: 'ver-a',
          cfDeploymentId: 'dep-rb-260',
        }),
      },
    ]);
    // 切り戻し時刻より後にマージされていても rollbackFromSha の祖先なら拒否
    expect(
      run({
        liveState: liveWithRollback,
        pr: makeValidPr({
          mergeCommitSha: SHA_D,
          firstParentSha: SHA_C,
          baseSha: SHA_C,
          headSha: SHA_D_HEAD,
          createdAt: '2026-12-19T04:05:00Z',
          mergedAt: '2026-12-19T04:10:00Z',
          body: makePrBody({ lastDep: SHA_A, base: SHA_C, head: SHA_D_HEAD }),
        }),
      }),
    ).toEqual({
      ok: false,
      reason: 'ROLLED_BACK_CANDIDATE',
      intentionalSkip: true,
    });
    // rollbackFromSha の祖先でなくても mergedAt === rb.cfDeployedAt なら拒否
    expect(
      run({
        liveState: liveWithRollback,
        pr: makeValidPr({
          mergeCommitSha: SHA_E,
          firstParentSha: SHA_D,
          baseSha: SHA_D,
          headSha: SHA_E_HEAD,
          createdAt: '2026-12-19T03:59:00Z',
          mergedAt: '2026-12-19T04:00:00Z',
          body: makePrBody({ lastDep: SHA_A, base: SHA_D, head: SHA_E_HEAD }),
        }),
      }),
    ).toEqual({
      ok: false,
      reason: 'ROLLED_BACK_CANDIDATE',
      intentionalSkip: true,
    });

    // 参照証跡欠損時は intentionalSkip: false
    expect(
      run({
        pr: makeValidPr({
          body: makePrBody({ evidence: '証跡 #issuecomment-999' }),
        }),
        evidenceContext: { commentsById: new Map(), runsById: new Map() },
      }),
    ).toEqual({
      ok: false,
      reason: 'EVIDENCE_COMMENT_MISSING',
      intentionalSkip: false,
    });

    // 並行競合（concurrentRaceOk）: 判定時刻より後に SHA_B が稼働完了した場合は通過
    const liveBAt0206 = makeLiveState(SHA_B, '2026-12-19T02:06:00Z');
    const racePr = makeValidPr({
      mergeCommitSha: SHA_C,
      firstParentSha: SHA_B,
      baseSha: SHA_B,
      headSha: SHA_C_HEAD,
      createdAt: '2026-12-19T02:05:00Z',
      mergedAt: '2026-12-19T02:10:00Z',
      body: makePrBody({ lastDep: SHA_A, base: SHA_B, head: SHA_C_HEAD }),
    });
    expect(run({ liveState: liveBAt0206, pr: racePr })).toMatchObject({
      ok: true,
      reason: 'ELIGIBLE',
      intentionalSkip: false,
    });

    // 並行競合の境界・前提違反（1 句ずつ違反して STALE_LAST_DEPLOYED_SHA を確認）
    // 1. cfDeployedMs === decisionEstablishedMs（同時刻は不可）
    expect(
      run({
        liveState: makeLiveState(SHA_B, '2026-12-19T02:05:00Z'),
        pr: racePr,
      }),
    ).toEqual({
      ok: false,
      reason: 'STALE_LAST_DEPLOYED_SHA',
      intentionalSkip: false,
    });
    // 2. memo.lastDeployedSha が live.sha の祖先でない（SHA_D は SHA_B より後）
    expect(
      run({
        liveState: liveBAt0206,
        pr: makeValidPr({
          mergeCommitSha: SHA_C,
          firstParentSha: SHA_B,
          baseSha: SHA_B,
          headSha: SHA_C_HEAD,
          createdAt: '2026-12-19T02:05:00Z',
          mergedAt: '2026-12-19T02:10:00Z',
          body: makePrBody({ lastDep: SHA_D, base: SHA_B, head: SHA_C_HEAD }),
        }),
      }),
    ).toEqual({
      ok: false,
      reason: 'STALE_LAST_DEPLOYED_SHA',
      intentionalSkip: false,
    });
    // 3. live.sha (SHA_B) が pr.baseSha (SHA_A) の祖先でない
    expect(
      run({
        liveState: liveBAt0206,
        pr: makeValidPr({
          mergeCommitSha: SHA_C,
          firstParentSha: SHA_A,
          baseSha: SHA_A,
          headSha: SHA_C_HEAD,
          createdAt: '2026-12-19T02:05:00Z',
          mergedAt: '2026-12-19T02:10:00Z',
          body: makePrBody({ lastDep: SHA_D0, base: SHA_A, head: SHA_C_HEAD }),
        }),
      }),
    ).toEqual({
      ok: false,
      reason: 'STALE_LAST_DEPLOYED_SHA',
      intentionalSkip: false,
    });
  });

  it('selectHighestEligibleCommit handles hold/live/empty guards, missing/non-PR commits, and pure Dependabot prefix rules', () => {
    const hold = makeReleasedHold();
    const openHold = evaluateHoldIssue(
      {
        repo: REPO,
        number: 99,
        isPullRequest: false,
        author: 'rymetry',
        state: 'OPEN',
      },
      { expectedRepo: REPO, expectedIssueNumber: 99, owners: OWNERS },
    );
    const unavailableHold = evaluateHoldIssue(
      { fetchError: true },
      { expectedRepo: REPO, expectedIssueNumber: 99, owners: OWNERS },
    );
    const live = makeLiveState(SHA_A);

    const makeDep = (overrides: Record<string, unknown> = {}) => ({
      prNumber: 83,
      mergedAt: '2026-12-19T02:10:00Z',
      firstParentSha: SHA_A,
      baseSha: SHA_A,
      headSha: SHA_B_HEAD,
      mergeTreeSha: TREE_1,
      headTreeSha: TREE_1,
      requiredCheckPassed: true,
      policyEligible: true,
      policyReasonCode: 'NPM_ELIGIBLE',
      ...overrides,
    });

    // 前提ガード（OPEN / 異常保留 / 稼働状態異常 / ベースライン未確立 / 未確定あり / 対象 0 件）
    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_B],
        commitMap: new Map(),
        holdState: openHold,
        liveState: live,
        isAncestorFn: isAncestorInChain,
        owners: OWNERS,
      }),
    ).toEqual({
      eligible: false,
      reason: 'HOLD_OPEN',
      intentionalSkip: true,
      targetSha: null,
      kind: null,
      prNumber: null,
      evaluations: [],
    });

    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_B],
        commitMap: new Map(),
        holdState: unavailableHold,
        liveState: live,
        isAncestorFn: isAncestorInChain,
        owners: OWNERS,
      }),
    ).toEqual({
      eligible: false,
      reason: 'HOLD_ISSUE_UNAVAILABLE',
      intentionalSkip: false,
      targetSha: null,
      kind: null,
      prNumber: null,
      evaluations: [],
    });

    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_B],
        commitMap: new Map(),
        holdState: hold,
        liveState: {
          ok: false,
          reason: 'MISSING_OR_INVALID_CF_DEPLOYED_AT',
          lastDeployed: null,
          lastRollback: null,
          unresolved: [],
        },
        isAncestorFn: isAncestorInChain,
        owners: OWNERS,
      }),
    ).toEqual({
      eligible: false,
      reason: 'MISSING_OR_INVALID_CF_DEPLOYED_AT',
      intentionalSkip: false,
      targetSha: null,
      kind: null,
      prNumber: null,
      evaluations: [],
    });

    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_B],
        commitMap: new Map(),
        holdState: hold,
        liveState: deriveLiveDeploymentState([]),
        isAncestorFn: isAncestorInChain,
        owners: OWNERS,
      }),
    ).toEqual({
      eligible: false,
      reason: 'BASELINE_NOT_ESTABLISHED',
      intentionalSkip: false,
      targetSha: null,
      kind: null,
      prNumber: null,
      evaluations: [],
    });

    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_B],
        commitMap: new Map(),
        holdState: hold,
        liveState: makeLiveState(SHA_A, '2026-12-19T01:00:00Z', [
          {
            databaseId: 902,
            environment: 'production-release',
            sha: SHA_B,
            payload: { schema: 'deploy-record-v2', targetSha: SHA_B },
            latestState: 'in_progress',
          },
        ]),
        isAncestorFn: isAncestorInChain,
        owners: OWNERS,
      }),
    ).toEqual({
      eligible: false,
      reason: 'UNRESOLVED_IN_FLIGHT_DEPLOYMENT',
      intentionalSkip: false,
      targetSha: null,
      kind: null,
      prNumber: null,
      evaluations: [],
    });

    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [],
        commitMap: new Map(),
        holdState: hold,
        liveState: live,
        isAncestorFn: isAncestorInChain,
        owners: OWNERS,
      }),
    ).toEqual({
      eligible: false,
      reason: 'NO_UNDEPLOYED_COMMITS',
      intentionalSkip: true,
      targetSha: null,
      kind: null,
      prNumber: null,
      evaluations: [],
    });

    // commitMap 欠損・other・不完全な normal-pr / dependabot-pr エントリの扱い
    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_B],
        commitMap: new Map(),
        holdState: hold,
        liveState: live,
        isAncestorFn: isAncestorInChain,
        owners: OWNERS,
      }),
    ).toEqual({
      eligible: false,
      reason: 'COMMIT_CONTEXT_MISSING',
      intentionalSkip: false,
      targetSha: null,
      kind: null,
      prNumber: null,
      evaluations: [
        {
          sha: SHA_B,
          kind: 'unknown',
          prNumber: null,
          eligible: false,
          reason: 'COMMIT_CONTEXT_MISSING',
          intentionalSkip: false,
        },
      ],
    });

    for (const incompleteEntry of [
      { kind: 'other' as const },
      { kind: 'normal-pr' as const, normalPr: makeValidPr() },
      { kind: 'normal-pr' as const, evidenceContext: validEvidence },
      { kind: 'dependabot-pr' as const },
    ]) {
      expect(
        selectHighestEligibleCommit({
          repoFullName: REPO,
          commitsNewestFirst: [SHA_B],
          commitMap: new Map([[SHA_B, incompleteEntry]]),
          holdState: hold,
          liveState: live,
          isAncestorFn: isAncestorInChain,
          owners: OWNERS,
        }),
      ).toEqual({
        eligible: false,
        reason: 'NOT_A_RELEASABLE_PR_COMMIT',
        intentionalSkip: false,
        targetSha: null,
        kind: null,
        prNumber: null,
        evaluations: [
          {
            sha: SHA_B,
            kind: incompleteEntry.kind,
            prNumber: null,
            eligible: false,
            reason: 'NOT_A_RELEASABLE_PR_COMMIT',
            intentionalSkip: false,
          },
        ],
      });
    }

    // 通常 PR 選定時の完全な戻り値（kind / intentionalSkip / evaluations）
    const selectedNormal = selectHighestEligibleCommit({
      repoFullName: REPO,
      commitsNewestFirst: [SHA_B],
      commitMap: new Map([
        [
          SHA_B,
          {
            kind: 'normal-pr',
            normalPr: makeValidPr({ number: 88 }),
            evidenceContext: validEvidence,
          },
        ],
      ]),
      holdState: hold,
      liveState: live,
      isAncestorFn: isAncestorInChain,
      owners: OWNERS,
    });
    expect(selectedNormal).toEqual({
      eligible: true,
      reason: 'ELIGIBLE',
      intentionalSkip: false,
      targetSha: SHA_B,
      kind: 'normal-pr',
      prNumber: 88,
      decisionEstablishedAt: '2026-12-19T02:05:00Z',
      evaluations: [
        {
          sha: SHA_B,
          kind: 'normal-pr',
          prNumber: 88,
          eligible: true,
          reason: 'ELIGIBLE',
          intentionalSkip: false,
        },
      ],
    });

    // 連続 2 件の純粋 Dependabot prefix [SHA_C(#84), SHA_B(#83)] を選定
    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_C, SHA_B],
        commitMap: new Map([
          [
            SHA_B,
            { kind: 'dependabot-pr', dependabot: makeDep({ prNumber: 83 }) },
          ],
          [
            SHA_C,
            {
              kind: 'dependabot-pr',
              dependabot: makeDep({
                prNumber: 84,
                firstParentSha: SHA_B,
                baseSha: SHA_B,
                headSha: SHA_C_HEAD,
              }),
            },
          ],
        ]),
        holdState: hold,
        liveState: live,
        isAncestorFn: isAncestorInChain,
        owners: OWNERS,
      }),
    ).toEqual({
      eligible: true,
      reason: 'ELIGIBLE_DEPENDABOT_ONLY_PREFIX',
      intentionalSkip: false,
      targetSha: SHA_C,
      kind: 'dependabot-pr',
      prNumber: 84,
      evaluations: [
        {
          sha: SHA_C,
          kind: 'dependabot-pr',
          prNumber: 84,
          eligible: true,
          reason: 'ELIGIBLE_DEPENDABOT_ONLY_PREFIX',
          intentionalSkip: true,
        },
      ],
    });

    // 上位に非 PR コミット SHA_C があっても、その下の純粋 Dependabot prefix SHA_B (idx=1) を選定できる
    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_C, SHA_B],
        commitMap: new Map([
          [SHA_C, { kind: 'other' }],
          [
            SHA_B,
            { kind: 'dependabot-pr', dependabot: makeDep({ prNumber: 83 }) },
          ],
        ]),
        holdState: hold,
        liveState: live,
        isAncestorFn: isAncestorInChain,
        owners: OWNERS,
      }),
    ).toEqual({
      eligible: true,
      reason: 'ELIGIBLE_DEPENDABOT_ONLY_PREFIX',
      intentionalSkip: false,
      targetSha: SHA_B,
      kind: 'dependabot-pr',
      prNumber: 83,
      evaluations: [
        {
          sha: SHA_C,
          kind: 'other',
          prNumber: null,
          eligible: false,
          reason: 'NOT_A_RELEASABLE_PR_COMMIT',
          intentionalSkip: false,
        },
        {
          sha: SHA_B,
          kind: 'dependabot-pr',
          prNumber: 83,
          eligible: true,
          reason: 'ELIGIBLE_DEPENDABOT_ONLY_PREFIX',
          intentionalSkip: true,
        },
      ],
    });

    // Dependabot 範囲内に欠損エントリ / dependabot 欠損があると拒否し、headEval の intentionalSkip と prNumber を引き継ぐ
    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_C, SHA_B],
        commitMap: new Map([
          [
            SHA_C,
            {
              kind: 'dependabot-pr',
              dependabot: makeDep({
                prNumber: 85,
                firstParentSha: SHA_B,
                baseSha: SHA_B,
              }),
            },
          ],
        ]),
        holdState: hold,
        liveState: live,
        isAncestorFn: isAncestorInChain,
        owners: OWNERS,
      }),
    ).toEqual({
      eligible: false,
      reason: 'UNVERIFIED_NON_DEPENDABOT_IN_RANGE',
      intentionalSkip: true,
      targetSha: null,
      kind: null,
      prNumber: 85,
      evaluations: [
        {
          sha: SHA_C,
          kind: 'dependabot-pr',
          prNumber: 85,
          eligible: false,
          reason: 'UNVERIFIED_NON_DEPENDABOT_IN_RANGE',
          intentionalSkip: true,
        },
        {
          sha: SHA_B,
          kind: 'unknown',
          prNumber: null,
          eligible: false,
          reason: 'COMMIT_CONTEXT_MISSING',
          intentionalSkip: false,
        },
      ],
    });

    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_C, SHA_B],
        commitMap: new Map([
          [
            SHA_C,
            {
              kind: 'dependabot-pr',
              dependabot: makeDep({
                prNumber: 85,
                firstParentSha: SHA_B,
                baseSha: SHA_B,
              }),
            },
          ],
          [SHA_B, { kind: 'dependabot-pr' }],
        ]),
        holdState: hold,
        liveState: live,
        isAncestorFn: isAncestorInChain,
        owners: OWNERS,
      }),
    ).toMatchObject({
      eligible: false,
      reason: 'UNVERIFIED_NON_DEPENDABOT_IN_RANGE',
      intentionalSkip: true,
      prNumber: 85,
    });

    // Dependabot 保留解除境界（不正時刻・同時刻は拒否、+1 秒は通過）
    for (const badMergedAt of ['not-iso', '2026-12-19T02:00:00Z']) {
      expect(
        selectHighestEligibleCommit({
          repoFullName: REPO,
          commitsNewestFirst: [SHA_B],
          commitMap: new Map([
            [
              SHA_B,
              {
                kind: 'dependabot-pr',
                dependabot: makeDep({ mergedAt: badMergedAt }),
              },
            ],
          ]),
          holdState: hold,
          liveState: live,
          isAncestorFn: isAncestorInChain,
          owners: OWNERS,
        }),
      ).toMatchObject({
        eligible: false,
        reason: 'DEPENDABOT_MERGED_BEFORE_HOLD_RELEASE',
      });
    }
    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_B],
        commitMap: new Map([
          [
            SHA_B,
            {
              kind: 'dependabot-pr',
              dependabot: makeDep({ mergedAt: '2026-12-19T02:00:01Z' }),
            },
          ],
        ]),
        holdState: hold,
        liveState: live,
        isAncestorFn: isAncestorInChain,
        owners: OWNERS,
      }),
    ).toMatchObject({
      eligible: true,
      reason: 'ELIGIBLE_DEPENDABOT_ONLY_PREFIX',
    });

    // Dependabot 切り戻し境界（祖先一致のみ・同時刻一致のみを拒否し、切り戻し後の新コミットを通過）
    const liveWithRollback = makeLiveState(SHA_A, '2026-12-19T01:00:00Z', [
      {
        databaseId: 270,
        environment: 'production-release',
        sha: SHA_A,
        payload: {
          schema: 'deploy-record-v2',
          deployMode: 'rollback',
          deployRequestId: 'rb-270',
          targetSha: SHA_A,
          rollbackFromSha: SHA_D,
          rollbackToVersionId: 'ver-a',
        },
        latestState: 'SUCCESS',
        latestDescription: formatSuccessStatusDescription({
          cfDeployedAt: '2026-12-19T04:00:00Z',
          cfVersionId: 'ver-a',
          cfDeploymentId: 'dep-rb-270',
        }),
      },
    ]);
    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_D],
        commitMap: new Map([
          [
            SHA_D,
            {
              kind: 'dependabot-pr',
              dependabot: makeDep({
                mergedAt: '2026-12-19T04:10:00Z',
                firstParentSha: SHA_C,
                baseSha: SHA_C,
              }),
            },
          ],
        ]),
        holdState: hold,
        liveState: liveWithRollback,
        isAncestorFn: isAncestorInChain,
        owners: OWNERS,
      }),
    ).toMatchObject({
      eligible: false,
      reason: 'DEPENDABOT_ROLLED_BACK_RANGE',
    });
    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_E],
        commitMap: new Map([
          [
            SHA_E,
            {
              kind: 'dependabot-pr',
              dependabot: makeDep({
                mergedAt: '2026-12-19T04:00:00Z',
                firstParentSha: SHA_D,
                baseSha: SHA_D,
              }),
            },
          ],
        ]),
        holdState: hold,
        liveState: liveWithRollback,
        isAncestorFn: isAncestorInChain,
        owners: OWNERS,
      }),
    ).toMatchObject({
      eligible: false,
      reason: 'DEPENDABOT_ROLLED_BACK_RANGE',
    });
    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_E],
        commitMap: new Map([
          [
            SHA_E,
            {
              kind: 'dependabot-pr',
              dependabot: makeDep({
                mergedAt: '2026-12-19T04:00:01Z',
                firstParentSha: SHA_D,
                baseSha: SHA_D,
              }),
            },
          ],
        ]),
        holdState: hold,
        liveState: liveWithRollback,
        isAncestorFn: isAncestorInChain,
        owners: OWNERS,
      }),
    ).toMatchObject({
      eligible: true,
      reason: 'ELIGIBLE_DEPENDABOT_ONLY_PREFIX',
      targetSha: SHA_E,
    });

    // Dependabot ポリシー・CI・第一親・ツリー整合（各句を単独違反）
    for (const [depOverrides, expectedReason] of [
      [{ policyEligible: false, policyReasonCode: 'MAJOR_BUMP' }, 'MAJOR_BUMP'],
      [
        { policyEligible: false, policyReasonCode: '' },
        'DEPENDABOT_POLICY_REJECTED',
      ],
      [
        { requiredCheckPassed: false, policyReasonCode: '' },
        'DEPENDABOT_POLICY_REJECTED',
      ],
      [
        { firstParentSha: SHA_D0, policyReasonCode: '' },
        'DEPENDABOT_POLICY_REJECTED',
      ],
      [
        { mergeTreeSha: 'bad', headTreeSha: 'bad', policyReasonCode: '' },
        'DEPENDABOT_POLICY_REJECTED',
      ],
      [
        { mergeTreeSha: TREE_2, policyReasonCode: '' },
        'DEPENDABOT_POLICY_REJECTED',
      ],
    ] as const) {
      expect(
        selectHighestEligibleCommit({
          repoFullName: REPO,
          commitsNewestFirst: [SHA_B],
          commitMap: new Map([
            [
              SHA_B,
              { kind: 'dependabot-pr', dependabot: makeDep(depOverrides) },
            ],
          ]),
          holdState: hold,
          liveState: live,
          isAncestorFn: isAncestorInChain,
          owners: OWNERS,
        }),
      ).toMatchObject({
        eligible: false,
        reason: expectedReason,
      });
    }
  });
});

describe('evaluateCloudflareRecovery (一意照合＋2 段階配信前中断復旧)', () => {
  const fwdDeployment = {
    databaseId: 500,
    deployMode: 'forward' as const,
    deployRequestId: 'req-1',
    targetSha: SHA_B,
    claimedAt: '2026-12-19T02:00:00Z',
  };

  it('前方一致・重複キー・要求前・複数一致・配信割合100%未満・別版・後日切り戻しを誤補完しない', () => {
    // 前方一致 (req-1 vs req-10)
    expect(
      evaluateCloudflareRecovery({
        deployment: fwdDeployment,
        statusHistory: [
          {
            state: 'in_progress',
            description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
          },
        ],
        sourceRunStatus: 'completed',
        cfVersions: [{ id: 'v1', tag: 'req-10' }],
        cfDeployments: [
          {
            id: 'd1',
            createdOn: '2026-12-19T02:00:10Z',
            message: `deployRequestId=req-10 targetSha=${SHA_B}`,
            versions: [{ versionId: 'v1', percentage: 100 }],
          },
        ],
      }).action,
    ).toBe('INDETERMINATE');

    // 重複キー
    expect(
      evaluateCloudflareRecovery({
        deployment: fwdDeployment,
        statusHistory: [
          {
            state: 'in_progress',
            description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
          },
        ],
        sourceRunStatus: 'completed',
        cfVersions: [{ id: 'v1', tag: 'req-1' }],
        cfDeployments: [
          {
            id: 'd1',
            createdOn: '2026-12-19T02:00:10Z',
            message: `deployRequestId=req-1 deployRequestId=req-1 targetSha=${SHA_B}`,
            versions: [{ versionId: 'v1', percentage: 100 }],
          },
        ],
      }).action,
    ).toBe('INDETERMINATE');

    // 要求時刻前
    expect(
      evaluateCloudflareRecovery({
        deployment: fwdDeployment,
        statusHistory: [
          {
            state: 'in_progress',
            description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
          },
        ],
        sourceRunStatus: 'completed',
        cfVersions: [{ id: 'v1', tag: 'req-1' }],
        cfDeployments: [
          {
            id: 'd1',
            createdOn: '2026-12-19T01:59:59Z',
            message: `deployRequestId=req-1 targetSha=${SHA_B}`,
            versions: [{ versionId: 'v1', percentage: 100 }],
          },
        ],
      }).action,
    ).toBe('INDETERMINATE');

    // 配信割合が 100% 未満（段階配信など）
    expect(
      evaluateCloudflareRecovery({
        deployment: fwdDeployment,
        statusHistory: [
          {
            state: 'in_progress',
            description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
          },
        ],
        sourceRunStatus: 'completed',
        cfVersions: [{ id: 'v1', tag: 'req-1' }],
        cfDeployments: [
          {
            id: 'd1',
            createdOn: '2026-12-19T02:00:10Z',
            message: `deployRequestId=req-1 targetSha=${SHA_B}`,
            versions: [
              { versionId: 'v1', percentage: 50 },
              { versionId: 'v0', percentage: 50 },
            ],
          },
        ],
      }).action,
    ).toBe('INDETERMINATE');

    // 複数一致
    expect(
      evaluateCloudflareRecovery({
        deployment: fwdDeployment,
        statusHistory: [
          {
            state: 'in_progress',
            description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
          },
        ],
        sourceRunStatus: 'completed',
        cfVersions: [{ id: 'v1', tag: 'req-1' }],
        cfDeployments: [
          {
            id: 'd1',
            createdOn: '2026-12-19T02:00:10Z',
            message: `deployRequestId=req-1 targetSha=${SHA_B}`,
            versions: [{ versionId: 'v1', percentage: 100 }],
          },
          {
            id: 'd2',
            createdOn: '2026-12-19T02:00:20Z',
            message: `deployRequestId=req-1 targetSha=${SHA_B}`,
            versions: [{ versionId: 'v1', percentage: 100 }],
          },
        ],
      }),
    ).toMatchObject({
      action: 'CONFLICT_MULTIPLE_MATCHES',
      reason: 'MULTIPLE_CF_MATCHES',
    });

    // 切り戻し: 別バージョン・同一版への後日切り戻し (rb-2) を誤補完せず rb-1 一意一致のみ補完
    const rbDeployment = {
      databaseId: 600,
      deployMode: 'rollback' as const,
      deployRequestId: 'rb-1',
      targetSha: SHA_A,
      rollbackToVersionId: 'ver-a',
      claimedAt: '2026-12-19T04:00:00Z',
    };
    expect(
      evaluateCloudflareRecovery({
        deployment: rbDeployment,
        statusHistory: [
          {
            state: 'in_progress',
            description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
          },
        ],
        sourceRunStatus: 'completed',
        cfVersions: [],
        cfDeployments: [
          {
            id: 'd-wrong-ver',
            createdOn: '2026-12-19T04:00:10Z',
            message: `deployRequestId=rb-1 mode=rollback targetSha=${SHA_A}`,
            versions: [{ versionId: 'ver-b', percentage: 100 }],
          },
          {
            id: 'd-later-rb',
            createdOn: '2026-12-19T05:00:00Z',
            message: `deployRequestId=rb-2 mode=rollback targetSha=${SHA_A}`,
            versions: [{ versionId: 'ver-a', percentage: 100 }],
          },
        ],
      }).action,
    ).toBe('INDETERMINATE');

    const exactRb = evaluateCloudflareRecovery({
      deployment: rbDeployment,
      statusHistory: [
        {
          state: 'in_progress',
          description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
        },
      ],
      sourceRunStatus: 'completed',
      cfVersions: [],
      cfDeployments: [
        {
          id: 'd-exact-rb',
          createdOn: '2026-12-19T04:00:15Z',
          message: `deployRequestId=rb-1 mode=rollback targetSha=${SHA_A}`,
          versions: [{ versionId: 'ver-a', percentage: 100 }],
        },
        {
          id: 'd-later-rb',
          createdOn: '2026-12-19T05:00:00Z',
          message: `deployRequestId=rb-2 mode=rollback targetSha=${SHA_A}`,
          versions: [{ versionId: 'ver-a', percentage: 100 }],
        },
      ],
    });
    expect(exactRb).toMatchObject({
      action: 'BACKFILL_SUCCESS',
      shouldReDeploy: false,
      cfDeploymentId: 'd-exact-rb',
      cfVersionId: 'ver-a',
      cfDeployedAt: '2026-12-19T04:00:15Z',
    });
  });

  it('2 段階ステータスにより、Cloudflare 呼出前の中断（phase=pre-fence のみ＋実行元終了）のみ未配信解消を許可する', () => {
    const preFenceCleared = evaluateCloudflareRecovery({
      deployment: fwdDeployment,
      statusHistory: [
        { state: 'queued', description: `v1 phase=${PHASE_PRE_FENCE}` },
      ],
      sourceRunStatus: 'completed',
      cfVersions: [],
      cfDeployments: [],
    });
    expect(preFenceCleared).toMatchObject({
      action: 'CLEAR_NOT_STARTED_PRE_DISPATCH',
      shouldReDeploy: false,
    });

    // 実行元がまだ動いている場合は解消しない
    const stillRunning = evaluateCloudflareRecovery({
      deployment: fwdDeployment,
      statusHistory: [
        { state: 'queued', description: `v1 phase=${PHASE_PRE_FENCE}` },
      ],
      sourceRunStatus: 'in_progress',
      cfVersions: [],
      cfDeployments: [],
    });
    expect(stillRunning.action).toBe('INDETERMINATE');

    // in_progress (cf-dispatch-started) 到達後は一致 0 件でも未配信と断定せず停止維持
    const afterDispatch = evaluateCloudflareRecovery({
      deployment: fwdDeployment,
      statusHistory: [
        { state: 'queued', description: `v1 phase=${PHASE_PRE_FENCE}` },
        {
          state: 'in_progress',
          description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
        },
      ],
      sourceRunStatus: 'completed',
      cfVersions: [],
      cfDeployments: [],
    });
    expect(afterDispatch).toMatchObject({
      action: 'INDETERMINATE',
      reason: 'DISPATCH_STARTED_OUTCOME_UNKNOWN',
    });
  });

  it('evaluateCloudflareRecovery handles API errors, invalid records, exact claimedAt boundary, version/tag validation, and pre-fence vs dispatch proof', () => {
    const dispatchStarted = [
      { state: 'in_progress', description: 'v1 phase=cf-dispatch-started' },
    ];

    expect(
      evaluateCloudflareRecovery({
        deployment: fwdDeployment,
        statusHistory: dispatchStarted,
        sourceRunStatus: 'completed',
        cfVersions: [],
        cfDeployments: [],
        cfApiError: true,
      }),
    ).toEqual({
      action: 'INDETERMINATE',
      shouldReDeploy: false,
      reason: 'CF_API_ERROR',
      manualVerificationRequired: true,
    });

    for (const badRecord of [
      { claimedAt: 'bad-iso' },
      { deployRequestId: null as unknown as string },
      { deployRequestId: '' },
      { deployRequestId: '   ' },
      { targetSha: 'short-sha' },
    ]) {
      expect(
        evaluateCloudflareRecovery({
          deployment: { ...fwdDeployment, ...badRecord },
          statusHistory: dispatchStarted,
          sourceRunStatus: 'completed',
          cfVersions: [],
          cfDeployments: [],
        }),
      ).toEqual({
        action: 'INDETERMINATE',
        shouldReDeploy: false,
        reason: 'INVALID_DEPLOYMENT_RECORD',
        manualVerificationRequired: true,
      });
    }

    // 境界: createdOn === claimedAt は一致対象とし、versionId の前後空白をトリムして BACKFILL_SUCCESS を返す
    expect(
      evaluateCloudflareRecovery({
        deployment: fwdDeployment,
        statusHistory: dispatchStarted,
        sourceRunStatus: 'completed',
        cfVersions: [{ id: 'v1', tag: 'req-1' }],
        cfDeployments: [
          {
            id: 'd-exact',
            createdOn: '2026-12-19T02:00:00Z',
            message: `deployRequestId=req-1 targetSha=${SHA_B}`,
            versions: [{ versionId: '  v1  ', percentage: 100 }],
          },
        ],
      }),
    ).toEqual({
      action: 'BACKFILL_SUCCESS',
      shouldReDeploy: false,
      reason: 'UNIQUE_CF_MATCH',
      manualVerificationRequired: false,
      cfDeploymentId: 'd-exact',
      cfVersionId: 'v1',
      cfDeployedAt: '2026-12-19T02:00:00Z',
    });

    // forward 一致条件の単一違反（不正時刻・versions 異常・2 バージョン 100/0・99%・空 versionId・SHA/ver/tag 不一致）
    const indeterminateDispatch = {
      action: 'INDETERMINATE',
      shouldReDeploy: false,
      reason: 'DISPATCH_STARTED_OUTCOME_UNKNOWN',
      manualVerificationRequired: true,
    };
    const baseCfDep = {
      id: 'd1',
      createdOn: '2026-12-19T02:00:10Z',
      message: `deployRequestId=req-1 targetSha=${SHA_B}`,
      versions: [{ versionId: 'v1', percentage: 100 }],
    };
    for (const [cfDepOverride, cfVersionsOverride] of [
      [{ createdOn: 'bad-iso' }, [{ id: 'v1', tag: 'req-1' }]],
      [{ versions: null }, [{ id: 'v1', tag: 'req-1' }]],
      [{ versions: [] }, [{ id: 'v1', tag: 'req-1' }]],
      [
        {
          versions: [
            { versionId: 'v1', percentage: 100 },
            { versionId: 'v2', percentage: 0 },
          ],
        },
        [{ id: 'v1', tag: 'req-1' }],
      ],
      [
        { versions: [{ versionId: 'v1', percentage: 99 }] },
        [{ id: 'v1', tag: 'req-1' }],
      ],
      [
        { versions: [{ versionId: null, percentage: 100 }] },
        [{ id: 'v1', tag: 'req-1' }],
      ],
      [
        { versions: [{ versionId: '   ', percentage: 100 }] },
        [{ id: 'v1', tag: 'req-1' }],
      ],
      [
        { message: `deployRequestId=req-1 targetSha=${SHA_C}` },
        [{ id: 'v1', tag: 'req-1' }],
      ],
      [{}, []],
      [{}, [{ id: 'v1', tag: 'req-other' }]],
    ] as const) {
      expect(
        evaluateCloudflareRecovery({
          deployment: fwdDeployment,
          statusHistory: dispatchStarted,
          sourceRunStatus: 'completed',
          cfVersions: [...cfVersionsOverride],
          cfDeployments: [{ ...baseCfDep, ...cfDepOverride }],
        }),
      ).toEqual(indeterminateDispatch);
    }

    // rollback 一致条件の単一違反（mode 不一致・targetSha 不一致・rollbackToVersionId 欠損）
    const rbDeployment = {
      databaseId: 601,
      deployMode: 'rollback' as const,
      deployRequestId: 'rb-1',
      targetSha: SHA_A,
      rollbackToVersionId: 'ver-a' as string | null,
      claimedAt: '2026-12-19T04:00:00Z',
    };
    const baseRbCfDep = {
      id: 'd-rb',
      createdOn: '2026-12-19T04:00:10Z',
      message: `deployRequestId=rb-1 mode=rollback targetSha=${SHA_A}`,
      versions: [{ versionId: 'ver-a', percentage: 100 }],
    };
    for (const [depOverride, cfOverride] of [
      [{}, { message: `deployRequestId=rb-1 mode=forward targetSha=${SHA_A}` }],
      [
        {},
        { message: `deployRequestId=rb-1 mode=rollback targetSha=${SHA_C}` },
      ],
      [{ rollbackToVersionId: null }, {}],
    ] as const) {
      expect(
        evaluateCloudflareRecovery({
          deployment: { ...rbDeployment, ...depOverride },
          statusHistory: dispatchStarted,
          sourceRunStatus: 'completed',
          cfVersions: [],
          cfDeployments: [{ ...baseRbCfDep, ...cfOverride }],
        }),
      ).toEqual(indeterminateDispatch);
    }

    // 複数一致時の完全な戻り値契約
    expect(
      evaluateCloudflareRecovery({
        deployment: fwdDeployment,
        statusHistory: dispatchStarted,
        sourceRunStatus: 'completed',
        cfVersions: [{ id: 'v1', tag: 'req-1' }],
        cfDeployments: [
          baseCfDep,
          { ...baseCfDep, id: 'd2', createdOn: '2026-12-19T02:00:20Z' },
        ],
      }),
    ).toEqual({
      action: 'CONFLICT_MULTIPLE_MATCHES',
      shouldReDeploy: false,
      reason: 'MULTIPLE_CF_MATCHES',
      manualVerificationRequired: true,
    });

    // 0 件一致: 大文字 QUEUED + pre-fence のみ + completed -> CLEAR_NOT_STARTED_PRE_DISPATCH
    expect(
      evaluateCloudflareRecovery({
        deployment: fwdDeployment,
        statusHistory: [{ state: 'QUEUED', description: 'v1 phase=pre-fence' }],
        sourceRunStatus: 'completed',
        cfVersions: [],
        cfDeployments: [],
      }),
    ).toEqual({
      action: 'CLEAR_NOT_STARTED_PRE_DISPATCH',
      shouldReDeploy: false,
      reason: 'PROVEN_NOT_STARTED_BEFORE_CF_DISPATCH',
      manualVerificationRequired: false,
    });

    // 0 件一致: IN_PROGRESS 単独（description null）および phase=cf-dispatch-started 単独（state queued）はいずれも到達扱い
    expect(
      evaluateCloudflareRecovery({
        deployment: fwdDeployment,
        statusHistory: [{ state: 'IN_PROGRESS', description: null }],
        sourceRunStatus: 'completed',
        cfVersions: [],
        cfDeployments: [],
      }),
    ).toEqual(indeterminateDispatch);
    expect(
      evaluateCloudflareRecovery({
        deployment: fwdDeployment,
        statusHistory: [
          { state: 'queued', description: 'v1 phase=cf-dispatch-started' },
        ],
        sourceRunStatus: 'completed',
        cfVersions: [],
        cfDeployments: [],
      }),
    ).toEqual(indeterminateDispatch);

    // 0 件一致: pre-fence 以外の状態混在・description 欠損・別 phase・不正形式は未証明として停止維持
    const unprovenExpected = {
      action: 'INDETERMINATE',
      shouldReDeploy: false,
      reason: 'SOURCE_RUN_NOT_COMPLETED_OR_UNPROVEN',
      manualVerificationRequired: true,
    };
    for (const badHistory of [
      [
        { state: 'queued', description: 'v1 phase=pre-fence' },
        { state: 'pending', description: 'v1 phase=pre-fence' },
      ],
      [{ state: 'queued', description: null }],
      [{ state: 'queued', description: 'v1 phase=other' }],
      [{ state: 'queued', description: 'broken=' }],
    ]) {
      expect(
        evaluateCloudflareRecovery({
          deployment: fwdDeployment,
          statusHistory: badHistory,
          sourceRunStatus: 'completed',
          cfVersions: [],
          cfDeployments: [],
        }),
      ).toEqual(unprovenExpected);
    }
  });
});

describe('verifyReferencedEvidence & config/artifact guards', () => {
  it('証跡コメント・Actions run の不合格やマージ後編集を拒否し、信頼済み設定・成果物拘束を検証する', () => {
    expect(
      verifyReferencedEvidence([{ kind: 'run', runId: 10, repo: REPO }], {
        commentsById: new Map(),
        runsById: new Map([
          [10, { exists: true, status: 'completed', conclusion: 'failure' }],
        ]),
        owners: OWNERS,
        mergedMs: Date.parse('2026-12-19T02:20:00Z'),
      }).reason,
    ).toBe('EVIDENCE_RUN_NOT_SUCCESS');

    expect(
      validateStaticAssetsWranglerConfig({
        name: 'e2e-zero-to-hero',
        assets: { directory: './dist' },
      }),
    ).toEqual({ ok: true, reason: 'OK' });
    expect(
      validateStaticAssetsWranglerConfig({
        name: 'e2e-zero-to-hero',
        main: 'evil.js',
        assets: { directory: './dist' },
      }),
    ).toEqual({ ok: false, reason: 'UNEXPECTED_WORKER_SCRIPT' });

    expect(
      verifyArtifactManifestBinding({
        expectedManifestSha256: 'f'.repeat(64),
        actualManifestSha256: 'f'.repeat(64),
        expectedTargetSha: SHA_B,
        manifestTargetSha: SHA_B,
        expectedDeployMode: 'forward',
        manifestDeployMode: 'forward',
        expectedDeployRequestId: 'req-1',
        manifestDeployRequestId: 'req-1',
      }),
    ).toEqual({ ok: true, reason: 'OK' });
    expect(
      verifyArtifactManifestBinding({
        expectedManifestSha256: 'f'.repeat(64),
        actualManifestSha256: '0'.repeat(64),
        expectedTargetSha: SHA_B,
        manifestTargetSha: SHA_B,
        expectedDeployMode: 'forward',
        manifestDeployMode: 'forward',
        expectedDeployRequestId: 'req-1',
        manifestDeployRequestId: 'req-1',
      }),
    ).toEqual({ ok: false, reason: 'ARTIFACT_SHA256_MISMATCH' });
  });

  it('verifyReferencedEvidence validates comment existence, ownership, edit history, pre-merge boundaries, failure keywords, and run statuses', () => {
    const mergedAt = '2026-12-19T02:20:00Z';
    const mergedMs = Date.parse(mergedAt);
    const commentRef = [
      { kind: 'comment' as const, commentId: 501, repo: REPO },
    ];
    const runRef = [{ kind: 'run' as const, runId: 10, repo: REPO }];

    const validComment = {
      exists: true,
      author: 'rymetry' as string | null,
      editor: 'rymetry' as string | null,
      createdAt: '2026-12-19T02:19:58Z' as string | null,
      lastEditedAt: '2026-12-19T02:19:59Z' as string | null,
      edits: [
        {
          editor: 'rymetry' as string | null,
          deletedAt: null as string | null,
          createdAt: '2026-12-19T02:19:59Z' as string | null,
        },
      ],
      editsTotalCount: 1,
      body: 'ローカルビルド・動作確認ともに合格',
    };

    expect(
      verifyReferencedEvidence([], {
        commentsById: new Map(),
        runsById: new Map(),
        owners: OWNERS,
        mergedMs,
      }),
    ).toEqual({ ok: true, reason: 'OK', detail: '' });

    // 正常: 編集済みオーナーコメント（マージ 1 秒前）+ 成功 run
    expect(
      verifyReferencedEvidence([...commentRef, ...runRef], {
        commentsById: new Map([[501, validComment]]),
        runsById: new Map([
          [10, { exists: true, status: 'completed', conclusion: 'success' }],
        ]),
        owners: OWNERS,
        mergedMs,
      }),
    ).toEqual({ ok: true, reason: 'OK', detail: '' });

    // 正常: 未編集オーナーコメント（editor: null, edits: []）
    expect(
      verifyReferencedEvidence(commentRef, {
        commentsById: new Map([
          [
            501,
            {
              ...validComment,
              editor: null,
              lastEditedAt: null,
              edits: [],
              editsTotalCount: 0,
            },
          ],
        ]),
        runsById: new Map(),
        owners: OWNERS,
        mergedMs,
      }),
    ).toEqual({ ok: true, reason: 'OK', detail: '' });

    // コメント欠損・削除済み・body null
    expect(
      verifyReferencedEvidence(commentRef, {
        commentsById: new Map(),
        runsById: new Map(),
        owners: OWNERS,
        mergedMs,
      }),
    ).toEqual({
      ok: false,
      reason: 'EVIDENCE_COMMENT_MISSING',
      detail: '参照証跡コメント #issuecomment-501 が存在しません',
    });
    for (const missingVariant of [
      { exists: false },
      { exists: true, body: null },
    ]) {
      expect(
        verifyReferencedEvidence(commentRef, {
          commentsById: new Map([
            [501, { ...validComment, ...missingVariant }],
          ]),
          runsById: new Map(),
          owners: OWNERS,
          mergedMs,
        }),
      ).toEqual({
        ok: false,
        reason: 'EVIDENCE_COMMENT_MISSING',
        detail: '参照証跡コメント #issuecomment-501 が存在しません',
      });
    }

    // 許可外作成者・編集者・履歴欠落・履歴内許可外編集・削除済み履歴・マージ後編集・マージ後作成・不合格文言
    const commentFailureCases: Array<
      [Partial<typeof validComment>, string, string]
    > = [
      [
        { author: null },
        'EVIDENCE_COMMENT_UNTRUSTED',
        '参照証跡コメント #issuecomment-501 の作成者が許可オーナー外です',
      ],
      [
        { author: 'outsider' },
        'EVIDENCE_COMMENT_UNTRUSTED',
        '参照証跡コメント #issuecomment-501 の作成者が許可オーナー外です',
      ],
      [
        { editor: 'outsider' },
        'EVIDENCE_COMMENT_EDITED_UNTRUSTED',
        '参照証跡コメント #issuecomment-501 の編集者が許可オーナー外です',
      ],
      [
        { editsTotalCount: 2 },
        'EVIDENCE_COMMENT_HISTORY_INCOMPLETE',
        '参照証跡コメント #issuecomment-501 の編集履歴が完全取得できません',
      ],
      [
        {
          edits: [
            {
              editor: null,
              deletedAt: null,
              createdAt: '2026-12-19T02:19:59Z',
            },
          ],
        },
        'EVIDENCE_COMMENT_EDITED_UNTRUSTED',
        '参照証跡コメント #issuecomment-501 に許可外編集履歴があります',
      ],
      [
        {
          edits: [
            {
              editor: 'outsider',
              deletedAt: null,
              createdAt: '2026-12-19T02:19:59Z',
            },
          ],
        },
        'EVIDENCE_COMMENT_EDITED_UNTRUSTED',
        '参照証跡コメント #issuecomment-501 に許可外編集履歴があります',
      ],
      [
        {
          edits: [
            {
              editor: 'rymetry',
              deletedAt: '2026-12-19T02:19:59Z',
              createdAt: '2026-12-19T02:19:58Z',
            },
          ],
        },
        'EVIDENCE_COMMENT_REVISION_DELETED',
        '参照証跡コメント #issuecomment-501 の編集履歴が削除されています',
      ],
      [
        {
          edits: [
            {
              editor: 'rymetry',
              deletedAt: null,
              createdAt: 'bad-iso',
            },
          ],
        },
        'EVIDENCE_COMMENT_POST_MERGE_EDIT',
        '参照証跡コメント #issuecomment-501 がマージ後に編集されています',
      ],
      [
        {
          edits: [
            {
              editor: 'rymetry',
              deletedAt: null,
              createdAt: mergedAt,
            },
          ],
        },
        'EVIDENCE_COMMENT_POST_MERGE_EDIT',
        '参照証跡コメント #issuecomment-501 がマージ後に編集されています',
      ],
      [
        { createdAt: 'bad-iso' },
        'EVIDENCE_COMMENT_POST_MERGE_CREATED',
        '参照証跡コメント #issuecomment-501 がマージ後に作成されています',
      ],
      [
        { createdAt: mergedAt },
        'EVIDENCE_COMMENT_POST_MERGE_CREATED',
        '参照証跡コメント #issuecomment-501 がマージ後に作成されています',
      ],
      [
        { body: '確認結果: 不合格' },
        'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
        '参照証跡コメント #issuecomment-501 に不合格・失効または公開前必須の未検証が含まれます',
      ],
      [
        { body: 'wip のため後で再確認' },
        'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
        '参照証跡コメント #issuecomment-501 に不合格・失効または公開前必須の未検証が含まれます',
      ],
    ];
    for (const [
      override,
      expectedReason,
      expectedDetail,
    ] of commentFailureCases) {
      expect(
        verifyReferencedEvidence(commentRef, {
          commentsById: new Map([[501, { ...validComment, ...override }]]),
          runsById: new Map(),
          owners: OWNERS,
          mergedMs,
        }),
      ).toEqual({
        ok: false,
        reason: expectedReason,
        detail: expectedDetail,
      });
    }

    // Actions run の欠損・未完了・失敗
    expect(
      verifyReferencedEvidence(runRef, {
        commentsById: new Map(),
        runsById: new Map(),
        owners: OWNERS,
        mergedMs,
      }),
    ).toEqual({
      ok: false,
      reason: 'EVIDENCE_RUN_MISSING',
      detail: '参照 Actions run #10 が存在しません',
    });
    expect(
      verifyReferencedEvidence(runRef, {
        commentsById: new Map(),
        runsById: new Map([
          [10, { exists: false, status: 'completed', conclusion: 'success' }],
        ]),
        owners: OWNERS,
        mergedMs,
      }),
    ).toEqual({
      ok: false,
      reason: 'EVIDENCE_RUN_MISSING',
      detail: '参照 Actions run #10 が存在しません',
    });
    expect(
      verifyReferencedEvidence(runRef, {
        commentsById: new Map(),
        runsById: new Map([
          [10, { exists: true, status: 'in_progress', conclusion: 'success' }],
        ]),
        owners: OWNERS,
        mergedMs,
      }),
    ).toEqual({
      ok: false,
      reason: 'EVIDENCE_RUN_NOT_SUCCESS',
      detail: '参照 Actions run #10 が成功していません (in_progress/success)',
    });
    expect(
      verifyReferencedEvidence(runRef, {
        commentsById: new Map(),
        runsById: new Map([
          [10, { exists: true, status: 'completed', conclusion: 'failure' }],
        ]),
        owners: OWNERS,
        mergedMs,
      }),
    ).toEqual({
      ok: false,
      reason: 'EVIDENCE_RUN_NOT_SUCCESS',
      detail: '参照 Actions run #10 が成功していません (completed/failure)',
    });
  });

  it('validateStaticAssetsWranglerConfig rejects non-objects, arrays, mismatched worker names, main scripts, and invalid assets directories', () => {
    for (const invalidConfig of [
      null,
      undefined,
      'e2e-zero-to-hero',
      123,
      [],
    ]) {
      expect(validateStaticAssetsWranglerConfig(invalidConfig)).toEqual({
        ok: false,
        reason: 'INVALID_WRANGLER_CONFIG',
      });
    }
    expect(
      validateStaticAssetsWranglerConfig({
        name: 'other-worker',
        assets: { directory: './dist' },
      }),
    ).toEqual({ ok: false, reason: 'WORKER_NAME_MISMATCH' });
    expect(
      validateStaticAssetsWranglerConfig(
        { name: 'custom-worker', assets: { directory: './dist' } },
        'custom-worker',
      ),
    ).toEqual({ ok: true, reason: 'OK' });
    expect(
      validateStaticAssetsWranglerConfig({
        name: 'e2e-zero-to-hero',
        main: '',
        assets: { directory: './dist' },
      }),
    ).toEqual({ ok: false, reason: 'UNEXPECTED_WORKER_SCRIPT' });
    expect(
      validateStaticAssetsWranglerConfig({ name: 'e2e-zero-to-hero' }),
    ).toEqual({ ok: false, reason: 'ASSETS_DIRECTORY_MISMATCH' });
    expect(
      validateStaticAssetsWranglerConfig({
        name: 'e2e-zero-to-hero',
        assets: { directory: './public' },
      }),
    ).toEqual({ ok: false, reason: 'ASSETS_DIRECTORY_MISMATCH' });
  });

  it('verifyArtifactManifestBinding rejects invalid or mismatched targetSha, sha256, deployMode, and deployRequestId', () => {
    const validBinding = {
      expectedManifestSha256: 'f'.repeat(64),
      actualManifestSha256: 'f'.repeat(64),
      expectedTargetSha: SHA_B,
      manifestTargetSha: SHA_B,
      expectedDeployMode: 'forward',
      manifestDeployMode: 'forward',
      expectedDeployRequestId: 'req-1',
      manifestDeployRequestId: 'req-1',
    };

    expect(
      verifyArtifactManifestBinding({
        ...validBinding,
        expectedTargetSha: 'not-sha',
        manifestTargetSha: 'not-sha',
      }),
    ).toEqual({ ok: false, reason: 'ARTIFACT_TARGET_SHA_MISMATCH' });
    expect(
      verifyArtifactManifestBinding({
        ...validBinding,
        manifestTargetSha: SHA_C,
      }),
    ).toEqual({ ok: false, reason: 'ARTIFACT_TARGET_SHA_MISMATCH' });

    for (const badHash of [
      `x${'f'.repeat(64)}`,
      `${'f'.repeat(64)}x`,
      'F'.repeat(64),
    ]) {
      expect(
        verifyArtifactManifestBinding({
          ...validBinding,
          expectedManifestSha256: badHash,
          actualManifestSha256: badHash,
        }),
      ).toEqual({ ok: false, reason: 'ARTIFACT_SHA256_MISMATCH' });
    }

    expect(
      verifyArtifactManifestBinding({
        ...validBinding,
        manifestDeployMode: 'rollback',
      }),
    ).toEqual({ ok: false, reason: 'ARTIFACT_DEPLOY_MODE_MISMATCH' });

    for (const badRequest of [
      { expectedDeployRequestId: '', manifestDeployRequestId: '' },
      { expectedDeployRequestId: '   ', manifestDeployRequestId: '   ' },
      { expectedDeployRequestId: 'req-1', manifestDeployRequestId: 'req-2' },
    ]) {
      expect(
        verifyArtifactManifestBinding({ ...validBinding, ...badRequest }),
      ).toEqual({ ok: false, reason: 'ARTIFACT_REQUEST_ID_MISMATCH' });
    }
  });

  it('evaluateCloudflareRecovery refuses pre-dispatch clearance when statusHistory is empty', () => {
    const res = evaluateCloudflareRecovery({
      deployment: {
        databaseId: 901,
        deployMode: 'forward',
        deployRequestId: 'req-empty-history',
        targetSha: SHA_B,
        claimedAt: '2026-12-19T02:25:00Z',
      },
      statusHistory: [],
      statusHistoryFetchError: true,
      sourceRunStatus: 'completed',
      cfDeployments: [],
      cfVersions: [],
    });
    expect(res).toEqual({
      action: 'INDETERMINATE',
      shouldReDeploy: false,
      reason: 'STATUS_HISTORY_FETCH_ERROR',
      manualVerificationRequired: true,
    });
  });

  it('review regression: rejects mixed Viewpoint 18 and pre-release unverified item (Finding 2a)', () => {
    const body = makePrBody({
      unverified: '観点 18 は配信後、X-04 変異テスト未検証',
    });
    const res = evaluateNormalPrRelease({
      repoFullName: REPO,
      pr: {
        number: 78,
        mergedAt: '2026-12-19T02:20:00Z',
        mergedBy: 'rymetry',
        author: 'rymetry',
        editor: 'rymetry',
        createdAt: '2026-12-19T02:05:00Z',
        lastEditedAt: null,
        body,
        edits: [],
        editsTotalCount: 0,
        baseSha: SHA_A,
        headSha: SHA_B_HEAD,
        mergeCommitSha: SHA_B,
        firstParentSha: SHA_A,
        mergeTreeSha: TREE_1,
        headTreeSha: TREE_1,
        requiredCheckPassed: true,
      },
      evidenceContext: {
        commentsById: new Map(),
        runsById: new Map([
          [9001, { exists: true, status: 'completed', conclusion: 'success' }],
        ]),
      },
      holdState: makeReleasedHold('CE_RELEASE_2', '2026-12-19T02:00:00Z'),
      expectedHoldEventId: 'CE_RELEASE_2',
      liveState: deriveLiveDeploymentState([
        {
          databaseId: 1,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          sha: SHA_A,
          payload: {
            schema: DEPLOY_RECORD_SCHEMA,
            deployMode: 'forward',
            deployRequestId: 'req-a',
            targetSha: SHA_A,
          },
          latestState: 'success',
          latestDescription: 'v1 at=2026-12-19T01:00:00Z ver=ver-a dep=dep-a',
        },
      ]),
      isAncestorFn: (a, b) => a === SHA_A && b === SHA_B,
      owners: OWNERS,
    });
    expect(res).toEqual({
      ok: false,
      reason: 'REQUIRED_ITEMS_UNVERIFIED',
      intentionalSkip: false,
    });
  });

  it('review regression: allows valid structured evidence comment with standard unverified heading or X-14 only (Finding 2b)', () => {
    const mergedMs = Date.parse('2026-12-19T02:20:00Z');
    const validCommentBody = [
      '### 検証結果',
      '| 項目 | 結果 |',
      '| --- | --- |',
      '| X-01〜X-04 | 合格 |',
      '| X-14（観点 18・公開時必須） | 未検証（デプロイ後に確認） |',
      '',
      '### 未検証の必須項目と理由',
      '',
      'なし',
    ].join('\n');
    const okRes = verifyReferencedEvidence(
      [{ kind: 'comment', commentId: 777, repo: REPO }],
      {
        commentsById: new Map([
          [
            777,
            {
              exists: true,
              author: 'rymetry',
              editor: null,
              createdAt: '2026-12-19T02:10:00Z',
              lastEditedAt: null,
              edits: [],
              editsTotalCount: 0,
              body: validCommentBody,
            },
          ],
        ]),
        runsById: new Map(),
        owners: OWNERS,
        mergedMs,
      },
    );
    expect(okRes).toEqual({ ok: true, reason: 'OK', detail: '' });
  });

  it('review regression: distinguishes CONFLICT_MULTIPLE_MATCHES and verified-empty pre-dispatch crash (Finding 4a)', () => {
    const dep = {
      databaseId: 902,
      deployMode: 'forward' as const,
      deployRequestId: 'req-dup-cf',
      targetSha: SHA_B,
      claimedAt: '2026-12-19T02:25:00Z',
    };
    const cfVersions = [
      { id: 'ver-1', tag: 'req-dup-cf' },
      { id: 'ver-2', tag: 'req-dup-cf' },
    ];
    const cfDeployments = [
      {
        id: 'cf-1',
        createdOn: '2026-12-19T02:26:00Z',
        message: `deployRequestId=req-dup-cf mode=forward targetSha=${SHA_B}`,
        versions: [{ versionId: 'ver-1', percentage: 100 }],
      },
      {
        id: 'cf-2',
        createdOn: '2026-12-19T02:26:05Z',
        message: `deployRequestId=req-dup-cf mode=forward targetSha=${SHA_B}`,
        versions: [{ versionId: 'ver-2', percentage: 100 }],
      },
    ];
    expect(
      evaluateCloudflareRecovery({
        deployment: dep,
        statusHistory: [
          { state: 'in_progress', description: 'v1 phase=cf-dispatch-started' },
        ],
        sourceRunStatus: 'completed',
        cfDeployments,
        cfVersions,
      }),
    ).toEqual({
      action: 'CONFLICT_MULTIPLE_MATCHES',
      shouldReDeploy: false,
      reason: 'MULTIPLE_CF_MATCHES',
      manualVerificationRequired: true,
    });

    // Verified empty statusHistory (crash right after POST /deployments before POST queued)
    expect(
      evaluateCloudflareRecovery({
        deployment: dep,
        statusHistory: [],
        statusHistoryFetchError: false,
        sourceRunStatus: 'completed',
        cfDeployments: [],
        cfVersions: [],
      }),
    ).toEqual({
      action: 'CLEAR_NOT_STARTED_PRE_DISPATCH',
      shouldReDeploy: false,
      reason: 'PROVEN_NOT_STARTED_BEFORE_CF_DISPATCH',
      manualVerificationRequired: false,
    });
  });

  it('review regression: ignores memos inside HTML comments or fenced code blocks, rejects external repo URLs, and rejects lastEditedAt with empty edits (Finding 8)', () => {
    const validMemo = makePrBody();
    expect(parseCanonicalPrMemo(`<!--\n${validMemo}\n-->`, REPO)).toEqual({
      ok: false,
      reason: 'MISSING_MEMO_SECTION',
    });
    expect(
      parseCanonicalPrMemo(`\`\`\`markdown\n${validMemo}\n\`\`\``, REPO),
    ).toEqual({
      ok: false,
      reason: 'MISSING_MEMO_SECTION',
    });

    const bodyWithExternalUrl = makePrBody({
      evidence: `https://github.com/${REPO}/actions/runs/100 および https://github.com/rymetry/other-sandbox/pull/4#issuecomment-999999`,
    });
    const parsedExternal = parseCanonicalPrMemo(bodyWithExternalUrl, REPO);
    expect(parsedExternal.ok).toBe(true);
    if (parsedExternal.ok && parsedExternal.memo) {
      expect(parsedExternal.memo.evidenceRefs).toEqual([
        { kind: 'run', runId: 100, repo: REPO },
      ]);
      expect(parsedExternal.memo.externalEvidenceUrls).toEqual([
        'https://github.com/rymetry/other-sandbox/pull/4#issuecomment-999999',
      ]);
    }

    const resEditedEmpty = resolveExplicitDecisionTimestamp({
      body: validMemo,
      repoFullName: REPO,
      expectedTuple: {
        holdEventId: 'CE_RELEASE_2',
        baseSha: SHA_A,
        headSha: SHA_B_HEAD,
        lastDeployedSha: SHA_A,
      },
      author: 'rymetry',
      editor: 'rymetry',
      createdAt: '2026-12-19T02:05:00Z',
      lastEditedAt: '2026-12-19T02:10:00Z',
      mergedAt: '2026-12-19T02:20:00Z',
      edits: [],
      editsTotalCount: 0,
      owners: OWNERS,
    });
    expect(resEditedEmpty).toEqual({
      ok: false,
      reason: 'UNPROVABLE_EDIT_HISTORY',
    });
  });

  it('review regression: stop confirmation ignores verify-and-build and notify-post-deploy while blocking on active deploy jobs (Finding 9)', () => {
    expect(DEPLOY_MUTATING_JOB_NAMES).toEqual(['deploy', 'rollback']);
    const openHold = evaluateHoldIssue(
      {
        repo: REPO,
        number: 99,
        author: 'rymetry',
        isPullRequest: false,
        state: 'OPEN',
        stateReason: null,
        latestClosedEvent: null,
      },
      { expectedRepo: REPO, expectedIssueNumber: 99, owners: OWNERS },
    );
    const res = evaluateStopConfirmation({
      holdState: openHold,
      deployments: [],
      activeDeployJobs: [
        {
          workflowPath: '.github/workflows/deploy-production.yml',
          runId: 1001,
          jobId: 10,
          jobName: 'verify-and-build',
          status: 'in_progress',
        },
        {
          workflowPath: '.github/workflows/deploy-production.yml',
          runId: 1002,
          jobId: 11,
          jobName: 'notify-post-deploy',
          status: 'in_progress',
        },
      ],
      excludeSelf: null,
    });
    expect(res.status).toBe('STOP_CONFIRMED');
  });

  it('review regression: parseCloudflareApiList, evaluateManualDeployHoldGate, validateRollbackTarget, and evaluateManualReconcileOverride enforce fail-closed boundaries (Findings 4, 5, 6)', () => {
    expect(() =>
      parseCloudflareApiList(
        { success: true, result: { weird: 1 } },
        'deployments',
      ),
    ).toThrow();
    expect(() =>
      parseCloudflareApiList(
        { success: false, result: { deployments: [] } },
        'deployments',
      ),
    ).toThrow();
    expect(
      parseCloudflareApiList(
        { success: true, result: { deployments: [{ id: 'd1' }] } },
        'deployments',
      ),
    ).toEqual([{ id: 'd1' }]);

    expect(
      evaluateManualReconcileOverride({
        deploymentId: 50,
        recoveryAction: 'CONFLICT_MULTIPLE_MATCHES',
        confirmNotDeployed: true,
        targetDeploymentId: 50,
        reason: 'checked cf',
        cfApiError: false,
      }),
    ).toEqual({
      allowed: false,
      reason: 'CANNOT_OVERRIDE_MULTIPLE_CF_MATCHES',
    });
    expect(
      evaluateManualReconcileOverride({
        deploymentId: 50,
        recoveryAction: 'INDETERMINATE',
        confirmNotDeployed: true,
        targetDeploymentId: 51,
        reason: 'checked cf',
        cfApiError: false,
      }),
    ).toEqual({
      allowed: false,
      reason: 'TARGET_DEPLOYMENT_ID_MISMATCH',
    });
    expect(
      evaluateManualReconcileOverride({
        deploymentId: 50,
        recoveryAction: 'INDETERMINATE',
        confirmNotDeployed: true,
        targetDeploymentId: 50,
        reason: 'checked cf dashboard',
        cfApiError: false,
      }),
    ).toEqual({ allowed: true, reason: 'OK' });

    const openHold = evaluateHoldIssue(
      {
        repo: REPO,
        number: 99,
        author: 'rymetry',
        isPullRequest: false,
        state: 'OPEN',
        stateReason: null,
        latestClosedEvent: null,
      },
      { expectedRepo: REPO, expectedIssueNumber: 99, owners: OWNERS },
    );
    const unavailableHold = evaluateHoldIssue(
      { fetchError: true },
      { expectedRepo: REPO, expectedIssueNumber: 99, owners: OWNERS },
    );
    const untrustedClose = evaluateHoldIssue(
      {
        repo: REPO,
        number: 99,
        author: 'rymetry',
        isPullRequest: false,
        state: 'CLOSED',
        stateReason: 'NOT_PLANNED',
        latestClosedEvent: null,
      },
      { expectedRepo: REPO, expectedIssueNumber: 99, owners: OWNERS },
    );
    const releasedHold = makeReleasedHold();

    expect(
      evaluateManualDeployHoldGate({
        mode: 'early-deploy',
        holdState: openHold,
      }),
    ).toEqual({ ok: true, reason: 'OK' });
    expect(
      evaluateManualDeployHoldGate({
        mode: 'early-deploy',
        holdState: unavailableHold,
      }),
    ).toEqual({ ok: false, reason: 'HOLD_ISSUE_UNAVAILABLE' });
    expect(
      evaluateManualDeployHoldGate({
        mode: 'early-deploy',
        holdState: untrustedClose,
      }),
    ).toEqual({ ok: false, reason: 'HOLD_CLOSED_UNTRUSTED' });
    expect(
      evaluateManualDeployHoldGate({
        mode: 'early-deploy',
        holdState: releasedHold,
      }),
    ).toEqual({ ok: false, reason: 'EARLY_DEPLOY_NOT_ON_HOLD' });

    const liveState = deriveLiveDeploymentState([
      {
        databaseId: 1,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        sha: SHA_A,
        payload: {
          schema: DEPLOY_RECORD_SCHEMA,
          deployMode: 'forward',
          deployRequestId: 'req-a',
          targetSha: SHA_A,
        },
        latestState: 'success',
        latestDescription: 'v1 at=2026-12-19T01:00:00Z ver=ver-a dep=dep-a',
      },
    ]);
    expect(
      validateRollbackTarget({
        liveState,
        targetSha: SHA_C,
        rollbackVersionId: 'ver-a',
        cfVersions: [{ id: 'ver-a', tag: 'req-a' }],
      }),
    ).toEqual({ ok: false, reason: 'ROLLBACK_TARGET_PAIR_NOT_IN_HISTORY' });
    expect(
      validateRollbackTarget({
        liveState,
        targetSha: SHA_A,
        rollbackVersionId: 'ver-a',
        cfVersions: [],
      }),
    ).toEqual({
      ok: false,
      reason: 'ROLLBACK_VERSION_NOT_FOUND_ON_CLOUDFLARE',
    });
    expect(
      validateRollbackTarget({
        liveState,
        targetSha: SHA_A,
        rollbackVersionId: 'ver-a',
        cfVersions: [{ id: 'ver-a', tag: 'req-a' }],
      }),
    ).toMatchObject({ ok: true, reason: 'OK' });
  });
});
