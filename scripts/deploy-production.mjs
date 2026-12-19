#!/usr/bin/env node
// 本番配信ゲート（案 C 改）の I/O 入口 CLI。
// 純粋な判定ロジックは scripts/lib/deploy-gate.mjs および scripts/lib/dependabot-policy.mjs に閉じ込める。

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fetchLiveDependabotPrContext } from './dependabot-fetch.mjs';
import { evaluateDependabotPolicy } from './lib/dependabot-policy.mjs';
import {
  DEPLOY_RECORD_ENVIRONMENT,
  DEPLOY_RECORD_SCHEMA,
  DEPLOY_WORKFLOW_PATHS,
  deriveLiveDeploymentState,
  EXPECTED_WORKER_NAME,
  evaluateCloudflareRecovery,
  evaluateHoldIssue,
  evaluateNormalPrRelease,
  evaluateStopConfirmation,
  formatSuccessStatusDescription,
  GITHUB_ACTIONS_APP_ID,
  isSha40,
  PHASE_CF_DISPATCH_STARTED,
  PHASE_PRE_FENCE,
  parseCanonicalPrMemo,
  parseStrictIsoMs,
  REQUIRED_CHECK_NAME,
  selectHighestEligibleCommit,
  validateStaticAssetsWranglerConfig,
  verifyArtifactManifestBinding,
} from './lib/deploy-gate.mjs';

const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const WRANGLER_BIN = '.gate/.github/wrangler/node_modules/.bin/wrangler';

/** @param {string} text */
function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** @param {Buffer} buf */
function sha256Buf(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * @param {string[]} args
 * @param {string} [input]
 */
function ghJson(args, input) {
  const out = execFileSync('gh', args, {
    encoding: 'utf8',
    input,
    maxBuffer: MAX_BUFFER_BYTES,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  return JSON.parse(out);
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

/**
 * @param {string[]} args
 * @param {string} [cwd]
 */
function git(args, cwd) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    cwd,
    maxBuffer: MAX_BUFFER_BYTES,
  }).trim();
}

/**
 * @param {string} anc
 * @param {string} desc
 * @param {string} [cwd]
 * @returns {boolean | null}
 */
function checkIsAncestor(anc, desc, cwd) {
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

/** @param {Record<string, string>} outputs */
function writeGithubOutputs(outputs) {
  const outPath = process.env.GITHUB_OUTPUT ?? '';
  if (!outPath) return;
  const lines = [];
  for (const [key, value] of Object.entries(outputs)) {
    lines.push(`${key}=${String(value).replace(/\r?\n/g, ' ')}`);
  }
  appendFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
}

/** @param {string[]} lines */
function appendSummary(lines) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY ?? '';
  if (!summaryPath) return;
  appendFileSync(summaryPath, `${lines.join('\n')}\n`, 'utf8');
}

/** @param {string} repo */
function resolveOwners(repo) {
  const raw = process.env.RELEASE_OWNERS ?? '';
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : [repo.split('/')[0]];
}

/** @param {string} repo */
function fetchHoldState(repo) {
  const owners = resolveOwners(repo);
  const rawNum = (process.env.RELEASE_HOLD_ISSUE_NUMBER ?? '').trim();
  const issueNum = Number(rawNum);
  if (!Number.isInteger(issueNum) || issueNum < 1) {
    return evaluateHoldIssue(
      { fetchError: true },
      { expectedRepo: repo, expectedIssueNumber: 0, owners },
    );
  }
  const [owner, name] = repo.split('/');
  try {
    const res = ghJson([
      'api',
      'graphql',
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `num=${issueNum}`,
      '-f',
      `query=
        query($owner: String!, $name: String!, $num: Int!) {
          repository(owner: $owner, name: $name) {
            nameWithOwner
            issue(number: $num) {
              number
              state
              stateReason
              author { login }
              timelineItems(itemTypes: [CLOSED_EVENT], last: 1) {
                nodes {
                  ... on ClosedEvent {
                    id
                    createdAt
                    actor { login }
                    closer { __typename }
                  }
                }
              }
            }
          }
        }
      `,
    ]);
    const repoNode = res?.data?.repository;
    const issue = repoNode?.issue;
    if (!issue) {
      return evaluateHoldIssue(
        { fetchError: true },
        { expectedRepo: repo, expectedIssueNumber: issueNum, owners },
      );
    }
    const closedEv = issue.timelineItems?.nodes?.[0] ?? null;
    return evaluateHoldIssue(
      {
        fetchError: false,
        isPullRequest: false,
        repo: repoNode.nameWithOwner,
        number: issue.number,
        author: issue.author?.login ?? null,
        state: issue.state,
        stateReason: issue.stateReason,
        latestClosedEvent: closedEv
          ? {
              id: closedEv.id ?? null,
              createdAt: closedEv.createdAt ?? null,
              actor: closedEv.actor?.login ?? null,
              closer: closedEv.closer ?? null,
            }
          : null,
      },
      { expectedRepo: repo, expectedIssueNumber: issueNum, owners },
    );
  } catch {
    return evaluateHoldIssue(
      { fetchError: true },
      { expectedRepo: repo, expectedIssueNumber: issueNum, owners },
    );
  }
}

/**
 * GraphQL ページネーションで production-release の全 GitHub Deployments を 100 件単位で取得する。
 * @param {string} repo
 */
function fetchReleaseDeployments(repo) {
  const [owner, name] = repo.split('/');
  const all = [];
  let cursor = null;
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
    if (!conn || !Array.isArray(conn.nodes)) {
      throw new Error('GitHub Deployments の GraphQL 取得に失敗しました');
    }
    for (const node of conn.nodes) {
      let payload = null;
      if (typeof node.payload === 'string' && node.payload.trim().length > 0) {
        try {
          payload = JSON.parse(node.payload);
        } catch {
          payload = null;
        }
      } else if (node.payload && typeof node.payload === 'object') {
        payload = node.payload;
      }
      all.push({
        databaseId: node.databaseId,
        environment: node.environment,
        sha: node.commit?.oid ?? '',
        createdAt: node.createdAt ?? null,
        payload,
        latestState: node.latestStatus?.state ?? null,
        latestDescription: node.latestStatus?.description ?? null,
      });
    }
    if (!conn.pageInfo?.hasNextPage || !conn.pageInfo?.endCursor) break;
    cursor = conn.pageInfo.endCursor;
  }
  return all;
}

/**
 * 通常・手動の両デプロイワークフローから実行中ジョブ一覧を取得する。
 * @param {string} repo
 */
function fetchActiveDeployJobs(repo) {
  const runsResp = ghJson([
    'api',
    `repos/${repo}/actions/runs?status=in_progress&per_page=100`,
  ]);
  const runs = Array.isArray(runsResp?.workflow_runs)
    ? runsResp.workflow_runs
    : [];
  const relevantRuns = runs.filter((r) =>
    DEPLOY_WORKFLOW_PATHS.includes(r.path),
  );
  const jobs = [];
  for (const run of relevantRuns) {
    const jobsResp = ghJson([
      'api',
      `repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`,
    ]);
    const list = Array.isArray(jobsResp?.jobs) ? jobsResp.jobs : [];
    for (const job of list) {
      jobs.push({
        workflowPath: run.path,
        runId: run.id,
        jobId: job.id,
        jobName: job.name ?? '',
        status: job.status ?? '',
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
  const jobsResp = ghJson([
    'api',
    `repos/${repo}/actions/runs/${selfRunId}/jobs?per_page=100`,
  ]);
  const list = Array.isArray(jobsResp?.jobs) ? jobsResp.jobs : [];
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

/**
 * @param {string} repo
 * @param {string} commitSha
 */
function fetchGitCommitTreeSha(repo, commitSha) {
  try {
    const commit = ghJson(['api', `repos/${repo}/git/commits/${commitSha}`]);
    return typeof commit?.tree?.sha === 'string' ? commit.tree.sha : null;
  } catch {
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
          body: node.body ?? null,
          createdAt: node.createdAt ?? null,
          lastEditedAt: node.lastEditedAt ?? null,
          author: node.author?.login ?? null,
          editor: node.editor?.login ?? null,
          editsTotalCount: node.userContentEdits?.totalCount ?? 0,
          edits: (node.userContentEdits?.nodes ?? []).map((e) => ({
            createdAt: e.createdAt ?? null,
            deletedAt: e.deletedAt ?? null,
            editor: e.editor?.login ?? null,
          })),
        });
      } catch {
        commentsById.set(ref.commentId, { exists: false, body: null });
      }
      continue;
    }

    try {
      const run = ghJson([
        'api',
        `repos/${owner}/${name}/actions/runs/${ref.runId}`,
      ]);
      runsById.set(ref.runId, {
        exists: true,
        status: run?.status ?? null,
        conclusion: run?.conclusion ?? null,
      });
    } catch {
      runsById.set(ref.runId, {
        exists: false,
        status: null,
        conclusion: null,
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
  if (!prNode) return null;

  let firstParentSha = null;
  let mergeTreeSha = null;
  try {
    firstParentSha = git(['rev-parse', `${mergeCommitSha}^1`], gitCwd);
    mergeTreeSha = git(['rev-parse', `${mergeCommitSha}^{tree}`], gitCwd);
  } catch {
    firstParentSha = null;
    mergeTreeSha = null;
  }

  const headTreeSha = fetchGitCommitTreeSha(repo, prNode.headRefOid);
  const requiredCheckPassed = checkRequiredCiPassed(repo, prNode.headRefOid);
  const parsedMemo = parseCanonicalPrMemo(prNode.body ?? '', repo);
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
      editsTotalCount: prNode.userContentEdits?.totalCount ?? 0,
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
      let firstParentSha = null;
      let mergeTreeSha = null;
      try {
        firstParentSha = git(['rev-parse', `${sha}^1`], gitCwd);
        mergeTreeSha = git(['rev-parse', `${sha}^{tree}`], gitCwd);
      } catch {
        firstParentSha = null;
        mergeTreeSha = null;
      }
      const headTreeSha = fetchGitCommitTreeSha(repo, pr.head.sha);
      const requiredCheckPassed = checkRequiredCiPassed(repo, pr.head.sha);
      const depCtx = fetchLiveDependabotPrContext(repo, pr.number);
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
 * Cloudflare REST API から Worker Deployments と Versions を直接取得する（10 件上限の Wrangler 一覧に依存しない）。
 * @param {{ accountId: string, apiToken: string, workerName: string }} cf
 */
async function fetchCloudflareState({ accountId, apiToken, workerName }) {
  const headers = {
    Authorization: `Bearer ${apiToken}`,
    'Content-Type': 'application/json',
  };
  const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(workerName)}`;

  const [depResp, verResp] = await Promise.all([
    fetch(`${base}/deployments`, { headers }),
    fetch(`${base}/versions?deployable=true`, { headers }),
  ]);
  if (!depResp.ok || !verResp.ok) {
    throw new Error(
      `Cloudflare API 取得失敗 (deployments=${depResp.status}, versions=${verResp.status})`,
    );
  }
  const depJson = await depResp.json();
  const verJson = await verResp.json();
  if (depJson?.success !== true || verJson?.success !== true) {
    throw new Error('Cloudflare API が success=false を返しました');
  }

  const rawDeps = Array.isArray(depJson?.result?.deployments)
    ? depJson.result.deployments
    : Array.isArray(depJson?.result)
      ? depJson.result
      : [];
  const rawVers = Array.isArray(verJson?.result?.items)
    ? verJson.result.items
    : Array.isArray(verJson?.result)
      ? verJson.result
      : [];

  const cfDeployments = rawDeps.map((d) => ({
    id: String(d.id ?? ''),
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
    id: String(v.id ?? ''),
    tag:
      typeof v.annotations?.['workers/tag'] === 'string'
        ? v.annotations['workers/tag']
        : null,
  }));

  return { cfDeployments, cfVersions };
}

/** @param {string} dirPath */
function collectFilesRecursive(dirPath, rootDir = dirPath) {
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  );
  /** @type {Array<{ path: string, sha256: string, size: number }>} */
  const files = [];
  for (const entry of entries) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFilesRecursive(full, rootDir));
    } else if (entry.isFile()) {
      const buf = readFileSync(full);
      files.push({
        path: relative(rootDir, full).replaceAll('\\', '/'),
        sha256: sha256Buf(buf),
        size: buf.length,
      });
    }
  }
  return files;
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

async function cmdVerifyAndBuild() {
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || '';
  const mode = (process.env.DEPLOY_MODE ?? 'auto').trim();
  const gitCwd = process.env.GIT_CWD || '.';
  const owners = resolveOwners(repo);

  const holdState = fetchHoldState(repo);
  const rawDeps = fetchReleaseDeployments(repo);
  const liveState = deriveLiveDeploymentState(rawDeps);
  const mainHead = git(['rev-parse', 'HEAD'], gitCwd);

  if (mode === 'auto') {
    if (
      holdState.blocksDeploy ||
      !liveState.ok ||
      liveState.lastDeployed === null ||
      liveState.unresolved.length > 0 ||
      liveState.lastDeployed.sha === mainHead
    ) {
      const reason = holdState.blocksDeploy
        ? holdState.reason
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

    const commitsRaw = git(
      [
        'rev-list',
        '--first-parent',
        `${liveState.lastDeployed.sha}..${mainHead}`,
      ],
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

    const runId = process.env.GITHUB_RUN_ID ?? '0';
    const runAttempt = process.env.GITHUB_RUN_ATTEMPT ?? '1';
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
  const targetSha = (process.env.TARGET_SHA ?? '').trim() || mainHead;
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
  if (mode === 'catch-up' && holdState.blocksDeploy) {
    throw new Error(
      `catch-up は公開可能時のみ実行できます (${holdState.reason})`,
    );
  }
  const reason = (process.env.DEPLOY_REASON ?? '').trim();
  if (reason.length === 0) {
    throw new Error(`${mode} には実行理由（reason）の指定が必須です`);
  }

  const runId = process.env.GITHUB_RUN_ID ?? '0';
  const runAttempt = process.env.GITHUB_RUN_ATTEMPT ?? '1';
  const prefix = mode === 'early-deploy' ? 'early' : 'catchup';
  const deployRequestId = `${prefix}-${runId}-${runAttempt}-${targetSha.slice(0, 12)}`;
  const preReleaseDecision = holdState.blocksDeploy ? '公開保留' : '公開可能';

  writeGithubOutputs({
    should_deploy: 'true',
    target_sha: targetSha,
    deploy_mode: mode,
    deploy_request_id: deployRequestId,
    base_deployed_sha: liveState.lastDeployed.sha,
    pr_number: '',
    candidate_kind: mode,
    hold_event_id: holdState.holdEventId ?? '',
    pr_body_sha256: '',
    pre_release_decision: preReleaseDecision,
  });
}

function cmdWriteArtifactManifest() {
  const distDir = resolve(process.env.DIST_DIR || '.target/dist');
  const outPath = resolve(
    process.env.MANIFEST_OUT || '.target/deploy-manifest.json',
  );
  const targetSha = (process.env.TARGET_SHA ?? '').trim();
  const deployMode = (process.env.DEPLOY_MODE ?? '').trim();
  const deployRequestId = (process.env.DEPLOY_REQUEST_ID ?? '').trim();

  readAndValidateWranglerConfig(
    resolve(process.env.WRANGLER_CONFIG || '.target/wrangler.jsonc'),
  );
  const files = collectFilesRecursive(distDir);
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
  console.log(
    `deploy-manifest: ${files.length} files, sha256=${manifestSha256}`,
  );
}

async function cmdDeploy() {
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || '';
  const owners = resolveOwners(repo);
  const targetSha = (process.env.TARGET_SHA ?? '').trim();
  const deployMode = (process.env.DEPLOY_MODE ?? '').trim();
  const deployRequestId = (process.env.DEPLOY_REQUEST_ID ?? '').trim();
  const baseDeployedSha = (process.env.BASE_DEPLOYED_SHA ?? '').trim();
  const expectedManifestSha256 = (
    process.env.EXPECTED_MANIFEST_SHA256 ?? ''
  ).trim();
  const expectedHoldEventId =
    (process.env.EXPECTED_HOLD_EVENT_ID ?? '').trim() || null;
  const expectedPrBodySha256 = (
    process.env.EXPECTED_PR_BODY_SHA256 ?? ''
  ).trim();
  const prNumber = Number(process.env.PR_NUMBER ?? '');
  const candidateKind = (process.env.CANDIDATE_KIND ?? '').trim();
  const preReleaseDecision = (
    process.env.PRE_RELEASE_DECISION ?? '公開保留'
  ).trim();
  const selfRunId = Number(process.env.GITHUB_RUN_ID ?? '');
  const selfJobName = (process.env.SELF_JOB_NAME ?? 'deploy').trim();
  const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
  const apiToken = (process.env.CLOUDFLARE_API_TOKEN ?? '').trim();

  if (!accountId || !apiToken) {
    throw new Error('CLOUDFLARE_ACCOUNT_ID と CLOUDFLARE_API_TOKEN が必要です');
  }

  // 1. 成果物マニフェストとファイル SHA-256 を verify-and-build 出力に対して検証
  const manifestPath = resolve('.bundle/deploy-manifest.json');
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
  for (const file of manifest.files ?? []) {
    const filePath = resolve('.bundle/dist', file.path);
    const actual = sha256Buf(readFileSync(filePath));
    if (actual !== file.sha256) {
      throw new Error(`成果物ファイル改ざん検知: ${file.path}`);
    }
  }

  // 2. 信頼済み wrangler.jsonc と未配信コミットによる配信設定変更の有無を検証
  readAndValidateWranglerConfig(resolve('.gate/wrangler.jsonc'));
  const gateHead = git(['rev-parse', 'HEAD'], '.gate');
  if (targetSha !== gateHead) {
    try {
      execFileSync(
        'git',
        [
          'diff',
          '--quiet',
          `${targetSha}..HEAD`,
          '--',
          'wrangler.jsonc',
          'scripts/deploy-production.mjs',
          'scripts/lib/deploy-gate.mjs',
        ],
        { cwd: '.gate', stdio: 'ignore' },
      );
    } catch {
      throw new Error(
        `対象 SHA (${targetSha}) より新しい未配信コミットに配信設定/スクリプト変更が含まれるため中止します`,
      );
    }
  }

  // 3. 配信直前のライブ状態再検証（古い候補の実行順非依存除外・PR 本文/証跡の直前再確認）
  const liveDeps = fetchReleaseDeployments(repo);
  const liveState = deriveLiveDeploymentState(liveDeps);
  if (!liveState.ok || liveState.lastDeployed === null) {
    throw new Error(
      `稼働状態を取得できません (${liveState.ok ? 'BASELINE_NOT_ESTABLISHED' : liveState.reason})`,
    );
  }
  if (liveState.unresolved.length > 0) {
    throw new Error('未確定の配信が残っているため新規配信を中止します');
  }
  if (
    checkIsAncestor(targetSha, liveState.lastDeployed.sha, '.gate') === true
  ) {
    writeGithubOutputs({ outcome: 'superseded' });
    appendSummary([
      `### Production Deploy: スキップ (\`ALREADY_SUPERSEDED\`)`,
      `- 対象 \`${targetSha}\` はすでに現行稼働版 \`${liveState.lastDeployed.sha}\` に含まれています。`,
    ]);
    return;
  }

  const preHoldState = fetchHoldState(repo);
  if (deployMode !== 'early-deploy') {
    if (preHoldState.blocksDeploy) {
      writeGithubOutputs({ outcome: 'aborted' });
      appendSummary([
        `### Production Deploy: 保留検知のため開始前中止 (\`${preHoldState.reason}\`)`,
      ]);
      return;
    }
    if (
      expectedHoldEventId !== null &&
      preHoldState.holdEventId !== expectedHoldEventId
    ) {
      writeGithubOutputs({ outcome: 'aborted' });
      appendSummary([
        '### Production Deploy: 保留解除 ID 変化のため開始前中止',
      ]);
      return;
    }
  }

  if (
    deployMode === 'forward' &&
    candidateKind === 'normal-pr' &&
    Number.isInteger(prNumber)
  ) {
    const livePr = fetchNormalPrContext(repo, prNumber, targetSha, '.gate');
    if (!livePr) {
      throw new Error(`PR #${prNumber} の直前再確認に失敗しました`);
    }
    if (
      expectedPrBodySha256 &&
      sha256Hex(livePr.normalPr.body) !== expectedPrBodySha256
    ) {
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
      isAncestorFn: (a, b) => checkIsAncestor(a, b, '.gate'),
      owners,
    });
    if (!recheck.ok) {
      writeGithubOutputs({ outcome: 'aborted' });
      appendSummary([
        `### Production Deploy: 配信直前再確認で不適格 (\`${recheck.reason}\`)`,
      ]);
      return;
    }
  }

  // 4. Phase 1: 明示 Deployment 作成 + queued (phase=pre-fence) → Dekker フェンス
  const selfJobId = resolveSelfJobId(repo, selfRunId, selfJobName);
  const claimedAt = new Date().toISOString();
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
      baseDeployedSha: baseDeployedSha || liveState.lastDeployed.sha,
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

  // Dekker フェンス: queued 永続化後に保留管理 Issue をライブ再読込する
  if (deployMode !== 'early-deploy') {
    const fenceHold = fetchHoldState(repo);
    if (
      fenceHold.blocksDeploy ||
      (expectedHoldEventId !== null &&
        fenceHold.holdEventId !== expectedHoldEventId)
    ) {
      ghSend('POST', `repos/${repo}/deployments/${depId}/statuses`, {
        state: 'failure',
        auto_inactive: false,
        description: 'ABORTED_BY_CONCURRENT_HOLD',
      });
      writeGithubOutputs({ outcome: 'aborted' });
      appendSummary([
        `### Production Deploy: Dekker フェンスで中止 (Deployment #${depId})`,
        `- 公開状態: \`${fenceHold.kind}\` (${fenceHold.reason})`,
      ]);
      return;
    }
  }

  // 5. Phase 2: Cloudflare 呼出直前に in_progress (phase=cf-dispatch-started) へ遷移
  ghSend('POST', `repos/${repo}/deployments/${depId}/statuses`, {
    state: 'in_progress',
    auto_inactive: false,
    description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
  });

  // 6. 隔離された .github/wrangler から静的アセットを配信
  execFileSync(
    WRANGLER_BIN,
    [
      'deploy',
      '--config',
      '.gate/wrangler.jsonc',
      '--assets',
      '.bundle/dist',
      '--tag',
      deployRequestId,
      '--message',
      `deployRequestId=${deployRequestId} mode=${deployMode} targetSha=${targetSha}`,
    ],
    { stdio: 'inherit' },
  );

  // 7. Cloudflare REST API から実配信を一意照合して success 記録
  const { cfDeployments, cfVersions } = await fetchCloudflareState({
    accountId,
    apiToken,
    workerName: EXPECTED_WORKER_NAME,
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

async function cmdRollback() {
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || '';
  const targetSha = (process.env.TARGET_SHA ?? '').trim();
  const rollbackVersionId = (process.env.ROLLBACK_VERSION_ID ?? '').trim();
  const reason = (process.env.DEPLOY_REASON ?? '').trim();
  const selfRunId = Number(process.env.GITHUB_RUN_ID ?? '');
  const selfJobName = (process.env.SELF_JOB_NAME ?? 'deploy').trim();
  const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
  const apiToken = (process.env.CLOUDFLARE_API_TOKEN ?? '').trim();

  if (!isSha40(targetSha) || !rollbackVersionId || !reason) {
    throw new Error(
      'rollback には target_sha (40 桁)・rollback_version_id・reason が必須です',
    );
  }
  if (!accountId || !apiToken) {
    throw new Error('CLOUDFLARE_ACCOUNT_ID と CLOUDFLARE_API_TOKEN が必要です');
  }

  const selfJobId = resolveSelfJobId(repo, selfRunId, selfJobName);
  const holdState = fetchHoldState(repo);
  const rawDeps = fetchReleaseDeployments(repo);
  const activeJobs = fetchActiveDeployJobs(repo);
  const stopCheck = evaluateStopConfirmation({
    holdState,
    deployments: rawDeps,
    activeDeployJobs: activeJobs,
    excludeSelf: { runId: selfRunId, jobId: selfJobId },
  });
  if (stopCheck.status !== 'STOP_CONFIRMED') {
    throw new Error(
      `切り戻しには STOP_CONFIRMED が必須です (status=${stopCheck.status}, reason=${stopCheck.reason})`,
    );
  }

  const liveState = deriveLiveDeploymentState(rawDeps);
  if (!liveState.ok || liveState.lastDeployed === null) {
    throw new Error('切り戻し元の現行稼働 SHA を確定できません');
  }
  const fromSha = liveState.lastDeployed.sha;
  const runAttempt = process.env.GITHUB_RUN_ATTEMPT ?? '1';
  const deployRequestId = `rb-${selfRunId}-${runAttempt}-${targetSha.slice(0, 12)}`;
  const claimedAt = new Date().toISOString();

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
  const depId = createdDep.id;
  ghSend('POST', `repos/${repo}/deployments/${depId}/statuses`, {
    state: 'queued',
    auto_inactive: false,
    description: `v1 phase=${PHASE_PRE_FENCE}`,
  });

  // Phase 2 直前にもう一度 STOP_CONFIRMED（自ジョブのみ除外）を検証
  const recheckHold = fetchHoldState(repo);
  if (recheckHold.kind !== 'OPEN') {
    ghSend('POST', `repos/${repo}/deployments/${depId}/statuses`, {
      state: 'failure',
      auto_inactive: false,
      description: 'ABORTED_HOLD_NOT_OPEN',
    });
    throw new Error(
      '切り戻し直前に保留管理 Issue が OPEN でなくなったため中止しました',
    );
  }

  ghSend('POST', `repos/${repo}/deployments/${depId}/statuses`, {
    state: 'in_progress',
    auto_inactive: false,
    description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
  });

  execFileSync(
    WRANGLER_BIN,
    [
      'rollback',
      rollbackVersionId,
      '--config',
      '.gate/wrangler.jsonc',
      '--yes',
      '--message',
      `deployRequestId=${deployRequestId} mode=rollback targetSha=${targetSha} fromSha=${fromSha}`,
    ],
    { stdio: 'inherit' },
  );

  const { cfDeployments, cfVersions } = await fetchCloudflareState({
    accountId,
    apiToken,
    workerName: EXPECTED_WORKER_NAME,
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

  ghSend('POST', `repos/${repo}/deployments/${depId}/statuses`, {
    state: 'success',
    auto_inactive: false,
    description: formatSuccessStatusDescription({
      cfDeployedAt: recovery.cfDeployedAt,
      cfVersionId: recovery.cfVersionId,
      cfDeploymentId: recovery.cfDeploymentId,
    }),
  });
  writeGithubOutputs({
    outcome: 'success',
    github_deployment_id: String(depId),
  });
}

function cmdSeedBaseline() {
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || '';
  const targetSha = (process.env.TARGET_SHA ?? '').trim();
  const cfDeployedAt = (process.env.CF_DEPLOYED_AT ?? '').trim();
  const cfVersionId = (process.env.CF_VERSION_ID ?? '').trim();
  const cfDeploymentId = (process.env.CF_DEPLOYMENT_ID ?? '').trim();

  if (!isSha40(targetSha) || parseStrictIsoMs(cfDeployedAt) === null) {
    throw new Error(
      'seed-baseline には 40 桁 target_sha と ISO 形式 cf_deployed_at が必須です',
    );
  }
  const description = formatSuccessStatusDescription({
    cfDeployedAt,
    cfVersionId,
    cfDeploymentId,
  });
  const deployRequestId = `baseline-${targetSha.slice(0, 12)}`;
  const created = ghSend('POST', `repos/${repo}/deployments`, {
    ref: targetSha,
    environment: DEPLOY_RECORD_ENVIRONMENT,
    auto_merge: false,
    production_environment: true,
    required_contexts: [],
    payload: {
      schema: DEPLOY_RECORD_SCHEMA,
      deployMode: 'baseline',
      deployRequestId,
      targetSha,
      baseDeployedSha: null,
      preReleaseDecision: '未確認',
      notifyPostDeploy: false,
      cfDeployedAt,
      claimedAt: new Date().toISOString(),
    },
  });
  ghSend('POST', `repos/${repo}/deployments/${created.id}/statuses`, {
    state: 'success',
    auto_inactive: false,
    description,
  });
  writeGithubOutputs({ outcome: 'baseline_seeded' });
  appendSummary([
    `### Baseline Seed 完了 (Deployment #${created.id})`,
    `- 基準 SHA: \`${targetSha}\``,
    `- Cloudflare 実配信時刻: \`${cfDeployedAt}\``,
    '- `notifyPostDeploy: false` のため観点 18 通知は発行されません。',
  ]);
}

async function cmdReconcile() {
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || '';
  const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
  const apiToken = (process.env.CLOUDFLARE_API_TOKEN ?? '').trim();
  const selfRunId = (process.env.GITHUB_RUN_ID ?? '0').trim();
  const confirmNotDeployed =
    (process.env.CONFIRM_NOT_DEPLOYED_ON_CLOUDFLARE ?? '').trim() === 'true';
  const overrideReason = (process.env.DEPLOY_REASON ?? '').trim();

  const rawDeps = fetchReleaseDeployments(repo);
  const liveState = deriveLiveDeploymentState(rawDeps);
  if (liveState.unresolved.length === 0) {
    appendSummary(['### Reconcile: 未確定の配信はありません']);
    writeGithubOutputs({ outcome: 'noop' });
    return;
  }

  let cfDeployments = [];
  let cfVersions = [];
  let cfApiError = false;
  try {
    const cf = await fetchCloudflareState({
      accountId,
      apiToken,
      workerName: EXPECTED_WORKER_NAME,
    });
    cfDeployments = cf.cfDeployments;
    cfVersions = cf.cfVersions;
  } catch (error) {
    cfApiError = true;
    console.error(error instanceof Error ? error.message : String(error));
  }

  let backfilledAny = false;
  let unresolvedRemaining = 0;

  for (const dep of liveState.unresolved) {
    const payload = dep.payload ?? {};
    const statusesRaw = ghJson([
      'api',
      `repos/${repo}/deployments/${dep.databaseId}/statuses?per_page=100`,
    ]);
    const statusHistory = (Array.isArray(statusesRaw) ? statusesRaw : []).map(
      (s) => ({ state: s.state ?? '', description: s.description ?? null }),
    );
    let sourceRunStatus = null;
    if (Number.isInteger(payload.sourceRunId) && payload.sourceRunId > 0) {
      try {
        const run = ghJson([
          'api',
          `repos/${repo}/actions/runs/${payload.sourceRunId}`,
        ]);
        sourceRunStatus = run?.status ?? null;
      } catch {
        sourceRunStatus = null;
      }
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
      sourceRunStatus,
      cfDeployments,
      cfVersions,
      cfApiError,
    });

    if (res.action === 'BACKFILL_SUCCESS') {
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

    if (confirmNotDeployed && overrideReason.length > 0 && !cfApiError) {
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
    appendSummary([
      `- Deployment #${dep.databaseId} (\`${payload.deployRequestId}\`): **結果不明のため停止維持** (\`${res.reason}\`)`,
      '  - 確認手順: Cloudflare Dashboard / API の Worker Deployments・Versions（`created_on` が要求時刻以降のもの）と公開 URL `/build-info.json` を確認してください。未配信と人間が確認した場合のみ `confirm_not_deployed_on_cloudflare=true` と理由を添えて再実行してください。',
    ]);
  }

  writeGithubOutputs({
    outcome: backfilledAny
      ? 'success'
      : unresolvedRemaining > 0
        ? 'indeterminate'
        : 'cleared',
  });
  if (unresolvedRemaining > 0) {
    throw new Error(
      `未確定の配信が ${unresolvedRemaining} 件残っているため停止を維持します`,
    );
  }
}

async function cmdReadonlyReconcile() {
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || '';
  const siteUrl = (process.env.SITE_URL ?? '').trim();
  const holdState = fetchHoldState(repo);
  const rawDeps = fetchReleaseDeployments(repo);
  const liveState = deriveLiveDeploymentState(rawDeps);

  let publicSha = null;
  if (siteUrl) {
    try {
      const resp = await fetch(
        `${siteUrl.replace(/\/$/, '')}/build-info.json`,
        {
          headers: { 'cache-control': 'no-cache' },
        },
      );
      if (resp.ok) {
        const json = await resp.json();
        publicSha = typeof json?.sha === 'string' ? json.sha : null;
      }
    } catch {
      publicSha = null;
    }
  }

  const lines = [
    '### Read-Only Periodic Reconciliation',
    `- 公開状態: \`${holdState.kind}\` (${holdState.reason})`,
    `- GitHub 記録の最新稼働 SHA: \`${liveState.lastDeployed?.sha ?? '未登録'}\``,
    `- 公開 URL \`/build-info.json\` SHA: \`${publicSha ?? '未取得'}\``,
    `- 未確定 Deployment 件数: ${liveState.unresolved.length}`,
  ];
  if (
    publicSha &&
    liveState.lastDeployed?.sha &&
    publicSha !== liveState.lastDeployed.sha
  ) {
    lines.push(
      '> 警告: 公開 URL の稼働 SHA と GitHub 配信記録が一致していません。`deploy-production-manual.yml` の `reconcile` で照合してください。',
    );
  }
  if (liveState.unresolved.length > 0) {
    lines.push(
      `> 警告: 未確定 Deployment (${liveState.unresolved.map((d) => `#${d.databaseId}`).join(', ')}) が存在します。通常配信は自動停止中です。`,
    );
  }
  appendSummary(lines);
  console.log(lines.join('\n'));
}

function cmdHoldStatus() {
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || '';
  const eventAction = (process.env.ISSUE_EVENT_ACTION ?? '').trim();
  const issueNum = Number(process.env.RELEASE_HOLD_ISSUE_NUMBER ?? '');
  if (!Number.isInteger(issueNum) || issueNum < 1) return;

  const holdState = fetchHoldState(repo);
  let deployments = [];
  let deploymentsFetchError = false;
  try {
    deployments = fetchReleaseDeployments(repo);
  } catch {
    deploymentsFetchError = true;
  }
  let activeDeployJobs = [];
  let jobsFetchError = false;
  try {
    activeDeployJobs = fetchActiveDeployJobs(repo);
  } catch {
    jobsFetchError = true;
  }

  const stop = evaluateStopConfirmation({
    holdState,
    deployments,
    deploymentsFetchError,
    activeDeployJobs,
    jobsFetchError,
  });
  const nowIso = new Date().toISOString();

  /** @type {string[]} */
  const bodyLines = [];
  if (eventAction === 'reopened') {
    if (stop.status === 'STOP_CONFIRMED') {
      bodyLines.push(
        `### 停止完了確認済み (\`STOP_CONFIRMED\`)`,
        `- 確認時刻: \`${nowIso}\``,
        '- 正しい保留管理 Issue が `OPEN` であり、両デプロイワークフローに実行中の `deploy` ジョブおよび未確定の `production-release` Deployment が 0 件であることを確認しました。',
      );
    } else if (stop.status === 'STOP_PENDING_IN_FLIGHT') {
      bodyLines.push(
        `### 保留要求を受理しましたが停止未完了 (\`STOP_PENDING_IN_FLIGHT\`)`,
        `- 確認時刻: \`${nowIso}\``,
        `- 未確定 Deployment: ${stop.unresolvedDeploymentIds.length > 0 ? stop.unresolvedDeploymentIds.map((id) => `#${id}`).join(', ') : 'なし'}`,
        `- 実行中 deploy ジョブ: ${stop.otherActiveJobs.length} 件`,
        '- 進行中の配信結果が確定・記録されるまで停止完了とは扱いません。',
      );
    } else {
      bodyLines.push(
        `### 停止確認未確定 (\`STOP_INDETERMINATE\`)`,
        `- 確認時刻: \`${nowIso}\``,
        `- 理由: \`${stop.reason}\``,
        '- 自動配信は安全側で停止していますが、保留状態・実行中処理の取得を確認してください。',
      );
    }
  } else if (eventAction === 'closed') {
    if (holdState.kind === 'RELEASED') {
      const liveState = deriveLiveDeploymentState(deployments);
      bodyLines.push(
        `### 公開保留を解除しました (\`HOLD_RELEASED\`)`,
        `- 保留解除基準（\`ClosedEvent.id\`）: \`${holdState.holdEventId}\``,
        `- 保留解除時刻: \`${holdState.holdReleasedAt}\``,
        `- 現在稼働 SHA: \`${liveState.lastDeployed?.sha ?? '未登録'}\``,
        '- 保留解除だけでは未検証の変更は自動配信されません。次回の PR 公開判定で上記の `保留解除基準` を使用するか、必要な場合は `deploy-production-manual.yml` の `catch-up` を実行してください。',
      );
    } else {
      bodyLines.push(
        `### FAIL CLOSED: 公開保留は解除されていません (\`${holdState.reason}\`)`,
        '- PR / コミットの `Closes #` による自動クローズ、オーナー以外のクローズ、または `NOT_PLANNED` では公開保留は解除されません。解除する場合はオーナーが直接 `Completed` でクローズしてください。',
      );
    }
  }

  if (bodyLines.length > 0) {
    ghSend('POST', `repos/${repo}/issues/${issueNum}/comments`, {
      body: bodyLines.join('\n'),
    });
  }
}

async function main() {
  const command = process.argv[2] ?? '';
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
      cmdSeedBaseline();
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

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
