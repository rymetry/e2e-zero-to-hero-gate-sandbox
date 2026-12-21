import {
  compareStrictIso,
  DEPLOY_RECORD_ENVIRONMENT,
  DEPLOY_RECORD_SCHEMA,
  extractRealCfDeploymentMeta,
  parseDeploymentPayload,
  parseStrictIsoMs,
  parseStructuredKeyValues,
  topLevelMarkdownLines,
} from './release-shared.mjs';

export { DEPLOY_RECORD_ENVIRONMENT, DEPLOY_RECORD_SCHEMA };

/**
 * @typedef {'forward' | 'catch-up' | 'early-deploy' | 'rollback'} DeployMode
 * @typedef {'success' | 'failure' | 'aborted' | 'in_progress' | 'missing' | 'unknown'} DeployStatus
 * @typedef {'公開可能' | '公開保留'} PreReleaseDecision
 * @typedef {'公開可能' | '公開保留' | '未確認'} ReminderPreReleaseDecision
 * @typedef {'same' | 'older' | 'newer' | 'other' | 'unknown'} LiveShaRelation
 * @typedef {'not_started' | 'focused_only' | 'full_pass' | 'fail' | 'unverifiable'} Viewpoint18Result
 * @typedef {'未配信' | '配信済み・未検証' | '配信済み・不合格' | '公開確認済み'} PostDeployStatus
 *
 * @typedef {{
 *   schema?: string | null,
 *   deployEventId?: string | null,
 *   deployRequestId?: string | null,
 *   deployMode?: string | null,
 *   targetSha?: string | null,
 *   baseDeployedSha?: string | null,
 *   preReleaseDecision?: string | null,
 *   notifyPostDeploy?: boolean | null,
 *   cloudflareVersionId?: string | null,
 *   cloudflareDeploymentId?: string | null,
 *   cfDeployedAt?: string | null,
 *   rollbackFromSha?: string | null,
 *   rollbackToVersionId?: string | null,
 *   reason?: string | null,
 * }} DeployRecordV2Payload
 *
 * @typedef {{
 *   id: number,
 *   sha: string,
 *   environment: string,
 *   latestState: string | null,
 *   latestDescription?: string | null,
 *   latestStatusCreatedAt?: string | null,
 *   payload?: DeployRecordV2Payload | string | null,
 *   createdAt?: string | null,
 * }} ProductionReleaseDeployment
 *
 * @typedef {{
 *   number: number,
 *   title: string,
 *   authorLogin?: string | null,
 * }} IncludedPullRequest
 *
 * @typedef {{
 *   prs: readonly IncludedPullRequest[],
 *   lookupFailedCount?: number,
 *   truncatedCount?: number,
 *   historyError?: string | null,
 * }} IncludedPullRequestsResult
 *
 * @typedef {{
 *   deployEventId: string,
 *   targetSha: string,
 *   baseDeployedSha: string | null,
 *   deployMode: DeployMode,
 *   deployStatus: 'success',
 *   preReleaseDecision: ReminderPreReleaseDecision,
 *   cloudflareVersionId: string | null,
 *   cloudflareDeploymentId: string | null,
 *   githubDeploymentId: number | null,
 *   deployedAt: string | null,
 *   initialLiveProbeStatus?: 'match' | 'mismatch' | 'unknown' | null,
 *   rollbackFromSha: string | null,
 *   rollbackToVersionId: string | null,
 *   reason: string,
 *   metadataWarning?: string,
 * }} DeploymentReminderTarget
 *
 * @typedef {{
 *   targetSha: string,
 *   preReleaseDecision: PreReleaseDecision,
 *   deployStatus: DeployStatus,
 *   liveRunningSha: string | null,
 *   liveShaRelation?: LiveShaRelation,
 *   viewpoint18Result: Viewpoint18Result,
 *   rolledBackToSha?: string | null,
 * }} PostDeployObservation
 *
 * @typedef {'ROLLED_BACK_AFTER_FAILURE'
 *   | 'VIEWPOINT_18_FAILED'
 *   | 'DEPLOY_FAILED'
 *   | 'DEPLOY_ABORTED'
 *   | 'DEPLOY_SUCCESS_LIVE_SHA_UNVERIFIED'
 *   | 'DELIVERY_UNKNOWN'
 *   | 'SUPERSEDED_BY_NEWER_SHA'
 *   | 'DIFFERENT_SHA_RUNNING'
 *   | 'AWAITING_VIEWPOINT_18'
 *   | 'FOCUSED_CHECK_ONLY'
 *   | 'VIEWPOINT_18_UNVERIFIABLE'
 *   | 'HOLD_BLOCKS_VERIFIED_STATUS'
 *   | 'VERIFIED_PUBLISHED'} PostDeployReasonCode
 *
 * @typedef {{
 *   postDeployStatus: PostDeployStatus,
 *   reasonCode: PostDeployReasonCode,
 *   summary: string,
 *   historyPreserved: boolean,
 * }} PostDeployClassification
 *
 * @typedef {{ login: string }} Actor
 *
 * @typedef {{
 *   body: string | null,
 *   user: Actor | null,
 * }} GitHubComment
 *
 * @typedef {{
 *   number: number,
 *   title: string,
 *   body: string | null,
 *   user: Actor | null,
 *   state?: string | null,
 *   pull_request?: object,
 * }} GitHubIssue
 *
 * @typedef {{
 *   kind: 'create-tracking-issue',
 *   title: string,
 *   body: string,
 *   notifications: readonly { deployEventId: string, targetSha: string, body: string, metadataWarning?: string }[],
 * } | {
 *   kind: 'comment-tracking-issue',
 *   issueNumber: number,
 *   deployEventId: string,
 *   targetSha: string,
 *   body: string,
 *   metadataWarning?: string,
 * } | {
 *   kind: 'fail',
 *   message: string,
 * }} ReminderAction
 */

export const POST_DEPLOY_BOT_LOGIN = 'github-actions[bot]';
export const POST_DEPLOY_LABEL = 'post-deploy-check';
export const TRACKING_ISSUE_MARKER = '<!-- post-deploy-check:deployments -->';
export const TRACKING_ISSUE_TITLE = '配信後確認（観点 18）: 本番配信版の追跡';

const SHA40_PATTERN = /^[0-9a-f]{40}$/;
const REMINDER_MARKER_V2_LINE = /^<!-- post-deploy-check:v2 (.*) -->$/;

/** @type {ReadonlySet<DeployStatus>} */
const FAILED_DEPLOY_STATUSES = new Set(['failure']);

/** @type {Readonly<Record<DeployStatus, string>>} */
const DEPLOY_STATUS_LABELS = {
  success:
    '成功（`success`。配信成功だけでは `公開確認済み` になりません。公開 URL の稼働 SHA と観点 18 の確認が必要です）',
  failure: '失敗（`failure`）',
  aborted: '中止（`aborted`。公開保留との競合等により配信開始前に中止）',
  in_progress: '実行中・未確定（`in_progress`）',
  missing: '未検出（`missing`）',
  unknown: '不明・未確定（`unknown`）',
};

/** @type {Readonly<Record<'not_started' | 'focused_only' | 'unverifiable', PostDeployClassification>>} */
const LIVE_MATCH_PENDING_CLASSIFICATIONS = {
  not_started: {
    postDeployStatus: '配信済み・未検証',
    reasonCode: 'AWAITING_VIEWPOINT_18',
    summary:
      '公開 URL で対象 SHA が稼働していますが、観点 18 が未着手のため「配信済み・未検証」です',
    historyPreserved: false,
  },
  focused_only: {
    postDeployStatus: '配信済み・未検証',
    reasonCode: 'FOCUSED_CHECK_ONLY',
    summary:
      '影響箇所の重点確認のみ完了しているため、第 12 節・観点 18 の全項目合格まで「配信済み・未検証」です',
    historyPreserved: false,
  },
  unverifiable: {
    postDeployStatus: '配信済み・未検証',
    reasonCode: 'VIEWPOINT_18_UNVERIFIABLE',
    summary:
      '公開環境での観点 18 確認が完了できないため「配信済み・未検証」として記録します',
    historyPreserved: false,
  },
};

/** @param {unknown} value */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function nonEmptyString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** @param {unknown} value */
function normalizeSha40(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return SHA40_PATTERN.test(normalized) ? normalized : null;
}

/**
 * GitHub Deployment の payload（オブジェクトまたは JSON 文字列）を安全に解釈する。
 * @param {unknown} rawPayload
 * @returns {DeployRecordV2Payload | null}
 */
export function parseDeployRecordPayload(rawPayload) {
  const parsed = parseDeploymentPayload(rawPayload);
  return parsed ? /** @type {DeployRecordV2Payload} */ (parsed) : null;
}

/**
 * DeploymentStatus の description（例: `v1 at=<iso> ver=<id> dep=<id>`）から
 * Cloudflare 実配信日時・Version ID・Deployment ID を抽出する。
 * @param {string | null | undefined} description
 * @returns {{ cfDeployedAt: string | null, cloudflareVersionId: string | null, cloudflareDeploymentId: string | null }}
 */
export function parseDeployStatusDescription(description) {
  const meta = extractRealCfDeploymentMeta({
    deployMode: null,
    latestDescription: description ?? null,
    payload: null,
  });
  return {
    cfDeployedAt: meta.cfDeployedAt,
    cloudflareVersionId: meta.cfVersionId,
    cloudflareDeploymentId: meta.cfDeploymentId,
  };
}

/**
 * @param {unknown} raw
 * @returns {DeployMode}
 */
function normalizeDeployMode(raw) {
  if (raw === 'catch-up' || raw === 'early-deploy' || raw === 'rollback')
    return raw;
  return 'forward';
}

/**
 * @param {unknown} raw
 * @returns {ReminderPreReleaseDecision}
 */
function normalizePreReleaseDecision(raw) {
  if (raw === '公開可能' || raw === '公開保留') return raw;
  return '未確認';
}

/**
 * @param {string} deployEventId
 * @param {string} sha
 */
export function formatReminderMarker(deployEventId, sha) {
  return `<!-- post-deploy-check:v2 ${JSON.stringify({ deployEventId, sha })} -->`;
}

/**
 * @param {string | null | undefined} text
 * @returns {{ deployEventId: string, sha: string } | null}
 */
export function parseReminderMarker(text) {
  const lines = topLevelMarkdownLines(text?.split(/\r?\n/) ?? []);
  const markers = lines.flatMap((line) => {
    const match = REMINDER_MARKER_V2_LINE.exec(line.trimEnd());
    return match ? [match] : [];
  });
  if (markers.length !== 1) return null;
  const [match] = markers;
  try {
    const parsed = JSON.parse(match[1]);
    if (!isPlainObject(parsed)) return null;
    if (
      typeof parsed.deployEventId !== 'string' ||
      parsed.deployEventId.trim().length === 0
    ) {
      return null;
    }
    if (typeof parsed.sha !== 'string' || !SHA40_PATTERN.test(parsed.sha)) {
      return null;
    }
    return { deployEventId: parsed.deployEventId, sha: parsed.sha };
  } catch {
    return null;
  }
}

/**
 * 追跡 Issue（open/closed を問わない）のコメント群から、bot が投稿済みの通知キー集合を抽出する。
 * @param {readonly GitHubComment[]} comments
 * @param {string} [botLogin]
 * @returns {Set<string>}
 */
export function collectAlreadyNotifiedKeys(
  comments,
  botLogin = POST_DEPLOY_BOT_LOGIN,
) {
  const expectedBot = botLogin.trim().toLowerCase();
  /** @type {Set<string>} */
  const notified = new Set();
  for (const comment of comments) {
    if ((comment.user?.login ?? '').trim().toLowerCase() !== expectedBot) {
      continue;
    }
    const marker = parseReminderMarker(comment.body);
    if (!marker) continue;
    notified.add(`${marker.deployEventId}:${marker.sha}`);
  }
  return notified;
}

/**
 * @param {string | null | undefined} latestDescription
 * @param {string | null} cfDeployedAt
 * @returns {string | null}
 */
function detectDeploymentMetadataWarning(latestDescription, cfDeployedAt) {
  if (cfDeployedAt !== null) return null;
  const rawDesc =
    typeof latestDescription === 'string'
      ? latestDescription
      : latestDescription == null
        ? ''
        : String(latestDescription);
  const hasNonEmptyDesc = rawDesc.trim().length > 0;
  const parsedDesc = parseStructuredKeyValues(rawDesc);
  if (hasNonEmptyDesc && !parsedDesc.ok) {
    return 'DeploymentStatus の description を解析できず Cloudflare 実配信日時（cfDeployedAt）を取得できませんでした';
  }
  if (parsedDesc.ok && Object.hasOwn(parsedDesc.fields, 'at')) {
    return 'DeploymentStatus の Cloudflare 実配信日時（cfDeployedAt）が不正な形式です';
  }
  return 'DeploymentStatus に Cloudflare 実配信日時（cfDeployedAt）が記録されていません';
}

/**
 * 同一 deployEventId の重複統合で新しい配信レコードを優先する（CREATED_AT DESC 入力でも古い後続要素で上書きしない）。
 * @param {DeploymentReminderTarget} candidate
 * @param {DeploymentReminderTarget} existing
 * @returns {boolean}
 */
function isNewerTargetCandidate(candidate, existing) {
  const candMs = candidate.deployedAt
    ? parseStrictIsoMs(candidate.deployedAt)
    : null;
  const existMs = existing.deployedAt
    ? parseStrictIsoMs(existing.deployedAt)
    : null;
  if (candMs !== null && existMs === null) return true;
  if (candMs === null && existMs !== null) return false;
  if (candMs !== null && existMs !== null) {
    const order = compareStrictIso(candidate.deployedAt, existing.deployedAt);
    if (order !== 0 && order !== null) return order > 0;
  }
  return (
    (candidate.githubDeploymentId ?? 0) > (existing.githubDeploymentId ?? 0)
  );
}

/** @param {DeploymentReminderTarget} target */
function resolveTargetMetadataAnomaly(target) {
  if (
    typeof target.metadataWarning === 'string' &&
    target.metadataWarning.trim().length > 0
  ) {
    return target.metadataWarning.trim();
  }
  if (target.deployedAt === null) {
    return 'Cloudflare 実配信日時（cfDeployedAt）が欠損または不正です';
  }
  return null;
}

/**
 * GitHub Deployments（`sandbox-release-22eae19`・`deploy-record-v2`）から、
 * 観点 18 リマインドの対象となる実配信成功イベント一覧を決定論的に構築する。
 * 成功以外の状態（in_progress / queued / pending / failure / error 等）、
 * `deployMode === 'baseline'`、`notifyPostDeploy === false`、
 * `payload.targetSha` の欠損・不正・`dep.sha` 不一致はすべて除外する。
 * @param {{
 *   githubDeployments?: readonly ProductionReleaseDeployment[],
 * }} [input]
 * @returns {DeploymentReminderTarget[]}
 */
export function collectActualDeploymentTargets({
  githubDeployments = [],
} = {}) {
  /** @type {Map<string, DeploymentReminderTarget>} */
  const byEventId = new Map();

  for (const dep of githubDeployments) {
    if (dep?.environment !== DEPLOY_RECORD_ENVIRONMENT) continue;
    const targetSha = normalizeSha40(dep.sha);
    if (!targetSha) continue;

    const latestState =
      typeof dep.latestState === 'string'
        ? dep.latestState.trim().toLowerCase()
        : '';
    if (latestState !== 'success') continue;

    const payload = parseDeployRecordPayload(dep.payload);
    if (!payload || payload.schema !== DEPLOY_RECORD_SCHEMA) continue;
    if (payload.deployMode === 'baseline') continue;
    if (payload.notifyPostDeploy === false) continue;
    const payloadTargetSha = normalizeSha40(payload.targetSha);
    if (payloadTargetSha !== targetSha) continue;

    const deployEventId =
      nonEmptyString(payload.deployEventId) ??
      nonEmptyString(payload.deployRequestId) ??
      `gh-deployment-${dep.id}`;

    const deployMode = normalizeDeployMode(payload.deployMode);
    const cfMeta = extractRealCfDeploymentMeta({
      deployMode,
      latestDescription: dep.latestDescription ?? null,
      payload,
    });
    const metadataWarning = detectDeploymentMetadataWarning(
      dep.latestDescription ?? null,
      cfMeta.cfDeployedAt,
    );

    const githubDeploymentId =
      Number.isInteger(dep.id) && dep.id > 0 ? dep.id : null;

    /** @type {DeploymentReminderTarget} */
    const candidate = {
      deployEventId,
      targetSha,
      baseDeployedSha: normalizeSha40(payload.baseDeployedSha),
      deployMode,
      deployStatus: 'success',
      preReleaseDecision: normalizePreReleaseDecision(
        payload.preReleaseDecision,
      ),
      cloudflareVersionId: cfMeta.cfVersionId,
      cloudflareDeploymentId: cfMeta.cfDeploymentId,
      githubDeploymentId,
      deployedAt: cfMeta.cfDeployedAt,
      initialLiveProbeStatus: cfMeta.liveProbeStatus,
      rollbackFromSha: normalizeSha40(payload.rollbackFromSha),
      rollbackToVersionId: nonEmptyString(payload.rollbackToVersionId),
      reason: typeof payload.reason === 'string' ? payload.reason : '',
      ...(metadataWarning ? { metadataWarning } : {}),
    };

    const existing = byEventId.get(deployEventId);
    if (!existing || isNewerTargetCandidate(candidate, existing)) {
      byEventId.set(deployEventId, candidate);
    }
  }

  return [...byEventId.values()].sort((a, b) => {
    const ta = a.deployedAt ? (parseStrictIsoMs(a.deployedAt) ?? 0) : 0;
    const tb = b.deployedAt ? (parseStrictIsoMs(b.deployedAt) ?? 0) : 0;
    if (ta !== tb) return ta - tb;
    if (a.deployedAt && b.deployedAt) {
      const order = compareStrictIso(a.deployedAt, b.deployedAt);
      if (order !== null && order !== 0) return order;
    }
    const ga = a.githubDeploymentId ?? 0;
    const gb = b.githubDeploymentId ?? 0;
    if (ga !== gb) return ga - gb;
    return a.deployEventId < b.deployEventId
      ? -1
      : a.deployEventId > b.deployEventId
        ? 1
        : 0;
  });
}

/**
 * @param {GitHubIssue} issue
 * @param {readonly string[]} allowedAuthors
 */
export function isAllowedTrackingIssue(issue, allowedAuthors) {
  if (issue.pull_request || typeof issue.user?.login !== 'string') return false;
  const login = issue.user.login.trim().toLowerCase();
  return (
    login.length > 0 &&
    allowedAuthors.some((author) => author.trim().toLowerCase() === login)
  );
}

/** @param {number} number */
export function invalidTrackingIssue(number) {
  return new Error(
    `追跡 Issue #${number} の識別行を確認してください。本文の先頭に ${TRACKING_ISSUE_MARKER} を一つだけ置き、直後の見出しを「# ${TRACKING_ISSUE_TITLE}」に戻してください。`,
  );
}

/**
 * 配信後確認の単一追跡 Issue 候補（管理マーカー・作成者一致・PR 除外）を抽出する。
 * @template {GitHubIssue} T
 * @param {readonly T[]} issues
 * @param {readonly string[]} [allowedAuthors]
 * @returns {T[]}
 */
export function findTrackingIssueCandidates(
  issues,
  allowedAuthors = [POST_DEPLOY_BOT_LOGIN],
) {
  return issues.filter((issue) => {
    if (!isAllowedTrackingIssue(issue, allowedAuthors)) return false;

    const source = (issue.body ?? '')
      .split(/\r?\n/)
      .map((line) => line.trimEnd());
    const lines = topLevelMarkdownLines(source);
    const marker = lines.indexOf(TRACKING_ISSUE_MARKER);
    const first = source.findIndex((line) => line !== '');
    const heading = `# ${TRACKING_ISSUE_TITLE}`;
    const originalTitle = issue.title === TRACKING_ISSUE_TITLE;
    const atStart = marker >= 0 && marker === first;
    if (atStart) {
      if (!originalTitle && lines[marker + 1] !== heading) return false;
    } else if (!originalTitle || !lines.includes(heading)) {
      return false;
    }
    if (
      marker < 0 ||
      marker !== lines.lastIndexOf(TRACKING_ISSUE_MARKER) ||
      (!atStart && lines[marker + 1] !== heading)
    ) {
      throw invalidTrackingIssue(issue.number);
    }
    return true;
  });
}

/**
 * 配信後の観測結果から、公開前チェックリストの 4 値（未配信 / 配信済み・未検証 / 配信済み・不合格 / 公開確認済み）を決定論的に分類する。
 * @param {PostDeployObservation} observation
 * @returns {PostDeployClassification}
 */
export function classifyPostDeployObservation(observation) {
  const {
    targetSha,
    preReleaseDecision,
    deployStatus,
    liveRunningSha,
    liveShaRelation,
    viewpoint18Result,
    rolledBackToSha,
  } = observation;

  if (viewpoint18Result === 'fail') {
    if (typeof rolledBackToSha === 'string' && rolledBackToSha.length > 0) {
      return {
        postDeployStatus: '配信済み・不合格',
        reasonCode: 'ROLLED_BACK_AFTER_FAILURE',
        summary: `観点 18 不合格後に ${rolledBackToSha} へ切り戻し済みですが、不合格だった候補 ${targetSha} の履歴を「配信済み・不合格」のまま保持します`,
        historyPreserved: true,
      };
    }
    return {
      postDeployStatus: '配信済み・不合格',
      reasonCode: 'VIEWPOINT_18_FAILED',
      summary:
        '公開環境での観点 18 確認で不合格が検出されたため「配信済み・不合格」です',
      historyPreserved: true,
    };
  }

  if (deployStatus === 'aborted') {
    return {
      postDeployStatus: '未配信',
      reasonCode: 'DEPLOY_ABORTED',
      summary:
        '公開保留との競合等により配信開始前に中止されたため「未配信」です',
      historyPreserved: false,
    };
  }

  if (FAILED_DEPLOY_STATUSES.has(deployStatus)) {
    return {
      postDeployStatus: '未配信',
      reasonCode: 'DEPLOY_FAILED',
      summary: `本番配信が ${deployStatus} のため対象 SHA は「未配信」です`,
      historyPreserved: false,
    };
  }

  if (liveRunningSha === null) {
    if (deployStatus === 'success') {
      return {
        postDeployStatus: '配信済み・未検証',
        reasonCode: 'DEPLOY_SUCCESS_LIVE_SHA_UNVERIFIED',
        summary:
          '配信処理は成功していますが、公開 URL の稼働 SHA（/build-info.json）と観点 18 が未確認のため「配信済み・未検証」です',
        historyPreserved: false,
      };
    }
    return {
      postDeployStatus: '未配信',
      reasonCode: 'DELIVERY_UNKNOWN',
      summary: `配信結果が ${deployStatus} で稼働 SHA も未確認のため「未配信」として到達確定を待ちます`,
      historyPreserved: false,
    };
  }

  if (liveRunningSha !== targetSha) {
    if (liveShaRelation === 'newer') {
      return {
        postDeployStatus: '配信済み・未検証',
        reasonCode: 'SUPERSEDED_BY_NEWER_SHA',
        summary: `公開 URL では後続 SHA（${liveRunningSha}）が稼働しているため、対象 SHA（${targetSha}）を未配信と断定せず「配信済み・未検証」として記録します`,
        historyPreserved: false,
      };
    }
    return {
      postDeployStatus: '配信済み・未検証',
      reasonCode: 'DIFFERENT_SHA_RUNNING',
      summary: `公開 URL の稼働 SHA（${liveRunningSha}）が対象 SHA（${targetSha}）と一致しないため「配信済み・未検証」です`,
      historyPreserved: false,
    };
  }

  if (viewpoint18Result !== 'full_pass') {
    return LIVE_MATCH_PENDING_CLASSIFICATIONS[viewpoint18Result];
  }

  if (preReleaseDecision !== '公開可能') {
    return {
      postDeployStatus: '配信済み・未検証',
      reasonCode: 'HOLD_BLOCKS_VERIFIED_STATUS',
      summary:
        '公開前判定が「公開保留」のまま配信された版のため、観点 18 に合格しても「公開確認済み」にはせず「配信済み・未検証」を維持します',
      historyPreserved: false,
    };
  }

  return {
    postDeployStatus: '公開確認済み',
    reasonCode: 'VERIFIED_PUBLISHED',
    summary:
      '公開前判定が「公開可能」であり、対象 SHA と稼働 SHA の一致および第 12 節・観点 18 の全項目合格を確認したため「公開確認済み」です',
    historyPreserved: false,
  };
}

/**
 * @param {DeploymentReminderTarget} target
 * @param {{
 *   siteUrl?: string,
 *   includedPullRequests?: readonly IncludedPullRequest[],
 *   lookupFailedCount?: number,
 *   truncatedCount?: number,
 *   historyError?: string | null,
 *   liveRunningSha?: string | null,
 * }} [extra]
 */
export function renderReminderComment(target, extra = {}) {
  const marker = formatReminderMarker(target.deployEventId, target.targetSha);
  const buildInfoUrl = extra.siteUrl
    ? `${extra.siteUrl.replace(/\/$/, '')}/build-info.json`
    : '/build-info.json（SITE_URL 未設定）';
  const pullRequests = extra.includedPullRequests ?? [];
  const lookupFailedCount =
    typeof extra.lookupFailedCount === 'number' && extra.lookupFailedCount > 0
      ? extra.lookupFailedCount
      : 0;
  const truncatedCount =
    typeof extra.truncatedCount === 'number' && extra.truncatedCount > 0
      ? extra.truncatedCount
      : 0;
  const historyError =
    typeof extra.historyError === 'string' &&
    extra.historyError.trim().length > 0
      ? extra.historyError.trim()
      : null;
  const hasIncompletePrList =
    lookupFailedCount > 0 || truncatedCount > 0 || historyError !== null;
  const dependabotCount = pullRequests.filter(
    (pr) => pr.authorLogin === 'dependabot[bot]',
  ).length;
  const deployLabel = DEPLOY_STATUS_LABELS[target.deployStatus];
  const observation = classifyPostDeployObservation({
    targetSha: target.targetSha,
    preReleaseDecision: target.preReleaseDecision,
    deployStatus: target.deployStatus,
    liveRunningSha: extra.liveRunningSha ?? null,
    viewpoint18Result: 'not_started',
  });

  const tableRows = [
    '| 項目 | 値 |',
    '| --- | --- |',
    `| 配信イベント ID | \`${target.deployEventId}\` |`,
    `| 配信種別 | \`${target.deployMode}\` |`,
    `| 配信対象 SHA | \`${target.targetSha}\` |`,
    `| 前回実配信 SHA | ${target.baseDeployedSha ? `\`${target.baseDeployedSha}\`` : 'なし（初回または基準未登録）'} |`,
  ];

  if (target.deployMode === 'rollback') {
    tableRows.push(
      `| 切り戻し元 SHA | ${target.rollbackFromSha ? `\`${target.rollbackFromSha}\`` : '未記録'} |`,
      `| 切り戻し先 Version ID | ${target.rollbackToVersionId ? `\`${target.rollbackToVersionId}\`` : '未記録'} |`,
    );
  }

  tableRows.push(
    `| 配信時の公開前判定 | \`${target.preReleaseDecision}\` |`,
    `| 配信ステータス | ${deployLabel} |`,
    `| 通知時の判定 | ${observation.postDeployStatus} |`,
    `| Cloudflare 配信日時 | ${target.deployedAt ? `\`${target.deployedAt}\`` : '未記録'} |`,
    `| Cloudflare Version / Deployment ID | \`${target.cloudflareVersionId ?? '未記録'}\` / \`${target.cloudflareDeploymentId ?? '未記録'}\` |`,
    `| GitHub Deployment ID | ${target.githubDeploymentId !== null ? `\`#${target.githubDeploymentId}\`` : '未記録'} |`,
    `| 観測した公開 URL 稼働 SHA | ${extra.liveRunningSha ? `\`${extra.liveRunningSha}\`` : '未取得（確認時に照合）'} |`,
  );

  if (target.initialLiveProbeStatus === 'mismatch') {
    tableRows.push('| 配信直後の公開 SHA 観測 | 不一致（`probe=mismatch`） |');
  } else if (target.initialLiveProbeStatus === 'unknown') {
    tableRows.push('| 配信直後の公開 SHA 観測 | 未取得（`probe=unknown`） |');
  }

  const lines = [
    marker,
    `### 配信後確認（観点 18）待ち: \`${target.targetSha.slice(0, 7)}\`（\`${target.deployMode}\`）`,
    '',
    `本番配信イベント \`${target.deployEventId}\` の確認依頼です。公開環境で対象 SHA の稼働と観点 18 を確認してください。`,
    '',
    ...tableRows,
  ];

  const metadataAnomaly = resolveTargetMetadataAnomaly(target);
  if (metadataAnomaly) {
    lines.push(
      '',
      `> **警告（配信メタデータ異常）**: ${metadataAnomaly}。GitHub の登録時刻での代用は行っていないため、並び順や稼働版（Cloudflare Version / Deployment ID）を直接確認してください。`,
    );
  }

  if (target.initialLiveProbeStatus === 'mismatch') {
    lines.push(
      '',
      '> **警告（配信直後の公開 SHA 不一致）**: 配信（切り戻し）直後の公開 URL `/build-info.json` 観測で対象 SHA との不一致（`probe=mismatch`）が検出されました。現在の観測で一致していても、切り戻し直後の反映遅延やキャッシュ残留、稼働バージョンの不整合がなかったか観点 18 で必ず確認してください。',
    );
  } else if (target.initialLiveProbeStatus === 'unknown') {
    lines.push(
      '',
      '> **注意（配信直後の公開 SHA 未取得）**: 配信（切り戻し）直後の公開 URL `/build-info.json` 観測に失敗しました（`probe=unknown`）。現在の観測で一致していても、切り戻し後の公開サイト反映状況と稼働 SHA を観点 18 で必ず確認してください。',
    );
  }

  if (extra.liveRunningSha && extra.liveRunningSha !== target.targetSha) {
    lines.push(
      '',
      '> **警告（公開 SHA 不一致）**: 観測した公開 URL の稼働 SHA がこの配信の対象 SHA と一致していません。後続配信がある場合も、最新の実配信記録と現在の稼働 SHA を照合し、対象版の観点 18 の確認結果を区別して記録してください。',
    );
  }

  if (target.deployMode === 'rollback') {
    const versionNote = target.rollbackToVersionId
      ? `（Version ID: \`${target.rollbackToVersionId}\`）`
      : '';
    lines.push(
      '',
      `> 切り戻し確認の注意: この通知の配信イベント ID \`${target.deployEventId}\` は今回の切り戻し操作自体を識別します。公開 URL の \`/build-info.json\` は復元された切り戻し先バージョン${versionNote}の元のビルド時の情報を返すため、\`sha\` が復元対象の \`${target.targetSha}\` と一致していることを確認してください（ビルド日時等は復元先バージョンの元のビルド情報がそのまま表示されます）。`,
    );
  }

  if (pullRequests.length > 0 || hasIncompletePrList) {
    const heading = hasIncompletePrList
      ? pullRequests.length > 0
        ? `#### この配信に含まれる PR（一部のみ取得: ${pullRequests.length} 件、うち Dependabot ${dependabotCount} 件）`
        : '#### この配信に含まれる PR（一部または全件が未取得）'
      : `#### この配信に含まれる PR（${pullRequests.length} 件、うち Dependabot ${dependabotCount} 件）`;
    lines.push('', heading);
    if (hasIncompletePrList) {
      /** @type {string[]} */
      const warnings = [];
      if (historyError) {
        warnings.push(`履歴照会エラー: ${historyError}`);
      }
      if (lookupFailedCount > 0) {
        warnings.push(`PR 照会失敗: ${lookupFailedCount} コミット`);
      }
      if (truncatedCount > 0) {
        warnings.push(`上限により未照会: ${truncatedCount} コミット`);
      }
      const rangeRef = target.baseDeployedSha
        ? `${target.baseDeployedSha}..${target.targetSha}`
        : target.targetSha;
      lines.push(
        `> **注意（PR 一覧が不完全です）**: ${warnings.join(' / ')}。完全な一覧は \`git log --first-parent --oneline ${rangeRef}\` 等で直接確認してください。`,
      );
    }
    for (const pr of pullRequests) {
      const botNote =
        pr.authorLogin === 'dependabot[bot]' ? ' [Dependabot]' : '';
      lines.push(`- #${pr.number} ${pr.title}${botNote}`);
    }
  }

  lines.push(
    '',
    '#### 実施手順（`docs/release-checklist.md` 第 12 節・観点 18）',
    `- [ ] 公開 URL（${buildInfoUrl}）の \`sha\` が配信対象 SHA \`${target.targetSha}\` と一致していることを確認した`,
    '- [ ] ローカル環境とは独立したブラウザで、PC 幅とモバイル幅の両方から公開 URL を開いて確認した',
    '- [ ] 全章・付録・エラー逆引き・リファレンスの本文、コピーボタンで取得した文字列、検索、内部リンク・アンカー・画像・解答例、キャッシュ（旧版非表示）を確認した',
    '- [ ] 確認した URL・画面幅・確認日時・稼働 SHA・結果を版ごとの公開判定記録へ記入した',
    '',
    '#### 判定基準',
    '- 配信処理の成功だけでは `公開確認済み` にしません。',
    '- 配信失敗や未到達は `未配信`、到達後の観点 18 待ち・重点確認のみ・公開保留中の先行配信は `配信済み・未検証`、異常検出時は `配信済み・不合格` とします。',
    '- `公開前判定` が `公開可能` であり、同じ稼働 SHA で観点 18 の全項目に合格した場合のみ `公開確認済み` へ更新します。切り戻しで復旧した場合も、不合格だった候補の履歴は `配信済み・不合格` のまま残します。',
  );
  return lines.join('\n');
}

/** @returns {string} */
export function renderTrackingIssueBody() {
  return [
    TRACKING_ISSUE_MARKER,
    `# ${TRACKING_ISSUE_TITLE}`,
    '',
    'この Issue は実際の本番配信（通常配信・先行配信・再配信・切り戻し）1 回につき 1 件の観点 18 確認リマインドを集約して追跡します。',
    '未配信の `main` マージ（公開保留中の Dependabot 自動マージ等）に対しては通知を発行しません。',
  ].join('\n');
}

/**
 * @param {readonly IncludedPullRequest[] | IncludedPullRequestsResult | undefined} entry
 * @returns {{
 *   prs: readonly IncludedPullRequest[],
 *   lookupFailedCount: number,
 *   truncatedCount: number,
 *   historyError: string | null,
 * }}
 */
function normalizeIncludedPrsEntry(entry) {
  if (!entry) {
    return {
      prs: [],
      lookupFailedCount: 0,
      truncatedCount: 0,
      historyError: null,
    };
  }
  if (Array.isArray(entry)) {
    return {
      prs: entry,
      lookupFailedCount: 0,
      truncatedCount: 0,
      historyError: null,
    };
  }
  const result = /** @type {IncludedPullRequestsResult} */ (entry);
  return {
    prs: Array.isArray(result.prs) ? result.prs : [],
    lookupFailedCount:
      typeof result.lookupFailedCount === 'number' &&
      result.lookupFailedCount > 0
        ? result.lookupFailedCount
        : 0,
    truncatedCount:
      typeof result.truncatedCount === 'number' && result.truncatedCount > 0
        ? result.truncatedCount
        : 0,
    historyError:
      typeof result.historyError === 'string' &&
      result.historyError.trim().length > 0
        ? result.historyError.trim()
        : null,
  };
}

/**
 * 既存コメント（open/closed を含む全追跡 Issue の履歴）を確認し、
 * 未通知の実配信イベントだけに対する投稿計画（冪等）を返す。
 * @param {{
 *   targets: readonly DeploymentReminderTarget[],
 *   trackingIssueCandidates: readonly GitHubIssue[],
 *   trackingIssueComments?: readonly GitHubComment[],
 *   allTrackingIssueComments?: readonly GitHubComment[],
 *   historicalNotifiedKeys?: Iterable<string>,
 *   includedPrsByEventId?: Readonly<Record<string, readonly IncludedPullRequest[] | IncludedPullRequestsResult>>,
 *   liveRunningSha?: string | null,
 *   siteUrl?: string,
 *   botLogin?: string,
 * }} input
 * @returns {ReminderAction[]}
 */
export function planPostDeployReminders({
  targets,
  trackingIssueCandidates,
  trackingIssueComments = [],
  allTrackingIssueComments = [],
  historicalNotifiedKeys = [],
  includedPrsByEventId = {},
  liveRunningSha = null,
  siteUrl,
  botLogin = POST_DEPLOY_BOT_LOGIN,
}) {
  if (targets.length === 0) return [];

  if (trackingIssueCandidates.length > 1) {
    const nums = trackingIssueCandidates.map((i) => `#${i.number}`).join(', ');
    return [
      {
        kind: 'fail',
        message: `配信後確認の追跡 Issue が複数見つかりました（${nums}）。1 件に整理して再実行してください`,
      },
    ];
  }

  const alreadyNotified = collectAlreadyNotifiedKeys(
    [...trackingIssueComments, ...allTrackingIssueComments],
    botLogin,
  );
  for (const key of historicalNotifiedKeys) {
    alreadyNotified.add(key);
  }

  /** @type {Array<{ deployEventId: string, targetSha: string, body: string, metadataWarning?: string }>} */
  const pending = [];
  for (const target of targets) {
    const key = `${target.deployEventId}:${target.targetSha}`;
    if (alreadyNotified.has(key)) continue;
    alreadyNotified.add(key);
    const includedPrs = normalizeIncludedPrsEntry(
      includedPrsByEventId[target.deployEventId],
    );
    const metadataAnomaly = resolveTargetMetadataAnomaly(target);
    pending.push({
      deployEventId: target.deployEventId,
      targetSha: target.targetSha,
      body: renderReminderComment(target, {
        siteUrl,
        includedPullRequests: includedPrs.prs,
        lookupFailedCount: includedPrs.lookupFailedCount,
        truncatedCount: includedPrs.truncatedCount,
        historyError: includedPrs.historyError,
        liveRunningSha,
      }),
      ...(metadataAnomaly ? { metadataWarning: metadataAnomaly } : {}),
    });
  }

  if (pending.length === 0) return [];

  if (trackingIssueCandidates.length === 0) {
    return [
      {
        kind: 'create-tracking-issue',
        title: TRACKING_ISSUE_TITLE,
        body: renderTrackingIssueBody(),
        notifications: pending,
      },
    ];
  }

  const issueNumber = trackingIssueCandidates[0].number;
  return pending.map((item) => ({
    kind: 'comment-tracking-issue',
    issueNumber,
    deployEventId: item.deployEventId,
    targetSha: item.targetSha,
    body: item.body,
    ...(item.metadataWarning ? { metadataWarning: item.metadataWarning } : {}),
  }));
}
