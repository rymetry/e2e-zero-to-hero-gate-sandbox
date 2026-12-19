#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fetchLiveDependabotPrContext as defaultFetchLiveDependabotPrContext } from './dependabot-fetch.mjs';
import {
  DEPENDABOT_LOGIN,
  evaluateDependabotPolicy,
} from './lib/dependabot-policy.mjs';
import {
  DEFAULT_REQUIRED_CHECK_NAME,
  GITHUB_ACTIONS_APP_ID,
} from './lib/skill-sync-guard.mjs';

const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const GITHUB_ACTIONS_BOT_LOGIN = 'github-actions[bot]';
const WORKFLOW_FILE = 'dependabot-auto-merge.yml';
const PAUSED_VAR_NAME = 'DEPENDABOT_AUTO_MERGE_PAUSED';

export const ENABLE_AUTO_MERGE_MUTATION = `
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

export const DISABLE_AUTO_MERGE_MUTATION = `
mutation DisableDependabotAutoMerge($pullRequestId: ID!) {
  disablePullRequestAutoMerge(input: {
    pullRequestId: $pullRequestId
  }) {
    pullRequest {
      id
      autoMergeRequest {
        enabledAt
        mergeMethod
      }
    }
  }
}
`;

export const READ_AUTO_MERGE_STATE_QUERY = `
query ReadDependabotAutoMergeState($owner: String!, $name: String!, $prNumber: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $prNumber) {
      id
      autoMergeRequest {
        enabledAt
        mergeMethod
      }
    }
  }
}
`;

const LIST_OPEN_PULL_REQUESTS_QUERY = `
query ListOpenPullRequestsAutoMerge($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: [OPEN], first: 100, after: $cursor) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        number
        author {
          __typename
          login
        }
        autoMergeRequest {
          enabledAt
          mergeMethod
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
function defaultGhRaw(args, input) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    input,
    maxBuffer: MAX_BUFFER_BYTES,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}

/**
 * @param {string[]} args
 * @param {string} [input]
 */
function defaultGhJson(args, input) {
  return JSON.parse(defaultGhRaw(args, input));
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

/**
 * @param {unknown} error
 * @param {number} statusCode
 */
function isHttpStatusError(error, statusCode) {
  if (
    error &&
    typeof error === 'object' &&
    'status' in error &&
    error.status === statusCode
  ) {
    return true;
  }
  const text = extractErrorText(error);
  return (
    text.includes(`HTTP ${statusCode}`) ||
    text.includes(`"status":"${statusCode}"`) ||
    text.includes(`"status": "${statusCode}"`) ||
    (statusCode === 404 && text.includes('404 Not Found')) ||
    (statusCode === 403 && text.includes('403 Forbidden'))
  );
}

/** @param {string} text */
function isAutoMergeNotEnabledMessage(text) {
  return /auto[\s-]?merge is not enabled/i.test(text);
}

/** @param {unknown} author */
function isDependabotGraphqlAuthor(author) {
  if (!author || typeof author !== 'object') return false;
  const record = /** @type {Record<string, unknown>} */ (author);
  const login = typeof record.login === 'string' ? record.login : '';
  const typeName =
    typeof record.__typename === 'string' ? record.__typename : '';
  if (login === DEPENDABOT_LOGIN) return true;
  return typeName === 'Bot' && login === 'dependabot';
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
 * 環境変数・ワークフロー状態・リポジトリ変数のライブ参照から緊急停止状態を判定する。
 * 想定外の取得エラーは安全側（paused: true / PAUSE_STATUS_UNKNOWN）へ倒す。
 * @param {{
 *   repo: string,
 *   envPaused?: string,
 *   ghJson?: (args: string[], input?: string) => any,
 *   warn?: (...args: unknown[]) => void,
 * }} input
 * @returns {{ paused: boolean, reason: string, detail: string }}
 */
export function checkLivePausedStatus({
  repo,
  envPaused = '',
  ghJson = defaultGhJson,
  warn = console.warn,
}) {
  if (envPaused.trim() === 'true') {
    return {
      paused: true,
      reason: 'ENV_PAUSED',
      detail: `${PAUSED_VAR_NAME}=true により自動マージ停止中です`,
    };
  }

  let workflow;
  try {
    workflow = ghJson([
      'api',
      `repos/${repo}/actions/workflows/${WORKFLOW_FILE}`,
    ]);
  } catch (error) {
    return {
      paused: true,
      reason: 'PAUSE_STATUS_UNKNOWN',
      detail: `ワークフロー状態のライブ確認に失敗したため安全側で停止します: ${extractErrorText(error).trim()}`,
    };
  }

  if (typeof workflow?.state !== 'string') {
    return {
      paused: true,
      reason: 'PAUSE_STATUS_UNKNOWN',
      detail: 'ワークフロー状態の応答形式が不正なため安全側で停止します',
    };
  }
  if (workflow.state !== 'active') {
    return {
      paused: true,
      reason: 'WORKFLOW_DISABLED',
      detail: `ワークフロー ${WORKFLOW_FILE} が無効化されています (state=${workflow.state})`,
    };
  }

  try {
    const variable = ghJson([
      'api',
      `repos/${repo}/actions/variables/${PAUSED_VAR_NAME}`,
    ]);
    if (typeof variable?.value !== 'string') {
      return {
        paused: true,
        reason: 'PAUSE_STATUS_UNKNOWN',
        detail: `リポジトリ変数 ${PAUSED_VAR_NAME} の応答形式が不正なため安全側で停止します`,
      };
    }
    if (variable.value.trim() === 'true') {
      return {
        paused: true,
        reason: 'LIVE_VAR_PAUSED',
        detail: `リポジトリ変数 ${PAUSED_VAR_NAME}=true をライブ検知しました`,
      };
    }
    return {
      paused: false,
      reason: 'ACTIVE',
      detail: `ワークフロー active かつライブ変数 ${PAUSED_VAR_NAME}=${variable.value} のため自動マージ有効です`,
    };
  } catch (error) {
    if (isHttpStatusError(error, 404)) {
      return {
        paused: false,
        reason: 'ACTIVE',
        detail: `ワークフロー active かつ ${PAUSED_VAR_NAME} 未設定のため自動マージ有効です`,
      };
    }
    const errText = extractErrorText(error);
    if (
      isHttpStatusError(error, 403) ||
      /Resource not accessible by integration/i.test(errText)
    ) {
      warn(
        `[warn] ${PAUSED_VAR_NAME} のライブ参照が HTTP 403 のため、ワークフロー active 状態と起動時環境変数へフォールバックします`,
      );
      return {
        paused: false,
        reason: 'ACTIVE_WORKFLOW_FALLBACK',
        detail: `リポジトリ変数のライブ参照が HTTP 403 のため、ワークフロー active 状態と起動時環境変数へフォールバックしました`,
      };
    }
    return {
      paused: true,
      reason: 'PAUSE_STATUS_UNKNOWN',
      detail: `リポジトリ変数 ${PAUSED_VAR_NAME} のライブ確認に失敗したため安全側で停止します: ${errText.trim()}`,
    };
  }
}

/**
 * PR の auto-merge 予約を解除し、GraphQL read-back で autoMergeRequest === null を確認する。
 * 解除後も残存している場合は例外を送出してフェイルクローズする。
 * @param {{
 *   repo: string,
 *   prNumber: number,
 *   nodeId: string,
 *   ghJson?: (args: string[], input?: string) => any,
 * }} input
 */
export function ensureAutoMergeDisabled({
  repo,
  prNumber,
  nodeId,
  ghJson = defaultGhJson,
}) {
  const [owner, name] = repo.split('/');
  if (!owner || !name) {
    throw new Error(`リポジトリ指定が不正です: ${repo}`);
  }
  if (!Number.isInteger(prNumber) || prNumber < 1) {
    throw new Error(`PR 番号が不正です: ${prNumber}`);
  }
  if (typeof nodeId !== 'string' || nodeId.trim().length === 0) {
    throw new Error(`PR #${prNumber} の nodeId が空です`);
  }

  try {
    const mutationResult = ghJson([
      'api',
      'graphql',
      '-f',
      `query=${DISABLE_AUTO_MERGE_MUTATION}`,
      '-f',
      `pullRequestId=${nodeId}`,
    ]);
    if (
      Array.isArray(mutationResult?.errors) &&
      mutationResult.errors.length > 0
    ) {
      const messages = mutationResult.errors
        .map((entry) => entry?.message ?? '')
        .join('; ');
      if (!isAutoMergeNotEnabledMessage(messages)) {
        throw new Error(`disablePullRequestAutoMerge failed: ${messages}`);
      }
    }
  } catch (error) {
    const errorText = extractErrorText(error);
    if (!isAutoMergeNotEnabledMessage(errorText)) {
      throw error;
    }
  }

  const readBack = ghJson([
    'api',
    'graphql',
    '-f',
    `query=${READ_AUTO_MERGE_STATE_QUERY}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `name=${name}`,
    '-F',
    `prNumber=${prNumber}`,
  ]);
  if (Array.isArray(readBack?.errors) && readBack.errors.length > 0) {
    const messages = readBack.errors
      .map((entry) => entry?.message ?? '')
      .join('; ');
    throw new Error(
      `PR #${prNumber} の autoMergeRequest read-back に失敗しました: ${messages}`,
    );
  }
  const prNode = readBack?.data?.repository?.pullRequest;
  if (!prNode) {
    throw new Error(
      `PR #${prNumber} の autoMergeRequest read-back 結果を取得できませんでした`,
    );
  }
  if (prNode.autoMergeRequest !== null) {
    throw new Error(
      `PR #${prNumber} の auto-merge 予約解除後 read-back でも autoMergeRequest が残存しています`,
    );
  }
  return { disabled: true, autoMergeRequest: null };
}

/**
 * 依存注入可能な Dependabot 自動マージ / 緊急停止 CLI 実行本体。
 * @param {{
 *   argv?: string[],
 *   env?: Record<string, string | undefined>,
 *   ghJson?: (args: string[], input?: string) => any,
 *   ghSend?: (method: string, path: string, payload: unknown) => any,
 *   fetchLiveDependabotPrContext?: typeof defaultFetchLiveDependabotPrContext,
 *   appendStepSummary?: (lines: string[]) => void,
 *   writeOutputs?: (outputs: Record<string, string>) => void,
 *   log?: (...args: unknown[]) => void,
 *   warn?: (...args: unknown[]) => void,
 * }} [deps]
 */
export function runDependabotAutoMerge(deps = {}) {
  const argv = deps.argv ?? process.argv.slice(2);
  const env = deps.env ?? process.env;
  const ghJson = deps.ghJson ?? defaultGhJson;
  const ghSend =
    deps.ghSend ??
    ((method, path, payload) =>
      ghJson(
        ['api', '--method', method, path, '--input', '-'],
        JSON.stringify(payload),
      ));
  const fetchLiveDependabotPrContext =
    deps.fetchLiveDependabotPrContext ?? defaultFetchLiveDependabotPrContext;
  const log = deps.log ?? console.log;
  const warn = deps.warn ?? console.warn;

  /** @param {string[]} lines */
  const appendStepSummary =
    deps.appendStepSummary ??
    ((lines) => {
      const summaryPath = env.GITHUB_STEP_SUMMARY ?? '';
      if (!summaryPath) return;
      appendFileSync(summaryPath, `${lines.join('\n')}\n`);
    });

  /** @param {Record<string, string>} outputs */
  const writeOutputs =
    deps.writeOutputs ??
    ((outputs) => {
      const outPath = env.GITHUB_OUTPUT ?? '';
      if (!outPath) return;
      const lines = Object.entries(outputs).map(
        ([k, v]) => `${k}=${String(v).replace(/\r?\n/g, ' ')}`,
      );
      appendFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
    });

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
      if (!Array.isArray(response?.check_runs)) {
        throw new Error(
          `check-runs 応答が配列ではありません (${headSha}, page=${page})`,
        );
      }
      runs.push(...response.check_runs);
      if (response.check_runs.length < 100) return runs;
    }
  }

  /**
   * 必須チェック `check`（GitHub Actions app_id=15368）が headSha で成功済みか検証する。
   * @param {{ repo: string, headSha: string }} input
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
    const reviews = [];
    for (let page = 1; ; page += 1) {
      const batch = ghJson([
        'api',
        `repos/${repo}/pulls/${prNumber}/reviews?per_page=100&page=${page}`,
      ]);
      if (!Array.isArray(batch)) {
        throw new Error(
          `PR #${prNumber} のレビュー一覧応答が配列ではありません (page=${page})`,
        );
      }
      reviews.push(...batch);
      if (batch.length < 100) break;
    }
    const alreadyApproved = reviews.some(
      (review) =>
        review?.user?.login === GITHUB_ACTIONS_BOT_LOGIN &&
        review?.commit_id === headSha &&
        review?.state === 'APPROVED',
    );
    if (alreadyApproved) {
      log(
        `[approve] PR #${prNumber} (${headSha.slice(0, 7)}) はすでに承認済みです`,
      );
      return;
    }
    ghSend('POST', `repos/${repo}/pulls/${prNumber}/reviews`, {
      event: 'APPROVE',
      commit_id: headSha,
    });
    log(`[approve] PR #${prNumber} (${headSha.slice(0, 7)}) を承認しました`);
  }

  /**
   * GraphQL ページネーションでオープンな全 Dependabot PR と autoMergeRequest を取得する。
   * @param {string} repo
   */
  function listOpenDependabotPrs(repo) {
    const [owner, name] = repo.split('/');
    /** @type {Array<{ id: string, number: number, autoMergeRequest: unknown }>} */
    const prs = [];
    let cursor = null;
    for (;;) {
      const args = [
        'api',
        'graphql',
        '-f',
        `query=${LIST_OPEN_PULL_REQUESTS_QUERY}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
      ];
      if (cursor) args.push('-f', `cursor=${cursor}`);
      const res = ghJson(args);
      if (Array.isArray(res?.errors) && res.errors.length > 0) {
        const messages = res.errors.map((e) => e?.message ?? '').join('; ');
        throw new Error(`オープン PR 一覧の取得に失敗しました: ${messages}`);
      }
      const conn = res?.data?.repository?.pullRequests;
      if (!conn || !Array.isArray(conn.nodes)) {
        throw new Error('オープン PR 一覧の GraphQL 応答形式が不正です');
      }
      for (const node of conn.nodes) {
        if (isDependabotGraphqlAuthor(node?.author)) {
          prs.push({
            id: typeof node.id === 'string' ? node.id : '',
            number: Number(node.number),
            autoMergeRequest: node.autoMergeRequest ?? null,
          });
        }
      }
      if (!conn.pageInfo?.hasNextPage || !conn.pageInfo?.endCursor) break;
      cursor = conn.pageInfo.endCursor;
    }
    return prs;
  }

  /**
   * 自 run を除く実行中・待機中の dependabot-auto-merge.yml 実行一覧を全ページ取得する。
   * @param {string} repo
   * @param {number | null} selfRunId
   */
  function fetchOtherActiveWorkflowRuns(repo, selfRunId) {
    /** @type {Map<number, { id: number, status: string }>} */
    const found = new Map();
    for (const status of ['in_progress', 'queued']) {
      for (let page = 1; ; page += 1) {
        const resp = ghJson([
          'api',
          `repos/${repo}/actions/workflows/${WORKFLOW_FILE}/runs?status=${status}&per_page=100&page=${page}`,
        ]);
        if (!Array.isArray(resp?.workflow_runs)) {
          throw new Error(
            `${WORKFLOW_FILE} の実行一覧 (${status}) 応答が配列ではありません (page=${page})`,
          );
        }
        for (const run of resp.workflow_runs) {
          const runId = Number(run?.id);
          if (!Number.isInteger(runId) || runId < 1) continue;
          if (selfRunId !== null && runId === selfRunId) continue;
          found.set(runId, {
            id: runId,
            status: String(run?.status ?? status),
          });
        }
        if (resp.workflow_runs.length < 100) break;
      }
    }
    return [...found.values()];
  }

  const flags = parseArgs(argv);
  const dryRun = flags['dry-run'] === true;
  const repo =
    (typeof flags.repo === 'string' ? flags.repo : '') ||
    env.GH_REPO ||
    env.GITHUB_REPOSITORY ||
    '';
  const envPaused = env[PAUSED_VAR_NAME] ?? '';
  const mode =
    flags['emergency-stop'] === true
      ? 'emergency-stop'
      : (typeof flags.mode === 'string' ? flags.mode : '') ||
        (env.DEPENDABOT_MODE ?? env.MODE ?? '').trim() ||
        'evaluate';

  if (!repo) {
    throw new Error('GH_REPO または GITHUB_REPOSITORY を指定してください');
  }

  if (mode === 'emergency-stop') {
    const rawRunId = Number(env.GITHUB_RUN_ID ?? '');
    const selfRunId =
      Number.isInteger(rawRunId) && rawRunId > 0 ? rawRunId : null;

    const pauseStatus = checkLivePausedStatus({
      repo,
      envPaused,
      ghJson,
      warn,
    });
    const pauseConfirmed =
      pauseStatus.paused && pauseStatus.reason !== 'PAUSE_STATUS_UNKNOWN';

    const openPrs = listOpenDependabotPrs(repo);
    /** @type {number[]} */
    const disabledPrNumbers = [];

    for (const pr of openPrs) {
      if (pr.autoMergeRequest === null) continue;
      if (dryRun) {
        log(
          `[dry-run][emergency-stop] PR #${pr.number} の auto-merge 予約を解除対象として検知しました`,
        );
        disabledPrNumbers.push(pr.number);
        continue;
      }
      ensureAutoMergeDisabled({
        repo,
        prNumber: pr.number,
        nodeId: pr.id,
        ghJson,
      });
      disabledPrNumbers.push(pr.number);
      log(
        `[emergency-stop] PR #${pr.number} の auto-merge 予約を解除し read-back null を確認しました`,
      );
    }

    // 掃除後に全オープン Dependabot PR を再読込し、残存予約 0 件を検証する。
    const verifiedPrs = listOpenDependabotPrs(repo);
    const remainingAutoMergePrs = verifiedPrs
      .filter((pr) => pr.autoMergeRequest !== null)
      .map((pr) => pr.number);

    const otherActiveRuns = fetchOtherActiveWorkflowRuns(repo, selfRunId);
    const stopConfirmed =
      pauseConfirmed &&
      remainingAutoMergePrs.length === 0 &&
      otherActiveRuns.length === 0;
    const stopStatus = stopConfirmed
      ? 'STOP_CONFIRMED'
      : pauseStatus.reason === 'PAUSE_STATUS_UNKNOWN'
        ? 'STOP_INDETERMINATE'
        : 'STOP_PENDING';

    writeOutputs({
      stop_status: stopStatus,
      pause_reason: pauseStatus.reason,
      disabled_pr_numbers: disabledPrNumbers.join(','),
      remaining_auto_merge_count: String(remainingAutoMergePrs.length),
      other_active_runs_count: String(otherActiveRuns.length),
    });

    const summaryLines = [
      `### Dependabot Auto-Merge 緊急停止スイープ (\`${stopStatus}\`)`,
      '',
      `- 停止設定確認: \`${pauseStatus.reason}\` (${pauseStatus.detail})`,
      `- 対象オープン Dependabot PR 件数: ${openPrs.length}`,
      `- 予約解除した PR: ${disabledPrNumbers.length > 0 ? disabledPrNumbers.map((n) => `#${n}`).join(', ') : 'なし'}`,
      `- read-back 後の残存 auto-merge 予約件数: ${remainingAutoMergePrs.length}${remainingAutoMergePrs.length > 0 ? ` (${remainingAutoMergePrs.map((n) => `#${n}`).join(', ')})` : ''}`,
      `- 他に実行中/待機中の ${WORKFLOW_FILE} run 件数: ${otherActiveRuns.length}${otherActiveRuns.length > 0 ? ` (${otherActiveRuns.map((r) => `#${r.id}`).join(', ')})` : ''}`,
    ];
    appendStepSummary(summaryLines);
    log(summaryLines.join('\n'));

    if (!dryRun && !stopConfirmed) {
      throw new Error(
        `Dependabot 自動マージ緊急停止が未完了です (stopStatus=${stopStatus}, pauseReason=${pauseStatus.reason}, remainingAutoMerge=${remainingAutoMergePrs.length}, otherActiveRuns=${otherActiveRuns.length})`,
      );
    }

    return {
      action: 'emergency_stop',
      stopStatus,
      pauseStatus,
      disabledPrNumbers,
      remainingAutoMergePrs,
      otherActiveRuns,
    };
  }

  const prNumber = Number(
    (typeof flags.pr === 'string' ? flags.pr : '') || env.PR_NUMBER || '',
  );
  if (!Number.isInteger(prNumber) || prNumber < 1) {
    throw new Error(`PR_NUMBER が不正です: ${env.PR_NUMBER ?? ''}`);
  }

  const pauseStatus = checkLivePausedStatus({ repo, envPaused, ghJson, warn });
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

  log(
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
    let disabledStaleAutoMerge = false;
    if (
      !dryRun &&
      context.pr.state === 'open' &&
      !context.pr.merged &&
      context.pr.autoMerge !== null
    ) {
      ensureAutoMergeDisabled({
        repo,
        prNumber,
        nodeId: context.pr.nodeId,
        ghJson,
      });
      disabledStaleAutoMerge = true;
      log(
        `[auto-merge] PR #${prNumber} は対象外 (${policy.reasonCode}) のため既存 auto-merge 予約を解除し read-back null を確認しました`,
      );
    }

    log(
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
      ...(disabledStaleAutoMerge
        ? [
            '- 既存自動マージ予約: 解除済み (`autoMergeRequest === null` 確認済み)',
          ]
        : []),
    ]);
    return {
      action: 'skipped',
      disabledStaleAutoMerge,
      pauseStatus,
      policy,
    };
  }

  const headSha = context.pr.headSha;
  if (dryRun) {
    log(
      `[dry-run] PR #${prNumber} (${headSha.slice(0, 7)}) は自動マージ対象です (${policy.reasonCode})`,
    );
    return { action: 'dry_run', pauseStatus, policy };
  }

  ensureApprovalOnHead(repo, prNumber, headSha);

  // 承認直後・enablePullRequestAutoMerge 実行直前のライブ停止フェンス
  const preEnablePause = checkLivePausedStatus({
    repo,
    envPaused,
    ghJson,
    warn,
  });
  if (preEnablePause.paused) {
    let disabledAutoMerge = false;
    if (context.pr.autoMerge !== null) {
      ensureAutoMergeDisabled({
        repo,
        prNumber,
        nodeId: context.pr.nodeId,
        ghJson,
      });
      disabledAutoMerge = true;
    }
    log(
      `[abort] PR #${prNumber}: enablePullRequestAutoMerge 直前に停止切替 (${preEnablePause.reason}) を検知したため中止しました`,
    );
    appendStepSummary([
      `### Dependabot Auto-Merge: 実行中の緊急停止検知で中止 (PR #${prNumber})`,
      '',
      `- 検知箇所: \`pre-enable\``,
      `- 停止理由: \`${preEnablePause.reason}\` (${preEnablePause.detail})`,
      ...(disabledAutoMerge
        ? [
            '- 既存自動マージ予約: 解除済み (`autoMergeRequest === null` 確認済み)',
          ]
        : []),
    ]);
    return {
      action: 'aborted_paused',
      phase: 'pre-enable',
      disabledAutoMerge,
      pauseStatus: preEnablePause,
      policy,
    };
  }

  if (context.pr.autoMerge !== null) {
    log(`[auto-merge] PR #${prNumber} はすでに自動マージが有効化されています`);
    return { action: 'already_enabled', pauseStatus: preEnablePause, policy };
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
    // 並行停止との競合を閉じる post-enable フェンス: 停止へ切り替わっていれば即座に解除＋read-back する
    const postEnablePause = checkLivePausedStatus({
      repo,
      envPaused,
      ghJson,
      warn,
    });
    if (postEnablePause.paused) {
      ensureAutoMergeDisabled({
        repo,
        prNumber,
        nodeId: context.pr.nodeId,
        ghJson,
      });
      log(
        `[abort] PR #${prNumber}: enablePullRequestAutoMerge 直後の再確認で停止 (${postEnablePause.reason}) を検知したため自動マージ予約を即時解除しました`,
      );
      appendStepSummary([
        `### Dependabot Auto-Merge: 有効化直後の緊急停止検知で即時解除 (PR #${prNumber})`,
        '',
        `- 検知箇所: \`post-enable\``,
        `- 停止理由: \`${postEnablePause.reason}\` (${postEnablePause.detail})`,
        '- 自動マージ予約: 即時解除済み (`autoMergeRequest === null` 確認済み)',
      ]);
      return {
        action: 'aborted_paused',
        phase: 'post-enable',
        disabledAutoMerge: true,
        pauseStatus: postEnablePause,
        policy,
      };
    }

    log(
      `[auto-merge] PR #${prNumber} (${headSha.slice(0, 7)}) の自動マージ（SQUASH）を有効化しました`,
    );
    appendStepSummary([
      `### Dependabot Auto-Merge: 有効化済み (PR #${prNumber})`,
      '',
      `- 判定: \`${policy.reasonCode}\``,
      `- 対象 SHA: \`${headSha}\``,
    ]);
    return { action: 'enabled', pauseStatus: postEnablePause, policy };
  }

  log(
    `[auto-merge] PR #${prNumber} は clean status のため必須チェックを再確認して直接 squash マージします`,
  );

  const livePr = ghJson(['api', `repos/${repo}/pulls/${prNumber}`]);
  if (
    livePr?.state !== 'open' ||
    livePr?.merged === true ||
    livePr?.draft === true ||
    livePr?.head?.sha !== headSha
  ) {
    log(
      `[skip] 直接マージ前の再確認で PR #${prNumber} の状態または head SHA が変化したため中止しました`,
    );
    return {
      action: 'aborted_pr_changed',
      pauseStatus: preEnablePause,
      policy,
    };
  }

  const checks = verifyRequiredChecksGreen({
    repo,
    headSha,
  });
  if (!checks.ok) {
    log(
      `[skip] 直接マージ前の必須チェック確認を満たさなかったため中止しました: ${checks.message}`,
    );
    return {
      action: 'aborted_checks_not_green',
      pauseStatus: preEnablePause,
      policy,
    };
  }

  // 直接 squash マージ直前のライブ停止フェンス
  const preMergePause = checkLivePausedStatus({
    repo,
    envPaused,
    ghJson,
    warn,
  });
  if (preMergePause.paused) {
    let disabledAutoMerge = false;
    if (livePr?.auto_merge != null || context.pr.autoMerge !== null) {
      ensureAutoMergeDisabled({
        repo,
        prNumber,
        nodeId: context.pr.nodeId,
        ghJson,
      });
      disabledAutoMerge = true;
    }
    log(
      `[abort] PR #${prNumber}: 直接 squash マージ直前に停止切替 (${preMergePause.reason}) を検知したため中止しました`,
    );
    appendStepSummary([
      `### Dependabot Auto-Merge: 直接マージ直前の緊急停止検知で中止 (PR #${prNumber})`,
      '',
      `- 検知箇所: \`pre-merge\``,
      `- 停止理由: \`${preMergePause.reason}\` (${preMergePause.detail})`,
      ...(disabledAutoMerge
        ? [
            '- 既存自動マージ予約: 解除済み (`autoMergeRequest === null` 確認済み)',
          ]
        : []),
    ]);
    return {
      action: 'aborted_paused',
      phase: 'pre-merge',
      disabledAutoMerge,
      pauseStatus: preMergePause,
      policy,
    };
  }

  ghSend('PUT', `repos/${repo}/pulls/${prNumber}/merge`, {
    sha: headSha,
    merge_method: 'squash',
  });
  log(
    `[merge] PR #${prNumber} (${headSha.slice(0, 7)}) を squash マージしました`,
  );
  appendStepSummary([
    `### Dependabot Auto-Merge: マージ完了 (PR #${prNumber})`,
    '',
    `- 判定: \`${policy.reasonCode}\``,
    `- 対象 SHA: \`${headSha}\``,
  ]);
  return { action: 'merged', pauseStatus: preMergePause, policy };
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectExecution) {
  try {
    runDependabotAutoMerge();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
