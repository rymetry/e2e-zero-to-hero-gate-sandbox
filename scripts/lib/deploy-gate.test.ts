import { describe, expect, it } from 'vitest';
import {
  DEPLOY_RECORD_ENVIRONMENT,
  DEPLOY_RECORD_SCHEMA,
  DEPLOY_WORKFLOW_PATHS,
  deriveLiveDeploymentState,
  evaluateCloudflareRecovery,
  evaluateHoldIssue,
  evaluateNormalPrRelease,
  evaluateStopConfirmation,
  formatSuccessStatusDescription,
  isSha40,
  PHASE_CF_DISPATCH_STARTED,
  PHASE_PRE_FENCE,
  parseCanonicalPrMemo,
  parseStrictIsoMs,
  parseStructuredKeyValues,
  resolveExplicitDecisionTimestamp,
  selectHighestEligibleCommit,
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
          jobName: 'verify',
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
    ).toMatchObject({ action: 'INDETERMINATE', reason: 'MULTIPLE_CF_MATCHES' });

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
});
