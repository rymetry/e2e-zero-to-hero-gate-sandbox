#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fetchLiveDependabotPrContext } from './dependabot-fetch.mjs';
import { evaluateDependabotPolicy } from './lib/dependabot-policy.mjs';
import { collectPages } from './lib/pages.mjs';
import {
  DEFAULT_REQUIRED_CHECK_NAME,
  GITHUB_ACTIONS_APP_ID,
} from './lib/skill-sync-guard.mjs';

const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const GITHUB_ACTIONS_BOT_LOGIN = 'github-actions[bot]';

const ENABLE_AUTO_MERGE_MUTATION = `
mutation EnableDependabotAutoMerge($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
  enablePullRequestAutoMerge(input: {
    pullRequestId: $pullRequestId,
    mergeMethod: SQUASH,
    expectedHeadOid: $expectedHeadOid
  }) {
    pullRequest {
      autoMergeRequest {
        enabledAt
        mergeMethod
      }
    }
  }
}
`;

/** @param {string[]} args */
function ghRaw(args, input) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    input,
    maxBuffer: MAX_BUFFER_BYTES,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}

/** @param {string[]} args */
function ghJson(args, input) {
  return JSON.parse(ghRaw(args, input));
}

/**
 * @param {string} method
 * @param {string} path
 * @param {unknown} payload
 */
function ghSend(method, path, payload) {
  return ghJson(
    ['api', '--method', method, path, '--input', '-'],
    JSON.stringify(payload),
  );
}

/** @param {unknown} error */
function extractErrorText(error) {
  if (!error || typeof error !== 'object') return String(error);
  const stderr =
    'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
  const stdout =
    'stdout' in error && typeof error.stdout === 'string' ? error.stdout : '';
  const message =
    'message' in error && typeof error.message === 'string'
      ? error.message
      : '';
  return `${stderr}\n${stdout}\n${message}`;
}

/** @param {string[]} lines */
function appendStepSummary(lines) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY ?? '';
  if (!summaryPath) return;
  appendFileSync(summaryPath, `${lines.join('\n')}\n`);
}

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const stripped = token.slice(2);
    const eqIndex = stripped.indexOf('=');
    if (eqIndex !== -1) {
      flags[stripped.slice(0, eqIndex)] = stripped.slice(eqIndex + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[stripped] = next;
      i += 1;
    } else {
      flags[stripped] = true;
    }
  }
  return flags;
}

/**
 * 環境変数から自動マージの緊急停止状態を判定する。
 * @returns {{ paused: boolean, reason: string, detail: string }}
 */
function checkPausedStatus() {
  if (process.env.DEPENDABOT_AUTO_MERGE_PAUSED === 'true') {
    return {
      paused: true,
      reason: 'ENV_PAUSED',
      detail: 'DEPENDABOT_AUTO_MERGE_PAUSED=true により自動マージ停止中です',
    };
  }

  return {
    paused: false,
    reason: 'ACTIVE',
    detail: 'DEPENDABOT_AUTO_MERGE_PAUSED 未設定のため自動マージ有効です',
  };
}

/**
 * @param {string} repo
 * @param {string} headSha
 */
function fetchAllCheckRuns(repo, headSha) {
  const runs = [];
  for (let page = 1; ; page += 1) {
    const response = ghJson([
      'api',
      `repos/${repo}/commits/${headSha}/check-runs?per_page=100&page=${page}`,
    ]);
    const batch = Array.isArray(response?.check_runs)
      ? response.check_runs
      : [];
    runs.push(...batch);
    if (batch.length < 100) return runs;
  }
}

/**
 * 必須チェック `check`（GitHub Actions app_id=15368）が headSha で成功済みか検証する。
 * @param {{
 *   repo: string,
 *   headSha: string,
 * }} input
 * @returns {{ ok: boolean, message: string }}
 */
function verifyRequiredChecksGreen({ repo, headSha }) {
  const checkRuns = fetchAllCheckRuns(repo, headSha);
  const matchingCiRuns = checkRuns
    .filter(
      (run) =>
        run?.name === DEFAULT_REQUIRED_CHECK_NAME &&
        run?.app?.id === GITHUB_ACTIONS_APP_ID &&
        run?.head_sha === headSha,
    )
    .sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0));
  const latestCi = matchingCiRuns[0];
  if (latestCi?.status !== 'completed' || latestCi.conclusion !== 'success') {
    return {
      ok: false,
      message: `必須チェック ${DEFAULT_REQUIRED_CHECK_NAME} (app_id=${GITHUB_ACTIONS_APP_ID}) が success ではありません`,
    };
  }

  return {
    ok: true,
    message: `必須チェック ${DEFAULT_REQUIRED_CHECK_NAME} (app_id=${GITHUB_ACTIONS_APP_ID}) が success です`,
  };
}

/**
 * @param {string} repo
 * @param {number} prNumber
 * @param {string} headSha
 */
function ensureApprovalOnHead(repo, prNumber, headSha) {
  const reviews = collectPages((page) =>
    ghJson([
      'api',
      `repos/${repo}/pulls/${prNumber}/reviews?per_page=100&page=${page}`,
    ]),
  );
  const alreadyApproved = reviews.some(
    (review) =>
      review?.user?.login === GITHUB_ACTIONS_BOT_LOGIN &&
      review?.commit_id === headSha &&
      review?.state === 'APPROVED',
  );
  if (alreadyApproved) {
    console.log(
      `[approve] PR #${prNumber} (${headSha.slice(0, 7)}) はすでに承認済みです`,
    );
    return;
  }
  ghSend('POST', `repos/${repo}/pulls/${prNumber}/reviews`, {
    event: 'APPROVE',
    commit_id: headSha,
  });
  console.log(
    `[approve] PR #${prNumber} (${headSha.slice(0, 7)}) を承認しました`,
  );
}

function main() {
  const flags = parseArgs(process.argv.slice(2));
  const dryRun = flags['dry-run'] === true;
  const repo =
    (typeof flags.repo === 'string' ? flags.repo : '') ||
    process.env.GH_REPO ||
    process.env.GITHUB_REPOSITORY ||
    '';
  const prNumber = Number(
    (typeof flags.pr === 'string' ? flags.pr : '') ||
      process.env.PR_NUMBER ||
      '',
  );

  if (!repo) {
    throw new Error('GH_REPO または GITHUB_REPOSITORY を指定してください');
  }
  if (!Number.isInteger(prNumber) || prNumber < 1) {
    throw new Error(`PR_NUMBER が不正です: ${process.env.PR_NUMBER ?? ''}`);
  }

  const pauseStatus = checkPausedStatus();
  const context = fetchLiveDependabotPrContext(repo, prNumber);
  const policy = evaluateDependabotPolicy({
    pr: context.pr,
    commits: context.commits,
    changedFiles: context.changedFiles,
    diffTruncated: context.diffTruncated,
    repoFullName: context.repoFullName,
    ecosystemData: context.ecosystemData,
    resolvedTagShas: context.resolvedTagShas,
    paused: pauseStatus.paused,
  });

  console.log(
    JSON.stringify(
      {
        prNumber: context.pr.number,
        headSha: context.pr.headSha,
        dryRun,
        pauseStatus,
        policy,
      },
      null,
      2,
    ),
  );

  if (!policy.eligible) {
    console.log(
      `[skip] PR #${prNumber} は自動マージ対象外です: code=${policy.reasonCode} message=${policy.message}${pauseStatus.paused ? ` (${pauseStatus.reason}: ${pauseStatus.detail})` : ''}`,
    );
    appendStepSummary([
      `### Dependabot Auto-Merge: 対象外 (PR #${prNumber})`,
      '',
      `- 理由コード: \`${policy.reasonCode}\``,
      `- 詳細: ${policy.message}`,
      ...(pauseStatus.paused
        ? [`- 停止理由: \`${pauseStatus.reason}\` (${pauseStatus.detail})`]
        : []),
    ]);
    return;
  }

  const headSha = context.pr.headSha;
  if (dryRun) {
    console.log(
      `[dry-run] PR #${prNumber} (${headSha.slice(0, 7)}) は自動マージ対象です (${policy.reasonCode})`,
    );
    return;
  }

  ensureApprovalOnHead(repo, prNumber, headSha);

  if (context.pr.autoMerge !== null) {
    console.log(
      `[auto-merge] PR #${prNumber} はすでに自動マージが有効化されています`,
    );
    return;
  }

  let cleanStatusFallback = false;
  try {
    const graphqlResult = ghJson([
      'api',
      'graphql',
      '-f',
      `query=${ENABLE_AUTO_MERGE_MUTATION}`,
      '-f',
      `pullRequestId=${context.pr.nodeId}`,
      '-f',
      `expectedHeadOid=${headSha}`,
    ]);
    if (
      Array.isArray(graphqlResult?.errors) &&
      graphqlResult.errors.length > 0
    ) {
      const messages = graphqlResult.errors
        .map((entry) => entry?.message ?? '')
        .join('; ');
      if (/Pull request is in clean status/i.test(messages)) {
        cleanStatusFallback = true;
      } else {
        throw new Error(`enablePullRequestAutoMerge failed: ${messages}`);
      }
    }
  } catch (error) {
    const errorText = extractErrorText(error);
    if (/Pull request is in clean status/i.test(errorText)) {
      cleanStatusFallback = true;
    } else {
      throw error;
    }
  }

  if (!cleanStatusFallback) {
    console.log(
      `[auto-merge] PR #${prNumber} (${headSha.slice(0, 7)}) の自動マージ（SQUASH）を有効化しました`,
    );
    appendStepSummary([
      `### Dependabot Auto-Merge: 有効化済み (PR #${prNumber})`,
      '',
      `- 判定: \`${policy.reasonCode}\``,
      `- 対象 SHA: \`${headSha}\``,
    ]);
    return;
  }

  console.log(
    `[auto-merge] PR #${prNumber} は clean status のため必須チェックを再確認して直接 squash マージします`,
  );

  const livePr = ghJson(['api', `repos/${repo}/pulls/${prNumber}`]);
  if (
    livePr?.state !== 'open' ||
    livePr?.merged === true ||
    livePr?.draft === true ||
    livePr?.head?.sha !== headSha
  ) {
    console.log(
      `[skip] 直接マージ前の再確認で PR #${prNumber} の状態または head SHA が変化したため中止しました`,
    );
    return;
  }

  const checks = verifyRequiredChecksGreen({
    repo,
    headSha,
  });
  if (!checks.ok) {
    console.log(
      `[skip] 直接マージ前の必須チェック確認を満たさなかったため中止しました: ${checks.message}`,
    );
    return;
  }

  ghSend('PUT', `repos/${repo}/pulls/${prNumber}/merge`, {
    sha: headSha,
    merge_method: 'squash',
  });
  console.log(
    `[merge] PR #${prNumber} (${headSha.slice(0, 7)}) を squash マージしました`,
  );
  appendStepSummary([
    `### Dependabot Auto-Merge: マージ完了 (PR #${prNumber})`,
    '',
    `- 判定: \`${policy.reasonCode}\``,
    `- 対象 SHA: \`${headSha}\``,
  ]);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
