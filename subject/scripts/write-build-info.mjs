#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA40_PATTERN = /^[0-9a-f]{40}$/;
const DEPLOY_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,120}$/;
const DIST_DIR = fileURLToPath(new URL('../dist', import.meta.url));

function resolveBuildSha() {
  const fromEnv = (process.env.BUILD_GIT_SHA ?? '').trim();
  if (fromEnv.length > 0) {
    if (!SHA40_PATTERN.test(fromEnv)) {
      throw new Error(
        `BUILD_GIT_SHA は 40 桁の小文字 16 進 SHA で指定してください: ${fromEnv}`,
      );
    }
    return fromEnv;
  }
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    if (SHA40_PATTERN.test(sha)) return sha;
  } catch {
    // ローカルの git 外ビルド時は unknown として出力する。
  }
  return 'unknown';
}

function resolveDeployRequestId() {
  const fromEnv = (process.env.DEPLOY_REQUEST_ID ?? '').trim();
  if (fromEnv.length === 0) return null;
  if (!DEPLOY_REQUEST_ID_PATTERN.test(fromEnv)) {
    throw new Error(
      `DEPLOY_REQUEST_ID は 1〜120 文字の半角英数字・ドット・アンダースコア・ハイフンで指定してください: ${fromEnv}`,
    );
  }
  return fromEnv;
}

const sha = resolveBuildSha();
const builtAt =
  (process.env.BUILD_TIMESTAMP ?? '').trim() || new Date().toISOString();
const deployRequestId = resolveDeployRequestId();
const buildInfo = deployRequestId
  ? { sha, builtAt, deployRequestId }
  : { sha, builtAt };

mkdirSync(DIST_DIR, { recursive: true });
const outPath = resolve(DIST_DIR, 'build-info.json');
writeFileSync(outPath, `${JSON.stringify(buildInfo, null, 2)}\n`, 'utf8');
console.log(
  `build-info: wrote ${outPath} (sha=${sha}${deployRequestId ? `, deployRequestId=${deployRequestId}` : ''})`,
);
