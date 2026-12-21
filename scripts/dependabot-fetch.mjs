#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectUpdatedActionTagRefs,
  DEPENDABOT_LOGIN,
  detectUpdatedNpmPackages,
  evaluateDependabotPolicy,
} from './lib/dependabot-policy.mjs';
import { parseYamlSafe } from './yaml-safe.mjs';

const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const MAX_COMMIT_PAGES = 3;
const MAX_FILE_PAGES = 3;
const MAX_CHANGED_FILES_UNTRUNCATED = 300;
const MAX_TAG_PEEL_HOPS = 5;
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/;
const WORKFLOW_FILE_PATTERN = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/;
const REPO_PATTERN = /^[^/\s]+\/[^/\s]+$/;

/** @param {string[]} args */
function ghJson(args) {
  return JSON.parse(
    execFileSync('gh', args, {
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER_BYTES,
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
}

/** @param {unknown} error */
function isNotFoundError(error) {
  if (!error || typeof error !== 'object') return false;
  const stderr =
    'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
  const message =
    'message' in error && typeof error.message === 'string'
      ? error.message
      : '';
  const combined = `${stderr}\n${message}`;
  return combined.includes('HTTP 404') || combined.includes('404 Not Found');
}

/**
 * @param {string} repo
 * @param {string} filePath
 * @param {string} ref
 * @returns {string | null}
 */
function fetchFileAtRef(repo, filePath, ref) {
  const encodedPath = filePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  let response;
  try {
    response = ghJson([
      'api',
      `repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
    ]);
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw error;
  }

  if (Array.isArray(response) || response?.type !== 'file') {
    return null;
  }
  if (
    response.encoding === 'base64' &&
    typeof response.content === 'string' &&
    response.content.length > 0
  ) {
    return Buffer.from(response.content, 'base64').toString('utf8');
  }
  if (typeof response.sha === 'string' && FULL_SHA_PATTERN.test(response.sha)) {
    const blob = ghJson(['api', `repos/${repo}/git/blobs/${response.sha}`]);
    if (blob?.encoding === 'base64' && typeof blob.content === 'string') {
      return Buffer.from(blob.content, 'base64').toString('utf8');
    }
  }
  return null;
}

/**
 * GitHub Tags API からタグの実体コミット SHA を取得する（annotated tag は commit まで剥ぐ）。
 * @param {string} actionRepo
 * @param {string} tag
 * @returns {string | null}
 */
function resolveGithubTagCommitSha(actionRepo, tag) {
  let refData;
  try {
    refData = ghJson([
      'api',
      `repos/${actionRepo}/git/ref/tags/${encodeURIComponent(tag)}`,
    ]);
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw error;
  }

  // GitHub API は完全一致するタグがない場合に前方一致の配列を返すことがあるため完全一致を要求する。
  if (Array.isArray(refData) || refData?.ref !== `refs/tags/${tag}`) {
    return null;
  }

  let obj = refData.object;
  for (
    let hop = 0;
    hop < MAX_TAG_PEEL_HOPS &&
    obj?.type === 'tag' &&
    typeof obj.sha === 'string' &&
    FULL_SHA_PATTERN.test(obj.sha);
    hop += 1
  ) {
    const tagObj = ghJson(['api', `repos/${actionRepo}/git/tags/${obj.sha}`]);
    obj = tagObj?.object;
  }

  if (
    obj?.type === 'commit' &&
    typeof obj.sha === 'string' &&
    FULL_SHA_PATTERN.test(obj.sha)
  ) {
    return obj.sha;
  }
  return null;
}

/**
 * @param {string} repo
 * @param {number} prNumber
 */
function fetchPrCommits(repo, prNumber) {
  const commits = [];
  for (let page = 1; page <= MAX_COMMIT_PAGES; page += 1) {
    const batch = ghJson([
      'api',
      `repos/${repo}/pulls/${prNumber}/commits?per_page=100&page=${page}`,
    ]);
    if (!Array.isArray(batch) || batch.length === 0) break;
    for (const raw of batch) {
      commits.push({
        sha: typeof raw?.sha === 'string' ? raw.sha : '',
        authorLogin:
          typeof raw?.author?.login === 'string' ? raw.author.login : '',
        authorType:
          typeof raw?.author?.type === 'string' ? raw.author.type : '',
        committerLogin:
          typeof raw?.committer?.login === 'string' ? raw.committer.login : '',
        verified: raw?.commit?.verification?.verified === true,
        verificationReason:
          typeof raw?.commit?.verification?.reason === 'string'
            ? raw.commit.verification.reason
            : '',
      });
    }
    if (batch.length < 100 || commits.length >= 250) break;
  }
  return commits;
}

/**
 * @param {string} repo
 * @param {number} prNumber
 * @param {number} expectedCount
 */
function fetchPrChangedFiles(repo, prNumber, expectedCount) {
  /** @type {Array<{ filename: string, status: string, previous_filename?: string }>} */
  const rawFiles = [];
  for (let page = 1; page <= MAX_FILE_PAGES; page += 1) {
    const batch = ghJson([
      'api',
      `repos/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`,
    ]);
    if (!Array.isArray(batch) || batch.length === 0) break;
    rawFiles.push(...batch);
    if (
      batch.length < 100 ||
      rawFiles.length >= MAX_CHANGED_FILES_UNTRUNCATED
    ) {
      break;
    }
  }

  const diffTruncated =
    rawFiles.length < expectedCount ||
    rawFiles.length >= MAX_CHANGED_FILES_UNTRUNCATED ||
    expectedCount >= MAX_CHANGED_FILES_UNTRUNCATED;

  /** @type {string[]} */
  const changedFiles = [];
  const seen = new Set();
  for (const file of rawFiles) {
    if (typeof file?.filename === 'string' && !seen.has(file.filename)) {
      seen.add(file.filename);
      changedFiles.push(file.filename);
    }
    if (
      file?.status === 'renamed' &&
      typeof file?.previous_filename === 'string' &&
      !seen.has(file.previous_filename)
    ) {
      seen.add(file.previous_filename);
      changedFiles.push(file.previous_filename);
    }
  }

  return { changedFiles, diffTruncated };
}

/** @param {string | null} raw */
function safeParseJsonOrNull(raw) {
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** @param {string | null} raw */
function safeParseYamlOrNull(raw) {
  if (typeof raw !== 'string') return null;
  try {
    return parseYamlSafe(raw);
  } catch {
    return null;
  }
}

/**
 * ライブ PR のメタデータ・コミット・変更ファイル・エコシステム固有の差分データを取得する。
 * @param {string} repo
 * @param {number} prNumber
 * @param {typeof fetchFileAtRef} [readFileAtRef]
 */
export function fetchLiveDependabotPrContext(
  repo,
  prNumber,
  readFileAtRef = fetchFileAtRef,
) {
  if (typeof repo !== 'string' || !REPO_PATTERN.test(repo)) {
    throw new Error(`リポジトリ指定が不正です: ${String(repo)}`);
  }
  if (!Number.isInteger(prNumber) || prNumber < 1) {
    throw new Error(`PR 番号が不正です: ${String(prNumber)}`);
  }

  const rawPr = ghJson(['api', `repos/${repo}/pulls/${prNumber}`]);
  const pr = {
    number: Number(rawPr.number),
    nodeId: typeof rawPr.node_id === 'string' ? rawPr.node_id : '',
    state: typeof rawPr.state === 'string' ? rawPr.state : '',
    draft: Boolean(rawPr.draft),
    merged: Boolean(rawPr.merged),
    baseRef: typeof rawPr.base?.ref === 'string' ? rawPr.base.ref : '',
    baseSha: typeof rawPr.base?.sha === 'string' ? rawPr.base.sha : '',
    headRef: typeof rawPr.head?.ref === 'string' ? rawPr.head.ref : '',
    headSha: typeof rawPr.head?.sha === 'string' ? rawPr.head.sha : '',
    headRepoFullName:
      typeof rawPr.head?.repo?.full_name === 'string'
        ? rawPr.head.repo.full_name
        : '',
    user: rawPr.user
      ? {
          login: typeof rawPr.user.login === 'string' ? rawPr.user.login : '',
          type: typeof rawPr.user.type === 'string' ? rawPr.user.type : '',
        }
      : null,
    commitsCount: Number(rawPr.commits ?? 0),
    changedFilesCount: Number(rawPr.changed_files ?? 0),
    autoMerge: rawPr.auto_merge ?? null,
    mergeableState:
      typeof rawPr.mergeable_state === 'string' ? rawPr.mergeable_state : null,
  };

  const commits = fetchPrCommits(repo, prNumber);
  const { changedFiles, diffTruncated } = fetchPrChangedFiles(
    repo,
    prNumber,
    pr.changedFilesCount,
  );

  /** @type {import('./lib/dependabot-policy.mjs').DependabotEcosystemData | null} */
  let ecosystemData = null;
  /** @type {Record<string, string>} */
  const resolvedTagShas = {};

  if (
    !diffTruncated &&
    changedFiles.length > 0 &&
    FULL_SHA_PATTERN.test(pr.baseSha) &&
    FULL_SHA_PATTERN.test(pr.headSha)
  ) {
    const isAllNpm = changedFiles.every(
      (file) => file === 'package.json' || file === 'pnpm-lock.yaml',
    );
    const isAllWorkflows = changedFiles.every((file) =>
      WORKFLOW_FILE_PATTERN.test(file),
    );

    if (isAllNpm) {
      const basePackageJsonRaw = readFileAtRef(
        repo,
        'package.json',
        pr.baseSha,
      );
      const headPackageJsonRaw = readFileAtRef(
        repo,
        'package.json',
        pr.headSha,
      );
      const baseLockfileRaw = readFileAtRef(repo, 'pnpm-lock.yaml', pr.baseSha);
      const headLockfileRaw = readFileAtRef(repo, 'pnpm-lock.yaml', pr.headSha);

      ecosystemData = {
        basePackageJson: safeParseJsonOrNull(basePackageJsonRaw),
        headPackageJson: safeParseJsonOrNull(headPackageJsonRaw),
        baseLockfile: safeParseYamlOrNull(baseLockfileRaw),
        headLockfile: safeParseYamlOrNull(headLockfileRaw),
      };
    } else if (isAllWorkflows) {
      const workflowFiles = changedFiles.map((filePath) => ({
        path: filePath,
        baseContent: readFileAtRef(repo, filePath, pr.baseSha),
        headContent: readFileAtRef(repo, filePath, pr.headSha),
      }));

      const tagRefs = collectUpdatedActionTagRefs(workflowFiles);
      for (const { repo: actionRepo, tag } of tagRefs) {
        const commitSha = resolveGithubTagCommitSha(actionRepo, tag);
        if (commitSha) {
          resolvedTagShas[`${actionRepo}@${tag}`] = commitSha;
        }
      }

      ecosystemData = { workflowFiles };
    }
  }

  return {
    pr,
    commits,
    changedFiles,
    diffTruncated,
    repoFullName: repo,
    ecosystemData,
    resolvedTagShas,
  };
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
 * @param {string} outputPath
 * @param {Record<string, string>} entries
 */
function writeGitHubOutput(outputPath, entries) {
  if (!outputPath) return;
  const lines = Object.entries(entries)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  appendFileSync(outputPath, `${lines}\n`);
}

function runCli() {
  const flags = parseArgs(process.argv.slice(2));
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
  const mode = typeof flags.mode === 'string' ? flags.mode : 'policy';
  const outputPath =
    (typeof flags['github-output'] === 'string'
      ? flags['github-output']
      : '') ||
    process.env.GITHUB_OUTPUT ||
    '';

  if (mode !== 'skill-sync' && mode !== 'policy') {
    throw new Error(`未対応の --mode です: ${mode}`);
  }

  const context = fetchLiveDependabotPrContext(repo, prNumber);

  if (mode === 'skill-sync') {
    const isSameRepoDependabot =
      context.pr.state === 'open' &&
      context.pr.user?.login === DEPENDABOT_LOGIN &&
      context.pr.user?.type === 'Bot' &&
      context.pr.headRepoFullName === repo;
    const npmFilesOnly =
      !context.diffTruncated &&
      context.changedFiles.length > 0 &&
      context.changedFiles.every(
        (file) => file === 'package.json' || file === 'pnpm-lock.yaml',
      );

    /** @type {string[]} */
    let syncedPackages = [];
    let detectionCode = 'SKIPPED';

    if (isSameRepoDependabot && npmFilesOnly && context.ecosystemData) {
      const npm = detectUpdatedNpmPackages({
        basePackageJson: context.ecosystemData.basePackageJson,
        headPackageJson: context.ecosystemData.headPackageJson,
        baseLockfile: context.ecosystemData.baseLockfile,
        headLockfile: context.ecosystemData.headLockfile,
      });
      detectionCode = npm.code;
      if (npm.ok) {
        syncedPackages = npm.syncedPackages;
      }
    }

    const hasSyncedPackages = syncedPackages.length > 0;
    writeGitHubOutput(outputPath, {
      'synced-packages': syncedPackages.join(','),
      'has-synced-packages': hasSyncedPackages ? 'true' : 'false',
      'npm-files-only': npmFilesOnly ? 'true' : 'false',
    });

    console.log(
      JSON.stringify(
        {
          mode: 'skill-sync',
          prNumber: context.pr.number,
          headSha: context.pr.headSha,
          isSameRepoDependabot,
          npmFilesOnly,
          detectionCode,
          syncedPackages,
          hasSyncedPackages,
        },
        null,
        2,
      ),
    );
    return;
  }

  const policy = evaluateDependabotPolicy({
    pr: context.pr,
    commits: context.commits,
    changedFiles: context.changedFiles,
    diffTruncated: context.diffTruncated,
    repoFullName: context.repoFullName,
    ecosystemData: context.ecosystemData,
    resolvedTagShas: context.resolvedTagShas,
    paused: process.env.DEPENDABOT_AUTO_MERGE_PAUSED === 'true',
  });

  console.log(
    JSON.stringify(
      {
        mode: 'policy',
        prNumber: context.pr.number,
        headSha: context.pr.headSha,
        changedFiles: context.changedFiles,
        diffTruncated: context.diffTruncated,
        policy,
      },
      null,
      2,
    ),
  );
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectExecution) {
  try {
    runCli();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
