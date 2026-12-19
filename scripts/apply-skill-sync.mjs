#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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

function assertNoSymlinkAncestors(rootDir, relPosixPath) {
  const segments = relPosixPath.split('/');
  let current = rootDir;
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = resolve(current, segments[i]);
    assertInsideRoot(rootDir, current);
    const stat = lstatOrNull(current);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw new Error(
        `中間ディレクトリがシンボリックリンクのため反映を中止しました: ${segments.slice(0, i + 1).join('/')}`,
      );
    }
    if (!stat.isDirectory()) {
      throw new Error(
        `中間パスがディレクトリではありません: ${segments.slice(0, i + 1).join('/')}`,
      );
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

  for (const relPath of validation.normalizedDeletes) {
    assertNoSymlinkAncestors(prDir, relPath);
  }
  for (const entry of validation.normalizedFiles) {
    assertNoSymlinkAncestors(prDir, entry.path);
  }

  if (dryRun) {
    console.log(
      `[dry-run] 検証成功: targetPackages=${validation.normalizedTargetPackages.join(',')} files=${validation.normalizedFiles.length} deletes=${validation.normalizedDeletes.length} totalBytes=${validation.totalBytes}`,
    );
    return;
  }

  for (const relPath of validation.normalizedDeletes) {
    const fullPath = resolve(prDir, relPath);
    assertInsideRoot(prDir, fullPath);
    const stat = lstatOrNull(fullPath);
    if (!stat) continue;
    if (stat.isDirectory()) {
      throw new Error(`ディレクトリは削除対象にできません: ${relPath}`);
    }
    unlinkSync(fullPath);
    pruneEmptySkillDirs(prDir, relPath);
  }

  for (const entry of validation.normalizedFiles) {
    const fullPath = resolve(prDir, entry.path);
    assertInsideRoot(prDir, fullPath);
    assertNoSymlinkAncestors(prDir, entry.path);
    mkdirSync(dirname(fullPath), { recursive: true });
    assertNoSymlinkAncestors(prDir, entry.path);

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

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
