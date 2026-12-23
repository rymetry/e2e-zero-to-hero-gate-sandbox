import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  assertRecoveryObservation,
  assertRecoveryStatuses,
  DEPLOY_MUTATING_JOB_NAMES,
  DEPLOY_RECORD_ENVIRONMENT,
  DEPLOY_RECORD_SCHEMA,
  DEPLOY_WORKFLOW_PATHS,
  decideNextCloudflarePage,
  deriveLiveDeploymentState,
  EXPECTED_WORKER_NAME,
  evaluateCloudflareRecovery,
  evaluateHoldIssue,
  evaluateManualReconcileOverride,
  evaluateNormalPrRelease,
  evaluateStopConfirmation,
  extractRealCfDeploymentMeta,
  formatSuccessStatusDescription,
  GITHUB_ACTIONS_APP_ID,
  isNoneOrEmptyValue,
  isPlaceholderText,
  isSha40,
  isTrustedOwner,
  PHASE_CF_DISPATCH_STARTED,
  PHASE_PRE_FENCE,
  parseCanonicalPrMemo,
  parseCloudflareApiList,
  parseCloudflareApiPage,
  parseDeploymentPayload,
  parseStrictIsoMs,
  parseStructuredKeyValues,
  planDeploymentRecovery,
  REQUIRED_CHECK_NAME,
  recoveryReceipt,
  resolveExplicitDecisionTimestamp,
  selectHighestEligibleCommit,
  selectPendingBaseline,
  stripVisibleMarkdownIgnoredRegions,
  TEMPLATE_PLACEHOLDER_PATTERN,
  validateCanonicalMemoContent,
  validateRollbackTarget,
  validateStaticAssetsWranglerConfig,
  verifyArtifactManifestBinding,
  verifyEvidenceCommentBody,
  verifyReferencedEvidence,
} from './deploy-gate.mjs';
import { evaluateDeployHoldGate } from './release-hold.mjs';
import {
  evaluateHoldIssue as evaluateHoldIssueFromShared,
  extractGhHttpStatus,
  isGhHttpStatus,
  isNoneOrEmptyValue as isNoneOrEmptyValueFromShared,
  isPlaceholderText as isPlaceholderTextFromShared,
  isTrustedOwner as isTrustedOwnerFromShared,
  parseStrictIsoMs as parseStrictIsoMsFromShared,
  resolveNextGraphqlCursor,
  TEMPLATE_PLACEHOLDER_PATTERN as TEMPLATE_PLACEHOLDER_PATTERN_FROM_SHARED,
} from './release-shared.mjs';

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

function proofBody(detail: string) {
  return `| 項目 | 記入内容 |\n| --- | --- |\n| head SHA | ${SHA_B_HEAD} |\n| 公開前必須結果 | 合格 |\n${detail}`;
}

function makePrBody({
  desc = 'Update docs',
  lastDep = SHA_A,
  base = SHA_A,
  head = SHA_B_HEAD,
  holdEventId = 'CE_RELEASE_2',
  impact = '運用スクリプトのみ',
  evidence = head !== SHA_B_HEAD
    ? 'pnpm check 合格'
    : 'CI pass ([run](https://github.com/rymetry/e2e-zero-to-hero/actions/runs/9001))',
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
    '| 公開前必須結果 | 合格 |',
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

  it('binds the configured Worker to the independently pinned destination', () => {
    const worker = 'e2e-zero-to-hero-gate-sandbox';
    const config = JSON.parse(
      readFileSync(
        new URL('../../wrangler.jsonc', import.meta.url),
        'utf8',
      ).replace(/^\s*\/\/.*$/gm, ''),
    );
    expect(EXPECTED_WORKER_NAME).toBe(worker);
    expect(config.name).toBe(worker);
    expect(validateStaticAssetsWranglerConfig(config)).toEqual({
      ok: true,
      reason: 'OK',
    });
    expect(
      validateStaticAssetsWranglerConfig(
        { ...config, name: 'e2e-zero-to-hero' },
        'e2e-zero-to-hero-gate-sandbox',
      ),
    ).toEqual({ ok: false, reason: 'WORKER_NAME_MISMATCH' });
  });

  it('exports stable release-gate protocol constants', () => {
    expect(DEPLOY_RECORD_ENVIRONMENT).toBe('sandbox-step4-3224b27');
    expect(DEPLOY_RECORD_SCHEMA).toBe('deploy-record-v2');
    expect(REQUIRED_CHECK_NAME).toBe('check');
    expect(GITHUB_ACTIONS_APP_ID).toBe(15368);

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
              environment: 'sandbox-step4-3224b27',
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
            environment: 'sandbox-step4-3224b27',
            payload: { schema: 'deploy-record-v1' },
            latestState: 'in_progress',
          },
          {
            databaseId: 203,
            environment: 'sandbox-step4-3224b27',
            payload: null,
            latestState: 'in_progress',
          },
          {
            databaseId: 204,
            environment: 'sandbox-step4-3224b27',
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
        environment: 'sandbox-step4-3224b27',
        sha: SHA_A,
        payload: { schema: 'deploy-record-v2', targetSha: SHA_A },
        latestState: null,
      },
      {
        databaseId: 11,
        environment: 'sandbox-step4-3224b27',
        sha: SHA_A,
        payload: { schema: 'deploy-record-v2', targetSha: SHA_A },
        latestState: 'IN_PROGRESS',
      },
      {
        databaseId: 12,
        environment: 'sandbox-step4-3224b27',
        sha: SHA_A,
        payload: { schema: 'deploy-record-v2', targetSha: SHA_A },
        latestState: 'QUEUED',
      },
      {
        databaseId: 13,
        environment: 'sandbox-step4-3224b27',
        sha: SHA_A,
        payload: { schema: 'deploy-record-v2', targetSha: SHA_A },
        latestState: 'PENDING',
      },
      {
        databaseId: 14,
        environment: 'sandbox-step4-3224b27',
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
        environment: 'sandbox-step4-3224b27',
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
        environment: 'sandbox-step4-3224b27',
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
        environment: 'sandbox-step4-3224b27',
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
        environment: 'sandbox-step4-3224b27',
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
        environment: 'sandbox-step4-3224b27',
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
        environment: 'sandbox-step4-3224b27',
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
        environment: 'sandbox-step4-3224b27',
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
          environment: 'sandbox-step4-3224b27',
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
          environment: 'sandbox-step4-3224b27',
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
          environment: 'sandbox-step4-3224b27',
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
          environment: 'sandbox-step4-3224b27',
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
          environment: 'sandbox-step4-3224b27',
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

  it.each([' ', '  ', '   '])(
    'rejects a second indented ATX memo (%j)',
    (indent) => {
      const body =
        makePrBody() +
        '\n\n## 関連 Issue\n\n' +
        makePrBody({ decision: '公開保留' }).replace(
          '### 差分検証メモ',
          `${indent}### 差分検証メモ`,
        );
      expect(parseCanonicalPrMemo(body, REPO)).toEqual({
        ok: false,
        reason: 'MULTIPLE_MEMO_SECTIONS',
        diagnostic:
          'PR 本文 29 行目の見出しが重複しています。差分検証メモを一つにまとめてください',
      });
    },
  );

  it.each([
    `**https://github.com/${REPO}/pull/80#issuecomment-501**`,
    `https://github.com/${REPO}/pull/80#issuecomment-501.`,
  ])('reads a formatted comment URL (%s)', (evidence) => {
    expect(parseCanonicalPrMemo(makePrBody({ evidence }), REPO)).toMatchObject({
      ok: true,
      memo: {
        invalidEvidenceReference: false,
        evidenceRefs: [{ kind: 'comment', commentId: 501, repo: REPO }],
      },
    });
  });

  it('rejects multiple memo headings and extracts comment and run IDs', () => {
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
      {
        ok: false,
        reason: 'MULTIPLE_MEMO_SECTIONS',
        diagnostic:
          'PR 本文 23 行目の見出しが重複しています。差分検証メモを一つにまとめてください',
      },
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

    const richBody = [
      '###  差分検証メモ   ',
      '| 項目 | 内容 |',
      '| --- | --- |',
      `  | 前回配信 SHA | \` ${SHA_A} \` |  `,
      `| base SHA | \`${SHA_A}\` |`,
      `| head SHA | \`${SHA_B_HEAD}\` |`,
      '| 保留解除基準 | ` CE_RELEASE_2 ` |',
      '| 影響範囲と選定理由 | `a` と `b` |',
      '| 確認結果・証跡リンク | 変更 `foo` |',
      '| 未検証の必須項目と理由 | なし |',
      '| 公開前判定 | 公開可能 |',
      '## 次のセクション',
      '| 補足 | 更新の記録 |',
    ].join('\n');
    const richParsed = parseCanonicalPrMemo(richBody, REPO);
    expect(richParsed).toEqual({
      ok: true,
      notes: [
        { label: '影響範囲と選定理由', value: '`a` と `b`', line: 8 },
        { label: '確認結果・証跡リンク', value: '変更 `foo`', line: 9 },
        { label: '未検証の必須項目と理由', value: 'なし', line: 10 },
      ],
      memo: {
        lastDeployedSha: SHA_A,
        baseSha: SHA_A,
        headSha: SHA_B_HEAD,
        holdEventId: 'CE_RELEASE_2',
        impactSummary: '`a` と `b`',
        requiredResult: '',
        evidenceCell: '変更 `foo`',
        unverifiedCell: 'なし',
        decision: '公開可能',
        evidenceRefs: [],
        externalEvidenceUrls: [],
        invalidEvidenceReference: false,
      },
    });

    expect(parseCanonicalPrMemo('### 差分検証メモ\n\nメモのみ', REPO)).toEqual({
      ok: false,
      reason: 'INVALID_MEMO_TABLE',
      diagnostic:
        'PR 本文 3 行目の説明を表の後に移し、見出し直下に表を置いてください',
    });

    const memoWithNotes = makePrBody().replace(
      '## 関連 Issue',
      '| --注記 | A |\n| --注記 | B |\n| 注記-- | A |\n| 注記-- | B |',
    );
    expect(parseCanonicalPrMemo(memoWithNotes, REPO)).toEqual(
      parseCanonicalPrMemo(makePrBody(), REPO),
    );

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
      [
        9001,
        {
          exists: true,
          status: 'completed',
          conclusion: 'success',
          head_sha: SHA_B_HEAD,
          path: '.github/workflows/ci.yml',
          event: 'pull_request',
          repository: { full_name: REPO },
          pull_requests: [],
        },
      ],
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

  describe('structured release decisions', () => {
    const evidence = 'pnpm test 合格';
    const body = makePrBody({ evidence });

    function evaluate(
      body: string,
      commentBody = proofBody(evidence),
      prNumber = 80,
    ) {
      const comment = {
        exists: true,
        author: 'rymetry',
        editor: null,
        createdAt: '2026-12-19T02:07:00Z',
        lastEditedAt: null,
        edits: [],
        editsTotalCount: 0,
        issue_url: `https://api.github.com/repos/${REPO}/issues/${prNumber}`,
        body: commentBody,
      };
      return evaluateNormalPrRelease({
        repoFullName: REPO,
        pr: makeValidPr({ body }),
        evidenceContext: {
          commentsById: new Map([[501, comment]]),
          runsById: new Map(),
        },
        holdState: makeReleasedHold(),
        liveState: makeLiveState(),
        isAncestorFn: isAncestorInChain,
        owners: OWNERS,
      });
    }

    it.each([
      '修正前に失敗し修正後に成功',
      'CI は赤のまま',
      '観点 18 は配信後、X-04 変異テスト未検証',
      '確認中の証跡は失効。再検証で 1 failed, 2 passed',
      'ログでは不合格と表示されることを確認',
      '<Callout> を変更',
      'Astro の <slot /> を変更',
      '所要 <2 分、カバレッジ >80%',
      'Map<string, number> の型を修正',
      '影響先（例: 第 03 章）を確認',
      'TBD だった項目、未記入 だった項目を確認',
      '<u>下線</u>',
    ])(
      'keeps the decision independent of prose in each memo field and comment: %s',
      (text) => {
        for (const memo of [
          { impact: text },
          { evidence: text },
          { unverified: text },
        ]) {
          expect(evaluate(makePrBody({ evidence, ...memo }))).toMatchObject({
            ok: true,
            reason: 'ELIGIBLE',
          });
        }
        const detail = [text, `| X-04 | ${text} |`, '~~~', text, '~~~'].join(
          '\n',
        );
        expect(
          evaluate(
            makePrBody({ evidence: '#issuecomment-501' }),
            proofBody(detail),
          ),
        ).toMatchObject({
          ok: true,
          reason: 'ELIGIBLE',
        });
      },
    );

    it.each([
      '| 公開前判定&nbsp; | 公開保留 |',
      '| 公開前判定\ufe0e | 公開保留 |',
      '| 公開\u3164前判定 | 公開保留 |',
      '| 公開前![注](image)判定 | 公開保留 |',
      '| 公開前判定[^1] | 公開保留 |',
      '> | 公開前判定 | 公開保留 |',
      '- | 公開前必須結果 | 不合格 |',
      '<table><tr><td>公開前判定</td><td>公開保留</td></tr></table>',
      '## 取消\n\n| 公開前判定 | 公開保留 |',
    ])('rejects competing rows anywhere in either record: %s', (row) => {
      for (const document of [`${body}\n\n${row}`, `${row}\n\n${body}`]) {
        expect(evaluate(document)).toEqual({
          ok: false,
          reason: 'DUPLICATE_MEMO_ROW',
          intentionalSkip: false,
        });
      }
      expect(verifyEvidenceCommentBody(proofBody(row))).toEqual({
        ok: false,
        reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
      });
    });

    it.each([
      '## 差分検証メモ',
      '#### 差分検証メモ',
      '### 差分検証メモ（更新）',
      '### 差分検証メモ&nbsp;',
      '<h3>差分検証メモ</h3>',
      '差分検証メモ\n=======',
    ])(
      'rejects a competing heading on either side of the memo: %s',
      (heading) => {
        const held = `${heading}\n\n| 公開前判定 | 公開保留 |`;
        for (const document of [`${body}\n\n${held}`, `${held}\n\n${body}`]) {
          expect(evaluate(document)).toEqual({
            ok: false,
            reason: 'INVALID_MEMO_HEADING',
            intentionalSkip: false,
          });
        }
      },
    );

    it.each(['~~~', '<!--'])(
      'refuses to hide a cancellation after an unclosed %s',
      (start) => {
        const withdrawal = `${start}\n| 公開前判定 | 公開保留 |`;
        expect(evaluate(`${body}\n\n${withdrawal}`)).toEqual({
          ok: false,
          reason: 'INVALID_MEMO_TABLE',
          intentionalSkip: false,
        });
        expect(verifyEvidenceCommentBody(proofBody(withdrawal))).toEqual({
          ok: false,
          reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
        });
      },
    );

    it.each([
      '#### 参考\n\n| 項目 | 内容 |\n| --- | --- |',
      '| 項目 | 内容 |\n| --- | --- |',
      '',
      '途中の注記',
    ])(
      'never completes the release tuple from another table: %j',
      (separator) => {
        const split = body.replace(
          '| 公開前判定 |',
          `${separator}\n| 公開前判定 |`,
        );
        expect(evaluate(split)).toEqual({
          ok: false,
          reason: 'DUPLICATE_MEMO_ROW',
          intentionalSkip: false,
        });
        const comment = proofBody(evidence).replace(
          '| 公開前必須結果 |',
          `${separator}\n| 公開前必須結果 |`,
        );
        expect(verifyEvidenceCommentBody(comment)).toEqual({
          ok: false,
          reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
        });
      },
    );

    it.each([
      '#### 参考\n| 項目 | 内容 |\n| --- | --- |',
      '先に別の文章\n| 項目 | 内容 |\n| --- | --- |',
      '| 項目 | 内容 |\n| -  -  - | --- |',
      '| 分類 | 値 |\n| --- | --- |',
      '',
    ])(
      'requires the template table immediately below the heading: %j',
      (header) => {
        expect(
          evaluate(body.replace('| 項目 | 内容 |\n| --- | --- |', header)),
        ).toEqual({
          ok: false,
          reason: 'INVALID_MEMO_TABLE',
          intentionalSkip: false,
        });
      },
    );

    it('allows unrelated tables and bracketed text, but verifies every link', () => {
      const summary = 'pnpm test [992 passed] - [x] pnpm check 成功';
      expect(
        evaluate(
          `${makePrBody({ evidence: summary })}\n\n#### 更新ログ\n| 日時 | 内容 |\n| --- | --- |\n| 今日 | 確認済み |`,
        ),
      ).toMatchObject({
        ok: true,
        reason: 'ELIGIBLE',
      });
      const url = `www.github.com/${REPO}`;
      const parsed = parseCanonicalPrMemo(
        makePrBody({
          evidence: `${summary} ${url}/actions/runs/77 ${url}/pull/80#issuecomment-31 #issuecomment-43`,
        }),
        REPO,
      );
      expect(parsed).toMatchObject({
        ok: true,
        memo: {
          invalidEvidenceReference: false,
          externalEvidenceUrls: [],
          evidenceRefs: [
            { kind: 'comment', commentId: 31, repo: REPO },
            { kind: 'comment', commentId: 43, repo: REPO },
            { kind: 'run', runId: 77, repo: REPO },
          ],
        },
      });
      expect(
        evaluate(
          `${makePrBody({ evidence: summary })}\n\n[992 PASSED]: https://example.org`,
        ),
      ).toEqual({
        ok: false,
        reason: 'EVIDENCE_REFERENCE_INVALID',
        intentionalSkip: false,
      });
    });

    it('requires each memo row exactly once, including empty or disguised duplicates', () => {
      const fields = body
        .split('\n')
        .filter((line) => line.startsWith('| '))
        .slice(2);
      const missingReasons = new Map([
        ['前回配信 SHA', 'RECORDED_LAST_DEPLOYED_SHA_INVALID'],
        ['base SHA', 'RECORDED_BASE_SHA_MISMATCH'],
        ['head SHA', 'RECORDED_HEAD_SHA_MISMATCH'],
        ['保留解除基準', 'HOLD_EVENT_ID_MISMATCH'],
        ['影響範囲と選定理由', 'IMPACT_SUMMARY_MISSING'],
        ['公開前必須結果', 'REQUIRED_RESULT_NOT_PASSED'],
        ['確認結果・証跡リンク', 'EVIDENCE_MISSING'],
        ['未検証の必須項目と理由', 'UNVERIFIED_FIELD_MISSING'],
        ['公開前判定', 'PR_DECISION_NOT_RELEASABLE'],
      ]);
      expect(fields).toHaveLength(missingReasons.size);
      for (const row of fields) {
        const key = row.split('|')[1].trim();
        expect(evaluate(body.replace(`${row}\n`, '')), row).toEqual({
          ok: false,
          reason: missingReasons.get(key),
          intentionalSkip: false,
        });
        for (const duplicate of [
          row,
          `| ${key} |`,
          row.replace(/^\| (.*?) \|/, '| **$1** |'),
        ]) {
          expect(
            evaluate(body.replace(row, `${row}\n${duplicate}`)),
            duplicate,
          ).toEqual({
            ok: false,
            reason: 'DUPLICATE_MEMO_ROW',
            intentionalSkip: false,
          });
        }
      }
    });

    it.each(['不合格', '未検証', '合格予定', '合格 | 不合格', '合格（仮）'])(
      'rejects a nonpassing aggregate even with successful evidence: %s',
      (result) => {
        expect(
          evaluate(
            body.replace(
              '| 公開前必須結果 | 合格 |',
              `| 公開前必須結果 | ${result} |`,
            ),
          ),
        ).toEqual({
          ok: false,
          reason: 'REQUIRED_RESULT_NOT_PASSED',
          intentionalSkip: false,
        });
      },
    );

    it.each([
      ['公開可能（仮）', 'PR_DECISION_NOT_RELEASABLE', false],
      ['公開保留', 'PR_DECISION_HOLD', true],
      ['公開保留（確認中）', 'PR_DECISION_HOLD', true],
    ] as const)(
      'rejects a decision other than an explicit release: %s',
      (decision, reason, intentionalSkip) => {
        expect(evaluate(makePrBody({ evidence, decision }))).toEqual({
          ok: false,
          reason,
          intentionalSkip,
        });
      },
    );

    it('requires a unique matching head and passing aggregate in the referenced PR comment', () => {
      const memo = makePrBody({ evidence: '#issuecomment-501' });
      const proof = proofBody(evidence);
      const passing = { ok: true, reason: 'ELIGIBLE' };
      const rejected = {
        ok: false,
        reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
        intentionalSkip: false,
      };
      expect(evaluate(memo, proof)).toMatchObject(passing);
      expect(evaluate(memo, proof, 81)).toEqual(rejected);
      expect(evaluate(memo, proofBody(''))).toMatchObject(passing);
      expect(
        evaluate(memo, proofBody('| 公開前判定 | 公開可能 |')),
      ).toMatchObject(passing);
      expect(
        evaluate(
          memo,
          proofBody(
            '<!-- | 公開前判定 | 公開保留 | -->\n~~~\n| 公開前判定 | 公開保留 |\n~~~',
          ),
        ),
      ).toMatchObject(passing);
      for (const invalid of [
        proof.replace(SHA_B_HEAD, SHA_C_HEAD),
        proof.replace(/^.*\n/, ''),
        proof.replace('| 公開前必須結果 | 合格 |', ''),
        proof.replace('合格', '不合格'),
        proof.replace('合格', '未検証'),
        proof.replace('合格', '合格予定'),
        proofBody(`| head SHA | ${SHA_B_HEAD} |`),
        proofBody('| 公開前必須結果 | 合格 |'),
        proofBody('| 公開前判定 | 公開可能 |\n| 公開前判定 | 公開可能 |'),
        proofBody('| 公開前判定 | 公開保留 |'),
        proofBody('| 公開前判定 | 公開保留（確認中） |'),
        proofBody('| 公開前判定 | |'),
        proofBody('| 公開前判定 | 公開可能（仮） |'),
        proofBody('| 公開前判定 | 公開可能 | 公開保留 |'),
        proofBody('| **公開前判定** | 公開保留 |'),
        proofBody('公開前判定 | 公開保留 |'),
        proofBody('| 公開前判定 | 公開保留'),
      ]) {
        expect(evaluate(memo, invalid), invalid).toEqual(rejected);
      }
    });

    it('accepts references wrapped in Markdown code and separated by commas', () => {
      const parsed = parseCanonicalPrMemo(
        makePrBody({
          evidence: `\`https://github.com/${REPO}/actions/runs/55\`, https://github.com/${REPO}/issues/80#issuecomment-13,#issuecomment-99`,
        }),
        REPO,
      );
      expect(parsed).toMatchObject({
        ok: true,
        memo: {
          invalidEvidenceReference: false,
          externalEvidenceUrls: [],
          evidenceRefs: [
            { kind: 'comment', commentId: 13, repo: REPO },
            { kind: 'comment', commentId: 99, repo: REPO },
            { kind: 'run', runId: 55, repo: REPO },
          ],
        },
      });
    });

    it.each([
      ['https://example.org/report', 'EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE'],
      [
        'https://github.com/other/project/actions/runs/1',
        'EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE',
      ],
      ['www.example.com/report', 'EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE'],
      [
        'www.github.com/elsewhere/site/actions/runs/12',
        'EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE',
      ],
      ['http://localhost:8787/', 'EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE'],
      [`https://github.com/${REPO}/pull/80`, 'EVIDENCE_REFERENCE_INVALID'],
      [`https://github.com/${REPO}/issues/77`, 'EVIDENCE_REFERENCE_INVALID'],
      [
        `https://github.com/${REPO}/commit/${SHA_A}`,
        'EVIDENCE_REFERENCE_INVALID',
      ],
      [
        'ftp://github.com/other/repo/actions/runs/999',
        'EVIDENCE_REFERENCE_INVALID',
      ],
      ['[記録](docs/release-checklist.md)', 'EVIDENCE_REFERENCE_INVALID'],
      ['[992 passed][ref]', 'EVIDENCE_REFERENCE_INVALID'],
      ['[検証記録][1]', 'EVIDENCE_REFERENCE_INVALID'],
      ['[記録][]', 'EVIDENCE_REFERENCE_INVALID'],
      ['[記録]', 'EVIDENCE_REFERENCE_INVALID'],
      ['[CI](/actions/runs/10)', 'EVIDENCE_REFERENCE_INVALID'],
      ['#issuecomment-abc', 'EVIDENCE_REFERENCE_INVALID'],
      ['#issuecomment-0', 'EVIDENCE_REFERENCE_INVALID'],
      ['#issuecomment-9007199254740992', 'EVIDENCE_REFERENCE_INVALID'],
      [
        `https://github.com/${REPO}/actions/runs/12abc`,
        'EVIDENCE_REFERENCE_INVALID',
      ],
      [
        `https://github.com/${REPO}/pull/80#issuecomment-12abc`,
        'EVIDENCE_REFERENCE_INVALID',
      ],
    ])(
      'checks every reference even after a valid summary and comment: %s',
      (ref, reason) => {
        expect(
          evaluate(
            makePrBody({ evidence: `${evidence} #issuecomment-501 ${ref}` }),
          ),
        ).toEqual({
          ok: false,
          reason,
          intentionalSkip: false,
        });
      },
    );
  });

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
            environment: 'sandbox-step4-3224b27',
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
      [{ impact: 'TBD' }, 'IMPACT_SUMMARY_MISSING'],
      [{ evidence: '' }, 'EVIDENCE_MISSING'],
      [{ evidence: '(未記入)' }, 'EVIDENCE_MISSING'],
      [{ evidence: '<実施結果>' }, 'EVIDENCE_MISSING'],
      [{ unverified: '' }, 'UNVERIFIED_FIELD_MISSING'],
      [{ unverified: '---' }, 'UNVERIFIED_FIELD_MISSING'],
      [{ unverified: '|' }, 'UNVERIFIED_FIELD_MISSING'],
      [{ unverified: '\\|' }, 'UNVERIFIED_FIELD_MISSING'],
      [{ unverified: '例: なし' }, 'UNVERIFIED_FIELD_MISSING'],
    ] as const) {
      expect(
        run({ pr: makeValidPr({ body: makePrBody(fieldOverrides) }) }),
      ).toEqual({
        ok: false,
        reason: expectedReason,
        intentionalSkip: false,
      });
    }

    for (const allowedUnverified of [
      'NONE',
      '観点 18 のみ',
      '観点18のみ',
      '観点 12 未実施',
      '項目Aはなし',
      'なし（残りあり）',
    ]) {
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
        environment: 'sandbox-step4-3224b27',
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

    expect(
      run({
        liveState: makeLiveState(SHA_B, '2026-12-19T02:05:00.000001Z'),
        pr: racePr,
      }),
    ).toMatchObject({ ok: true, reason: 'ELIGIBLE' });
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
            environment: 'sandbox-step4-3224b27',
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
            normalPr: makeValidPr({
              number: 88,
              body: makePrBody({ evidence: 'pnpm check 合格' }),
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
          intentionalSkip: false,
        },
      ],
    });

    // D の第一親 C が範囲から欠落した場合、稼働版 A から連続する B までしか選べない。
    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_D, SHA_B],
        commitMap: new Map([
          [SHA_B, { kind: 'dependabot-pr', dependabot: makeDep() }],
          [
            SHA_D,
            {
              kind: 'dependabot-pr',
              dependabot: makeDep({
                prNumber: 85,
                firstParentSha: SHA_C,
                baseSha: SHA_C,
                headSha: SHA_D_HEAD,
              }),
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
      targetSha: SHA_B,
      evaluations: [
        {
          sha: SHA_D,
          eligible: false,
          reason: 'DEPENDABOT_RANGE_DISCONTINUITY',
        },
        {
          sha: SHA_B,
          eligible: true,
          reason: 'ELIGIBLE_DEPENDABOT_ONLY_PREFIX',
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
          intentionalSkip: false,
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
        environment: 'sandbox-step4-3224b27',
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
    for (const [depOverrides, expectedReason, expectedIntentionalSkip] of [
      [
        { policyEligible: false, policyReasonCode: 'MAJOR_BUMP' },
        'MAJOR_BUMP',
        true,
      ],
      [
        { policyEligible: false, policyReasonCode: '' },
        'DEPENDABOT_POLICY_REJECTED',
        true,
      ],
      [
        { requiredCheckPassed: false, policyReasonCode: 'NPM_ELIGIBLE' },
        'REQUIRED_CI_CHECK_NOT_PASSED',
        false,
      ],
      [
        { firstParentSha: SHA_D0, policyReasonCode: 'NPM_ELIGIBLE' },
        'MERGE_FIRST_PARENT_MISMATCH',
        false,
      ],
      [
        {
          mergeTreeSha: 'bad',
          headTreeSha: 'bad',
          policyReasonCode: 'NPM_ELIGIBLE',
        },
        'MERGE_TREE_MISMATCH',
        false,
      ],
      [
        { mergeTreeSha: TREE_2, policyReasonCode: 'NPM_ELIGIBLE' },
        'MERGE_TREE_MISMATCH',
        false,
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
        intentionalSkip: expectedIntentionalSkip,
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
        prNumber: 80,
        headSha: SHA_B_HEAD,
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
        name: EXPECTED_WORKER_NAME,
        assets: { directory: './dist' },
      }),
    ).toEqual({ ok: true, reason: 'OK' });
    expect(
      validateStaticAssetsWranglerConfig({
        name: EXPECTED_WORKER_NAME,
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

  it('verifyReferencedEvidence validates comment existence, ownership, edit history, pre-merge boundaries, missing results, and run statuses', () => {
    const mergedAt = '2026-12-19T02:20:00Z';
    const mergedMs = Date.parse(mergedAt);
    const commentRef = [
      { kind: 'comment' as const, commentId: 501, repo: REPO },
    ];
    const runRef = [{ kind: 'run' as const, runId: 10, repo: REPO }];

    const validComment = {
      issue_url: `https://api.github.com/repos/${REPO}/issues/80`,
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
      body: proofBody('ローカルビルド・動作確認ともに合格'),
    };

    expect(
      verifyReferencedEvidence([], {
        prNumber: 80,
        headSha: SHA_B_HEAD,
        commentsById: new Map(),
        runsById: new Map(),
        owners: OWNERS,
        mergedMs,
      }),
    ).toEqual({ ok: true, reason: 'OK', detail: '' });

    // 正常: 編集済みオーナーコメント（マージ 1 秒前）+ 成功 run
    expect(
      verifyReferencedEvidence([...commentRef, ...runRef], {
        prNumber: 80,
        headSha: SHA_B_HEAD,
        commentsById: new Map([[501, validComment]]),
        runsById: new Map([
          [
            10,
            {
              exists: true,
              status: 'completed',
              conclusion: 'success',
              head_sha: SHA_B_HEAD,
              path: '.github/workflows/ci.yml',
              event: 'pull_request',
              repository: { full_name: REPO },
              pull_requests: [],
            },
          ],
        ]),
        owners: OWNERS,
        mergedMs,
      }),
    ).toEqual({ ok: true, reason: 'OK', detail: '' });

    // 正常: 未編集オーナーコメント（editor: null, edits: []）
    expect(
      verifyReferencedEvidence(commentRef, {
        prNumber: 80,
        headSha: SHA_B_HEAD,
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
        prNumber: 80,
        headSha: SHA_B_HEAD,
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
          prNumber: 80,
          headSha: SHA_B_HEAD,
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
        {
          lastEditedAt: mergedAt,
          editsTotalCount: 1,
          edits: [
            {
              editor: 'rymetry',
              deletedAt: null,
              createdAt: '2026-12-19T02:19:59Z',
            },
          ],
        },
        'EVIDENCE_COMMENT_POST_MERGE_EDIT',
        '参照証跡コメント #issuecomment-501 がマージ後に編集されています',
      ],
      [
        { editsTotalCount: 0 },
        'EVIDENCE_COMMENT_HISTORY_INCOMPLETE',
        '参照証跡コメント #issuecomment-501 の編集履歴が完全取得できません',
      ],
      [
        { lastEditedAt: '2026-12-19T02:19:58Z' },
        'EVIDENCE_COMMENT_HISTORY_INCOMPLETE',
        '参照証跡コメント #issuecomment-501 の編集履歴が完全取得できません',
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
        '参照証跡コメント #issuecomment-501 の PR・head SHA・公開前必須結果・公開前判定を確認してください',
      ],
      [
        { body: 'WIP のため後で再確認' },
        'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
        '参照証跡コメント #issuecomment-501 の PR・head SHA・公開前必須結果・公開前判定を確認してください',
      ],
    ];
    for (const [
      override,
      expectedReason,
      expectedDetail,
    ] of commentFailureCases) {
      expect(
        verifyReferencedEvidence(commentRef, {
          prNumber: 80,
          headSha: SHA_B_HEAD,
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
        prNumber: 80,
        headSha: SHA_B_HEAD,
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
        prNumber: 80,
        headSha: SHA_B_HEAD,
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
        prNumber: 80,
        headSha: SHA_B_HEAD,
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
        prNumber: 80,
        headSha: SHA_B_HEAD,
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
        name: EXPECTED_WORKER_NAME,
        main: '',
        assets: { directory: './dist' },
      }),
    ).toEqual({ ok: false, reason: 'UNEXPECTED_WORKER_SCRIPT' });
    expect(
      validateStaticAssetsWranglerConfig({ name: EXPECTED_WORKER_NAME }),
    ).toEqual({ ok: false, reason: 'ASSETS_DIRECTORY_MISMATCH' });
    expect(
      validateStaticAssetsWranglerConfig({
        name: EXPECTED_WORKER_NAME,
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

  it('allows valid structured evidence comment with standard unverified heading or X-14 only', () => {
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
        prNumber: 80,
        headSha: SHA_B_HEAD,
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
              issue_url: `https://api.github.com/repos/${REPO}/issues/80`,
              body: proofBody(validCommentBody),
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

  it('distinguishes CONFLICT_MULTIPLE_MATCHES and verified-empty pre-dispatch crash', () => {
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

  it('ignores memos inside HTML comments or fenced code blocks, rejects external repo URLs, and rejects lastEditedAt with empty edits', () => {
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

  it('stop confirmation ignores verify-and-build and notify-post-deploy while blocking on active deploy jobs', () => {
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

  it('parseCloudflareApiList, evaluateDeployHoldGate, validateRollbackTarget, and evaluateManualReconcileOverride enforce fail-closed boundaries', () => {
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
      evaluateDeployHoldGate({ mode: 'rollback', holdState: releasedHold }),
    ).toEqual({ ok: false, reason: 'HOLD_RELEASED' });
    expect(
      evaluateDeployHoldGate({ mode: 'unknown', holdState: releasedHold }),
    ).toEqual({ ok: false, reason: 'INVALID_DEPLOY_MODE' });
    expect(
      evaluateDeployHoldGate({ mode: 'catch-up', holdState: openHold }),
    ).toEqual({ ok: false, reason: 'HOLD_OPEN' });
    expect(
      evaluateDeployHoldGate({
        mode: 'catch-up',
        holdState: releasedHold,
      }),
    ).toEqual({ ok: true, reason: 'OK' });

    expect(
      evaluateDeployHoldGate({
        mode: 'early-deploy',
        holdState: openHold,
      }),
    ).toEqual({ ok: true, reason: 'OK' });
    expect(
      evaluateDeployHoldGate({
        mode: 'early-deploy',
        holdState: unavailableHold,
      }),
    ).toEqual({ ok: false, reason: 'HOLD_ISSUE_UNAVAILABLE' });
    expect(
      evaluateDeployHoldGate({
        mode: 'early-deploy',
        holdState: untrustedClose,
      }),
    ).toEqual({ ok: false, reason: 'HOLD_CLOSED_UNTRUSTED' });
    expect(
      evaluateDeployHoldGate({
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

describe('Markdown evidence and deployment records', () => {
  it('single-pass Markdown scanner gives HTML comments precedence over fences, enforces CommonMark backtick info-string rule, and preserves inline code spans', () => {
    // 1a. HTML comment wrapping ``` must NOT swallow visible failure text after -->
    const commentWithFence = '<!--\n```\n-->\n不合格: X-01 が失敗';
    expect(stripVisibleMarkdownIgnoredRegions(commentWithFence)).toBe(
      '\n\n\n不合格: X-01 が失敗',
    );

    // 1b. Backtick fence info string cannot contain backticks (CommonMark)
    const inlineTripleTicks = '```pnpm test``` で不合格になった\nX-01 未検証';
    expect(stripVisibleMarkdownIgnoredRegions(inlineTripleTicks)).toBe(
      inlineTripleTicks,
    );

    for (const fenced of [
      '```ts\n不合格: 例示\n```',
      '````markdown\n```\n不合格: 例示\n```\n````',
      '~~~`info`~~~\n不合格: 例示\n~~~',
      '   ```sh\n不合格: 例示\n   ```',
    ]) {
      expect(
        stripVisibleMarkdownIgnoredRegions(`${fenced}\n確認完了`).trim(),
      ).toBe('確認完了');
      expect(stripVisibleMarkdownIgnoredRegions(fenced).trim()).toBe('');
      const memoWithFencedExample = makePrBody({
        desc: fenced.replace(
          '不合格: 例示',
          '### 差分検証メモ\n| 項目 | 値 |\n| --- | --- |\n| 公開前判定 | 公開保留 |',
        ),
      });
      const parsedMemo = parseCanonicalPrMemo(memoWithFencedExample, REPO);
      expect(parsedMemo.ok, fenced).toBe(true);
      expect(verifyEvidenceCommentBody(proofBody(fenced))).toEqual({
        ok: true,
        reason: 'OK',
      });
      expect(verifyEvidenceCommentBody(fenced)).toEqual({
        ok: false,
        reason: 'EVIDENCE_COMMENT_EMPTY',
      });
    }

    const indented = '    ```\n不合格: X-01 が失敗';
    expect(stripVisibleMarkdownIgnoredRegions(indented)).toBe(indented);

    // 1c. Inline code spans containing <!-- must NOT truncate the line
    const inlineCommentToken = 'HTML コメント `<!--` の扱い確認で不合格';
    expect(stripVisibleMarkdownIgnoredRegions(inlineCommentToken)).toBe(
      inlineCommentToken,
    );

    const doubleTickCommentToken = '記法 `` `<!--` `` の扱い確認で不合格';
    expect(stripVisibleMarkdownIgnoredRegions(doubleTickCommentToken)).toBe(
      doubleTickCommentToken,
    );

    // 1d. Stray unclosed backtick must NEVER disable subsequent <!-- ... --> stripping
    const strayTickBeforeComment = 'メモ ` 未閉鎖 <!--\n不合格\n--> 確認完了';
    expect(stripVisibleMarkdownIgnoredRegions(strayTickBeforeComment)).toBe(
      'メモ ` 未閉鎖 \n\n 確認完了',
    );

    // Stray backtick in an earlier paragraph or before a line-start HTML comment block must NOT swallow <!-- ... -->
    const strayTickAcrossParagraphs =
      '段落1 ` 未閉鎖\n\n<!--\n不合格\n-->\n\n`ok`';
    expect(stripVisibleMarkdownIgnoredRegions(strayTickAcrossParagraphs)).toBe(
      '段落1 ` 未閉鎖\n\n\n\n\n\n`ok`',
    );

    const strayTickBeforeHtmlBlock = '行1 ` 未閉鎖\n<!--\n不合格\n-->\n`ok`';
    expect(stripVisibleMarkdownIgnoredRegions(strayTickBeforeHtmlBlock)).toBe(
      '行1 ` 未閉鎖\n\n\n\n`ok`',
    );

    // 1e. Unclosed HTML comment strips to EOF, while <!-- inside a fence does NOT bleed outside
    expect(
      stripVisibleMarkdownIgnoredRegions('確認完了 <!-- 未閉鎖\n不合格'),
    ).toBe('確認完了 ');
    expect(
      stripVisibleMarkdownIgnoredRegions(
        '```html\n<!-- unclosed inside fence\n```\n不合格: X-01',
      ).trim(),
    ).toBe('不合格: X-01');
  });

  it('detects http/www/query/uppercase external URLs, masks all URLs before short comment refs, and handles GFM escaped pipes and >2 table cells', () => {
    // 2a. External URLs with http://, www., query params, trailing slash, uppercase, plus non-GitHub URL with #issuecomment-
    const externalBody = makePrBody({
      evidence: [
        'http://github.com/other/repo/issues/1#issuecomment-111',
        'https://www.github.com/Other/Repo/pull/2/?foo=bar#issuecomment-222',
        'https://github.com/other/repo/issues/1?x=#issuecomment-333',
        'http://www.github.com/Other/Repo/actions/runs/444',
        'https://example.com/report#issuecomment-555',
      ].join(' '),
    });
    const parsedExternal = parseCanonicalPrMemo(externalBody, REPO);
    expect(parsedExternal.ok).toBe(true);
    if (parsedExternal.ok && parsedExternal.memo) {
      expect(parsedExternal.memo.evidenceRefs).toEqual([]);
      expect(parsedExternal.memo.externalEvidenceUrls).toEqual([
        'http://github.com/other/repo/issues/1#issuecomment-111',
        'https://www.github.com/Other/Repo/pull/2/?foo=bar#issuecomment-222',
        'https://github.com/other/repo/issues/1?x=#issuecomment-333',
        'http://www.github.com/Other/Repo/actions/runs/444',
        'https://example.com/report#issuecomment-555',
      ]);
      expect(validateCanonicalMemoContent(parsedExternal)).toEqual({
        ok: false,
        reason: 'EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE',
      });
    }

    // 2b. Same-repo case-insensitive URLs with http/www/trailing slash/query are accepted as same-repo evidenceRefs
    const sameRepoMixed = makePrBody({
      evidence: [
        'http://www.github.com/RYMETRY/E2E-ZERO-TO-HERO/pull/77/?tab=1#issuecomment-601',
        'HTTPS://WWW.GITHUB.COM/RYMETRY/E2E-ZERO-TO-HERO/actions/runs/602',
        'https://example.com/notes#issuecomment-999',
      ].join(' '),
    });
    const parsedSameRepo = parseCanonicalPrMemo(sameRepoMixed, REPO);
    expect(parsedSameRepo.ok).toBe(true);
    if (parsedSameRepo.ok && parsedSameRepo.memo) {
      expect(parsedSameRepo.memo.externalEvidenceUrls).toEqual([
        'https://example.com/notes#issuecomment-999',
      ]);
      expect(parsedSameRepo.memo.evidenceRefs).toEqual([
        { kind: 'comment', commentId: 601, repo: REPO },
        { kind: 'run', runId: 602, repo: REPO },
      ]);
    }

    // 2c. GFM escaped pipe (\|, \\\|), unescaped even backslashes (\\|), alignment separator (:---), and >2 cell preservation
    const escapedPipeBody = [
      '### 差分検証メモ',
      '',
      '| 項目 | 内容 |',
      '| :--- | ---: |',
      `| 前回配信 SHA | \`${SHA_A}\` |`,
      `| base SHA | \`${SHA_A}\` |`,
      `| head SHA | \`${SHA_B_HEAD}\` |`,
      '| 保留解除基準 | `CE_RELEASE_2` |',
      '| 影響範囲と選定理由 | `a \\| b` と `c \\\\\\| d` の確認 |',
      '| 公開前必須結果 | 合格 |',
      '| 確認結果・証跡リンク | CI pass `pnpm test \\| grep ok` #issuecomment-701 |',
      '| 未検証の必須項目と理由 | なし |',
      '| 公開前判定 | 公開可能 |',
    ].join('\n');
    const parsedEscaped = parseCanonicalPrMemo(escapedPipeBody, REPO);
    expect(parsedEscaped.ok).toBe(true);
    if (parsedEscaped.ok && parsedEscaped.memo) {
      expect(parsedEscaped.memo.impactSummary).toBe(
        '`a | b` と `c \\\\| d` の確認',
      );
      expect(parsedEscaped.memo.evidenceCell).toBe(
        'CI pass `pnpm test | grep ok` #issuecomment-701',
      );
      expect(parsedEscaped.memo.evidenceRefs).toEqual([
        { kind: 'comment', commentId: 701, repo: REPO },
      ]);
      expect(validateCanonicalMemoContent(parsedEscaped)).toEqual({
        ok: true,
        reason: 'OK',
      });
    }

    // Extra unescaped pipe (>2 cells) must NOT silently drop cells[2..] (including failure marker or external URL)
    const extraCellFailure = makePrBody({
      evidence: 'CI pass | 不合格',
    });
    const parsedExtraFailure = parseCanonicalPrMemo(extraCellFailure, REPO);
    expect(parsedExtraFailure.ok).toBe(true);
    if (parsedExtraFailure.ok && parsedExtraFailure.memo) {
      expect(parsedExtraFailure.memo.evidenceCell).toBe('CI pass | 不合格');
      expect(validateCanonicalMemoContent(parsedExtraFailure)).toEqual({
        ok: true,
        reason: 'OK',
      });
    }

    // Even number of preceding backslashes (\\|) splits the cell while preserving both parts
    const evenBackslashBody = makePrBody({
      evidence: 'path\\\\| https://github.com/other/repo/actions/runs/909',
    });
    const parsedEvenBackslash = parseCanonicalPrMemo(evenBackslashBody, REPO);
    expect(parsedEvenBackslash.ok).toBe(true);
    if (parsedEvenBackslash.ok && parsedEvenBackslash.memo) {
      expect(parsedEvenBackslash.memo.evidenceCell).toBe(
        'path\\\\ | https://github.com/other/repo/actions/runs/909',
      );
      expect(parsedEvenBackslash.memo.externalEvidenceUrls).toEqual([
        'https://github.com/other/repo/actions/runs/909',
      ]);
      expect(validateCanonicalMemoContent(parsedEvenBackslash)).toEqual({
        ok: false,
        reason: 'EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE',
      });
    }
  });

  it('rejects malformed or non-empty latestDescription for baseline instead of falling back to payload.cfDeployedAt', () => {
    const baselinePayload = {
      schema: DEPLOY_RECORD_SCHEMA,
      deployMode: 'baseline',
      deployRequestId: 'base-500',
      targetSha: SHA_A,
      cfDeployedAt: '2026-12-19T00:30:00Z',
      cfVersionId: 'ver-base',
      cfDeploymentId: 'dep-base',
    };

    for (const badDesc of [
      'corrupted non-kv description',
      'v1 at=2026-12-19T01:00:00Z at=2026-12-19T02:00:00Z',
      'v1 bad$key=1',
    ]) {
      expect(
        extractRealCfDeploymentMeta({
          deployMode: 'baseline',
          latestDescription: badDesc,
          payload: baselinePayload,
        }),
      ).toEqual({
        cfDeployedAt: null,
        cfDeployedMs: null,
        cfVersionId: null,
        cfDeploymentId: null,
        liveProbeStatus: null,
      });

      expect(
        deriveLiveDeploymentState([
          {
            databaseId: 500,
            environment: DEPLOY_RECORD_ENVIRONMENT,
            sha: SHA_A,
            payload: baselinePayload,
            latestState: 'SUCCESS',
            latestDescription: badDesc,
          },
        ]),
      ).toEqual({
        ok: false,
        reason: 'MISSING_OR_INVALID_CF_DEPLOYED_AT',
        lastDeployed: null,
        lastRollback: null,
        unresolved: [],
      });
    }

    // Non-empty valid description missing `at=` must also NOT fall back to payload.cfDeployedAt
    expect(
      extractRealCfDeploymentMeta({
        deployMode: 'baseline',
        latestDescription: 'v1 ver=ver-desc dep=dep-desc',
        payload: baselinePayload,
      }),
    ).toEqual({
      cfDeployedAt: null,
      cfDeployedMs: null,
      cfVersionId: 'ver-desc',
      cfDeploymentId: 'dep-desc',
      liveProbeStatus: null,
    });

    // Contrast: empty or absent latestDescription for baseline STILL falls back to payload.cfDeployedAt
    for (const emptyDesc of [null, undefined, '', '   ']) {
      expect(
        extractRealCfDeploymentMeta({
          deployMode: 'baseline',
          latestDescription: emptyDesc,
          payload: baselinePayload,
        }),
      ).toEqual({
        cfDeployedAt: '2026-12-19T00:30:00Z',
        cfDeployedMs: Date.parse('2026-12-19T00:30:00Z'),
        cfVersionId: 'ver-base',
        cfDeploymentId: 'dep-base',
        liveProbeStatus: null,
      });
    }
  });

  it('unifies evaluateHoldIssue and parseStrictIsoMs in release-shared.mjs with case-insensitive trimmed matching and fail-closed empty owners', () => {
    expect(evaluateHoldIssue).toBe(evaluateHoldIssueFromShared);
    expect(parseStrictIsoMs).toBe(parseStrictIsoMsFromShared);

    // Case-insensitive and whitespace-trimmed repo, owners, author, and actor
    const released = evaluateHoldIssueFromShared(
      {
        repo: '  RYMETRY/E2E-ZERO-TO-HERO  ',
        number: 99,
        isPullRequest: false,
        author: '  Rymetry ',
        state: ' closed ',
        stateReason: ' completed ',
        latestClosedEvent: {
          id: '  CE_SHARED_1  ',
          createdAt: '  2026-12-19T02:00:00Z  ',
          actor: ' rYmEtRy ',
          closer: null,
        },
      },
      {
        expectedRepo: 'rymetry/e2e-zero-to-hero',
        expectedIssueNumber: 99,
        owners: ['  RYMETRY  '],
      },
    );
    expect(released).toEqual({
      kind: 'RELEASED',
      blocksDeploy: false,
      reason: 'HOLD_RELEASED',
      holdEventId: 'CE_SHARED_1',
      holdReleasedAt: '2026-12-19T02:00:00Z',
      holdReleasedMs: Date.parse('2026-12-19T02:00:00Z'),
    });

    // Empty or whitespace-only owners MUST fail closed
    for (const emptyOwners of [[], ['', '   ']]) {
      expect(
        evaluateHoldIssueFromShared(
          {
            repo: REPO,
            number: 99,
            isPullRequest: false,
            author: 'rymetry',
            state: 'CLOSED',
            stateReason: 'COMPLETED',
            latestClosedEvent: {
              id: 'CE_SHARED_1',
              createdAt: '2026-12-19T02:00:00Z',
              actor: 'rymetry',
              closer: null,
            },
          },
          {
            expectedRepo: REPO,
            expectedIssueNumber: 99,
            owners: emptyOwners,
          },
        ),
      ).toEqual({
        kind: 'INVALID_OR_UNAVAILABLE',
        blocksDeploy: true,
        reason: 'HOLD_ISSUE_INVALID',
        holdEventId: null,
        holdReleasedAt: null,
        holdReleasedMs: null,
      });
    }

    // Missing closer (undefined instead of null) fails closed as CLOSED_UNTRUSTED
    expect(
      evaluateHoldIssueFromShared(
        {
          repo: REPO,
          number: 99,
          isPullRequest: false,
          author: 'rymetry',
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          latestClosedEvent: {
            id: 'CE_SHARED_1',
            createdAt: '2026-12-19T02:00:00Z',
            actor: 'rymetry',
          },
        },
        { expectedRepo: REPO, expectedIssueNumber: 99, owners: OWNERS },
      ),
    ).toEqual({
      kind: 'CLOSED_UNTRUSTED',
      blocksDeploy: true,
      reason: 'HOLD_CLOSED_UNTRUSTED',
      holdEventId: null,
      holdReleasedAt: null,
      holdReleasedMs: null,
    });
  });

  it('evaluateCloudflareRecovery prioritizes live Cloudflare match / multi-match conflict over transient statusHistoryFetchError', () => {
    const dep = {
      databaseId: 910,
      deployMode: 'forward' as const,
      deployRequestId: 'req-status-err',
      targetSha: SHA_B,
      claimedAt: '2026-12-19T02:25:00Z',
    };

    // 1 unique CF match + statusHistoryFetchError: true -> BACKFILL_SUCCESS (NOT INDETERMINATE)
    expect(
      evaluateCloudflareRecovery({
        deployment: dep,
        statusHistory: [],
        statusHistoryFetchError: true,
        sourceRunStatus: 'completed',
        cfDeployments: [
          {
            id: 'cf-live-1',
            createdOn: '2026-12-19T02:26:00Z',
            message: `deployRequestId=req-status-err mode=forward targetSha=${SHA_B}`,
            versions: [{ versionId: 'ver-live-1', percentage: 100 }],
          },
        ],
        cfVersions: [{ id: 'ver-live-1', tag: 'req-status-err' }],
      }),
    ).toEqual({
      action: 'BACKFILL_SUCCESS',
      shouldReDeploy: false,
      reason: 'UNIQUE_CF_MATCH',
      manualVerificationRequired: false,
      cfDeploymentId: 'cf-live-1',
      cfVersionId: 'ver-live-1',
      cfDeployedAt: '2026-12-19T02:26:00Z',
    });

    // 2 CF matches + statusHistoryFetchError: true -> CONFLICT_MULTIPLE_MATCHES (blocks manual failure override)
    const conflictRes = evaluateCloudflareRecovery({
      deployment: dep,
      statusHistory: [],
      statusHistoryFetchError: true,
      sourceRunStatus: 'completed',
      cfDeployments: [
        {
          id: 'cf-live-1',
          createdOn: '2026-12-19T02:26:00Z',
          message: `deployRequestId=req-status-err mode=forward targetSha=${SHA_B}`,
          versions: [{ versionId: 'ver-live-1', percentage: 100 }],
        },
        {
          id: 'cf-live-2',
          createdOn: '2026-12-19T02:26:05Z',
          message: `deployRequestId=req-status-err mode=forward targetSha=${SHA_B}`,
          versions: [{ versionId: 'ver-live-2', percentage: 100 }],
        },
      ],
      cfVersions: [
        { id: 'ver-live-1', tag: 'req-status-err' },
        { id: 'ver-live-2', tag: 'req-status-err' },
      ],
    });
    expect(conflictRes).toEqual({
      action: 'CONFLICT_MULTIPLE_MATCHES',
      shouldReDeploy: false,
      reason: 'MULTIPLE_CF_MATCHES',
      manualVerificationRequired: true,
    });
    expect(
      evaluateManualReconcileOverride({
        deploymentId: 910,
        recoveryAction: conflictRes.action,
        confirmNotDeployed: true,
        targetDeploymentId: 910,
        reason: 'operator checked',
        cfApiError: false,
      }),
    ).toEqual({
      allowed: false,
      reason: 'CANNOT_OVERRIDE_MULTIPLE_CF_MATCHES',
    });

    // 0 CF matches + statusHistoryFetchError: true -> INDETERMINATE (STATUS_HISTORY_FETCH_ERROR)
    expect(
      evaluateCloudflareRecovery({
        deployment: dep,
        statusHistory: [],
        statusHistoryFetchError: true,
        sourceRunStatus: 'completed',
        cfDeployments: [],
        cfVersions: [],
      }),
    ).toEqual({
      action: 'INDETERMINATE',
      shouldReDeploy: false,
      reason: 'STATUS_HISTORY_FETCH_ERROR',
      manualVerificationRequired: true,
    });
  });
});

describe('Evidence boundaries, ownership and rollback ancestry', () => {
  it('handles protocol-relative URLs, balanced query parens, numeric ID word boundaries, and terminator-aware URL masking', () => {
    // 1a. Markdown link followed by Japanese or ASCII punctuation + #issuecomment-777 extracts both refs
    const linkFollowedByShortRefCases: Array<{
      evidence: string;
      expectedRefs: Array<
        | { kind: 'comment'; commentId: number; repo: string }
        | { kind: 'run'; runId: number; repo: string }
      >;
    }> = [
      {
        evidence: `[CI](https://github.com/${REPO}/actions/runs/100)、#issuecomment-777`,
        expectedRefs: [
          { kind: 'comment', commentId: 777, repo: REPO },
          { kind: 'run', runId: 100, repo: REPO },
        ],
      },
      {
        evidence: `[CI](https://github.com/${REPO}/actions/runs/100)（#issuecomment-777）`,
        expectedRefs: [
          { kind: 'comment', commentId: 777, repo: REPO },
          { kind: 'run', runId: 100, repo: REPO },
        ],
      },
      {
        evidence: `[CI](https://github.com/${REPO}/actions/runs/100),#issuecomment-777`,
        expectedRefs: [
          { kind: 'comment', commentId: 777, repo: REPO },
          { kind: 'run', runId: 100, repo: REPO },
        ],
      },
      {
        evidence: '[CI](https://example.com/report)、#issuecomment-777',
        expectedRefs: [{ kind: 'comment', commentId: 777, repo: REPO }],
      },
      {
        evidence: 'https://example.com/report、#issuecomment-778',
        expectedRefs: [{ kind: 'comment', commentId: 778, repo: REPO }],
      },
      {
        evidence: `https://github.com/${REPO}/issues/1?a=(1)#issuecomment-777`,
        expectedRefs: [{ kind: 'comment', commentId: 777, repo: REPO }],
      },
      {
        evidence: `[ev](//github.com/${REPO}/issues/1#issuecomment-801) [ci](//github.com/${REPO}/actions/runs/802)`,
        expectedRefs: [
          { kind: 'comment', commentId: 801, repo: REPO },
          { kind: 'run', runId: 802, repo: REPO },
        ],
      },
    ];
    expect(linkFollowedByShortRefCases.length).toBeGreaterThan(0);
    for (const tc of linkFollowedByShortRefCases) {
      const parsed = parseCanonicalPrMemo(
        makePrBody({ evidence: tc.evidence }),
        REPO,
      );
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.memo.externalEvidenceUrls).toEqual(
          tc.evidence.includes('example.com')
            ? ['https://example.com/report']
            : [],
        );
        expect(parsed.memo.evidenceRefs).toEqual(tc.expectedRefs);
      }
    }

    // 1b. Protocol-relative external URLs & query strings with balanced parens are caught as externalEvidenceUrls without leaking comment IDs
    const externalUrlCases: Array<{
      evidence: string;
      expectedExternal: string[];
    }> = [
      {
        evidence: '[ev](//github.com/other/repo/issues/1#issuecomment-123)',
        expectedExternal: ['//github.com/other/repo/issues/1#issuecomment-123'],
      },
      {
        evidence: '[ev](//github.com/other/repo/actions/runs/456)',
        expectedExternal: ['//github.com/other/repo/actions/runs/456'],
      },
      {
        evidence: '[ev](//github.com/other/repo/issues/1?x=#issuecomment-123)',
        expectedExternal: [
          '//github.com/other/repo/issues/1?x=#issuecomment-123',
        ],
      },
      {
        evidence:
          'https://github.com/other/repo/issues/1?a=(1)#issuecomment-123',
        expectedExternal: [
          'https://github.com/other/repo/issues/1?a=(1)#issuecomment-123',
        ],
      },
    ];
    expect(externalUrlCases.length).toBeGreaterThan(0);
    for (const tc of externalUrlCases) {
      const parsed = parseCanonicalPrMemo(
        makePrBody({ evidence: tc.evidence }),
        REPO,
      );
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.memo.evidenceRefs).toEqual([]);
        expect(parsed.memo.externalEvidenceUrls).toEqual(tc.expectedExternal);
        expect(validateCanonicalMemoContent(parsed)).toEqual({
          ok: false,
          reason: 'EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE',
        });
      }
    }

    // 1c. Non-GitHub protocol-relative & balanced-paren URLs stay masked; trailing alphanumerics after numeric IDs are not extracted; non-URL // is not matched
    const boundaryParsed = parseCanonicalPrMemo(
      makePrBody({
        evidence: [
          '[ev](//example.com/report?x=#issuecomment-803)',
          'https://example.com/a(1)b#issuecomment-804',
          `https://github.com/${REPO}/actions/runs/100abc`,
          `https://github.com/${REPO}/issues/1#issuecomment-777abc`,
          `https://github.com/${REPO}/actions/runs/100/jobs/200`,
          'ftp://github.com/other/repo/actions/runs/999',
          'foo//github.com/other/repo/actions/runs/998',
        ].join(' '),
      }),
      REPO,
    );
    expect(boundaryParsed.ok).toBe(true);
    if (boundaryParsed.ok) {
      expect(boundaryParsed.memo.externalEvidenceUrls).toEqual([
        '//example.com/report?x=#issuecomment-803',
        'https://example.com/a(1)b#issuecomment-804',
      ]);
      expect(boundaryParsed.memo.invalidEvidenceReference).toBe(true);
      expect(boundaryParsed.memo.evidenceRefs).toEqual([
        { kind: 'run', runId: 100, repo: REPO },
      ]);
    }
  });

  it('handles HTML5 empty comments, non-space fence indents, backslash escapes, and block boundaries for unclosed backticks', () => {
    const markdownSamples = [
      '<!-->\n不合格: X-01 が失敗',
      '<!--->\n不合格: X-01 が失敗',
      '確認 <!--> 不合格: X-01 が失敗',
      '確認 <!---> 不合格: X-01 が失敗',
      '\t```\n不合格: X-01 が失敗',
      '\t~~~\n不合格: X-01 が失敗',
      '\u3000```\n不合格: X-01 が失敗',
      '\u3000~~~\n不合格: X-01 が失敗',
      '\\<!-- 不合格: X-01 が失敗',
      '\\`text` <!--` 不合格: X-01 が失敗',
      [
        '| 項目 | 内容 |',
        '| --- | --- |',
        '| Row1 | ` 未閉鎖 |',
        '| Row2 | `<!--` |',
        '| Row3 | 不合格: X-01 が失敗 |',
      ].join('\n'),
      '| Row1 | ` 未閉鎖 |\n`<!--` 不合格: X-01 が失敗',
      'メモ ` 未閉鎖\n> `<!--` 不合格: X-01 が失敗',
      'メモ ` 未閉鎖\n- `<!--` 不合格: X-01 が失敗',
      'メモ ` 未閉鎖\n1. `<!--` 不合格: X-01 が失敗',
      'メモ ` 未閉鎖\n---\n`<!--` 不合格: X-01 が失敗',
    ];
    expect(markdownSamples.length).toBeGreaterThan(0);
    for (const body of markdownSamples) {
      expect(stripVisibleMarkdownIgnoredRegions(body), body).toContain(
        '不合格: X-01 が失敗',
      );
    }
    expect(
      stripVisibleMarkdownIgnoredRegions(
        '\\\\<!-- 不合格: X-01 が失敗 -->\n確認完了',
      ),
    ).toBe('\\\\\n確認完了');

    // Closing fence accepts trailing space/tab ([ \t]*$), NOT ideographic space (\u3000)
    expect(
      stripVisibleMarkdownIgnoredRegions('```\nline1\n``` \t\nvisible'),
    ).toBe('\n\n\nvisible');
    expect(
      stripVisibleMarkdownIgnoredRegions(
        '```\nline1\n```\u3000\nstill-in-fence\n```\nafter',
      ),
    ).toBe('\n\n\n\n\nafter');
  });

  it('applies case-insensitive trimmed owner comparison consistently across hold, PR decision, evidence, and normal PR release', () => {
    expect(isTrustedOwner).toBe(isTrustedOwnerFromShared);
    expect(isTrustedOwner('rymetry', ['Rymetry'])).toBe(true);
    expect(isTrustedOwner('  RYMETRY ', ['  rymetry  '])).toBe(true);
    expect(isTrustedOwner('alice', ['bob', 'Alice'])).toBe(true);
    for (const [actor, owners] of [
      ['outsider', ['Rymetry']],
      ['', ['']],
      ['   ', ['   ']],
      [null, ['rymetry']],
      [undefined, ['rymetry']],
      [123, ['123']],
      ['rymetry', []],
      ['rymetry', ['', '   ']],
      ['rymetry', [null, 42]],
      ['rymetry', null],
      ['rymetry', 'rymetry'],
    ] as const) {
      expect(isTrustedOwner(actor, owners)).toBe(false);
    }

    const mixedCaseOwners = ['  Rymetry  '];
    const hold = evaluateHoldIssue(
      {
        repo: REPO,
        number: 99,
        isPullRequest: false,
        author: 'rymetry',
        state: 'CLOSED',
        stateReason: 'COMPLETED',
        latestClosedEvent: {
          id: 'CE_RELEASE_2',
          createdAt: '2026-12-19T02:00:00Z',
          actor: 'RYMETRY',
          closer: null,
        },
      },
      { expectedRepo: REPO, expectedIssueNumber: 99, owners: mixedCaseOwners },
    );
    expect(hold.kind).toBe('RELEASED');

    const tuple = {
      holdEventId: 'CE_RELEASE_2',
      baseSha: SHA_A,
      headSha: SHA_B_HEAD,
      lastDeployedSha: SHA_A,
    };
    const prBody = makePrBody({ evidence: '証跡 #issuecomment-701' });

    expect(
      resolveExplicitDecisionTimestamp({
        repoFullName: REPO,
        body: prBody,
        createdAt: '2026-12-19T02:05:00Z',
        lastEditedAt: '2026-12-19T02:06:00Z',
        mergedAt: '2026-12-19T02:20:00Z',
        author: 'rymetry',
        editor: 'RYMETRY',
        editsTotalCount: 1,
        edits: [
          {
            createdAt: '2026-12-19T02:06:00Z',
            deletedAt: null,
            editor: ' rYmEtRy ',
            diff: prBody,
          },
        ],
        owners: mixedCaseOwners,
        expectedTuple: tuple,
      }),
    ).toEqual({
      ok: true,
      reason: 'INITIAL_BODY_ESTABLISHED',
      decisionEstablishedAt: '2026-12-19T02:05:00Z',
      decisionEstablishedMs: Date.parse('2026-12-19T02:05:00Z'),
    });

    const commentsById = new Map([
      [
        701,
        {
          exists: true,
          author: 'rymetry',
          editor: 'RYMETRY',
          createdAt: '2026-12-19T02:04:00Z',
          lastEditedAt: '2026-12-19T02:05:00Z',
          edits: [
            {
              editor: ' rYmEtRy ',
              deletedAt: null,
              createdAt: '2026-12-19T02:05:00Z',
            },
          ],
          editsTotalCount: 1,
          issue_url: `https://api.github.com/repos/${REPO}/issues/90`,
          body: proofBody('確認完了'),
        },
      ],
    ]);

    expect(
      verifyReferencedEvidence(
        [{ kind: 'comment', commentId: 701, repo: REPO }],
        {
          prNumber: 90,
          headSha: SHA_B_HEAD,
          commentsById,
          runsById: new Map(),
          owners: mixedCaseOwners,
          mergedMs: Date.parse('2026-12-19T02:20:00Z'),
        },
      ),
    ).toEqual({ ok: true, reason: 'OK', detail: '' });

    const normalRes = evaluateNormalPrRelease({
      repoFullName: REPO,
      pr: {
        number: 90,
        body: prBody,
        createdAt: '2026-12-19T02:05:00Z',
        lastEditedAt: '2026-12-19T02:06:00Z',
        mergedAt: '2026-12-19T02:20:00Z',
        mergedBy: 'rymetry',
        mergeCommitSha: SHA_B,
        firstParentSha: SHA_A,
        baseSha: SHA_A,
        headSha: SHA_B_HEAD,
        mergeTreeSha: TREE_1,
        headTreeSha: TREE_1,
        author: 'RYMETRY',
        editor: ' rYmEtRy ',
        edits: [
          {
            createdAt: '2026-12-19T02:06:00Z',
            deletedAt: null,
            editor: 'rymetry',
            diff: prBody,
          },
        ],
        editsTotalCount: 1,
        requiredCheckPassed: true,
      },
      evidenceContext: { commentsById, runsById: new Map() },
      holdState: hold,
      liveState: makeLiveState(SHA_A),
      isAncestorFn: isAncestorInChain,
      owners: mixedCaseOwners,
    });
    expect(normalRes).toMatchObject({
      ok: true,
      reason: 'ELIGIBLE',
      intentionalSkip: false,
    });

    // Empty / whitespace-only actors and empty owners MUST fail closed everywhere
    for (const emptyOwners of [[], ['', '   ']]) {
      expect(
        resolveExplicitDecisionTimestamp({
          repoFullName: REPO,
          body: prBody,
          createdAt: '2026-12-19T02:05:00Z',
          lastEditedAt: null,
          mergedAt: '2026-12-19T02:20:00Z',
          author: '',
          editor: null,
          editsTotalCount: 0,
          edits: [],
          owners: emptyOwners,
          expectedTuple: tuple,
        }),
      ).toEqual({ ok: false, reason: 'UNTRUSTED_AUTHOR' });

      expect(
        verifyReferencedEvidence(
          [{ kind: 'comment', commentId: 701, repo: REPO }],
          {
            prNumber: 80,
            headSha: SHA_B_HEAD,
            commentsById: new Map([
              [
                701,
                {
                  exists: true,
                  author: '   ',
                  editor: null,
                  createdAt: '2026-12-19T02:04:00Z',
                  lastEditedAt: null,
                  edits: [],
                  editsTotalCount: 0,
                  body: '確認完了',
                },
              ],
            ]),
            runsById: new Map(),
            owners: emptyOwners,
            mergedMs: Date.parse('2026-12-19T02:20:00Z'),
          },
        ),
      ).toMatchObject({ ok: false, reason: 'EVIDENCE_COMMENT_UNTRUSTED' });
    }
  });

  it('fails closed with GIT_HISTORY_UNAVAILABLE when rollbackFromSha is invalid or rollback ancestor check returns null', () => {
    const hold = makeReleasedHold('CE_AFTER_RB', '2026-12-19T05:00:00Z');
    const makeRollbackLive = (rollbackFromSha: string | null) =>
      makeLiveState(SHA_A, '2026-12-19T01:00:00Z', [
        {
          databaseId: 300,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          sha: SHA_A,
          payload: {
            schema: DEPLOY_RECORD_SCHEMA,
            deployMode: 'rollback',
            deployRequestId: 'rb-300',
            targetSha: SHA_A,
            rollbackFromSha,
            rollbackToVersionId: 'ver-a',
          },
          latestState: 'SUCCESS',
          latestDescription: formatSuccessStatusDescription({
            cfDeployedAt: '2026-12-19T04:00:00Z',
            cfVersionId: 'ver-a',
            cfDeploymentId: 'dep-rb-300',
          }),
        },
      ]);

    const prAfterRollback = {
      number: 95,
      body: makePrBody({
        lastDep: SHA_A,
        base: SHA_D,
        head: SHA_E_HEAD,
        holdEventId: 'CE_AFTER_RB',
      }),
      createdAt: '2026-12-19T05:10:00Z',
      lastEditedAt: null,
      mergedAt: '2026-12-19T05:20:00Z',
      mergedBy: 'rymetry',
      mergeCommitSha: SHA_E,
      firstParentSha: SHA_D,
      baseSha: SHA_D,
      headSha: SHA_E_HEAD,
      mergeTreeSha: TREE_1,
      headTreeSha: TREE_1,
      author: 'rymetry',
      editor: null,
      edits: [],
      editsTotalCount: 0,
      requiredCheckPassed: true,
    };
    const evidenceContext = {
      commentsById: new Map(),
      runsById: new Map([
        [
          9001,
          {
            exists: true,
            status: 'completed',
            conclusion: 'success',
            head_sha: SHA_B_HEAD,
            path: '.github/workflows/ci.yml',
            event: 'pull_request',
            repository: { full_name: REPO },
            pull_requests: [],
          },
        ],
      ]),
    };

    // 4a. evaluateNormalPrRelease: isAncestorFn returns null on rollbackFromSha check
    const nullOnRollbackCheck = (anc: string, desc: string) => {
      if (anc === SHA_E && desc === SHA_D) return null;
      return isAncestorInChain(anc, desc);
    };
    expect(
      evaluateNormalPrRelease({
        repoFullName: REPO,
        pr: prAfterRollback,
        evidenceContext,
        holdState: hold,
        liveState: makeRollbackLive(SHA_D),
        isAncestorFn: nullOnRollbackCheck,
        owners: OWNERS,
      }),
    ).toEqual({
      ok: false,
      reason: 'GIT_HISTORY_UNAVAILABLE',
      intentionalSkip: false,
    });

    // 4b. evaluateNormalPrRelease: rollbackFromSha is missing or invalid
    for (const badRollbackFrom of [null, '', 'not-a-sha']) {
      expect(
        evaluateNormalPrRelease({
          repoFullName: REPO,
          pr: prAfterRollback,
          evidenceContext,
          holdState: hold,
          liveState: makeRollbackLive(badRollbackFrom),
          isAncestorFn: isAncestorInChain,
          owners: OWNERS,
        }),
      ).toEqual({
        ok: false,
        reason: 'GIT_HISTORY_UNAVAILABLE',
        intentionalSkip: false,
      });
    }

    // 4c. selectHighestEligibleCommit (Dependabot pure prefix): isAncestorFn returns null on rollbackFromSha check
    const depCommitMap = new Map([
      [
        SHA_E,
        {
          kind: 'dependabot-pr' as const,
          dependabot: {
            prNumber: 96,
            mergedAt: '2026-12-19T05:20:00Z',
            firstParentSha: SHA_D,
            baseSha: SHA_D,
            headSha: SHA_E_HEAD,
            mergeTreeSha: TREE_1,
            headTreeSha: TREE_1,
            requiredCheckPassed: true,
            policyEligible: true,
            policyReasonCode: 'NPM_ELIGIBLE',
          },
        },
      ],
    ]);

    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_E],
        commitMap: depCommitMap,
        holdState: hold,
        liveState: makeRollbackLive(SHA_D),
        isAncestorFn: nullOnRollbackCheck,
        owners: OWNERS,
      }),
    ).toEqual({
      eligible: false,
      reason: 'GIT_HISTORY_UNAVAILABLE',
      intentionalSkip: false,
      targetSha: null,
      kind: null,
      prNumber: 96,
      evaluations: [
        {
          sha: SHA_E,
          kind: 'dependabot-pr',
          prNumber: 96,
          eligible: false,
          reason: 'GIT_HISTORY_UNAVAILABLE',
          intentionalSkip: false,
        },
      ],
    });

    // 4d. selectHighestEligibleCommit (Dependabot pure prefix): invalid rollbackFromSha
    for (const badRollbackFrom of [null, '', 'not-a-sha']) {
      expect(
        selectHighestEligibleCommit({
          repoFullName: REPO,
          commitsNewestFirst: [SHA_E],
          commitMap: depCommitMap,
          holdState: hold,
          liveState: makeRollbackLive(badRollbackFrom),
          isAncestorFn: isAncestorInChain,
          owners: OWNERS,
        }),
      ).toMatchObject({
        eligible: false,
        reason: 'GIT_HISTORY_UNAVAILABLE',
        intentionalSkip: false,
      });
    }
  });
});

describe('HTTP status, deployment history and candidate selection', () => {
  it('extractGhHttpStatus parses JSON stdout/stderr (whole or line-by-line) and multiline trailing (HTTP ddd) in stderr/message with Buffer support', () => {
    const extractCases: Array<{
      name: string;
      error: unknown;
      expected: number | null;
    }> = [
      {
        name: 'stdout JSON string 3-digit status',
        error: { stdout: '{"message":"Not Found","status":"404"}' },
        expected: 404,
      },
      {
        name: 'stdout JSON integer status',
        error: { stdout: '{"message":"Forbidden","status":403}' },
        expected: 403,
      },
      {
        name: 'stdout pretty-printed multiline JSON with whitespace',
        error: {
          stdout: '  {\n  "message": "Bad Gateway",\n  "status": "502"\n}\n',
        },
        expected: 502,
      },
      {
        name: 'stdout Buffer JSON status',
        error: {
          stdout: Buffer.from('{"message":"Internal Error","status":500}'),
        },
        expected: 500,
      },
      {
        name: 'stdout JSON line surrounded by extra text',
        error: {
          stdout:
            'warning: retrying request\n{"message":"Bad Gateway","status":"502"}\ntrailing note\n',
        },
        expected: 502,
      },
      {
        name: 'stdout JSON takes precedence over stderr JSON and stderr trailing HTTP status',
        error: {
          stdout: '{"message":"ref 404 Not Found","status":"500"}',
          stderr: '{"status":"404"}\ngh: Not Found (HTTP 404)\n',
        },
        expected: 500,
      },
      {
        name: 'falls through from non-status JSON stdout to stderr JSON',
        error: {
          stdout: '{"message":"ok","status":"completed"}',
          stderr: 'log line\n{"message":"Forbidden","status":"403"}\n',
        },
        expected: 403,
      },
      {
        name: 'stderr Buffer JSON status',
        error: {
          stderr: Buffer.from('{"message":"Not Found","status":404}'),
        },
        expected: 404,
      },
      {
        name: 'ignores JSON array in stdout and falls through to stderr',
        error: {
          stdout: '[404]',
          stderr: 'gh: Bad Gateway (HTTP 502)\nRequest ID: ABC123\n',
        },
        expected: 502,
      },
      {
        name: 'multiline stderr with Request ID line after trailing (HTTP 502)',
        error: {
          stderr: 'gh: Bad Gateway (HTTP 502)\nRequest ID: ABC123\n',
        },
        expected: 502,
      },
      {
        name: 'CRLF multiline stderr ignores mid-line HTTP 404 and extracts trailing (HTTP 403)',
        error: {
          stderr:
            'gh: Upstream HTTP 404 wrapped (HTTP 403)   \r\nRequest ID: XYZ\r\n',
        },
        expected: 403,
      },
      {
        name: 'line with multiple (HTTP ...) tokens extracts the trailing one',
        error: {
          stderr: 'gh: Upstream (HTTP 404) wrapped (HTTP 502)\n',
        },
        expected: 502,
      },
      {
        name: 'stderr Buffer multiline trailing HTTP status',
        error: {
          stderr: Buffer.from(
            'gh: Service Unavailable (HTTP 503)\nRequest ID: R1\n',
          ),
        },
        expected: 503,
      },
      {
        name: 'stderr takes precedence over message',
        error: {
          stderr: 'gh: Bad Gateway (HTTP 502)\nRequest ID: ABC123\n',
          message: 'gh: Not Found (HTTP 404)',
        },
        expected: 502,
      },
      {
        name: 'message single-line trailing (HTTP 404)',
        error: new Error('gh: Not Found (HTTP 404)'),
        expected: 404,
      },
      {
        name: 'message multiline trailing (HTTP 503)',
        error: new Error(
          'Command failed: gh api ...\ngh: Service Unavailable (HTTP 503)\nRequest ID: 999',
        ),
        expected: 503,
      },
      {
        name: 'message Buffer trailing (http 403) case-insensitive',
        error: {
          message: Buffer.from('gh: Forbidden (http 403)\n'),
        },
        expected: 403,
      },
      {
        name: 'returns null when only unstructured HTTP text exists without JSON status or trailing (HTTP ddd)',
        error: {
          stdout: 'HTTP 404',
          stderr: '404 Not Found',
          message: 'Resource not accessible by integration',
        },
        expected: null,
      },
      {
        name: 'returns null when (HTTP 404) is not at end of line',
        error: {
          stderr: 'gh: (HTTP 404) extra trailing text',
        },
        expected: null,
      },
      {
        name: 'returns null for non-3-digit or non-integer JSON status values',
        error: {
          stdout:
            '{"status":"4040"}\n{"status":"40"}\n{"status":404.5}\n{"status":99}\n{"status":1000}\n{"status":null}',
        },
        expected: null,
      },
      {
        name: 'returns null for null, undefined, primitives, and empty object',
        error: null,
        expected: null,
      },
      {
        name: 'returns null for bare string error',
        error: 'gh: Not Found (HTTP 404)',
        expected: null,
      },
      {
        name: 'returns null for empty object',
        error: {},
        expected: null,
      },
    ];
    expect(extractCases.length).toBeGreaterThan(0);
    for (const tc of extractCases) {
      expect(extractGhHttpStatus(tc.error), tc.name).toBe(tc.expected);
    }
  });

  it('isGhHttpStatus enforces integer statusCode, blocks fallback when explicit status disagrees, and applies fallback only when explicit status is null', () => {
    // Non-integer or out-of-range statusCode always returns false
    const err404 = { stdout: '{"message":"Not Found","status":"404"}' };
    for (const badCode of [
      Number.NaN,
      404.5,
      '404' as unknown as number,
      null as unknown as number,
      undefined as unknown as number,
    ]) {
      expect(isGhHttpStatus(err404, badCode)).toBe(false);
    }

    // Explicit non-matching status MUST NEVER fall back to substring matching
    const wrappedCases: Array<{
      name: string;
      error: unknown;
      deniedCode: number;
      actualCode: number;
    }> = [
      {
        name: 'JSON 500 mentioning 404 Not Found',
        error: {
          stdout: '{"message":"ref 404 Not Found","status":"500"}',
          stderr: 'gh: ref 404 Not Found (HTTP 500)',
        },
        deniedCode: 404,
        actualCode: 500,
      },
      {
        name: 'JSON 500 mentioning Resource not accessible by integration',
        error: {
          stdout:
            '{"message":"Resource not accessible by integration","status":500}',
        },
        deniedCode: 403,
        actualCode: 500,
      },
      {
        name: 'multiline stderr HTTP 502 wrapping HTTP 404',
        error: {
          stderr:
            'gh: Upstream HTTP 404 wrapped (HTTP 502)\nRequest ID: ABC123\n',
        },
        deniedCode: 404,
        actualCode: 502,
      },
      {
        name: 'multiline stderr Buffer HTTP 502 wrapping 403 Forbidden and integration message',
        error: {
          stderr: Buffer.from(
            'gh: 403 Forbidden / Resource not accessible by integration (HTTP 502)\nRequest ID: ABC123\n',
          ),
        },
        deniedCode: 403,
        actualCode: 502,
      },
      {
        name: 'JSON 403 in stdout with HTTP 404 in stderr',
        error: {
          stdout: '{"message":"Forbidden","status":"403"}',
          stderr: 'gh: Not Found (HTTP 404)',
        },
        deniedCode: 404,
        actualCode: 403,
      },
    ];
    expect(wrappedCases.length).toBeGreaterThan(0);
    for (const tc of wrappedCases) {
      expect(isGhHttpStatus(tc.error, tc.deniedCode), `${tc.name} denied`).toBe(
        false,
      );
      expect(isGhHttpStatus(tc.error, tc.actualCode), `${tc.name} actual`).toBe(
        true,
      );
    }

    // Fallback patterns when extractGhHttpStatus(error) === null
    expect(
      isGhHttpStatus(new Error('upstream failed with HTTP 502'), 502),
    ).toBe(true);
    expect(
      isGhHttpStatus(new Error('upstream failed with HTTP 502'), 500),
    ).toBe(false);
    expect(
      isGhHttpStatus({ stdout: Buffer.from('error: http 4040 happened') }, 404),
    ).toBe(false);
    expect(
      isGhHttpStatus({ stdout: Buffer.from('error: http 404 happened') }, 404),
    ).toBe(true);
    expect(isGhHttpStatus(new Error('404 Not Found'), 404)).toBe(true);
    expect(isGhHttpStatus(new Error('404 Not Found'), 403)).toBe(false);
    expect(isGhHttpStatus(new Error('403 Forbidden'), 403)).toBe(true);
    expect(isGhHttpStatus(new Error('403 Forbidden'), 404)).toBe(false);
    expect(
      isGhHttpStatus(
        { stderr: 'gh: Resource not accessible by integration' },
        403,
      ),
    ).toBe(true);
    expect(
      isGhHttpStatus(
        { stderr: 'gh: Resource not accessible by integration' },
        404,
      ),
    ).toBe(false);
    expect(
      isGhHttpStatus(
        { stderr: 'gh: Resource not accessible by integration' },
        500,
      ),
    ).toBe(false);
  });

  it('deriveLiveDeploymentState keeps scanning after corrupt success records to collect all unresolved deployments and preserves first invalid reason', () => {
    const unresolvedBefore = {
      databaseId: 501,
      environment: DEPLOY_RECORD_ENVIRONMENT,
      sha: SHA_C,
      payload: { schema: DEPLOY_RECORD_SCHEMA, targetSha: SHA_C },
      latestState: 'in_progress',
    };
    const corruptSha = {
      databaseId: 502,
      environment: DEPLOY_RECORD_ENVIRONMENT,
      sha: SHA_B,
      payload: {
        schema: DEPLOY_RECORD_SCHEMA,
        deployMode: 'forward',
        targetSha: SHA_A,
      },
      latestState: 'SUCCESS',
      latestDescription: formatSuccessStatusDescription({
        cfDeployedAt: '2026-12-19T02:00:00Z',
        cfVersionId: 'ver-b',
        cfDeploymentId: 'dep-b',
      }),
    };
    const corruptCfTime = {
      databaseId: 503,
      environment: DEPLOY_RECORD_ENVIRONMENT,
      sha: SHA_A,
      payload: {
        schema: DEPLOY_RECORD_SCHEMA,
        deployMode: 'forward',
        targetSha: SHA_A,
      },
      latestState: 'SUCCESS',
      latestDescription: 'manual success without timestamp',
    };
    const validSuccess = {
      databaseId: 504,
      environment: DEPLOY_RECORD_ENVIRONMENT,
      sha: SHA_A,
      payload: {
        schema: DEPLOY_RECORD_SCHEMA,
        deployMode: 'forward',
        targetSha: SHA_A,
      },
      latestState: 'SUCCESS',
      latestDescription: formatSuccessStatusDescription({
        cfDeployedAt: '2026-12-19T01:00:00Z',
        cfVersionId: 'ver-a',
        cfDeploymentId: 'dep-a',
      }),
    };
    const unresolvedQueued = {
      databaseId: 505,
      environment: DEPLOY_RECORD_ENVIRONMENT,
      sha: SHA_D,
      payload: { schema: DEPLOY_RECORD_SCHEMA, targetSha: SHA_D },
      latestState: 'queued',
    };
    const unresolvedPending = {
      databaseId: 506,
      environment: DEPLOY_RECORD_ENVIRONMENT,
      sha: SHA_E,
      payload: { schema: DEPLOY_RECORD_SCHEMA, targetSha: SHA_E },
      latestState: 'PENDING',
    };
    const unresolvedNull = {
      databaseId: 507,
      environment: DEPLOY_RECORD_ENVIRONMENT,
      sha: SHA_D0,
      payload: { schema: DEPLOY_RECORD_SCHEMA, targetSha: SHA_D0 },
      latestState: null,
    };
    const ignoredOtherEnv = {
      databaseId: 508,
      environment: 'preview',
      sha: SHA_E,
      payload: { schema: DEPLOY_RECORD_SCHEMA, targetSha: SHA_E },
      latestState: 'in_progress',
    };

    // Corrupt SHA record appears before older unresolved records -> ALL unresolved collected
    expect(
      deriveLiveDeploymentState([
        unresolvedBefore,
        corruptSha,
        validSuccess,
        unresolvedQueued,
        unresolvedPending,
        unresolvedNull,
        ignoredOtherEnv,
      ]),
    ).toEqual({
      ok: false,
      reason: 'INVALID_SUCCESS_DEPLOYMENT_SHA',
      lastDeployed: null,
      lastRollback: null,
      unresolved: [
        unresolvedBefore,
        unresolvedQueued,
        unresolvedPending,
        unresolvedNull,
      ],
    });

    // Corrupt cfDeployedAt record appears before older unresolved records -> ALL unresolved collected
    expect(
      deriveLiveDeploymentState([
        corruptCfTime,
        unresolvedQueued,
        unresolvedPending,
        unresolvedNull,
      ]),
    ).toEqual({
      ok: false,
      reason: 'MISSING_OR_INVALID_CF_DEPLOYED_AT',
      lastDeployed: null,
      lastRollback: null,
      unresolved: [unresolvedQueued, unresolvedPending, unresolvedNull],
    });

    // Preserves first invalid reason when multiple corrupt success records exist (both orders)
    expect(
      deriveLiveDeploymentState([corruptSha, corruptCfTime, unresolvedQueued]),
    ).toEqual({
      ok: false,
      reason: 'INVALID_SUCCESS_DEPLOYMENT_SHA',
      lastDeployed: null,
      lastRollback: null,
      unresolved: [unresolvedQueued],
    });

    expect(
      deriveLiveDeploymentState([corruptCfTime, corruptSha, unresolvedQueued]),
    ).toEqual({
      ok: false,
      reason: 'MISSING_OR_INVALID_CF_DEPLOYED_AT',
      lastDeployed: null,
      lastRollback: null,
      unresolved: [unresolvedQueued],
    });
  });

  it('selectHighestEligibleCommit separates Dependabot integrity failures from policy skips and sets intentionalSkip accurately', () => {
    const hold = makeReleasedHold();
    const live = makeLiveState(SHA_A);
    const makeDep = (overrides: Record<string, unknown> = {}) => ({
      prNumber: 120,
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

    // Single-commit integrity failures on policy-eligible Dependabot PR -> intentionalSkip: false and exact reason
    const integrityCases: Array<{
      name: string;
      overrides: Record<string, unknown>;
      expectedReason: string;
    }> = [
      {
        name: 'requiredCheckPassed false',
        overrides: { requiredCheckPassed: false },
        expectedReason: 'REQUIRED_CI_CHECK_NOT_PASSED',
      },
      {
        name: 'first parent and PR base agree but do not match the live SHA',
        overrides: { firstParentSha: SHA_D0, baseSha: SHA_D0 },
        expectedReason: 'DEPENDABOT_RANGE_DISCONTINUITY',
      },
      {
        name: 'firstParentSha differs from baseSha',
        overrides: { firstParentSha: SHA_D0, baseSha: SHA_A },
        expectedReason: 'MERGE_FIRST_PARENT_MISMATCH',
      },
      {
        name: 'firstParentSha is null',
        overrides: { firstParentSha: null, baseSha: SHA_A },
        expectedReason: 'MERGE_FIRST_PARENT_MISMATCH',
      },
      {
        name: 'both firstParentSha and baseSha are equal non-SHA40 strings',
        overrides: { firstParentSha: 'not-a-sha', baseSha: 'not-a-sha' },
        expectedReason: 'MERGE_FIRST_PARENT_MISMATCH',
      },
      {
        name: 'mergeTreeSha differs from headTreeSha',
        overrides: { mergeTreeSha: TREE_2, headTreeSha: TREE_1 },
        expectedReason: 'MERGE_TREE_MISMATCH',
      },
      {
        name: 'both mergeTreeSha and headTreeSha are equal non-SHA40 strings',
        overrides: {
          mergeTreeSha: 'invalid-tree',
          headTreeSha: 'invalid-tree',
        },
        expectedReason: 'MERGE_TREE_MISMATCH',
      },
      {
        name: 'headTreeSha is null while mergeTreeSha is valid',
        overrides: { mergeTreeSha: TREE_1, headTreeSha: null },
        expectedReason: 'MERGE_TREE_MISMATCH',
      },
    ];
    expect(integrityCases.length).toBeGreaterThan(0);
    for (const tc of integrityCases) {
      expect(
        selectHighestEligibleCommit({
          repoFullName: REPO,
          commitsNewestFirst: [SHA_B],
          commitMap: new Map([
            [
              SHA_B,
              { kind: 'dependabot-pr', dependabot: makeDep(tc.overrides) },
            ],
          ]),
          holdState: hold,
          liveState: live,
          isAncestorFn: isAncestorInChain,
          owners: OWNERS,
        }),
        tc.name,
      ).toEqual({
        eligible: false,
        reason: tc.expectedReason,
        intentionalSkip: false,
        targetSha: null,
        kind: null,
        prNumber: 120,
        evaluations: [
          {
            sha: SHA_B,
            kind: 'dependabot-pr',
            prNumber: 120,
            eligible: false,
            reason: tc.expectedReason,
            intentionalSkip: false,
          },
        ],
      });
    }

    // Policy-ineligible Dependabot PR takes precedence and keeps intentionalSkip: true
    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_B],
        commitMap: new Map([
          [
            SHA_B,
            {
              kind: 'dependabot-pr',
              dependabot: makeDep({
                policyEligible: false,
                policyReasonCode: 'MAJOR_BUMP',
                requiredCheckPassed: false,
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
      reason: 'MAJOR_BUMP',
      intentionalSkip: true,
      targetSha: null,
      kind: null,
      prNumber: 120,
      evaluations: [
        {
          sha: SHA_B,
          kind: 'dependabot-pr',
          prNumber: 120,
          eligible: false,
          reason: 'MAJOR_BUMP',
          intentionalSkip: true,
        },
      ],
    });

    // Multi-commit prefix [SHA_C (valid), SHA_B (integrity failure)] propagates exact reason & intentionalSkip: false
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
                prNumber: 121,
                firstParentSha: SHA_B,
                baseSha: SHA_B,
                headSha: SHA_C_HEAD,
              }),
            },
          ],
          [
            SHA_B,
            {
              kind: 'dependabot-pr',
              dependabot: makeDep({
                prNumber: 120,
                requiredCheckPassed: false,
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
      reason: 'REQUIRED_CI_CHECK_NOT_PASSED',
      intentionalSkip: false,
      targetSha: null,
      kind: null,
      prNumber: 121,
      evaluations: [
        {
          sha: SHA_C,
          kind: 'dependabot-pr',
          prNumber: 121,
          eligible: false,
          reason: 'REQUIRED_CI_CHECK_NOT_PASSED',
          intentionalSkip: false,
        },
        {
          sha: SHA_B,
          kind: 'dependabot-pr',
          prNumber: 120,
          eligible: false,
          reason: 'REQUIRED_CI_CHECK_NOT_PASSED',
          intentionalSkip: false,
        },
      ],
    });

    // Intentional skip reasons (pre-hold & rolled-back) keep intentionalSkip: true
    expect(
      selectHighestEligibleCommit({
        repoFullName: REPO,
        commitsNewestFirst: [SHA_B],
        commitMap: new Map([
          [
            SHA_B,
            {
              kind: 'dependabot-pr',
              dependabot: makeDep({ mergedAt: '2026-12-19T01:59:59Z' }),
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
      intentionalSkip: true,
    });

    const liveWithRollback = makeLiveState(SHA_A, '2026-12-19T01:00:00Z', [
      {
        databaseId: 601,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        sha: SHA_A,
        payload: {
          schema: DEPLOY_RECORD_SCHEMA,
          deployMode: 'rollback',
          deployRequestId: 'rb-601',
          targetSha: SHA_A,
          rollbackFromSha: SHA_D,
          rollbackToVersionId: 'ver-a',
        },
        latestState: 'SUCCESS',
        latestDescription: formatSuccessStatusDescription({
          cfDeployedAt: '2026-12-19T04:00:00Z',
          cfVersionId: 'ver-a',
          cfDeploymentId: 'dep-rb-601',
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
      intentionalSkip: true,
    });
  });
});

describe('Unverified items, evidence comments and page metadata', () => {
  it('parseStrictIsoMs validates real calendar dates, leap years, time ranges, and timezone offsets', () => {
    const invalidTimestamps = [
      '2026-02-30T12:00:00Z',
      '2026-02-29T00:00:00Z',
      '2100-02-29T00:00:00Z',
      '2026-04-31T00:00:00Z',
      '2026-06-31T00:00:00Z',
      '2026-01-00T00:00:00Z',
      '2026-00-01T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-01-32T00:00:00Z',
      '0050-01-01T00:00:00Z',
      '2026-01-01T24:00:00Z',
      '2026-01-01T25:00:00Z',
      '2026-01-01T00:60:00Z',
      '2026-01-01T00:00:60Z',
      '2026-01-01T00:00:00+24:00',
      '2026-01-01T00:00:00+25:00',
      '2026-01-01T00:00:00-24:00',
      '2026-01-01T00:00:00+00:60',
      '2026-01-01T00:00:00-00:60',
    ];
    expect(invalidTimestamps.length).toBeGreaterThan(0);
    for (const ts of invalidTimestamps) {
      expect(parseStrictIsoMs(ts), ts).toBeNull();
    }

    const validTimestamps: Array<[string, number]> = [
      ['2024-02-29T12:00:00Z', Date.parse('2024-02-29T12:00:00Z')],
      ['2000-02-29T12:00:00Z', Date.parse('2000-02-29T12:00:00Z')],
      ['2026-01-01T00:00:00Z', Date.parse('2026-01-01T00:00:00Z')],
      ['2026-12-31T23:59:59Z', Date.parse('2026-12-31T23:59:59Z')],
      ['2026-03-01T09:00:00+09:00', Date.parse('2026-03-01T00:00:00Z')],
      ['2026-03-01T23:59:59+23:59', Date.parse('2026-03-01T00:00:59Z')],
      ['2026-03-01T00:00:00-23:59', Date.parse('2026-03-01T23:59:00Z')],
      ['2026-02-28T23:59:59.999Z', Date.parse('2026-02-28T23:59:59.999Z')],
    ];
    expect(validTimestamps.length).toBeGreaterThan(0);
    for (const [ts, expected] of validTimestamps) {
      expect(parseStrictIsoMs(ts), ts).toBe(expected);
    }

    // Rollover timestamp 2026-02-30 must fail closed in deriveLiveDeploymentState instead of beating 2026-03-01
    expect(
      deriveLiveDeploymentState([
        {
          databaseId: 701,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          sha: SHA_A,
          payload: {
            schema: DEPLOY_RECORD_SCHEMA,
            deployMode: 'forward',
            targetSha: SHA_A,
          },
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-03-01T00:00:00Z ver=ver-a dep=dep-a',
        },
        {
          databaseId: 702,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          sha: SHA_B,
          payload: {
            schema: DEPLOY_RECORD_SCHEMA,
            deployMode: 'forward',
            targetSha: SHA_B,
          },
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-02-30T12:00:00Z ver=ver-b dep=dep-b',
        },
      ]),
    ).toEqual({
      ok: false,
      reason: 'MISSING_OR_INVALID_CF_DEPLOYED_AT',
      lastDeployed: null,
      lastRollback: null,
      unresolved: [],
    });
  });

  it('rejects empty or unfilled memo fields while preserving Markdown and autolinks', () => {
    expect(TEMPLATE_PLACEHOLDER_PATTERN).toBe(
      TEMPLATE_PLACEHOLDER_PATTERN_FROM_SHARED,
    );
    expect(isPlaceholderText).toBe(isPlaceholderTextFromShared);
    const placeholderSamples = [
      '<変更箇所、影響する章・機能・経路と選定理由>',
      '<実施した確認結果と証跡要約または証跡リンク>',
      '`<EV-xxxx>`',
      '<公開前必須の対象・観点・項目 ID（例 X-11）>',
      '<40桁の完全 SHA>',
      '<!-- 未記入 -->',
      '(未記入)',
      'TBD',
    ];
    expect(placeholderSamples.length).toBeGreaterThan(0);
    for (const sample of placeholderSamples) {
      expect(isPlaceholderText(sample), sample).toBe(true);
    }

    const nonPlaceholderSamples: unknown[] = [
      '<https://github.com/rymetry/e2e-zero-to-hero/actions/runs/9001>',
      '<http://example.com/report>',
      'pnpm check 合格<br>pnpm test 合格',
      'pnpm check 合格<br />pnpm test 合格',
      '運用スクリプトのみ',
      null,
      undefined,
      123,
    ];
    expect(nonPlaceholderSamples.length).toBeGreaterThan(0);
    for (const sample of nonPlaceholderSamples) {
      expect(isPlaceholderText(sample), String(sample)).toBe(false);
    }

    // impactSummary rejects empty, placeholder, and none-equivalent values
    for (const badImpact of [
      '',
      '   ',
      'なし',
      '該当なし',
      'none',
      'n/a',
      '-',
      '<変更箇所、影響する章・機能・経路と選定理由>',
    ]) {
      const parsed = parseCanonicalPrMemo(
        makePrBody({ impact: badImpact }),
        REPO,
      );
      expect(parsed.ok, badImpact).toBe(true);
      if (parsed.ok) {
        expect(validateCanonicalMemoContent(parsed), badImpact).toEqual({
          ok: false,
          reason: 'IMPACT_SUMMARY_MISSING',
        });
      }
    }

    const badEvidenceValues = [
      '',
      '<実施した確認結果と証跡要約または証跡リンク>',
      'なし',
      'none',
      '-',
      'TBD',
    ];
    expect(badEvidenceValues.length).toBeGreaterThan(0);
    for (const badEvidence of badEvidenceValues) {
      const parsed = parseCanonicalPrMemo(
        makePrBody({ evidence: badEvidence }),
        REPO,
      );
      expect(parsed.ok, badEvidence).toBe(true);
      if (parsed.ok) {
        expect(validateCanonicalMemoContent(parsed), badEvidence).toEqual({
          ok: false,
          reason: 'EVIDENCE_MISSING',
        });
      }
    }
  });

  it('distinguishes an empty evidence comment from missing structured fields', () => {
    for (const emptyComment of [
      null as unknown as string,
      '',
      '   \n\t  ',
      '<!-- 未記入 -->',
      '```markdown\n\n```',
      '<!-- 備考 -->\n```\n   \n```',
    ]) {
      expect(
        verifyEvidenceCommentBody(emptyComment),
        String(emptyComment),
      ).toEqual({
        ok: false,
        reason: 'EVIDENCE_COMMENT_EMPTY',
      });
    }

    expect(verifyEvidenceCommentBody('確認済み\n```\n合格\n```')).toEqual({
      ok: false,
      reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
    });

    // verifyReferencedEvidence propagates EVIDENCE_COMMENT_EMPTY
    expect(
      verifyReferencedEvidence(
        [{ kind: 'comment', commentId: 801, repo: REPO }],
        {
          prNumber: 80,
          headSha: SHA_B_HEAD,
          commentsById: new Map([
            [
              801,
              {
                exists: true,
                author: 'rymetry',
                editor: null,
                createdAt: '2026-12-19T02:10:00Z',
                lastEditedAt: null,
                edits: [],
                editsTotalCount: 0,
                body: '<!-- 未記入 -->',
              },
            ],
          ]),
          runsById: new Map(),
          owners: OWNERS,
          mergedMs: Date.parse('2026-12-19T02:20:00Z'),
        },
      ),
    ).toEqual({
      ok: false,
      reason: 'EVIDENCE_COMMENT_EMPTY',
      detail: '参照証跡コメント #issuecomment-801 に可視本文がありません',
    });
  });

  it('extractRealCfDeploymentMeta parses optional probe= metadata without rejecting descriptions that omit it', () => {
    const deployedAt = '2026-12-19T01:00:00Z';
    const deployedMs = Date.parse(deployedAt);

    for (const status of ['match', 'mismatch', 'unknown'] as const) {
      expect(
        extractRealCfDeploymentMeta({
          deployMode: 'forward',
          latestDescription: `v1 at=${deployedAt} ver=ver-a dep=dep-a probe=${status}`,
          payload: null,
        }),
        status,
      ).toEqual({
        cfDeployedAt: deployedAt,
        cfDeployedMs: deployedMs,
        cfVersionId: 'ver-a',
        cfDeploymentId: 'dep-a',
        liveProbeStatus: status,
      });
    }

    // Omitting probe= stays valid with liveProbeStatus: null
    expect(
      extractRealCfDeploymentMeta({
        deployMode: 'forward',
        latestDescription: `v1 at=${deployedAt} ver=ver-a dep=dep-a`,
        payload: null,
      }),
    ).toEqual({
      cfDeployedAt: deployedAt,
      cfDeployedMs: deployedMs,
      cfVersionId: 'ver-a',
      cfDeploymentId: 'dep-a',
      liveProbeStatus: null,
    });

    // Unrecognized probe value yields liveProbeStatus: null without invalidating cfDeployedAt
    expect(
      extractRealCfDeploymentMeta({
        deployMode: 'forward',
        latestDescription: `v1 at=${deployedAt} ver=ver-a dep=dep-a probe=unexpected`,
        payload: null,
      }),
    ).toEqual({
      cfDeployedAt: deployedAt,
      cfDeployedMs: deployedMs,
      cfVersionId: 'ver-a',
      cfDeploymentId: 'dep-a',
      liveProbeStatus: null,
    });
  });

  it('uses the raw page length only when totals and cursors are absent', () => {
    const input = {
      resultInfo: {
        page: 2,
        perPage: 3,
        totalPages: null,
        totalCount: null,
        cursor: null,
      },
      currentPage: 2,
      fetchedCount: 5,
      maxPages: 3,
      pageItemCount: 3,
    };
    expect(decideNextCloudflarePage(input)).toEqual({
      hasMore: true,
      nextPage: 3,
    });
    expect(decideNextCloudflarePage({ ...input, pageItemCount: 2 })).toEqual({
      hasMore: false,
    });
    expect(decideNextCloudflarePage({ ...input, maxPages: 2 })).toEqual({
      hasMore: false,
      incompleteReason: 'MAX_PAGES_EXCEEDED',
    });
    expect(decideNextCloudflarePage({ ...input, usedCursor: true })).toEqual({
      hasMore: false,
    });
    expect(
      decideNextCloudflarePage({ ...input, expectedTotalCount: 5 }),
    ).toEqual({ hasMore: false });
    expect(
      decideNextCloudflarePage({ ...input, expectedTotalPages: 2 }),
    ).toEqual({ hasMore: false });
  });

  it.each([undefined, -1, 1.5])(
    'rejects an unknown or invalid page length of %s without totals',
    (pageItemCount) => {
      expect(
        decideNextCloudflarePage({
          resultInfo: null,
          currentPage: 1,
          fetchedCount: 0,
          maxPages: 10,
          pageItemCount,
        }),
      ).toEqual({
        hasMore: false,
        incompleteReason: 'INVALID_PAGINATION_INPUT',
      });
    },
  );

  it('parseCloudflareApiPage validates result_info and decideNextCloudflarePage enforces pagination termination and completeness', () => {
    // Valid pages: omitted result_info, nested fieldName, array result, full result_info, zero counts, empty/null cursor
    expect(
      parseCloudflareApiPage(
        { success: true, result: { deployments: [{ id: 'd1' }] } },
        'deployments',
      ),
    ).toEqual({
      items: [{ id: 'd1' }],
      resultInfo: null,
    });

    expect(
      parseCloudflareApiPage(
        {
          success: true,
          result: { items: [{ id: 'v1' }, { id: 'v2' }] },
          result_info: {
            page: 1,
            per_page: 20,
            total_pages: 3,
            total_count: 55,
            cursor: '  cur-next  ',
          },
        },
        'items',
      ),
    ).toEqual({
      items: [{ id: 'v1' }, { id: 'v2' }],
      resultInfo: {
        page: 1,
        perPage: 20,
        count: null,
        totalPages: 3,
        totalCount: 55,
        cursor: 'cur-next',
      },
    });

    expect(
      parseCloudflareApiPage(
        {
          success: true,
          result: [],
          result_info: {
            page: 1,
            per_page: 1,
            total_pages: 0,
            total_count: 0,
            cursor: '   ',
          },
        },
        'items',
      ),
    ).toEqual({
      items: [],
      resultInfo: {
        page: 1,
        perPage: 1,
        count: null,
        totalPages: 0,
        totalCount: 0,
        cursor: null,
      },
    });

    expect(
      parseCloudflareApiPage(
        {
          success: true,
          result: [{ id: 'v1' }],
          result_info: { cursor: null },
        },
        'items',
      ),
    ).toEqual({
      items: [{ id: 'v1' }],
      resultInfo: {
        page: null,
        perPage: null,
        count: null,
        totalPages: null,
        totalCount: null,
        cursor: null,
      },
    });

    // Invalid response wrappers & invalid result_info fields throw fail-closed
    const invalidPages: unknown[] = [
      null,
      { success: false, result: [] },
      { success: true, result: { wrong: [] } },
      { success: true, result: [], result_info: null },
      { success: true, result: [], result_info: [] },
      { success: true, result: [], result_info: 'bad' },
      { success: true, result: [], result_info: { page: 0 } },
      { success: true, result: [], result_info: { page: -1 } },
      { success: true, result: [], result_info: { page: 1.5 } },
      { success: true, result: [], result_info: { page: '1' } },
      { success: true, result: [], result_info: { per_page: 0 } },
      { success: true, result: [], result_info: { per_page: -5 } },
      { success: true, result: [], result_info: { per_page: 2.5 } },
      { success: true, result: [], result_info: { total_pages: -1 } },
      { success: true, result: [], result_info: { total_pages: 1.2 } },
      { success: true, result: [], result_info: { total_count: -1 } },
      { success: true, result: [], result_info: { total_count: Number.NaN } },
      { success: true, result: [], result_info: { cursor: 123 } },
      { success: true, result: [], result_info: { cursor: {} } },
    ];
    expect(invalidPages.length).toBeGreaterThan(0);
    for (const badPage of invalidPages) {
      expect(
        () => parseCloudflareApiPage(badPage, 'items'),
        JSON.stringify(badPage),
      ).toThrow();
    }

    // result_info がなく、既定のページサイズに満たない場合
    expect(
      decideNextCloudflarePage({
        resultInfo: null,
        currentPage: 1,
        pageItemCount: 5,
        fetchedCount: 5,
        maxPages: 10,
      }),
    ).toEqual({ hasMore: false });

    // Page-based continuation, exact maxPages fit, maxPages exceeded, totalCount mismatch, empty set, page mismatch
    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 20,
          totalPages: 3,
          totalCount: 55,
          cursor: null,
        },
        currentPage: 1,
        fetchedCount: 20,
        maxPages: 10,
      }),
    ).toEqual({ hasMore: true, nextPage: 2 });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 3,
          perPage: 20,
          totalPages: 3,
          totalCount: 55,
          cursor: null,
        },
        currentPage: 3,
        fetchedCount: 55,
        maxPages: 3,
      }),
    ).toEqual({ hasMore: false });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 3,
          perPage: 20,
          totalPages: 4,
          totalCount: 70,
          cursor: null,
        },
        currentPage: 3,
        fetchedCount: 60,
        maxPages: 3,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'MAX_PAGES_EXCEEDED' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 2,
          perPage: 20,
          totalPages: 2,
          totalCount: 40,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 39,
        maxPages: 10,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_COUNT_MISMATCH' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 20,
          totalPages: 0,
          totalCount: 0,
          cursor: null,
        },
        currentPage: 1,
        fetchedCount: 0,
        maxPages: 10,
      }),
    ).toEqual({ hasMore: false });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 2,
          perPage: 20,
          totalPages: 2,
          totalCount: null,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 15,
        maxPages: 5,
      }),
    ).toEqual({ hasMore: false });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 20,
          totalPages: 3,
          totalCount: 55,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 40,
        maxPages: 10,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'PAGE_NUMBER_MISMATCH' });

    // Cursor-based continuation and maxPages cap
    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: null,
          perPage: 20,
          totalPages: null,
          totalCount: null,
          cursor: 'tok-2',
        },
        currentPage: 1,
        fetchedCount: 20,
        maxPages: 2,
      }),
    ).toEqual({ hasMore: true, nextPage: 2, nextCursor: 'tok-2' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: null,
          perPage: 20,
          totalPages: null,
          totalCount: null,
          cursor: 'tok-3',
        },
        currentPage: 2,
        fetchedCount: 40,
        maxPages: 2,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'MAX_PAGES_EXCEEDED' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: null,
          perPage: 20,
          totalPages: null,
          totalCount: null,
          cursor: null,
        },
        currentPage: 2,
        pageItemCount: 15,
        fetchedCount: 35,
        maxPages: 2,
      }),
    ).toEqual({ hasMore: false });

    // Count-only pagination (totalPages === null, totalCount !== null)
    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 20,
          totalPages: null,
          totalCount: 30,
          cursor: null,
        },
        currentPage: 1,
        fetchedCount: 20,
        maxPages: 5,
      }),
    ).toEqual({ hasMore: true, nextPage: 2 });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 2,
          perPage: 20,
          totalPages: null,
          totalCount: 30,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 30,
        maxPages: 5,
      }),
    ).toEqual({ hasMore: false });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 20,
          totalPages: null,
          totalCount: 30,
          cursor: null,
        },
        currentPage: 1,
        fetchedCount: 0,
        maxPages: 5,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_COUNT_MISMATCH' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 2,
          perPage: 20,
          totalPages: null,
          totalCount: 30,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 20,
        maxPages: 2,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'MAX_PAGES_EXCEEDED' });

    // Invalid pagination inputs fail closed
    for (const badInput of [
      { resultInfo: null, currentPage: 0, fetchedCount: 0, maxPages: 5 },
      { resultInfo: null, currentPage: 1, fetchedCount: -1, maxPages: 5 },
      { resultInfo: null, currentPage: 1, fetchedCount: 0, maxPages: 0 },
      { resultInfo: null, currentPage: 1.5, fetchedCount: 0, maxPages: 5 },
    ]) {
      expect(
        decideNextCloudflarePage(badInput),
        JSON.stringify(badInput),
      ).toEqual({
        hasMore: false,
        incompleteReason: 'INVALID_PAGINATION_INPUT',
      });
    }

    expect(() =>
      parseCloudflareApiPage(
        {
          success: true,
          result: { deployments: [{ id: 'd1' }, { id: 'd2' }] },
          result_info: { page: 2, per_page: 10, count: 10, total_pages: 3 },
        },
        'deployments',
      ),
    ).toThrow(/result_info\.count \(10\) と配列件数 \(2\) が一致しません/);

    expect(
      parseCloudflareApiPage(
        {
          success: true,
          result: { deployments: [{ id: 'd1' }, { id: 'd2' }] },
          result_info: { page: 2, per_page: 10, count: 2, total_pages: 3 },
        },
        'deployments',
      ).resultInfo,
    ).toEqual({
      page: 2,
      perPage: 10,
      count: 2,
      totalPages: 3,
      totalCount: null,
      cursor: null,
    });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 3,
          perPage: 10,
          count: 2,
          totalPages: 3,
          totalCount: 21,
          cursor: null,
        },
        currentPage: 3,
        fetchedCount: 22,
        maxPages: 10,
        hadResultInfo: true,
        expectedTotalPages: 3,
        expectedTotalCount: 21,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_COUNT_MISMATCH' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 10,
          count: 2,
          totalPages: null,
          totalCount: 21,
          cursor: null,
        },
        currentPage: 3,
        fetchedCount: 22,
        maxPages: 10,
        usedCursor: true,
        hadResultInfo: true,
        expectedTotalCount: 21,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_COUNT_MISMATCH' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 3,
          perPage: 10,
          count: 2,
          totalPages: null,
          totalCount: 21,
          cursor: null,
        },
        currentPage: 3,
        fetchedCount: 22,
        maxPages: 10,
        hadResultInfo: true,
        expectedTotalCount: 21,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_COUNT_MISMATCH' });
  });

  it('resolveNextGraphqlCursor requires explicit hasNextPage===false and valid non-repeating endCursor', () => {
    const seen = new Set<string>();
    expect(
      resolveNextGraphqlCursor(
        { hasNextPage: true, endCursor: 'CUR_1' },
        seen,
        'GitHub Deployments',
      ),
    ).toBe('CUR_1');
    expect(
      resolveNextGraphqlCursor(
        { hasNextPage: false, endCursor: null },
        seen,
        'GitHub Deployments',
      ),
    ).toBeNull();
    expect(() =>
      resolveNextGraphqlCursor(null, new Set(), 'GitHub Deployments'),
    ).toThrow(/pageInfo が欠落/);
    expect(() =>
      resolveNextGraphqlCursor(
        { hasNextPage: 'false', endCursor: null },
        new Set(),
        'GitHub Deployments',
      ),
    ).toThrow(/hasNextPage が不正/);
    expect(() =>
      resolveNextGraphqlCursor(
        { hasNextPage: true, endCursor: null },
        new Set(),
        'GitHub Deployments',
      ),
    ).toThrow(/endCursor が欠落/);
    expect(() =>
      resolveNextGraphqlCursor(
        { hasNextPage: true, endCursor: 'CUR_1' },
        seen,
        'GitHub Deployments',
      ),
    ).toThrow(/endCursor が重複/);
  });
});

describe('Evidence classification and page cursors', () => {
  it('distinguishes empty fields from examples and technical terms', () => {
    const allowedSamples = [
      '解答例: tsc -p tsconfig.solutions.json 合格',
      '例: 第 03 章',
      '（例: 第 03 章）',
      '実行例: pnpm test 合格',
      'src/layouts/Base.astro の `<title>` 修正',
      '`Map<string, number>`',
      '<details><summary>pnpm test</summary>\n全件合格\n</details>',
      '<details><summary>...</summary>全件合格</details>',
      '<strong>合格</strong> (<a href="https://example.com">log</a>)',
    ];
    expect(allowedSamples.length).toBeGreaterThan(0);
    for (const sample of allowedSamples) {
      expect(isPlaceholderText(sample), sample).toBe(false);
    }

    // Memo cells with technical inline code or 解答例: must pass validateCanonicalMemoContent
    for (const memoSample of [
      '解答例: tsc -p tsconfig.solutions.json 合格',
      '例: 第 03 章',
      '（例: 第 03 章）',
      'src/layouts/Base.astro の `<title>` 修正',
      '`Map<string, number>`',
    ]) {
      const parsed = parseCanonicalPrMemo(
        makePrBody({ impact: memoSample, evidence: memoSample }),
        REPO,
      );
      expect(parsed.ok, memoSample).toBe(true);
      if (parsed.ok) {
        expect(validateCanonicalMemoContent(parsed), memoSample).toEqual({
          ok: true,
          reason: 'OK',
        });
      }
    }

    const rejectedSamples = [
      '未記入',
      '（未記入）',
      '(未記入)',
      '**未記入**',
      '`未記入`',
      '<変更箇所、影響する章・機能・経路と選定理由>',
      '<実施した確認結果と証跡要約または証跡リンク>',
      '<EV-xxxx>',
      '`<EV-xxxx>`',
      '`<公開前必須の対象・観点・項目 ID（例 X-11）>`',
    ];
    expect(rejectedSamples.length).toBeGreaterThan(0);
    for (const sample of rejectedSamples) {
      expect(isPlaceholderText(sample), sample).toBe(true);
    }
  });

  it('exports unified isNoneOrEmptyValue and rejects 特になし, 未記入, （未記入）, dashes, pipes, and formatted empty tokens in validateCanonicalMemoContent', () => {
    expect(isNoneOrEmptyValue).toBe(isNoneOrEmptyValueFromShared);

    const emptyOrNoneInputs: unknown[] = [
      null,
      undefined,
      '',
      '   \t\n ',
      'なし',
      '特になし',
      '該当なし',
      '未検証なし',
      '未検証項目なし',
      '未記入',
      '（未記入）',
      '(未記入)',
      'none',
      'NONE',
      'n/a',
      'N/A',
      '-',
      '--',
      '---',
      '|',
      '||',
      ':--',
      '---:',
      '**特になし**',
      '`未記入`',
      '_なし_',
      '~~none~~',
      '**`（未記入）`**',
    ];
    expect(emptyOrNoneInputs.length).toBeGreaterThan(0);
    for (const val of emptyOrNoneInputs) {
      expect(isNoneOrEmptyValue(val), String(val)).toBe(true);
    }

    const concreteInputs = [
      '運用スクリプトのみ',
      'CI pass',
      'なし（観点 18 のみ）',
      '未記入項目なし',
      '`Map<string, number>`',
    ];
    expect(concreteInputs.length).toBeGreaterThan(0);
    for (const val of concreteInputs) {
      expect(isNoneOrEmptyValue(val), val).toBe(false);
    }

    const noneMemoValues = [
      '特になし',
      '未記入',
      '（未記入）',
      '(未記入)',
      '--',
      '---',
      '\\|',
      '**特になし**',
      '`未記入`',
      '_なし_',
      '~~n/a~~',
      ':--',
      '---:',
    ];
    expect(noneMemoValues.length).toBeGreaterThan(0);
    for (const badVal of noneMemoValues) {
      const parsedImpact = parseCanonicalPrMemo(
        makePrBody({ impact: badVal }),
        REPO,
      );
      expect(parsedImpact.ok, `impact:${badVal}`).toBe(true);
      if (parsedImpact.ok) {
        expect(
          validateCanonicalMemoContent(parsedImpact),
          `impact:${badVal}`,
        ).toEqual({
          ok: false,
          reason: 'IMPACT_SUMMARY_MISSING',
        });
      }

      const parsedEvidence = parseCanonicalPrMemo(
        makePrBody({ evidence: badVal }),
        REPO,
      );
      expect(parsedEvidence.ok, `evidence:${badVal}`).toBe(true);
      if (parsedEvidence.ok) {
        expect(
          validateCanonicalMemoContent(parsedEvidence),
          `evidence:${badVal}`,
        ).toEqual({
          ok: false,
          reason: 'EVIDENCE_MISSING',
        });
      }
    }
  });

  it('decideNextCloudflarePage honors usedCursor on page 2+ default page:1 responses and returns cleanly for empty Workers', () => {
    // Cursor pagination page 2+ with Cloudflare default page: 1 and cursor: null finishes cleanly when usedCursor=true
    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 20,
          totalPages: 2,
          totalCount: 35,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 35,
        maxPages: 10,
        usedCursor: true,
      }),
    ).toEqual({ hasMore: false });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 20,
          totalPages: null,
          totalCount: null,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 35,
        maxPages: 10,
        usedCursor: true,
      }),
    ).toEqual({ hasMore: false });

    // Contrast: usedCursor=false still rejects page mismatch
    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 20,
          totalPages: 2,
          totalCount: 35,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 35,
        maxPages: 10,
        usedCursor: false,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'PAGE_NUMBER_MISMATCH' });

    // usedCursor=true still enforces TOTAL_COUNT_MISMATCH on final page
    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 20,
          totalPages: 2,
          totalCount: 35,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 30,
        maxPages: 10,
        usedCursor: true,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_COUNT_MISMATCH' });

    // Brand-new empty Worker (totalCount: 0, fetchedCount: 0) stops cleanly even when totalPages: 0 or page differs
    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 0,
          perPage: 20,
          totalPages: 0,
          totalCount: 0,
          cursor: null,
        },
        currentPage: 1,
        fetchedCount: 0,
        maxPages: 10,
      }),
    ).toEqual({ hasMore: false });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 20,
          totalPages: 0,
          totalCount: 0,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 0,
        maxPages: 10,
      }),
    ).toEqual({ hasMore: false });

    // Contrast: non-zero totalCount with 0 fetched still fails with TOTAL_COUNT_MISMATCH
    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 20,
          totalPages: 0,
          totalCount: 1,
          cursor: null,
        },
        currentPage: 1,
        fetchedCount: 0,
        maxPages: 10,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_COUNT_MISMATCH' });
  });
});

describe('Cross-page data integrity', () => {
  it('decideNextCloudflarePage enforces cross-page result_info presence, monotonic totals, omitted total fallback, and cursor termination count completeness', () => {
    // Anomaly 1: page 2 drops result_info -> RESULT_INFO_DROPPED
    expect(
      decideNextCloudflarePage({
        resultInfo: null,
        currentPage: 2,
        fetchedCount: 20,
        maxPages: 10,
        hadResultInfo: true,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'RESULT_INFO_DROPPED' });

    expect(
      decideNextCloudflarePage({
        resultInfo: null,
        currentPage: 2,
        fetchedCount: 20,
        maxPages: 10,
        hadResultInfo: false,
        expectedTotalPages: 3,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'RESULT_INFO_DROPPED' });

    expect(
      decideNextCloudflarePage({
        resultInfo: null,
        currentPage: 2,
        fetchedCount: 20,
        maxPages: 10,
        hadResultInfo: false,
        expectedTotalCount: 21,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'RESULT_INFO_DROPPED' });

    // Contrast boundary: null result_info when hadResultInfo=false and expectations already met stops cleanly
    expect(
      decideNextCloudflarePage({
        resultInfo: null,
        currentPage: 2,
        fetchedCount: 20,
        maxPages: 10,
        hadResultInfo: false,
        expectedTotalPages: 2,
        expectedTotalCount: 20,
      }),
    ).toEqual({ hasMore: false });

    // Anomaly 2: page 2 omits total_pages/total_count while expectedTotalPages=3 / expectedTotalCount=21 -> continues to page 3
    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 2,
          perPage: 10,
          totalPages: null,
          totalCount: null,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 20,
        maxPages: 10,
        hadResultInfo: true,
        expectedTotalPages: 3,
        expectedTotalCount: 21,
      }),
    ).toEqual({ hasMore: true, nextPage: 3 });

    // Page 3 omitting totals still checks targetTotalCount=21 on final page
    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 3,
          perPage: 10,
          totalPages: null,
          totalCount: null,
          cursor: null,
        },
        currentPage: 3,
        fetchedCount: 20,
        maxPages: 10,
        hadResultInfo: true,
        expectedTotalPages: 3,
        expectedTotalCount: 21,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_COUNT_MISMATCH' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 3,
          perPage: 10,
          totalPages: null,
          totalCount: null,
          cursor: null,
        },
        currentPage: 3,
        fetchedCount: 21,
        maxPages: 10,
        hadResultInfo: true,
        expectedTotalPages: 3,
        expectedTotalCount: 21,
      }),
    ).toEqual({ hasMore: false });

    // Count-only omission (expectedTotalPages=null, expectedTotalCount=21) still continues to page 3
    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 2,
          perPage: 10,
          totalPages: null,
          totalCount: null,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 20,
        maxPages: 10,
        hadResultInfo: true,
        expectedTotalPages: null,
        expectedTotalCount: 21,
      }),
    ).toEqual({ hasMore: true, nextPage: 3 });

    // Anomaly 3: shrinking total_pages (3->2) or total_count (21->20) fails closed even if cursor is present
    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 2,
          perPage: 10,
          totalPages: 2,
          totalCount: 21,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 20,
        maxPages: 10,
        hadResultInfo: true,
        expectedTotalPages: 3,
        expectedTotalCount: 21,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_PAGES_SHRANK' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 2,
          perPage: 10,
          totalPages: 2,
          totalCount: 21,
          cursor: 'next-cursor',
        },
        currentPage: 2,
        fetchedCount: 20,
        maxPages: 10,
        hadResultInfo: true,
        expectedTotalPages: 3,
        expectedTotalCount: 21,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_PAGES_SHRANK' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 2,
          perPage: 10,
          totalPages: 3,
          totalCount: 20,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 20,
        maxPages: 10,
        hadResultInfo: true,
        expectedTotalPages: 3,
        expectedTotalCount: 21,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_COUNT_SHRANK' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 2,
          perPage: 10,
          totalPages: 3,
          totalCount: 0,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 0,
        maxPages: 10,
        hadResultInfo: true,
        expectedTotalPages: 3,
        expectedTotalCount: 21,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_COUNT_SHRANK' });

    // Monotonic equality and growth remain allowed, and grown targetTotalCount is enforced on final page
    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 2,
          perPage: 10,
          totalPages: 3,
          totalCount: 25,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 20,
        maxPages: 10,
        hadResultInfo: true,
        expectedTotalPages: 2,
        expectedTotalCount: 20,
      }),
    ).toEqual({ hasMore: true, nextPage: 3 });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 2,
          perPage: 10,
          totalPages: 2,
          totalCount: 25,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 20,
        maxPages: 10,
        hadResultInfo: true,
        expectedTotalPages: 2,
        expectedTotalCount: 20,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_COUNT_MISMATCH' });

    // Zero boundary expectations (0 is valid, not INVALID_PAGINATION_INPUT)
    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 10,
          totalPages: null,
          totalCount: null,
          cursor: null,
        },
        currentPage: 1,
        fetchedCount: 0,
        maxPages: 10,
        expectedTotalPages: 0,
        expectedTotalCount: 0,
      }),
    ).toEqual({ hasMore: false });

    // Cursor pagination terminating (cursor: null) while fetchedCount < targetTotalCount fails closed with TOTAL_COUNT_MISMATCH
    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 20,
          totalPages: null,
          totalCount: null,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 20,
        maxPages: 10,
        usedCursor: true,
        hadResultInfo: true,
        expectedTotalCount: 21,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_COUNT_MISMATCH' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 20,
          totalPages: null,
          totalCount: 21,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 20,
        maxPages: 10,
        usedCursor: true,
        hadResultInfo: true,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_COUNT_MISMATCH' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 20,
          totalPages: null,
          totalCount: null,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 21,
        maxPages: 10,
        usedCursor: true,
        hadResultInfo: true,
        expectedTotalCount: 21,
      }),
    ).toEqual({ hasMore: false });

    // Cursor pagination terminating (cursor: null) while currentPage < targetTotalPages fails closed with TOTAL_PAGES_MISMATCH
    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 10,
          totalPages: null,
          totalCount: null,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 20,
        maxPages: 10,
        usedCursor: true,
        hadResultInfo: true,
        expectedTotalPages: 3,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_PAGES_MISMATCH' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 10,
          totalPages: 3,
          totalCount: null,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 20,
        maxPages: 10,
        usedCursor: true,
        hadResultInfo: true,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_PAGES_MISMATCH' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 10,
          totalPages: null,
          totalCount: null,
          cursor: null,
        },
        currentPage: 2,
        fetchedCount: 20,
        maxPages: 10,
        usedCursor: true,
        hadResultInfo: true,
        expectedTotalPages: 2,
      }),
    ).toEqual({ hasMore: false });

    // targetTotalCount=0 & fetchedCount=0 must NOT silently mask page mismatch or remaining expectedTotalPages
    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 2,
          perPage: 10,
          totalPages: null,
          totalCount: 0,
          cursor: null,
        },
        currentPage: 1,
        fetchedCount: 0,
        maxPages: 10,
        hadResultInfo: true,
        expectedTotalPages: 2,
        expectedTotalCount: null,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'PAGE_NUMBER_MISMATCH' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 10,
          totalPages: null,
          totalCount: 0,
          cursor: null,
        },
        currentPage: 1,
        fetchedCount: 0,
        maxPages: 10,
        usedCursor: true,
        hadResultInfo: true,
        expectedTotalPages: 2,
        expectedTotalCount: null,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_PAGES_MISMATCH' });

    // Invalid cross-page expectations fail closed
    for (const badInput of [
      {
        resultInfo: null,
        currentPage: 1,
        fetchedCount: 0,
        maxPages: 5,
        expectedTotalPages: -1,
      },
      {
        resultInfo: null,
        currentPage: 1,
        fetchedCount: 0,
        maxPages: 5,
        expectedTotalCount: -1,
      },
      {
        resultInfo: null,
        currentPage: 1,
        fetchedCount: 0,
        maxPages: 5,
        expectedTotalPages: 1.5,
      },
      {
        resultInfo: null,
        currentPage: 1,
        fetchedCount: 0,
        maxPages: 5,
        expectedTotalCount: 1.5,
      },
    ]) {
      expect(
        decideNextCloudflarePage(badInput),
        JSON.stringify(badInput),
      ).toEqual({
        hasMore: false,
        incompleteReason: 'INVALID_PAGINATION_INPUT',
      });
    }

    expect(() =>
      parseCloudflareApiPage(
        {
          success: true,
          result: { deployments: [{ id: 'd1' }, { id: 'd2' }] },
          result_info: { page: 2, per_page: 10, count: 10, total_pages: 3 },
        },
        'deployments',
      ),
    ).toThrow(/result_info\.count \(10\) と配列件数 \(2\) が一致しません/);

    expect(
      parseCloudflareApiPage(
        {
          success: true,
          result: { deployments: [{ id: 'd1' }, { id: 'd2' }] },
          result_info: { page: 2, per_page: 10, count: 2, total_pages: 3 },
        },
        'deployments',
      ).resultInfo,
    ).toEqual({
      page: 2,
      perPage: 10,
      count: 2,
      totalPages: 3,
      totalCount: null,
      cursor: null,
    });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 3,
          perPage: 10,
          count: 2,
          totalPages: 3,
          totalCount: 21,
          cursor: null,
        },
        currentPage: 3,
        fetchedCount: 22,
        maxPages: 10,
        hadResultInfo: true,
        expectedTotalPages: 3,
        expectedTotalCount: 21,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_COUNT_MISMATCH' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 1,
          perPage: 10,
          count: 2,
          totalPages: null,
          totalCount: 21,
          cursor: null,
        },
        currentPage: 3,
        fetchedCount: 22,
        maxPages: 10,
        usedCursor: true,
        hadResultInfo: true,
        expectedTotalCount: 21,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_COUNT_MISMATCH' });

    expect(
      decideNextCloudflarePage({
        resultInfo: {
          page: 3,
          perPage: 10,
          count: 2,
          totalPages: null,
          totalCount: 21,
          cursor: null,
        },
        currentPage: 3,
        fetchedCount: 22,
        maxPages: 10,
        hadResultInfo: true,
        expectedTotalCount: 21,
      }),
    ).toEqual({ hasMore: false, incompleteReason: 'TOTAL_COUNT_MISMATCH' });
  });
});

describe('Manual operation input guards', () => {
  const liveState = makeLiveState(SHA_A);
  const versionId = liveState.lastDeployed?.cfVersionId ?? '';

  it.each([
    { targetSha: 'invalid', rollbackVersionId: versionId },
    { targetSha: SHA_A, rollbackVersionId: '' },
    { targetSha: SHA_A, rollbackVersionId: '  ' },
  ])('rejects malformed rollback input %j before matching history', (input) => {
    expect(
      validateRollbackTarget({
        liveState,
        ...input,
        cfVersions: [{ id: versionId }],
      }),
    ).toEqual({ ok: false, reason: 'INVALID_ROLLBACK_INPUT' });
  });

  const override = {
    deploymentId: 50,
    recoveryAction: 'INDETERMINATE',
    confirmNotDeployed: true,
    targetDeploymentId: 50,
    reason: 'Cloudflare confirmed',
    cfApiError: false,
  };
  it.each(['', ' ', '\n\t'])(
    'requires an audit reason for destructive reconcile (%j)',
    (reason) => {
      expect(evaluateManualReconcileOverride({ ...override, reason })).toEqual({
        allowed: false,
        reason: 'OVERRIDE_REASON_REQUIRED',
      });
    },
  );
  it('allows reconcile when all inputs are valid', () => {
    expect(evaluateManualReconcileOverride(override)).toEqual({
      allowed: true,
      reason: 'OK',
    });
  });
  it.each([
    [{ confirmNotDeployed: false }, 'CONFIRM_NOT_SET'],
    [{ cfApiError: true }, 'CF_API_ERROR'],
    [{ targetDeploymentId: null }, 'TARGET_DEPLOYMENT_ID_MISMATCH'],
    [{ targetDeploymentId: 50.1 }, 'TARGET_DEPLOYMENT_ID_MISMATCH'],
    [{ recoveryAction: 'BACKFILL_SUCCESS' }, 'OVERRIDE_NOT_APPLICABLE'],
  ])('rejects invalid reconcile input %j', (input, reason) => {
    expect(evaluateManualReconcileOverride({ ...override, ...input })).toEqual({
      allowed: false,
      reason,
    });
  });
});

describe('recovery of an interrupted first rollout', () => {
  const deployedAt = '2026-12-19T00:00:00.123456Z';
  const baseline = {
    databaseId: 1,
    environment: DEPLOY_RECORD_ENVIRONMENT,
    sha: SHA_A,
    latestState: 'SUCCESS',
    latestDescription: `v1 at=${deployedAt} ver=v1 dep=d1`,
    payload: {
      schema: DEPLOY_RECORD_SCHEMA,
      deployMode: 'baseline',
      targetSha: SHA_A,
      deployRequestId: `baseline-${SHA_A.slice(0, 12)}`,
      sourceRunId: 3,
      claimedAt: deployedAt,
      cfDeploymentId: 'd1',
      cfVersionId: 'v1',
      cfDeployedAt: '2026-12-19T09:00:00.1234560+09:00',
      baseDeployedSha: null,
      preReleaseDecision: '未確認',
      notifyPostDeploy: false,
      baselineShaVerification: 'legacy-build-record',
      legacyBuildInfoEvidence: 'http-404',
      legacyBaselineBuildId: 'build_42',
      reason: 'Workers Builds で照合済み',
    },
  };
  const target = {
    databaseId: 2,
    environment: DEPLOY_RECORD_ENVIRONMENT,
    sha: SHA_B,
    latestState: null,
    latestDescription: null,
    payload: {
      schema: DEPLOY_RECORD_SCHEMA,
      deployMode: 'forward',
      deployRequestId: 'req-2',
      targetSha: SHA_B,
      sourceRunId: 1,
      sourceJobId: 1,
      claimedAt: '2026-12-19T00:00:00.123457Z',
      baseDeployedSha: SHA_A,
    },
  };
  const observed = {
    current: { id: 'd1', createdOn: deployedAt },
    version: { versionId: 'v1' },
    publicBuild: { sha: null, legacy: 'http-404' },
    cfVersions: [{ id: 'v1' }],
    cfDeployments: [{ id: 'd1', message: null }],
  };
  const input = {
    sha: SHA_A,
    deploymentId: 'd1',
    versionId: 'v1',
    deployedAt,
    confirm: true,
    legacyBuildId: 'build_42',
  };

  function recovery(record = baseline) {
    const plan = planDeploymentRecovery([target, record], 2, 'missing-run');
    if (!plan) throw new Error('復旧対象がありません');
    return plan;
  }

  it('accepts the same instant at a different offset, up to one microsecond before the request', () => {
    expect(
      assertRecoveryObservation(recovery(), observed, input),
    ).toBeUndefined();
    const seed = { ...baseline, latestState: null, latestDescription: null };
    expect(selectPendingBaseline([seed])).toEqual(seed);
    expect(() =>
      selectPendingBaseline([
        {
          ...seed,
          payload: {
            ...seed.payload,
            claimedAt: '2026-12-19T00:00:00.123455Z',
          },
        },
      ]),
    ).toThrow('BASELINE_ALREADY_REGISTERED');
  });

  it.each([
    { baselineShaVerification: 'public-build-info' },
    { legacyBuildInfoEvidence: 'root-html' },
    { legacyBaselineBuildId: 'build_43' },
    { cfDeploymentId: 'd2' },
    { cfVersionId: 'v2' },
    { cfDeployedAt: '2026-12-19T00:00:00.123455Z' },
  ])(
    'checks baseline evidence even when the success status matches (%j)',
    (patch) => {
      const plan = recovery({
        ...baseline,
        payload: { ...baseline.payload, ...patch },
      });
      expect(() => assertRecoveryObservation(plan, observed, input)).toThrow(
        'RECOVERY_LIVE_MISMATCH',
      );
    },
  );

  it.each([
    `v1 at=${deployedAt} ver=v2 dep=d1`,
    `v1 at=${deployedAt} ver=v1 dep=d2`,
    'v1 at=2026-12-19T00:00:00.123455Z ver=v1 dep=d1',
  ])(
    'checks the success status independently of the baseline payload (%s)',
    (latestDescription) => {
      const plan = recovery({ ...baseline, latestDescription });
      expect(() => assertRecoveryObservation(plan, observed, input)).toThrow(
        'RECOVERY_LIVE_MISMATCH',
      );
    },
  );

  it.each(['.id', 'id.'])(
    'rejects an invalid legacy build ID before registration (%s)',
    (legacyBuildId) => {
      const seed = { ...baseline, latestState: null, latestDescription: null };
      const plan = planDeploymentRecovery([seed], 1, 'missing-run');
      if (!plan) throw new Error('基準登録の復旧対象がありません');
      expect(() =>
        assertRecoveryObservation(plan, observed, { ...input, legacyBuildId }),
      ).toThrow('RECOVERY_LIVE_MISMATCH');
    },
  );

  it('rejects an ambiguous version, another live SHA, or any trace of the request', () => {
    const plan = recovery();
    const cfVersions = [{ id: 'v1' }, { id: 'v1' }];
    expect(() =>
      assertRecoveryObservation(plan, { ...observed, cfVersions }, input),
    ).toThrow('RECOVERY_LIVE_MISMATCH');
    expect(() =>
      assertRecoveryObservation(plan, observed, { ...input, sha: SHA_C }),
    ).toThrow('RECOVERY_LIVE_MISMATCH');
    const cfDeployments = [
      ...observed.cfDeployments,
      { message: 'deployRequestId=req-2' },
    ];
    expect(() =>
      assertRecoveryObservation(plan, { ...observed, cfDeployments }, input),
    ).toThrow('RECOVERY_CF_CONFLICT');
  });

  it.each([{ baseDeployedSha: SHA_C }, { claimedAt: deployedAt }])(
    'requires the same live base strictly before the request (%j)',
    (patch) => {
      const claim = { ...target, payload: { ...target.payload, ...patch } };
      const plan = planDeploymentRecovery([claim, baseline], 2, 'missing-run');
      if (!plan) throw new Error('復旧対象がありません');
      expect(() => assertRecoveryObservation(plan, observed, input)).toThrow(
        'RECOVERY_CF_CONFLICT',
      );
    },
  );

  it('allows only the pending twin to survive duplicate recovery', () => {
    const peer = { ...target, databaseId: 3 };
    const records = [target, peer, baseline];
    expect(planDeploymentRecovery(records, 2, 'duplicate')?.peer).toEqual(peer);
    const unrelated = {
      ...target,
      databaseId: 4,
      payload: { ...target.payload, deployRequestId: 'other' },
    };
    expect(() =>
      planDeploymentRecovery([...records, unrelated], 2, 'duplicate'),
    ).toThrow('RECOVERY_CONFLICT');
  });

  it('requires a real peer with the same target and a valid surrounding history for duplicate recovery', () => {
    const unrelated = {
      ...target,
      databaseId: 3,
      sha: SHA_C,
      payload: { ...target.payload, targetSha: SHA_C },
    };
    expect(() =>
      planDeploymentRecovery([target, unrelated, baseline], 2, 'duplicate'),
    ).toThrow('RECOVERY_CONFLICT');
    expect(() =>
      planDeploymentRecovery([target, baseline], 2, 'duplicate'),
    ).toThrow('RECOVERY_CONFLICT');
    const peer = { ...target, databaseId: 3 };
    const corrupt = {
      ...target,
      databaseId: 4,
      latestState: 'FAILURE',
      payload: { ...target.payload, schema: 'old' },
    };
    expect(() =>
      planDeploymentRecovery([target, peer, baseline, corrupt], 2, 'duplicate'),
    ).toThrow(
      '配信と停止確認に必要な sandbox-step4-3224b27 の配信記録が不正です',
    );
  });

  it.each([
    ['same-live-deployment', null],
    ['different-public-sha', 'RECOVERY_CF_CONFLICT'],
    ['different-live-deployment', 'RECOVERY_CF_CONFLICT'],
  ])(
    'requires the duplicate claim to identify the live Cloudflare deployment (%s)',
    (scenario, reason) => {
      const peer = { ...target, databaseId: 3 };
      const plan = planDeploymentRecovery(
        [target, peer, baseline],
        2,
        'duplicate',
      );
      if (!plan) throw new Error('復旧対象がありません');
      const deployedOn = '2026-12-19T00:00:01Z';
      const matched = {
        id: 'd2',
        createdOn: deployedOn,
        message: `deployRequestId=req-2 mode=forward targetSha=${SHA_B}`,
        versions: [{ versionId: 'v2', percentage: 100 }],
      };
      const latest =
        scenario === 'different-live-deployment'
          ? {
              ...matched,
              id: 'd3',
              createdOn: '2026-12-19T00:00:02Z',
              message: 'deployRequestId=unrelated',
            }
          : matched;
      const actualSha = scenario === 'different-public-sha' ? SHA_C : SHA_B;
      const current = {
        current: { id: latest.id, createdOn: latest.createdOn },
        version: { versionId: 'v2' },
        publicBuild: { sha: actualSha, legacy: null },
        cfVersions: [{ id: 'v2', tag: 'req-2' }],
        cfDeployments: latest === matched ? [matched] : [latest, matched],
      };
      const approval = {
        sha: actualSha,
        deploymentId: latest.id,
        versionId: 'v2',
        deployedAt: latest.createdOn,
        confirm: false,
        legacyBuildId: '',
      };
      if (reason === null) {
        expect(
          assertRecoveryObservation(plan, current, approval),
        ).toBeUndefined();
      } else {
        expect(() =>
          assertRecoveryObservation(plan, current, approval),
        ).toThrow(reason);
      }
    },
  );

  it.each([
    { sourceRunId: 0 },
    { sourceJobId: 0 },
    { claimedAt: 'invalid' },
    { deployRequestId: ' invalid' },
    { deployRequestId: 'invalid ' },
    { deployRequestId: 12 },
    { deployMode: 'unknown' },
  ])('requires a complete pending request (%j)', (patch) => {
    const invalid = { ...target, payload: { ...target.payload, ...patch } };
    expect(() =>
      planDeploymentRecovery([invalid, baseline], 2, 'missing-run'),
    ).toThrow('RECOVERY_CONFLICT');
  });

  it.each([
    { sourceJobId: 2 },
    { deployMode: 'catch-up' },
    { claimedAt: deployedAt },
    { rollbackToVersionId: 'v0' },
    { baseDeployedSha: SHA_C },
  ])('requires the same request on the remaining duplicate (%j)', (patch) => {
    const peer = {
      ...target,
      databaseId: 3,
      payload: { ...target.payload, ...patch },
    };
    expect(() =>
      planDeploymentRecovery([target, peer, baseline], 2, 'duplicate'),
    ).toThrow('RECOVERY_CONFLICT');
  });

  it.each(['INACTIVE', 'ERROR', 'FAILURE'])(
    'excludes only malformed terminal records (%s)',
    (latestState) => {
      const failed = { ...target, latestState };
      const invalid = {
        ...failed,
        payload: { ...failed.payload, schema: 'old' },
      };
      const plan = planDeploymentRecovery(
        [invalid, baseline],
        2,
        'exclude-failed',
      );
      if (!plan) throw new Error('復旧対象がありません');
      expect(assertRecoveryObservation(plan, observed, input)).toBeUndefined();
      expect(() =>
        planDeploymentRecovery([failed, baseline], 2, 'exclude-failed'),
      ).toThrow('RECOVERY_CONFLICT');
      expect(() =>
        planDeploymentRecovery(
          [invalid, target, baseline],
          2,
          'exclude-failed',
        ),
      ).toThrow('RECOVERY_TARGET');
      expect(() =>
        planDeploymentRecovery([invalid], 2, 'exclude-failed'),
      ).toThrow('RECOVERY_CONFLICT');
      const pending = { ...target, databaseId: 3 };
      expect(() =>
        planDeploymentRecovery(
          [invalid, pending, baseline],
          2,
          'exclude-failed',
        ),
      ).toThrow('RECOVERY_CONFLICT');
    },
  );

  it('does not combine incomplete deployment metadata with the baseline payload', () => {
    const { payload } = baseline;
    for (const [deployMode, latestDescription] of [
      ['forward', ''],
      ['baseline', 'v1 probe=match'],
    ]) {
      expect(
        extractRealCfDeploymentMeta({ deployMode, latestDescription, payload }),
      ).toEqual({
        cfDeployedAt: null,
        cfDeployedMs: null,
        cfVersionId: null,
        cfDeploymentId: null,
        liveProbeStatus: latestDescription ? 'match' : null,
      });
    }
  });
});

describe('audited deployment history', () => {
  const record = {
    databaseId: 37,
    environment: DEPLOY_RECORD_ENVIRONMENT,
    sha: SHA_A,
    payload: { deployMode: 'forward' },
    latestState: 'FAILURE',
    latestDescription:
      'v1 recovery=missing-run target=37 run=81 reason=調査済み',
  };
  const receipt = {
    state: 'failure',
    description: record.latestDescription,
    creator: { login: 'github-actions[bot]' },
    log_url: `https://github.com/${REPO}/actions/runs/81`,
  };
  const queued = { state: 'queued', description: 'v1 phase=pre-fence' };
  const started = {
    state: 'in_progress',
    description: 'v1 phase=cf-dispatch-started',
  };

  it('requires a failure with exactly one bounded receipt', () => {
    const full = {
      ...record,
      latestDescription: record.latestDescription.padEnd(140, 'x'),
    };
    expect(recoveryReceipt(full)).toEqual({ kind: 'missing-run', run: '81' });
    expect(recoveryReceipt({ ...record, latestState: 'SUCCESS' })).toBeNull();
    for (const latestDescription of [
      `${full.latestDescription}x`,
      `prefix ${record.latestDescription}`,
      record.latestDescription.replace('missing-run', 'unknown'),
      record.latestDescription.replace('target=37', 'target=73'),
      record.latestDescription.replace('run=81', 'run=9007199254740992'),
      `${record.latestDescription}\nmore`,
    ]) {
      expect(recoveryReceipt({ ...record, latestDescription })).toBeNull();
    }
  });

  it('allows exactly one leading inactive status before terminal failures', () => {
    const inactive = { state: 'inactive', description: 'inactive' };
    const failed = { state: 'error', description: 'error' };
    const older = {
      ...record,
      latestState: 'INACTIVE',
      latestDescription: 'inactive',
    };
    expect(
      assertRecoveryStatuses(older, [inactive, failed], 'exclude-failed', REPO),
    ).toBeUndefined();
    for (const prior of [
      [],
      [inactive, failed],
      [receipt],
      [{ state: 'success' }],
    ]) {
      expect(() =>
        assertRecoveryStatuses(
          older,
          [inactive, ...prior],
          'exclude-failed',
          REPO,
        ),
      ).toThrow('RECOVERY_STATUS');
    }
  });

  it('rejects mismatched receipt evidence and out-of-order or repeated dispatch phases', () => {
    const verify = (statuses: unknown[]) =>
      assertRecoveryStatuses(record, statuses, 'missing-run', REPO);
    expect(verify([receipt, started, queued])).toBeUndefined();
    expect(() => verify([{ ...receipt, description: 'other' }])).toThrow(
      'RECOVERY_STATUS',
    );
    expect(() =>
      verify([
        { ...receipt, log_url: `https://github.com/${REPO}/actions/runs/82` },
      ]),
    ).toThrow('RECOVERY_STATUS');
    for (const prior of [
      [null],
      [started, null],
      [queued, started],
      [started, started],
      [queued, queued],
      [{ ...queued, state: 'pending' }],
      [{ ...started, state: 'pending' }],
      [{ ...started, description: queued.description }],
      [{ ...queued, description: started.description }],
    ])
      expect(() => verify([receipt, ...prior])).toThrow('RECOVERY_STATUS');
  });

  it('requires an empty history before a missing baseline run is cleared', () => {
    const seed = { ...record, payload: { deployMode: 'baseline' } };
    expect(
      assertRecoveryStatuses(seed, [receipt], 'missing-run', REPO),
    ).toBeUndefined();
    expect(() =>
      assertRecoveryStatuses(seed, [receipt, queued], 'missing-run', REPO),
    ).toThrow('RECOVERY_STATUS');
    expect(() =>
      assertRecoveryStatuses(
        { ...seed, latestState: null, latestDescription: null },
        [],
        'duplicate',
        REPO,
      ),
    ).toThrow('RECOVERY_STATUS');
  });
});
