#!/usr/bin/env node
// PR の差分検証記録と変更差分から、PR 上の差分検証ガイドコメントを 1 件に保って作成・更新する。
//
//   node scripts/pr-verification-check.mjs --pr <番号>           指定した PR を確認・更新する
//   node scripts/pr-verification-check.mjs --all-open            main 向けの open PR を全件確認・更新する
//   node scripts/pr-verification-check.mjs --pr <番号> --dry-run 計画だけを表示し書き込まない
//
// 対象リポジトリは gh の既定（GH_REPO か、カレントディレクトリの remote）。

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fetchCompleteActionsList } from './actions-list.mjs';
import { fetchLiveDependabotPrContext } from './dependabot-fetch.mjs';
import { evaluateDependabotPolicy } from './lib/dependabot-policy.mjs';
import {
  GITHUB_ACTIONS_APP_ID,
  REQUIRED_CHECK_NAME,
  resolveExplicitDecisionTimestamp,
} from './lib/deploy-gate.mjs';
import { collectPages } from './lib/pages.mjs';
import {
  analyzeImpact,
  DEPLOY_RECORD_ENVIRONMENT,
  deriveGuideDeploymentState,
  evaluateHoldIssueState,
  evaluateVerificationRecords,
  extractChapterMetadata,
  isDependabotPr,
  planVerificationGuide,
  validateReferencedEvidenceComment,
} from './lib/pr-verification.mjs';
import {
  apiFailure,
  isGhHttpStatus,
  isSha40,
  matchesEvidenceRun,
  parseStrictIsoMs,
  resolveNextGraphqlCursor,
  verifyEvidenceComment,
} from './lib/release-shared.mjs';

const CHAPTERS_DIR = new URL('../src/content/chapters/', import.meta.url);
const PR_FILES_LIMIT = 3000;
const COMPARE_FILES_LIMIT = 300;
const MAX_CONSECUTIVE_LOOKUP_FAILURES = 3;

const HOLD_ISSUE_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    issue(number: $number) {
      number
      state
      stateReason
      author {
        login
      }
      timelineItems(last: 100, itemTypes: [CLOSED_EVENT]) {
        nodes {
          ... on ClosedEvent {
            id
            createdAt
            actor {
              login
            }
            closer {
              __typename
            }
          }
        }
      }
    }
  }
}
`;

const PRODUCTION_DEPLOYMENTS_QUERY = `
query($owner: String!, $name: String!, $environment: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    deployments(
      environments: [$environment]
      first: 100
      after: $cursor
      orderBy: { field: CREATED_AT, direction: DESC }
    ) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        databaseId
        commitOid
        environment
        payload
        createdAt
        latestStatus {
          state
          description
          createdAt
        }
      }
    }
  }
}
`;

/**
 * @param {string[]} args
 * @param {string} [input]
 */
function gh(args, input) {
  return JSON.parse(
    execFileSync('gh', args, {
      encoding: 'utf8',
      input,
      stdio: 'pipe',
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
}

/**
 * @param {'POST' | 'PATCH'} method
 * @param {string} path
 * @param {Record<string, unknown>} payload
 */
function send(method, path, payload) {
  return gh(
    ['api', '--method', method, path, '--input', '-'],
    JSON.stringify(payload),
  );
}

/**
 * @param {number} commentId
 * @param {typeof execFileSync} [execFn]
 * @returns {boolean}
 */
export function deleteComment(commentId, execFn = execFileSync) {
  try {
    execFn(
      'gh',
      [
        'api',
        '--method',
        'DELETE',
        `repos/{owner}/{repo}/issues/comments/${commentId}`,
      ],
      {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    return true;
  } catch (error) {
    if (isGhHttpStatus(error, 404)) {
      return false;
    }
    throw error;
  }
}

/** @param {unknown} error */
function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

function resolveRepositoryNameWithOwnerBestEffort() {
  const fromEnv = (
    process.env.GH_REPO ||
    process.env.GITHUB_REPOSITORY ||
    ''
  ).trim();
  if (fromEnv?.includes('/')) {
    const [owner, name] = fromEnv.split('/', 2);
    if (owner && name) return { owner, name };
  }
  try {
    const viewed = gh(['repo', 'view', '--json', 'nameWithOwner']);
    const [owner, name] = String(viewed?.nameWithOwner ?? '').split('/', 2);
    if (owner && name) return { owner, name };
  } catch (error) {
    console.warn(`リポジトリ名の取得失敗（${apiFailure(error)}）`);
  }
  return null;
}

/** @param {string | null} repoOwner */
function resolveReleaseOwners(repoOwner) {
  const raw = (process.env.RELEASE_OWNERS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (raw.length > 0) return raw;
  return repoOwner ? [repoOwner] : [];
}

/**
 * @param {string} owner
 * @param {string} name
 * @param {number} holdIssueNumber
 * @param {(args: string[], input?: string) => any} [ghFn]
 */
export function fetchHoldIssueGraphql(owner, name, holdIssueNumber, ghFn = gh) {
  const response = ghFn([
    'api',
    'graphql',
    '-f',
    `query=${HOLD_ISSUE_QUERY}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `name=${name}`,
    '-F',
    `number=${holdIssueNumber}`,
  ]);
  if (Array.isArray(response?.errors) && response.errors.length > 0) {
    const messages = response.errors
      .map((err) => err?.message ?? String(err))
      .join('; ');
    throw new Error(messages);
  }
  const repository = response?.data?.repository;
  const issue = repository?.issue ?? null;
  if (!issue) return null;
  return {
    ...issue,
    repo:
      typeof repository?.nameWithOwner === 'string'
        ? repository.nameWithOwner
        : '',
  };
}

/**
 * @param {string} owner
 * @param {string} name
 * @param {(args: string[], input?: string) => any} [ghFn]
 */
export function fetchProductionDeploymentsGraphql(owner, name, ghFn = gh) {
  const deployments = [];
  /** @type {string | null} */
  let cursor = null;
  /** @type {Set<string>} */
  const seenCursors = new Set();

  while (true) {
    const args = [
      'api',
      'graphql',
      '-f',
      `query=${PRODUCTION_DEPLOYMENTS_QUERY}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-f',
      `environment=${DEPLOY_RECORD_ENVIRONMENT}`,
    ];
    if (cursor !== null) {
      args.push('-f', `cursor=${cursor}`);
    }
    const response = ghFn(args);
    if (Array.isArray(response?.errors) && response.errors.length > 0) {
      const messages = response.errors
        .map((err) => err?.message ?? String(err))
        .join('; ');
      throw new Error(messages);
    }
    const connection = response?.data?.repository?.deployments;
    if (!connection || !Array.isArray(connection.nodes)) {
      throw new Error(
        'GitHub GraphQL deployments 応答に deployments.nodes が含まれていません',
      );
    }
    const nodes = connection.nodes;
    for (const node of nodes) {
      if (!node) throw new Error('GitHub Deployments に欠落があります');
      deployments.push({
        id: node.databaseId,
        sha: node.commitOid,
        environment: node.environment,
        latestState: node.latestStatus?.state ?? null,
        latestDescription: node.latestStatus?.description ?? null,
        latestStatusCreatedAt: node.latestStatus?.createdAt ?? null,
        payload: node.payload ?? null,
        createdAt: node.createdAt ?? null,
      });
    }
    const nextCursor = resolveNextGraphqlCursor(
      connection?.pageInfo,
      seenCursors,
      'GitHub Deployments',
    );
    if (nextCursor === null) {
      break;
    }
    cursor = nextCursor;
  }

  return deployments;
}

/**
 * 公開保留管理 Issue と本番配信履歴をベストエフォートで取得する。
 * 変数未設定や API 失敗時は「未取得」へフォールバックし、PR ガイド更新自体は絶対に失敗させない。
 */
function loadRepoReleaseStateBestEffort() {
  const repoInfo = resolveRepositoryNameWithOwnerBestEffort();
  const releaseOwners = resolveReleaseOwners(repoInfo?.owner ?? null);

  /** @type {'公開保留中' | '公開可能' | '未取得'} */
  let holdState = '未取得';
  /** @type {string | null} */
  let holdEventId = null;
  let holdReleasedAt = null;
  /** @type {number | null} */
  let holdIssueNumber = null;
  /** @type {string | null} */
  let holdFetchError = null;

  const rawHoldNumber = (process.env.RELEASE_HOLD_ISSUE_NUMBER ?? '').trim();
  if (!rawHoldNumber) {
    holdFetchError = 'RELEASE_HOLD_ISSUE_NUMBER が未設定です';
  } else if (
    !/^\d+$/.test(rawHoldNumber) ||
    Number(rawHoldNumber) <= 0 ||
    !Number.isSafeInteger(Number(rawHoldNumber))
  ) {
    holdFetchError = `RELEASE_HOLD_ISSUE_NUMBER が不正です（${rawHoldNumber}）`;
  } else {
    holdIssueNumber = Number(rawHoldNumber);
    if (!repoInfo) {
      holdFetchError = 'リポジトリ名を解決できませんでした';
    } else {
      try {
        const issue = fetchHoldIssueGraphql(
          repoInfo.owner,
          repoInfo.name,
          holdIssueNumber,
        );
        const evaluated = evaluateHoldIssueState(issue, releaseOwners, {
          expectedRepo: `${repoInfo.owner}/${repoInfo.name}`,
          expectedIssueNumber: holdIssueNumber,
        });
        holdState = evaluated.holdState;
        holdEventId = evaluated.holdEventId;
        holdReleasedAt = evaluated.holdEventId
          ? issue.timelineItems.nodes.at(-1).createdAt
          : null;
        holdIssueNumber = evaluated.holdIssueNumber ?? holdIssueNumber;
        holdFetchError = evaluated.holdFetchError;
      } catch (error) {
        holdState = '未取得';
        holdEventId = null;
        holdFetchError = `公開保留管理 Issue #${holdIssueNumber} の取得に失敗しました（${apiFailure(error)}）`;
        console.warn(holdFetchError, formatError(error));
      }
    }
  }

  /** @type {string | null} */
  let lastDeployedSha = null;
  /** @type {string | null} */
  let lastDeployedAt = null;
  /** @type {string | null} */
  let deployFetchError = null;
  let unresolvedDeployment = false;

  if (!repoInfo) {
    deployFetchError = 'リポジトリ名を解決できませんでした';
  } else {
    try {
      const deployments = fetchProductionDeploymentsGraphql(
        repoInfo.owner,
        repoInfo.name,
      );
      const state = deriveGuideDeploymentState(deployments);
      unresolvedDeployment = state.unresolved.length > 0;
      if (!state.ok) {
        deployFetchError = `本番配信記録が不正です（${state.reason}）`;
      } else if (state.lastDeployed) {
        lastDeployedSha = state.lastDeployed.sha;
        lastDeployedAt = state.lastDeployed.cfDeployedAt;
      }
    } catch (error) {
      deployFetchError = `本番配信履歴の取得に失敗しました（${apiFailure(error)}）`;
      console.warn(deployFetchError, formatError(error));
    }
  }

  // リポジトリと前回配信 SHA はこの実行中は固定。PR 本文や証跡は共有しない。
  const cumulativeByBase = new Map();
  return {
    cumulativeByBase,
    commitLookups: createCommitLookups(),
    ancestryByRecordedSha: new Map(),
    holdState,
    holdIssueNumber,
    holdEventId,
    holdReleasedAt,
    holdFetchError,
    lastDeployedSha,
    lastDeployedAt,
    deployFetchError,
    unresolvedDeployment,
    releaseOwners,
    repoFullName: repoInfo ? `${repoInfo.owner}/${repoInfo.name}` : null,
  };
}

function loadChapterMetadata() {
  const files = readdirSync(CHAPTERS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.mdx'))
    .map((entry) => ({
      slug: entry.name.slice(0, -'.mdx'.length),
      content: readFileSync(new URL(entry.name, CHAPTERS_DIR), 'utf8'),
    }));
  return extractChapterMetadata(files);
}

/**
 * @param {Record<string, any>} raw
 */
function toPrMeta(raw) {
  return {
    number: raw.number,
    baseSha: raw.base.sha,
    baseRef: raw.base.ref,
    headSha: raw.head.sha,
    mergeCandidateSha: raw.merge_commit_sha ?? null,
    user: {
      login: raw.user?.login ?? '',
      type: raw.user?.type ?? 'User',
    },
    authorAssociation: raw.author_association ?? 'NONE',
    body: raw.body ?? '',
  };
}

/**
 * @param {Record<string, any>} rawFile
 */
function toDiffEntry(rawFile) {
  if (
    !rawFile?.filename ||
    !rawFile.status ||
    (rawFile.status === 'renamed' && !rawFile.previous_filename)
  ) {
    throw new Error('差分ファイルのパスまたは変更種別が欠落しています');
  }
  return {
    status: rawFile.status,
    path: rawFile.filename,
    previousPath: rawFile.previous_filename ?? null,
  };
}

// 比較範囲が異なっても、同じコミットの成功・失敗はこの実行内で共有する。
function createCommitLookups() {
  return {
    bySha: new Map(),
    consecutiveFailures: 0,
    interruption: /** @type {string | null} */ (null),
  };
}

/**
 * @param {string} sha
 * @param {ReturnType<typeof createCommitLookups>} lookups
 * @param {typeof gh} ghFn
 */
function lookupCommitPrs(sha, lookups, ghFn) {
  if (lookups.bySha.has(sha)) return lookups.bySha.get(sha);
  if (lookups.interruption) return null;
  let result;
  try {
    const pulls = collectPages((page) =>
      ghFn([
        'api',
        `repos/{owner}/{repo}/commits/${sha}/pulls?per_page=100&page=${page}`,
      ]),
    );
    const merged = pulls.filter(
      (item) =>
        item?.base?.ref === 'main' &&
        item.merged_at &&
        Number.isSafeInteger(item.number) &&
        item.number > 0,
    );
    lookups.consecutiveFailures = 0;
    result = merged.length
      ? { pulls: merged }
      : {
          warning: `${sha} の PR 照会で main にマージ済みの PR が見つかりません`,
        };
  } catch (error) {
    const failure = apiFailure(error);
    result = { warning: `${sha} の PR 照会に失敗しました（${failure}）` };
    lookups.consecutiveFailures += 1;
    if (lookups.consecutiveFailures >= MAX_CONSECUTIVE_LOOKUP_FAILURES) {
      lookups.interruption = `${lookups.consecutiveFailures} 件連続で失敗したため PR 照会を中断しました（${failure}）`;
    }
  }
  lookups.bySha.set(sha, result);
  return result;
}

/**
 * @param {string} lastDeployedSha
 * @param {string} baseSha
 * @param {(args: string[], input?: string) => any} [ghFn]
 * @param {ReturnType<typeof createCommitLookups>} [lookups]
 */
export function fetchUndeployedCumulativeBestEffort(
  lastDeployedSha,
  baseSha,
  ghFn = gh,
  lookups = createCommitLookups(),
) {
  if (lastDeployedSha.toLowerCase() === baseSha.toLowerCase()) {
    return {
      undeployedCumulativeFiles: [],
      undeployedCommits: [],
      undeployedPullRequests: [],
      failedPrLookupCount: 0,
      prLookupTruncated: false,
      cumulativeDiffStatus: /** @type {const} */ ('not-applicable'),
      cumulativeDiffErrorMessage: null,
    };
  }

  try {
    const compare = ghFn([
      'api',
      `repos/{owner}/{repo}/compare/${encodeURIComponent(lastDeployedSha)}...${encodeURIComponent(baseSha)}`,
    ]);
    const hasFilesArray = Array.isArray(compare?.files);
    const rawFiles = hasFilesArray ? compare.files : [];
    const undeployedCumulativeFiles = rawFiles.map(toDiffEntry);

    const rawCommits = Array.isArray(compare?.commits) ? compare.commits : [];
    const undeployedCommits = rawCommits
      .filter((commit) => isSha40(commit?.sha))
      .map((commit) => ({
        sha: commit.sha,
        subject: String(commit.commit?.message ?? '').split('\n', 1)[0],
      }));

    /** @type {'ok' | 'truncated' | 'behind' | 'diverged'} */
    let cumulativeDiffStatus = 'ok';
    /** @type {string | null} */
    let cumulativeDiffErrorMessage = null;
    if (compare?.status === 'behind') {
      cumulativeDiffStatus = 'behind';
      cumulativeDiffErrorMessage = `比較元 base（${baseSha.slice(0, 7)}）が前回配信 SHA（${lastDeployedSha.slice(0, 7)}）より後方にあります（status=behind）`;
    } else if (compare?.status === 'diverged') {
      cumulativeDiffStatus = 'diverged';
      cumulativeDiffErrorMessage = `前回配信 SHA（${lastDeployedSha.slice(0, 7)}）と比較元 base（${baseSha.slice(0, 7)}）の履歴が分岐しています（status=diverged）`;
    } else if (!hasFilesArray && compare?.status !== 'identical') {
      cumulativeDiffStatus = 'truncated';
      cumulativeDiffErrorMessage = `前回配信（${lastDeployedSha.slice(0, 7)}）から base までの Compare API 差分一覧が省略されました`;
    } else if (rawFiles.length >= COMPARE_FILES_LIMIT) {
      cumulativeDiffStatus = 'truncated';
      cumulativeDiffErrorMessage = `前回配信（${lastDeployedSha.slice(0, 7)}）から base までの Compare API 差分が ${COMPARE_FILES_LIMIT} 件上限に達しました`;
    }

    /** @type {Map<number, { number: number, title: string, authorLogin: string }>} */
    const prMap = new Map();
    const prLookupTruncated =
      compare?.status !== 'ahead' ||
      undeployedCommits.length === 0 ||
      compare.total_commits !== undeployedCommits.length ||
      rawCommits.length !== undeployedCommits.length ||
      new Set(undeployedCommits.map((commit) => commit.sha)).size !==
        undeployedCommits.length;
    const lookupWarnings = [];
    let failedPrLookupCount = 0;
    let skipped = 0;
    for (const commit of undeployedCommits) {
      const lookup = lookupCommitPrs(commit.sha, lookups, ghFn);
      if (!lookup) {
        skipped += 1;
        continue;
      }
      if (lookup.warning) {
        failedPrLookupCount += 1;
        if (lookupWarnings.length < 3) lookupWarnings.push(lookup.warning);
        continue;
      }
      for (const item of lookup.pulls) {
        prMap.set(item.number, {
          number: item.number,
          title: item.title ?? '',
          authorLogin: item.user?.login ?? 'unknown',
        });
      }
    }
    if (failedPrLookupCount > lookupWarnings.length)
      lookupWarnings.push(
        `ほか ${failedPrLookupCount - lookupWarnings.length} 件の PR を確認できません`,
      );
    if (skipped > 0)
      lookupWarnings.push(`${lookups.interruption}。未照会 ${skipped} 件`);

    if (
      prLookupTruncated &&
      cumulativeDiffStatus !== 'behind' &&
      cumulativeDiffStatus !== 'diverged'
    ) {
      lookupWarnings.push(
        `Compare API のコミット一覧を確認できません（${undeployedCommits.length} 件取得、合計 ${compare?.total_commits ?? '不明'} 件）`,
      );
    }
    if (lookupWarnings.length > 0) {
      if (cumulativeDiffStatus === 'ok') {
        cumulativeDiffStatus = 'truncated';
      }
      const warningText = lookupWarnings.join('・');
      cumulativeDiffErrorMessage = cumulativeDiffErrorMessage
        ? `${cumulativeDiffErrorMessage}（${warningText}）`
        : warningText;
    }

    return {
      undeployedCumulativeFiles,
      undeployedCommits,
      undeployedPullRequests: [...prMap.values()].sort(
        (a, b) => a.number - b.number,
      ),
      failedPrLookupCount,
      prLookupTruncated: prLookupTruncated || skipped > 0,
      cumulativeDiffStatus,
      cumulativeDiffErrorMessage,
    };
  } catch (error) {
    return {
      undeployedCumulativeFiles: [],
      undeployedCommits: [],
      undeployedPullRequests: [],
      failedPrLookupCount: 0,
      prLookupTruncated: false,
      cumulativeDiffStatus: /** @type {const} */ ('error'),
      cumulativeDiffErrorMessage: `前回配信（${lastDeployedSha.slice(0, 7)}）からの差分取得に失敗しました（${apiFailure(error)}）`,
    };
  }
}

/**
 * PR 本文の `### 差分検証メモ` が参照している同一リポジトリのコメントおよび Actions run を照合する。
 * 参照がない場合は `{ status: 'none', reasons: [] }` を返し、ローカル要約のみのメモをそのまま許可する。
 * 同一 PR のコメントは既に取得済みの `prComments` から優先参照し、追加 API 呼び出しを行わない。
 * @param {{
 *   headSha: string,
 *   prNumber: number,
 *   evidenceRefs: ReadonlyArray<
 *     | { kind: 'comment', commentId: number, repo: string }
 *     | { kind: 'run', runId: number, repo: string }
 *   >,
 *   prComments?: readonly {
 *     id?: number | null,
 *     issue_url?: string | null,
 *     user?: { login?: string | null, type?: string | null } | null,
 *     body?: string | null,
 *     created_at?: string | null,
 *     updated_at?: string | null,
 *   }[],
 *   repoFullName?: string | null,
 *   releaseOwners?: readonly string[],
 *   ghFn?: (args: string[], input?: string) => any,
 * }} input
 * @returns {{
 *   status: 'none' | 'verified' | 'invalid' | 'unverified',
 *   reasons: string[],
 * }}
 */
export function verifyPrEvidenceReferences({
  headSha,
  prNumber,
  evidenceRefs,
  prComments = [],
  repoFullName = null,
  releaseOwners = [],
  ghFn = gh,
}) {
  if (!Array.isArray(evidenceRefs) || evidenceRefs.length === 0) {
    return { status: 'none', reasons: [] };
  }

  /** @type {Map<number, { id?: number | null, issue_url?: string | null, user?: { login?: string | null, type?: string | null } | null, body?: string | null, created_at?: string | null, updated_at?: string | null }>} */
  const prCommentsById = new Map();
  if (Array.isArray(prComments)) {
    for (const comment of prComments) {
      if (comment && Number.isInteger(comment.id)) {
        prCommentsById.set(/** @type {number} */ (comment.id), comment);
      }
    }
  }

  const normalizedRepo =
    typeof repoFullName === 'string' ? repoFullName.trim().toLowerCase() : '';
  /** @type {string[]} */
  const invalidReasons = [];
  /** @type {string[]} */
  const unverifiedReasons = [];

  for (const ref of evidenceRefs) {
    const normalizedRefRepo =
      typeof ref.repo === 'string' ? ref.repo.trim().toLowerCase() : '';
    if (
      normalizedRepo.length === 0 ||
      normalizedRefRepo.length === 0 ||
      normalizedRefRepo !== normalizedRepo
    ) {
      invalidReasons.push(
        `同一リポジトリ以外の参照 (${ref.repo}) は検証対象外です (EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE)`,
      );
      continue;
    }

    const apiRepo = /** @type {string} */ (repoFullName).trim();
    if (ref.kind === 'comment') {
      let comment = prCommentsById.get(ref.commentId);

      if (!comment) {
        try {
          comment = ghFn([
            'api',
            `repos/${apiRepo}/issues/comments/${ref.commentId}`,
          ]);
        } catch (error) {
          if (isGhHttpStatus(error, 404)) {
            invalidReasons.push(
              `参照コメント #issuecomment-${ref.commentId} が存在しないか削除済みです (EVIDENCE_COMMENT_MISSING)`,
            );
          } else {
            unverifiedReasons.push(
              `参照コメント #issuecomment-${ref.commentId} を照会できませんでした（${apiFailure(error)}）`,
            );
          }
          continue;
        }
      }

      if (!comment || typeof comment !== 'object') {
        invalidReasons.push(
          `参照コメント #issuecomment-${ref.commentId} が存在しないか削除済みです (EVIDENCE_COMMENT_MISSING)`,
        );
        continue;
      }

      const commentCheck = validateReferencedEvidenceComment({
        commentId: ref.commentId,
        authorLogin: comment.user?.login ?? '',
        body: comment.body ?? '',
        releaseOwners,
      });
      if (!commentCheck.ok) {
        if (commentCheck.unverified) {
          if (!unverifiedReasons.includes(commentCheck.reason)) {
            unverifiedReasons.push(commentCheck.reason);
          }
        } else {
          invalidReasons.push(commentCheck.reason);
        }
        continue;
      }
      if (!verifyEvidenceComment(comment, { prNumber, headSha }).ok) {
        invalidReasons.push(
          '参照コメントの PR・head SHA・公開前必須結果が一致しません',
        );
        continue;
      }

      const createdMs = parseStrictIsoMs(comment.created_at);
      const updatedMs = parseStrictIsoMs(comment.updated_at);
      if (createdMs === null || updatedMs === null) {
        const reason = `参照コメント #issuecomment-${ref.commentId} の作成・更新日時を確認できないため、編集履歴はマージ後の配信ゲートで確認されます`;
        if (!unverifiedReasons.includes(reason)) {
          unverifiedReasons.push(reason);
        }
      } else if (updatedMs !== createdMs) {
        const reason = `参照コメント #issuecomment-${ref.commentId} は編集済みのため、編集履歴はマージ後の配信ゲートで確認されます`;
        if (!unverifiedReasons.includes(reason)) {
          unverifiedReasons.push(reason);
        }
      }
      continue;
    }

    if (ref.kind === 'run') {
      let run;
      try {
        run = ghFn(['api', `repos/${apiRepo}/actions/runs/${ref.runId}`]);
      } catch (error) {
        if (isGhHttpStatus(error, 404)) {
          invalidReasons.push(
            `参照 Actions run #${ref.runId} が存在しません (EVIDENCE_RUN_MISSING)`,
          );
        } else {
          unverifiedReasons.push(
            `参照 Actions run #${ref.runId} を未照合（${apiFailure(error)}、マージ後の配信ゲートで確認されます）`,
          );
        }
        continue;
      }

      if (!run || typeof run !== 'object') {
        invalidReasons.push(
          `参照 Actions run #${ref.runId} が存在しません (EVIDENCE_RUN_MISSING)`,
        );
        continue;
      }

      if (run.status !== 'completed' || run.conclusion !== 'success') {
        invalidReasons.push(
          `参照 Actions run #${ref.runId} が成功完了していません (${run.status ?? 'unknown'}/${run.conclusion ?? 'none'})`,
        );
      } else if (!matchesEvidenceRun(run, apiRepo, headSha)) {
        invalidReasons.push(
          `参照 Actions run #${ref.runId} の対象が一致しません (EVIDENCE_RUN_TARGET_MISMATCH)`,
        );
      }
    }
  }

  return {
    status:
      invalidReasons.length > 0
        ? 'invalid'
        : unverifiedReasons.length > 0
          ? 'unverified'
          : 'verified',
    reasons: [...invalidReasons, ...unverifiedReasons],
  };
}

/** @param {unknown} type */
function graphqlFailure(type) {
  const code = [
    'FORBIDDEN',
    'NOT_FOUND',
    'RATE_LIMITED',
    'INTERNAL',
    'UNAUTHORIZED',
  ].find((value) => value === type);
  return code ? `GraphQL ${code}` : 'GraphQL エラー';
}

// gh は GraphQL の errors を標準出力に返しながら、非ゼロで終了することがある。
/** @param {unknown} error */
function auditFailure(error) {
  const cause = apiFailure(error);
  if (
    error &&
    typeof error === 'object' &&
    'stdout' in error &&
    typeof error.stdout === 'string' &&
    error.stdout
  ) {
    try {
      const response = JSON.parse(error.stdout);
      if (response?.errors?.length)
        return graphqlFailure(response.errors[0]?.type);
    } catch (parseError) {
      return `GraphQL ${cause}（${apiFailure(parseError)}）`;
    }
  }
  return `GraphQL ${cause}`;
}

/**
 * @param {Pick<import('./lib/pr-verification.mjs').PullRequestMeta, 'number' | 'baseSha' | 'headSha' | 'body'>} pr
 * @param {{ lastDeployedSha: string }} memo
 * @param {{ repoFullName: string | null, releaseOwners?: readonly string[], holdEventId?: string | null, holdReleasedAt: string | null }} repoState
 * @param {typeof gh} [ghFn]
 * @param {string} [observedAt]
 * @returns {{ ok: boolean, reason: string, decisionEstablishedAt?: string, decisionEstablishedMs?: number }}
 */
export function auditPrDecision(
  pr,
  memo,
  repoState,
  ghFn = gh,
  observedAt = new Date().toISOString(),
) {
  if (
    !repoState.repoFullName ||
    !repoState.holdEventId ||
    !repoState.releaseOwners?.length
  ) {
    return { ok: false, reason: 'AUDIT_UNAVAILABLE' };
  }
  const [owner, name] = repoState.repoFullName.split('/');
  try {
    const result = ghFn([
      'api',
      'graphql',
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `pr=${pr.number}`,
      '-f',
      `query=query($owner: String!, $name: String!, $pr: Int!) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $pr) {
            body createdAt lastEditedAt baseRefOid headRefOid author { login } editor { login }
            userContentEdits(last: 100) { totalCount nodes { createdAt deletedAt editor { login } diff } }
          }
        }
      }`,
    ]);
    if (result?.errors?.length) {
      return {
        ok: false,
        reason: `AUDIT_UNAVAILABLE: PR #${pr.number} ${graphqlFailure(result.errors[0]?.type)}`,
      };
    }
    const node = result?.data?.repository?.pullRequest;
    if (
      !node ||
      node.body !== pr.body ||
      node.baseRefOid !== pr.baseSha ||
      node.headRefOid !== pr.headSha ||
      !Array.isArray(node.userContentEdits?.nodes)
    ) {
      return { ok: false, reason: 'UNPROVABLE_EDIT_HISTORY' };
    }
    const audit = resolveExplicitDecisionTimestamp({
      repoFullName: repoState.repoFullName,
      body: node.body,
      createdAt: node.createdAt,
      lastEditedAt: node.lastEditedAt ?? null,
      mergedAt: observedAt,
      author: node.author?.login ?? null,
      editor: node.editor?.login ?? null,
      editsTotalCount: node.userContentEdits.totalCount,
      edits: node.userContentEdits.nodes.map((edit) => ({
        createdAt: edit.createdAt ?? null,
        deletedAt: edit.deletedAt ?? null,
        editor: edit.editor?.login ?? null,
        diff: edit.diff ?? null,
      })),
      owners: repoState.releaseOwners,
      expectedTuple: {
        holdEventId: repoState.holdEventId,
        baseSha: pr.baseSha,
        headSha: pr.headSha,
        lastDeployedSha: memo.lastDeployedSha,
      },
    });
    if (!audit.ok) return { ok: false, reason: audit.reason };
    const holdReleasedMs = parseStrictIsoMs(repoState.holdReleasedAt);
    if (
      holdReleasedMs === null ||
      audit.decisionEstablishedMs === undefined ||
      audit.decisionEstablishedMs <= holdReleasedMs
    ) {
      return { ok: false, reason: 'DECISION_BEFORE_HOLD_RELEASE' };
    }
    return audit;
  } catch (error) {
    return {
      ok: false,
      reason: `AUDIT_UNAVAILABLE: PR #${pr.number} ${auditFailure(error)}`,
    };
  }
}

/**
 * @param {string} headSha
 * @param {string} repo
 * @param {typeof gh} [ghFn]
 */
export function checkCurrentHead(headSha, repo, ghFn = gh) {
  try {
    const result = ghFn([
      'api',
      `repos/${repo}/commits/${headSha}/check-runs?check_name=${REQUIRED_CHECK_NAME}&per_page=100`,
    ]);
    const latest = (result?.check_runs ?? [])
      .filter(
        (run) =>
          run.name === REQUIRED_CHECK_NAME &&
          run.app?.id === GITHUB_ACTIONS_APP_ID &&
          run.head_sha === headSha,
      )
      .sort((a, b) => Number(b.id) - Number(a.id))[0];
    return latest?.status === 'completed' && latest.conclusion === 'success';
  } catch (error) {
    console.warn(
      `必須 CI の取得失敗（${repo}@${headSha}、${apiFailure(error)}）`,
    );
    return false;
  }
}

/**
 * @param {string} recorded
 * @param {string} live
 */
function compareRecordedDeployment(recorded, live) {
  try {
    const comparison = gh([
      'api',
      `repos/{owner}/{repo}/compare/${recorded}...${live}`,
    ]);
    if (
      comparison?.status === 'ahead' &&
      comparison?.merge_base_commit?.sha === recorded
    )
      return { recordedAncestorOfLive: true };
    if (comparison?.status === 'behind' || comparison?.status === 'diverged')
      return { recordedAncestorOfLive: false };
    return { recordedAncestryError: 'Compare API の祖先情報を確認できません' };
  } catch (error) {
    return {
      recordedAncestryError: `前回配信 SHA ${recorded} の比較に失敗しました（${apiFailure(error)}）`,
    };
  }
}

/**
 * @param {number} prNumber
 * @param {{ chapterOrder: { slug: string, label: string }[], imageToChapters: Record<string, string[]> }} metadata
 * @param {boolean} dryRun
 * @param {ReturnType<typeof loadRepoReleaseStateBestEffort>} repoReleaseState
 */
function processPullRequest(
  prNumber,
  metadata,
  dryRun,
  repoReleaseState,
  botLogin,
) {
  const rawPr = gh(['api', `repos/{owner}/{repo}/pulls/${prNumber}`]);
  if (rawPr.state !== 'open') {
    console.log(
      `PR #${prNumber}: state=${rawPr.state} のため更新をスキップします`,
    );
    return;
  }

  const pr = toPrMeta(rawPr);
  const comments = collectPages((page) =>
    gh([
      'api',
      `repos/{owner}/{repo}/issues/${prNumber}/comments?per_page=100&page=${page}`,
    ]),
  );
  const resolvedRepo = repoReleaseState.repoFullName;
  pr.repoFullName = resolvedRepo;
  const evaluation = evaluateVerificationRecords({ pr, comments });

  /** @type {{ status: string, path: string, previousPath: string | null }[]} */
  let prFiles = [];
  /** @type {'ok' | 'truncated' | 'error'} */
  let diffStatus = 'ok';
  /** @type {string | null} */
  let diffErrorMessage = null;

  try {
    const rawFiles = collectPages((page) =>
      gh([
        'api',
        `repos/{owner}/{repo}/pulls/${prNumber}/files?per_page=100&page=${page}`,
      ]),
    );
    prFiles = rawFiles.map(toDiffEntry);
    if (
      (typeof rawPr.changed_files === 'number' &&
        rawFiles.length < rawPr.changed_files) ||
      rawFiles.length >= PR_FILES_LIMIT
    ) {
      diffStatus = 'truncated';
      diffErrorMessage = `PR 差分が ${rawFiles.length} 件で打ち切られました（changed_files=${rawPr.changed_files ?? '不明'}）`;
    }
  } catch (error) {
    diffStatus = 'error';
    diffErrorMessage = `PR #${prNumber} の変更差分を取得できませんでした（${apiFailure(error)}）`;
  }

  /** @type {{ status: string, path: string, previousPath: string | null }[]} */
  let sinceLastReviewFiles = [];
  if (
    evaluation.status === 'stale-head' &&
    evaluation.lastRecordedHeadSha &&
    diffStatus !== 'error'
  ) {
    try {
      const compare = gh([
        'api',
        `repos/{owner}/{repo}/compare/${encodeURIComponent(evaluation.lastRecordedHeadSha)}...${encodeURIComponent(pr.headSha)}`,
      ]);
      const hasFilesArray = Array.isArray(compare?.files);
      const rawCompareFiles = hasFilesArray ? compare.files : [];
      sinceLastReviewFiles = rawCompareFiles.map(toDiffEntry);
      if (!hasFilesArray && compare?.status !== 'identical') {
        diffStatus = 'truncated';
        diffErrorMessage = `前回記録（${evaluation.lastRecordedHeadSha}）からの Compare API 差分一覧が省略されました`;
      } else if (rawCompareFiles.length >= COMPARE_FILES_LIMIT) {
        diffStatus = 'truncated';
        diffErrorMessage = `前回記録（${evaluation.lastRecordedHeadSha}）からの Compare API 差分が ${COMPARE_FILES_LIMIT} 件上限に達しました`;
      }
    } catch (error) {
      diffStatus = 'error';
      diffErrorMessage = `前回記録（${evaluation.lastRecordedHeadSha}）からの差分取得に失敗しました（${apiFailure(error)}）`;
    }
  }

  const { cumulativeByBase, lastDeployedSha, deployFetchError } =
    repoReleaseState;
  if (!cumulativeByBase.has(pr.baseSha)) {
    cumulativeByBase.set(
      pr.baseSha,
      lastDeployedSha
        ? fetchUndeployedCumulativeBestEffort(
            lastDeployedSha,
            pr.baseSha,
            gh,
            repoReleaseState.commitLookups,
          )
        : {
            undeployedCumulativeFiles: [],
            undeployedCommits: [],
            undeployedPullRequests: [],
            cumulativeDiffStatus: deployFetchError ? 'error' : 'not-applicable',
            cumulativeDiffErrorMessage: deployFetchError,
          },
    );
  }
  const cumulative = cumulativeByBase.get(pr.baseSha);

  const impact = analyzeImpact({
    prFiles,
    sinceLastReviewFiles,
    undeployedCumulativeFiles: cumulative.undeployedCumulativeFiles,
    diffStatus,
    diffErrorMessage,
    cumulativeDiffStatus: cumulative.cumulativeDiffStatus,
    cumulativeDiffErrorMessage: cumulative.cumulativeDiffErrorMessage,
    chapterOrder: metadata.chapterOrder,
    imageToChapters: metadata.imageToChapters,
  });

  const releaseContext = {
    holdState: repoReleaseState.holdState,
    holdIssueNumber: repoReleaseState.holdIssueNumber,
    holdEventId: repoReleaseState.holdEventId,
    holdFetchError: repoReleaseState.holdFetchError,
    lastDeployedSha: repoReleaseState.lastDeployedSha,
    lastDeployedAt: repoReleaseState.lastDeployedAt,
    deployFetchError: repoReleaseState.deployFetchError,
    unresolvedDeployment: repoReleaseState.unresolvedDeployment,
    releaseOwners: repoReleaseState.releaseOwners,
    repoFullName: repoReleaseState.repoFullName,
    undeployedCommits: cumulative.undeployedCommits,
    undeployedPullRequests: cumulative.undeployedPullRequests,
    cumulativeDiffStatus: cumulative.cumulativeDiffStatus,
    cumulativeDiffErrorMessage: cumulative.cumulativeDiffErrorMessage,
  };

  const dependabot = isDependabotPr(pr);
  if (dependabot && resolvedRepo) {
    try {
      const context = fetchLiveDependabotPrContext(resolvedRepo, prNumber);
      if (
        context.pr.baseSha !== pr.baseSha ||
        context.pr.headSha !== pr.headSha
      ) {
        console.warn(
          `PR #${prNumber} の依存更新の照合中に base または head が変わりました`,
        );
        return;
      }
      releaseContext.dependabotPolicy = evaluateDependabotPolicy(context);
    } catch (error) {
      console.warn(
        `PR #${prNumber} の依存更新の取得失敗（${apiFailure(error)}）`,
      );
    }
  }
  const parsedPrMemo = dependabot ? null : evaluation.parsedMemo;
  const evidenceRefs = parsedPrMemo?.ok ? parsedPrMemo.memo.evidenceRefs : [];
  if (parsedPrMemo?.ok && resolvedRepo && repoReleaseState.holdReleasedAt) {
    pr.audit = auditPrDecision(pr, parsedPrMemo.memo, repoReleaseState);
    pr.requiredCheckPassed = checkCurrentHead(pr.headSha, resolvedRepo);
    const recorded = parsedPrMemo.memo.lastDeployedSha;
    if (
      pr.audit.ok &&
      lastDeployedSha &&
      isSha40(recorded) &&
      recorded !== lastDeployedSha
    ) {
      const { ancestryByRecordedSha } = repoReleaseState;
      if (!ancestryByRecordedSha.has(recorded)) {
        ancestryByRecordedSha.set(
          recorded,
          compareRecordedDeployment(recorded, lastDeployedSha),
        );
      }
      Object.assign(releaseContext, ancestryByRecordedSha.get(recorded));
    }
  }
  const evidenceVerification = verifyPrEvidenceReferences({
    headSha: pr.headSha,
    prNumber,
    evidenceRefs,
    prComments: comments,
    repoFullName: resolvedRepo,
    releaseOwners: repoReleaseState.releaseOwners,
    ghFn: gh,
  });

  const latestRawPr = gh(['api', `repos/{owner}/{repo}/pulls/${prNumber}`]);
  if (latestRawPr.state !== 'open') {
    console.log(
      `PR #${prNumber}: 処理中に state=${latestRawPr.state} へ変わったため書き込みをスキップします`,
    );
    return;
  }

  let plan = planVerificationGuide({
    pr,
    botLogin,
    prAuthor: pr.user?.login ?? null,
    livePr: toPrMeta(latestRawPr),
    comments,
    evaluation,
    impact,
    releaseContext,
    evidenceVerification,
  });

  if (plan.kind === 'create' && !dryRun) {
    // check-pr と check-all の競合による重複コメント作成を抑えるため、POST 直前にコメント一覧を再取得して計画を作り直す。
    const freshComments = collectPages((page) =>
      gh([
        'api',
        `repos/{owner}/{repo}/issues/${prNumber}/comments?per_page=100&page=${page}`,
      ]),
    );
    const freshPr = gh(['api', `repos/{owner}/{repo}/pulls/${prNumber}`]);
    if (freshPr.state !== 'open') {
      console.log(
        `PR #${prNumber}: 処理中に state=${freshPr.state} へ変わったため書き込みをスキップします`,
      );
      return;
    }
    const freshEvidenceVerification = verifyPrEvidenceReferences({
      headSha: pr.headSha,
      prNumber,
      evidenceRefs,
      prComments: freshComments,
      repoFullName: resolvedRepo,
      releaseOwners: repoReleaseState.releaseOwners,
      ghFn: gh,
    });
    plan = planVerificationGuide({
      pr,
      botLogin,
      prAuthor: pr.user?.login ?? null,
      livePr: toPrMeta(freshPr),
      comments: freshComments,
      evaluation,
      impact,
      releaseContext,
      evidenceVerification: freshEvidenceVerification,
    });
  }

  if (plan.kind === 'noop') {
    console.log(
      `PR #${prNumber}: 変更なし（status=${evaluation.status}, reason=${plan.reason}）`,
    );
    return;
  }

  const deleteIds =
    'deleteCommentIds' in plan && Array.isArray(plan.deleteCommentIds)
      ? plan.deleteCommentIds
      : [];

  if (plan.kind === 'consolidate') {
    console.log(
      `PR #${prNumber}: consolidate comment #${plan.commentId}（status=${evaluation.status}, 重複削除=${deleteIds.map((id) => `#${id}`).join(', ')}）`,
    );
    if (dryRun) {
      return;
    }
  } else {
    const firstMarkerLine = plan.body.split('\n', 1)[0];
    const deleteSuffix =
      deleteIds.length > 0
        ? `, 重複削除=${deleteIds.map((id) => `#${id}`).join(', ')}`
        : '';
    console.log(
      `PR #${prNumber}: ${plan.kind}${plan.kind === 'edit' ? ` comment #${plan.commentId}` : ''}（status=${evaluation.status}, ${plan.body.length} 文字${deleteSuffix}）\n  ${firstMarkerLine}`,
    );
    if (dryRun) {
      console.log(plan.body);
      return;
    }

    if (plan.kind === 'create') {
      const created = send(
        'POST',
        `repos/{owner}/{repo}/issues/${prNumber}/comments`,
        { body: plan.body },
      );
      console.log(`  ${created.html_url}`);
    } else {
      const updated = send(
        'PATCH',
        `repos/{owner}/{repo}/issues/comments/${plan.commentId}`,
        { body: plan.body },
      );
      console.log(`  ${updated.html_url}`);
    }
  }

  for (const duplicateId of deleteIds) {
    const deleted = deleteComment(duplicateId);
    console.log(
      deleted
        ? `  deleted duplicate bot comment #${duplicateId}`
        : `  duplicate bot comment #${duplicateId} was already deleted (HTTP 404)`,
    );
  }
}

/**
 * @param {string[]} args
 */
function parseArgs(args) {
  let prNumber = null;
  let allOpen = false;
  let baseBranch = 'main';
  let dryRun = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--pr') {
      const value = args[i + 1];
      if (!value || !/^\d+$/.test(value) || Number(value) <= 0) {
        throw new Error('--pr には正の整数の PR 番号を指定してください');
      }
      prNumber = Number(value);
      i += 1;
    } else if (arg === '--all-open') {
      allOpen = true;
    } else if (arg === '--base') {
      const value = args[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--base にはブランチ名を指定してください');
      }
      baseBranch = value;
      i += 1;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else {
      throw new Error(`不明な引数です: ${arg}`);
    }
  }

  if ((prNumber !== null && allOpen) || (prNumber === null && !allOpen)) {
    throw new Error(
      '--pr <番号> または --all-open のいずれか一方を指定してください',
    );
  }

  return { prNumber, allOpen, baseBranch, dryRun };
}

function skippedScheduledDeploy() {
  if (process.env.GITHUB_EVENT_NAME !== 'workflow_run') return false;
  let run;
  try {
    run = JSON.parse(
      readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'),
    ).workflow_run;
    if (
      run?.path !== '.github/workflows/deploy-production.yml' ||
      run.event !== 'schedule' ||
      run.conclusion !== 'success' ||
      !Number.isSafeInteger(run.id) ||
      !Number.isSafeInteger(run.run_attempt)
    )
      return false;
    const jobs = fetchCompleteActionsList(
      (page) => {
        const result = gh([
          'api',
          `repos/{owner}/{repo}/actions/runs/${run.id}/jobs?per_page=100&page=${page}`,
        ]);
        if (!Number.isSafeInteger(result?.total_count))
          throw new Error('jobs の total_count がありません');
        return result;
      },
      'jobs',
      '定期配信ジョブ',
    );
    const deploy = jobs.filter((job) => job.name === 'deploy');
    if (
      deploy.length !== 1 ||
      deploy[0].run_id !== run.id ||
      deploy[0].run_attempt !== run.run_attempt ||
      deploy[0].status !== 'completed'
    ) {
      throw new Error('対象の deploy ジョブの完了を確認できません');
    }
    return deploy[0].conclusion === 'skipped';
  } catch (error) {
    console.warn(
      `定期配信 run #${run?.id ?? '不明'} のジョブ照合失敗。全件再確認します（${apiFailure(error)}）`,
      formatError(error),
    );
    return false;
  }
}

/** @param {string[]} args */
function main(args) {
  const { prNumber, allOpen, baseBranch, dryRun } = parseArgs(args);
  if (allOpen && skippedScheduledDeploy()) {
    console.log(
      '定期配信の deploy ジョブはスキップされたため全件再確認を省きます',
    );
    return;
  }
  const metadata = loadChapterMetadata();
  const repoReleaseState = loadRepoReleaseStateBestEffort();
  const botLogin =
    dryRun || process.env.GITHUB_ACTIONS === 'true'
      ? 'github-actions[bot]'
      : gh(['api', 'user']).login;
  if (typeof botLogin !== 'string' || !botLogin.trim()) {
    throw new Error('ガイドコメントの投稿者を取得できませんでした');
  }

  if (prNumber !== null) {
    processPullRequest(prNumber, metadata, dryRun, repoReleaseState, botLogin);
  } else if (allOpen) {
    const openPrs = collectPages((page) =>
      gh([
        'api',
        `repos/{owner}/{repo}/pulls?state=open&base=${encodeURIComponent(baseBranch)}&per_page=100&page=${page}`,
      ]),
    );
    if (openPrs.length === 0) {
      console.log(`${baseBranch} 向けの open PR はありません`);
      return;
    }
    /** @type {string[]} */
    const failures = [];
    for (const openPr of openPrs) {
      try {
        processPullRequest(
          openPr.number,
          metadata,
          dryRun,
          repoReleaseState,
          botLogin,
        );
      } catch (error) {
        const message = formatError(error);
        console.error(`PR #${openPr.number}: 処理に失敗しました: ${message}`);
        failures.push(`#${openPr.number}: ${message}`);
      }
    }
    if (failures.length > 0) {
      throw new Error(`一部の PR の処理に失敗しました: ${failures.join('; ')}`);
    }
  }
  if (repoReleaseState.commitLookups.interruption)
    throw new Error(repoReleaseState.commitLookups.interruption);
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectExecution) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(formatError(error));
    process.exit(1);
  }
}
