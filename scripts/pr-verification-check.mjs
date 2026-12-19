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
import { collectPages } from './lib/pages.mjs';
import {
  analyzeImpact,
  DEPLOY_RECORD_ENVIRONMENT,
  evaluateHoldIssueState,
  evaluateVerificationRecords,
  extractChapterMetadata,
  planVerificationGuide,
  selectLatestProductionDeploymentWithStatus,
} from './lib/pr-verification.mjs';

const CHAPTERS_DIR = new URL('../src/content/chapters/', import.meta.url);
const PR_FILES_LIMIT = 3000;
const COMPARE_FILES_LIMIT = 300;
const UNDEPLOYED_PR_LOOKUP_LIMIT = 20;

const HOLD_ISSUE_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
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

/** @param {number} commentId */
function deleteComment(commentId) {
  execFileSync(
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
  } catch {
    // ローカル実行等でリポジトリ名を解決できなくても PR ガイド更新自体は継続する。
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
 */
function fetchHoldIssueGraphql(owner, name, holdIssueNumber) {
  const response = gh([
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
  return response?.data?.repository?.issue ?? null;
}

/**
 * @param {string} owner
 * @param {string} name
 */
function fetchProductionDeploymentsGraphql(owner, name) {
  const deployments = [];
  /** @type {string | null} */
  let cursor = null;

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
    const response = gh(args);
    if (Array.isArray(response?.errors) && response.errors.length > 0) {
      const messages = response.errors
        .map((err) => err?.message ?? String(err))
        .join('; ');
      throw new Error(messages);
    }
    const connection = response?.data?.repository?.deployments;
    const nodes = Array.isArray(connection?.nodes) ? connection.nodes : [];
    for (const node of nodes) {
      if (!node) continue;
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
    if (!connection?.pageInfo?.hasNextPage || !connection.pageInfo.endCursor) {
      break;
    }
    cursor = connection.pageInfo.endCursor;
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
  /** @type {number | null} */
  let holdIssueNumber = null;
  /** @type {string | null} */
  let holdFetchError = null;

  const rawHoldNumber = (process.env.RELEASE_HOLD_ISSUE_NUMBER ?? '').trim();
  if (!rawHoldNumber) {
    holdFetchError = 'RELEASE_HOLD_ISSUE_NUMBER が未設定です';
  } else if (!/^\d+$/.test(rawHoldNumber) || Number(rawHoldNumber) <= 0) {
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
        const evaluated = evaluateHoldIssueState(issue, releaseOwners);
        holdState = evaluated.holdState;
        holdEventId = evaluated.holdEventId;
        holdIssueNumber = evaluated.holdIssueNumber ?? holdIssueNumber;
        holdFetchError = evaluated.holdFetchError;
      } catch (error) {
        holdState = '未取得';
        holdEventId = null;
        holdFetchError = `取得失敗: ${formatError(error)}`;
      }
    }
  }

  /** @type {string | null} */
  let lastDeployedSha = null;
  /** @type {string | null} */
  let lastDeployedAt = null;
  /** @type {string | null} */
  let deployFetchError = null;

  if (!repoInfo) {
    deployFetchError = 'リポジトリ名を解決できませんでした';
  } else {
    try {
      const deployments = fetchProductionDeploymentsGraphql(
        repoInfo.owner,
        repoInfo.name,
      );
      const latestResult =
        selectLatestProductionDeploymentWithStatus(deployments);
      if (!latestResult.ok) {
        deployFetchError = latestResult.error;
      } else if (latestResult.latest) {
        lastDeployedSha = latestResult.latest.sha;
        lastDeployedAt = latestResult.latest.deployedAt;
      }
    } catch (error) {
      deployFetchError = `取得失敗: ${formatError(error)}`;
    }
  }

  return {
    holdState,
    holdIssueNumber,
    holdEventId,
    holdFetchError,
    lastDeployedSha,
    lastDeployedAt,
    deployFetchError,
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
  return {
    status: rawFile.status ?? 'modified',
    path: rawFile.filename,
    previousPath: rawFile.previous_filename ?? null,
  };
}

/**
 * @param {string} lastDeployedSha
 * @param {string} baseSha
 */
function fetchUndeployedCumulativeBestEffort(lastDeployedSha, baseSha) {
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
    const compare = gh([
      'api',
      `repos/{owner}/{repo}/compare/${encodeURIComponent(lastDeployedSha)}...${encodeURIComponent(baseSha)}`,
    ]);
    const hasFilesArray = Array.isArray(compare?.files);
    const rawFiles = hasFilesArray ? compare.files : [];
    const undeployedCumulativeFiles = rawFiles.map(toDiffEntry);

    const rawCommits = Array.isArray(compare?.commits) ? compare.commits : [];
    const undeployedCommits = rawCommits
      .filter((commit) => typeof commit?.sha === 'string')
      .map((commit) => ({
        sha: commit.sha,
        subject: String(commit.commit?.message ?? '').split('\n', 1)[0],
      }));

    /** @type {'ok' | 'truncated'} */
    let cumulativeDiffStatus = 'ok';
    /** @type {string | null} */
    let cumulativeDiffErrorMessage = null;
    if (!hasFilesArray && compare?.status !== 'identical') {
      cumulativeDiffStatus = 'truncated';
      cumulativeDiffErrorMessage = `前回配信（${lastDeployedSha.slice(0, 7)}）から base までの Compare API 差分一覧が省略されました`;
    } else if (rawFiles.length >= COMPARE_FILES_LIMIT) {
      cumulativeDiffStatus = 'truncated';
      cumulativeDiffErrorMessage = `前回配信（${lastDeployedSha.slice(0, 7)}）から base までの Compare API 差分が ${COMPARE_FILES_LIMIT} 件上限に達しました`;
    }

    /** @type {Map<number, { number: number, title: string, authorLogin: string }>} */
    const prMap = new Map();
    const prLookupTruncated =
      undeployedCommits.length > UNDEPLOYED_PR_LOOKUP_LIMIT;
    let failedPrLookupCount = 0;
    for (const commit of undeployedCommits.slice(
      0,
      UNDEPLOYED_PR_LOOKUP_LIMIT,
    )) {
      try {
        const pulls = collectPages((page) =>
          gh([
            'api',
            `repos/{owner}/{repo}/commits/${commit.sha}/pulls?per_page=100&page=${page}`,
          ]),
        );
        for (const item of pulls) {
          if (item?.base?.ref !== 'main' || !item.merged_at) continue;
          prMap.set(item.number, {
            number: item.number,
            title: item.title ?? '',
            authorLogin: item.user?.login ?? 'unknown',
          });
        }
      } catch {
        failedPrLookupCount += 1;
      }
    }

    /** @type {string[]} */
    const lookupWarnings = [];
    if (prLookupTruncated) {
      lookupWarnings.push(
        `未配信コミットが ${undeployedCommits.length} 件あるため PR 照会を先頭 ${UNDEPLOYED_PR_LOOKUP_LIMIT} 件で打ち切りました`,
      );
    }
    if (failedPrLookupCount > 0) {
      lookupWarnings.push(
        `未配信コミットの PR 照会が ${failedPrLookupCount} 件失敗しました`,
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
      prLookupTruncated,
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
      cumulativeDiffErrorMessage: `前回配信（${lastDeployedSha.slice(0, 7)}）からの差分取得に失敗しました: ${formatError(error)}`,
    };
  }
}

/**
 * @param {number} prNumber
 * @param {{ chapterOrder: { slug: string, label: string }[], imageToChapters: Record<string, string[]> }} metadata
 * @param {boolean} dryRun
 * @param {ReturnType<typeof loadRepoReleaseStateBestEffort>} repoReleaseState
 */
function processPullRequest(prNumber, metadata, dryRun, repoReleaseState) {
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
  const prCommits = collectPages((page) =>
    gh([
      'api',
      `repos/{owner}/{repo}/pulls/${prNumber}/commits?per_page=100&page=${page}`,
    ]),
  );
  const prCommitShas = prCommits
    .map((commit) => commit?.sha)
    .filter((sha) => typeof sha === 'string');

  const evaluation = evaluateVerificationRecords({
    pr,
    comments,
    prCommitShas,
  });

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
    diffErrorMessage = formatError(error);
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
      diffErrorMessage = `前回記録（${evaluation.lastRecordedHeadSha}）からの差分取得に失敗しました: ${formatError(error)}`;
    }
  }

  const cumulative = repoReleaseState.lastDeployedSha
    ? fetchUndeployedCumulativeBestEffort(
        repoReleaseState.lastDeployedSha,
        pr.baseSha,
      )
    : {
        undeployedCumulativeFiles: [],
        undeployedCommits: [],
        undeployedPullRequests: [],
        failedPrLookupCount: 0,
        prLookupTruncated: false,
        cumulativeDiffStatus: /** @type {const} */ ('not-applicable'),
        cumulativeDiffErrorMessage: null,
      };

  const impact = analyzeImpact({
    prFiles,
    sinceLastReviewFiles,
    undeployedCumulativeFiles: cumulative.undeployedCumulativeFiles,
    diffStatus,
    diffErrorMessage,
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
    releaseOwners: repoReleaseState.releaseOwners,
    repoFullName: repoReleaseState.repoFullName,
    undeployedCommits: cumulative.undeployedCommits,
    undeployedPullRequests: cumulative.undeployedPullRequests,
    cumulativeDiffStatus: cumulative.cumulativeDiffStatus,
    cumulativeDiffErrorMessage: cumulative.cumulativeDiffErrorMessage,
  };

  const latestRawPr = gh(['api', `repos/{owner}/{repo}/pulls/${prNumber}`]);
  if (latestRawPr.state !== 'open') {
    console.log(
      `PR #${prNumber}: 処理中に state=${latestRawPr.state} へ変わったため書き込みをスキップします`,
    );
    return;
  }

  let plan = planVerificationGuide({
    pr,
    livePr: {
      baseSha: latestRawPr.base.sha,
      headSha: latestRawPr.head.sha,
    },
    comments,
    evaluation,
    impact,
    releaseContext,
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
    plan = planVerificationGuide({
      pr,
      livePr: {
        baseSha: freshPr.base.sha,
        headSha: freshPr.head.sha,
      },
      comments: freshComments,
      evaluation,
      impact,
      releaseContext,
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
    deleteComment(duplicateId);
    console.log(`  deleted duplicate bot comment #${duplicateId}`);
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

/** @param {string[]} args */
function main(args) {
  const { prNumber, allOpen, baseBranch, dryRun } = parseArgs(args);
  const metadata = loadChapterMetadata();
  const repoReleaseState = loadRepoReleaseStateBestEffort();

  if (prNumber !== null) {
    processPullRequest(prNumber, metadata, dryRun, repoReleaseState);
    return;
  }

  if (allOpen) {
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
        processPullRequest(openPr.number, metadata, dryRun, repoReleaseState);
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
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(formatError(error));
  process.exit(1);
}
