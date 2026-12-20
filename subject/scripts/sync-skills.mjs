#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSafeRelativePosixPath } from './lib/skill-sync-guard.mjs';
import { SKILL_SYNC_MANIFEST } from './lib/skill-sync-manifest.mjs';

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  throw new Error(`sync-skills: ${message}`);
}

/**
 * @param {string} a
 * @param {string} b
 */
function compareCodePoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** @param {string} targetPath */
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
 * @param {readonly string[]} argv
 * @param {string} [cwd]
 * @returns {{ checkOnly: boolean, rootDir: string }}
 */
export function parseSyncSkillsArgs(argv, cwd = process.cwd()) {
  let checkOnly = false;
  let rootDir = resolve(cwd);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      checkOnly = true;
      continue;
    }
    if (arg === '--root') {
      const next = argv[i + 1];
      if (!next || next.trim().length === 0) {
        fail('--root にはディレクトリを指定してください。');
      }
      rootDir = resolve(cwd, next);
      i += 1;
      continue;
    }
    if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (value.trim().length === 0) {
        fail('--root にはディレクトリを指定してください。');
      }
      rootDir = resolve(cwd, value);
      continue;
    }
    fail(`未対応の引数です: ${arg}`);
  }

  return { checkOnly, rootDir };
}

/**
 * @param {string} rootDir
 * @param {readonly string[]} segments
 */
function assertRealDirectoryChain(rootDir, segments) {
  let current = rootDir;
  /** @type {string[]} */
  const walked = [];
  for (const segment of segments) {
    current = join(current, segment);
    walked.push(segment);
    const stat = lstatOrNull(current);
    if (!stat) return;
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      fail(`${walked.join('/')} が通常のディレクトリではありません。`);
    }
  }
}

/**
 * @param {string} dirPath
 * @param {string} pkgName
 * @param {string} displayPrefix
 * @param {string} [relPrefix]
 * @param {Map<string, Buffer>} [files]
 * @returns {Map<string, Buffer>}
 */
function collectBundledFiles(
  dirPath,
  pkgName,
  displayPrefix,
  relPrefix = '',
  files = new Map(),
) {
  const names = readdirSync(dirPath).sort(compareCodePoint);
  for (const name of names) {
    const fullPath = join(dirPath, name);
    const relPosixPath = relPrefix ? `${relPrefix}/${name}` : name;
    if (!isSafeRelativePosixPath(relPosixPath)) {
      fail(
        `${pkgName}: 同梱スキル内に許可されていないパスがあります: ${displayPrefix}/${relPosixPath}`,
      );
    }
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      fail(
        `${pkgName}: 同梱スキル内にシンボリックリンクが含まれています: ${displayPrefix}/${relPosixPath}`,
      );
    }
    if (stat.isDirectory()) {
      collectBundledFiles(
        fullPath,
        pkgName,
        displayPrefix,
        relPosixPath,
        files,
      );
      continue;
    }
    if (stat.isFile()) {
      files.set(relPosixPath, readFileSync(fullPath));
      continue;
    }
    fail(
      `${pkgName}: 同梱スキル内に通常ファイル以外のエントリが含まれています: ${displayPrefix}/${relPosixPath}`,
    );
  }
  return files;
}

/**
 * @param {string} dirPath
 * @param {string} displayPrefix
 * @param {string} [relPrefix]
 * @param {{ files: Map<string, Buffer>, dirs: Set<string> }} [acc]
 * @returns {{ files: Map<string, Buffer>, dirs: Set<string> }}
 */
function collectActualTarget(
  dirPath,
  displayPrefix,
  relPrefix = '',
  acc = { files: new Map(), dirs: new Set() },
) {
  const names = readdirSync(dirPath).sort(compareCodePoint);
  for (const name of names) {
    const fullPath = join(dirPath, name);
    const relPosixPath = relPrefix ? `${relPrefix}/${name}` : name;
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      fail(`${displayPrefix}/${relPosixPath} が通常ファイルではありません。`);
    }
    if (stat.isDirectory()) {
      acc.dirs.add(relPosixPath);
      collectActualTarget(fullPath, displayPrefix, relPosixPath, acc);
      continue;
    }
    if (stat.isFile()) {
      if ((stat.mode & 0o111) !== 0) {
        fail(
          `${displayPrefix}/${relPosixPath} に実行ビットが設定されています。`,
        );
      }
      acc.files.set(relPosixPath, readFileSync(fullPath));
      continue;
    }
    fail(`${displayPrefix}/${relPosixPath} が通常ファイルではありません。`);
  }
  return acc;
}

/**
 * @param {string} copyDir
 * @param {ReadonlyMap<string, Buffer>} expectedFiles
 * @param {string} [relPrefix]
 */
function cleanStaleEntries(copyDir, expectedFiles, relPrefix = '') {
  const currentDir = relPrefix
    ? join(copyDir, ...relPrefix.split('/'))
    : copyDir;
  const names = readdirSync(currentDir).sort(compareCodePoint);
  for (const name of names) {
    const fullPath = join(currentDir, name);
    const relPosixPath = relPrefix ? `${relPrefix}/${name}` : name;
    const stat = lstatSync(fullPath);

    if (stat.isSymbolicLink()) {
      unlinkSync(fullPath);
      continue;
    }
    if (stat.isDirectory()) {
      if (expectedFiles.has(relPosixPath)) {
        rmSync(fullPath, { recursive: true, force: true });
        continue;
      }
      cleanStaleEntries(copyDir, expectedFiles, relPosixPath);
      if (readdirSync(fullPath).length === 0) {
        rmdirSync(fullPath);
      }
      continue;
    }
    if (!expectedFiles.has(relPosixPath)) {
      unlinkSync(fullPath);
    }
  }
}

/**
 * @param {ReadonlyMap<string, Buffer>} expectedFiles
 * @returns {Set<string>}
 */
function collectExpectedDirs(expectedFiles) {
  /** @type {Set<string>} */
  const dirs = new Set();
  for (const relPosixPath of expectedFiles.keys()) {
    const segments = relPosixPath.split('/');
    for (let i = 1; i < segments.length; i += 1) {
      dirs.add(segments.slice(0, i).join('/'));
    }
  }
  return dirs;
}

/**
 * @param {string} rootDir
 * @param {string[]} paths
 */
function assertNotGitIgnored(rootDir, paths) {
  if (!lstatOrNull(join(rootDir, '.git'))) return;
  const result = spawnSync(
    'git',
    ['check-ignore', '--no-index', '-z', '--stdin'],
    {
      cwd: rootDir,
      input: `${paths.join('\0')}\0`,
      encoding: 'utf8',
    },
  );
  if (result.error) throw result.error;
  if (result.status === 0) {
    fail(
      `Git の除外対象が同期先にあります: ${result.stdout.split('\0').filter(Boolean).join(', ')}`,
    );
  }
  if (result.status !== 1) {
    fail(`Git の除外対象を確認できませんでした: ${result.stderr}`);
  }
}

/**
 * @param {{
 *   rootDir?: string,
 *   checkOnly?: boolean,
 *   manifest?: import('./lib/skill-sync-manifest.mjs').SkillSyncManifest,
 * }} [options]
 */
export function syncSkills({
  rootDir = process.cwd(),
  checkOnly = false,
  manifest = SKILL_SYNC_MANIFEST,
} = {}) {
  const resolvedRoot = resolve(rootDir);
  const pkgJsonStat = lstatOrNull(join(resolvedRoot, 'package.json'));
  if (!pkgJsonStat?.isFile()) {
    fail(
      `${resolvedRoot} に package.json が見つかりません。リポジトリのルートで実行するか --root を指定してください。`,
    );
  }

  assertRealDirectoryChain(resolvedRoot, ['.agents', 'skills']);
  assertRealDirectoryChain(resolvedRoot, ['.claude', 'skills']);

  for (const pkg of manifest.packages) {
    const pkgDir = resolve(resolvedRoot, pkg.packageDir);
    const skillsDir = join(pkgDir, 'skills');
    const skillsStat = lstatOrNull(skillsDir);
    if (!skillsStat) {
      fail(
        `${pkg.packageDir}/skills がありません。先に pnpm install を実行してください。`,
      );
    }
    if (skillsStat.isSymbolicLink() || !skillsStat.isDirectory()) {
      fail(`${pkg.packageDir}/skills が通常のディレクトリではありません。`);
    }

    const knownSkills = new Set([...pkg.skillsToSync, ...pkg.skillsToSkip]);
    const skillDirEntries = readdirSync(skillsDir, {
      withFileTypes: true,
    }).sort((a, b) => compareCodePoint(a.name, b.name));

    for (const entry of skillDirEntries) {
      if (entry.isDirectory()) {
        if (!knownSkills.has(entry.name)) {
          fail(
            `${pkg.name}: 一覧にないスキル ${entry.name} が同梱されています。中身を確認し、scripts/lib/skill-sync-manifest.json の skillsToSync か skillsToSkip に足してください。`,
          );
        }
      } else if (entry.isSymbolicLink()) {
        if (!knownSkills.has(entry.name)) {
          fail(
            `${pkg.name}: 一覧にないシンボリックリンク ${entry.name} が ${pkg.packageDir}/skills に含まれています。`,
          );
        }
      }
    }

    for (const skill of pkg.skillsToSync) {
      const bundledDir = join(skillsDir, skill);
      const bundledStat = lstatOrNull(bundledDir);
      if (!bundledStat) {
        fail(
          `${pkg.name}: ${skill} がパッケージに同梱されていません。名前の変更か削除を確認し、写しと scripts/lib/skill-sync-manifest.json を直してください。`,
        );
      }
      if (bundledStat.isSymbolicLink() || !bundledStat.isDirectory()) {
        fail(
          `${pkg.name}: ${pkg.packageDir}/skills/${skill} が通常のディレクトリではありません。`,
        );
      }

      const expectedFiles = collectBundledFiles(
        bundledDir,
        pkg.name,
        `${pkg.packageDir}/skills/${skill}`,
      );

      for (const licenseFile of pkg.licenseFiles) {
        const licensePath = join(pkgDir, licenseFile);
        const licenseStat = lstatOrNull(licensePath);
        if (!licenseStat) {
          fail(
            `${pkg.name}: ライセンスファイル ${pkg.packageDir}/${licenseFile} が見つかりません。`,
          );
        }
        if (licenseStat.isSymbolicLink() || !licenseStat.isFile()) {
          fail(
            `${pkg.name}: ライセンスファイル ${pkg.packageDir}/${licenseFile} が通常ファイルではありません。`,
          );
        }
        if (expectedFiles.has(licenseFile)) {
          fail(
            `${pkg.name}: 同梱スキル ${skill} の ${licenseFile} がパッケージ直下のライセンスファイルと衝突しています。`,
          );
        }
        expectedFiles.set(licenseFile, readFileSync(licensePath));
      }

      const copyRelPath = `.agents/skills/${skill}`;
      const copyDir = join(resolvedRoot, '.agents', 'skills', skill);
      const linkRelPath = `.claude/skills/${skill}`;
      const linkPath = join(resolvedRoot, '.claude', 'skills', skill);
      const expectedLinkTarget = `../../.agents/skills/${skill}`;

      assertNotGitIgnored(resolvedRoot, [
        ...[...expectedFiles.keys()].map((path) => `${copyRelPath}/${path}`),
        linkRelPath,
      ]);

      if (checkOnly) {
        const copyStat = lstatOrNull(copyDir);
        if (!copyStat || copyStat.isSymbolicLink() || !copyStat.isDirectory()) {
          fail(
            `${copyRelPath} が存在しないか、通常のディレクトリではありません。bash .github/scripts/sync-skills.sh を実行してください。`,
          );
        }

        const actual = collectActualTarget(copyDir, copyRelPath);
        const expectedDirs = collectExpectedDirs(expectedFiles);

        for (const relPosixPath of [...expectedFiles.keys()].sort(
          compareCodePoint,
        )) {
          const actualContent = actual.files.get(relPosixPath);
          if (actualContent === undefined) {
            fail(
              `${copyRelPath}/${relPosixPath} が不足しています。bash .github/scripts/sync-skills.sh を実行してください。`,
            );
          }
          const expectedContent = expectedFiles.get(relPosixPath);
          if (!expectedContent || !actualContent.equals(expectedContent)) {
            fail(
              `${copyRelPath}/${relPosixPath} の内容が同梱元と一致しません。bash .github/scripts/sync-skills.sh を実行してください。`,
            );
          }
        }

        for (const relPosixPath of [...actual.files.keys()].sort(
          compareCodePoint,
        )) {
          if (!expectedFiles.has(relPosixPath)) {
            fail(
              `${copyRelPath}/${relPosixPath} は不要なファイルです。bash .github/scripts/sync-skills.sh を実行してください。`,
            );
          }
        }

        for (const relDirPath of [...actual.dirs].sort(compareCodePoint)) {
          if (!expectedDirs.has(relDirPath)) {
            fail(
              `${copyRelPath}/${relDirPath} は不要な空ディレクトリです。bash .github/scripts/sync-skills.sh を実行してください。`,
            );
          }
        }

        const linkStat = lstatOrNull(linkPath);
        if (
          !linkStat?.isSymbolicLink() ||
          readlinkSync(linkPath) !== expectedLinkTarget
        ) {
          fail(
            `${linkRelPath} が ${expectedLinkTarget} へのシンボリックリンクではありません。`,
          );
        }
        continue;
      }

      assertRealDirectoryChain(resolvedRoot, ['.agents', 'skills', skill]);
      mkdirSync(copyDir, { recursive: true });
      cleanStaleEntries(copyDir, expectedFiles);

      for (const relPosixPath of [...expectedFiles.keys()].sort(
        compareCodePoint,
      )) {
        const expectedContent = expectedFiles.get(relPosixPath);
        if (!expectedContent) continue;
        const segments = relPosixPath.split('/');
        const destPath = join(copyDir, ...segments);
        if (segments.length > 1) {
          const parentDir = join(copyDir, ...segments.slice(0, -1));
          mkdirSync(parentDir, { recursive: true });
        }
        const destStat = lstatOrNull(destPath);
        if (destStat?.isFile()) {
          if (!readFileSync(destPath).equals(expectedContent)) {
            writeFileSync(destPath, expectedContent, { mode: 0o644 });
          }
          if ((destStat.mode & 0o777) !== 0o644) {
            chmodSync(destPath, 0o644);
          }
        } else {
          if (destStat) {
            rmSync(destPath, { recursive: true, force: true });
          }
          writeFileSync(destPath, expectedContent, { mode: 0o644 });
          chmodSync(destPath, 0o644);
        }
      }

      mkdirSync(join(resolvedRoot, '.claude', 'skills'), { recursive: true });
      const linkStat = lstatOrNull(linkPath);
      if (!linkStat) {
        symlinkSync(expectedLinkTarget, linkPath);
      }
      const verifiedLinkStat = lstatOrNull(linkPath);
      if (
        !verifiedLinkStat?.isSymbolicLink() ||
        readlinkSync(linkPath) !== expectedLinkTarget
      ) {
        fail(
          `${linkRelPath} が ${expectedLinkTarget} へのシンボリックリンクではありません。`,
        );
      }
    }
  }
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
  try {
    const options = parseSyncSkillsArgs(process.argv.slice(2));
    syncSkills(options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      message.startsWith('sync-skills: ') ? message : `sync-skills: ${message}`,
    );
    process.exit(1);
  }
}
