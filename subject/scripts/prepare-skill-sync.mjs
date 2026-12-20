#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import {
  BUNDLE_VERSION,
  parseTargetPackages,
  validateSkillSyncBundleContent,
} from './lib/skill-sync-guard.mjs';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function parseNameStatusZ(raw) {
  const tokens = raw.split('\0').filter((token) => token.length > 0);
  /** @type {Array<{ status: string, path: string }>} */
  const entries = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    entries.push({ status: tokens[i], path: tokens[i + 1] });
  }
  return entries;
}

function writeOutput(outputPath, key, value) {
  if (!outputPath) return;
  appendFileSync(outputPath, `${key}=${value}\n`);
}

function main() {
  const prDir = resolve(process.env.PR_DIR || '.pr');
  const syncScript = resolve(
    process.env.SYNC_SCRIPT || '.base/.github/scripts/sync-skills.sh',
  );
  const bundleOut = resolve(process.env.BUNDLE_OUT || 'skill-sync-bundle.json');
  const prNumber = Number(process.env.PR_NUMBER);
  const headRef = process.env.HEAD_REF || '';
  const expectedHeadSha = process.env.EXPECTED_HEAD_SHA || '';
  const targetPackages = parseTargetPackages(process.env.TARGET_PACKAGES);
  const outputPath = process.env.GITHUB_OUTPUT || '';

  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error(`PR_NUMBER が不正です: ${process.env.PR_NUMBER ?? ''}`);
  }
  const actualHeadSha = git(prDir, ['rev-parse', 'HEAD']).trim();
  if (actualHeadSha !== expectedHeadSha) {
    throw new Error(
      `PR 作業ツリーの HEAD (${actualHeadSha}) が期待値 (${expectedHeadSha}) と一致しません`,
    );
  }

  execFileSync('bash', [syncScript], {
    cwd: prDir,
    stdio: 'inherit',
  });

  const diffRaw = git(prDir, [
    'diff',
    '--no-renames',
    '--name-status',
    '-z',
    'HEAD',
    '--',
    '.agents/skills',
    '.claude/skills',
  ]);
  const untrackedRaw = git(prDir, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
    '--',
    '.agents/skills',
    '.claude/skills',
  ]);

  /** @type {Set<string>} */
  const changedPaths = new Set();
  /** @type {Set<string>} */
  const deletedPaths = new Set();

  for (const entry of parseNameStatusZ(diffRaw)) {
    if (entry.status === 'D') {
      deletedPaths.add(entry.path);
    } else {
      changedPaths.add(entry.path);
    }
  }
  for (const relPath of untrackedRaw.split('\0')) {
    if (relPath.length > 0) {
      changedPaths.add(relPath);
    }
  }

  if (changedPaths.size === 0 && deletedPaths.size === 0) {
    console.log('スキルの写しに差分はありません');
    writeOutput(outputPath, 'has-diff', 'false');
    return;
  }

  /** @type {import('./lib/skill-sync-guard.mjs').RawSkillBundleEntry[]} */
  const files = [];
  for (const relPath of [...changedPaths].sort()) {
    const fullPath = resolve(prDir, relPath);
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      files.push({
        kind: 'symlink',
        path: relPath,
        target: readlinkSync(fullPath),
      });
    } else if (stat.isFile()) {
      const mode = (stat.mode & 0o111) !== 0 ? '100755' : '100644';
      files.push({
        kind: 'file',
        path: relPath,
        mode,
        contentBase64: readFileSync(fullPath).toString('base64'),
      });
    } else {
      throw new Error(`未対応のファイル種別です: ${relPath}`);
    }
  }

  const bundle = {
    version: BUNDLE_VERSION,
    prNumber,
    headRef,
    expectedHeadSha,
    targetPackages,
    files,
    deletedPaths: [...deletedPaths].sort(),
  };

  const validation = validateSkillSyncBundleContent(bundle);
  if (!validation.ok) {
    throw new Error(`[${validation.code}] ${validation.message}`);
  }

  writeFileSync(bundleOut, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
  writeOutput(outputPath, 'has-diff', 'true');
  console.log(
    `スキル同期バンドルを作成しました: targetPackages=${validation.normalizedTargetPackages.join(',')} files=${validation.normalizedFiles.length} deletes=${validation.normalizedDeletes.length} totalBytes=${validation.totalBytes}`,
  );
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
