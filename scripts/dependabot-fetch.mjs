#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyDependabotFiles,
  collectUpdatedActionTagRefs,
  detectUpdatedNpmPackages,
  evaluateDependabotPolicy,
  isDependabotRestAuthor,
} from './lib/dependabot-policy.mjs';
import { isSha40 } from './lib/release-shared.mjs';
import { parseYamlSafe } from './yaml-safe.mjs';

const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const MAX_COMMITS = 250;
const MAX_CHANGED_FILES_UNTRUNCATED = 300;
const MAX_TAG_PEEL_HOPS = 5;
const REPO_PATTERN = /^[^/\s]+\/[^/\s]+$/;

/**
 * @param {string[]} args
 * @param {string} [input]
 */
export function ghJson(args, input) {
  return JSON.parse(
    execFileSync('gh', args, {
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER_BYTES,
      input,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    }),
  );
}

/** @param {unknown} value */
function stringOrEmpty(value) {
  return typeof value === 'string' ? value : '';
}

/** @param {string} path */
function fetchOptionalResource(path) {
  try {
    return ghJson(['api', path]);
  } catch (error) {
    const message = [
      stringOrEmpty(error?.stderr),
      stringOrEmpty(error?.message),
    ].join('\n');
    if (message.includes('HTTP 404') || message.includes('404 Not Found'))
      return null;
    throw error;
  }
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
  const response = fetchOptionalResource(
    `repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
  );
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
  if (isSha40(response.sha)) {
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
  const refData = fetchOptionalResource(
    `repos/${actionRepo}/git/ref/tags/${encodeURIComponent(tag)}`,
  );
  // GitHub API は完全一致するタグがない場合に前方一致の配列を返すことがあるため完全一致を要求する。
  if (Array.isArray(refData) || refData?.ref !== `refs/tags/${tag}`) {
    return null;
  }

  let obj = refData.object;
  for (
    let hop = 0;
    hop < MAX_TAG_PEEL_HOPS && obj?.type === 'tag' && isSha40(obj.sha);
    hop += 1
  ) {
    const tagObj = ghJson(['api', `repos/${actionRepo}/git/tags/${obj.sha}`]);
    obj = tagObj?.object;
  }

  if (obj?.type === 'commit' && isSha40(obj.sha)) {
    return obj.sha;
  }
  return null;
}

/**
 * @param {string} path
 * @param {number} limit
 */
function fetchPrPages(path, limit) {
  const items = [];
  for (let page = 1; items.length < limit; page += 1) {
    const batch = ghJson(['api', `${path}?per_page=100&page=${page}`]);
    if (!Array.isArray(batch)) {
      throw new Error(`${path} の応答が配列ではありません (page=${page})`);
    }
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

/**
 * @param {Array<{ filename: string, status: string, previous_filename?: string }>} rawFiles
 * @param {number} expectedCount
 */
function collectChangedFiles(rawFiles, expectedCount) {
  const paths = new Set();
  const filenames = new Set();
  const incomplete = { changedFiles: [], diffTruncated: true };
  if (
    rawFiles.length !== expectedCount ||
    rawFiles.length >= MAX_CHANGED_FILES_UNTRUNCATED
  )
    return incomplete;
  for (const file of rawFiles) {
    const name = file?.filename;
    if (
      typeof name !== 'string' ||
      !name ||
      filenames.has(name) ||
      typeof file.status !== 'string' ||
      !file.status
    )
      return incomplete;
    filenames.add(name);
    paths.add(name);
    if (file.status === 'renamed') {
      if (typeof file.previous_filename !== 'string' || !file.previous_filename)
        return incomplete;
      paths.add(file.previous_filename);
    } else if (file.previous_filename !== undefined) {
      return incomplete;
    }
  }
  return { changedFiles: [...paths], diffTruncated: false };
}

/**
 * 読み込み失敗は呼び出し元に伝え、構文を解析できない場合は手動確認の対象にする。
 * @param {string | null} raw
 * @param {(value: string) => unknown} parse
 */
function parseManifest(raw, parse) {
  if (typeof raw !== 'string') return null;
  try {
    return parse(raw);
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

  const prPath = `repos/${repo}/pulls/${prNumber}`;
  const rawPr = ghJson(['api', prPath]);
  const pr = {
    number: Number(rawPr.number),
    nodeId: stringOrEmpty(rawPr.node_id),
    state: stringOrEmpty(rawPr.state),
    draft: Boolean(rawPr.draft),
    merged: Boolean(rawPr.merged),
    baseRef: stringOrEmpty(rawPr.base?.ref),
    baseSha: stringOrEmpty(rawPr.base?.sha),
    headRef: stringOrEmpty(rawPr.head?.ref),
    headSha: stringOrEmpty(rawPr.head?.sha),
    headRepoFullName: stringOrEmpty(rawPr.head?.repo?.full_name),
    user: rawPr.user
      ? {
          login: stringOrEmpty(rawPr.user.login),
          type: stringOrEmpty(rawPr.user.type),
        }
      : null,
    commitsCount: rawPr.commits,
    changedFilesCount: rawPr.changed_files,
    autoMerge: rawPr.auto_merge ?? null,
    mergeableState:
      typeof rawPr.mergeable_state === 'string' ? rawPr.mergeable_state : null,
  };

  const commits = fetchPrPages(`${prPath}/commits`, MAX_COMMITS).map((raw) => ({
    sha: stringOrEmpty(raw?.sha),
    authorLogin: stringOrEmpty(raw?.author?.login),
    authorType: stringOrEmpty(raw?.author?.type),
    committerLogin: stringOrEmpty(raw?.committer?.login),
    verified: raw?.commit?.verification?.verified === true,
    verificationReason: stringOrEmpty(raw?.commit?.verification?.reason),
  }));
  const { changedFiles, diffTruncated } = collectChangedFiles(
    fetchPrPages(`${prPath}/files`, MAX_CHANGED_FILES_UNTRUNCATED),
    pr.changedFilesCount,
  );

  /** @type {import('./lib/dependabot-policy.mjs').DependabotEcosystemData | null} */
  let ecosystemData = null;
  /** @type {Record<string, string>} */
  const resolvedTagShas = {};

  if (!diffTruncated && isSha40(pr.baseSha) && isSha40(pr.headSha)) {
    const readDiff = (path) => ({
      path,
      baseContent: readFileAtRef(repo, path, pr.baseSha),
      headContent: readFileAtRef(repo, path, pr.headSha),
    });
    const ecosystem = classifyDependabotFiles(changedFiles);
    if (ecosystem === 'npm') {
      const pkg = readDiff('package.json');
      const lock = readDiff('pnpm-lock.yaml');
      ecosystemData = {
        basePackageJson: parseManifest(pkg.baseContent, JSON.parse),
        headPackageJson: parseManifest(pkg.headContent, JSON.parse),
        baseLockfile: parseManifest(lock.baseContent, parseYamlSafe),
        headLockfile: parseManifest(lock.headContent, parseYamlSafe),
      };
    } else if (ecosystem === 'github-actions') {
      const workflowFiles = changedFiles.map(readDiff);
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
export function parseDependabotArgs(argv) {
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
  const flags = parseDependabotArgs(process.argv.slice(2));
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
      isDependabotRestAuthor(context.pr.user) &&
      context.pr.headRepoFullName === repo;
    const npmFilesOnly =
      !context.diffTruncated &&
      classifyDependabotFiles(context.changedFiles) === 'npm';

    const npm =
      isSameRepoDependabot && npmFilesOnly && context.ecosystemData
        ? detectUpdatedNpmPackages(context.ecosystemData)
        : null;
    const syncedPackages = npm?.ok ? npm.syncedPackages : [];
    const detectionCode = npm?.code ?? 'SKIPPED';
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
    ...context,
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
