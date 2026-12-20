#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fetchCompleteActionsList } from './actions-list.mjs';
import { fetchLiveDependabotPrContext as defaultFetchLiveDependabotPrContext } from './dependabot-fetch.mjs';
import {
  DEPENDABOT_LOGIN,
  evaluateDependabotPolicy,
} from './lib/dependabot-policy.mjs';
import {
  isGhHttpStatus,
  resolveNextGraphqlCursor,
} from './lib/release-shared.mjs';
import {
  DEFAULT_REQUIRED_CHECK_NAME,
  GITHUB_ACTIONS_APP_ID,
} from './lib/skill-sync-guard.mjs';

const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const GITHUB_ACTIONS_BOT_LOGIN = 'github-actions[bot]';
const WORKFLOW_FILE = 'dependabot-auto-merge.yml';
const PAUSED_VAR_NAME = 'DEPENDABOT_AUTO_MERGE_PAUSED';

/** @param {string} value */
function isPausedValue(value) {
  const normalized = value.trim().toLowerCase();
  return normalized !== '' && normalized !== 'false';
}

export const ACTIVE_WORKFLOW_RUN_STATUSES = Object.freeze([
  'in_progress',
  'queued',
  'pending',
  'waiting',
  'requested',
]);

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

export const READ_LIGHTWEIGHT_PR_META_QUERY = `
query ReadDependabotPrLightweightMeta($owner: String!, $name: String!, $prNumber: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $prNumber) {
      id
      number
      state
      merged
      headRefOid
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

function requireKnownPauseStatus(status) {
  if (status.reason === 'PAUSE_STATUS_UNKNOWN') {
    throw new Error(`${status.reason}: ${status.detail}`);
  }
}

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

/** @param {string} text */
function isAutoMergeNotEnabledMessage(text) {
  return /auto[\s-]?merge is not enabled/i.test(text);
}

/** @param {unknown} user */
export function isDependabotRestAuthor(user) {
  if (!user || typeof user !== 'object') return false;
  const record = /** @type {Record<string, unknown>} */ (user);
  return record.login === DEPENDABOT_LOGIN && record.type === 'Bot';
}

/** @param {unknown} author */
export function isDependabotGraphqlAuthor(author) {
  if (!author || typeof author !== 'object') return false;
  const record = /** @type {Record<string, unknown>} */ (author);
  const login = typeof record.login === 'string' ? record.login : '';
  const typeName =
    typeof record.__typename === 'string' ? record.__typename : '';
  return (
    typeName === 'Bot' && (login === 'dependabot' || login === DEPENDABOT_LOGIN)
  );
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
 * `actions: read` でワークフローのライブ状態を取得する。`GITHUB_TOKEN` でも常時 HTTP 200 で取得可能。
 * @param {{ repo: string, ghJson?: (args: string[], input?: string) => any }} input
 * @returns {{ ok: true, state: string } | { ok: false, state: 'unknown', detail: string }}
 */
function fetchLiveWorkflowState({ repo, ghJson = defaultGhJson }) {
  let workflow;
  try {
    workflow = ghJson([
      'api',
      `repos/${repo}/actions/workflows/${WORKFLOW_FILE}`,
    ]);
  } catch (error) {
    return {
      ok: false,
      state: 'unknown',
      detail: `ワークフロー状態のライブ確認に失敗しました: ${extractErrorText(error).trim()}`,
    };
  }
  if (
    typeof workflow?.state !== 'string' ||
    workflow.state.trim().length === 0
  ) {
    return {
      ok: false,
      state: 'unknown',
      detail: 'ワークフロー状態の応答形式が不正です',
    };
  }
  return { ok: true, state: workflow.state };
}

/**
 * リポジトリ変数 `DEPENDABOT_AUTO_MERGE_PAUSED` のライブ参照を試みる。
 * `GITHUB_TOKEN` は Actions Variables 読み取り権限を持たないため HTTP 403 になる。
 * @param {{ repo: string, ghJson?: (args: string[], input?: string) => any }} input
 * @returns {{ status: 'true' | 'false' | 'unset' | 'forbidden_403' | 'error', value: string | null, label: string, detail?: string }}
 */
function fetchLivePausedVariableState({ repo, ghJson = defaultGhJson }) {
  try {
    const variable = ghJson([
      'api',
      `repos/${repo}/actions/variables/${PAUSED_VAR_NAME}`,
    ]);
    if (typeof variable?.value !== 'string') {
      const detail = `リポジトリ変数 ${PAUSED_VAR_NAME} の応答形式が不正です`;
      return {
        status: 'error',
        value: null,
        label: `応答形式不正 (${detail})`,
        detail,
      };
    }
    const trimmed = variable.value.trim();
    if (isPausedValue(trimmed)) {
      return {
        status: 'true',
        value: trimmed,
        label: `${trimmed} (Actions Variables 読み取り権限でライブ取得)`,
      };
    }
    return {
      status: 'false',
      value: trimmed,
      label: `${trimmed || '(空文字)'} (Actions Variables 読み取り権限でライブ取得)`,
    };
  } catch (error) {
    if (isGhHttpStatus(error, 404)) {
      return {
        status: 'unset',
        value: null,
        label: '未設定 (HTTP 404)',
      };
    }
    if (isGhHttpStatus(error, 403)) {
      return {
        status: 'forbidden_403',
        value: null,
        label:
          '取得不可 (HTTP 403: GITHUB_TOKEN ではライブ再取得不可のため起動時 env スナップショットのみ参照)',
      };
    }
    const detail = extractErrorText(error).trim();
    return {
      status: 'error',
      value: null,
      label: `取得失敗 (${detail})`,
      detail,
    };
  }
}

/**
 * 起動時環境変数（DEPENDABOT_AUTO_MERGE_PAUSED スナップショット）、ワークフローライブ状態
 * （actions: read で GITHUB_TOKEN でも常時取得可能）、およびリポジトリ変数ライブ参照
 * （Actions Variables 読み取り権限がある場合のみ成功、GITHUB_TOKEN では HTTP 403）から停止状態を判定する。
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
  if (isPausedValue(envPaused)) {
    return {
      paused: true,
      reason: 'ENV_PAUSED',
      detail: `起動時スナップショット ${PAUSED_VAR_NAME}=${envPaused.trim()} により自動マージ停止中です（GITHUB_TOKEN では実行中の変数変更をライブ再取得できないため、実行中ジョブ停止にはワークフロー無効化を併用してください）`,
    };
  }

  const workflowState = fetchLiveWorkflowState({ repo, ghJson });
  if (!workflowState.ok) {
    return {
      paused: true,
      reason: 'PAUSE_STATUS_UNKNOWN',
      detail: `${workflowState.detail}（安全側で停止します）`,
    };
  }
  if (workflowState.state !== 'active') {
    return {
      paused: true,
      reason: 'WORKFLOW_DISABLED',
      detail: `ワークフロー ${WORKFLOW_FILE} が無効化されています (live state=${workflowState.state}, actions: read でライブ確認)`,
    };
  }

  const liveVar = fetchLivePausedVariableState({ repo, ghJson });
  if (liveVar.status === 'true') {
    return {
      paused: true,
      reason: 'LIVE_VAR_PAUSED',
      detail: `リポジトリ変数 ${PAUSED_VAR_NAME}=${liveVar.value} をライブ参照で検知しました（Actions Variables 読み取り権限あり）`,
    };
  }
  if (liveVar.status === 'false') {
    return {
      paused: false,
      reason: 'ACTIVE',
      detail: `ワークフロー active（actions: read でライブ確認）かつリポジトリ変数 ${PAUSED_VAR_NAME}=${liveVar.value}（ライブ確認済み）のため自動マージ有効です`,
    };
  }
  if (liveVar.status === 'unset') {
    return {
      paused: false,
      reason: 'ACTIVE',
      detail: `ワークフロー active（actions: read でライブ確認）かつ ${PAUSED_VAR_NAME} 未設定のため自動マージ有効です`,
    };
  }
  if (liveVar.status === 'forbidden_403') {
    warn(
      `[warn] ${PAUSED_VAR_NAME} のライブ参照は HTTP 403（GITHUB_TOKEN では Actions Variables 読み取り不可）のため、${PAUSED_VAR_NAME} は起動時 env スナップショットのみ参照し、各フェンスのライブ停止検知は ${WORKFLOW_FILE} の状態（actions: read で現在 active を確認）で行います。実行中ジョブをライブ停止するには \`gh workflow disable ${WORKFLOW_FILE}\` を実行してください`,
    );
    return {
      paused: false,
      reason: 'ACTIVE_WORKFLOW_FALLBACK',
      detail: `${PAUSED_VAR_NAME} は起動時 env スナップショットのみ参照可能（ライブ再取得は HTTP 403）。各フェンスのライブ停止検知は ${WORKFLOW_FILE} の state（現在 active / actions: read で確認）に依存します`,
    };
  }
  return {
    paused: true,
    reason: 'PAUSE_STATUS_UNKNOWN',
    detail: `リポジトリ変数 ${PAUSED_VAR_NAME} のライブ確認に失敗したため安全側で停止します: ${liveVar.detail ?? ''}`,
  };
}

/**
 * emergency-stop 用に、ワークフローのライブ状態と DEPENDABOT_AUTO_MERGE_PAUSED（env スナップショット＋ライブ参照）の両方を明示的に確認する。
 * @param {{
 *   repo: string,
 *   envPaused?: string,
 *   ghJson?: (args: string[], input?: string) => any,
 *   warn?: (...args: unknown[]) => void,
 * }} input
 */
function inspectEmergencyStopPauseState({
  repo,
  envPaused = '',
  ghJson = defaultGhJson,
  warn = console.warn,
}) {
  const envPausedTrimmed = envPaused.trim();
  const envPausedNormalized = envPausedTrimmed || 'unset';
  const workflowState = fetchLiveWorkflowState({ repo, ghJson });
  const liveVarState = fetchLivePausedVariableState({ repo, ghJson });

  if (!workflowState.ok) {
    warn(
      `[warn][emergency-stop] ${WORKFLOW_FILE} のライブ状態を取得できませんでした: ${workflowState.detail}`,
    );
    return {
      workflowState,
      liveVarState,
      envPausedNormalized,
      workflowStillActive: false,
      pauseStatus: {
        paused: true,
        reason: 'PAUSE_STATUS_UNKNOWN',
        detail: `${workflowState.detail}（停止状態を確定できません）`,
      },
    };
  }

  if (workflowState.state !== 'active') {
    return {
      workflowState,
      liveVarState,
      envPausedNormalized,
      workflowStillActive: false,
      pauseStatus: {
        paused: true,
        reason: 'WORKFLOW_DISABLED',
        detail: `ワークフロー ${WORKFLOW_FILE} が無効化されています (live state=${workflowState.state}, actions: read でライブ確認)`,
      },
    };
  }

  warn(
    `[warn][emergency-stop] ワークフロー ${WORKFLOW_FILE} のライブ状態は active のままです。GITHUB_TOKEN 実行中ジョブは ${PAUSED_VAR_NAME} の変更をライブ再取得できない（HTTP 403）ため、新規実行抑止と実行中フェンスのライブ停止を確実にするには \`gh workflow disable ${WORKFLOW_FILE}\` を実行してください`,
  );

  if (liveVarState.status === 'true') {
    return {
      workflowState,
      liveVarState,
      envPausedNormalized,
      workflowStillActive: true,
      pauseStatus: {
        paused: true,
        reason: 'LIVE_VAR_PAUSED',
        detail: `リポジトリ変数 ${PAUSED_VAR_NAME}=${liveVarState.value} をライブ参照で確認しました（ただし ${WORKFLOW_FILE} のライブ状態は active のままです）`,
      },
    };
  }

  if (
    liveVarState.status === 'forbidden_403' &&
    isPausedValue(envPausedTrimmed)
  ) {
    return {
      workflowState,
      liveVarState,
      envPausedNormalized,
      workflowStillActive: true,
      pauseStatus: {
        paused: true,
        reason: 'ENV_PAUSED',
        detail: `起動時 env スナップショット ${PAUSED_VAR_NAME}=${envPausedTrimmed} で停止判定しました（${PAUSED_VAR_NAME} のライブ再取得は HTTP 403、かつ ${WORKFLOW_FILE} のライブ状態は active のままです）`,
      },
    };
  }

  if (liveVarState.status === 'error') {
    return {
      workflowState,
      liveVarState,
      envPausedNormalized,
      workflowStillActive: true,
      pauseStatus: {
        paused: true,
        reason: 'PAUSE_STATUS_UNKNOWN',
        detail: `リポジトリ変数 ${PAUSED_VAR_NAME} のライブ確認に失敗したため停止状態を確定できません: ${liveVarState.detail ?? ''}`,
      },
    };
  }

  if (liveVarState.status === 'forbidden_403') {
    return {
      workflowState,
      liveVarState,
      envPausedNormalized,
      workflowStillActive: true,
      pauseStatus: {
        paused: false,
        reason: 'ACTIVE_WORKFLOW_FALLBACK',
        detail: `${WORKFLOW_FILE} は active、${PAUSED_VAR_NAME} は起動時 env=${envPausedNormalized} かつライブ参照が HTTP 403（GITHUB_TOKEN では取得不可）のため停止未確認です`,
      },
    };
  }

  return {
    workflowState,
    liveVarState,
    envPausedNormalized,
    workflowStillActive: true,
    pauseStatus: {
      paused: false,
      reason: 'ACTIVE',
      detail: `${WORKFLOW_FILE} は active かつライブ参照で ${PAUSED_VAR_NAME} は停止値ではない（${liveVarState.label}）ため自動マージ有効状態です`,
    },
  };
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
   * 停止中の高速パス向けに、PR の軽量メタデータ（作成者・node id・状態・head SHA・autoMergeRequest）のみ取得する。
   * コミット・差分・ロックファイル等の補助 API 障害で既存 auto-merge 解除が阻害されないように分離する。
   * @param {string} targetRepo
   * @param {number} targetPrNumber
   */
  function fetchLightweightPrMetadata(targetRepo, targetPrNumber) {
    const [owner, name] = targetRepo.split('/');
    if (!owner || !name) {
      throw new Error(`リポジトリ指定が不正です: ${targetRepo}`);
    }
    const res = ghJson([
      'api',
      'graphql',
      '-f',
      `query=${READ_LIGHTWEIGHT_PR_META_QUERY}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `prNumber=${targetPrNumber}`,
    ]);
    if (Array.isArray(res?.errors) && res.errors.length > 0) {
      const messages = res.errors.map((e) => e?.message ?? '').join('; ');
      throw new Error(
        `PR #${targetPrNumber} の軽量メタデータ取得に失敗しました: ${messages}`,
      );
    }
    const prNode = res?.data?.repository?.pullRequest;
    if (!prNode) {
      throw new Error(
        `PR #${targetPrNumber} の軽量メタデータを取得できませんでした`,
      );
    }
    return {
      number: Number(prNode.number ?? targetPrNumber),
      nodeId: typeof prNode.id === 'string' ? prNode.id : '',
      state: typeof prNode.state === 'string' ? prNode.state : '',
      merged: prNode.merged === true,
      headSha: typeof prNode.headRefOid === 'string' ? prNode.headRefOid : '',
      author: prNode.author ?? null,
      autoMergeRequest: prNode.autoMergeRequest ?? null,
    };
  }

  /**
   * GraphQL ページネーションでオープンな全 Dependabot PR と autoMergeRequest を取得する。
   * @param {string} targetRepo
   * @param {Map<number, { id: string, number: number, author: unknown, autoMergeRequest: unknown }>} observedPrs
   */
  function listOpenDependabotPrs(targetRepo, observedPrs) {
    const [owner, name] = targetRepo.split('/');
    /** @type {Array<{ id: string, number: number, author: unknown, autoMergeRequest: unknown }>} */
    const prs = [];
    let incomplete = false;
    let cursor = null;
    /** @type {Set<string>} */
    const seenCursors = new Set();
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
        if (
          !node ||
          node.autoMergeRequest === undefined ||
          (node.autoMergeRequest !== null &&
            (!node.author?.login || !node.author?.__typename))
        ) {
          incomplete = true;
          continue;
        }
        if (isDependabotGraphqlAuthor(node.author)) {
          if (
            typeof node.id !== 'string' ||
            !node.id.trim() ||
            !Number.isSafeInteger(node.number) ||
            node.number <= 0
          ) {
            incomplete = true;
            continue;
          }
          const pr = {
            id: node.id,
            number: node.number,
            author: node.author,
            autoMergeRequest: node.autoMergeRequest,
          };
          prs.push(pr);
          // 途中のページが取得できなくても、確認できた予約を解除対象に残す。
          observedPrs.set(pr.number, pr);
        }
      }
      const nextCursor = resolveNextGraphqlCursor(
        conn.pageInfo,
        seenCursors,
        'オープン PR 一覧',
      );
      if (nextCursor === null) break;
      cursor = nextCursor;
    }
    if (incomplete)
      throw new Error('オープン PR の識別情報または予約状態を取得できません');
    return prs;
  }

  /**
   * 自 run を除く実行中・待機中（全アクティブステータス）の dependabot-auto-merge.yml 実行一覧を全ページ取得する。
   * @param {string} targetRepo
   * @param {number | null} selfRunId
   */
  function fetchOtherActiveWorkflowRuns(targetRepo, selfRunId) {
    /** @type {Map<number, { id: number, status: string }>} */
    const found = new Map();
    for (const status of ACTIVE_WORKFLOW_RUN_STATUSES) {
      const runs = fetchCompleteActionsList(
        (page) =>
          ghJson([
            'api',
            `repos/${targetRepo}/actions/workflows/${WORKFLOW_FILE}/runs?status=${status}&per_page=100&page=${page}`,
          ]),
        'workflow_runs',
        `${WORKFLOW_FILE} の実行一覧 (${status})`,
      );
      for (const run of runs) {
        const runId = run.id;
        if (selfRunId !== null && runId === selfRunId) continue;
        if (!found.has(runId)) {
          found.set(runId, {
            id: runId,
            status: String(run.status ?? status),
          });
        }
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

    // Step 1: ワークフロー無効化のライブ確認（active のままでは STOP_CONFIRMED を返さない）
    const {
      workflowState,
      liveVarState,
      envPausedNormalized,
      workflowStillActive,
      pauseStatus,
    } = inspectEmergencyStopPauseState({
      repo,
      envPaused,
      ghJson,
      warn,
    });
    const workflowDisabledLive =
      workflowState.ok && workflowState.state !== 'active';

    const lookupFailures = [];
    const readList = (label, read) => {
      try {
        return read();
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        const reason = message.includes('total_count')
          ? 'total_count 不正'
          : message.includes('の ID が不正または重複')
            ? 'ID 不正または重複'
            : 'API エラーまたは応答不正';
        lookupFailures.push(`${label}: ${reason}`);
        warn(`[warn][emergency-stop] ${label}の取得失敗 (${reason})`);
        return null;
      }
    };

    // Step 2: スイープ前の実行中・待機中 run 確認
    const beforeRuns = readList('スイープ前の実行一覧', () =>
      fetchOtherActiveWorkflowRuns(repo, selfRunId),
    );
    const activeRunsBeforeSweep = beforeRuns ?? [];

    // Step 3: オープン Dependabot PR の自動マージ予約スイープ（ワークフロー active でもベストエフォートで解除）
    const observedPrs = new Map();
    const readPrs = () => listOpenDependabotPrs(repo, observedPrs);
    const initialPrs =
      readList('スイープ対象 PR 一覧', readPrs) ??
      readList('スイープ対象 PR 一覧の再取得', readPrs);
    const openPrs = initialPrs ?? [...observedPrs.values()];
    /** @type {number[]} */
    const disabledPrNumbers = [];
    /** @type {number[]} */
    const wouldDisablePrNumbers = [];
    /** @type {Array<{ prNumber: number, error: string }>} */
    const failedPrs = [];

    for (const pr of openPrs) {
      if (pr.autoMergeRequest === null) continue;
      if (!isDependabotGraphqlAuthor(pr.author)) continue;
      if (dryRun) {
        log(
          `[dry-run][emergency-stop] PR #${pr.number} の auto-merge 予約を解除対象として検知しました`,
        );
        wouldDisablePrNumbers.push(pr.number);
        continue;
      }
      try {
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
      } catch (error) {
        const message = extractErrorText(error).trim() || String(error);
        failedPrs.push({ prNumber: pr.number, error: message });
        warn(
          `[warn][emergency-stop] PR #${pr.number} の auto-merge 予約解除または read-back に失敗しました（残りの PR スイープを継続します）: ${message}`,
        );
      }
    }

    if (dryRun) {
      const stopStatus =
        lookupFailures.length > 0 ? 'STOP_INDETERMINATE' : 'DRY_RUN';
      const stopConfirmed = false;
      const remainingAutoMergePrs = [...wouldDisablePrNumbers];
      const otherActiveRuns = [...activeRunsBeforeSweep];

      writeOutputs({
        stop_status: stopStatus,
        pause_reason: pauseStatus.reason,
        workflow_state: workflowState.state,
        env_paused: envPausedNormalized,
        live_var_state: liveVarState.status,
        disabled_pr_numbers: '',
        would_disable_pr_numbers: wouldDisablePrNumbers.join(','),
        failed_pr_numbers: '',
        failed_pr_count: '0',
        remaining_auto_merge_count: initialPrs
          ? String(remainingAutoMergePrs.length)
          : 'unknown',
        other_active_runs_count: beforeRuns
          ? String(otherActiveRuns.length)
          : 'unknown',
      });

      const summaryLines = [
        `### Dependabot Auto-Merge 緊急停止プレビュー (\`${stopStatus}\` / 変更なし)`,
        '',
        '- 実行モード: `dry-run`（auto-merge 予約の解除と停止完了の確定は行っていません）',
        `- 停止判定: \`${pauseStatus.reason}\` (${pauseStatus.detail})`,
        `- ワークフローライブ状態 (\`${WORKFLOW_FILE}\` / \`actions: read\`): \`${workflowState.state}\`${
          workflowStillActive
            ? `（警告: \`active\` です。新規起動を抑止するため \`gh workflow disable ${WORKFLOW_FILE}\` を実行して再確認してください）`
            : ''
        }`,
        `- \`${PAUSED_VAR_NAME}\`: 起動時 env スナップショット=\`${envPausedNormalized}\` / ライブ参照=${liveVarState.label}`,
        `- 取得失敗: ${lookupFailures.join('、') || 'なし'}`,
        `- 対象オープン Dependabot PR 件数: ${initialPrs ? openPrs.length : '不明'}`,
        `- 解除予定の PR (dry-run): ${wouldDisablePrNumbers.length > 0 ? wouldDisablePrNumbers.map((n) => `#${n}`).join(', ') : 'なし'}`,
        `- 他に実行中/待機中の ${WORKFLOW_FILE} run 件数: ${beforeRuns ? otherActiveRuns.length : '不明'}${otherActiveRuns.length > 0 ? ` (${otherActiveRuns.map((r) => `#${r.id}`).join(', ')})` : ''}`,
      ];
      appendStepSummary(summaryLines);
      log(summaryLines.join('\n'));

      if (lookupFailures.length > 0) {
        throw new Error(
          `Dependabot 自動マージ緊急停止の取得失敗 (stopStatus=${stopStatus}, failures=${lookupFailures.join(',')})`,
        );
      }
      return {
        action: 'emergency_stop',
        stopStatus,
        stopConfirmed,
        pauseStatus,
        workflowState,
        finalWorkflowState: workflowState,
        liveVarState,
        disabledPrNumbers,
        wouldDisablePrNumbers,
        failedPrs,
        remainingAutoMergePrs,
        activeRunsBeforeSweep,
        activeRunsAfterSweep: [],
        otherActiveRuns,
      };
    }

    // Step 4: 最終読み戻し（必ず 実行中/待機中 run -> 残存予約 -> ワークフローライブ状態 の順で検証する）
    const afterRuns = readList('スイープ後の実行一覧', () =>
      fetchOtherActiveWorkflowRuns(repo, selfRunId),
    );
    const activeRunsAfterSweep = afterRuns ?? [];
    const observedRemainingPrs = new Map();
    const verifiedPrs = readList('スイープ後の PR 一覧', () =>
      listOpenDependabotPrs(repo, observedRemainingPrs),
    );
    const remainingAutoMergePrs = (
      verifiedPrs ?? [...observedRemainingPrs.values()]
    )
      .filter((pr) => pr.autoMergeRequest !== null)
      .map((pr) => pr.number);
    const finalWorkflowState = fetchLiveWorkflowState({ repo, ghJson });
    const finalWorkflowDisabledLive =
      finalWorkflowState.ok && finalWorkflowState.state !== 'active';

    if (!finalWorkflowState.ok) {
      warn(
        `[warn][emergency-stop] スイープ後の ${WORKFLOW_FILE} ライブ状態再確認に失敗しました: ${finalWorkflowState.detail}`,
      );
    } else if (finalWorkflowState.state === 'active' && workflowDisabledLive) {
      warn(
        `[warn][emergency-stop] スイープ中にワークフロー ${WORKFLOW_FILE} が active へ再有効化されました。\`gh workflow disable ${WORKFLOW_FILE}\` を実行して新規実行を抑止したうえで再確認してください`,
      );
    }

    /** @type {Map<number, { id: number, status: string }>} */
    const seenOtherActiveRuns = new Map();
    for (const run of [...activeRunsBeforeSweep, ...activeRunsAfterSweep]) {
      if (!seenOtherActiveRuns.has(run.id)) {
        seenOtherActiveRuns.set(run.id, run);
      }
    }
    const otherActiveRuns = [...seenOtherActiveRuns.values()];

    const stopConfirmed =
      lookupFailures.length === 0 &&
      workflowDisabledLive &&
      finalWorkflowDisabledLive &&
      activeRunsBeforeSweep.length === 0 &&
      activeRunsAfterSweep.length === 0 &&
      failedPrs.length === 0 &&
      remainingAutoMergePrs.length === 0;
    const stopStatus = stopConfirmed
      ? 'STOP_CONFIRMED'
      : lookupFailures.length > 0 ||
          !workflowState.ok ||
          !finalWorkflowState.ok ||
          pauseStatus.reason === 'PAUSE_STATUS_UNKNOWN'
        ? 'STOP_INDETERMINATE'
        : 'STOP_PENDING';

    const effectiveWorkflowState = !workflowState.ok
      ? workflowState.state
      : !finalWorkflowState.ok || finalWorkflowState.state === 'active'
        ? finalWorkflowState.state
        : workflowState.state;
    const workflowNotDisabled =
      workflowStillActive ||
      (finalWorkflowState.ok && finalWorkflowState.state === 'active');

    writeOutputs({
      stop_status: stopStatus,
      pause_reason: pauseStatus.reason,
      workflow_state: effectiveWorkflowState,
      env_paused: envPausedNormalized,
      live_var_state: liveVarState.status,
      disabled_pr_numbers: disabledPrNumbers.join(','),
      would_disable_pr_numbers: wouldDisablePrNumbers.join(','),
      failed_pr_numbers: failedPrs.map((f) => f.prNumber).join(','),
      failed_pr_count: String(failedPrs.length),
      remaining_auto_merge_count: verifiedPrs
        ? String(remainingAutoMergePrs.length)
        : 'unknown',
      other_active_runs_count:
        beforeRuns && afterRuns ? String(otherActiveRuns.length) : 'unknown',
    });

    const summaryLines = [
      `### Dependabot Auto-Merge 緊急停止スイープ (\`${stopStatus}\`)`,
      '',
      `- 停止判定: \`${pauseStatus.reason}\` (${pauseStatus.detail})`,
      `- ワークフローライブ状態 (\`${WORKFLOW_FILE}\` / \`actions: read\`): 初回=\`${workflowState.state}\` / 最終=\`${finalWorkflowState.state}\`${
        workflowNotDisabled
          ? `（警告: \`active\` です。新規起動を抑止するため \`gh workflow disable ${WORKFLOW_FILE}\` を実行して再確認してください）`
          : ''
      }`,
      `- \`${PAUSED_VAR_NAME}\`: 起動時 env スナップショット=\`${envPausedNormalized}\` / ライブ参照=${liveVarState.label}`,
      `- スイープ前の他 run 件数: ${beforeRuns ? activeRunsBeforeSweep.length : '不明'}${activeRunsBeforeSweep.length > 0 ? ` (${activeRunsBeforeSweep.map((r) => `#${r.id}`).join(', ')})` : ''}`,
      `- 取得失敗: ${lookupFailures.join('、') || 'なし'}`,
      `- 対象オープン Dependabot PR 件数: ${initialPrs ? openPrs.length : '不明'}`,
      `- 予約解除した PR: ${disabledPrNumbers.length > 0 ? disabledPrNumbers.map((n) => `#${n}`).join(', ') : 'なし'}`,
      `- 解除失敗した PR 件数: ${failedPrs.length}${failedPrs.length > 0 ? ` (${failedPrs.map((f) => `#${f.prNumber}: ${f.error}`).join('; ')})` : ''}`,
      `- スイープ後の他 run 件数: ${afterRuns ? activeRunsAfterSweep.length : '不明'}${activeRunsAfterSweep.length > 0 ? ` (${activeRunsAfterSweep.map((r) => `#${r.id}`).join(', ')})` : ''}`,
      `- read-back 後の残存 auto-merge 予約件数: ${verifiedPrs ? remainingAutoMergePrs.length : '不明'}${remainingAutoMergePrs.length > 0 ? ` (${remainingAutoMergePrs.map((n) => `#${n}`).join(', ')})` : ''}`,
      `- 他に実行中/待機中の ${WORKFLOW_FILE} run 件数（前後合算・重複除外）: ${beforeRuns && afterRuns ? otherActiveRuns.length : '不明'}${otherActiveRuns.length > 0 ? ` (${otherActiveRuns.map((r) => `#${r.id}`).join(', ')})` : ''}`,
    ];
    appendStepSummary(summaryLines);
    log(summaryLines.join('\n'));

    if (!stopConfirmed) {
      const disableHint = workflowNotDisabled
        ? ` (\`gh workflow disable ${WORKFLOW_FILE}\` を実行してワークフローを無効化したうえで再確認してください)`
        : '';
      throw new Error(
        `Dependabot 自動マージ緊急停止が未完了です (stopStatus=${stopStatus}, pauseReason=${pauseStatus.reason}, workflowState=${effectiveWorkflowState}, finalWorkflowState=${finalWorkflowState.state}, failedPrs=${failedPrs.length}, remainingAutoMerge=${verifiedPrs ? remainingAutoMergePrs.length : 'unknown'}, otherActiveRuns=${beforeRuns && afterRuns ? otherActiveRuns.length : 'unknown'}, activeRunsBeforeSweep=${beforeRuns ? activeRunsBeforeSweep.length : 'unknown'}, activeRunsAfterSweep=${afterRuns ? activeRunsAfterSweep.length : 'unknown'}, lookupFailures=${lookupFailures.join(',') || 'none'})${disableHint}`,
      );
    }

    return {
      action: 'emergency_stop',
      stopStatus,
      stopConfirmed,
      pauseStatus,
      workflowState,
      finalWorkflowState,
      liveVarState,
      disabledPrNumbers,
      wouldDisablePrNumbers,
      failedPrs,
      remainingAutoMergePrs,
      activeRunsBeforeSweep,
      activeRunsAfterSweep,
      otherActiveRuns,
    };
  }

  const prNumber = Number(
    (typeof flags.pr === 'string' ? flags.pr : '') || env.PR_NUMBER || '',
  );
  if (!Number.isInteger(prNumber) || prNumber < 1) {
    throw new Error(`PR_NUMBER が不正です: ${env.PR_NUMBER ?? ''}`);
  }

  /** @param {'initial' | 'pre-enable' | 'post-enable' | 'pre-merge'} phase */
  function checkPrPause(phase) {
    const status = checkLivePausedStatus({ repo, envPaused, ghJson, warn });
    // 後続の PR 取得や予約解除も失敗し得るため、最初の原因を先に残す。
    if (status.reason === 'PAUSE_STATUS_UNKNOWN') {
      warn(
        `[auto-merge] PR #${prNumber} (${phase}) ${status.reason}: ${status.detail}`,
      );
    }
    return status;
  }

  const pauseStatus = checkPrPause('initial');
  if (pauseStatus.paused) {
    const lightPr = fetchLightweightPrMetadata(repo, prNumber);
    const policy = evaluateDependabotPolicy({
      pr: null,
      commits: null,
      changedFiles: null,
      repoFullName: repo,
      paused: true,
    });
    const isDependabotAuthor = isDependabotGraphqlAuthor(lightPr.author);

    log(
      JSON.stringify(
        {
          prNumber: lightPr.number,
          headSha: lightPr.headSha,
          dryRun,
          pauseStatus,
          isDependabotAuthor,
          policy,
        },
        null,
        2,
      ),
    );

    let disabledStaleAutoMerge = false;
    if (
      !dryRun &&
      isDependabotAuthor &&
      lightPr.state === 'OPEN' &&
      !lightPr.merged &&
      lightPr.autoMergeRequest !== null
    ) {
      ensureAutoMergeDisabled({
        repo,
        prNumber,
        nodeId: lightPr.nodeId,
        ghJson,
      });
      disabledStaleAutoMerge = true;
      log(
        `[auto-merge] PR #${prNumber} は一時停止中 (${pauseStatus.reason}) のため既存 auto-merge 予約を解除し read-back null を確認しました`,
      );
    } else if (!isDependabotAuthor && lightPr.autoMergeRequest !== null) {
      log(
        `[skip] PR #${prNumber} の作成者は dependabot[bot] (Bot) ではないため既存 auto-merge 予約を操作しません`,
      );
    }

    log(
      `[skip] PR #${prNumber} は自動マージ対象外です: code=${policy.reasonCode} message=${policy.message} (${pauseStatus.reason}: ${pauseStatus.detail})`,
    );
    appendStepSummary([
      `### Dependabot Auto-Merge: 対象外 (PR #${prNumber})`,
      '',
      `- 理由コード: \`${policy.reasonCode}\``,
      `- 詳細: ${policy.message}`,
      `- 停止理由: \`${pauseStatus.reason}\` (${pauseStatus.detail})`,
      ...(disabledStaleAutoMerge
        ? [
            '- 既存自動マージ予約: 解除済み (`autoMergeRequest === null` 確認済み)',
          ]
        : []),
      ...(!isDependabotAuthor && lightPr.autoMergeRequest !== null
        ? [
            '- 既存自動マージ予約: 作成者が `dependabot[bot]` (`Bot`) ではないため未操作',
          ]
        : []),
    ]);
    requireKnownPauseStatus(pauseStatus);
    return {
      action: 'skipped',
      disabledStaleAutoMerge,
      pauseStatus,
      policy,
    };
  }

  let context;
  let policy;
  try {
    context = fetchLiveDependabotPrContext(repo, prNumber);
    policy = evaluateDependabotPolicy({
      pr: context.pr,
      commits: context.commits,
      changedFiles: context.changedFiles,
      diffTruncated: context.diffTruncated,
      repoFullName: context.repoFullName,
      ecosystemData: context.ecosystemData,
      resolvedTagShas: context.resolvedTagShas,
      paused: false,
    });
  } catch (error) {
    if (!dryRun) {
      try {
        const lightPr = fetchLightweightPrMetadata(repo, prNumber);
        if (
          isDependabotGraphqlAuthor(lightPr.author) &&
          lightPr.state === 'OPEN' &&
          !lightPr.merged &&
          lightPr.autoMergeRequest !== null
        ) {
          ensureAutoMergeDisabled({
            repo,
            prNumber,
            nodeId: lightPr.nodeId,
            ghJson,
          });
          log(
            `[auto-merge] PR #${prNumber}: 評価失敗のため既存 auto-merge 予約を解除しました`,
          );
        }
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          `PR #${prNumber} の評価に失敗し、自動マージ予約の解除も確認できませんでした: ${String(error)} / ${String(cleanupError)}`,
        );
      }
    }
    throw error;
  }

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
    const isDependabotAuthor = isDependabotRestAuthor(context.pr.user);
    let disabledStaleAutoMerge = false;
    if (
      !dryRun &&
      isDependabotAuthor &&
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
    } else if (!isDependabotAuthor && context.pr.autoMerge !== null) {
      log(
        `[skip] PR #${prNumber} の作成者は dependabot[bot] (Bot) ではないため既存 auto-merge 予約を操作しません`,
      );
    }

    log(
      `[skip] PR #${prNumber} は自動マージ対象外です: code=${policy.reasonCode} message=${policy.message}`,
    );
    appendStepSummary([
      `### Dependabot Auto-Merge: 対象外 (PR #${prNumber})`,
      '',
      `- 理由コード: \`${policy.reasonCode}\``,
      `- 詳細: ${policy.message}`,
      ...(disabledStaleAutoMerge
        ? [
            '- 既存自動マージ予約: 解除済み (`autoMergeRequest === null` 確認済み)',
          ]
        : []),
      ...(!isDependabotAuthor && context.pr.autoMerge !== null
        ? [
            '- 既存自動マージ予約: 作成者が `dependabot[bot]` (`Bot`) ではないため未操作',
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

  // 承認・enablePullRequestAutoMerge 実行直前の停止フェンス
  // GITHUB_TOKEN では actions: read によるワークフロー無効化をライブ検知する（変数ライブ再取得は権限がある場合のみ）
  const preEnablePause = checkPrPause('pre-enable');
  if (preEnablePause.paused) {
    let disabledAutoMerge = false;
    if (
      context.pr.autoMerge !== null &&
      isDependabotRestAuthor(context.pr.user)
    ) {
      ensureAutoMergeDisabled({
        repo,
        prNumber,
        nodeId: context.pr.nodeId,
        ghJson,
      });
      disabledAutoMerge = true;
    }
    log(
      `[abort] PR #${prNumber}: 承認・enablePullRequestAutoMerge 実行直前に停止切替 (${preEnablePause.reason}) を検知したため中止しました`,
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
    requireKnownPauseStatus(preEnablePause);
    return {
      action: 'aborted_paused',
      phase: 'pre-enable',
      disabledAutoMerge,
      pauseStatus: preEnablePause,
      policy,
    };
  }

  ensureApprovalOnHead(repo, prNumber, headSha);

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
    // 並行停止との競合を閉じる post-enable フェンス（GITHUB_TOKEN 下では actions: read のワークフロー無効化をライブ検知）
    const postEnablePause = checkPrPause('post-enable');
    if (postEnablePause.paused) {
      let disabledAutoMerge = false;
      if (isDependabotRestAuthor(context.pr.user)) {
        ensureAutoMergeDisabled({
          repo,
          prNumber,
          nodeId: context.pr.nodeId,
          ghJson,
        });
        disabledAutoMerge = true;
      }
      log(
        `[abort] PR #${prNumber}: enablePullRequestAutoMerge 直後の再確認で停止 (${postEnablePause.reason}) を検知したため自動マージ予約を即時解除しました`,
      );
      appendStepSummary([
        `### Dependabot Auto-Merge: 有効化直後の緊急停止検知で即時解除 (PR #${prNumber})`,
        '',
        `- 検知箇所: \`post-enable\``,
        `- 停止理由: \`${postEnablePause.reason}\` (${postEnablePause.detail})`,
        ...(disabledAutoMerge
          ? [
              '- 自動マージ予約: 即時解除済み (`autoMergeRequest === null` 確認済み)',
            ]
          : []),
      ]);
      requireKnownPauseStatus(postEnablePause);
      return {
        action: 'aborted_paused',
        phase: 'post-enable',
        disabledAutoMerge,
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
    livePr?.base?.ref !== 'main' ||
    livePr?.base?.ref !== context.pr.baseRef ||
    livePr?.head?.sha !== headSha ||
    !isDependabotRestAuthor(livePr?.user)
  ) {
    log(
      `[skip] 直接マージ前の再確認で PR #${prNumber} の状態・ベースブランチ・作成者・head SHA のいずれかが変化したため中止しました`,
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

  // 直接 squash マージ直前の停止フェンス（GITHUB_TOKEN 下では actions: read のワークフロー無効化をライブ検知）
  const preMergePause = checkPrPause('pre-merge');
  if (preMergePause.paused) {
    let disabledAutoMerge = false;
    if (
      (livePr?.auto_merge != null || context.pr.autoMerge !== null) &&
      isDependabotRestAuthor(context.pr.user) &&
      isDependabotRestAuthor(livePr?.user)
    ) {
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
    requireKnownPauseStatus(preMergePause);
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
