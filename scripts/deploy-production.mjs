#!/usr/bin/env node
// 本番配信ゲート（案 C 改）の I/O 入口 CLI。
// 純粋な判定ロジックは scripts/lib/deploy-gate.mjs および scripts/lib/dependabot-policy.mjs に閉じ込める。

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  lstatSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { fetchCompleteActionsList } from './actions-list.mjs';
import { fetchLiveDependabotPrContext as defaultFetchLiveDependabotPrContext } from './dependabot-fetch.mjs';
import { verifyRecoveryReceipt } from './deployment-history.mjs';
import { evaluateDependabotPolicy } from './lib/dependabot-policy.mjs';
import {
  assertDeploymentRecords,
  assertRecoveryObservation,
  DEPLOY_MUTATING_JOB_NAMES,
  DEPLOY_RECORD_ENVIRONMENT,
  DEPLOY_RECORD_SCHEMA,
  DEPLOY_WORKFLOW_PATHS,
  decideNextCloudflarePage,
  deriveLiveDeploymentState,
  EXPECTED_WORKER_NAME,
  evaluateCloudflareRecovery,
  evaluateManualReconcileOverride,
  evaluateNormalPrRelease,
  evaluateStopConfirmation,
  extractRealCfDeploymentMeta,
  formatSuccessStatusDescription,
  GITHUB_ACTIONS_APP_ID,
  isSha40,
  PHASE_CF_DISPATCH_STARTED,
  PHASE_PRE_FENCE,
  parseCanonicalPrMemo,
  parseCloudflareApiPage,
  parseDeploymentPayload,
  parseDeploymentState,
  parseStrictIsoMs,
  parseStructuredKeyValues,
  planDeploymentRecovery,
  REQUIRED_CHECK_NAME,
  selectHighestEligibleCommit,
  selectPendingBaseline,
  validateRollbackTarget,
  validateStaticAssetsWranglerConfig,
  verifyArtifactManifestBinding,
} from './lib/deploy-gate.mjs';
import {
  evaluateDeployHoldGate,
  evaluateGraphqlHoldIssue,
  HOLD_ISSUE_QUERY,
  parseHoldIssueGraphqlResponse,
} from './lib/release-hold.mjs';
import {
  apiFailure,
  compareStrictIso,
  isGhHttpStatus,
  resolveNextGraphqlCursor,
} from './lib/release-shared.mjs';

const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const WRANGLER_BIN = '.gate/.github/wrangler/node_modules/.bin/wrangler';
const CLOUDFLARE_MAX_PAGES = 100;
const STATUS_DESCRIPTION_MAX_LENGTH = 140;
const VALID_LIVE_PROBE_STATUSES = new Set(['match', 'mismatch', 'unknown']);

/**
 * GitHub Deployment Status の description に任意の liveProbeStatus（probe=...）を付与する。
 * 基本 description 自体は 140 文字上限・形式を厳格に検証し、probe 付与分だけで 140 文字を超える場合のみ
 * 警告を出して基本 description へフォールバックする（反映済み success 記録の喪失を防ぐ）。
 * @param {{
 *   cfDeployedAt: string,
 *   cfVersionId: string,
 *   cfDeploymentId: string,
 *   liveProbeStatus?: 'match' | 'mismatch' | 'unknown' | null,
 *   warn?: (...args: unknown[]) => void,
 * }} input
 * @returns {string}
 */
export function formatSuccessStatusDescriptionWithProbe({
  cfDeployedAt,
  cfVersionId,
  cfDeploymentId,
  liveProbeStatus = null,
  warn = console.warn,
}) {
  const base = formatSuccessStatusDescription({
    cfDeployedAt,
    cfVersionId,
    cfDeploymentId,
  });
  if (liveProbeStatus === null || liveProbeStatus === undefined) {
    return base;
  }
  if (!VALID_LIVE_PROBE_STATUSES.has(liveProbeStatus)) {
    throw new Error(`無効な liveProbeStatus です: ${String(liveProbeStatus)}`);
  }
  const text = `${base} probe=${liveProbeStatus}`;
  if (text.length > STATUS_DESCRIPTION_MAX_LENGTH) {
    warn(
      `[deploy-status] probe=${liveProbeStatus} を付与すると ${STATUS_DESCRIPTION_MAX_LENGTH} 文字上限を超えるため (${text.length} 文字)、probe を省略して基本 description を記録します`,
    );
    return base;
  }
  return text;
}

/** @param {string} text */
function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** @param {Buffer} buf */
function sha256Buf(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function commentsDigest({ commentsById }) {
  return sha256Hex(
    JSON.stringify(
      Array.from(commentsById, ([id, comment]) => [id, comment.body]),
    ),
  );
}

/**
 * @param {string[]} args
 * @param {string} [input]
 */
function defaultGhJson(args, input) {
  const out = execFileSync('gh', args, {
    encoding: 'utf8',
    input,
    maxBuffer: MAX_BUFFER_BYTES,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  return JSON.parse(out);
}

/**
 * @param {string[]} args
 * @param {string} [cwd]
 */
function defaultGit(args, cwd) {
  const output = execFileSync('git', args, {
    encoding: 'utf8',
    cwd,
    maxBuffer: MAX_BUFFER_BYTES,
  });
  return args[0] === 'cat-file' ? output : output.trim();
}

/**
 * @param {string} anc
 * @param {string} desc
 * @param {string} [cwd]
 * @returns {boolean | null}
 */
function defaultCheckIsAncestor(anc, desc, cwd) {
  if (!isSha40(anc) || !isSha40(desc)) return null;
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', anc, desc], {
      cwd,
      stdio: 'ignore',
    });
    return true;
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'status' in error
        ? error.status
        : null;
    if (code === 1) return false;
    return null;
  }
}

const GATE_DIFF_WATCHED_PATHS = Object.freeze([
  'wrangler.jsonc',
  'scripts/deploy-production.mjs',
  'scripts/actions-list.mjs',
  'scripts/deployment-history.mjs',
  'scripts/lib/deploy-gate.mjs',
  'scripts/lib/release-hold.mjs',
  'scripts/lib/release-shared.mjs',
  'scripts/lib/dependabot-policy.mjs',
  'scripts/dependabot-fetch.mjs',
  'scripts/yaml-safe.mjs',
  'scripts/lib/skill-sync-manifest.mjs',
  'scripts/lib/skill-sync-manifest.json',
  '.github/wrangler',
]);

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * @param {string} targetSha
 * @param {string} cwd
 * @param {(args: string[], cwd?: string) => string} [runGit]
 * @returns {boolean}
 */
function defaultCheckNoGateDiff(targetSha, cwd, runGit = defaultGit) {
  try {
    runGit(
      [
        'diff',
        '--quiet',
        `${targetSha}..HEAD`,
        '--',
        ...GATE_DIFF_WATCHED_PATHS,
      ],
      cwd,
    );
    return true;
  } catch (error) {
    if (error?.status !== 1) {
      throw new Error('配信設定/スクリプト変更の比較に失敗しました', {
        cause: error,
      });
    }
    return false;
  }
}

/** @param {string[]} args */
function defaultExecWrangler(args) {
  execFileSync(WRANGLER_BIN, args, { stdio: 'inherit' });
}

/** @param {string} dirPath */
function collectFilesRecursive(dirPath, rootDir = dirPath) {
  if (dirPath === rootDir) {
    const rootStat = lstatSync(dirPath);
    if (rootStat.isSymbolicLink()) {
      throw new Error(
        `成果物ルートディレクトリにシンボリックリンクは許可されません: ${dirPath}`,
      );
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`成果物ルートがディレクトリではありません: ${dirPath}`);
    }
  }
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  /** @type {Array<{ path: string, sha256: string, size: number }>} */
  const files = [];
  for (const entry of entries) {
    const full = join(dirPath, entry.name);
    const relPath = relative(rootDir, full).replaceAll('\\', '/');
    if (entry.isSymbolicLink()) {
      throw new Error(
        `成果物ディレクトリ内にシンボリックリンクは許可されません: ${relPath}`,
      );
    }
    if (!entry.isDirectory() && !entry.isFile()) {
      throw new Error(
        `成果物ディレクトリ内に通常ファイル・ディレクトリ以外のエントリは許可されません: ${relPath}`,
      );
    }
    if (entry.isDirectory()) {
      files.push(...collectFilesRecursive(full, rootDir));
    } else {
      const buf = readFileSync(full);
      files.push({
        path: relPath,
        sha256: sha256Buf(buf),
        size: buf.length,
      });
    }
  }
  return files;
}

/**
 * 成果物マニフェストと展開先 dist ディレクトリの実ファイル集合を 1 対 1 で厳格検証する。
 * 余剰ファイル・欠落ファイル・サイズ不一致・SHA-256 不一致・パストラバーサル・シンボリックリンク・特殊ファイルを拒否する。
 * @param {string} bundleDistDir
 * @param {{ files?: unknown } | null | undefined} manifest
 */
export function verifyBundleManifest(bundleDistDir, manifest) {
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    !Array.isArray(manifest.files) ||
    manifest.files.length === 0
  ) {
    throw new Error('成果物マニフェストの files が空または配列ではありません');
  }

  const resolvedDistDir = resolve(bundleDistDir);
  const distDirPrefix = resolvedDistDir.endsWith(sep)
    ? resolvedDistDir
    : `${resolvedDistDir}${sep}`;

  /** @type {Map<string, { path: string, sha256: string, size: number }>} */
  const expectedByPath = new Map();

  for (const entry of manifest.files) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('成果物マニフェストのエントリが不正です');
    }
    const {
      path: rawPath,
      sha256,
      size,
    } = /** @type {Record<string, unknown>} */ (entry);
    if (typeof rawPath !== 'string' || rawPath.length === 0) {
      throw new Error(
        '成果物マニフェストの path が空または文字列ではありません',
      );
    }
    if (
      rawPath.includes('\0') ||
      rawPath.includes('\\') ||
      rawPath.startsWith('/')
    ) {
      throw new Error(`成果物マニフェストの path が不正です: ${rawPath}`);
    }
    const segments = rawPath.split('/');
    if (
      segments.some(
        (segment) =>
          segment.length === 0 || segment === '.' || segment === '..',
      )
    ) {
      throw new Error(`成果物マニフェストの path が不正です: ${rawPath}`);
    }
    const resolvedEntryPath = resolve(resolvedDistDir, rawPath);
    if (!resolvedEntryPath.startsWith(distDirPrefix)) {
      throw new Error(
        `成果物マニフェストの path が成果物ディレクトリ外を参照しています: ${rawPath}`,
      );
    }
    if (expectedByPath.has(rawPath)) {
      throw new Error(`成果物マニフェストの path が重複しています: ${rawPath}`);
    }
    if (typeof sha256 !== 'string' || !SHA256_HEX_RE.test(sha256)) {
      throw new Error(`成果物マニフェストの sha256 形式が不正です: ${rawPath}`);
    }
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      throw new Error(
        `成果物マニフェストの size が非負整数ではありません: ${rawPath}`,
      );
    }
    expectedByPath.set(rawPath, { path: rawPath, sha256, size });
  }

  const actualFiles = collectFilesRecursive(resolvedDistDir);
  /** @type {Map<string, { path: string, sha256: string, size: number }>} */
  const actualByPath = new Map();
  for (const actual of actualFiles) {
    actualByPath.set(actual.path, actual);
  }

  const extraPaths = actualFiles
    .filter((file) => !expectedByPath.has(file.path))
    .map((file) => file.path);
  if (extraPaths.length > 0) {
    throw new Error(
      `成果物マニフェスト未記載の余剰ファイル検知: ${extraPaths.join(', ')}`,
    );
  }

  const missingPaths = [...expectedByPath.keys()].filter(
    (path) => !actualByPath.has(path),
  );
  if (missingPaths.length > 0) {
    throw new Error(
      `成果物マニフェスト記載ファイルの欠落検知: ${missingPaths.join(', ')}`,
    );
  }

  if (actualFiles.length !== expectedByPath.size) {
    throw new Error(
      `成果物ファイル件数不一致: expected=${expectedByPath.size}, actual=${actualFiles.length}`,
    );
  }

  for (const [path, expected] of expectedByPath) {
    const actual = actualByPath.get(path);
    if (!actual) {
      throw new Error(`成果物マニフェスト記載ファイルの欠落検知: ${path}`);
    }
    if (actual.size !== expected.size) {
      throw new Error(
        `成果物ファイルサイズ不一致: ${path} (expected=${expected.size}, actual=${actual.size})`,
      );
    }
    if (actual.sha256 !== expected.sha256) {
      throw new Error(`成果物ファイル改ざん検知: ${path}`);
    }
  }
}

/** @param {string} configPath */
function readAndValidateWranglerConfig(configPath) {
  const raw = readFileSync(configPath, 'utf8');
  // JSONC コメントを除去してパースする。
  const stripped = raw.replace(/^\s*\/\/.*$/gm, '');
  const parsed = JSON.parse(stripped);
  const check = validateStaticAssetsWranglerConfig(
    parsed,
    EXPECTED_WORKER_NAME,
  );
  if (!check.ok) {
    throw new Error(`wrangler.jsonc 検証失敗: ${check.reason}`);
  }
  return { raw, parsed };
}

/**
 * 任意の TARGET_DEPLOYMENT_ID 環境変数を正の整数または null へ厳格にパースする。
 * @param {string | undefined} rawValue
 * @returns {number | null}
 */
export function parseTargetDeploymentId(rawValue) {
  const trimmed = (rawValue ?? '').trim();
  if (trimmed.length === 0) return null;
  if (!/^[1-9][0-9]*$/.test(trimmed)) {
    throw new Error(
      `TARGET_DEPLOYMENT_ID は正の整数で指定してください: ${trimmed}`,
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`TARGET_DEPLOYMENT_ID が安全な整数範囲外です: ${trimmed}`);
  }
  return parsed;
}

/**
 * 依存注入可能な本番配信 CLI インスタンスを生成する（単体テストからインプロセスで検証可能）。
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   ghJson?: (args: string[], input?: string) => any,
 *   ghSend?: (method: string, path: string, payload: unknown) => any,
 *   git?: (args: string[], cwd?: string) => string,
 *   checkIsAncestor?: (anc: string, desc: string, cwd?: string) => boolean | null,
 *   checkNoGateDiff?: (targetSha: string, cwd: string) => boolean,
 *   execWrangler?: (args: string[]) => void,
 *   fetchImpl?: typeof globalThis.fetch,
 *   fetchCloudflareState?: (cf: {
 *     accountId: string,
 *     apiToken: string,
 *     workerName: string,
 *     targetDeployRequestIds?: readonly string[],
 *   }) => Promise<{ cfDeployments: any[], cfVersions: any[] }>,
 *   fetchLiveDependabotPrContext?: typeof defaultFetchLiveDependabotPrContext,
 *   writeOutputs?: (outputs: Record<string, string>) => void,
 *   appendSummary?: (lines: string[]) => void,
 *   now?: () => string,
 *   log?: (...args: unknown[]) => void,
 *   errorLog?: (...args: unknown[]) => void,
 * }} [overrides]
 */
export function createDeployProductionCli(overrides = {}) {
  const env = overrides.env ?? process.env;
  const ghJson = overrides.ghJson ?? defaultGhJson;
  const ghSend =
    overrides.ghSend ??
    ((method, path, payload) =>
      ghJson(
        ['api', '--method', method, path, '--input', '-'],
        JSON.stringify(payload),
      ));
  const git = overrides.git ?? defaultGit;
  const checkIsAncestor = overrides.checkIsAncestor ?? defaultCheckIsAncestor;
  const checkNoGateDiff =
    overrides.checkNoGateDiff ??
    ((targetSha, cwd) => defaultCheckNoGateDiff(targetSha, cwd, git));
  const execWrangler = overrides.execWrangler ?? defaultExecWrangler;
  const fetchImpl = overrides.fetchImpl ?? globalThis.fetch;
  const fetchLiveDependabotPrContext =
    overrides.fetchLiveDependabotPrContext ??
    defaultFetchLiveDependabotPrContext;
  const now = overrides.now ?? (() => new Date().toISOString());
  const log = overrides.log ?? console.log;
  const errorLog = overrides.errorLog ?? console.error;

  /** @param {Record<string, string>} outputs */
  const writeGithubOutputs =
    overrides.writeOutputs ??
    ((outputs) => {
      const outPath = env.GITHUB_OUTPUT ?? '';
      if (!outPath) return;
      const lines = [];
      for (const [key, value] of Object.entries(outputs)) {
        lines.push(`${key}=${String(value).replace(/\r?\n/g, ' ')}`);
      }
      appendFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
    });

  /** @param {string[]} lines */
  const appendSummary =
    overrides.appendSummary ??
    ((lines) => {
      const summaryPath = env.GITHUB_STEP_SUMMARY ?? '';
      if (!summaryPath) return;
      appendFileSync(summaryPath, `${lines.join('\n')}\n`, 'utf8');
    });

  /** @param {string} repo */
  function resolveOwners(repo) {
    const raw = env.RELEASE_OWNERS ?? '';
    const list = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return list.length > 0 ? list : [repo.split('/')[0]];
  }

  /** @param {string} repo */
  function fetchHoldState(repo) {
    const owners = resolveOwners(repo);
    const rawNum = (env.RELEASE_HOLD_ISSUE_NUMBER ?? '').trim();
    const issueNum = /^\d+$/.test(rawNum) ? Number(rawNum) : NaN;
    const options = {
      expectedRepo: repo,
      expectedIssueNumber: issueNum,
      owners,
    };
    if (!Number.isSafeInteger(issueNum) || issueNum < 1) {
      return evaluateGraphqlHoldIssue(null, options);
    }
    const [owner, name] = repo.split('/');
    try {
      const response = ghJson([
        'api',
        'graphql',
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
        '-F',
        `number=${issueNum}`,
        '-f',
        `query=${HOLD_ISSUE_QUERY}`,
      ]);
      return evaluateGraphqlHoldIssue(
        parseHoldIssueGraphqlResponse(response),
        options,
      );
    } catch (error) {
      errorLog(
        `保留管理 Issue #${issueNum} の取得失敗（${apiFailure(error)}）`,
      );
      return evaluateGraphqlHoldIssue(null, options);
    }
  }

  /**
   * GraphQL ページネーションで sandbox-release-3207501 の全 GitHub Deployments を 100 件単位で取得する。
   * @param {string} repo
   */
  function fetchReleaseDeployments(repo) {
    const [owner, name] = repo.split('/');
    const all = [];
    let cursor = null;
    /** @type {Set<string>} */
    const seenCursors = new Set();
    for (;;) {
      const args = [
        'api',
        'graphql',
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
        '-f',
        `env=${DEPLOY_RECORD_ENVIRONMENT}`,
        '-f',
        `query=
          query($owner: String!, $name: String!, $env: String!, $cursor: String) {
            repository(owner: $owner, name: $name) {
              deployments(
                environments: [$env]
                first: 100
                after: $cursor
                orderBy: { field: CREATED_AT, direction: DESC }
              ) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  databaseId
                  environment
                  createdAt
                  payload
                  commit { oid }
                  latestStatus { state description createdAt }
                }
              }
            }
          }
        `,
      ];
      if (cursor) args.push('-f', `cursor=${cursor}`);
      const res = ghJson(args);
      const conn = res?.data?.repository?.deployments;
      if (res?.errors?.length || !conn || !Array.isArray(conn.nodes)) {
        throw new Error('GitHub Deployments の GraphQL 取得に失敗しました');
      }
      for (const node of conn.nodes) {
        const payload = parseDeploymentPayload(node.payload);
        all.push({
          databaseId: node.databaseId,
          environment: node.environment,
          sha: node.commit?.oid ?? '',
          createdAt: node.createdAt ?? null,
          payload,
          latestState: parseDeploymentState(node.latestStatus),
          latestDescription: node.latestStatus?.description ?? null,
        });
      }
      const nextCursor = resolveNextGraphqlCursor(
        conn.pageInfo,
        seenCursors,
        'GitHub Deployments',
      );
      if (nextCursor === null) break;
      cursor = nextCursor;
    }
    for (const record of all) verifyRecoveryReceipt(repo, record, ghJson);
    return all;
  }

  /** @param {string} repo */
  function fetchGateDeployments(repo) {
    const records = fetchReleaseDeployments(repo);
    assertDeploymentRecords(records);
    return records;
  }

  /**
   * 指定 Actions run の全ジョブをページネーションで取得する。
   * 非配列応答を空配列へフォールバックせず失敗させる。
   * @param {string} repo
   * @param {number} runId
   */
  function fetchRunJobs(repo, runId) {
    const jobs = fetchCompleteActionsList(
      (page) =>
        ghJson([
          'api',
          `repos/${repo}/actions/runs/${runId}/jobs?per_page=100&page=${page}`,
        ]),
      'jobs',
      `Actions run #${runId} のジョブ一覧`,
    );
    for (const job of jobs) {
      if (
        typeof job.name !== 'string' ||
        !job.name.trim() ||
        job.name !== job.name.trim() ||
        ![
          'queued',
          'in_progress',
          'completed',
          'waiting',
          'pending',
          'requested',
        ].includes(job.status)
      ) {
        throw new Error(`Actions run #${runId} のジョブ名または状態が不正です`);
      }
    }
    return jobs;
  }

  /**
   * 通常・手動の両デプロイワークフローから実行中ジョブ一覧を全ページ取得する。
   * @param {string} repo
   */
  function fetchActiveDeployJobs(repo) {
    const runs = fetchCompleteActionsList(
      (page) =>
        ghJson([
          'api',
          `repos/${repo}/actions/runs?status=in_progress&per_page=100&page=${page}`,
        ]),
      'workflow_runs',
      'Actions 実行中ワークフロー一覧',
    );
    const jobs = [];
    for (const run of runs) {
      if (
        typeof run.path !== 'string' ||
        !run.path.trim() ||
        run.path !== run.path.trim()
      ) {
        throw new Error(`Actions run #${run.id} のワークフローパスが不正です`);
      }
      if (!DEPLOY_WORKFLOW_PATHS.includes(run.path)) continue;
      const list = fetchRunJobs(repo, run.id);
      for (const job of list) {
        jobs.push({
          workflowPath: run.path,
          runId: run.id,
          jobId: job.id,
          jobName: job.name,
          status: job.status,
        });
      }
    }
    return jobs;
  }

  /**
   * 自身の実行中ジョブ ID を Actions API から確定する（同 run の別ジョブを誤除外しない）。
   * @param {string} repo
   * @param {number} selfRunId
   * @param {string} selfJobName
   * @returns {number}
   */
  function resolveSelfJobId(repo, selfRunId, selfJobName) {
    const list = fetchRunJobs(repo, selfRunId);
    const matches = list.filter(
      (j) => j.name === selfJobName && j.status === 'in_progress',
    );
    if (matches.length !== 1) {
      throw new Error(
        `自ジョブ (${selfJobName}, run=${selfRunId}) を一意に特定できません (matches=${matches.length})`,
      );
    }
    return matches[0].id;
  }

  /**
   * 指定 headSha 上で必須 CI check（app_id=15368）が成功しているか確認する。
   * @param {string} repo
   * @param {string} headSha
   */
  function checkRequiredCiPassed(repo, headSha) {
    const res = ghJson([
      'api',
      `repos/${repo}/commits/${headSha}/check-runs?check_name=${encodeURIComponent(REQUIRED_CHECK_NAME)}&per_page=100`,
    ]);
    const runs = Array.isArray(res?.check_runs) ? res.check_runs : [];
    const matching = runs
      .filter(
        (r) =>
          r?.name === REQUIRED_CHECK_NAME &&
          r?.app?.id === GITHUB_ACTIONS_APP_ID &&
          r?.head_sha === headSha,
      )
      .sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0));
    const latest = matching[0];
    return latest?.status === 'completed' && latest?.conclusion === 'success';
  }

  /** @param {string} sha @param {string} cwd */
  function readMergeCommit(sha, cwd) {
    try {
      return {
        firstParentSha: git(['rev-parse', `${sha}^1`], cwd),
        mergeTreeSha: git(['rev-parse', `${sha}^{tree}`], cwd),
      };
    } catch (error) {
      errorLog(
        `マージコミットの第一親・tree の取得失敗（${error?.status ?? apiFailure(error)}）`,
      );
      return { firstParentSha: null, mergeTreeSha: null };
    }
  }

  /**
   * @param {string} repo
   * @param {string} commitSha
   */
  function fetchGitCommitTreeSha(repo, commitSha) {
    try {
      const commit = ghJson(['api', `repos/${repo}/git/commits/${commitSha}`]);
      return typeof commit?.tree?.sha === 'string' ? commit.tree.sha : null;
    } catch (error) {
      errorLog(`検証対象の Git tree の取得失敗（${apiFailure(error)}）`);
      return null;
    }
  }

  /**
   * PR 本文の参照証跡（コメント・Actions run）をライブ取得する。
   * @param {string} repo
   * @param {ReturnType<typeof parseCanonicalPrMemo>} parsedMemo
   */
  function fetchEvidenceContext(repo, parsedMemo) {
    const commentsById = new Map();
    const runsById = new Map();
    if (!parsedMemo.ok) return { commentsById, runsById };

    const [owner, name] = repo.split('/');
    for (const ref of parsedMemo.memo.evidenceRefs) {
      if (ref.kind === 'comment') {
        try {
          const rest = ghJson([
            'api',
            `repos/${repo}/issues/comments/${ref.commentId}`,
          ]);
          const nodeId = rest?.node_id;
          if (!nodeId) {
            commentsById.set(ref.commentId, { exists: false, body: null });
            continue;
          }
          const gql = ghJson([
            'api',
            'graphql',
            '-f',
            `id=${nodeId}`,
            '-f',
            `query=
              query($id: ID!) {
                node(id: $id) {
                  ... on IssueComment {
                    body
                    createdAt
                    lastEditedAt
                    author { login }
                    editor { login }
                    userContentEdits(last: 100) {
                      totalCount
                      nodes { createdAt deletedAt editor { login } }
                    }
                  }
                }
              }
            `,
          ]);
          const node = gql?.data?.node;
          if (!node) {
            commentsById.set(ref.commentId, { exists: false, body: null });
            continue;
          }
          commentsById.set(ref.commentId, {
            exists: true,
            issue_url: rest.issue_url,
            body: node.body ?? null,
            createdAt: node.createdAt ?? null,
            lastEditedAt: node.lastEditedAt ?? null,
            author: node.author?.login ?? null,
            editor: node.editor?.login ?? null,
            editsTotalCount: Array.isArray(node.userContentEdits?.nodes)
              ? node.userContentEdits.totalCount
              : null,
            edits: (node.userContentEdits?.nodes ?? []).map((e) => ({
              createdAt: e.createdAt ?? null,
              deletedAt: e.deletedAt ?? null,
              editor: e.editor?.login ?? null,
            })),
          });
        } catch (error) {
          errorLog(
            `参照コメント #${ref.commentId} の取得失敗（${apiFailure(error)}）`,
          );
          commentsById.set(ref.commentId, {
            exists: false,
            body: null,
            unavailable: !isGhHttpStatus(error, 404),
          });
        }
        continue;
      }

      try {
        const run = ghJson([
          'api',
          `repos/${owner}/${name}/actions/runs/${ref.runId}`,
        ]);
        runsById.set(ref.runId, { ...run, exists: true });
      } catch (error) {
        errorLog(
          `参照 Actions run #${ref.runId} の取得失敗（${apiFailure(error)}）`,
        );
        runsById.set(ref.runId, {
          exists: false,
          unavailable: !isGhHttpStatus(error, 404),
        });
      }
    }
    return { commentsById, runsById };
  }

  /**
   * GraphQL で通常 PR の本文・全編集履歴・マージ情報を取得する。
   * @param {string} repo
   * @param {number} prNumber
   * @param {string} mergeCommitSha
   * @param {string} [gitCwd]
   */
  function fetchNormalPrContext(repo, prNumber, mergeCommitSha, gitCwd) {
    const [owner, name] = repo.split('/');
    const gql = ghJson([
      'api',
      'graphql',
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `pr=${prNumber}`,
      '-f',
      `query=
        query($owner: String!, $name: String!, $pr: Int!) {
          repository(owner: $owner, name: $name) {
            pullRequest(number: $pr) {
              number
              body
              createdAt
              lastEditedAt
              mergedAt
              mergedBy { login }
              baseRefOid
              headRefOid
              mergeCommit { oid }
              author { login }
              editor { login }
              userContentEdits(last: 100) {
                totalCount
                nodes {
                  createdAt
                  deletedAt
                  editor { login }
                  diff
                }
              }
            }
          }
        }
      `,
    ]);
    const prNode = gql?.data?.repository?.pullRequest;
    if (
      !prNode ||
      prNode.number !== prNumber ||
      prNode.mergeCommit?.oid !== mergeCommitSha
    )
      return null;

    const { firstParentSha, mergeTreeSha } = readMergeCommit(
      mergeCommitSha,
      gitCwd,
    );

    const headTreeSha = fetchGitCommitTreeSha(repo, prNode.headRefOid);
    const requiredCheckPassed = checkRequiredCiPassed(repo, prNode.headRefOid);
    const parsedMemo = parseCanonicalPrMemo(
      prNode.body ?? '',
      repo,
      prNode.number,
    );
    const evidenceContext = fetchEvidenceContext(repo, parsedMemo);

    return {
      normalPr: {
        number: prNode.number,
        body: prNode.body ?? '',
        createdAt: prNode.createdAt ?? '',
        lastEditedAt: prNode.lastEditedAt ?? null,
        mergedAt: prNode.mergedAt ?? '',
        mergedBy: prNode.mergedBy?.login ?? null,
        mergeCommitSha: prNode.mergeCommit?.oid ?? '',
        firstParentSha,
        baseSha: prNode.baseRefOid ?? '',
        headSha: prNode.headRefOid ?? '',
        mergeTreeSha,
        headTreeSha,
        author: prNode.author?.login ?? null,
        editor: prNode.editor?.login ?? null,
        editsTotalCount: Array.isArray(prNode.userContentEdits?.nodes)
          ? prNode.userContentEdits.totalCount
          : null,
        edits: (prNode.userContentEdits?.nodes ?? []).map((e) => ({
          createdAt: e.createdAt ?? null,
          deletedAt: e.deletedAt ?? null,
          editor: e.editor?.login ?? null,
          diff: e.diff ?? null,
        })),
        requiredCheckPassed,
      },
      evidenceContext,
    };
  }

  /**
   * 候補コミット列の各コミットについて通常 PR / Dependabot PR のコンテキストを構築する。
   * @param {string} repo
   * @param {string[]} commitsNewestFirst
   * @param {string} [gitCwd]
   */
  function buildCommitContextMap(repo, commitsNewestFirst, gitCwd) {
    const map = new Map();
    for (const sha of commitsNewestFirst) {
      const pulls = ghJson([
        'api',
        `repos/${repo}/commits/${sha}/pulls?per_page=20`,
      ]);
      const matching = Array.isArray(pulls)
        ? pulls.filter(
            (p) => p?.merge_commit_sha === sha && p?.base?.ref === 'main',
          )
        : [];
      if (matching.length !== 1) {
        map.set(sha, { kind: 'other' });
        continue;
      }
      const pr = matching[0];
      if (pr.user?.login === 'dependabot[bot]' && pr.user?.type === 'Bot') {
        const { firstParentSha, mergeTreeSha } = readMergeCommit(sha, gitCwd);
        const headTreeSha = fetchGitCommitTreeSha(repo, pr.head.sha);
        if (
          !isSha40(firstParentSha) ||
          firstParentSha !== pr.base.sha ||
          !isSha40(mergeTreeSha) ||
          headTreeSha !== mergeTreeSha ||
          !isSha40(pr.head.sha)
        ) {
          map.set(sha, { kind: 'other' });
          continue;
        }
        const requiredCheckPassed = checkRequiredCiPassed(repo, pr.head.sha);
        const depCtx = fetchLiveDependabotPrContext(
          repo,
          pr.number,
          (sourceRepo, path, ref) => {
            if (
              sourceRepo !== repo ||
              (ref !== firstParentSha && ref !== pr.head.sha)
            )
              throw new Error('依存更新のリポジトリまたは SHA が変化しました');
            const commit = ref === firstParentSha ? firstParentSha : sha;
            return git(['cat-file', 'blob', `${commit}:${path}`], gitCwd);
          },
        );
        if (
          depCtx.pr.baseSha !== firstParentSha ||
          depCtx.pr.headSha !== pr.head.sha
        )
          throw new Error(
            '依存更新の再取得で base または head SHA が変化しました',
          );
        const depPolicy = evaluateDependabotPolicy({
          pr: depCtx.pr,
          commits: depCtx.commits,
          changedFiles: depCtx.changedFiles,
          diffTruncated: depCtx.diffTruncated,
          repoFullName: depCtx.repoFullName,
          ecosystemData: depCtx.ecosystemData,
          resolvedTagShas: depCtx.resolvedTagShas,
          paused: false,
          allowMerged: true,
        });
        map.set(sha, {
          kind: 'dependabot-pr',
          dependabot: {
            prNumber: pr.number,
            mergedAt: pr.merged_at ?? '',
            firstParentSha,
            baseSha: pr.base.sha,
            headSha: pr.head.sha,
            mergeTreeSha,
            headTreeSha,
            requiredCheckPassed,
            policyEligible: depPolicy.eligible,
            policyReasonCode: depPolicy.reasonCode,
          },
        });
        continue;
      }

      const normalCtx = fetchNormalPrContext(repo, pr.number, sha, gitCwd);
      if (!normalCtx) {
        map.set(sha, { kind: 'other' });
        continue;
      }
      map.set(sha, {
        kind: 'normal-pr',
        normalPr: normalCtx.normalPr,
        evidenceContext: normalCtx.evidenceContext,
      });
    }
    return map;
  }

  /**
   * Cloudflare REST API の一覧エンドポイントを全ページ取得する。
   * ページ失敗・応答不正・途中ページでの result_info 消失・総ページ数/総件数の縮小・
   * カーソル循環・上限超過・ページ数/件数不一致・空ページ継続は
   * CLOUDFLARE_PAGINATION_INCOMPLETE でフェイルクローズする。
   * @param {string} endpointUrl
   * @param {'deployments' | 'items'} fieldName
   * @param {Record<string, string>} headers
   * @param {number} [maxPages]
   */
  async function fetchCloudflarePaginatedList(
    endpointUrl,
    fieldName,
    headers,
    maxPages = CLOUDFLARE_MAX_PAGES,
  ) {
    /** @type {any[]} */
    const collected = [];
    /** @type {Set<string>} */
    const seenIds = new Set();
    /** @type {Set<string>} */
    const seenCursors = new Set();
    let currentPage = 1;
    /** @type {string | null} */
    let currentCursor = null;
    let usedCursor = false;
    let hadResultInfo = false;
    /** @type {number | null} */
    let expectedTotalPages = null;
    /** @type {number | null} */
    let expectedTotalCount = null;

    for (;;) {
      let requestHref = endpointUrl;
      if (currentCursor !== null || currentPage > 1) {
        const requestUrl = new URL(endpointUrl);
        if (currentCursor !== null) {
          usedCursor = true;
          requestUrl.searchParams.delete('page');
          requestUrl.searchParams.set('cursor', currentCursor);
        } else {
          requestUrl.searchParams.delete('cursor');
          requestUrl.searchParams.set('page', String(currentPage));
        }
        requestHref = requestUrl.toString();
      }

      const resp = await fetchImpl(requestHref, { headers });
      if (!resp.ok) {
        throw new Error(
          `CLOUDFLARE_PAGINATION_INCOMPLETE: Cloudflare API ${fieldName} page=${currentPage} 取得失敗 (HTTP ${resp.status})`,
        );
      }

      let json;
      try {
        json = await resp.json();
      } catch (error) {
        throw new Error(
          `CLOUDFLARE_PAGINATION_INCOMPLETE: Cloudflare API ${fieldName} page=${currentPage} JSON 解析失敗 (${error instanceof Error ? error.message : String(error)})`,
        );
      }

      let parsed;
      try {
        parsed = parseCloudflareApiPage(json, fieldName);
      } catch (error) {
        throw new Error(
          `CLOUDFLARE_PAGINATION_INCOMPLETE: ${error instanceof Error ? error.message : String(error)} (page=${currentPage})`,
        );
      }

      for (const item of parsed.items) {
        const rawId =
          item && typeof item === 'object' && typeof item.id === 'string'
            ? item.id.trim()
            : '';
        if (rawId.length > 0) {
          if (seenIds.has(rawId)) continue;
          seenIds.add(rawId);
        }
        collected.push(item);
      }

      const decision = decideNextCloudflarePage({
        resultInfo: parsed.resultInfo,
        pageItemCount: parsed.items.length,
        currentPage,
        fetchedCount: seenIds.size,
        maxPages,
        usedCursor,
        hadResultInfo,
        expectedTotalPages,
        expectedTotalCount,
      });

      if (decision.incompleteReason) {
        throw new Error(
          `CLOUDFLARE_PAGINATION_INCOMPLETE: ${fieldName} (${decision.incompleteReason}, page=${currentPage}, fetched=${seenIds.size})`,
        );
      }

      if (parsed.resultInfo !== null) {
        hadResultInfo = true;
        if (parsed.resultInfo.totalPages !== null) {
          expectedTotalPages =
            expectedTotalPages === null
              ? parsed.resultInfo.totalPages
              : Math.max(expectedTotalPages, parsed.resultInfo.totalPages);
        }
        if (parsed.resultInfo.totalCount !== null) {
          expectedTotalCount =
            expectedTotalCount === null
              ? parsed.resultInfo.totalCount
              : Math.max(expectedTotalCount, parsed.resultInfo.totalCount);
        }
      }

      if (!decision.hasMore) {
        break;
      }

      if (parsed.items.length === 0) {
        throw new Error(
          `CLOUDFLARE_PAGINATION_INCOMPLETE: ${fieldName} page=${currentPage} returned 0 items while hasMore=true`,
        );
      }

      if (typeof decision.nextCursor === 'string') {
        if (seenCursors.has(decision.nextCursor)) {
          throw new Error(
            `CLOUDFLARE_PAGINATION_INCOMPLETE: ${fieldName} cursor repeated (${decision.nextCursor})`,
          );
        }
        seenCursors.add(decision.nextCursor);
        currentCursor = decision.nextCursor;
        currentPage = decision.nextPage ?? currentPage + 1;
      } else if (typeof decision.nextPage === 'number') {
        currentCursor = null;
        currentPage = decision.nextPage;
      } else {
        throw new Error(
          `CLOUDFLARE_PAGINATION_INCOMPLETE: ${fieldName} page=${currentPage} missing next page or cursor`,
        );
      }
    }

    return collected;
  }

  /**
   * 一覧に現れなかった、またはタグが欠けている参照済み version_id を単体エンドポイントから直接照会する。
   * allowNotFound=true の場合のみ HTTP 404 を記録してスキップし、それ以外の失敗・不正応答は
   * CLOUDFLARE_PAGINATION_INCOMPLETE でフェイルクローズする。
   * @param {string} base
   * @param {string} versionId
   * @param {Record<string, string>} headers
   * @param {{ allowNotFound?: boolean }} [options]
   */
  async function fetchCloudflareVersionById(
    base,
    versionId,
    headers,
    { allowNotFound = false } = {},
  ) {
    const resp = await fetchImpl(
      `${base}/versions/${encodeURIComponent(versionId)}`,
      { headers },
    );
    if (!resp.ok) {
      if (allowNotFound && resp.status === 404) {
        log(
          `[cf-versions] 参照 version_id=${versionId} は Cloudflare 上で HTTP 404 のためスキップします`,
        );
        return null;
      }
      throw new Error(
        `CLOUDFLARE_PAGINATION_INCOMPLETE: Cloudflare API version 直接取得失敗 (versionId=${versionId}, HTTP ${resp.status})`,
      );
    }
    let json;
    try {
      json = await resp.json();
    } catch (error) {
      throw new Error(
        `CLOUDFLARE_PAGINATION_INCOMPLETE: Cloudflare API version JSON 解析失敗 (versionId=${versionId}, ${error instanceof Error ? error.message : String(error)})`,
      );
    }
    if (
      !json ||
      typeof json !== 'object' ||
      Array.isArray(json) ||
      json.success !== true ||
      !json.result ||
      typeof json.result !== 'object' ||
      Array.isArray(json.result)
    ) {
      throw new Error(
        `CLOUDFLARE_PAGINATION_INCOMPLETE: Cloudflare API version 応答が不正です (versionId=${versionId})`,
      );
    }
    const resolvedId =
      typeof json.result.id === 'string' ? json.result.id.trim() : '';
    if (resolvedId !== versionId) {
      throw new Error(
        `CLOUDFLARE_PAGINATION_INCOMPLETE: Cloudflare API version ID 不一致 (expected=${versionId}, actual=${resolvedId})`,
      );
    }
    return {
      id: resolvedId,
      tag:
        typeof json.result.annotations?.['workers/tag'] === 'string'
          ? json.result.annotations['workers/tag']
          : null,
    };
  }

  /**
   * Cloudflare REST API から Worker Deployments と Versions を全ページ取得する（10 件上限の Wrangler 一覧に依存しない）。
   * ページ不完全・カーソル循環・対象要求の参照 version 欠損は CLOUDFLARE_PAGINATION_INCOMPLETE でフェイルクローズする。
   * @param {{
   *   accountId: string,
   *   apiToken: string,
   *   workerName: string,
   *   targetDeployRequestIds?: readonly string[],
   * }} cf
   */
  async function defaultFetchCloudflareState({
    accountId,
    apiToken,
    workerName,
    targetDeployRequestIds,
  }) {
    const headers = {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
    };
    const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(workerName)}`;

    const [rawDeps, rawVers] = await Promise.all([
      fetchCloudflarePaginatedList(
        `${base}/deployments`,
        'deployments',
        headers,
      ),
      fetchCloudflarePaginatedList(`${base}/versions`, 'items', headers),
    ]);

    const cfDeployments = rawDeps.map((d) => ({
      id: String(d.id ?? '').trim(),
      createdOn: typeof d.created_on === 'string' ? d.created_on : null,
      message:
        typeof d.annotations?.['workers/message'] === 'string'
          ? d.annotations['workers/message']
          : null,
      versions: Array.isArray(d.versions)
        ? d.versions.map((v) => ({
            versionId: typeof v.version_id === 'string' ? v.version_id : null,
            percentage: typeof v.percentage === 'number' ? v.percentage : null,
          }))
        : null,
    }));

    const cfVersions = rawVers.map((v) => ({
      id: String(v.id ?? '').trim(),
      tag:
        typeof v.annotations?.['workers/tag'] === 'string'
          ? v.annotations['workers/tag']
          : null,
    }));

    const hasExplicitTargetFilter = targetDeployRequestIds != null;
    /** @type {Set<string> | null} */
    const targetRequestIdSet = hasExplicitTargetFilter
      ? new Set(
          targetDeployRequestIds
            .map((id) => (typeof id === 'string' ? id.trim() : ''))
            .filter(Boolean),
        )
      : null;

    const versionById = new Map(cfVersions.map((v) => [v.id, v]));
    /** @type {Set<string>} */
    const versionIdsNeedingDetail = new Set();
    if (!hasExplicitTargetFilter || targetRequestIdSet.size > 0) {
      for (const dep of cfDeployments) {
        const parsedMsg = parseStructuredKeyValues(dep.message);
        const depRequestId =
          parsedMsg.ok && typeof parsedMsg.fields.deployRequestId === 'string'
            ? parsedMsg.fields.deployRequestId
            : '';
        if (depRequestId.length === 0) continue;
        if (
          targetRequestIdSet !== null &&
          !targetRequestIdSet.has(depRequestId)
        ) {
          continue;
        }
        if (!Array.isArray(dep.versions)) continue;
        for (const entry of dep.versions) {
          const vid =
            typeof entry.versionId === 'string' ? entry.versionId.trim() : '';
          if (vid.length === 0) continue;
          const listedVersion = versionById.get(vid);
          if (
            listedVersion === undefined ||
            (listedVersion.tag === null && parsedMsg.fields.mode !== 'rollback')
          ) {
            versionIdsNeedingDetail.add(vid);
          }
        }
      }
    }

    if (versionIdsNeedingDetail.size > 0) {
      const allowNotFound = !hasExplicitTargetFilter;
      const resolvedVersions = await Promise.all(
        [...versionIdsNeedingDetail].map((versionId) =>
          fetchCloudflareVersionById(base, versionId, headers, {
            allowNotFound,
          }),
        ),
      );
      for (const ver of resolvedVersions) {
        if (ver === null) continue;
        const listedVersion = versionById.get(ver.id);
        if (listedVersion === undefined) {
          cfVersions.push(ver);
        } else {
          listedVersion.tag = ver.tag;
        }
      }
    }

    return { cfDeployments, cfVersions };
  }

  const fetchCloudflareState =
    overrides.fetchCloudflareState ?? defaultFetchCloudflareState;

  /**
   * 公開サイトの /build-info.json から稼働 SHA を観測する（例外を投げない補助観測）。
   * @param {string} siteUrl
   * @returns {Promise<string | null>}
   */
  async function probePublicBuildSha(siteUrl) {
    const trimmed = siteUrl.trim();
    if (!trimmed) return null;
    try {
      const resp = await fetchImpl(
        `${trimmed.replace(/\/$/, '')}/build-info.json`,
        {
          headers: { 'cache-control': 'no-cache' },
        },
      );
      if (!resp.ok) {
        errorLog(`公開 build-info.json の取得失敗（HTTP ${resp.status}）`);
        return null;
      }
      const json = await resp.json();
      return typeof json?.sha === 'string' && json.sha.trim().length > 0
        ? json.sha.trim()
        : null;
    } catch (error) {
      errorLog(`公開 build-info.json の取得失敗（${apiFailure(error)}）`);
      return null;
    }
  }

  /** @param {string} siteUrl */
  async function readBaselinePublicSha(siteUrl) {
    const baseUrl = siteUrl.replace(/\/$/, '');
    const options = {
      headers: { 'cache-control': 'no-cache' },
      redirect: /** @type {const} */ ('error'),
    };
    /** @param {string} path */
    async function read(path) {
      let response;
      let body;
      try {
        response = await fetchImpl(`${baseUrl}${path}`, options);
        if (response.status === 404 && path === '/build-info.json') return null;
        if (response.status === 200) body = await response.text();
      } catch (error) {
        throw new Error(
          `BASELINE_PUBLIC_SHA_UNAVAILABLE: 公開 ${path} の通信失敗`,
          { cause: error },
        );
      }
      if (body === undefined) {
        throw new Error(
          `BASELINE_PUBLIC_SHA_UNAVAILABLE: 公開 ${path} の取得失敗（HTTP ${response.status}）`,
        );
      }
      const html = response.headers
        .get('content-type')
        ?.toLowerCase()
        .startsWith('text/html');
      return { body, html };
    }

    const info = await read('/build-info.json');
    if (!info) return { sha: null, legacy: 'http-404' };
    if (info.html) {
      const root = await read('/');
      if (
        !root?.html ||
        !/<html[\s>]/i.test(info.body) ||
        info.body !== root.body
      ) {
        throw new Error(
          'BASELINE_PUBLIC_SHA_INVALID: 公開 /build-info.json がルートと同じ HTML ではありません',
        );
      }
      return { sha: null, legacy: 'root-html' };
    }
    let json;
    try {
      json = JSON.parse(info.body);
    } catch (error) {
      throw new Error(
        'BASELINE_PUBLIC_SHA_INVALID: 公開 /build-info.json の JSON が不正です',
        { cause: error },
      );
    }
    if (!isSha40(json?.sha)) {
      throw new Error(
        'BASELINE_PUBLIC_SHA_INVALID: 公開 /build-info.json の sha が不正です',
      );
    }
    return { sha: json.sha, legacy: null };
  }

  function selectForwardRange(
    repo,
    baseSha,
    targetSha,
    gitCwd,
    holdState,
    liveState,
    owners,
  ) {
    const commitsRaw = git(
      ['rev-list', '--first-parent', `${baseSha}..${targetSha}`],
      gitCwd,
    );
    const commitsNewestFirst = commitsRaw
      ? commitsRaw.split(/\r?\n/).filter(Boolean)
      : [];
    const commitMap = buildCommitContextMap(repo, commitsNewestFirst, gitCwd);
    const selection = selectHighestEligibleCommit({
      repoFullName: repo,
      commitsNewestFirst,
      commitMap,
      holdState,
      liveState,
      isAncestorFn: (a, b) => checkIsAncestor(a, b, gitCwd),
      owners,
    });

    return { selection, commitMap, commitsNewestFirst };
  }

  async function cmdVerifyAndBuild() {
    const repo = env.GH_REPO || env.GITHUB_REPOSITORY || '';
    const mode = (env.DEPLOY_MODE ?? 'auto').trim();
    const gitCwd = env.GIT_CWD || '.';
    const owners = resolveOwners(repo);

    const holdState = fetchHoldState(repo);
    const rawDeps = fetchGateDeployments(repo);
    const liveState = deriveLiveDeploymentState(rawDeps);
    const mainHead = git(['rev-parse', 'HEAD'], gitCwd);

    if (mode === 'auto') {
      const holdGate = evaluateDeployHoldGate({ mode: 'forward', holdState });
      if (
        !holdGate.ok ||
        !liveState.ok ||
        liveState.lastDeployed === null ||
        liveState.unresolved.length > 0 ||
        liveState.lastDeployed.sha === mainHead
      ) {
        const reason = !holdGate.ok
          ? holdGate.reason
          : !liveState.ok
            ? liveState.reason
            : liveState.lastDeployed === null
              ? 'BASELINE_NOT_ESTABLISHED'
              : liveState.unresolved.length > 0
                ? 'UNRESOLVED_IN_FLIGHT_DEPLOYMENT'
                : 'NO_UNDEPLOYED_COMMITS';
        writeGithubOutputs({ should_deploy: 'false', skip_reason: reason });
        appendSummary([
          `### Production Deploy: スキップ (\`${reason}\`)`,
          `- 公開状態: \`${holdState.kind}\` (${holdState.reason})`,
          `- 現在稼働 SHA: \`${liveState.lastDeployed?.sha ?? '未登録'}\``,
          `- main 先頭 SHA: \`${mainHead}\``,
        ]);
        return;
      }

      const { selection, commitMap, commitsNewestFirst } = selectForwardRange(
        repo,
        liveState.lastDeployed.sha,
        mainHead,
        gitCwd,
        holdState,
        liveState,
        owners,
      );

      if (!selection.eligible || !selection.targetSha) {
        writeGithubOutputs({
          should_deploy: 'false',
          skip_reason: selection.reason,
        });
        appendSummary([
          `### Production Deploy: 自動配信対象外 (\`${selection.reason}\`)`,
          `- 候補コミット件数: ${commitsNewestFirst.length}`,
          `- 意図されたスキップ: ${selection.intentionalSkip}`,
          ...selection.evaluations.map(
            (e) =>
              `- \`${e.sha.slice(0, 7)}\` (${e.kind}${e.prNumber ? ` #${e.prNumber}` : ''}): \`${e.reason}\``,
          ),
        ]);
        return;
      }

      const runId = env.GITHUB_RUN_ID ?? '0';
      const runAttempt = env.GITHUB_RUN_ATTEMPT ?? '1';
      const deployRequestId = `fwd-${runId}-${runAttempt}-${selection.targetSha.slice(0, 12)}`;
      const selectedCtx = commitMap.get(selection.targetSha);
      const prBodySha256 =
        selectedCtx?.kind === 'normal-pr' && selectedCtx.normalPr
          ? sha256Hex(selectedCtx.normalPr.body)
          : '';

      writeGithubOutputs({
        should_deploy: 'true',
        target_sha: selection.targetSha,
        deploy_mode: 'forward',
        deploy_request_id: deployRequestId,
        base_deployed_sha: liveState.lastDeployed.sha,
        pr_number: selection.prNumber ? String(selection.prNumber) : '',
        candidate_kind: selection.kind ?? '',
        hold_event_id: holdState.holdEventId ?? '',
        pr_body_sha256: prBodySha256,
        comments_sha256:
          selectedCtx?.kind === 'normal-pr'
            ? commentsDigest(selectedCtx.evidenceContext)
            : '',
        pre_release_decision: '公開可能',
      });
      appendSummary([
        `### Production Deploy: 配信候補確定 (\`${selection.targetSha.slice(0, 7)}\`)`,
        `- 種別: \`${selection.kind}\`${selection.prNumber ? ` (PR #${selection.prNumber})` : ''}`,
        `- 要求 ID: \`${deployRequestId}\``,
        `- 前回稼働 SHA: \`${liveState.lastDeployed.sha}\``,
        `- 保留解除 ID: \`${holdState.holdEventId}\``,
      ]);
      return;
    }

    // 手動モード: early-deploy / catch-up
    if (mode !== 'early-deploy' && mode !== 'catch-up') {
      throw new Error(`未対応の DEPLOY_MODE です: ${mode}`);
    }
    const targetSha = (env.TARGET_SHA ?? '').trim() || mainHead;
    if (!isSha40(targetSha)) {
      throw new Error(`TARGET_SHA が 40 桁 SHA ではありません: ${targetSha}`);
    }
    if (checkIsAncestor(targetSha, mainHead, gitCwd) !== true) {
      throw new Error(`TARGET_SHA (${targetSha}) は main の履歴上にありません`);
    }
    if (!liveState.ok || liveState.lastDeployed === null) {
      throw new Error(
        `基準稼働 SHA が未確立または不正です (${liveState.ok ? 'BASELINE_NOT_ESTABLISHED' : liveState.reason})`,
      );
    }
    if (liveState.unresolved.length > 0) {
      throw new Error(
        '未確定の in_progress/queued 配信が残っているため開始できません',
      );
    }
    if (
      checkIsAncestor(liveState.lastDeployed.sha, targetSha, gitCwd) !== true
    ) {
      throw new Error(
        'MANUAL_TARGET_NOT_FORWARD: 現行稼働版を含む配信先を指定してください。旧版への復帰には rollback を使います',
      );
    }
    const manualHoldGate = evaluateDeployHoldGate({ mode, holdState });
    if (!manualHoldGate.ok) {
      throw new Error(
        `${mode} は現在の保留状態 (${holdState.kind}) では実行できません (${manualHoldGate.reason})`,
      );
    }
    if (mode === 'early-deploy' && Number(env.GITHUB_RUN_ATTEMPT ?? '1') > 1) {
      const originalRun = ghJson([
        'api',
        `repos/${repo}/actions/runs/${env.GITHUB_RUN_ID}`,
      ]);
      if (
        'lastClosedAt' in holdState &&
        holdState.lastClosedAt !== null &&
        (compareStrictIso(holdState.lastClosedAt, originalRun?.created_at) ??
          0) >= 0
      ) {
        throw new Error(
          'HOLD_EVENT_ID_MISMATCH: 最初の実行要求後に保留が切り替わったため、新規 workflow_dispatch で再承認してください',
        );
      }
      const requestedMs = parseStrictIsoMs(originalRun?.created_at);
      if (
        requestedMs === null ||
        (compareStrictIso(
          liveState.lastDeployed.cfDeployedAt,
          originalRun?.created_at,
        ) ?? 0) >= 0
      ) {
        throw new Error(
          'STALE_MANUAL_DEPLOYMENT: 最初の実行要求後に稼働版が変化したため、新規 workflow_dispatch で再承認してください',
        );
      }
    }
    const reason = (env.DEPLOY_REASON ?? '').trim();
    if (reason.length === 0) {
      throw new Error(`${mode} には実行理由（reason）の指定が必須です`);
    }

    const runId = env.GITHUB_RUN_ID ?? '0';
    const runAttempt = env.GITHUB_RUN_ATTEMPT ?? '1';
    const prefix = mode === 'early-deploy' ? 'early' : 'catchup';
    const deployRequestId = `${prefix}-${runId}-${runAttempt}-${targetSha.slice(0, 12)}`;
    const preReleaseDecision = holdState.blocksDeploy ? '公開保留' : '公開可能';

    writeGithubOutputs({
      should_deploy: 'true',
      target_sha: targetSha,
      deploy_mode: mode,
      deploy_request_id: deployRequestId,
      base_deployed_sha: liveState.lastDeployed.sha,
      base_deployment_id: String(liveState.lastDeployed.databaseId),
      pr_number: '',
      candidate_kind: mode,
      hold_event_id: holdState.holdEventId ?? '',
      pr_body_sha256: '',
      pre_release_decision: preReleaseDecision,
    });
  }

  function cmdWriteArtifactManifest() {
    const distDir = resolve(env.DIST_DIR || '.target/dist');
    const outPath = resolve(env.MANIFEST_OUT || '.target/deploy-manifest.json');
    const targetSha = (env.TARGET_SHA ?? '').trim();
    const deployMode = (env.DEPLOY_MODE ?? '').trim();
    const deployRequestId = (env.DEPLOY_REQUEST_ID ?? '').trim();

    readAndValidateWranglerConfig(
      resolve(env.WRANGLER_CONFIG || '.target/wrangler.jsonc'),
    );
    const files = collectFilesRecursive(distDir);
    if (files.length === 0) {
      throw new Error(`成果物ディレクトリにファイルが存在しません: ${distDir}`);
    }
    const manifestObj = {
      schema: DEPLOY_RECORD_SCHEMA,
      targetSha,
      deployMode,
      deployRequestId,
      files,
    };
    const json = `${JSON.stringify(manifestObj, null, 2)}\n`;
    writeFileSync(outPath, json, 'utf8');
    const manifestSha256 = sha256Hex(json);
    writeGithubOutputs({ manifest_sha256: manifestSha256 });
    log(`deploy-manifest: ${files.length} files, sha256=${manifestSha256}`);
  }

  async function cmdDeploy() {
    const repo = env.GH_REPO || env.GITHUB_REPOSITORY || '';
    const owners = resolveOwners(repo);
    const targetSha = (env.TARGET_SHA ?? '').trim();
    const deployMode = (env.DEPLOY_MODE ?? '').trim();
    const deployRequestId = (env.DEPLOY_REQUEST_ID ?? '').trim();
    const baseDeployedSha = (env.BASE_DEPLOYED_SHA ?? '').trim();
    const baseDeploymentId = (env.BASE_DEPLOYMENT_ID ?? '').trim();
    const expectedManifestSha256 = (env.EXPECTED_MANIFEST_SHA256 ?? '').trim();
    const expectedHoldEventId =
      (env.EXPECTED_HOLD_EVENT_ID ?? '').trim() || null;
    const expectedPrBodySha256 = (env.EXPECTED_PR_BODY_SHA256 ?? '').trim();
    const prNumber = Number(env.PR_NUMBER ?? '');
    const candidateKind = (env.CANDIDATE_KIND ?? '').trim();
    const preReleaseDecision = (env.PRE_RELEASE_DECISION ?? '公開保留').trim();
    const selfRunId = Number(env.GITHUB_RUN_ID ?? '');
    const selfJobName = (env.SELF_JOB_NAME ?? 'deploy').trim();
    const accountId = (env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
    const apiToken = (env.CLOUDFLARE_API_TOKEN ?? '').trim();
    const bundleDir = (env.BUNDLE_DIR ?? '').trim() || 'deploy-bundle';
    const bundleDistDir = join(bundleDir, 'dist');
    const gateDir = (env.GATE_DIR ?? '').trim() || '.gate';

    if (!['forward', 'early-deploy', 'catch-up'].includes(deployMode)) {
      throw new Error(`未対応の DEPLOY_MODE です: ${deployMode}`);
    }
    if (!accountId || !apiToken) {
      throw new Error(
        'CLOUDFLARE_ACCOUNT_ID と CLOUDFLARE_API_TOKEN が必要です',
      );
    }

    // 1. 成果物マニフェストとファイル SHA-256 を verify-and-build 出力に対して検証
    const manifestPath = resolve(join(bundleDir, 'deploy-manifest.json'));
    const manifestRaw = readFileSync(manifestPath, 'utf8');
    const actualManifestSha256 = sha256Hex(manifestRaw);
    const manifest = JSON.parse(manifestRaw);
    const binding = verifyArtifactManifestBinding({
      expectedManifestSha256,
      actualManifestSha256,
      expectedTargetSha: targetSha,
      manifestTargetSha: manifest.targetSha,
      expectedDeployMode: deployMode,
      manifestDeployMode: manifest.deployMode,
      expectedDeployRequestId: deployRequestId,
      manifestDeployRequestId: manifest.deployRequestId,
    });
    if (!binding.ok) {
      throw new Error(`成果物マニフェスト検証失敗: ${binding.reason}`);
    }
    verifyBundleManifest(bundleDistDir, manifest);

    // 2. 信頼済み wrangler.jsonc と未配信コミットによる配信設定変更の有無を検証
    readAndValidateWranglerConfig(resolve(gateDir, 'wrangler.jsonc'));
    const gateHead = git(['rev-parse', 'HEAD'], gateDir);
    if (targetSha !== gateHead) {
      if (!checkNoGateDiff(targetSha, gateDir)) {
        throw new Error(
          `対象 SHA (${targetSha}) より新しい未配信コミットに配信設定/スクリプト変更が含まれるため中止します`,
        );
      }
    }

    // 3. 配信直前のライブ状態再検証（古い候補の実行順非依存除外・PR 本文/証跡の直前再確認）
    const liveDeps = fetchGateDeployments(repo);
    const liveState = deriveLiveDeploymentState(liveDeps);
    if (!liveState.ok || liveState.lastDeployed === null) {
      throw new Error(
        `稼働状態を取得できません (${liveState.ok ? 'BASELINE_NOT_ESTABLISHED' : liveState.reason})`,
      );
    }
    if (liveState.unresolved.length > 0) {
      throw new Error('未確定の配信が残っているため新規配信を中止します');
    }
    const isSuperseded = checkIsAncestor(
      targetSha,
      liveState.lastDeployed.sha,
      gateDir,
    );
    if (isSuperseded === null) {
      throw new Error(
        `GIT_HISTORY_UNAVAILABLE: 対象 SHA (${targetSha}) と現行稼働 SHA (${liveState.lastDeployed.sha}) の祖先関係を判定できないため配信を中止します`,
      );
    }
    if (isSuperseded === true) {
      writeGithubOutputs({ outcome: 'superseded' });
      appendSummary([
        `### Production Deploy: スキップ (\`ALREADY_SUPERSEDED\`)`,
        `- 対象 \`${targetSha}\` はすでに現行稼働版 \`${liveState.lastDeployed.sha}\` に含まれています。`,
      ]);
      return;
    }

    if (
      deployMode === 'early-deploy' &&
      (baseDeployedSha !== liveState.lastDeployed.sha ||
        baseDeploymentId !== String(liveState.lastDeployed.databaseId))
    ) {
      writeGithubOutputs({ outcome: 'aborted' });
      appendSummary([
        '### Production Deploy: `STALE_MANUAL_DEPLOYMENT`',
        '- 選定時点から稼働版が変化したか、選定時の配信記録が不明です。新規 workflow_dispatch で再承認してください。',
      ]);
      return;
    }

    if (
      (deployMode === 'early-deploy' || deployMode === 'catch-up') &&
      checkIsAncestor(liveState.lastDeployed.sha, targetSha, gateDir) !== true
    ) {
      writeGithubOutputs({ outcome: 'aborted' });
      appendSummary([
        '### Production Deploy: 現行稼働版を含むことを確認できないため開始前中止 (`MANUAL_TARGET_NOT_FORWARD`)',
      ]);
      return;
    }

    const preHoldState = fetchHoldState(repo);
    const preHoldGate = evaluateDeployHoldGate({
      mode: deployMode,
      holdState: preHoldState,
      expectedHoldEventId,
    });
    if (!preHoldGate.ok) {
      writeGithubOutputs({ outcome: 'aborted' });
      appendSummary([
        `### Production Deploy: 保留前提不成立のため開始前中止 (\`${preHoldGate.reason}\`)`,
        `- 公開状態: \`${preHoldState.kind}\` (${preHoldState.reason})`,
      ]);
      return;
    }

    if (deployMode === 'forward' && candidateKind === 'dependabot-pr') {
      // 途中の依存更新も含めて再照合し、古い候補への繰り下げは許さない。
      const { selection } = selectForwardRange(
        repo,
        liveState.lastDeployed.sha,
        targetSha,
        gateDir,
        preHoldState,
        liveState,
        owners,
      );
      // 選定後に稼働版が進んだ場合は、通常配信で進んだときだけ許可する。
      const live = liveState.lastDeployed;
      const sameOrAdvanced =
        baseDeployedSha === live.sha ||
        (live.deployMode === 'forward' &&
          checkIsAncestor(baseDeployedSha, live.sha, gateDir) === true);
      if (
        !selection.eligible ||
        selection.targetSha !== targetSha ||
        selection.kind !== candidateKind ||
        selection.prNumber !== prNumber ||
        !sameOrAdvanced
      ) {
        const reason = selection.eligible
          ? 'DEPENDABOT_CANDIDATE_CHANGED'
          : selection.reason;
        writeGithubOutputs({ outcome: 'aborted' });
        appendSummary([
          `### Production Deploy: 依存更新の直前再確認で不適格 (${reason})`,
        ]);
        return;
      }
    } else if (deployMode === 'forward') {
      if (candidateKind !== 'normal-pr')
        throw new Error('CANDIDATE_KIND が不正です');
      if (!Number.isInteger(prNumber) || prNumber < 1) {
        throw new Error(
          `normal-pr の配信直前再確認には正の整数 PR_NUMBER が必須です (PR_NUMBER=${env.PR_NUMBER ?? ''})`,
        );
      }
      const livePr = fetchNormalPrContext(repo, prNumber, targetSha, gateDir);
      if (!livePr) {
        throw new Error(`PR #${prNumber} の直前再確認に失敗しました`);
      }
      if (sha256Hex(livePr.normalPr.body) !== expectedPrBodySha256) {
        throw new Error(
          `PR #${prNumber} 本文が verify-and-build 後から変化したため中止します`,
        );
      }
      const recheck = evaluateNormalPrRelease({
        repoFullName: repo,
        pr: livePr.normalPr,
        evidenceContext: livePr.evidenceContext,
        holdState: preHoldState,
        expectedHoldEventId,
        liveState,
        isAncestorFn: (a, b) => checkIsAncestor(a, b, gateDir),
        owners,
      });
      if (!recheck.ok) {
        writeGithubOutputs({ outcome: 'aborted' });
        appendSummary([
          `### Production Deploy: 配信直前再確認で不適格 (\`${recheck.reason}\`)`,
        ]);
        return;
      }
      if (
        commentsDigest(livePr.evidenceContext) !== env.EXPECTED_COMMENTS_SHA256
      ) {
        throw new Error(
          `PR #${prNumber} 参照コメント本文が verify-and-build 後から変化したため中止します`,
        );
      }
    }

    // 4. Phase 1: 明示 Deployment 作成 + queued (phase=pre-fence) → Dekker フェンス
    const selfJobId = resolveSelfJobId(repo, selfRunId, selfJobName);
    const claimedAt = now();
    const createdDep = ghSend('POST', `repos/${repo}/deployments`, {
      ref: targetSha,
      environment: DEPLOY_RECORD_ENVIRONMENT,
      auto_merge: false,
      production_environment: true,
      required_contexts: [],
      payload: {
        schema: DEPLOY_RECORD_SCHEMA,
        deployMode,
        deployRequestId,
        targetSha,
        baseDeployedSha: liveState.lastDeployed.sha,
        candidateBaseDeployedSha: baseDeployedSha || liveState.lastDeployed.sha,
        prNumber: Number.isInteger(prNumber) && prNumber > 0 ? prNumber : null,
        preReleaseDecision,
        notifyPostDeploy: true,
        claimedAt,
        sourceRunId: selfRunId,
        sourceJobId: selfJobId,
        artifactSha256: expectedManifestSha256,
      },
    });
    if (createdDep?.sha !== targetSha) {
      throw new Error(
        `GitHub Deployment 登録 SHA 不一致: expected=${targetSha}, actual=${createdDep?.sha}`,
      );
    }
    const depId = createdDep.id;
    ghSend('POST', `repos/${repo}/deployments/${depId}/statuses`, {
      state: 'queued',
      auto_inactive: false,
      description: `v1 phase=${PHASE_PRE_FENCE}`,
    });

    if (
      repo === 'rymetry/e2e-zero-to-hero-gate-sandbox' &&
      deployMode === 'early-deploy' &&
      env.DEPLOY_REASON === 'sandbox-stop-before'
    ) {
      throw new Error('隔離環境で指定された位置の意図的な中断 (before)');
    }

    // Dekker フェンス: queued 永続化後に保留管理 Issue をライブ再読込する
    const fenceHold = fetchHoldState(repo);
    const fenceGate = evaluateDeployHoldGate({
      mode: deployMode,
      holdState: fenceHold,
      expectedHoldEventId,
    });
    if (!fenceGate.ok) {
      ghSend('POST', `repos/${repo}/deployments/${depId}/statuses`, {
        state: 'failure',
        auto_inactive: false,
        description:
          deployMode === 'early-deploy'
            ? 'ABORTED_BY_HOLD_STATE_CHANGE'
            : 'ABORTED_BY_CONCURRENT_HOLD',
      });
      writeGithubOutputs({ outcome: 'aborted' });
      appendSummary([
        `### Production Deploy: Dekker フェンスで中止 (Deployment #${depId})`,
        `- 公開状態: \`${fenceHold.kind}\` (${fenceGate.reason})`,
      ]);
      return;
    }

    // 5. Phase 2: Cloudflare 呼出直前に in_progress (phase=cf-dispatch-started) へ遷移
    ghSend('POST', `repos/${repo}/deployments/${depId}/statuses`, {
      state: 'in_progress',
      auto_inactive: false,
      description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
    });

    // 6. 隔離された .github/wrangler から静的アセットを配信
    execWrangler([
      'deploy',
      '--config',
      join(gateDir, 'wrangler.jsonc'),
      '--assets',
      bundleDistDir,
      '--tag',
      deployRequestId,
      '--message',
      `deployRequestId=${deployRequestId} mode=${deployMode} targetSha=${targetSha}`,
    ]);

    if (
      repo === 'rymetry/e2e-zero-to-hero-gate-sandbox' &&
      deployMode === 'early-deploy' &&
      env.DEPLOY_REASON === 'sandbox-stop-after'
    ) {
      throw new Error('隔離環境で指定された位置の意図的な中断 (after)');
    }

    // 7. Cloudflare REST API から実配信を一意照合して success 記録
    const { cfDeployments, cfVersions } = await fetchCloudflareState({
      accountId,
      apiToken,
      workerName: EXPECTED_WORKER_NAME,
      targetDeployRequestIds: [deployRequestId],
    });
    const recovery = evaluateCloudflareRecovery({
      deployment: {
        databaseId: depId,
        deployMode: /** @type {any} */ (deployMode),
        deployRequestId,
        targetSha,
        claimedAt,
      },
      statusHistory: [
        {
          state: 'in_progress',
          description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
        },
      ],
      sourceRunStatus: 'in_progress',
      cfDeployments,
      cfVersions,
    });

    if (recovery.action !== 'BACKFILL_SUCCESS') {
      throw new Error(
        `wrangler deploy 後に Cloudflare 実配信を一意特定できません (${recovery.reason})。reconcile で確認してください`,
      );
    }

    const description = formatSuccessStatusDescription({
      cfDeployedAt: recovery.cfDeployedAt,
      cfVersionId: recovery.cfVersionId,
      cfDeploymentId: recovery.cfDeploymentId,
    });
    ghSend('POST', `repos/${repo}/deployments/${depId}/statuses`, {
      state: 'success',
      auto_inactive: false,
      description,
    });
    writeGithubOutputs({
      outcome: 'success',
      github_deployment_id: String(depId),
      cf_version_id: recovery.cfVersionId,
      cf_deployment_id: recovery.cfDeploymentId,
      cf_deployed_at: recovery.cfDeployedAt,
    });
  }

  /**
   * 配信ジョブから未確定記録への移行を見落とさない順序で読み取り、保留期間も再確認する。
   * @param {string} repo
   * @param {ReturnType<typeof fetchHoldState>} initialHold
   * @param {{ runId: number, jobId: number } | null} excludeSelf
   */
  function observeStop(repo, initialHold, excludeSelf = null) {
    let activeDeployJobs = [];
    let jobsError = null;
    try {
      activeDeployJobs = fetchActiveDeployJobs(repo);
    } catch (error) {
      jobsError = error instanceof Error ? error : new Error(String(error));
    }
    let deployments = [];
    let deploymentsError = null;
    try {
      deployments = fetchGateDeployments(repo);
    } catch (error) {
      deploymentsError =
        error instanceof Error ? error : new Error(String(error));
    }

    const holdState = fetchHoldState(repo);
    const stop = evaluateStopConfirmation({
      holdState,
      expectedHoldEventId: initialHold.holdEventId,
      deployments,
      deploymentsFetchError: deploymentsError !== null,
      activeDeployJobs,
      jobsFetchError: jobsError !== null,
      excludeSelf,
    });
    return { holdState, stop, deployments, jobsError, deploymentsError };
  }

  async function cmdRollback() {
    const repo = env.GH_REPO || env.GITHUB_REPOSITORY || '';
    const targetSha = (env.TARGET_SHA ?? '').trim();
    const rollbackVersionId = (env.ROLLBACK_VERSION_ID ?? '').trim();
    const reason = (env.DEPLOY_REASON ?? '').trim();
    const selfRunId = Number(env.GITHUB_RUN_ID ?? '');
    const selfJobName = (env.SELF_JOB_NAME ?? 'deploy').trim();
    const accountId = (env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
    const apiToken = (env.CLOUDFLARE_API_TOKEN ?? '').trim();
    const siteUrl = (env.SITE_URL ?? '').trim();
    const gateDir = (env.GATE_DIR ?? '').trim() || '.gate';

    if (!isSha40(targetSha) || !rollbackVersionId || !reason) {
      throw new Error(
        'rollback には target_sha (40 桁)・rollback_version_id・reason が必須です',
      );
    }
    if (!accountId || !apiToken) {
      throw new Error(
        'CLOUDFLARE_ACCOUNT_ID と CLOUDFLARE_API_TOKEN が必要です',
      );
    }

    const selfJobId = resolveSelfJobId(repo, selfRunId, selfJobName);
    const {
      holdState,
      stop: stopCheck,
      deployments: rawDeps,
      jobsError,
      deploymentsError,
    } = observeStop(repo, fetchHoldState(repo), {
      runId: selfRunId,
      jobId: selfJobId,
    });
    if (jobsError) throw jobsError;
    if (deploymentsError) throw deploymentsError;
    if (stopCheck.status !== 'STOP_CONFIRMED') {
      throw new Error(
        `切り戻しには STOP_CONFIRMED が必須です (status=${stopCheck.status}, reason=${stopCheck.reason})`,
      );
    }

    const liveState = deriveLiveDeploymentState(rawDeps);
    if (!liveState.ok || liveState.lastDeployed === null) {
      throw new Error('切り戻し元の現行稼働 SHA を確定できません');
    }

    // Deployment 作成および wrangler rollback 呼び出し前に、履歴ペアと Cloudflare Versions の実在を検証する
    const preCfState = await fetchCloudflareState({
      accountId,
      apiToken,
      workerName: EXPECTED_WORKER_NAME,
      targetDeployRequestIds: [],
    });
    const rollbackTargetCheck = validateRollbackTarget({
      liveState,
      targetSha,
      rollbackVersionId,
      cfVersions: preCfState.cfVersions,
    });
    if (!rollbackTargetCheck.ok) {
      throw new Error(
        `切り戻し先の検証に失敗しました (${rollbackTargetCheck.reason}): targetSha=${targetSha}, rollbackVersionId=${rollbackVersionId}`,
      );
    }

    const fromSha = liveState.lastDeployed.sha;
    const runAttempt = env.GITHUB_RUN_ATTEMPT ?? '1';
    const deployRequestId = `rb-${selfRunId}-${runAttempt}-${targetSha.slice(0, 12)}`;
    const claimedAt = now();

    const createdDep = ghSend('POST', `repos/${repo}/deployments`, {
      ref: targetSha,
      environment: DEPLOY_RECORD_ENVIRONMENT,
      auto_merge: false,
      production_environment: true,
      required_contexts: [],
      payload: {
        schema: DEPLOY_RECORD_SCHEMA,
        deployMode: 'rollback',
        deployRequestId,
        targetSha,
        baseDeployedSha: fromSha,
        rollbackFromSha: fromSha,
        rollbackToVersionId: rollbackVersionId,
        preReleaseDecision: '公開保留',
        notifyPostDeploy: true,
        claimedAt,
        sourceRunId: selfRunId,
        sourceJobId: selfJobId,
        reason,
      },
    });
    if (createdDep?.sha !== targetSha) {
      throw new Error(
        `GitHub Deployment 登録 SHA 不一致: expected=${targetSha}, actual=${createdDep?.sha}`,
      );
    }
    const depId = createdDep.id;
    ghSend('POST', `repos/${repo}/deployments/${depId}/statuses`, {
      state: 'queued',
      auto_inactive: false,
      description: `v1 phase=${PHASE_PRE_FENCE}`,
    });

    const recheckHold = fetchHoldState(repo);
    const holdGate = evaluateDeployHoldGate({
      mode: 'rollback',
      holdState: recheckHold,
      expectedHoldEventId: holdState.holdEventId,
    });
    if (!holdGate.ok) {
      ghSend('POST', `repos/${repo}/deployments/${depId}/statuses`, {
        state: 'failure',
        auto_inactive: false,
        description:
          holdGate.reason === 'HOLD_EVENT_ID_MISMATCH'
            ? 'HOLD_EVENT_ID_MISMATCH'
            : 'ABORTED_HOLD_NOT_OPEN',
      });
      throw new Error(
        holdGate.reason === 'HOLD_EVENT_ID_MISMATCH'
          ? 'HOLD_EVENT_ID_MISMATCH: 切り戻し直前に保留期間が変わりました'
          : '切り戻し直前に保留管理 Issue が OPEN でなくなったため中止しました',
      );
    }

    ghSend('POST', `repos/${repo}/deployments/${depId}/statuses`, {
      state: 'in_progress',
      auto_inactive: false,
      description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
    });

    execWrangler([
      'rollback',
      rollbackVersionId,
      '--config',
      join(gateDir, 'wrangler.jsonc'),
      '--yes',
      '--message',
      `deployRequestId=${deployRequestId} mode=rollback targetSha=${targetSha}`,
    ]);

    const { cfDeployments, cfVersions } = await fetchCloudflareState({
      accountId,
      apiToken,
      workerName: EXPECTED_WORKER_NAME,
      targetDeployRequestIds: [deployRequestId],
    });
    const recovery = evaluateCloudflareRecovery({
      deployment: {
        databaseId: depId,
        deployMode: 'rollback',
        deployRequestId,
        targetSha,
        rollbackToVersionId: rollbackVersionId,
        claimedAt,
      },
      statusHistory: [
        {
          state: 'in_progress',
          description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
        },
      ],
      sourceRunStatus: 'in_progress',
      cfDeployments,
      cfVersions,
    });
    if (recovery.action !== 'BACKFILL_SUCCESS') {
      throw new Error(
        `wrangler rollback 後に Cloudflare 実配信を一意特定できません (${recovery.reason})。reconcile で確認してください`,
      );
    }

    const liveSha = siteUrl ? await probePublicBuildSha(siteUrl) : null;
    const liveShaMatchesTarget =
      liveSha === null ? 'unknown' : liveSha === targetSha ? 'true' : 'false';
    /** @type {'match' | 'mismatch' | 'unknown'} */
    const liveProbeStatus =
      liveShaMatchesTarget === 'true'
        ? 'match'
        : liveShaMatchesTarget === 'false'
          ? 'mismatch'
          : 'unknown';
    const isLiveUnverified = liveShaMatchesTarget !== 'true';

    ghSend('POST', `repos/${repo}/deployments/${depId}/statuses`, {
      state: 'success',
      auto_inactive: false,
      description: formatSuccessStatusDescriptionWithProbe({
        cfDeployedAt: recovery.cfDeployedAt,
        cfVersionId: recovery.cfVersionId,
        cfDeploymentId: recovery.cfDeploymentId,
        liveProbeStatus,
        warn: errorLog,
      }),
    });

    writeGithubOutputs({
      outcome: isLiveUnverified ? 'success_live_unverified' : 'success',
      github_deployment_id: String(depId),
      cf_version_id: recovery.cfVersionId,
      cf_deployment_id: recovery.cfDeploymentId,
      cf_deployed_at: recovery.cfDeployedAt,
      live_sha: liveSha ?? '',
      live_sha_matches_target: liveShaMatchesTarget,
    });

    const summaryLines = [
      isLiveUnverified
        ? `### Production Rollback: Cloudflare 反映済み（公開 SHA 未確認・要確認） (Deployment #${depId})`
        : `### Production Rollback 完了 (Deployment #${depId})`,
      `- 切り戻し元 SHA: \`${fromSha}\``,
      `- 切り戻し先 SHA: \`${targetSha}\``,
      `- 復帰先 Cloudflare Version ID: \`${rollbackVersionId}\``,
      `- 公開 URL \`/build-info.json\` SHA: \`${liveSha ?? '未取得'}\` (一致: \`${liveShaMatchesTarget}\`)`,
    ];
    if (liveSha !== null && liveSha !== targetSha) {
      summaryLines.push(
        `> 警告: 切り戻し後の公開 URL \`/build-info.json\` の SHA (\`${liveSha}\`) が targetSha (\`${targetSha}\`) と一致していません。観点 18 で公開サイトの実内容と稼働バージョンを直ちに確認してください。`,
      );
    } else if (!siteUrl) {
      summaryLines.push(
        '> 注意: SITE_URL が未設定のため、切り戻し後の公開 URL `/build-info.json` を照合できませんでした。観点 18 で公開サイトの稼働 SHA を直接確認してください。',
      );
    } else if (liveSha === null) {
      summaryLines.push(
        '> 注意: 切り戻し後の公開 URL `/build-info.json` を取得できませんでした。観点 18 で公開サイトの稼働 SHA を直接確認してください。',
      );
    }
    appendSummary(summaryLines);
  }

  /**
   * GraphQL の最新状態だけでは、過去の成功ステータスの有無を判定できない。
   * @param {string} repo
   * @param {ReturnType<typeof fetchReleaseDeployments>} records
   */
  function checkBaselineHistory(repo, records) {
    const pending = selectPendingBaseline(records);
    for (const record of records) {
      const statuses = ghJson([
        'api',
        `repos/${repo}/deployments/${record.databaseId}/statuses?per_page=2&page=1`,
      ]);
      if (
        !Array.isArray(statuses) ||
        (record === pending
          ? statuses.length !== 0
          : statuses.length !== 1 ||
            statuses[0]?.state !== 'failure' ||
            statuses[0].description !== record.latestDescription)
      ) {
        throw new Error(
          'BASELINE_ALREADY_REGISTERED: 基準登録のステータス履歴を確認できません',
        );
      }
    }
    return pending;
  }

  /** @param {string[]} targetDeployRequestIds */
  async function readLiveBaseline(targetDeployRequestIds = []) {
    const accountId = (env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
    const apiToken = (env.CLOUDFLARE_API_TOKEN ?? '').trim();
    const siteUrl = (env.SITE_URL ?? '').trim();
    if (!accountId || !apiToken || !siteUrl) {
      throw new Error(
        '基準登録の照合には CLOUDFLARE_ACCOUNT_ID・CLOUDFLARE_API_TOKEN・SITE_URL が必要です',
      );
    }
    const { cfDeployments, cfVersions } = await fetchCloudflareState({
      accountId,
      apiToken,
      workerName: EXPECTED_WORKER_NAME,
      targetDeployRequestIds,
    });
    const sorted = [...cfDeployments].sort(
      (a, b) => compareStrictIso(b.createdOn, a.createdOn) ?? 0,
    );
    const current = sorted[0];
    const version = current?.versions?.[0];
    const currentTime = now();
    const nowMs = parseStrictIsoMs(currentTime);
    if (
      !current ||
      nowMs === null ||
      cfDeployments.some((dep) => parseStrictIsoMs(dep.createdOn) === null) ||
      (compareStrictIso(current.createdOn, currentTime) ?? 1) > 0 ||
      (sorted.length > 1 &&
        compareStrictIso(current.createdOn, sorted[1].createdOn) === 0) ||
      cfDeployments.filter((dep) => dep.id === current.id).length !== 1 ||
      !Array.isArray(current.versions) ||
      current.versions.length !== 1 ||
      version?.percentage !== 100 ||
      ![current.id, version.versionId].every(
        (id) => typeof id === 'string' && /^\S+$/.test(id),
      ) ||
      !cfVersions.some((v) => v.id === version.versionId)
    ) {
      throw new Error(
        'BASELINE_CF_DEPLOYMENT_MISMATCH: Cloudflare の最新 100% 配信を一意に確認できません',
      );
    }
    const publicBuild = await readBaselinePublicSha(siteUrl);
    return { current, version, publicBuild, cfDeployments, cfVersions };
  }

  async function cmdSeedBaseline() {
    const repo = env.GH_REPO || env.GITHUB_REPOSITORY || '';
    const targetSha = (env.TARGET_SHA ?? '').trim();
    const cfDeployedAt = (env.CF_DEPLOYED_AT ?? '').trim();
    const cfVersionId = (env.CF_VERSION_ID ?? '').trim();
    const cfDeploymentId = (env.CF_DEPLOYMENT_ID ?? '').trim();
    const requestedMs = parseStrictIsoMs(cfDeployedAt);
    const sourceRunId = Number(env.GITHUB_RUN_ID ?? '');

    if (
      !isSha40(targetSha) ||
      requestedMs === null ||
      !Number.isSafeInteger(sourceRunId) ||
      sourceRunId <= 0
    ) {
      throw new Error(
        'seed-baseline には 40 桁 target_sha と ISO 形式 cf_deployed_at、実行元 run ID が必須です',
      );
    }
    const existing = checkBaselineHistory(repo, fetchReleaseDeployments(repo));
    const { current, version, publicBuild } = await readLiveBaseline();
    if (
      current.id !== cfDeploymentId ||
      version.versionId !== cfVersionId ||
      compareStrictIso(current.createdOn, cfDeployedAt) !== 0
    ) {
      throw new Error(
        'BASELINE_CF_DEPLOYMENT_MISMATCH: 入力された Deployment ID・Version ID・実配信時刻は Cloudflare の最新 100% 配信と一致しません',
      );
    }
    const description = formatSuccessStatusDescription({
      cfDeployedAt: current.createdOn,
      cfVersionId,
      cfDeploymentId,
    });
    const legacyBaselineBuildId = (env.LEGACY_BASELINE_BUILD_ID ?? '').trim();
    const legacyReason = (env.DEPLOY_REASON ?? '').trim();
    const legacyVerified =
      publicBuild.legacy !== null &&
      /^[A-Za-z0-9_-]+$/.test(legacyBaselineBuildId) &&
      legacyReason.length > 0;
    if (publicBuild.sha !== targetSha && !legacyVerified) {
      throw new Error(
        publicBuild.legacy
          ? 'BASELINE_PUBLIC_SHA_MISMATCH: 旧版のため確認済みの Workers Builds ID と理由を指定してください'
          : 'BASELINE_PUBLIC_SHA_MISMATCH: 公開 URL の稼働 SHA が入力された SHA と一致しません',
      );
    }
    const baselineShaVerification = legacyVerified
      ? 'legacy-build-record'
      : 'public-build-info';
    const baselineIdentity = {
      schema: DEPLOY_RECORD_SCHEMA,
      deployMode: 'baseline',
      deployRequestId: `baseline-${targetSha.slice(0, 12)}`,
      targetSha,
      baseDeployedSha: null,
      preReleaseDecision: '未確認',
      notifyPostDeploy: false,
      cfDeployedAt: current.createdOn,
      cfVersionId,
      cfDeploymentId,
      baselineShaVerification,
      ...(legacyVerified
        ? {
            legacyBaselineBuildId,
            legacyBuildInfoEvidence: publicBuild.legacy,
            reason: legacyReason,
          }
        : {}),
    };
    let deploymentId;
    if (existing) {
      const payload = existing.payload;
      if (
        !payload ||
        Object.entries(baselineIdentity).some(
          ([key, value]) => payload[key] !== value,
        )
      ) {
        throw new Error(
          'BASELINE_ALREADY_REGISTERED: 中断した基準登録の内容が一致しません',
        );
      }
      deploymentId = existing.databaseId;
    } else {
      const created = ghSend('POST', `repos/${repo}/deployments`, {
        ref: targetSha,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        auto_merge: false,
        production_environment: true,
        required_contexts: [],
        payload: {
          ...baselineIdentity,
          claimedAt: now(),
          sourceRunId,
        },
      });
      if (created?.sha !== targetSha) {
        throw new Error(
          `GitHub Deployment 登録 SHA 不一致: expected=${targetSha}, actual=${created?.sha}`,
        );
      }
      if (!Number.isSafeInteger(created.id) || created.id <= 0) {
        throw new Error(
          'BASELINE_INVALID_DEPLOYMENT_ID: GitHub Deployment ID が不正です',
        );
      }
      deploymentId = created.id;
    }
    ghSend('POST', `repos/${repo}/deployments/${deploymentId}/statuses`, {
      state: 'success',
      auto_inactive: false,
      description,
    });
    writeGithubOutputs({ outcome: 'baseline_seeded' });
    appendSummary([
      `### Baseline Seed 完了 (Deployment #${deploymentId})`,
      `- 基準 SHA: \`${targetSha}\``,
      `- Cloudflare 実配信時刻: \`${current.createdOn}\``,
      `- SHA 照合方式: \`${baselineShaVerification}\``,
      ...(legacyVerified
        ? [`- 確認済み Workers Builds ID: \`${legacyBaselineBuildId}\``]
        : []),
      '- `notifyPostDeploy: false` のため観点 18 通知は発行されません。',
    ]);
  }

  /** @param {ReturnType<typeof fetchReleaseDeployments>} records */
  function inspectRecoveryHistory(records) {
    const liveState = deriveLiveDeploymentState(records);
    let pendingError = null;
    try {
      assertDeploymentRecords(records, { pendingOnly: true });
    } catch (error) {
      pendingError = error instanceof Error ? error : new Error(String(error));
    }

    let historyError = !liveState.ok
      ? `本番配信履歴に不正な SUCCESS レコード (${liveState.reason})`
      : null;
    if (pendingError === null && historyError === null) {
      try {
        assertDeploymentRecords(records);
      } catch (error) {
        historyError = `本番配信履歴に不正な確定済みレコード (${error instanceof Error ? error.message : String(error)})`;
      }
    }
    return { liveState, pendingError, historyError };
  }

  /**
   * @param {string} repo
   * @param {Record<string,any>|null} payload
   * @param {string} kind
   * @param {number} self
   */
  function verifyRecoverySource(repo, payload, kind, self) {
    const runId = payload?.sourceRunId;
    const jobId = payload?.sourceJobId;
    if (runId === undefined && jobId === undefined && kind === 'exclude-failed')
      return;
    if (!Number.isSafeInteger(runId) || runId < 1 || runId === self)
      throw new Error('RECOVERY_SOURCE_RUN: 実行元 ID が不正です');
    const notFound = Symbol('HTTP 404');
    function read(path, label) {
      try {
        return ghJson(['api', `repos/${repo}/actions/${path}`]);
      } catch (error) {
        if (kind !== 'duplicate' && isGhHttpStatus(error, 404)) return notFound;
        throw new Error(`RECOVERY_SOURCE_${label}: ${apiFailure(error)}`, {
          cause: error,
        });
      }
    }
    const run = read(`runs/${runId}`, 'RUN');
    const missing = run === notFound;
    if (
      !missing &&
      (kind === 'missing-run' ||
        run?.id !== runId ||
        run.status !== 'completed')
    ) {
      throw new Error(
        'RECOVERY_SOURCE_RUN: 実行元の状態が指定した復旧方法と一致しません',
      );
    }
    if (jobId !== undefined) {
      if (!Number.isSafeInteger(jobId) || jobId < 1)
        throw new Error('RECOVERY_SOURCE_JOB: 実行元のジョブ ID が不正です');
      const job = read(`jobs/${jobId}`, 'JOB');
      if (
        !(missing && job === notFound) &&
        (job?.id !== jobId ||
          job.run_id !== runId ||
          job.status !== 'completed')
      )
        throw new Error(
          'RECOVERY_SOURCE_JOB: 実行元のジョブが終了したと確認できません',
        );
    }
    if (!missing) return;
    // 絞り込み付きの検索は結果に上限がある。全件の取得と、自分の実行が見えていることを別途確かめる。
    const runs = fetchCompleteActionsList(
      (page) => {
        const response = ghJson([
          'api',
          `repos/${repo}/actions/runs?per_page=100&page=${page}`,
        ]);
        if (!Number.isSafeInteger(response?.total_count))
          throw new Error('RECOVERY_SOURCE_RUN: total_count が不正です');
        return response;
      },
      'workflow_runs',
      '復旧時の実行一覧',
    );
    if (
      runs.some((r) => r.id === runId) ||
      !runs.some(
        (r) =>
          r.id === self &&
          r.status === 'in_progress' &&
          r.path === '.github/workflows/deploy-production-manual.yml',
      )
    ) {
      throw new Error('RECOVERY_SOURCE_RUN: 実行元の削除を確認できません');
    }
  }

  /**
   * @param {string} repo
   * @param {ReturnType<typeof fetchReleaseDeployments>} records
   * @param {string} kind
   * @param {number|null} id
   */
  async function reconcileRecord(repo, records, kind, id) {
    const plan = planDeploymentRecovery(records, id, kind);
    if (!plan) {
      writeGithubOutputs({ outcome: 'noop' });
      appendSummary([
        `- Deployment #${id} の復旧記録を確認しました。重複登録はしません。`,
      ]);
      return;
    }
    const { target, peer } = plan;
    const self = Number(env.GITHUB_RUN_ID);
    const reason = env.DEPLOY_REASON?.trim();
    const description = `v1 recovery=${kind} target=${id} run=${self} reason=${reason}`;
    if (
      !Number.isSafeInteger(self) ||
      self < 1 ||
      !reason ||
      /[\r\n\u2028\u2029]/.test(reason) ||
      description.length > STATUS_DESCRIPTION_MAX_LENGTH
    )
      throw new Error(
        'RECOVERY_INPUT: 実行 ID と根拠を含む 1 行の理由が必要です。監査記録は 140 文字以内にしてください',
      );
    const initial = fetchHoldState(repo);
    if (initial.kind !== 'OPEN')
      throw new Error('RECOVERY_HOLD: 保留管理 Issue を再オープンしてください');
    if (!plan.live) checkBaselineHistory(repo, records);
    verifyRecoverySource(repo, target.payload, kind, self);
    const observation = await readLiveBaseline(
      peer ? [target.payload.deployRequestId] : [],
    );
    assertRecoveryObservation(plan, observation, {
      sha: env.TARGET_SHA?.trim(),
      deploymentId: env.CF_DEPLOYMENT_ID?.trim(),
      versionId: env.CF_VERSION_ID?.trim(),
      deployedAt: env.CF_DEPLOYED_AT?.trim(),
      confirm: env.CONFIRM_NOT_DEPLOYED_ON_CLOUDFLARE === 'true',
      legacyBuildId: env.LEGACY_BASELINE_BUILD_ID?.trim() ?? '',
    });

    const active = fetchActiveDeployJobs(repo).filter(
      (job) =>
        DEPLOY_MUTATING_JOB_NAMES.includes(job.jobName) &&
        job.status === 'in_progress',
    );
    if (
      active.length !== 1 ||
      active[0].runId !== self ||
      active[0].jobName !== 'deploy' ||
      active[0].workflowPath !==
        '.github/workflows/deploy-production-manual.yml'
    )
      throw new Error(
        'RECOVERY_ACTIVE_JOB: 自分以外の配信ジョブがないことを確認できません',
      );
    if (!isDeepStrictEqual(fetchReleaseDeployments(repo), records))
      throw new Error(
        'RECOVERY_HISTORY_CHANGED: 照合中に配信記録が変わりました',
      );
    verifyRecoveryReceipt(repo, target, ghJson, kind);
    if (peer && peer.latestState !== 'SUCCESS')
      verifyRecoveryReceipt(repo, peer, ghJson, kind);
    const gate = evaluateDeployHoldGate({
      mode: 'rollback',
      holdState: fetchHoldState(repo),
      expectedHoldEventId: initial.holdEventId,
    });
    if (!gate.ok) throw new Error(`RECOVERY_HOLD: ${gate.reason}`);

    ghSend('POST', `repos/${repo}/deployments/${id}/statuses`, {
      state: 'failure',
      auto_inactive: false,
      description,
      log_url: `https://github.com/${repo}/actions/runs/${self}`,
    });
    const after = fetchGateDeployments(repo);
    const expected = records.map((record) =>
      record === target
        ? { ...target, latestDescription: description, latestState: 'FAILURE' }
        : record,
    );
    if (!isDeepStrictEqual(after, expected))
      throw new Error(
        'RECOVERY_READBACK: 監査記録を確認できません。再実行前に最新状態を確認してください',
      );
    const { current, version, publicBuild } = observation;
    appendSummary([
      `- 復旧対象 #${id} (${kind})、実行元 ${target.payload?.sourceRunId ?? '記録なし'}、復旧 run ${self}、理由 ${reason}`,
      `- 稼働版 ${current.id} / ${version.versionId} / ${current.createdOn} / ${publicBuild.sha ?? env.LEGACY_BASELINE_BUILD_ID}`,
      ...(peer
        ? [
            `- 残した Deployment #${peer.databaseId} の状態は ${peer.latestState ?? '未記録'} です。未確定なら通常の reconcile で照合してください。`,
          ]
        : []),
      '- 保留を維持し、停止確認を再実行してください。',
    ]);
    writeGithubOutputs({ outcome: 'cleared' });
  }

  async function cmdReconcile() {
    const repo = env.GH_REPO || env.GITHUB_REPOSITORY || '';
    const accountId = (env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
    const apiToken = (env.CLOUDFLARE_API_TOKEN ?? '').trim();
    const selfRunId = (env.GITHUB_RUN_ID ?? '0').trim();
    const confirmNotDeployed =
      (env.CONFIRM_NOT_DEPLOYED_ON_CLOUDFLARE ?? '').trim() === 'true';
    const overrideReason = (env.DEPLOY_REASON ?? '').trim();
    const targetDeploymentId = parseTargetDeploymentId(
      env.TARGET_DEPLOYMENT_ID,
    );

    const rawDeps = fetchReleaseDeployments(repo);
    const kind = env.RECOVERY_KIND?.trim() || 'standard';
    if (kind !== 'standard')
      return reconcileRecord(repo, rawDeps, kind, targetDeploymentId);
    // 基準登録は配信を行わない。通常配信の「Cloudflare 一致 0 件」は未成立の証明にならない。
    if (
      rawDeps.some(
        (dep) =>
          (dep.payload?.deployMode === 'baseline' ||
            dep.payload?.deployRequestId?.startsWith?.('baseline-')) &&
          (dep.databaseId === targetDeploymentId ||
            !['SUCCESS', 'FAILURE'].includes(dep.latestState)),
      )
    ) {
      const pending = checkBaselineHistory(repo, rawDeps);
      if (
        !pending ||
        pending.databaseId !== targetDeploymentId ||
        !overrideReason ||
        !/^[1-9]\d*$/.test(selfRunId)
      ) {
        throw new Error(
          'BASELINE_RECONCILE_REQUIRED: 同じ入力で seed-baseline を再実行するか、基準登録の未成立を確認して target_deployment_id と根拠を含む reason を指定してください',
        );
      }
      const sourceRunId = pending.payload.sourceRunId;
      let run;
      try {
        run = ghJson(['api', `repos/${repo}/actions/runs/${sourceRunId}`]);
      } catch (error) {
        const missing = isGhHttpStatus(error, 404);
        const reason = missing
          ? 'BASELINE_SOURCE_RUN_MISSING'
          : 'BASELINE_SOURCE_RUN_UNAVAILABLE';
        throw new Error(
          `${reason}: 基準登録 #${pending.databaseId} の実行元 run #${sourceRunId} を取得できません（${missing ? 'HTTP 404' : apiFailure(error)}）。実行元の終了を確認できないため停止を維持します。閲覧権限と run の有無を確認してください。稼働版が同じ場合は元の入力で seed-baseline を再実行できます。削除が確認できた場合は docs/release-recovery.md の missing-run を参照してください。`,
          { cause: error },
        );
      }
      if (run?.id !== sourceRunId || run.status !== 'completed') {
        throw new Error(
          'BASELINE_SOURCE_RUN_PENDING: 基準登録の実行元が終了したことを確認できません',
        );
      }
      const { current, version, publicBuild } = await readLiveBaseline();
      ghSend(
        'POST',
        `repos/${repo}/deployments/${pending.databaseId}/statuses`,
        {
          state: 'failure',
          auto_inactive: false,
          description: `v1 reconciled=baseline-not-registered run=${selfRunId}`,
        },
      );
      appendSummary([
        `- 基準登録 #${pending.databaseId} は実行元 run ${sourceRunId} が completed で、ステータス履歴が空のため未成立と確認しました。理由: ${overrideReason}`,
        `- 稼働版: Deployment ${current.id}, Version ${version.versionId}, ${current.createdOn}, 公開 SHA または旧版の根拠: ${publicBuild.sha ?? publicBuild.legacy}`,
      ]);
      writeGithubOutputs({ outcome: 'cleared' });
      return;
    }
    const { liveState, pendingError, historyError } =
      inspectRecoveryHistory(rawDeps);
    if (pendingError !== null) {
      writeGithubOutputs({ outcome: 'indeterminate' });
      appendSummary([
        '### Reconcile: 未確定の配信記録を識別できないため停止を維持します',
      ]);
      throw pendingError;
    }
    const corruptHistorySummaryLines =
      historyError !== null
        ? [
            `### Reconcile: ${historyError}`,
            '- `sandbox-release-3207501` Deployment の履歴に不正な記録が存在するため、通常配信はフェイルクローズで停止中です。該当 Deployment の記録内容を確認してください。',
          ]
        : null;
    if (liveState.unresolved.length === 0) {
      if (corruptHistorySummaryLines !== null) {
        appendSummary(corruptHistorySummaryLines);
        writeGithubOutputs({ outcome: 'indeterminate' });
        throw new Error(`${historyError} があるため停止を維持します`);
      }
      appendSummary(['### Reconcile: 未確定の配信はありません']);
      writeGithubOutputs({ outcome: 'noop' });
      return;
    }

    // 実配信を複数の GitHub 記録に割り当てないよう、書き込み前に全履歴で対応を調べる。
    const claimedRequests = new Set();
    const ambiguousRequests = new Set();
    const recordedDeployments = new Set();
    for (const record of rawDeps) {
      if (record.latestState !== 'SUCCESS') continue;
      claimedRequests.add(record.payload?.deployRequestId);
      const { cfDeploymentId } = extractRealCfDeploymentMeta({
        deployMode: record.payload?.deployMode,
        latestDescription: record.latestDescription,
        payload: record.payload,
      });
      if (cfDeploymentId) recordedDeployments.add(cfDeploymentId);
    }
    for (const { payload } of liveState.unresolved) {
      const request = payload?.deployRequestId;
      if (claimedRequests.has(request)) ambiguousRequests.add(request);
      claimedRequests.add(request);
    }

    const targetDeployRequestIds = [
      ...new Set(
        liveState.unresolved
          .filter(
            (dep) =>
              dep.payload?.deployMode !== 'rollback' &&
              !ambiguousRequests.has(dep.payload?.deployRequestId),
          )
          .map((dep) =>
            typeof dep.payload?.deployRequestId === 'string'
              ? dep.payload.deployRequestId.trim()
              : '',
          )
          .filter(Boolean),
      ),
    ];

    let cfDeployments = [];
    let cfVersions = [];
    let cfApiError = false;
    try {
      const cf = await fetchCloudflareState({
        accountId,
        apiToken,
        workerName: EXPECTED_WORKER_NAME,
        targetDeployRequestIds,
      });
      cfDeployments = cf.cfDeployments;
      cfVersions = cf.cfVersions;
    } catch (error) {
      cfApiError = true;
      errorLog(error instanceof Error ? error.message : String(error));
    }

    let backfilledAny = false;
    let unresolvedRemaining = 0;

    for (const dep of liveState.unresolved) {
      const payload = dep.payload ?? {};
      if (ambiguousRequests.has(payload.deployRequestId)) {
        unresolvedRemaining += 1;
        appendSummary([
          `- Deployment #${dep.databaseId}: 要求 ID が他の記録と重複するため停止を維持します (AMBIGUOUS_DEPLOYMENT_IDENTITY)`,
        ]);
        continue;
      }
      /** @type {Array<{ state: string, description: string | null }>} */
      let statusHistory = [];
      // REST の履歴にまだ反映されていない配信開始も判定に含める。
      if (dep.latestState !== null) {
        statusHistory.push({
          state: dep.latestState,
          description: dep.latestDescription ?? null,
        });
      }
      let statusHistoryFetchError = false;
      try {
        for (let page = 1; ; page += 1) {
          const batch = ghJson([
            'api',
            `repos/${repo}/deployments/${dep.databaseId}/statuses?per_page=100&page=${page}`,
          ]);
          if (!Array.isArray(batch)) {
            statusHistoryFetchError = true;
            statusHistory = [];
            break;
          }
          for (const s of batch) {
            statusHistory.push({
              state: s?.state ?? '',
              description: s?.description ?? null,
            });
          }
          if (batch.length < 100) break;
        }
      } catch (error) {
        statusHistoryFetchError = true;
        statusHistory = [];
        errorLog(error instanceof Error ? error.message : String(error));
      }

      let sourceRunStatus = null;
      let sourceRunError = null;
      if (
        Number.isSafeInteger(payload.sourceRunId) &&
        payload.sourceRunId > 0
      ) {
        try {
          const run = ghJson([
            'api',
            `repos/${repo}/actions/runs/${payload.sourceRunId}`,
          ]);
          if (run?.id !== payload.sourceRunId) {
            sourceRunError = 'SOURCE_RUN_ID_MISMATCH';
          } else if (run.status !== 'completed') {
            sourceRunError = 'SOURCE_RUN_NOT_COMPLETED_OR_UNPROVEN';
          } else {
            sourceRunStatus = run.status;
          }
        } catch (error) {
          sourceRunError = `SOURCE_RUN_UNAVAILABLE: ${apiFailure(error)}`;
          if (isGhHttpStatus(error, 404))
            appendSummary([
              '- 削除が確認できた場合は docs/release-recovery.md の missing-run を参照してください。',
            ]);
        }
      } else {
        sourceRunError = 'SOURCE_RUN_ID_INVALID';
      }
      if (sourceRunError) {
        appendSummary([
          `- Deployment #${dep.databaseId}: 実行元 run を確認できません (${sourceRunError})`,
        ]);
      }

      const res = evaluateCloudflareRecovery({
        deployment: {
          databaseId: dep.databaseId,
          deployMode: payload.deployMode ?? 'forward',
          deployRequestId: payload.deployRequestId ?? '',
          targetSha: payload.targetSha ?? dep.sha,
          rollbackToVersionId: payload.rollbackToVersionId ?? null,
          claimedAt: payload.claimedAt ?? '',
        },
        statusHistory,
        statusHistoryFetchError,
        sourceRunStatus,
        cfDeployments,
        cfVersions,
        cfApiError,
      });

      if (res.action === 'BACKFILL_SUCCESS') {
        if (recordedDeployments.has(res.cfDeploymentId)) {
          unresolvedRemaining += 1;
          appendSummary([
            `- Deployment #${dep.databaseId}: Cloudflare の配信 ID が登録済みのため停止を維持します (AMBIGUOUS_DEPLOYMENT_IDENTITY)`,
          ]);
          continue;
        }
        ghSend('POST', `repos/${repo}/deployments/${dep.databaseId}/statuses`, {
          state: 'success',
          auto_inactive: false,
          description: formatSuccessStatusDescription({
            cfDeployedAt: res.cfDeployedAt,
            cfVersionId: res.cfVersionId,
            cfDeploymentId: res.cfDeploymentId,
          }),
        });
        backfilledAny = true;
        appendSummary([
          `- Deployment #${dep.databaseId} (\`${payload.deployRequestId}\`): Cloudflare 実配信 \`${res.cfDeploymentId}\` を一意特定し、再配信なしで \`success\` を補完しました (\`${res.cfDeployedAt}\`)`,
        ]);
        continue;
      }

      if (res.action === 'CLEAR_NOT_STARTED_PRE_DISPATCH') {
        ghSend('POST', `repos/${repo}/deployments/${dep.databaseId}/statuses`, {
          state: 'failure',
          auto_inactive: false,
          description: `v1 reconciled=not-started-pre-dispatch run=${selfRunId}`,
        });
        appendSummary([
          `- Deployment #${dep.databaseId} (\`${payload.deployRequestId}\`): 実行元終了＋\`phase=pre-fence\` のみ＋Cloudflare 一致 0 件を証明できたため、未配信として解消しました`,
        ]);
        continue;
      }

      if (
        res.action === 'INDETERMINATE' &&
        (sourceRunError ||
          statusHistoryFetchError ||
          res.reason === 'INVALID_DEPLOYMENT_RECORD' ||
          statusHistory.some(
            (st) => !['queued', 'in_progress'].includes(st.state.toLowerCase()),
          ))
      ) {
        unresolvedRemaining += 1;
        appendSummary([
          `- Deployment #${dep.databaseId}: 実行元と配信履歴を確認できるまで未配信の確定を止めます (${res.reason})`,
        ]);
        continue;
      }

      const override = evaluateManualReconcileOverride({
        deploymentId: dep.databaseId,
        recoveryAction: res.action,
        confirmNotDeployed,
        targetDeploymentId,
        reason: overrideReason,
        cfApiError,
      });
      if (override.allowed) {
        ghSend('POST', `repos/${repo}/deployments/${dep.databaseId}/statuses`, {
          state: 'failure',
          auto_inactive: false,
          description: `v1 reconciled=manual-not-deployed run=${selfRunId}`,
        });
        appendSummary([
          `- Deployment #${dep.databaseId}: 手動 Cloudflare 実確認に基づき未配信として解消しました (理由: ${overrideReason})`,
        ]);
        continue;
      }

      unresolvedRemaining += 1;
      if (res.action === 'CONFLICT_MULTIPLE_MATCHES') {
        appendSummary([
          `- Deployment #${dep.databaseId} (\`${payload.deployRequestId}\`): **複数一致競合のため停止維持 (\`CONFLICT_MULTIPLE_MATCHES\`)** (\`${res.reason}\`)`,
          '  - Cloudflare 上に同一 `deployRequestId` と一致する実配信が複数存在します。手動の未配信解消（`confirm_not_deployed_on_cloudflare`）では消去できません。Cloudflare の配信履歴と稼働 SHA を直接確認して整合を復旧してください。',
        ]);
      } else {
        const overrideNote = confirmNotDeployed
          ? ` (手動解消拒否: \`${override.reason}\`)`
          : '';
        appendSummary([
          `- Deployment #${dep.databaseId} (\`${payload.deployRequestId}\`): **結果不明のため停止維持** (\`${res.reason}\`)${overrideNote}`,
          '  - 確認手順: Cloudflare Dashboard / API の Worker Deployments・Versions（`created_on` が要求時刻以降のもの）と公開 URL `/build-info.json` を確認してください。未配信と人間が確認した場合のみ `confirm_not_deployed_on_cloudflare=true`・`target_deployment_id`・理由を添えて再実行してください。',
        ]);
      }
    }

    if (corruptHistorySummaryLines !== null) {
      appendSummary(corruptHistorySummaryLines);
    }
    writeGithubOutputs({
      outcome:
        historyError !== null || unresolvedRemaining > 0
          ? 'indeterminate'
          : backfilledAny
            ? 'success'
            : 'cleared',
    });
    if (historyError !== null && unresolvedRemaining > 0) {
      throw new Error(
        `未確定の配信が ${unresolvedRemaining} 件残っており、さらに${historyError} があるため停止を維持します`,
      );
    }
    if (historyError !== null) {
      throw new Error(`${historyError} があるため停止を維持します`);
    }
    if (unresolvedRemaining > 0) {
      throw new Error(
        `未確定の配信が ${unresolvedRemaining} 件残っているため停止を維持します`,
      );
    }
  }

  async function cmdReadonlyReconcile() {
    const repo = env.GH_REPO || env.GITHUB_REPOSITORY || '';
    const siteUrl = (env.SITE_URL ?? '').trim();
    const holdState = fetchHoldState(repo);
    let { liveState, pendingError, historyError } = inspectRecoveryHistory(
      fetchReleaseDeployments(repo),
    );
    let publicSha = await probePublicBuildSha(siteUrl);
    let inFlight = false;
    let changedDuringCheck = false;
    if (
      historyError === null &&
      publicSha &&
      liveState.lastDeployed &&
      publicSha !== liveState.lastDeployed.sha
    ) {
      const observedDeployment = liveState.lastDeployed.databaseId;
      publicSha = await probePublicBuildSha(siteUrl);
      const jobs = fetchActiveDeployJobs(repo);
      ({ liveState, pendingError, historyError } = inspectRecoveryHistory(
        fetchReleaseDeployments(repo),
      ));
      changedDuringCheck =
        observedDeployment !== liveState.lastDeployed?.databaseId;
      inFlight =
        liveState.unresolved.some(
          (dep) =>
            dep.sha === publicSha && dep.payload?.targetSha === publicSha,
        ) ||
        jobs.some(
          (job) =>
            DEPLOY_MUTATING_JOB_NAMES.includes(job.jobName) &&
            job.status === 'in_progress',
        );
    }

    const liveShaLabel =
      historyError !== null
        ? `取得不可 (${historyError})`
        : (liveState.lastDeployed?.sha ?? '未登録');
    const lines = [
      '### Read-Only Periodic Reconciliation',
      `- 公開状態: \`${holdState.kind}\` (${holdState.reason})`,
      `- GitHub 記録の最新稼働 SHA: \`${liveShaLabel}\``,
      `- 公開 URL \`/build-info.json\` SHA: \`${publicSha ?? '未取得'}\``,
      `- 未確定 Deployment 件数: ${pendingError ? '取得不可' : liveState.unresolved.length}`,
    ];
    if (historyError !== null) {
      lines.push(
        `> 警告: ${historyError} があるため通常配信は自動停止中です。\`sandbox-release-3207501\` Deployment の記録内容を確認してください。`,
      );
    }
    const liveShaDrift = Boolean(
      historyError === null &&
        publicSha &&
        liveState.lastDeployed?.sha &&
        publicSha !== liveState.lastDeployed.sha,
    );
    if (liveShaDrift && changedDuringCheck) {
      lines.push(
        '照合中に稼働版の配信記録が変わりました。次回の定期照合で稼働 SHA を再照合します。',
      );
    } else if (liveShaDrift && inFlight) {
      lines.push(
        '配信ジョブが実行中、または未確定の Deployment があります。完了または復旧後に稼働 SHA を再照合します。',
      );
    } else if (liveShaDrift && liveState.unresolved.length > 0) {
      lines.push(
        '> 警告: 公開 URL の稼働 SHA が最新の GitHub 配信記録にも未確定の配信対象にも一致しません。保留管理 Issue を再オープンし、Cloudflare の実配信履歴を確認して承認付き `reconcile` で未確定の記録を解消してください。',
      );
    } else if (liveShaDrift) {
      lines.push(
        '> 警告: 公開 URL の稼働 SHA と GitHub 配信記録が一致していません。保留管理 Issue を再オープンし、Cloudflare Dashboard の実配信 ID・Version・時刻と GitHub の配信記録を照合してください。未確定 Deployment がない場合、reconcile では修復されません。未確定がないことを確認し、承認付き `rollback` で記録済みの SHA・Version ID へ復帰させるか、実配信履歴を個別に確認して復旧してください。',
      );
    }
    if (pendingError) {
      lines.push(
        '> 警告: 配信記録を識別できません。未確定の配信がないとは判断できないため、履歴を確認してください。',
      );
    }
    if (liveState.unresolved.length > 0) {
      lines.push(
        `> 警告: 未確定 Deployment (${liveState.unresolved.map((d) => `#${d.databaseId}`).join(', ')}) が存在します。通常配信は自動停止中です。`,
      );
    }
    appendSummary(lines);
    log(lines.join('\n'));
    if (liveShaDrift && !inFlight && !changedDuringCheck) {
      throw new Error(
        'LIVE_SHA_DRIFT: 公開 URL と GitHub 配信記録が一致しません',
      );
    }
    if (pendingError) throw pendingError;
    if (historyError !== null) throw new Error(historyError);
  }

  function cmdHoldStatus() {
    const repo = env.GH_REPO || env.GITHUB_REPOSITORY || '';
    const eventAction = (env.ISSUE_EVENT_ACTION ?? '').trim();
    const trigger = (env.HOLD_STATUS_TRIGGER ?? '').trim();
    const triggerRunIdRaw = (env.TRIGGER_WORKFLOW_RUN_ID ?? '').trim();
    const rawNum = (env.RELEASE_HOLD_ISSUE_NUMBER ?? '').trim();
    const issueNum = /^\d+$/.test(rawNum) ? Number(rawNum) : NaN;
    if (!Number.isSafeInteger(issueNum) || issueNum < 1) {
      if (rawNum || trigger === 'workflow_dispatch') {
        const message =
          'STOP_INDETERMINATE: RELEASE_HOLD_ISSUE_NUMBER に有効な管理 Issue 番号が設定されていません';
        errorLog(message);
        appendSummary([message]);
      }
      return;
    }

    const initialHold = fetchHoldState(repo);
    const requested = eventAction === 'reopened' && initialHold.kind === 'OPEN';
    if (requested) log('[hold-status] HOLD_REQUESTED');
    if (trigger === 'workflow_run' && initialHold.kind === 'RELEASED') {
      log(
        `[hold-status] workflow_run: 保留管理 Issue #${issueNum} は RELEASED のためコメントせず終了します`,
      );
      return;
    }

    if (trigger === 'workflow_run' && /^[1-9][0-9]*$/.test(triggerRunIdRaw)) {
      const triggerRunId = Number(triggerRunIdRaw);
      if (Number.isSafeInteger(triggerRunId) && triggerRunId >= 1) {
        try {
          const triggerJobs = fetchRunJobs(repo, triggerRunId);
          const executedMutatingJob = triggerJobs.some(
            (job) =>
              DEPLOY_MUTATING_JOB_NAMES.includes(job?.name ?? '') &&
              job?.conclusion !== 'skipped',
          );
          if (!executedMutatingJob) {
            log(
              `[hold-status] workflow_run: run #${triggerRunId} で deploy / rollback ジョブが実行されなかったためコメントせず終了します`,
            );
            return;
          }
        } catch (error) {
          errorLog(
            `[hold-status] workflow_run: run #${triggerRunId} のジョブ取得に失敗したため安全側で停止状態を再確認します: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    const { holdState, stop, deployments, jobsError, deploymentsError } =
      observeStop(repo, initialHold);
    for (const error of [jobsError, deploymentsError]) {
      if (error !== null)
        errorLog(error instanceof Error ? error.message : String(error));
    }
    const deploymentsFetchError = deploymentsError !== null;
    const nowIso = now();
    const recoveryGuide = `[復旧手順](https://github.com/${repo}/blob/main/docs/release-recovery.md)に従い承認付き \`reconcile\` で対象を照合します。`;

    /** @type {string[]} */
    const bodyLines = [];
    if (
      eventAction === 'reopened' ||
      trigger === 'workflow_run' ||
      trigger === 'workflow_dispatch'
    ) {
      if (stop.status === 'STOP_CONFIRMED') {
        bodyLines.push(
          '### 停止確認済み (STOP_CONFIRMED)',
          `- 確認時刻: \`${nowIso}\``,
          '- 正しい保留管理 Issue が `OPEN` であり、両デプロイワークフローに実行中の `deploy` / `rollback` ジョブおよび未確定の `sandbox-release-3207501` Deployment が 0 件であることを確認しました。',
        );
      } else if (stop.status === 'STOP_PENDING_IN_FLIGHT') {
        bodyLines.push(
          '### 停止確認待機中 (STOP_PENDING_IN_FLIGHT)',
          `- 確認時刻: \`${nowIso}\``,
          `- 未確定 Deployment: ${stop.unresolvedDeploymentIds.length > 0 ? stop.unresolvedDeploymentIds.map((id) => `#${id}`).join(', ') : 'なし'}`,
          `- 実行中 deploy / rollback ジョブ: ${stop.otherActiveJobs.length} 件`,
          '- 進行中の配信結果が確定・記録されるまで停止完了とは扱いません。',
          `- ジョブ終了後も未確定の記録が残る場合は、${recoveryGuide}`,
        );
      } else if (stop.status === 'NOT_ON_HOLD') {
        const liveState = deploymentsFetchError
          ? null
          : deriveLiveDeploymentState(deployments);
        bodyLines.push(
          '### 公開可能状態 (NOT_ON_HOLD)',
          `- 確認時刻: \`${nowIso}\``,
          `- 保留解除基準（\`ClosedEvent.id\`）: \`${holdState.holdEventId}\``,
          `- 保留解除時刻: \`${holdState.holdReleasedAt}\``,
          `- 現在稼働 SHA: \`${liveState?.lastDeployed?.sha ?? (deploymentsFetchError ? '取得失敗' : '未登録')}\``,
          '- 保留管理 Issue はクローズ（公開保留解除済み）のため停止中ではなく、PR 条件を満たした変更は自動配信が有効です。',
        );
      } else {
        bodyLines.push(
          '### 停止確認未確定 (STOP_INDETERMINATE)',
          `- 確認時刻: \`${nowIso}\``,
          `- 理由: \`${stop.reason}\``,
          deploymentsError
            ? `- 配信履歴を取得・検証できません。取得権限と \`sandbox-release-3207501\` の履歴を確認します。旧形式の失敗記録が原因なら、${recoveryGuide}`
            : '- 保留状態と実行中の処理を確認し、停止確認を再実行してください。',
        );
      }
    } else if (eventAction === 'closed') {
      if (holdState.kind === 'RELEASED') {
        const liveState = deploymentsFetchError
          ? null
          : deriveLiveDeploymentState(deployments);
        bodyLines.push(
          `### 公開保留を解除しました (\`HOLD_RELEASED\`)`,
          `- 保留解除基準（\`ClosedEvent.id\`）: \`${holdState.holdEventId}\``,
          `- 保留解除時刻: \`${holdState.holdReleasedAt}\``,
          `- 現在稼働 SHA: \`${liveState?.lastDeployed?.sha ?? (deploymentsFetchError ? '取得失敗' : '未登録')}\``,
          '- 保留解除だけでは未検証の変更は自動配信されません。次回の PR 公開判定で上記の `保留解除基準` を使用するか、必要な場合は `deploy-production-manual.yml` の `catch-up` を実行してください。',
        );
      } else {
        bodyLines.push(
          `### FAIL CLOSED: 公開保留は解除されていません (\`${holdState.reason}\`)`,
          '- PR / コミットの `Closes #` による自動クローズ、オーナー以外のクローズ、または `NOT_PLANNED` では公開保留は解除されません。解除する場合はオーナーが直接 `Completed` でクローズしてください。',
        );
      }
    }

    if (requested)
      bodyLines.push(
        '- 公開保留の要求 (HOLD_REQUESTED) を受け付けました。停止状況は上記の確認結果を参照してください。',
      );
    if (bodyLines.length > 0) {
      ghSend('POST', `repos/${repo}/issues/${issueNum}/comments`, {
        body: bodyLines.join('\n'),
      });
    }
  }

  /** @param {string} command */
  async function run(command) {
    switch (command) {
      case 'verify-and-build':
        await cmdVerifyAndBuild();
        return;
      case 'write-artifact-manifest':
        cmdWriteArtifactManifest();
        return;
      case 'deploy':
        await cmdDeploy();
        return;
      case 'rollback':
        await cmdRollback();
        return;
      case 'seed-baseline':
        await cmdSeedBaseline();
        return;
      case 'reconcile':
        await cmdReconcile();
        return;
      case 'readonly-reconcile':
        await cmdReadonlyReconcile();
        return;
      case 'hold-status':
        cmdHoldStatus();
        return;
      default:
        throw new Error(`不明なサブコマンドです: ${command}`);
    }
  }

  return {
    fetchHoldState,
    fetchReleaseDeployments,
    fetchRunJobs,
    fetchActiveDeployJobs,
    fetchCloudflareState,
    probePublicBuildSha,
    cmdVerifyAndBuild,
    cmdWriteArtifactManifest,
    cmdDeploy,
    cmdRollback,
    cmdSeedBaseline,
    cmdReconcile,
    cmdReadonlyReconcile,
    cmdHoldStatus,
    run,
  };
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectExecution) {
  const cli = createDeployProductionCli();
  cli.run(process.argv[2] ?? '').catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
