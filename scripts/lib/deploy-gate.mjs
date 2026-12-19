// 本番配信ゲート（案 C 改）の純粋ロジック。
// 外部 I/O（gh / git / fs / process / fetch）を持たず、入口スクリプトから受け取ったデータだけで決定論的に判定する。

export const DEPLOY_RECORD_ENVIRONMENT = 'production-release';
export const DEPLOY_RECORD_SCHEMA = 'deploy-record-v2';
export const REQUIRED_CHECK_NAME = 'check';
export const GITHUB_ACTIONS_APP_ID = 15368;
export const EXPECTED_WORKER_NAME = 'e2e-zero-to-hero';

export const PHASE_PRE_FENCE = 'pre-fence';
export const PHASE_CF_DISPATCH_STARTED = 'cf-dispatch-started';

export const DEPLOY_WORKFLOW_PATHS = Object.freeze([
  '.github/workflows/deploy-production.yml',
  '.github/workflows/deploy-production-manual.yml',
]);

const SHA40_PATTERN = /^[0-9a-f]{40}$/;
const ISO_UTC_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const STATUS_DESCRIPTION_MAX_LENGTH = 140;
const MEMO_HEADING_PATTERN = /^###\s+差分検証メモ\s*$/gm;
const NEXT_HEADING_PATTERN = /^#{1,3}\s+/;

const UNVERIFIED_ALLOWED_NONE_PATTERN = /^(?:なし|該当なし|none|n\/a|-)$/i;
const VIEWPOINT18_BOILERPLATE_PATTERN =
  /(?:公開時必須|観点\s*18|X-14|デプロイ後|配信後)/;
const FAILURE_OR_INVALID_PATTERN =
  /(?:不合格|未検証|TODO|WIP|失効|期限切れ|確認中)/i;
const PLACEHOLDER_PATTERN = /(?:<!--|<40桁|例:|\(未記入\)|TBD)/i;

const GITHUB_COMMENT_URL_PATTERN =
  /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(?:issues|pull)\/(\d+)#issuecomment-(\d+)/g;
const SHORT_COMMENT_REF_PATTERN = /(?<![A-Za-z0-9_/-])#issuecomment-(\d+)\b/g;
const GITHUB_RUN_URL_PATTERN =
  /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/(\d+)/g;

/**
 * @param {unknown} value
 * @returns {number | null}
 */
export function parseStrictIsoMs(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!ISO_UTC_PATTERN.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSha40(value) {
  return typeof value === 'string' && SHA40_PATTERN.test(value);
}

/**
 * 固定の保留管理 Issue（vars.RELEASE_HOLD_ISSUE_NUMBER）から公開状態を判定する。
 * ClosedEvent.id は同一性照合（===）のみに使用し、大小比較には使わない。
 * @param {{
 *   fetchError?: boolean,
 *   isPullRequest?: boolean,
 *   repo?: string,
 *   number?: number,
 *   author?: string | null,
 *   state?: string | null,
 *   stateReason?: string | null,
 *   latestClosedEvent?: {
 *     id?: string | null,
 *     createdAt?: string | null,
 *     actor?: string | null,
 *     closer?: unknown,
 *   } | null,
 * } | null | undefined} holdIssue
 * @param {{ expectedRepo: string, expectedIssueNumber: number, owners: readonly string[] }} options
 */
export function evaluateHoldIssue(
  holdIssue,
  { expectedRepo, expectedIssueNumber, owners },
) {
  if (!holdIssue || holdIssue.fetchError === true) {
    return {
      kind: 'INVALID_OR_UNAVAILABLE',
      blocksDeploy: true,
      reason: 'HOLD_ISSUE_UNAVAILABLE',
      holdEventId: null,
      holdReleasedAt: null,
      holdReleasedMs: null,
    };
  }
  if (
    holdIssue.isPullRequest === true ||
    holdIssue.repo !== expectedRepo ||
    holdIssue.number !== expectedIssueNumber ||
    typeof holdIssue.author !== 'string' ||
    !owners.includes(holdIssue.author)
  ) {
    return {
      kind: 'INVALID_OR_UNAVAILABLE',
      blocksDeploy: true,
      reason: 'HOLD_ISSUE_INVALID',
      holdEventId: null,
      holdReleasedAt: null,
      holdReleasedMs: null,
    };
  }
  const normalizedState = String(holdIssue.state ?? '').toUpperCase();
  if (normalizedState === 'OPEN') {
    return {
      kind: 'OPEN',
      blocksDeploy: true,
      reason: 'HOLD_OPEN',
      holdEventId: null,
      holdReleasedAt: null,
      holdReleasedMs: null,
    };
  }
  const ev = holdIssue.latestClosedEvent;
  const releasedMs = parseStrictIsoMs(ev?.createdAt);
  if (
    normalizedState === 'CLOSED' &&
    String(holdIssue.stateReason ?? '').toUpperCase() === 'COMPLETED' &&
    ev &&
    typeof ev.id === 'string' &&
    ev.id.trim().length > 0 &&
    typeof ev.actor === 'string' &&
    owners.includes(ev.actor) &&
    ev.closer === null &&
    releasedMs !== null
  ) {
    return {
      kind: 'RELEASED',
      blocksDeploy: false,
      reason: 'HOLD_RELEASED',
      holdEventId: ev.id.trim(),
      holdReleasedAt: ev.createdAt.trim(),
      holdReleasedMs: releasedMs,
    };
  }
  return {
    kind: 'CLOSED_UNTRUSTED',
    blocksDeploy: true,
    reason: 'HOLD_CLOSED_UNTRUSTED',
    holdEventId: null,
    holdReleasedAt: null,
    holdReleasedMs: null,
  };
}

/**
 * 保留要求と停止確認を 4 状態で区別する。
 * excludeSelf は切り戻しジョブが共有排他取得後に自分の (runId, jobId) のみを除外するために使い、
 * 同じ run 内の別ジョブは除外しない。
 * @param {{
 *   holdState: ReturnType<typeof evaluateHoldIssue>,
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
 * GitHub GraphQL の Deployment.payload（二重 JSON エンコード文字列を含む）を安全に展開する。
 * @param {unknown} rawPayload
 * @returns {Record<string, any> | null}
 */
export function parseDeploymentPayload(rawPayload) {
  let current = rawPayload;
  for (let pass = 0; pass < 2 && typeof current === 'string'; pass += 1) {
    const trimmed = current.trim();
    if (trimmed.length === 0) return null;
    try {
      current = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  return typeof current === 'object' &&
    current !== null &&
    !Array.isArray(current)
    ? /** @type {Record<string, any>} */ (current)
    : null;
}

/**
 * 構造化 key=value メッセージを厳密に解析する（重複キー・不正トークンを拒否）。
 * @param {unknown} message
 * @returns {{ ok: true, fields: Record<string, string> } | { ok: false, reason: string }}
 */
export function parseStructuredKeyValues(message) {
  if (typeof message !== 'string') {
    return { ok: false, reason: 'MESSAGE_NOT_STRING' };
  }
  const trimmed = message.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'MESSAGE_EMPTY' };
  }
  /** @type {Record<string, string>} */
  const fields = {};
  const tokens = trimmed.split(/\s+/);
  for (const token of tokens) {
    if (token === 'v1') continue;
    const eq = token.indexOf('=');
    if (eq <= 0 || eq === token.length - 1) {
      return { ok: false, reason: 'MALFORMED_TOKEN' };
    }
    const key = token.slice(0, eq);
    const value = token.slice(eq + 1);
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) {
      return { ok: false, reason: 'INVALID_KEY' };
    }
    if (Object.hasOwn(fields, key)) {
      return { ok: false, reason: 'DUPLICATE_KEY' };
    }
    fields[key] = value;
  }
  return { ok: true, fields };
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
 * 明示的な配信記録（production-release）から現在の稼働 SHA・最新切り戻し・未確定配信を算出する。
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
      return {
        ok: false,
        reason: 'INVALID_SUCCESS_DEPLOYMENT_SHA',
        lastDeployed: null,
        lastRollback: null,
        unresolved,
      };
    }

    const parsedDesc = parseStructuredKeyValues(dep.latestDescription ?? '');
    const cfDeployedAt =
      (parsedDesc.ok ? parsedDesc.fields.at : null) ??
      (dep.payload?.deployMode === 'baseline'
        ? (dep.payload?.cfDeployedAt ?? null)
        : null);
    const cfDeployedMs = parseStrictIsoMs(cfDeployedAt);
    if (cfDeployedMs === null || cfDeployedAt === null) {
      return {
        ok: false,
        reason: 'MISSING_OR_INVALID_CF_DEPLOYED_AT',
        lastDeployed: null,
        lastRollback: null,
        unresolved,
      };
    }

    succeeded.push({
      databaseId: dep.databaseId,
      sha: dep.sha,
      deployMode: dep.payload?.deployMode ?? 'unknown',
      deployRequestId: dep.payload?.deployRequestId ?? '',
      rollbackFromSha: dep.payload?.rollbackFromSha ?? null,
      rollbackToVersionId: dep.payload?.rollbackToVersionId ?? null,
      cfVersionId: parsedDesc.ok ? (parsedDesc.fields.ver ?? null) : null,
      cfDeploymentId: parsedDesc.ok ? (parsedDesc.fields.dep ?? null) : null,
      cfDeployedAt,
      cfDeployedMs,
    });
  }

  succeeded.sort(
    (a, b) => a.cfDeployedMs - b.cfDeployedMs || a.databaseId - b.databaseId,
  );

  const lastDeployed = succeeded.at(-1) ?? null;
  const rollbacks = succeeded.filter((d) => d.deployMode === 'rollback');
  const lastRollback = rollbacks.at(-1) ?? null;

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
 * PR 本文の単一セクション `### 差分検証メモ` を厳格に解析する。
 * @param {unknown} body
 * @param {string} repoFullName
 */
export function parseCanonicalPrMemo(body, repoFullName) {
  if (typeof body !== 'string' || body.trim().length === 0) {
    return { ok: false, reason: 'EMPTY_PR_BODY' };
  }
  const headingMatches = [...body.matchAll(MEMO_HEADING_PATTERN)];
  if (headingMatches.length === 0) {
    return { ok: false, reason: 'MISSING_MEMO_SECTION' };
  }
  if (headingMatches.length > 1) {
    return { ok: false, reason: 'MULTIPLE_MEMO_SECTIONS' };
  }

  const startOffset =
    (headingMatches[0].index ?? 0) + headingMatches[0][0].length;
  const remaining = body.slice(startOffset).split(/\r?\n/);
  /** @type {string[]} */
  const sectionLines = [];
  for (const line of remaining) {
    if (NEXT_HEADING_PATTERN.test(line)) break;
    sectionLines.push(line);
  }

  /** @type {Map<string, string>} */
  const rows = new Map();
  for (const rawLine of sectionLines) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) continue;
    const cells = trimmed
      .slice(1, -1)
      .split('|')
      .map((c) => c.trim());
    if (cells.length < 2) continue;
    const [key, value] = cells;
    if (key === '項目' || /^-{2,}$/.test(key.replace(/\s+/g, ''))) continue;
    if (rows.has(key)) {
      return { ok: false, reason: 'DUPLICATE_MEMO_ROW' };
    }
    rows.set(key, value.replace(/^`([^`]+)`$/, '$1').trim());
  }

  const lastDeployedSha = rows.get('前回配信 SHA') ?? '';
  const baseSha = rows.get('base SHA') ?? '';
  const headSha = rows.get('head SHA') ?? '';
  const holdEventId = rows.get('保留解除基準') ?? '';
  const impactSummary = rows.get('影響範囲と選定理由') ?? '';
  const evidenceCell = rows.get('確認結果・証跡リンク') ?? '';
  const unverifiedCell = rows.get('未検証の必須項目と理由') ?? '';
  const decision = rows.get('公開前判定') ?? '';

  /** @type {Array<{ kind: 'comment', commentId: number, repo: string } | { kind: 'run', runId: number, repo: string }>} */
  const evidenceRefs = [];
  const seenCommentIds = new Set();
  const seenRunIds = new Set();

  for (const m of evidenceCell.matchAll(GITHUB_COMMENT_URL_PATTERN)) {
    const refRepo = m[1];
    const commentId = Number(m[3]);
    if (
      refRepo === repoFullName &&
      Number.isInteger(commentId) &&
      !seenCommentIds.has(commentId)
    ) {
      seenCommentIds.add(commentId);
      evidenceRefs.push({ kind: 'comment', commentId, repo: refRepo });
    }
  }
  for (const m of evidenceCell.matchAll(SHORT_COMMENT_REF_PATTERN)) {
    const commentId = Number(m[1]);
    if (Number.isInteger(commentId) && !seenCommentIds.has(commentId)) {
      seenCommentIds.add(commentId);
      evidenceRefs.push({ kind: 'comment', commentId, repo: repoFullName });
    }
  }
  for (const m of evidenceCell.matchAll(GITHUB_RUN_URL_PATTERN)) {
    const refRepo = m[1];
    const runId = Number(m[2]);
    if (
      refRepo === repoFullName &&
      Number.isInteger(runId) &&
      !seenRunIds.has(runId)
    ) {
      seenRunIds.add(runId);
      evidenceRefs.push({ kind: 'run', runId, repo: refRepo });
    }
  }

  return {
    ok: true,
    memo: {
      lastDeployedSha,
      baseSha,
      headSha,
      holdEventId,
      impactSummary,
      evidenceCell,
      unverifiedCell,
      decision,
      evidenceRefs,
    },
  };
}

/**
 * 証跡欄・未検証欄が自動配信要件（不合格・未検証なし、観点 18 公開時必須のみ例外）を満たすか検証する。
 * @param {ReturnType<typeof parseCanonicalPrMemo> & { ok: true }} parsed
 */
function validateMemoContent(parsed) {
  const { impactSummary, evidenceCell, unverifiedCell } = parsed.memo;
  if (impactSummary.length === 0 || PLACEHOLDER_PATTERN.test(impactSummary)) {
    return { ok: false, reason: 'IMPACT_SUMMARY_MISSING' };
  }
  if (
    evidenceCell.length === 0 ||
    PLACEHOLDER_PATTERN.test(evidenceCell) ||
    FAILURE_OR_INVALID_PATTERN.test(evidenceCell)
  ) {
    return { ok: false, reason: 'EVIDENCE_INVALID_OR_FAILED' };
  }
  if (unverifiedCell.length === 0 || PLACEHOLDER_PATTERN.test(unverifiedCell)) {
    return { ok: false, reason: 'UNVERIFIED_FIELD_MISSING' };
  }
  if (
    !UNVERIFIED_ALLOWED_NONE_PATTERN.test(unverifiedCell) &&
    !VIEWPOINT18_BOILERPLATE_PATTERN.test(unverifiedCell)
  ) {
    return { ok: false, reason: 'REQUIRED_ITEMS_UNVERIFIED' };
  }
  return { ok: true, reason: 'OK' };
}

/**
 * 5 項目の判定タプル（公開可能・最新 ClosedEvent.id・base・head・前回配信 SHA）が一致するか。
 * 証跡の表示名や理由・誤字の訂正では変化させない。
 * @param {string} body
 * @param {string} repoFullName
 * @param {{ holdEventId: string, baseSha: string, headSha: string, lastDeployedSha: string }} expected
 */
function bodyMatchesDecisionTuple(body, repoFullName, expected) {
  const parsed = parseCanonicalPrMemo(body, repoFullName);
  if (!parsed.ok) return false;
  const { memo } = parsed;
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
  if (typeof author !== 'string' || !owners.includes(author)) {
    return { ok: false, reason: 'UNTRUSTED_AUTHOR' };
  }
  if (editor !== null && !owners.includes(editor)) {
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
  }
  if (!Number.isInteger(editsTotalCount) || editsTotalCount > edits.length) {
    return { ok: false, reason: 'UNPROVABLE_EDIT_HISTORY' };
  }
  for (const edit of edits) {
    if (typeof edit.editor !== 'string' || !owners.includes(edit.editor)) {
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

  if (!bodyMatchesDecisionTuple(body, repoFullName, expectedTuple)) {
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
    !bodyMatchesDecisionTuple(lastSnap.diff, repoFullName, expectedTuple)
  ) {
    return { ok: false, reason: 'EDIT_SNAPSHOT_MISMATCH' };
  }

  // 最終スナップショットから遡り、5 項目タプルが途切れず成立していた最初のスナップショットを特定する。
  let firstMatchingIndex = chronological.length - 1;
  while (
    firstMatchingIndex > 0 &&
    bodyMatchesDecisionTuple(
      /** @type {string} */ (chronological[firstMatchingIndex - 1].diff),
      repoFullName,
      expectedTuple,
    )
  ) {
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
 *     body: string | null,
 *   }>,
 *   runsById: ReadonlyMap<number, { exists: boolean, status: string | null, conclusion: string | null }>,
 *   owners: readonly string[],
 *   mergedMs: number,
 * }} ctx
 */
export function verifyReferencedEvidence(refs, ctx) {
  for (const ref of refs) {
    if (ref.kind === 'comment') {
      const comment = ctx.commentsById.get(ref.commentId);
      if (comment?.exists !== true || typeof comment.body !== 'string') {
        return {
          ok: false,
          reason: 'EVIDENCE_COMMENT_MISSING',
          detail: `参照証跡コメント #issuecomment-${ref.commentId} が存在しません`,
        };
      }
      if (
        typeof comment.author !== 'string' ||
        !ctx.owners.includes(comment.author)
      ) {
        return {
          ok: false,
          reason: 'EVIDENCE_COMMENT_UNTRUSTED',
          detail: `参照証跡コメント #issuecomment-${ref.commentId} の作成者が許可オーナー外です`,
        };
      }
      if (comment.editor !== null && !ctx.owners.includes(comment.editor)) {
        return {
          ok: false,
          reason: 'EVIDENCE_COMMENT_EDITED_UNTRUSTED',
          detail: `参照証跡コメント #issuecomment-${ref.commentId} の編集者が許可オーナー外です`,
        };
      }
      if (comment.editsTotalCount > comment.edits.length) {
        return {
          ok: false,
          reason: 'EVIDENCE_COMMENT_HISTORY_INCOMPLETE',
          detail: `参照証跡コメント #issuecomment-${ref.commentId} の編集履歴が完全取得できません`,
        };
      }
      for (const e of comment.edits) {
        if (typeof e.editor !== 'string' || !ctx.owners.includes(e.editor)) {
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
      const createdMs = parseStrictIsoMs(comment.createdAt);
      if (createdMs === null || createdMs >= ctx.mergedMs) {
        return {
          ok: false,
          reason: 'EVIDENCE_COMMENT_POST_MERGE_CREATED',
          detail: `参照証跡コメント #issuecomment-${ref.commentId} がマージ後に作成されています`,
        };
      }
      if (FAILURE_OR_INVALID_PATTERN.test(comment.body)) {
        return {
          ok: false,
          reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
          detail: `参照証跡コメント #issuecomment-${ref.commentId} に不合格・失効が含まれます`,
        };
      }
      continue;
    }

    const run = ctx.runsById.get(ref.runId);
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
  }
  return { ok: true, reason: 'OK', detail: '' };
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

  if (typeof pr.mergedBy !== 'string' || !owners.includes(pr.mergedBy)) {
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

  const parsedMemo = parseCanonicalPrMemo(pr.body, repoFullName);
  if (!parsedMemo.ok) {
    return { ok: false, reason: parsedMemo.reason, intentionalSkip: false };
  }
  const { memo } = parsedMemo;
  if (memo.decision.startsWith('公開保留')) {
    return { ok: false, reason: 'PR_DECISION_HOLD', intentionalSkip: true };
  }
  if (memo.decision !== '公開可能') {
    return {
      ok: false,
      reason: 'PR_DECISION_NOT_RELEASABLE',
      intentionalSkip: false,
    };
  }
  if (memo.holdEventId !== holdState.holdEventId) {
    return {
      ok: false,
      reason: 'HOLD_EVENT_ID_MISMATCH',
      intentionalSkip: false,
    };
  }
  if (memo.baseSha !== pr.baseSha || memo.baseSha !== pr.firstParentSha) {
    return {
      ok: false,
      reason: 'RECORDED_BASE_SHA_MISMATCH',
      intentionalSkip: false,
    };
  }
  if (memo.headSha !== pr.headSha) {
    return {
      ok: false,
      reason: 'RECORDED_HEAD_SHA_MISMATCH',
      intentionalSkip: false,
    };
  }
  if (!isSha40(memo.lastDeployedSha)) {
    return {
      ok: false,
      reason: 'RECORDED_LAST_DEPLOYED_SHA_INVALID',
      intentionalSkip: false,
    };
  }

  const contentCheck = validateMemoContent(parsedMemo);
  if (!contentCheck.ok) {
    return { ok: false, reason: contentCheck.reason, intentionalSkip: false };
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
    const isRolledBackAncestor =
      isSha40(rb.rollbackFromSha) &&
      isAncestorFn(
        pr.mergeCommitSha,
        /** @type {string} */ (rb.rollbackFromSha),
      ) === true;
    if (isRolledBackAncestor || mergedMs <= rb.cfDeployedMs) {
      return {
        ok: false,
        reason: 'ROLLED_BACK_CANDIDATE',
        intentionalSkip: true,
      };
    }
  }

  const evCheck = verifyReferencedEvidence(memo.evidenceRefs, {
    commentsById: evidenceContext.commentsById,
    runsById: evidenceContext.runsById,
    owners,
    mergedMs,
  });
  if (!evCheck.ok) {
    return { ok: false, reason: evCheck.reason, intentionalSkip: false };
  }

  const exactLastDep = memo.lastDeployedSha === liveState.lastDeployed.sha;
  const concurrentRaceOk =
    !exactLastDep &&
    isAncestorFn(memo.lastDeployedSha, liveState.lastDeployed.sha) === true &&
    isAncestorFn(liveState.lastDeployed.sha, pr.baseSha) === true &&
    liveState.lastDeployed.cfDeployedMs > tsCheck.decisionEstablishedMs;
  if (!exactLastDep && !concurrentRaceOk) {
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

  /** @param {string} sha */
  const isPureDependabotPrefixFrom = (sha) => {
    const idx = commitsNewestFirst.indexOf(sha);
    if (idx === -1) return { ok: false, reason: 'COMMIT_NOT_IN_RANGE' };
    const holdReleasedMs = /** @type {number} */ (holdState.holdReleasedMs);
    for (let i = idx; i < commitsNewestFirst.length; i += 1) {
      const cSha = commitsNewestFirst[i];
      const entry = commitMap.get(cSha);
      if (entry?.kind !== 'dependabot-pr' || !entry.dependabot) {
        return { ok: false, reason: 'UNVERIFIED_NON_DEPENDABOT_IN_RANGE' };
      }
      const dep = entry.dependabot;
      const mergedMs = parseStrictIsoMs(dep.mergedAt);
      if (mergedMs === null || mergedMs <= holdReleasedMs) {
        return { ok: false, reason: 'DEPENDABOT_MERGED_BEFORE_HOLD_RELEASE' };
      }
      if (liveState.lastRollback !== null) {
        const rb = liveState.lastRollback;
        const isRolledBack =
          isSha40(rb.rollbackFromSha) &&
          isAncestorFn(cSha, /** @type {string} */ (rb.rollbackFromSha)) ===
            true;
        if (isRolledBack || mergedMs <= rb.cfDeployedMs) {
          return { ok: false, reason: 'DEPENDABOT_ROLLED_BACK_RANGE' };
        }
      }
      if (
        dep.policyEligible !== true ||
        dep.requiredCheckPassed !== true ||
        dep.firstParentSha !== dep.baseSha ||
        !isSha40(dep.mergeTreeSha) ||
        dep.mergeTreeSha !== dep.headTreeSha
      ) {
        return {
          ok: false,
          reason: dep.policyReasonCode || 'DEPENDABOT_POLICY_REJECTED',
        };
      }
    }
    return { ok: true, reason: 'ELIGIBLE_DEPENDABOT_ONLY_PREFIX' };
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
        intentionalSkip: true,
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
    if (createdMs === null || createdMs < claimedMs) continue;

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
      action: 'INDETERMINATE',
      shouldReDeploy: false,
      reason: 'MULTIPLE_CF_MATCHES',
      manualVerificationRequired: true,
    };
  }

  // 一致 0 件の場合: 実行元が終了し、Cloudflare 呼び出し開始（phase=cf-dispatch-started / in_progress）に
  // 一度も到達していないことがステータス履歴から証明できる場合に限り、未配信として解消できる。
  const reachedDispatch = statusHistory.some((st) => {
    const normalizedState = st.state.toLowerCase();
    if (normalizedState === 'in_progress') return true;
    const parsed = parseStructuredKeyValues(st.description ?? '');
    return parsed.ok && parsed.fields.phase === PHASE_CF_DISPATCH_STARTED;
  });

  const onlyPreFenceStatuses = statusHistory.every((st) => {
    const normalizedState = st.state.toLowerCase();
    if (normalizedState !== 'queued') return false;
    const parsed = parseStructuredKeyValues(st.description ?? '');
    return parsed.ok && parsed.fields.phase === PHASE_PRE_FENCE;
  });

  if (
    !reachedDispatch &&
    onlyPreFenceStatuses &&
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
