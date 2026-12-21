#!/usr/bin/env node
// GitHub Deployments（environment: sandbox-release-3207501 / schema: deploy-record-v2）の実配信成功履歴を基準に、
// 配信後の公開環境確認（第 12 節・観点 18）リマインドを単一追跡 Issue へ 1 件ずつ収束させる。

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { collectPages } from './lib/pages.mjs';
import {
  collectActualDeploymentTargets,
  collectAlreadyNotifiedKeys,
  DEPLOY_RECORD_ENVIRONMENT,
  findTrackingIssueCandidates,
  invalidTrackingIssue,
  isAllowedTrackingIssue,
  POST_DEPLOY_BOT_LOGIN,
  POST_DEPLOY_LABEL,
  planPostDeployReminders,
} from './lib/post-deploy-reminder.mjs';
import { apiFailure, resolveNextGraphqlCursor } from './lib/release-shared.mjs';

const INCLUDED_PR_LOOKUP_LIMIT = 50;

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

function gh(args, input) {
  return JSON.parse(
    execFileSync('gh', args, {
      encoding: 'utf8',
      input,
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
}

function send(method, path, payload) {
  return gh(
    ['api', '--method', method, path, '--input', '-'],
    JSON.stringify(payload),
  );
}

function git(args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

function resolveRepositoryNameWithOwner() {
  const fromEnv = (
    process.env.GH_REPO ||
    process.env.GITHUB_REPOSITORY ||
    ''
  ).trim();
  if (fromEnv?.includes('/')) {
    const [owner, name] = fromEnv.split('/', 2);
    if (owner && name) return { owner, name };
  }
  const viewed = gh(['repo', 'view', '--json', 'nameWithOwner']);
  const [owner, name] = String(viewed?.nameWithOwner ?? '').split('/', 2);
  if (!owner || !name) {
    throw new Error('対象リポジトリ（owner/repo）を特定できませんでした');
  }
  return { owner, name };
}

function resolveAllowedTrackingAuthors(botLogin, repoOwner) {
  const rawOwners = (process.env.RELEASE_OWNERS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const owners = rawOwners.length > 0 ? rawOwners : [repoOwner];
  return [...new Set([botLogin, ...owners])];
}

/**
 * @param {string} owner
 * @param {string} name
 * @param {(args: string[], input?: string) => any} [ghFn]
 */
export function fetchProductionReleaseDeployments(owner, name, ghFn = gh) {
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
      throw new Error(
        `GitHub GraphQL deployments 取得に失敗しました: ${messages}`,
      );
    }

    const connection = response?.data?.repository?.deployments;
    if (!connection || !Array.isArray(connection.nodes)) {
      throw new Error(
        'GitHub GraphQL deployments 応答に deployments.nodes が含まれていません',
      );
    }
    const nodes = connection.nodes;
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
 * @param {string | null} baseDeployedSha
 * @param {string} targetSha
 * @returns {{
 *   prs: Array<{ number: number, title: string, authorLogin: string }>,
 *   lookupFailedCount: number,
 *   truncatedCount: number,
 *   historyError: string | null,
 * }}
 */
function collectIncludedPrs(baseDeployedSha, targetSha) {
  if (!baseDeployedSha || baseDeployedSha === targetSha) {
    return {
      prs: [],
      lookupFailedCount: 0,
      truncatedCount: 0,
      historyError: null,
    };
  }
  let shas = [];
  try {
    execFileSync(
      'git',
      ['merge-base', '--is-ancestor', baseDeployedSha, targetSha],
      { stdio: 'ignore' },
    );
    const raw = git([
      'rev-list',
      '--first-parent',
      '--reverse',
      `${baseDeployedSha}..${targetSha}`,
    ]);
    shas = raw ? raw.split(/\r?\n/).filter(Boolean) : [];
  } catch (error) {
    return {
      prs: [],
      lookupFailedCount: 0,
      truncatedCount: 0,
      historyError: `前回実配信 SHA（${baseDeployedSha.slice(0, 7)}）から対象 SHA（${targetSha.slice(0, 7)}）までの git 履歴を照会できませんでした（${formatError(error)}）`,
    };
  }

  const targetShas = shas.slice(0, INCLUDED_PR_LOOKUP_LIMIT);
  const truncatedCount = Math.max(0, shas.length - targetShas.length);

  /** @type {Map<number, { number: number, title: string, authorLogin: string }>} */
  const prMap = new Map();
  let lookupFailedCount = 0;
  for (const sha of targetShas) {
    try {
      const pulls = collectPages((page) =>
        gh([
          'api',
          `repos/{owner}/{repo}/commits/${sha}/pulls?per_page=100&page=${page}`,
        ]),
      );
      for (const pr of pulls) {
        if (pr?.base?.ref !== 'main' || !pr.merged_at) continue;
        prMap.set(pr.number, {
          number: pr.number,
          title: pr.title ?? '',
          authorLogin: pr.user?.login ?? 'unknown',
        });
      }
    } catch (error) {
      console.warn(
        `[warn] ${sha} の PR 照会に失敗しました（${apiFailure(error)}）`,
      );
      lookupFailedCount += 1;
    }
  }
  return {
    prs: [...prMap.values()].sort((a, b) => a.number - b.number),
    lookupFailedCount,
    truncatedCount,
    historyError: null,
  };
}

async function fetchLiveRunningSha(siteUrl) {
  if (!siteUrl) return null;
  try {
    const response = await fetch(
      `${siteUrl.replace(/\/$/, '')}/build-info.json`,
      { headers: { 'cache-control': 'no-cache' } },
    );
    if (!response.ok) {
      console.warn(
        `[warn] 公開 SHA の取得に失敗しました（HTTP ${response.status}）`,
      );
      return null;
    }
    const data = await response.json();
    if (typeof data?.sha === 'string') return data.sha;
    console.warn('[warn] build-info.json に公開 SHA がありません');
  } catch (error) {
    console.warn(
      `[warn] 公開 SHA の取得に失敗しました（${apiFailure(error)}）`,
    );
  }
  return null;
}

/**
 * @template {{ deployEventId: string, targetSha: string }} T
 * @param {{ allowedAuthors: readonly string[], botLogin?: string, targets: readonly T[] }} input
 * @param {(args: string[], input?: string) => any} [ghFn]
 */
export function fetchTrackingHistory(
  { allowedAuthors, botLogin = POST_DEPLOY_BOT_LOGIN, targets },
  ghFn = gh,
) {
  const issues = collectPages((page) =>
    ghFn([
      'api',
      `repos/{owner}/{repo}/issues?state=all&per_page=100&page=${page}`,
    ]),
  );
  const trackingIssues = findTrackingIssueCandidates(issues, allowedAuthors);
  const openTrackingIssues = trackingIssues.filter(
    (issue) => issue.state === 'open',
  );
  const readComments = (issue) =>
    collectPages((page) =>
      ghFn([
        'api',
        `repos/{owner}/{repo}/issues/${issue.number}/comments?per_page=100&page=${page}`,
      ]),
    );
  const allTrackingIssueComments =
    openTrackingIssues.length > 1 ? [] : trackingIssues.flatMap(readComments);
  const alreadyNotified = collectAlreadyNotifiedKeys(
    allTrackingIssueComments,
    botLogin,
  );
  const unnotifiedTargets = targets.filter(
    (target) =>
      !alreadyNotified.has(`${target.deployEventId}:${target.targetSha}`),
  );

  // 編集で候補から外れた Issue の履歴は、投稿が必要なときだけ照合する。
  if (unnotifiedTargets.length && openTrackingIssues.length <= 1) {
    for (const issue of issues) {
      if (
        issue.comments === 0 ||
        trackingIssues.includes(issue) ||
        !isAllowedTrackingIssue(issue, allowedAuthors)
      )
        continue;
      if (collectAlreadyNotifiedKeys(readComments(issue), botLogin).size)
        throw invalidTrackingIssue(issue.number);
    }
  }
  return { openTrackingIssues, allTrackingIssueComments, unnotifiedTargets };
}

async function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const siteUrl = (process.env.SITE_URL ?? '').trim() || undefined;
  const botLogin =
    (process.env.POST_DEPLOY_BOT_LOGIN ?? '').trim() || POST_DEPLOY_BOT_LOGIN;

  const { owner, name } = resolveRepositoryNameWithOwner();
  const allowedTrackingAuthors = resolveAllowedTrackingAuthors(botLogin, owner);

  const githubDeployments = fetchProductionReleaseDeployments(owner, name);
  const targets = collectActualDeploymentTargets({ githubDeployments });

  for (const target of targets) {
    if (target.metadataWarning) {
      console.warn(
        `[warn] ${target.deployEventId} (${target.targetSha.slice(0, 7)}): ${target.metadataWarning}`,
      );
    }
    if (
      target.initialLiveProbeStatus === 'mismatch' ||
      target.initialLiveProbeStatus === 'unknown'
    ) {
      console.warn(
        `[warn] ${target.deployEventId} (${target.targetSha.slice(0, 7)}): 配信直後の公開 SHA 確認結果が ${target.initialLiveProbeStatus} です`,
      );
    }
  }

  console.log(`実配信対象イベント: ${targets.length} 件`);
  if (targets.length === 0) {
    console.log('投稿すべき配信後確認リマインドはありません');
    return;
  }

  const { openTrackingIssues, allTrackingIssueComments, unnotifiedTargets } =
    fetchTrackingHistory({
      allowedAuthors: allowedTrackingAuthors,
      botLogin,
      targets,
    });

  /** @type {Record<string, ReturnType<typeof collectIncludedPrs>>} */
  const includedPrsByEventId = {};
  for (const target of unnotifiedTargets) {
    if (target.deployMode === 'rollback') continue;
    includedPrsByEventId[target.deployEventId] = collectIncludedPrs(
      target.baseDeployedSha,
      target.targetSha,
    );
  }

  const liveRunningSha =
    unnotifiedTargets.length > 0 ? await fetchLiveRunningSha(siteUrl) : null;

  const actions = planPostDeployReminders({
    targets,
    trackingIssueCandidates: openTrackingIssues,
    allTrackingIssueComments,
    includedPrsByEventId,
    liveRunningSha,
    siteUrl,
    botLogin,
  });

  if (actions.length === 0) {
    console.log('未投稿の配信後確認リマインドはありません');
    return;
  }

  /** @type {string[]} */
  const failures = [];
  for (const action of actions) {
    if (action.kind === 'fail') {
      throw new Error(action.message);
    }
    if (action.kind === 'create-tracking-issue') {
      console.log(
        `create-tracking-issue: ${action.title} (notifications=${action.notifications.length})`,
      );
      if (dryRun) continue;
      let created;
      try {
        created = send('POST', 'repos/{owner}/{repo}/issues', {
          title: action.title,
          body: action.body,
          labels: [POST_DEPLOY_LABEL],
        });
      } catch (error) {
        failures.push(`追跡 Issue 作成失敗: ${formatError(error)}`);
        continue;
      }
      for (const item of action.notifications) {
        try {
          send(
            'POST',
            `repos/{owner}/{repo}/issues/${created.number}/comments`,
            {
              body: item.body,
            },
          );
        } catch (error) {
          failures.push(
            `追跡 Issue #${created.number} (${item.deployEventId}) 投稿失敗: ${formatError(error)}`,
          );
        }
      }
      continue;
    }

    console.log(
      `comment-tracking-issue #${action.issueNumber} (${action.deployEventId} / ${action.targetSha.slice(0, 7)})`,
    );
    if (dryRun) continue;
    try {
      send(
        'POST',
        `repos/{owner}/{repo}/issues/${action.issueNumber}/comments`,
        { body: action.body },
      );
    } catch (error) {
      failures.push(
        `追跡 Issue #${action.issueNumber} (${action.deployEventId}) 投稿失敗: ${formatError(error)}`,
      );
    }
  }

  if (failures.length > 0) {
    throw new Error(
      `一部の配信後確認リマインド投稿に失敗しました（${failures.length} 件）。再実行で未投稿分のみ補完します:\n${failures.join('\n')}`,
    );
  }
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectExecution) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(formatError(error));
    process.exit(1);
  });
}
