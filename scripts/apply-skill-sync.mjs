#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  buildSkillSyncSummaryLines,
  DEFAULT_REQUIRED_CHECK_NAME,
  evaluatePostSyncCheck,
  GITHUB_ACTIONS_APP_ID,
  parseTargetPackages,
  validateSkillSyncBundle,
} from './lib/skill-sync-guard.mjs';

function ghJson(args) {
  return JSON.parse(
    execFileSync('gh', args, {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
}

function git(cwd, args, extraEnv = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...extraEnv },
  });
}

function assertInsideRoot(rootDir, targetPath) {
  const rel = relative(rootDir, targetPath);
  if (
    rel.length === 0 ||
    rel.startsWith('..') ||
    rel.split(sep).includes('..')
  ) {
    throw new Error(`ルート外のパスが指定されました: ${targetPath}`);
  }
}

function lstatOrNull(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * @param {string} rootDir
 * @param {string} relPosixPath
 * @param {ReadonlySet<string>} [plannedDeletesSet]
 * @param {ReadonlySet<string>} [plannedWritePaths]
 * @returns {{ ancestorScheduledForDelete: boolean }}
 */
function assertNoSymlinkAncestors(
  rootDir,
  relPosixPath,
  plannedDeletesSet = new Set(),
  plannedWritePaths = new Set(),
) {
  const segments = relPosixPath.split('/');
  let current = rootDir;
  let ancestorScheduledForDelete = false;
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = resolve(current, segments[i]);
    assertInsideRoot(rootDir, current);
    const ancestorRel = segments.slice(0, i + 1).join('/');
    if (!ancestorScheduledForDelete) {
      const stat = lstatOrNull(current);
      if (stat) {
        if (stat.isSymbolicLink()) {
          throw new Error(
            `中間ディレクトリがシンボリックリンクのため反映を中止しました: ${ancestorRel}`,
          );
        }
        if (!stat.isDirectory()) {
          if (stat.isFile() && plannedDeletesSet.has(ancestorRel)) {
            ancestorScheduledForDelete = true;
          } else {
            throw new Error(
              `中間パスがディレクトリではありません: ${ancestorRel}`,
            );
          }
        }
      }
    }
    if (plannedWritePaths.has(ancestorRel)) {
      throw new Error(`中間パスがディレクトリではありません: ${ancestorRel}`);
    }
  }
  return { ancestorScheduledForDelete };
}

/**
 * @param {string} rootDir
 * @param {string} dirFullPath
 * @param {string} dirRelPosix
 * @param {ReadonlySet<string>} plannedDeletesSet
 * @returns {boolean}
 */
function isDirectoryFullyCoveredByDeletes(
  rootDir,
  dirFullPath,
  dirRelPosix,
  plannedDeletesSet,
) {
  const entries = readdirSync(dirFullPath);
  if (entries.length === 0) {
    return false;
  }
  for (const name of entries) {
    const childFullPath = resolve(dirFullPath, name);
    assertInsideRoot(rootDir, childFullPath);
    const childRelPosix = `${dirRelPosix}/${name}`;
    const childStat = lstatSync(childFullPath);
    if (childStat.isSymbolicLink()) {
      return false;
    }
    if (childStat.isDirectory()) {
      if (
        !isDirectoryFullyCoveredByDeletes(
          rootDir,
          childFullPath,
          childRelPosix,
          plannedDeletesSet,
        )
      ) {
        return false;
      }
      continue;
    }
    if (!childStat.isFile() || !plannedDeletesSet.has(childRelPosix)) {
      return false;
    }
  }
  return true;
}

/**
 * @param {string} rootDir
 * @param {import('./lib/skill-sync-guard.mjs').NormalizedSkillEntry} entry
 * @param {ReadonlySet<string>} [plannedDeletesSet]
 */
function assertWriteTargetSafe(rootDir, entry, plannedDeletesSet = new Set()) {
  const fullPath = resolve(rootDir, entry.path);
  assertInsideRoot(rootDir, fullPath);
  const stat = lstatOrNull(fullPath);
  if (!stat) return;
  if (entry.kind === 'file') {
    if (stat.isSymbolicLink()) {
      throw new Error(
        `既存エントリがシンボリックリンクのため上書きを中止しました: ${entry.path}`,
      );
    }
    if (stat.isDirectory()) {
      if (
        !isDirectoryFullyCoveredByDeletes(
          rootDir,
          fullPath,
          entry.path,
          plannedDeletesSet,
        )
      ) {
        throw new Error(
          `既存ディレクトリに削除対象外のファイルが残っているため上書きできません: ${entry.path}`,
        );
      }
      return;
    }
    if (!stat.isFile()) {
      throw new Error(
        `既存エントリが通常ファイルではないため上書きを中止しました: ${entry.path}`,
      );
    }
    return;
  }
  if (!stat.isSymbolicLink()) {
    throw new Error(
      `シンボリックリンク配置先に通常ファイルまたはディレクトリが存在します: ${entry.path}`,
    );
  }
}

/**
 * @param {{
 *   rootDir: string,
 *   normalizedFiles: readonly import('./lib/skill-sync-guard.mjs').NormalizedSkillEntry[],
 *   normalizedDeletes: readonly string[],
 *   dryRun?: boolean,
 * }} plan
 */
export function validateAndApplySkillSyncPlan({
  rootDir,
  normalizedFiles,
  normalizedDeletes,
  dryRun = false,
}) {
  const plannedDeletesSet = new Set(normalizedDeletes);
  const plannedWritePaths = new Set(normalizedFiles.map((entry) => entry.path));

  for (const relPath of normalizedDeletes) {
    const fullPath = resolve(rootDir, relPath);
    assertInsideRoot(rootDir, fullPath);
    assertNoSymlinkAncestors(rootDir, relPath);
    const stat = lstatOrNull(fullPath);
    if (stat?.isDirectory()) {
      throw new Error(`ディレクトリは削除対象にできません: ${relPath}`);
    }
  }

  for (const entry of normalizedFiles) {
    const { ancestorScheduledForDelete } = assertNoSymlinkAncestors(
      rootDir,
      entry.path,
      plannedDeletesSet,
      plannedWritePaths,
    );
    if (!ancestorScheduledForDelete) {
      assertWriteTargetSafe(rootDir, entry, plannedDeletesSet);
    }
  }

  for (const relPath of normalizedDeletes) {
    const fullPath = resolve(rootDir, relPath);
    const stat = lstatOrNull(fullPath);
    if (stat?.isSymbolicLink()) {
      throw new Error(`シンボリックリンクは削除対象にできません: ${relPath}`);
    }
  }

  if (dryRun) {
    return;
  }

  for (const relPath of normalizedDeletes) {
    const fullPath = resolve(rootDir, relPath);
    assertInsideRoot(rootDir, fullPath);
    const stat = lstatOrNull(fullPath);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw new Error(`シンボリックリンクは削除対象にできません: ${relPath}`);
    }
    if (stat.isDirectory()) {
      throw new Error(`ディレクトリは削除対象にできません: ${relPath}`);
    }
    unlinkSync(fullPath);
    pruneEmptySkillDirs(rootDir, relPath);
  }

  for (const entry of normalizedFiles) {
    const fullPath = resolve(rootDir, entry.path);
    assertInsideRoot(rootDir, fullPath);
    assertNoSymlinkAncestors(rootDir, entry.path);
    mkdirSync(dirname(fullPath), { recursive: true });
    assertNoSymlinkAncestors(rootDir, entry.path);

    if (entry.kind === 'file') {
      const stat = lstatOrNull(fullPath);
      if (stat && !stat.isFile()) {
        throw new Error(
          `既存エントリが通常ファイルではないため上書きを中止しました: ${entry.path}`,
        );
      }
      const content = Buffer.from(entry.contentBase64, 'base64');
      writeFileSync(fullPath, content, { mode: 0o644 });
      chmodSync(fullPath, 0o644);
    } else {
      const stat = lstatOrNull(fullPath);
      if (stat) {
        if (!stat.isSymbolicLink()) {
          throw new Error(
            `シンボリックリンク配置先に通常ファイルまたはディレクトリが存在します: ${entry.path}`,
          );
        }
        unlinkSync(fullPath);
      }
      symlinkSync(entry.target, fullPath);
    }
  }
}

function pruneEmptySkillDirs(rootDir, relPosixPath) {
  const stopDir = resolve(rootDir, '.agents', 'skills');
  let current = dirname(resolve(rootDir, relPosixPath));
  while (current !== stopDir && current.startsWith(`${stopDir}${sep}`)) {
    const stat = lstatOrNull(current);
    if (!stat || stat.isSymbolicLink()) break;
    if (readdirSync(current).length > 0) break;
    rmdirSync(current);
    current = dirname(current);
  }
}

function fetchAllCheckRuns(repo, headSha) {
  const all = [];
  for (let page = 1; ; page += 1) {
    const response = ghJson([
      'api',
      `repos/${repo}/commits/${headSha}/check-runs?per_page=100&page=${page}`,
    ]);
    const batch = Array.isArray(response?.check_runs)
      ? response.check_runs
      : [];
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

function pushToPrBranch(prDir, repo, headRef, token) {
  const basicAuth = Buffer.from(`x-access-token:${token}`, 'utf8').toString(
    'base64',
  );
  git(
    prDir,
    ['push', `https://github.com/${repo}.git`, `HEAD:refs/heads/${headRef}`],
    {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basicAuth}`,
    },
  );
}

function writeSummary(summaryPath, lines) {
  if (!summaryPath) return;
  appendFileSync(summaryPath, `${lines.join('\n')}\n`);
}

async function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const bundlePath = resolve(
    process.env.BUNDLE_PATH || '.bundle/skill-sync-bundle.json',
  );
  const prDir = resolve(process.env.PR_DIR || '.pr');
  const repo = process.env.GITHUB_REPOSITORY || '';
  const token = process.env.GH_TOKEN || '';
  const expectedTargetPackages = process.env.EXPECTED_TARGET_PACKAGES
    ? parseTargetPackages(process.env.EXPECTED_TARGET_PACKAGES)
    : undefined;
  const requiredCheckName =
    process.env.REQUIRED_CHECK_NAME || DEFAULT_REQUIRED_CHECK_NAME;
  const pollAttempts = Math.max(
    1,
    Number(process.env.POST_SYNC_POLL_ATTEMPTS || '3'),
  );
  const pollIntervalMs = Math.max(
    0,
    Number(process.env.POST_SYNC_POLL_INTERVAL_MS || '5000'),
  );
  const summaryPath = process.env.GITHUB_STEP_SUMMARY || '';

  if (!repo) {
    throw new Error('GITHUB_REPOSITORY を指定してください');
  }

  const bundle = JSON.parse(readFileSync(bundlePath, 'utf8'));
  const rawPr = ghJson(['api', `repos/${repo}/pulls/${bundle.prNumber}`]);
  const livePr = {
    number: rawPr.number,
    state: rawPr.state,
    user: rawPr.user ? { login: rawPr.user.login } : null,
    headRef: rawPr.head?.ref ?? '',
    headSha: rawPr.head?.sha ?? '',
    headRepoFullName: rawPr.head?.repo?.full_name ?? '',
  };

  const validation = validateSkillSyncBundle({
    bundle,
    livePr,
    repoFullName: repo,
    expectedTargetPackages,
  });
  if (!validation.ok) {
    throw new Error(`[${validation.code}] ${validation.message}`);
  }

  const checkoutHeadSha = git(prDir, ['rev-parse', 'HEAD']).trim();
  if (checkoutHeadSha !== livePr.headSha) {
    throw new Error(
      `チェックアウト済み HEAD (${checkoutHeadSha}) がライブ PR の head (${livePr.headSha}) と一致しません`,
    );
  }

  validateAndApplySkillSyncPlan({
    rootDir: prDir,
    normalizedFiles: validation.normalizedFiles,
    normalizedDeletes: validation.normalizedDeletes,
    dryRun,
  });

  if (dryRun) {
    console.log(
      `[dry-run] 検証成功: targetPackages=${validation.normalizedTargetPackages.join(',')} files=${validation.normalizedFiles.length} deletes=${validation.normalizedDeletes.length} totalBytes=${validation.totalBytes}`,
    );
    return;
  }

  const touchedPaths = [
    ...validation.normalizedFiles.map((entry) => entry.path),
    ...validation.normalizedDeletes,
  ];
  git(prDir, ['add', '-A', '--', ...touchedPaths]);

  let hasStagedChanges = false;
  try {
    git(prDir, ['diff', '--cached', '--quiet']);
  } catch {
    hasStagedChanges = true;
  }

  if (!hasStagedChanges) {
    console.log('ステージ対象の差分はありません（反映済み）');
    return;
  }

  if (!token) {
    throw new Error('push には GH_TOKEN が必要です');
  }

  git(prDir, [
    '-c',
    'user.name=github-actions[bot]',
    '-c',
    'user.email=41898282+github-actions[bot]@users.noreply.github.com',
    'commit',
    '-m',
    'chore: スキルの写しを更新 [dependabot skip]',
  ]);
  const newHeadSha = git(prDir, ['rev-parse', 'HEAD']).trim();
  pushToPrBranch(prDir, repo, livePr.headRef, token);
  console.log(
    `スキル同期コミットを push しました: branch=${livePr.headRef} newHead=${newHeadSha}`,
  );

  let checkResult = evaluatePostSyncCheck({
    newHeadSha,
    checkRuns: [],
    requiredCheckName,
    expectedAppId: GITHUB_ACTIONS_APP_ID,
  });
  for (let attempt = 1; attempt <= pollAttempts; attempt += 1) {
    const checkRuns = fetchAllCheckRuns(repo, newHeadSha);
    checkResult = evaluatePostSyncCheck({
      newHeadSha,
      checkRuns,
      requiredCheckName,
      expectedAppId: GITHUB_ACTIONS_APP_ID,
    });
    if (checkResult.state !== 'missing' || attempt === pollAttempts) break;
    if (pollIntervalMs > 0) await delay(pollIntervalMs);
  }

  console.log(
    `[post-sync-check] head=${newHeadSha.slice(0, 7)} state=${checkResult.state} runId=${checkResult.runId ?? 'none'} attempt=${checkResult.runAttempt ?? 'none'} url=${checkResult.detailsUrl ?? 'none'}`,
  );
  for (const step of checkResult.manualSteps) {
    console.log(`[manual-step] ${step}`);
  }
  const summaryLines = buildSkillSyncSummaryLines({
    targetPackages: validation.normalizedTargetPackages,
    newHeadSha,
    requiredCheckName,
    checkResult,
  });
  writeSummary(summaryPath, summaryLines);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainModule()) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
