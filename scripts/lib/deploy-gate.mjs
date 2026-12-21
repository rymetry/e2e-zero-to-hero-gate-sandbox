// 本番配信ゲート（案 C 改）の純粋ロジック。
// 外部 I/O（gh / git / fs / process / fetch）を持たず、入口スクリプトから受け取ったデータだけで決定論的に判定する。

import { evaluateDeployHoldGate } from './release-hold.mjs';
import {
  compareStrictIso,
  DEPLOY_RECORD_ENVIRONMENT,
  DEPLOY_RECORD_SCHEMA,
  evaluateHoldIssue,
  evaluateMemoForRelease,
  extractRealCfDeploymentMeta,
  isNoneOrEmptyValue,
  isPlaceholderText,
  isSha40,
  isTrustedOwner,
  matchesEvidenceRun,
  mayContainReleaseDecision,
  parseCanonicalPrMemo,
  parseDeploymentPayload,
  parseStrictIsoMs,
  parseStructuredKeyValues,
  stripVisibleMarkdownIgnoredRegions,
  TEMPLATE_PLACEHOLDER_PATTERN,
  validateCanonicalMemoContent,
  verifyEvidenceComment,
  verifyEvidenceCommentBody,
} from './release-shared.mjs';

export {
  DEPLOY_RECORD_ENVIRONMENT,
  DEPLOY_RECORD_SCHEMA,
  evaluateHoldIssue,
  extractRealCfDeploymentMeta,
  isNoneOrEmptyValue,
  isPlaceholderText,
  isSha40,
  isTrustedOwner,
  parseCanonicalPrMemo,
  parseDeploymentPayload,
  parseStrictIsoMs,
  parseStructuredKeyValues,
  stripVisibleMarkdownIgnoredRegions,
  TEMPLATE_PLACEHOLDER_PATTERN,
  validateCanonicalMemoContent,
  verifyEvidenceCommentBody,
};

export const REQUIRED_CHECK_NAME = 'check';
export const GITHUB_ACTIONS_APP_ID = 15368;
export const EXPECTED_WORKER_NAME = 'e2e-zero-to-hero-gate-sandbox';

export const PHASE_PRE_FENCE = 'pre-fence';
export const PHASE_CF_DISPATCH_STARTED = 'cf-dispatch-started';

export const DEPLOY_WORKFLOW_PATHS = Object.freeze([
  '.github/workflows/deploy-production.yml',
  '.github/workflows/deploy-production-manual.yml',
]);

export const DEPLOY_MUTATING_JOB_NAMES = Object.freeze(['deploy', 'rollback']);

const STATUS_DESCRIPTION_MAX_LENGTH = 140;

/**
 * 保留要求と停止確認を 4 状態で区別する。
 * excludeSelf は切り戻しジョブが共有排他取得後に自分の (runId, jobId) のみを除外するために使い、
 * 同じ run 内の別ジョブは除外しない。
 * @param {{
 *   holdState: ReturnType<typeof evaluateHoldIssue>,
 *   expectedHoldEventId?: string | null,
 *   deployments: readonly {
 *     databaseId: number,
 *     environment: string,
 *     payload?: { schema?: string } | null,
 *     latestState: string | null,
 *   }[],
 *   deploymentsFetchError?: boolean,
 *   activeDeployJobs: readonly {
 *     workflowPath: string,
 *     runId: number,
 *     jobId: number,
 *     jobName: string,
 *     status: string,
 *   }[],
 *   jobsFetchError?: boolean,
 *   excludeSelf?: { runId: number, jobId: number } | null,
 * }} input
 */
export function evaluateStopConfirmation({
  holdState,
  expectedHoldEventId,
  deployments,
  deploymentsFetchError = false,
  activeDeployJobs,
  jobsFetchError = false,
  excludeSelf = null,
}) {
  if (
    holdState.kind === 'INVALID_OR_UNAVAILABLE' ||
    holdState.kind === 'CLOSED_UNTRUSTED' ||
    deploymentsFetchError === true ||
    jobsFetchError === true
  ) {
    return {
      status: 'STOP_INDETERMINATE',
      reason:
        holdState.kind !== 'OPEN' && holdState.kind !== 'RELEASED'
          ? holdState.reason
          : 'STATE_FETCH_ERROR',
      unresolvedDeploymentIds: [],
      otherActiveJobs: [],
    };
  }
  if (holdState.kind === 'RELEASED') {
    return {
      status: 'NOT_ON_HOLD',
      reason: 'HOLD_RELEASED',
      unresolvedDeploymentIds: [],
      otherActiveJobs: [],
    };
  }

  const holdGate = evaluateDeployHoldGate({
    mode: 'rollback',
    holdState,
    expectedHoldEventId,
  });
  if (!holdGate.ok) {
    return {
      status: 'STOP_INDETERMINATE',
      reason: holdGate.reason,
      unresolvedDeploymentIds: [],
      otherActiveJobs: [],
    };
  }

  const unresolvedDeploymentIds = deployments
    .filter((d) => {
      if (d.environment !== DEPLOY_RECORD_ENVIRONMENT) return false;
      if (d.payload?.schema !== DEPLOY_RECORD_SCHEMA) return false;
      const st = d.latestState === null ? null : d.latestState.toLowerCase();
      return (
        st === null ||
        st === 'in_progress' ||
        st === 'queued' ||
        st === 'pending'
      );
    })
    .map((d) => d.databaseId);

  const otherActiveJobs = activeDeployJobs.filter((job) => {
    if (!DEPLOY_WORKFLOW_PATHS.includes(job.workflowPath)) return false;
    if (!DEPLOY_MUTATING_JOB_NAMES.includes(job.jobName)) return false;
    if (job.status.toLowerCase() !== 'in_progress') return false;
    if (
      excludeSelf !== null &&
      job.runId === excludeSelf.runId &&
      job.jobId === excludeSelf.jobId
    ) {
      return false;
    }
    return true;
  });

  if (unresolvedDeploymentIds.length > 0 || otherActiveJobs.length > 0) {
    return {
      status: 'STOP_PENDING_IN_FLIGHT',
      reason: 'IN_FLIGHT_DEPLOY_EXISTS',
      unresolvedDeploymentIds,
      otherActiveJobs,
    };
  }

  return {
    status: 'STOP_CONFIRMED',
    reason: 'HOLD_OPEN_AND_NO_IN_FLIGHT',
    unresolvedDeploymentIds: [],
    otherActiveJobs: [],
  };
}

/**
 * GitHub Deployment Status の description（140 文字上限）を決定論的に生成する。
 * @param {{ cfDeployedAt: string, cfVersionId: string, cfDeploymentId: string }} input
 * @returns {string}
 */
export function formatSuccessStatusDescription({
  cfDeployedAt,
  cfVersionId,
  cfDeploymentId,
}) {
  if (parseStrictIsoMs(cfDeployedAt) === null) {
    throw new Error(`無効な cfDeployedAt です: ${cfDeployedAt}`);
  }
  if (
    typeof cfVersionId !== 'string' ||
    cfVersionId.trim().length === 0 ||
    /\s/.test(cfVersionId)
  ) {
    throw new Error(`無効な cfVersionId です: ${cfVersionId}`);
  }
  if (
    typeof cfDeploymentId !== 'string' ||
    cfDeploymentId.trim().length === 0 ||
    /\s/.test(cfDeploymentId)
  ) {
    throw new Error(`無効な cfDeploymentId です: ${cfDeploymentId}`);
  }
  const text = `v1 at=${cfDeployedAt.trim()} ver=${cfVersionId.trim()} dep=${cfDeploymentId.trim()}`;
  if (text.length > STATUS_DESCRIPTION_MAX_LENGTH) {
    throw new Error(
      `Deployment Status description が 140 文字上限を超えました (${text.length} 文字)`,
    );
  }
  return text;
}

/**
 * 初回登録だけは成功履歴がないため、稼働版の導出で除外される失敗・不明レコードも全件検査する。
 * @param {readonly {
 *   databaseId: number, environment: string, sha: string,
 *   payload: Record<string, any> | null,
 *   latestState: string | null, latestDescription: string | null,
 * }[]} records
 */
export function selectPendingBaseline(records) {
  const ids = new Set();
  let pending = null;
  for (const record of records) {
    const { databaseId, sha, payload, latestState, latestDescription } = record;
    const deployed = parseStrictIsoMs(payload?.cfDeployedAt);
    const claimed = parseStrictIsoMs(payload?.claimedAt);
    const validVerification =
      payload?.baselineShaVerification === 'public-build-info'
        ? payload.legacyBaselineBuildId === undefined &&
          payload.legacyBuildInfoEvidence === undefined &&
          payload.reason === undefined
        : payload?.baselineShaVerification === 'legacy-build-record' &&
          typeof payload.legacyBaselineBuildId === 'string' &&
          /^[A-Za-z0-9_-]+$/.test(payload.legacyBaselineBuildId) &&
          ['http-404', 'root-html'].includes(payload.legacyBuildInfoEvidence) &&
          typeof payload.reason === 'string' &&
          payload.reason.trim().length > 0;
    if (
      record.environment !== DEPLOY_RECORD_ENVIRONMENT ||
      !Number.isSafeInteger(databaseId) ||
      databaseId <= 0 ||
      ids.has(databaseId) ||
      !isSha40(sha) ||
      payload?.schema !== DEPLOY_RECORD_SCHEMA ||
      payload.deployMode !== 'baseline' ||
      payload.targetSha !== sha ||
      payload.deployRequestId !== `baseline-${sha.slice(0, 12)}` ||
      payload.baseDeployedSha !== null ||
      payload.preReleaseDecision !== '未確認' ||
      payload.notifyPostDeploy !== false ||
      !Number.isSafeInteger(payload.sourceRunId) ||
      payload.sourceRunId <= 0 ||
      deployed === null ||
      claimed === null ||
      compareStrictIso(payload.cfDeployedAt, payload.claimedAt) > 0 ||
      ![payload.cfDeploymentId, payload.cfVersionId].every(
        (id) => typeof id === 'string' && /^\S+$/.test(id),
      ) ||
      !validVerification
    ) {
      throw new Error(
        'BASELINE_ALREADY_REGISTERED: 基準登録以外または不正な履歴があります',
      );
    }
    ids.add(databaseId);
    if (
      recoveryReceipt(record)?.kind === 'missing-run' ||
      (latestState === 'FAILURE' &&
        /^v1 reconciled=baseline-not-registered run=[1-9]\d*$/.test(
          latestDescription ?? '',
        ))
    )
      continue;
    if (latestState !== null || pending !== null) {
      throw new Error(
        'BASELINE_ALREADY_REGISTERED: 成功済み、複数の未確定、または不明な状態の履歴があります',
      );
    }
    pending = record;
  }
  return pending;
}

/**
 * @typedef {Parameters<typeof selectPendingBaseline>[0][number]} RecoveryRecord
 */
/**
 * @param {{databaseId:number,latestState:string|null,latestDescription?:string|null}} record
 */
export function recoveryReceipt(record) {
  const match =
    /^v1 recovery=(exclude-failed|missing-run|duplicate) target=([1-9]\d*) run=([1-9]\d*) reason=\S.*$/u.exec(
      record.latestDescription ?? '',
    );
  return record.latestState === 'FAILURE' &&
    match &&
    match[2] === String(record.databaseId) &&
    Number.isSafeInteger(Number(match[3])) &&
    record.latestDescription?.length <= STATUS_DESCRIPTION_MAX_LENGTH
    ? { kind: match[1], run: match[3] }
    : null;
}

/**
 * GraphQL の最新状態と REST の履歴を突き合わせる。成功の取り消しや、後から加えた inactive だけでの除外は認めない。
 * @param {RecoveryRecord} record
 * @param {any[]} statuses
 * @param {string} kind
 * @param {string} repo
 */
export function assertRecoveryStatuses(record, statuses, kind, repo) {
  const receipt = recoveryReceipt(record);
  const latest = statuses?.[0];
  const prior = receipt ? statuses.slice(1) : statuses;
  const invalid = 'RECOVERY_STATUS: 最新状態と復旧対象の履歴を確認できません';
  if (
    (record.latestState === null
      ? statuses.length !== 0
      : latest?.state !== record.latestState.toLowerCase() ||
        (latest.description ?? null) !== record.latestDescription) ||
    (receipt &&
      (latest.creator?.login !== 'github-actions[bot]' ||
        latest.log_url !==
          `https://github.com/${repo}/actions/runs/${receipt.run}`))
  ) {
    throw new Error(invalid);
  }
  if (kind === 'exclude-failed') {
    const terminal = prior[0]?.state === 'inactive' ? prior.slice(1) : prior;
    if (
      !terminal.length ||
      terminal.some(
        (s) =>
          !['failure', 'error'].includes(s?.state) ||
          s?.description?.startsWith('v1 recovery='),
      )
    )
      throw new Error(invalid);
    return;
  }
  if (record.payload?.deployMode === 'baseline') {
    if (kind !== 'missing-run' || prior.length !== 0) throw new Error(invalid);
    return;
  }
  const phases = prior
    .map((s) =>
      s?.state === 'queued' && s.description === `v1 phase=${PHASE_PRE_FENCE}`
        ? 'Q'
        : s?.state === 'in_progress' &&
            s.description === `v1 phase=${PHASE_CF_DISPATCH_STARTED}`
          ? 'D'
          : '?',
    )
    .join('');
  if (!/^D?Q?$/.test(phases)) throw new Error(invalid);
}

/**
 * 承認対象は常に 1 件。重複の場合も、残す記録の実行元・対象版を確かめる。
 * @param {readonly RecoveryRecord[]} records
 * @param {number|null} id
 * @param {string} kind
 */
export function planDeploymentRecovery(records, id, kind) {
  const target = records.find((d) => d.databaseId === id);
  if (
    id === null ||
    !target ||
    target.environment !== DEPLOY_RECORD_ENVIRONMENT ||
    !['exclude-failed', 'missing-run', 'duplicate'].includes(kind) ||
    records.filter((d) => d.databaseId === id).length !== 1
  ) {
    throw new Error(
      'RECOVERY_TARGET: recovery_kind と対象の GitHub Deployment ID を確認してください',
    );
  }
  const receipt = recoveryReceipt(target);
  if (receipt?.kind === kind) {
    assertDeploymentRecords(records);
    return null;
  }
  const others = records.filter((d) => d !== target);
  assertDeploymentRecords(others);
  const live = deriveLiveDeploymentState(others);
  const payload = target.payload;
  const conflict =
    'RECOVERY_CONFLICT: 実行元、対象版、稼働履歴または重複記録を一意に照合できません';
  if (receipt || !live.ok) throw new Error(conflict);
  const baseline =
    live.lastDeployed?.deployMode === 'baseline'
      ? others.find((d) => d.databaseId === live.lastDeployed.databaseId)
          ?.payload
      : null;
  if (kind === 'exclude-failed') {
    if (
      !['FAILURE', 'ERROR', 'INACTIVE'].includes(target.latestState) ||
      !live.lastDeployed ||
      live.unresolved.length ||
      (payload?.schema === DEPLOY_RECORD_SCHEMA &&
        payload.targetSha === target.sha &&
        isSha40(target.sha))
    )
      throw new Error(conflict);
    return {
      target,
      live: live.lastDeployed,
      baseline,
      peer: null,
      successes: live.succeeded,
    };
  }
  assertDeploymentRecords([target]);
  if (
    !payload ||
    !Number.isSafeInteger(payload.sourceRunId) ||
    payload.sourceRunId < 1 ||
    ![null, 'QUEUED', 'IN_PROGRESS'].includes(target.latestState)
  )
    throw new Error(conflict);
  if (payload.deployMode === 'baseline') {
    if (kind !== 'missing-run' || selectPendingBaseline(records) !== target)
      throw new Error(conflict);
    return { target, live: null, baseline: null, peer: null, successes: [] };
  }
  const peers = others.filter(
    (d) =>
      d.payload?.deployRequestId === payload.deployRequestId &&
      !['FAILURE', 'ERROR', 'INACTIVE'].includes(d.latestState),
  );
  const peer = peers[0] ?? null;
  if (
    !live.lastDeployed ||
    typeof payload.deployRequestId !== 'string' ||
    !/^\S+$/.test(payload.deployRequestId) ||
    parseStrictIsoMs(payload.claimedAt) === null ||
    !Number.isSafeInteger(payload.sourceJobId) ||
    payload.sourceJobId < 1 ||
    !['forward', 'catch-up', 'early-deploy', 'rollback'].includes(
      payload.deployMode,
    ) ||
    peers.length !== (kind === 'duplicate' ? 1 : 0) ||
    live.unresolved.some((d) => d !== peer) ||
    (peer &&
      (peer.sha !== target.sha ||
        [
          'deployMode',
          'sourceRunId',
          'sourceJobId',
          'claimedAt',
          'rollbackToVersionId',
          'baseDeployedSha',
        ].some((key) => peer.payload?.[key] !== payload[key])))
  )
    throw new Error(conflict);
  return {
    target,
    live: live.lastDeployed,
    baseline,
    peer,
    successes: live.succeeded,
  };
}

/**
 * @param {NonNullable<ReturnType<typeof planDeploymentRecovery>>} plan
 * @param {{current:any,version:any,publicBuild:any,cfVersions:any[],cfDeployments:any[]}} observed
 * @param {{sha:string, deploymentId:string, versionId:string, deployedAt:string, confirm:boolean, legacyBuildId:string}} input
 */
export function assertRecoveryObservation(
  { target, live, baseline, peer, successes },
  observed,
  input,
) {
  const { current, version, publicBuild, cfVersions, cfDeployments } = observed;
  const payload = target.payload;
  const needsBackfill =
    peer && peer.latestState !== 'SUCCESS' && !input.confirm;
  // 初回配信が中断した時点では、稼働中の旧版にまだ build-info.json がない。
  const legacy =
    publicBuild.legacy &&
    /^[A-Za-z0-9_-]+$/.test(input.legacyBuildId) &&
    (!live ||
      (!needsBackfill &&
        baseline?.baselineShaVerification === 'legacy-build-record' &&
        baseline.legacyBaselineBuildId === input.legacyBuildId &&
        baseline.legacyBuildInfoEvidence === publicBuild.legacy &&
        baseline.cfDeploymentId === current.id &&
        baseline.cfVersionId === version.versionId &&
        compareStrictIso(baseline.cfDeployedAt, current.createdOn) === 0));
  if (
    !isSha40(input.sha) ||
    current.id !== input.deploymentId ||
    version.versionId !== input.versionId ||
    compareStrictIso(current.createdOn, input.deployedAt) !== 0 ||
    cfVersions.filter((v) => v.id === version.versionId).length !== 1 ||
    (publicBuild.sha !== input.sha && !legacy) ||
    (live &&
      !needsBackfill &&
      (live.sha !== input.sha ||
        live.cfDeploymentId !== current.id ||
        live.cfVersionId !== version.versionId ||
        compareStrictIso(live.cfDeployedAt, current.createdOn) !== 0))
  ) {
    throw new Error(
      'RECOVERY_LIVE_MISMATCH: 入力、Cloudflare の稼働版、公開 SHA、GitHub 記録を再確認してください',
    );
  }
  if (!live || ['FAILURE', 'ERROR', 'INACTIVE'].includes(target.latestState))
    return;
  const request = payload.deployRequestId;
  const conflict =
    'RECOVERY_CF_CONFLICT: 未配信または既存の成功記録との同一性を証明できません';
  if (peer && !input.confirm) {
    const result = evaluateCloudflareRecovery({
      deployment: { ...payload, databaseId: target.databaseId },
      statusHistory: [],
      sourceRunStatus: 'completed',
      cfDeployments,
      cfVersions,
    });
    const recorded = successes.filter((d) => d.cfDeploymentId === current.id);
    if (
      target.sha !== input.sha ||
      result.action !== 'BACKFILL_SUCCESS' ||
      result.cfDeploymentId !== current.id ||
      result.cfVersionId !== version.versionId ||
      cfDeployments.filter((d) => d.message?.includes(request)).length !== 1 ||
      (needsBackfill
        ? recorded.length > 0 ||
          payload.baseDeployedSha !== live.sha ||
          compareStrictIso(live.cfDeployedAt, payload.claimedAt) !== -1
        : recorded.length !== 1 || peer.databaseId !== live.databaseId)
    )
      throw new Error(conflict);
    return;
  }
  // 一致 0 件だけでは未配信と決めない。要求後に別の配信があれば、この操作では解消しない。
  if (
    !input.confirm ||
    peer?.latestState === 'SUCCESS' ||
    payload.baseDeployedSha !== live.sha ||
    compareStrictIso(current.createdOn, payload.claimedAt) !== -1 ||
    cfDeployments.some((d) => d.message?.includes(request)) ||
    cfVersions.some((v) => v.tag === request)
  )
    throw new Error(conflict);
}

/** @param {{ state?: unknown } | null | undefined} latestStatus */
export function parseDeploymentState(latestStatus) {
  if (latestStatus === null) return null;
  if (typeof latestStatus?.state !== 'string') {
    throw new Error('GitHub Deployment の最新ステータスが不明です');
  }
  return latestStatus.state;
}

/**
 * 復旧時だけは別の確定済み記録の破損を理由に、有効な未確定記録の照合を止めない。
 * @param {Parameters<typeof deriveLiveDeploymentState>[0]} records
 * @param {{ pendingOnly?: boolean }} options
 */
export function assertDeploymentRecords(records, { pendingOnly = false } = {}) {
  const ids = new Set();
  for (const record of records) {
    const { databaseId, environment, payload, latestState, sha } = record;
    if (
      !Number.isSafeInteger(databaseId) ||
      databaseId < 1 ||
      ids.has(databaseId)
    ) {
      throw new Error(
        'sandbox-release-3207501 の配信記録が不正です（ID の重複または欠損）',
      );
    }
    ids.add(databaseId);
    if (
      environment === DEPLOY_RECORD_ENVIRONMENT &&
      recoveryReceipt(record)?.kind === 'exclude-failed'
    )
      continue;
    if (
      pendingOnly &&
      ['SUCCESS', 'FAILURE', 'ERROR', 'INACTIVE'].includes(latestState)
    )
      continue;
    if (
      environment !== DEPLOY_RECORD_ENVIRONMENT ||
      payload?.schema !== DEPLOY_RECORD_SCHEMA ||
      !isSha40(sha) ||
      payload.targetSha !== sha ||
      (latestState !== null &&
        ![
          'QUEUED',
          'PENDING',
          'IN_PROGRESS',
          'SUCCESS',
          'FAILURE',
          'ERROR',
          'INACTIVE',
        ].includes(latestState))
    ) {
      throw new Error(
        '配信と停止確認に必要な sandbox-release-3207501 の配信記録が不正です',
      );
    }
  }
}

/**
 * 明示的な配信記録（sandbox-release-3207501）から現在の稼働 SHA・最新切り戻し・未確定配信を算出する。
 * 稼働版の順序は Cloudflare 実配信時刻（cfDeployedAt）のみを使い、GitHub 登録時刻で代用しない。
 * @param {readonly {
 *   databaseId: number,
 *   environment: string,
 *   sha: string,
 *   payload?: {
 *     schema?: string,
 *     deployMode?: string,
 *     deployRequestId?: string,
 *     targetSha?: string,
 *     baseDeployedSha?: string | null,
 *     rollbackFromSha?: string | null,
 *     rollbackToVersionId?: string | null,
 *     cfDeployedAt?: string | null,
 *     notifyPostDeploy?: boolean,
 *   } | null,
 *   latestState: string | null,
 *   latestDescription?: string | null,
 * }[]} deployments
 */
export function deriveLiveDeploymentState(deployments) {
  const validRecords = deployments.filter(
    (d) =>
      d.environment === DEPLOY_RECORD_ENVIRONMENT &&
      d.payload?.schema === DEPLOY_RECORD_SCHEMA,
  );

  const unresolved = [];
  const succeeded = [];
  /** @type {'INVALID_SUCCESS_DEPLOYMENT_SHA' | 'MISSING_OR_INVALID_CF_DEPLOYED_AT' | null} */
  let invalidReason = null;

  for (const dep of validRecords) {
    const state =
      dep.latestState === null ? null : dep.latestState.toLowerCase();
    if (
      state === null ||
      state === 'in_progress' ||
      state === 'queued' ||
      state === 'pending'
    ) {
      unresolved.push(dep);
      continue;
    }
    if (state !== 'success') continue;

    if (!isSha40(dep.sha) || dep.payload?.targetSha !== dep.sha) {
      if (invalidReason === null) {
        invalidReason = 'INVALID_SUCCESS_DEPLOYMENT_SHA';
      }
      continue;
    }

    const cfMeta = extractRealCfDeploymentMeta({
      deployMode: dep.payload?.deployMode ?? null,
      latestDescription: dep.latestDescription ?? null,
      payload: dep.payload ?? null,
    });
    if (cfMeta.cfDeployedMs === null || cfMeta.cfDeployedAt === null) {
      if (invalidReason === null) {
        invalidReason = 'MISSING_OR_INVALID_CF_DEPLOYED_AT';
      }
      continue;
    }

    succeeded.push({
      databaseId: dep.databaseId,
      sha: dep.sha,
      deployMode: dep.payload?.deployMode ?? 'unknown',
      deployRequestId: dep.payload?.deployRequestId ?? '',
      rollbackFromSha: dep.payload?.rollbackFromSha ?? null,
      rollbackToVersionId: dep.payload?.rollbackToVersionId ?? null,
      cfVersionId: cfMeta.cfVersionId,
      cfDeploymentId: cfMeta.cfDeploymentId,
      cfDeployedAt: cfMeta.cfDeployedAt,
      cfDeployedMs: cfMeta.cfDeployedMs,
    });
  }

  if (invalidReason !== null) {
    return {
      ok: false,
      reason: invalidReason,
      lastDeployed: null,
      lastRollback: null,
      unresolved,
    };
  }

  succeeded.sort(
    (a, b) =>
      compareStrictIso(a.cfDeployedAt, b.cfDeployedAt) ||
      a.databaseId - b.databaseId,
  );

  const lastDeployed = succeeded.at(-1) ?? null;
  const rollbacks = succeeded.filter((d) => d.deployMode === 'rollback');
  const lastRollback = rollbacks.at(-1) ?? null;
  // 同時刻の履歴は一覧表示だけ ID 順にできる。現在版や切り戻し境界は一意に決まる場合だけ使う。
  for (const records of [succeeded, rollbacks]) {
    if (
      records.length > 1 &&
      compareStrictIso(
        records.at(-1)?.cfDeployedAt,
        records.at(-2)?.cfDeployedAt,
      ) === 0
    ) {
      return {
        ok: false,
        reason: 'AMBIGUOUS_CF_DEPLOYED_AT',
        lastDeployed: null,
        lastRollback: null,
        unresolved,
      };
    }
  }

  return {
    ok: true,
    reason: 'OK',
    lastDeployed,
    lastRollback,
    unresolved,
    succeeded,
  };
}

/**
 * 5 項目の判定タプル（公開可能・最新 ClosedEvent.id・base・head・前回配信 SHA）が一致するか。
 * 証跡の表示名や理由・誤字の訂正では変化させない。解析不能な版は null を返す。
 * @param {string} body
 * @param {string} repoFullName
 * @param {{ holdEventId: string, baseSha: string, headSha: string, lastDeployedSha: string }} expected
 */
function compareDecisionTuple(body, repoFullName, expected) {
  const parsed = parseCanonicalPrMemo(body, repoFullName);
  if (!parsed.ok) {
    // 不完全な下書きにも判定が残っていれば、修正を新規記入とは断定できない。
    const previous =
      parsed.reason === 'MISSING_MEMO_SECTION'
        ? stripVisibleMarkdownIgnoredRegions(body)
        : body;
    return mayContainReleaseDecision(previous) ? null : false;
  }
  const { memo } = parsed;
  if (
    memo.decision &&
    memo.decision !== '公開可能' &&
    !memo.decision.startsWith('公開保留') &&
    !isPlaceholderText(memo.decision)
  )
    return null;
  return (
    memo.decision === '公開可能' &&
    memo.holdEventId === expected.holdEventId &&
    memo.baseSha === expected.baseSha &&
    memo.headSha === expected.headSha &&
    memo.lastDeployedSha === expected.lastDeployedSha
  );
}

/**
 * GraphQL の UserContentEdit.diff（各リビジョンの全文スナップショット）を走査し、
 * 最終本文まで途切れず (公開可能, 最新 ClosedEvent.id, base, head, 前回配信 SHA) が成立した
 * 最初の明示的な判定時刻を確定する。
 * @param {{
 *   repoFullName: string,
 *   body: string,
 *   createdAt: string,
 *   lastEditedAt: string | null,
 *   mergedAt: string,
 *   author: string | null,
 *   editor: string | null,
 *   edits: readonly {
 *     createdAt: string | null,
 *     deletedAt: string | null,
 *     editor: string | null,
 *     diff: string | null,
 *   }[],
 *   editsTotalCount: number,
 *   owners: readonly string[],
 *   expectedTuple: { holdEventId: string, baseSha: string, headSha: string, lastDeployedSha: string },
 * }} input
 */
export function resolveExplicitDecisionTimestamp({
  repoFullName,
  body,
  createdAt,
  lastEditedAt,
  mergedAt,
  author,
  editor,
  edits,
  editsTotalCount,
  owners,
  expectedTuple,
}) {
  if (!isTrustedOwner(author, owners)) {
    return { ok: false, reason: 'UNTRUSTED_AUTHOR' };
  }
  if (editor !== null && !isTrustedOwner(editor, owners)) {
    return { ok: false, reason: 'UNTRUSTED_EDITOR' };
  }
  const createdMs = parseStrictIsoMs(createdAt);
  const mergedMs = parseStrictIsoMs(mergedAt);
  if (createdMs === null || mergedMs === null) {
    return { ok: false, reason: 'INVALID_PR_TIMESTAMPS' };
  }
  if (createdMs >= mergedMs) {
    return { ok: false, reason: 'CREATED_AT_OR_AFTER_MERGE' };
  }
  if (lastEditedAt !== null) {
    const editedMs = parseStrictIsoMs(lastEditedAt);
    if (editedMs === null || editedMs >= mergedMs) {
      return { ok: false, reason: 'EDITED_AT_OR_AFTER_MERGE' };
    }
    if (
      edits.length === 0 ||
      !Number.isInteger(editsTotalCount) ||
      editsTotalCount <= 0
    ) {
      return { ok: false, reason: 'UNPROVABLE_EDIT_HISTORY' };
    }
  }
  if (editsTotalCount !== edits.length) {
    return { ok: false, reason: 'UNPROVABLE_EDIT_HISTORY' };
  }
  for (const edit of edits) {
    if (!isTrustedOwner(edit.editor, owners)) {
      return { ok: false, reason: 'UNTRUSTED_EDIT_HISTORY' };
    }
    if (edit.deletedAt !== null) {
      return { ok: false, reason: 'EDIT_REVISION_DELETED' };
    }
    const editMs = parseStrictIsoMs(edit.createdAt);
    if (editMs === null || editMs >= mergedMs) {
      return { ok: false, reason: 'POST_MERGE_EDIT' };
    }
    if (typeof edit.diff !== 'string') {
      return { ok: false, reason: 'UNPROVABLE_EDIT_DIFF' };
    }
  }

  if ((edits[0]?.createdAt ?? null) !== lastEditedAt) {
    return { ok: false, reason: 'UNPROVABLE_EDIT_HISTORY' };
  }
  if (!compareDecisionTuple(body, repoFullName, expectedTuple)) {
    return { ok: false, reason: 'DECISION_TUPLE_MISMATCH' };
  }

  // 未編集の記録は作成時刻をそのまま使う。
  if (edits.length === 0) {
    return {
      ok: true,
      reason: 'UNEDITED_CREATED_AT',
      decisionEstablishedAt: createdAt,
      decisionEstablishedMs: createdMs,
    };
  }

  // GitHub GraphQL の userContentEdits は新しい順で返るため、古い順（スナップショット時系列）へ反転する。
  const chronological = [...edits].reverse();
  const lastSnap = chronological.at(-1);
  if (
    !lastSnap ||
    typeof lastSnap.diff !== 'string' ||
    !compareDecisionTuple(lastSnap.diff, repoFullName, expectedTuple)
  ) {
    return { ok: false, reason: 'EDIT_SNAPSHOT_MISMATCH' };
  }

  // 最終スナップショットから遡り、5 項目タプルが途切れず成立していた最初のスナップショットを特定する。
  let firstMatchingIndex = chronological.length - 1;
  while (firstMatchingIndex > 0) {
    const matches = compareDecisionTuple(
      /** @type {string} */ (chronological[firstMatchingIndex - 1].diff),
      repoFullName,
      expectedTuple,
    );
    if (matches === null)
      return { ok: false, reason: 'AMBIGUOUS_DECISION_HISTORY' };
    if (!matches) break;
    firstMatchingIndex -= 1;
  }

  if (firstMatchingIndex === 0) {
    // 初期本文から既に 5 項目タプルが成立していた場合、その後の表示名・理由・誤字訂正では時刻を進めない。
    return {
      ok: true,
      reason: 'INITIAL_BODY_ESTABLISHED',
      decisionEstablishedAt: createdAt,
      decisionEstablishedMs: createdMs,
    };
  }

  const establishingSnap = chronological[firstMatchingIndex];
  const establishedMs = parseStrictIsoMs(establishingSnap.createdAt);
  if (establishedMs === null || establishingSnap.createdAt === null) {
    return { ok: false, reason: 'INVALID_EDIT_TIMESTAMP' };
  }
  return {
    ok: true,
    reason: 'EXPLICIT_DECISION_UPDATE',
    decisionEstablishedAt: establishingSnap.createdAt,
    decisionEstablishedMs: establishedMs,
  };
}

/**
 * 参照された証跡（コメント・Actions run）が配信直前時点でも有効であることを検証する。
 * 参照コメントが消えていても別の古い記録へ戻らずフェイルクローズする。
 * @param {readonly Array<{ kind: 'comment', commentId: number, repo: string } | { kind: 'run', runId: number, repo: string }>} refs
 * @param {{
 *   commentsById: ReadonlyMap<number, {
 *     exists: boolean,
 *     author: string | null,
 *     editor: string | null,
 *     createdAt: string | null,
 *     lastEditedAt: string | null,
 *     edits: readonly { editor: string | null, deletedAt: string | null, createdAt: string | null }[],
 *     editsTotalCount: number,
 *     body: string | null, issue_url?: string, unavailable?: boolean,
 *   }>,
 *   prNumber: number, headSha: string,
 *   runsById: ReadonlyMap<number, { exists: boolean, status: string | null, conclusion: string | null, head_sha?: string, repository?: {full_name?:string}, path?: string, event?: string, unavailable?: boolean }>,
 *   owners: readonly string[],
 *   mergedMs: number,
 * }} ctx
 */
export function verifyReferencedEvidence(refs, ctx) {
  for (const ref of refs) {
    if (ref.kind === 'comment') {
      const comment = ctx.commentsById.get(ref.commentId);
      if (comment?.unavailable)
        return {
          ok: false,
          reason: 'EVIDENCE_COMMENT_UNAVAILABLE',
          detail: '参照コメントを取得できません',
        };
      if (comment?.exists !== true || typeof comment.body !== 'string') {
        return {
          ok: false,
          reason: 'EVIDENCE_COMMENT_MISSING',
          detail: `参照証跡コメント #issuecomment-${ref.commentId} が存在しません`,
        };
      }
      if (!isTrustedOwner(comment.author, ctx.owners)) {
        return {
          ok: false,
          reason: 'EVIDENCE_COMMENT_UNTRUSTED',
          detail: `参照証跡コメント #issuecomment-${ref.commentId} の作成者が許可オーナー外です`,
        };
      }
      if (
        comment.editor !== null &&
        !isTrustedOwner(comment.editor, ctx.owners)
      ) {
        return {
          ok: false,
          reason: 'EVIDENCE_COMMENT_EDITED_UNTRUSTED',
          detail: `参照証跡コメント #issuecomment-${ref.commentId} の編集者が許可オーナー外です`,
        };
      }
      if (
        comment.editsTotalCount !== comment.edits.length ||
        (comment.lastEditedAt !== null && comment.edits.length === 0)
      ) {
        return {
          ok: false,
          reason: 'EVIDENCE_COMMENT_HISTORY_INCOMPLETE',
          detail: `参照証跡コメント #issuecomment-${ref.commentId} の編集履歴が完全取得できません`,
        };
      }
      if (comment.lastEditedAt !== null) {
        const lastEdit = parseStrictIsoMs(comment.lastEditedAt);
        if (lastEdit === null || lastEdit >= ctx.mergedMs) {
          return {
            ok: false,
            reason: 'EVIDENCE_COMMENT_POST_MERGE_EDIT',
            detail: `参照証跡コメント #issuecomment-${ref.commentId} がマージ後に編集されています`,
          };
        }
      }
      for (const e of comment.edits) {
        if (!isTrustedOwner(e.editor, ctx.owners)) {
          return {
            ok: false,
            reason: 'EVIDENCE_COMMENT_EDITED_UNTRUSTED',
            detail: `参照証跡コメント #issuecomment-${ref.commentId} に許可外編集履歴があります`,
          };
        }
        if (e.deletedAt !== null) {
          return {
            ok: false,
            reason: 'EVIDENCE_COMMENT_REVISION_DELETED',
            detail: `参照証跡コメント #issuecomment-${ref.commentId} の編集履歴が削除されています`,
          };
        }
        const editMs = parseStrictIsoMs(e.createdAt);
        if (editMs === null || editMs >= ctx.mergedMs) {
          return {
            ok: false,
            reason: 'EVIDENCE_COMMENT_POST_MERGE_EDIT',
            detail: `参照証跡コメント #issuecomment-${ref.commentId} がマージ後に編集されています`,
          };
        }
      }
      if ((comment.edits[0]?.createdAt ?? null) !== comment.lastEditedAt) {
        return {
          ok: false,
          reason: 'EVIDENCE_COMMENT_HISTORY_INCOMPLETE',
          detail: `参照証跡コメント #issuecomment-${ref.commentId} の編集履歴が完全取得できません`,
        };
      }
      const createdMs = parseStrictIsoMs(comment.createdAt);
      if (createdMs === null || createdMs >= ctx.mergedMs) {
        return {
          ok: false,
          reason: 'EVIDENCE_COMMENT_POST_MERGE_CREATED',
          detail: `参照証跡コメント #issuecomment-${ref.commentId} がマージ後に作成されています`,
        };
      }
      const check = verifyEvidenceComment(comment, ctx);
      if (!check.ok) {
        return {
          ...check,
          detail:
            check.reason === 'EVIDENCE_COMMENT_EMPTY'
              ? `参照証跡コメント #issuecomment-${ref.commentId} に可視本文がありません`
              : `参照証跡コメント #issuecomment-${ref.commentId} の PR・head SHA・公開前必須結果・公開前判定を確認してください`,
        };
      }
      continue;
    }

    const run = ctx.runsById.get(ref.runId);
    if (run?.unavailable)
      return {
        ok: false,
        reason: 'EVIDENCE_RUN_UNAVAILABLE',
        detail: '参照 Actions run を取得できません',
      };
    if (run?.exists !== true) {
      return {
        ok: false,
        reason: 'EVIDENCE_RUN_MISSING',
        detail: `参照 Actions run #${ref.runId} が存在しません`,
      };
    }
    if (run.status !== 'completed' || run.conclusion !== 'success') {
      return {
        ok: false,
        reason: 'EVIDENCE_RUN_NOT_SUCCESS',
        detail: `参照 Actions run #${ref.runId} が成功していません (${run.status}/${run.conclusion})`,
      };
    }
    if (!matchesEvidenceRun(run, ref.repo, ctx.headSha)) {
      return {
        ok: false,
        reason: 'EVIDENCE_RUN_TARGET_MISMATCH',
        detail: '参照 Actions run の対象が一致しません',
      };
    }
  }
  return { ok: true, reason: 'OK', detail: '' };
}

/**
 * 判定後に別の配信が記録版から base までの範囲を進めた場合も許可する。
 * 案内で確認できない条件は null で返し、配信側では true のときだけ許可する。
 * @param {{
 *   recordedSha: string, liveSha: string, baseSha: string,
 *   liveDeployedAt: string | null, decisionEstablishedAt?: string,
 *   isAncestorFn: (ancestorSha: string, descendantSha: string) => boolean | null,
 * }} input
 */
export function matchesRecordedDeployment({
  recordedSha,
  liveSha,
  baseSha,
  liveDeployedAt,
  decisionEstablishedAt,
  isAncestorFn,
}) {
  if (recordedSha === liveSha) return true;
  const order = compareStrictIso(liveDeployedAt, decisionEstablishedAt);
  if (order === null) return null;
  if (order <= 0) return false;
  const forward = isAncestorFn(recordedSha, liveSha);
  return forward === true ? isAncestorFn(liveSha, baseSha) : forward;
}

/**
 * 通常 PR のマージ結果が自動本番配信条件をすべて満たすか検証する。
 * Squash・Merge commit の両方で実マージ第一親・PR head・tree 一致・累積差分を照合する。
 * 単独のオーナーコメントは正式な取消条件に含めない（注意喚起のみ）。
 * @param {{
 *   repoFullName: string,
 *   pr: {
 *     number: number,
 *     body: string,
 *     createdAt: string,
 *     lastEditedAt: string | null,
 *     mergedAt: string,
 *     mergedBy: string | null,
 *     mergeCommitSha: string,
 *     firstParentSha: string | null,
 *     baseSha: string,
 *     headSha: string,
 *     mergeTreeSha: string | null,
 *     headTreeSha: string | null,
 *     author: string | null,
 *     editor: string | null,
 *     edits: readonly { createdAt: string | null, deletedAt: string | null, editor: string | null, diff: string | null }[],
 *     editsTotalCount: number,
 *     requiredCheckPassed: boolean,
 *   },
 *   evidenceContext: {
 *     commentsById: ReadonlyMap<number, any>,
 *     runsById: ReadonlyMap<number, any>,
 *   },
 *   holdState: ReturnType<typeof evaluateHoldIssue>,
 *   expectedHoldEventId?: string | null,
 *   liveState: ReturnType<typeof deriveLiveDeploymentState>,
 *   isAncestorFn: (ancestorSha: string, descendantSha: string) => boolean | null,
 *   owners: readonly string[],
 * }} input
 */
export function evaluateNormalPrRelease({
  repoFullName,
  pr,
  evidenceContext,
  holdState,
  expectedHoldEventId = null,
  liveState,
  isAncestorFn,
  owners,
}) {
  if (holdState.blocksDeploy) {
    return {
      ok: false,
      reason: holdState.reason,
      intentionalSkip: holdState.kind === 'OPEN',
    };
  }
  if (
    expectedHoldEventId !== null &&
    holdState.holdEventId !== expectedHoldEventId
  ) {
    return { ok: false, reason: 'HOLD_EVENT_ID_DRIFT', intentionalSkip: false };
  }
  if (!liveState.ok || liveState.lastDeployed === null) {
    return {
      ok: false,
      reason: liveState.ok ? 'BASELINE_NOT_ESTABLISHED' : liveState.reason,
      intentionalSkip: false,
    };
  }
  if (liveState.unresolved.length > 0) {
    return {
      ok: false,
      reason: 'UNRESOLVED_IN_FLIGHT_DEPLOYMENT',
      intentionalSkip: false,
    };
  }

  if (
    !isSha40(pr.mergeCommitSha) ||
    !isSha40(pr.baseSha) ||
    !isSha40(pr.headSha) ||
    !isSha40(pr.firstParentSha)
  ) {
    return { ok: false, reason: 'INVALID_MERGE_SHAS', intentionalSkip: false };
  }

  // 実行順に依存せず、すでに稼働版へ取り込まれている古い候補を除外する。
  const superseded = isAncestorFn(
    pr.mergeCommitSha,
    liveState.lastDeployed.sha,
  );
  if (superseded === null) {
    return {
      ok: false,
      reason: 'GIT_HISTORY_UNAVAILABLE',
      intentionalSkip: false,
    };
  }
  if (superseded === true) {
    return { ok: false, reason: 'ALREADY_SUPERSEDED', intentionalSkip: true };
  }

  if (!isTrustedOwner(pr.mergedBy, owners)) {
    return { ok: false, reason: 'MERGED_BY_NOT_OWNER', intentionalSkip: false };
  }
  if (pr.requiredCheckPassed !== true) {
    return {
      ok: false,
      reason: 'REQUIRED_CI_CHECK_NOT_PASSED',
      intentionalSkip: false,
    };
  }

  // 実マージ結果の第一親と PR base の一致、および検証対象ツリーとマージ結果ツリーの一致を必須とする。
  if (pr.firstParentSha !== pr.baseSha) {
    return {
      ok: false,
      reason: 'MERGE_FIRST_PARENT_MISMATCH',
      intentionalSkip: false,
    };
  }
  if (
    !isSha40(pr.mergeTreeSha) ||
    !isSha40(pr.headTreeSha) ||
    pr.mergeTreeSha !== pr.headTreeSha
  ) {
    return { ok: false, reason: 'MERGE_TREE_MISMATCH', intentionalSkip: false };
  }

  const descendsFromLive = isAncestorFn(
    liveState.lastDeployed.sha,
    pr.mergeCommitSha,
  );
  if (descendsFromLive !== true) {
    return {
      ok: false,
      reason: 'NOT_DESCENDANT_OF_LAST_DEPLOYED',
      intentionalSkip: false,
    };
  }

  const parsedMemo = parseCanonicalPrMemo(pr.body, repoFullName, pr.number);
  if (!parsedMemo.ok) {
    return { ok: false, reason: parsedMemo.reason, intentionalSkip: false };
  }
  const { memo } = parsedMemo;
  const contentCheck = evaluateMemoForRelease(parsedMemo, {
    headSha: pr.headSha,
    baseSha: pr.baseSha,
    holdEventId: holdState.holdEventId,
  });
  if (!contentCheck.ok) {
    return {
      ok: false,
      reason: contentCheck.reason,
      intentionalSkip: contentCheck.reason === 'PR_DECISION_HOLD',
    };
  }

  const tsCheck = resolveExplicitDecisionTimestamp({
    repoFullName,
    body: pr.body,
    createdAt: pr.createdAt,
    lastEditedAt: pr.lastEditedAt,
    mergedAt: pr.mergedAt,
    author: pr.author,
    editor: pr.editor,
    edits: pr.edits,
    editsTotalCount: pr.editsTotalCount,
    owners,
    expectedTuple: {
      holdEventId: /** @type {string} */ (holdState.holdEventId),
      baseSha: pr.baseSha,
      headSha: pr.headSha,
      lastDeployedSha: memo.lastDeployedSha,
    },
  });
  if (!tsCheck.ok) {
    return { ok: false, reason: tsCheck.reason, intentionalSkip: false };
  }

  const mergedMs = /** @type {number} */ (parseStrictIsoMs(pr.mergedAt));
  const holdReleasedMs = /** @type {number} */ (holdState.holdReleasedMs);

  // 最新の保留解除境界（境界同時刻は前後不明のため拒否）。
  if (mergedMs <= holdReleasedMs) {
    return {
      ok: false,
      reason: 'MERGED_BEFORE_HOLD_RELEASE',
      intentionalSkip: true,
    };
  }
  if (tsCheck.decisionEstablishedMs <= holdReleasedMs) {
    return {
      ok: false,
      reason: 'DECISION_BEFORE_HOLD_RELEASE',
      intentionalSkip: false,
    };
  }

  // 切り戻し境界（保留解除境界とは独立して旧候補 D の再配信を遮断する）。
  if (liveState.lastRollback !== null) {
    const rb = liveState.lastRollback;
    if (!isSha40(rb.rollbackFromSha)) {
      return {
        ok: false,
        reason: 'GIT_HISTORY_UNAVAILABLE',
        intentionalSkip: false,
      };
    }
    const isRolledBack = isAncestorFn(
      pr.mergeCommitSha,
      /** @type {string} */ (rb.rollbackFromSha),
    );
    if (isRolledBack === null) {
      return {
        ok: false,
        reason: 'GIT_HISTORY_UNAVAILABLE',
        intentionalSkip: false,
      };
    }
    if (
      isRolledBack === true ||
      (compareStrictIso(pr.mergedAt, rb.cfDeployedAt) ?? 0) <= 0
    ) {
      return {
        ok: false,
        reason: 'ROLLED_BACK_CANDIDATE',
        intentionalSkip: true,
      };
    }
  }

  const evCheck = verifyReferencedEvidence(memo.evidenceRefs, {
    headSha: pr.headSha,
    prNumber: pr.number,
    commentsById: evidenceContext.commentsById,
    runsById: evidenceContext.runsById,
    owners,
    mergedMs,
  });
  if (!evCheck.ok) {
    return { ok: false, reason: evCheck.reason, intentionalSkip: false };
  }

  if (
    matchesRecordedDeployment({
      recordedSha: memo.lastDeployedSha,
      liveSha: liveState.lastDeployed.sha,
      baseSha: pr.baseSha,
      liveDeployedAt: liveState.lastDeployed.cfDeployedAt,
      decisionEstablishedAt: tsCheck.decisionEstablishedAt,
      isAncestorFn,
    }) !== true
  ) {
    return {
      ok: false,
      reason: 'STALE_LAST_DEPLOYED_SHA',
      intentionalSkip: false,
    };
  }

  return {
    ok: true,
    reason: 'ELIGIBLE',
    intentionalSkip: false,
    decisionEstablishedAt: tsCheck.decisionEstablishedAt,
    decisionEstablishedMs: tsCheck.decisionEstablishedMs,
    memo,
  };
}

/**
 * push と定期補完で完全に同一の候補選定ロジックを使い、未配信範囲の最上位適格コミットを選ぶ。
 * Dependabot 自動配信は、対象コミットから lastDeployedSha までの全件が
 * 保留解除後・切り戻し後にマージされた自動マージ対象 Dependabot PR のみで構成される場合に限定する。
 * @param {{
 *   repoFullName: string,
 *   commitsNewestFirst: readonly string[],
 *   commitMap: ReadonlyMap<string, {
 *     kind: 'normal-pr' | 'dependabot-pr' | 'other',
 *     normalPr?: Parameters<typeof evaluateNormalPrRelease>[0]['pr'],
 *     evidenceContext?: Parameters<typeof evaluateNormalPrRelease>[0]['evidenceContext'],
 *     dependabot?: {
 *       prNumber: number,
 *       mergedAt: string,
 *       firstParentSha: string | null,
 *       baseSha: string,
 *       headSha: string,
 *       mergeTreeSha: string | null,
 *       headTreeSha: string | null,
 *       requiredCheckPassed: boolean,
 *       policyEligible: boolean,
 *       policyReasonCode: string,
 *     },
 *   }>,
 *   holdState: ReturnType<typeof evaluateHoldIssue>,
 *   expectedHoldEventId?: string | null,
 *   liveState: ReturnType<typeof deriveLiveDeploymentState>,
 *   isAncestorFn: (ancestorSha: string, descendantSha: string) => boolean | null,
 *   owners: readonly string[],
 * }} input
 */
export function selectHighestEligibleCommit({
  repoFullName,
  commitsNewestFirst,
  commitMap,
  holdState,
  expectedHoldEventId = null,
  liveState,
  isAncestorFn,
  owners,
}) {
  if (holdState.blocksDeploy) {
    return {
      eligible: false,
      reason: holdState.reason,
      intentionalSkip: holdState.kind === 'OPEN',
      targetSha: null,
      kind: null,
      prNumber: null,
      evaluations: [],
    };
  }
  if (!liveState.ok || liveState.lastDeployed === null) {
    return {
      eligible: false,
      reason: liveState.ok ? 'BASELINE_NOT_ESTABLISHED' : liveState.reason,
      intentionalSkip: false,
      targetSha: null,
      kind: null,
      prNumber: null,
      evaluations: [],
    };
  }
  if (liveState.unresolved.length > 0) {
    return {
      eligible: false,
      reason: 'UNRESOLVED_IN_FLIGHT_DEPLOYMENT',
      intentionalSkip: false,
      targetSha: null,
      kind: null,
      prNumber: null,
      evaluations: [],
    };
  }
  if (commitsNewestFirst.length === 0) {
    return {
      eligible: false,
      reason: 'NO_UNDEPLOYED_COMMITS',
      intentionalSkip: true,
      targetSha: null,
      kind: null,
      prNumber: null,
      evaluations: [],
    };
  }

  const liveSha = liveState.lastDeployed.sha;
  /** @param {string} sha */
  const isPureDependabotPrefixFrom = (sha) => {
    const idx = commitsNewestFirst.indexOf(sha);
    if (idx === -1) {
      return {
        ok: false,
        reason: 'COMMIT_NOT_IN_RANGE',
        intentionalSkip: true,
      };
    }
    const holdReleasedMs = /** @type {number} */ (holdState.holdReleasedMs);
    for (let i = idx; i < commitsNewestFirst.length; i += 1) {
      const cSha = commitsNewestFirst[i];
      const entry = commitMap.get(cSha);
      if (entry?.kind !== 'dependabot-pr' || !entry.dependabot) {
        return {
          ok: false,
          reason: 'UNVERIFIED_NON_DEPENDABOT_IN_RANGE',
          intentionalSkip: true,
        };
      }
      const dep = entry.dependabot;
      const mergedMs = parseStrictIsoMs(dep.mergedAt);
      if (mergedMs === null || mergedMs <= holdReleasedMs) {
        return {
          ok: false,
          reason: 'DEPENDABOT_MERGED_BEFORE_HOLD_RELEASE',
          intentionalSkip: true,
        };
      }
      if (liveState.lastRollback !== null) {
        const rb = liveState.lastRollback;
        if (!isSha40(rb.rollbackFromSha)) {
          return {
            ok: false,
            reason: 'GIT_HISTORY_UNAVAILABLE',
            intentionalSkip: false,
          };
        }
        const isRolledBack = isAncestorFn(
          cSha,
          /** @type {string} */ (rb.rollbackFromSha),
        );
        if (isRolledBack === null) {
          return {
            ok: false,
            reason: 'GIT_HISTORY_UNAVAILABLE',
            intentionalSkip: false,
          };
        }
        if (
          isRolledBack === true ||
          (compareStrictIso(dep.mergedAt, rb.cfDeployedAt) ?? 0) <= 0
        ) {
          return {
            ok: false,
            reason: 'DEPENDABOT_ROLLED_BACK_RANGE',
            intentionalSkip: true,
          };
        }
      }
      if (dep.policyEligible !== true) {
        return {
          ok: false,
          reason: dep.policyReasonCode || 'DEPENDABOT_POLICY_REJECTED',
          intentionalSkip: true,
        };
      }
      if (dep.requiredCheckPassed !== true) {
        return {
          ok: false,
          reason: 'REQUIRED_CI_CHECK_NOT_PASSED',
          intentionalSkip: false,
        };
      }
      if (
        !isSha40(dep.firstParentSha) ||
        !isSha40(dep.baseSha) ||
        dep.firstParentSha !== dep.baseSha
      ) {
        return {
          ok: false,
          reason: 'MERGE_FIRST_PARENT_MISMATCH',
          intentionalSkip: false,
        };
      }
      // 稼働版が第二親側にしかない場合も rev-list --first-parent はコミット列を返す。
      if (dep.firstParentSha !== (commitsNewestFirst[i + 1] ?? liveSha)) {
        return {
          ok: false,
          reason: 'DEPENDABOT_RANGE_DISCONTINUITY',
          intentionalSkip: false,
        };
      }
      if (
        !isSha40(dep.mergeTreeSha) ||
        !isSha40(dep.headTreeSha) ||
        dep.mergeTreeSha !== dep.headTreeSha
      ) {
        return {
          ok: false,
          reason: 'MERGE_TREE_MISMATCH',
          intentionalSkip: false,
        };
      }
    }
    return {
      ok: true,
      reason: 'ELIGIBLE_DEPENDABOT_ONLY_PREFIX',
      intentionalSkip: false,
    };
  };

  /** @type {Array<{ sha: string, kind: string, prNumber: number | null, eligible: boolean, reason: string, intentionalSkip: boolean }>} */
  const evaluations = [];
  for (const sha of commitsNewestFirst) {
    const entry = commitMap.get(sha);
    if (!entry) {
      evaluations.push({
        sha,
        kind: 'unknown',
        prNumber: null,
        eligible: false,
        reason: 'COMMIT_CONTEXT_MISSING',
        intentionalSkip: false,
      });
      continue;
    }
    if (entry.kind === 'normal-pr' && entry.normalPr && entry.evidenceContext) {
      const res = evaluateNormalPrRelease({
        repoFullName,
        pr: entry.normalPr,
        evidenceContext: entry.evidenceContext,
        holdState,
        expectedHoldEventId,
        liveState,
        isAncestorFn,
        owners,
      });
      evaluations.push({
        sha,
        kind: 'normal-pr',
        prNumber: entry.normalPr.number,
        eligible: res.ok,
        reason: res.reason,
        intentionalSkip: res.intentionalSkip,
      });
      if (res.ok) {
        return {
          eligible: true,
          reason: res.reason,
          intentionalSkip: false,
          targetSha: sha,
          kind: 'normal-pr',
          prNumber: entry.normalPr.number,
          decisionEstablishedAt: res.decisionEstablishedAt,
          evaluations,
        };
      }
      continue;
    }
    if (entry.kind === 'dependabot-pr' && entry.dependabot) {
      const prefixCheck = isPureDependabotPrefixFrom(sha);
      evaluations.push({
        sha,
        kind: 'dependabot-pr',
        prNumber: entry.dependabot.prNumber,
        eligible: prefixCheck.ok,
        reason: prefixCheck.reason,
        intentionalSkip: prefixCheck.intentionalSkip,
      });
      if (prefixCheck.ok) {
        return {
          eligible: true,
          reason: prefixCheck.reason,
          intentionalSkip: false,
          targetSha: sha,
          kind: 'dependabot-pr',
          prNumber: entry.dependabot.prNumber,
          evaluations,
        };
      }
      continue;
    }
    evaluations.push({
      sha,
      kind: entry.kind,
      prNumber: null,
      eligible: false,
      reason: 'NOT_A_RELEASABLE_PR_COMMIT',
      intentionalSkip: false,
    });
  }

  const headEval = evaluations[0];
  return {
    eligible: false,
    reason: headEval?.reason ?? 'NO_ELIGIBLE_CANDIDATE',
    intentionalSkip: headEval?.intentionalSkip ?? false,
    targetSha: null,
    kind: null,
    prNumber: headEval?.prNumber ?? null,
    evaluations,
  };
}

/**
 * 配信失敗・部分成功からの一意復旧判定。
 * 要求 ID 完全一致（重複キー・前方一致不可）・対象版と 100% 配信割合一致・要求時刻以降・一意一致（1 件のみ）を必須とする。
 * build-info.json と時刻だけで任意の Deployment を選ばない。
 * 配信開始前の中断（phase=pre-fence のみ＋実行元終了＋Cloudflare 一致 0 件）は監査付きで解消可能。
 * @param {{
 *   deployment: {
 *     databaseId: number,
 *     deployMode: 'forward' | 'early-deploy' | 'catch-up' | 'rollback',
 *     deployRequestId: string,
 *     targetSha: string,
 *     rollbackToVersionId?: string | null,
 *     claimedAt: string,
 *   },
 *   statusHistory: readonly { state: string, description: string | null }[],
 *   statusHistoryFetchError?: boolean,
 *   sourceRunStatus: string | null,
 *   cfDeployments: readonly {
 *     id: string,
 *     createdOn: string | null,
 *     message: string | null,
 *     versions: readonly { versionId: string | null, percentage: number | null }[] | null,
 *   }[],
 *   cfVersions: readonly { id: string, tag: string | null }[],
 *   cfApiError?: boolean,
 * }} input
 */
export function evaluateCloudflareRecovery({
  deployment,
  statusHistory,
  statusHistoryFetchError = false,
  sourceRunStatus,
  cfDeployments,
  cfVersions,
  cfApiError = false,
}) {
  if (cfApiError === true) {
    return {
      action: 'INDETERMINATE',
      shouldReDeploy: false,
      reason: 'CF_API_ERROR',
      manualVerificationRequired: true,
    };
  }
  const claimedMs = parseStrictIsoMs(deployment.claimedAt);
  if (
    claimedMs === null ||
    typeof deployment.deployRequestId !== 'string' ||
    deployment.deployRequestId.trim().length === 0 ||
    !isSha40(deployment.targetSha)
  ) {
    return {
      action: 'INDETERMINATE',
      shouldReDeploy: false,
      reason: 'INVALID_DEPLOYMENT_RECORD',
      manualVerificationRequired: true,
    };
  }

  const versionMap = new Map(cfVersions.map((v) => [v.id, v]));
  const matches = [];

  for (const cfDep of cfDeployments) {
    const parsedMsg = parseStructuredKeyValues(cfDep.message);
    if (!parsedMsg.ok) continue;
    if (parsedMsg.fields.deployRequestId !== deployment.deployRequestId) {
      continue;
    }

    const createdMs = parseStrictIsoMs(cfDep.createdOn);
    if (
      createdMs === null ||
      compareStrictIso(cfDep.createdOn, deployment.claimedAt) < 0
    )
      continue;

    if (
      !Array.isArray(cfDep.versions) ||
      cfDep.versions.length !== 1 ||
      cfDep.versions[0].percentage !== 100 ||
      typeof cfDep.versions[0].versionId !== 'string' ||
      cfDep.versions[0].versionId.trim().length === 0
    ) {
      continue;
    }
    const deployedVersionId = cfDep.versions[0].versionId.trim();

    if (deployment.deployMode === 'rollback') {
      if (
        parsedMsg.fields.mode === 'rollback' &&
        parsedMsg.fields.targetSha === deployment.targetSha &&
        typeof deployment.rollbackToVersionId === 'string' &&
        deployedVersionId === deployment.rollbackToVersionId
      ) {
        matches.push({
          cfDeploymentId: cfDep.id,
          cfVersionId: deployedVersionId,
          cfDeployedAt: /** @type {string} */ (cfDep.createdOn),
        });
      }
      continue;
    }

    const ver = versionMap.get(deployedVersionId);
    if (
      parsedMsg.fields.targetSha === deployment.targetSha &&
      ver !== undefined &&
      ver.tag === deployment.deployRequestId
    ) {
      matches.push({
        cfDeploymentId: cfDep.id,
        cfVersionId: deployedVersionId,
        cfDeployedAt: /** @type {string} */ (cfDep.createdOn),
      });
    }
  }

  if (matches.length === 1) {
    return {
      action: 'BACKFILL_SUCCESS',
      shouldReDeploy: false,
      reason: 'UNIQUE_CF_MATCH',
      manualVerificationRequired: false,
      cfDeploymentId: matches[0].cfDeploymentId,
      cfVersionId: matches[0].cfVersionId,
      cfDeployedAt: matches[0].cfDeployedAt,
    };
  }

  if (matches.length > 1) {
    return {
      action: 'CONFLICT_MULTIPLE_MATCHES',
      shouldReDeploy: false,
      reason: 'MULTIPLE_CF_MATCHES',
      manualVerificationRequired: true,
    };
  }

  // 一致 0 件の場合のみ GitHub 側のステータス履歴で配信前中断を判定する。
  // 一過性のステータス取得失敗が Cloudflare 実配信済みや複数一致競合を隠さないよう、CF 照合の後に検査する。
  if (statusHistoryFetchError === true || !Array.isArray(statusHistory)) {
    return {
      action: 'INDETERMINATE',
      shouldReDeploy: false,
      reason: 'STATUS_HISTORY_FETCH_ERROR',
      manualVerificationRequired: true,
    };
  }

  // 一致 0 件の場合: ステータス履歴が完全取得できており、実行元が終了し、
  // Cloudflare 呼び出し開始（phase=cf-dispatch-started / in_progress）に一度も到達していない
  // （Deployment 作成直後の空履歴または queued+phase=pre-fence のみ）場合に限り未配信として解消できる。
  const reachedDispatch = statusHistory.some((st) => {
    const normalizedState = st.state.toLowerCase();
    if (normalizedState === 'in_progress') return true;
    const parsed = parseStructuredKeyValues(st.description ?? '');
    return parsed.ok && parsed.fields.phase === PHASE_CF_DISPATCH_STARTED;
  });

  const onlyPreFenceOrVerifiedEmpty =
    statusHistory.length === 0 ||
    statusHistory.every((st) => {
      const normalizedState = st.state.toLowerCase();
      if (normalizedState !== 'queued') return false;
      const parsed = parseStructuredKeyValues(st.description ?? '');
      return parsed.ok && parsed.fields.phase === PHASE_PRE_FENCE;
    });

  if (
    !reachedDispatch &&
    onlyPreFenceOrVerifiedEmpty &&
    sourceRunStatus === 'completed'
  ) {
    return {
      action: 'CLEAR_NOT_STARTED_PRE_DISPATCH',
      shouldReDeploy: false,
      reason: 'PROVEN_NOT_STARTED_BEFORE_CF_DISPATCH',
      manualVerificationRequired: false,
    };
  }

  return {
    action: 'INDETERMINATE',
    shouldReDeploy: false,
    reason: reachedDispatch
      ? 'DISPATCH_STARTED_OUTCOME_UNKNOWN'
      : 'SOURCE_RUN_NOT_COMPLETED_OR_UNPROVEN',
    manualVerificationRequired: true,
  };
}

/**
 * 信頼済み wrangler.jsonc が静的アセット専用構成（Worker スクリプトなし・期待 Worker 名・./dist）であることを検証する。
 * @param {unknown} config
 * @param {string} [expectedWorkerName]
 */
export function validateStaticAssetsWranglerConfig(
  config,
  expectedWorkerName = EXPECTED_WORKER_NAME,
) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { ok: false, reason: 'INVALID_WRANGLER_CONFIG' };
  }
  const c = /** @type {Record<string, any>} */ (config);
  if (c.name !== expectedWorkerName) {
    return { ok: false, reason: 'WORKER_NAME_MISMATCH' };
  }
  if (c.main !== undefined) {
    return { ok: false, reason: 'UNEXPECTED_WORKER_SCRIPT' };
  }
  if (c.assets?.directory !== './dist') {
    return { ok: false, reason: 'ASSETS_DIRECTORY_MISMATCH' };
  }
  return { ok: true, reason: 'OK' };
}

/**
 * verify-and-build の出力と deploy 側マニフェストの整合を検証する。
 * @param {{
 *   expectedManifestSha256: string,
 *   actualManifestSha256: string,
 *   expectedTargetSha: string,
 *   manifestTargetSha: string,
 *   expectedDeployMode: string,
 *   manifestDeployMode: string,
 *   expectedDeployRequestId: string,
 *   manifestDeployRequestId: string,
 * }} input
 */
export function verifyArtifactManifestBinding(input) {
  if (
    !isSha40(input.expectedTargetSha) ||
    input.expectedTargetSha !== input.manifestTargetSha
  ) {
    return { ok: false, reason: 'ARTIFACT_TARGET_SHA_MISMATCH' };
  }
  if (
    !/^[0-9a-f]{64}$/.test(input.expectedManifestSha256) ||
    input.expectedManifestSha256 !== input.actualManifestSha256
  ) {
    return { ok: false, reason: 'ARTIFACT_SHA256_MISMATCH' };
  }
  if (input.expectedDeployMode !== input.manifestDeployMode) {
    return { ok: false, reason: 'ARTIFACT_DEPLOY_MODE_MISMATCH' };
  }
  if (
    input.expectedDeployRequestId.trim().length === 0 ||
    input.expectedDeployRequestId !== input.manifestDeployRequestId
  ) {
    return { ok: false, reason: 'ARTIFACT_REQUEST_ID_MISMATCH' };
  }
  return { ok: true, reason: 'OK' };
}

/**
 * Cloudflare REST API の一覧応答を検証する。想定外構造を空配列へフォールバックせず失敗させる。
 * @param {unknown} json
 * @param {'deployments' | 'items'} fieldName
 * @returns {any[]}
 */
export function parseCloudflareApiList(json, fieldName) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error(
      `Cloudflare API 応答がオブジェクトではありません (${fieldName})`,
    );
  }
  const obj = /** @type {Record<string, any>} */ (json);
  if (obj.success !== true) {
    throw new Error(
      `Cloudflare API が success=false を返しました (${fieldName})`,
    );
  }
  if (Array.isArray(obj.result)) {
    return obj.result;
  }
  if (
    obj.result &&
    typeof obj.result === 'object' &&
    !Array.isArray(obj.result) &&
    Array.isArray(obj.result[fieldName])
  ) {
    return obj.result[fieldName];
  }
  throw new Error(
    `Cloudflare API 応答の result.${fieldName} が配列ではありません`,
  );
}

/**
 * @typedef {{
 *   page: number | null,
 *   perPage: number | null,
 *   count?: number | null,
 *   totalPages: number | null,
 *   totalCount: number | null,
 *   cursor: string | null,
 * }} CloudflareResultInfo
 */

/**
 * @param {unknown} rawValue
 * @param {string} propName
 * @param {number} minValue
 * @param {string} fieldName
 * @returns {number | null}
 */
function parseOptionalCloudflarePagingInt(
  rawValue,
  propName,
  minValue,
  fieldName,
) {
  if (rawValue === undefined) return null;
  if (
    typeof rawValue !== 'number' ||
    !Number.isInteger(rawValue) ||
    rawValue < minValue
  ) {
    throw new Error(
      `Cloudflare API result_info.${propName} が不正です (${fieldName})`,
    );
  }
  return rawValue;
}

/**
 * Cloudflare REST API のページ付き一覧応答を検証する。
 * `items` は `parseCloudflareApiList` と同一の基準で検証し、任意の `result_info` が存在する場合は
 * 型・範囲（負数・非整数・非オブジェクト）を厳格に検証して正規化する。
 * @param {unknown} responseJson
 * @param {'deployments' | 'items'} fieldName
 * @returns {{ items: any[], resultInfo: CloudflareResultInfo | null }}
 */
export function parseCloudflareApiPage(responseJson, fieldName) {
  const items = parseCloudflareApiList(responseJson, fieldName);
  const obj = /** @type {Record<string, any>} */ (responseJson);

  if (obj.result_info === undefined) {
    return { items, resultInfo: null };
  }
  if (
    obj.result_info === null ||
    typeof obj.result_info !== 'object' ||
    Array.isArray(obj.result_info)
  ) {
    throw new Error(
      `Cloudflare API 応答の result_info がオブジェクトではありません (${fieldName})`,
    );
  }

  const rawInfo = /** @type {Record<string, unknown>} */ (obj.result_info);
  const page = parseOptionalCloudflarePagingInt(
    rawInfo.page,
    'page',
    1,
    fieldName,
  );
  const perPage = parseOptionalCloudflarePagingInt(
    rawInfo.per_page,
    'per_page',
    1,
    fieldName,
  );
  const count = parseOptionalCloudflarePagingInt(
    rawInfo.count,
    'count',
    0,
    fieldName,
  );
  if (count !== null && items.length !== count) {
    throw new Error(
      `Cloudflare API 応答の result_info.count (${count}) と配列件数 (${items.length}) が一致しません (${fieldName})`,
    );
  }
  const totalPages = parseOptionalCloudflarePagingInt(
    rawInfo.total_pages,
    'total_pages',
    0,
    fieldName,
  );
  const totalCount = parseOptionalCloudflarePagingInt(
    rawInfo.total_count,
    'total_count',
    0,
    fieldName,
  );

  /** @type {string | null} */
  let cursor = null;
  if (rawInfo.cursor !== undefined && rawInfo.cursor !== null) {
    if (typeof rawInfo.cursor !== 'string') {
      throw new Error(
        `Cloudflare API result_info.cursor が文字列ではありません (${fieldName})`,
      );
    }
    const trimmedCursor = rawInfo.cursor.trim();
    cursor = trimmedCursor.length > 0 ? trimmedCursor : null;
  }

  return {
    items,
    resultInfo: {
      page,
      perPage,
      count,
      totalPages,
      totalCount,
      cursor,
    },
  };
}

/**
 * @param {number | null} a
 * @param {number | null} b
 * @returns {number | null}
 */
function maxNonNull(a, b) {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

/**
 * Cloudflare REST API のページネーション継続・終了・不完全終了を純粋関数で判定する。
 * `fetchedCount` は累計の一意な ID 数、`pageItemCount` は重複を除く前の現在ページの件数。
 * `usedCursor` が `true` の場合はカーソル遷移時の既定 `page: 1` 応答をページ不一致とみなさない。
 * ページ間状態（`hadResultInfo`・`expectedTotalPages`・`expectedTotalCount`）が渡された場合は、
 * 途中ページでの `result_info` 消失（`RESULT_INFO_DROPPED`）や総ページ数・総件数の縮小（`TOTAL_PAGES_SHRANK` / `TOTAL_COUNT_SHRANK`）を検出し、
 * 上限到達（`MAX_PAGES_EXCEEDED`）・ページ数不足（`TOTAL_PAGES_MISMATCH`）・件数不足（`TOTAL_COUNT_MISMATCH`）・ページ不一致（`PAGE_NUMBER_MISMATCH`）時は
 * 静かに打ち切らず `incompleteReason` を返す。
 * @param {{
 *   resultInfo: CloudflareResultInfo | null | undefined,
 *   pageItemCount?: number,
 *   currentPage: number,
 *   fetchedCount: number,
 *   maxPages: number,
 *   usedCursor?: boolean,
 *   hadResultInfo?: boolean,
 *   expectedTotalPages?: number | null,
 *   expectedTotalCount?: number | null,
 * }} input
 * @returns {{
 *   hasMore: boolean,
 *   nextPage?: number,
 *   nextCursor?: string,
 *   incompleteReason?: string,
 * }}
 */
export function decideNextCloudflarePage({
  resultInfo,
  pageItemCount,
  currentPage,
  fetchedCount,
  maxPages,
  usedCursor = false,
  hadResultInfo = false,
  expectedTotalPages = null,
  expectedTotalCount = null,
}) {
  if (
    !Number.isInteger(currentPage) ||
    currentPage < 1 ||
    !Number.isInteger(fetchedCount) ||
    fetchedCount < 0 ||
    !Number.isInteger(maxPages) ||
    maxPages < 1 ||
    (expectedTotalPages !== null &&
      (!Number.isInteger(expectedTotalPages) || expectedTotalPages < 0)) ||
    (expectedTotalCount !== null &&
      (!Number.isInteger(expectedTotalCount) || expectedTotalCount < 0))
  ) {
    return { hasMore: false, incompleteReason: 'INVALID_PAGINATION_INPUT' };
  }

  if (resultInfo == null) {
    if (
      hadResultInfo === true ||
      (expectedTotalPages !== null && currentPage < expectedTotalPages) ||
      (expectedTotalCount !== null && fetchedCount < expectedTotalCount)
    ) {
      return { hasMore: false, incompleteReason: 'RESULT_INFO_DROPPED' };
    }
    resultInfo = {
      page: null,
      perPage: null,
      totalPages: null,
      totalCount: null,
      cursor: null,
    };
  }

  if (
    expectedTotalPages !== null &&
    resultInfo.totalPages !== null &&
    resultInfo.totalPages < expectedTotalPages
  ) {
    return { hasMore: false, incompleteReason: 'TOTAL_PAGES_SHRANK' };
  }
  if (
    expectedTotalCount !== null &&
    resultInfo.totalCount !== null &&
    resultInfo.totalCount < expectedTotalCount
  ) {
    return { hasMore: false, incompleteReason: 'TOTAL_COUNT_SHRANK' };
  }

  const targetTotalPages = maxNonNull(
    expectedTotalPages,
    resultInfo.totalPages,
  );
  const targetTotalCount = maxNonNull(
    expectedTotalCount,
    resultInfo.totalCount,
  );

  if (typeof resultInfo.cursor === 'string' && resultInfo.cursor.length > 0) {
    if (currentPage >= maxPages) {
      return { hasMore: false, incompleteReason: 'MAX_PAGES_EXCEEDED' };
    }
    return {
      hasMore: true,
      nextPage: currentPage + 1,
      nextCursor: resultInfo.cursor,
    };
  }

  if (
    targetTotalCount === 0 &&
    fetchedCount === 0 &&
    (targetTotalPages === null || currentPage >= targetTotalPages)
  ) {
    return { hasMore: false };
  }

  if (usedCursor === true) {
    if (targetTotalPages !== null && currentPage < targetTotalPages) {
      return { hasMore: false, incompleteReason: 'TOTAL_PAGES_MISMATCH' };
    }
    if (targetTotalCount !== null && fetchedCount !== targetTotalCount) {
      return { hasMore: false, incompleteReason: 'TOTAL_COUNT_MISMATCH' };
    }
    return { hasMore: false };
  }

  if (resultInfo.page !== null && resultInfo.page !== currentPage) {
    return { hasMore: false, incompleteReason: 'PAGE_NUMBER_MISMATCH' };
  }

  if (targetTotalPages !== null) {
    if (currentPage < targetTotalPages) {
      if (currentPage >= maxPages) {
        return { hasMore: false, incompleteReason: 'MAX_PAGES_EXCEEDED' };
      }
      return { hasMore: true, nextPage: currentPage + 1 };
    }
    if (targetTotalCount !== null && fetchedCount !== targetTotalCount) {
      return { hasMore: false, incompleteReason: 'TOTAL_COUNT_MISMATCH' };
    }
    return { hasMore: false };
  }

  if (targetTotalCount !== null) {
    if (fetchedCount === targetTotalCount) return { hasMore: false };
    if (fetchedCount === 0 || fetchedCount > targetTotalCount) {
      return { hasMore: false, incompleteReason: 'TOTAL_COUNT_MISMATCH' };
    }
  } else {
    // Deployments と Versions は既定で 10 件。総数がなければ満杯の次のページまで確かめる。
    if (
      pageItemCount === undefined ||
      !Number.isInteger(pageItemCount) ||
      pageItemCount < 0
    ) {
      return { hasMore: false, incompleteReason: 'INVALID_PAGINATION_INPUT' };
    }
    if (pageItemCount < (resultInfo.perPage ?? 10)) return { hasMore: false };
  }

  if (currentPage >= maxPages) {
    return { hasMore: false, incompleteReason: 'MAX_PAGES_EXCEEDED' };
  }
  return { hasMore: true, nextPage: currentPage + 1 };
}

/**
 * 切り戻し先の `(targetSha, rollbackVersionId)` が既知の成功履歴と Cloudflare Versions の双方に一致することを検証する。
 * @param {{
 *   liveState: ReturnType<typeof deriveLiveDeploymentState>,
 *   targetSha: string,
 *   rollbackVersionId: string,
 *   cfVersions: readonly { id: string, tag?: string | null }[],
 * }} input
 */
export function validateRollbackTarget({
  liveState,
  targetSha,
  rollbackVersionId,
  cfVersions,
}) {
  if (!liveState.ok || liveState.lastDeployed === null) {
    return { ok: false, reason: 'LIVE_STATE_UNAVAILABLE' };
  }
  const normalizedVersionId =
    typeof rollbackVersionId === 'string' ? rollbackVersionId.trim() : '';
  if (!isSha40(targetSha) || normalizedVersionId.length === 0) {
    return { ok: false, reason: 'INVALID_ROLLBACK_INPUT' };
  }
  const history = Array.isArray(liveState.succeeded) ? liveState.succeeded : [];
  const matchedHistory = history.find(
    (entry) =>
      entry.sha === targetSha && entry.cfVersionId === normalizedVersionId,
  );
  if (!matchedHistory) {
    return { ok: false, reason: 'ROLLBACK_TARGET_PAIR_NOT_IN_HISTORY' };
  }
  const matchedCloudflareVersion = cfVersions.some(
    (v) => v && v.id === normalizedVersionId,
  );
  if (!matchedCloudflareVersion) {
    return { ok: false, reason: 'ROLLBACK_VERSION_NOT_FOUND_ON_CLOUDFLARE' };
  }
  return { ok: true, reason: 'OK', matchedHistory };
}

/**
 * 手動 reconcile での未配信解消（failure 記録）が許可されるかを厳格に判定する。
 * 複数一致（CONFLICT_MULTIPLE_MATCHES）や API 異常・対象 ID 未指定の一括消去は拒否する。
 * @param {{
 *   deploymentId: number,
 *   recoveryAction: string,
 *   confirmNotDeployed: boolean,
 *   targetDeploymentId: number | null,
 *   reason: string,
 *   cfApiError: boolean,
 * }} input
 */
export function evaluateManualReconcileOverride({
  deploymentId,
  recoveryAction,
  confirmNotDeployed,
  targetDeploymentId,
  reason,
  cfApiError,
}) {
  if (!confirmNotDeployed) {
    return { allowed: false, reason: 'CONFIRM_NOT_SET' };
  }
  if (cfApiError) {
    return { allowed: false, reason: 'CF_API_ERROR' };
  }
  if (typeof reason !== 'string' || reason.trim().length === 0) {
    return { allowed: false, reason: 'OVERRIDE_REASON_REQUIRED' };
  }
  if (
    !Number.isInteger(targetDeploymentId) ||
    targetDeploymentId !== deploymentId
  ) {
    return { allowed: false, reason: 'TARGET_DEPLOYMENT_ID_MISMATCH' };
  }
  if (recoveryAction !== 'INDETERMINATE') {
    return {
      allowed: false,
      reason:
        recoveryAction === 'CONFLICT_MULTIPLE_MATCHES'
          ? 'CANNOT_OVERRIDE_MULTIPLE_CF_MATCHES'
          : 'OVERRIDE_NOT_APPLICABLE',
    };
  }
  return { allowed: true, reason: 'OK' };
}
