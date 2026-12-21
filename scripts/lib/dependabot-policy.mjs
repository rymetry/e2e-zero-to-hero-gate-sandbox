import { isSha40 } from './release-shared.mjs';
import {
  isSyncedPackage,
  SYNCED_PACKAGE_NAMES,
} from './skill-sync-manifest.mjs';

/**
 * @typedef {'patch' | 'minor' | 'major'} SemverUpdateType
 *
 * @typedef {{
 *   major: number,
 *   minor: number,
 *   patch: number,
 * }} ParsedSemver
 *
 * @typedef {{
 *   name: string,
 *   prevVersion: string,
 *   nextVersion: string,
 *   updateType: SemverUpdateType,
 *   isManual: boolean,
 *   isSynced: boolean,
 * }} UpdatedNpmPackage
 *
 * @typedef {{
 *   ok: boolean,
 *   code: string,
 *   message: string,
 *   updatedPackages: UpdatedNpmPackage[],
 *   syncedPackages: string[],
 *   hasManualPackage: boolean,
 *   hasMajorUpdate: boolean,
 *   manualDependencyTouched: boolean,
 * }} NpmDetectionResult
 *
 * @typedef {{
 *   path: string,
 *   baseContent: string | null,
 *   headContent: string | null,
 * }} WorkflowFileDiff
 *
 * @typedef {{
 *   path: string,
 *   repo: string,
 *   subpath: string,
 *   prevSha: string,
 *   nextSha: string,
 *   prevTag: string,
 *   nextTag: string,
 *   updateType: SemverUpdateType,
 * }} UpdatedGithubAction
 *
 * @typedef {{
 *   ok: boolean,
 *   code: string,
 *   message: string,
 *   updates: UpdatedGithubAction[],
 *   hasMajorUpdate: boolean,
 * }} GithubActionsDiffResult
 *
 * @typedef {{
 *   state: string,
 *   draft: boolean,
 *   merged?: boolean,
 *   baseRef: string,
 *   headRepoFullName: string,
 *   user: { login: string, type: string } | null,
 *   commitsCount: number,
 *   headSha: string,
 * }} DependabotPrMeta
 *
 * @typedef {{
 *   sha: string,
 *   authorLogin: string,
 *   authorType: string,
 *   committerLogin: string,
 *   verified: boolean,
 *   verificationReason: string,
 * }} DependabotPrCommit
 *
 * @typedef {{
 *   basePackageJson?: unknown,
 *   headPackageJson?: unknown,
 *   baseLockfile?: unknown,
 *   headLockfile?: unknown,
 *   workflowFiles?: WorkflowFileDiff[],
 * }} DependabotEcosystemData
 *
 * @typedef {{
 *   eligible: boolean,
 *   reasonCode: string,
 *   message: string,
 *   ecosystem: 'npm' | 'github-actions' | 'unknown',
 *   updatedPackages: UpdatedNpmPackage[] | UpdatedGithubAction[],
 *   syncedPackages: string[],
 *   requiresManualReview: boolean,
 * }} DependabotPolicyResult
 */

export const DEPENDABOT_LOGIN = 'dependabot[bot]';

export const MANUAL_NPM_EXACT = Object.freeze([
  ...new Set(['e2e', '@mizchi/mutator', ...SYNCED_PACKAGE_NAMES]),
]);

export const MANUAL_NPM_PREFIXES = Object.freeze(['@e2e-dev/']);

export const ALLOWED_GITHUB_ACTION_REPOS = Object.freeze([
  'actions/checkout',
  'actions/setup-node',
  'actions/upload-artifact',
  'actions/download-artifact',
  'pnpm/action-setup',
]);

const NPM_DEPENDENCY_SECTIONS = Object.freeze([
  'dependencies',
  'devDependencies',
]);

const ALLOWED_LOCKFILE_TOP_KEYS = new Set([
  'lockfileVersion',
  'settings',
  'importers',
  'packages',
  'snapshots',
]);

const STRICT_SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ACTION_TAG_PATTERN =
  /^v(0|[1-9]\d*)(?:\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?)?$/;
const INTEGRITY_PATTERN = /^sha(?:256|384|512)-[A-Za-z0-9+/]+=*$/;
const WORKFLOW_FILE_PATTERN = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/;
const ACTION_USES_LINE_PATTERN =
  /^([ \t]*(?:-[ \t]+)?uses:[ \t]+)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(\/[A-Za-z0-9_./-]+)?@([0-9a-f]{40})[ \t]+#[ \t]+(v[^\s#]+)[ \t]*$/;
const BLOCK_SCALAR_START_PATTERN =
  /^([ \t]*)(?![ \t]*#)(?:(-[ \t]+)?.*:[ \t]*|-[ \t]+)(?:[!&][^ \t]+[ \t]+)*[|>](?:[1-9]?[+-]?|[+-][1-9]?)(?:[ \t]+#.*)?[ \t]*$/;

/** @param {unknown} user */
export function isDependabotRestAuthor(user) {
  if (!user || typeof user !== 'object') return false;
  const record = /** @type {Record<string, unknown>} */ (user);
  return record.login === DEPENDABOT_LOGIN && record.type === 'Bot';
}

/**
 * @param {readonly string[]} files
 * @returns {'npm' | 'github-actions' | 'unknown'}
 */
export function classifyDependabotFiles(files) {
  if (!files.length) return 'unknown';
  if (
    files.every((file) => file === 'package.json' || file === 'pnpm-lock.yaml')
  )
    return 'npm';
  if (files.every((file) => WORKFLOW_FILE_PATTERN.test(file)))
    return 'github-actions';
  return 'unknown';
}

/** @param {unknown} value */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.hasOwn(b, key) || !deepEqual(a[key], b[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

/**
 * @param {string} name
 * @param {readonly string[]} [manualOverrides]
 * @returns {boolean}
 */
export function isManualNpmPackage(name, manualOverrides = []) {
  if (typeof name !== 'string' || name.length === 0) return false;
  return (
    MANUAL_NPM_EXACT.includes(name) ||
    MANUAL_NPM_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
    manualOverrides.includes(name)
  );
}

/**
 * pnpm-lock.yaml v9 の peer suffix (`(...)` や `_...`) を除いた直接バージョン文字列を返す。
 * @param {unknown} lockVersion
 * @returns {string}
 */
export function stripPeerSuffix(lockVersion) {
  if (typeof lockVersion !== 'string') return '';
  const match = /^[^(_]+/.exec(lockVersion);
  return match ? match[0] : '';
}

/**
 * 厳密な `M.m.p`（prerelease・build metadata・先頭ゼロなし）を解析する。
 * @param {unknown} version
 * @returns {ParsedSemver | null}
 */
export function parseStrictSemver(version) {
  if (typeof version !== 'string') return null;
  const match = STRICT_SEMVER_PATTERN.exec(version);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

/**
 * GitHub Actions のタグ表記（`vM.m.p` / `vM.m` / `vM`、prerelease 不可）を解析する。
 * @param {unknown} tag
 * @returns {ParsedSemver | null}
 */
export function parseActionTagVersion(tag) {
  if (typeof tag !== 'string') return null;
  const match = ACTION_TAG_PATTERN.exec(tag);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: match[2] === undefined ? 0 : Number(match[2]),
    patch: match[3] === undefined ? 0 : Number(match[3]),
  };
}

/**
 * 0.x の minor 更新も `minor` として扱い、ダウングレードおよび同一版は null を返す。
 * @param {ParsedSemver} prev
 * @param {ParsedSemver} next
 * @returns {SemverUpdateType | null}
 */
function classifySemverUpgrade(prev, next) {
  if (next.major < prev.major) return null;
  if (next.major > prev.major) return 'major';
  if (next.minor < prev.minor) return null;
  if (next.minor > prev.minor) return 'minor';
  if (next.patch > prev.patch) return 'patch';
  return null;
}

/**
 * @param {string} code
 * @param {string} message
 * @returns {NpmDetectionResult}
 */
function failedNpm(code, message) {
  return {
    ok: false,
    code,
    message,
    updatedPackages: [],
    syncedPackages: [],
    hasManualPackage: false,
    hasMajorUpdate: false,
    manualDependencyTouched: false,
  };
}

/**
 * @param {unknown} basePackageJson
 * @param {unknown} headPackageJson
 */
function validatePackageJsonDiff(basePackageJson, headPackageJson) {
  if (!isPlainObject(basePackageJson) || !isPlainObject(headPackageJson)) {
    return failedNpm('INVALID_PACKAGE_JSON', 'package.json の形式が不正です');
  }

  const allTopKeys = new Set([
    ...Object.keys(basePackageJson),
    ...Object.keys(headPackageJson),
  ]);
  for (const key of allTopKeys) {
    if (key === 'dependencies' || key === 'devDependencies') continue;
    if (
      !Object.hasOwn(basePackageJson, key) ||
      !Object.hasOwn(headPackageJson, key) ||
      !deepEqual(basePackageJson[key], headPackageJson[key])
    ) {
      return failedNpm(
        'UNALLOWED_PACKAGE_JSON_CHANGE',
        `package.json の ${key} に許可されない変更があります`,
      );
    }
  }

  for (const section of NPM_DEPENDENCY_SECTIONS) {
    const hasBase = Object.hasOwn(basePackageJson, section);
    const hasHead = Object.hasOwn(headPackageJson, section);
    if (!hasBase && !hasHead) continue;
    if (!hasBase || !hasHead) {
      return failedNpm(
        'DEPENDENCY_SET_CHANGED',
        `package.json の ${section} セクションが追加または削除されています`,
      );
    }
    const baseDeps = basePackageJson[section];
    const headDeps = headPackageJson[section];
    if (!isPlainObject(baseDeps) || !isPlainObject(headDeps)) {
      return failedNpm(
        'INVALID_PACKAGE_JSON',
        `package.json の ${section} がオブジェクトではありません`,
      );
    }
    const baseNames = Object.keys(baseDeps);
    const headNames = Object.keys(headDeps);
    if (
      baseNames.length !== headNames.length ||
      baseNames.some((name) => !Object.hasOwn(headDeps, name))
    ) {
      return failedNpm(
        'DEPENDENCY_SET_CHANGED',
        `package.json の ${section} でパッケージが追加または削除されています`,
      );
    }
    for (const name of baseNames) {
      if (
        typeof baseDeps[name] !== 'string' ||
        baseDeps[name].length === 0 ||
        typeof headDeps[name] !== 'string' ||
        headDeps[name].length === 0
      ) {
        return failedNpm(
          'INVALID_PACKAGE_JSON',
          `package.json の ${section}.${name} の指定が不正です`,
        );
      }
    }
  }

  return null;
}

/** @param {unknown} lockfile */
function validateLockfileStructure(lockfile) {
  if (!isPlainObject(lockfile)) {
    return failedNpm('INVALID_LOCKFILE', 'pnpm-lock.yaml の形式が不正です');
  }
  if (lockfile.lockfileVersion !== '9.0') {
    return failedNpm(
      'UNSUPPORTED_LOCKFILE_VERSION',
      `未対応の lockfileVersion です: ${String(lockfile.lockfileVersion)}`,
    );
  }
  for (const key of Object.keys(lockfile)) {
    if (!ALLOWED_LOCKFILE_TOP_KEYS.has(key)) {
      return failedNpm(
        'UNALLOWED_LOCKFILE_TOP_KEYS',
        `pnpm-lock.yaml に許可されないトップレベルキーがあります: ${key}`,
      );
    }
  }
  if (!isPlainObject(lockfile.importers)) {
    return failedNpm(
      'LOCKFILE_IMPORTER_MISMATCH',
      'pnpm-lock.yaml の importers が不正です',
    );
  }
  const importerKeys = Object.keys(lockfile.importers);
  if (
    importerKeys.length !== 1 ||
    importerKeys[0] !== '.' ||
    !isPlainObject(lockfile.importers['.'])
  ) {
    return failedNpm(
      'LOCKFILE_IMPORTER_MISMATCH',
      'pnpm-lock.yaml の importers はルート "." のみ許可されます',
    );
  }
  if (!isPlainObject(lockfile.packages)) {
    return failedNpm(
      'INVALID_LOCKFILE',
      'pnpm-lock.yaml の packages がオブジェクトではありません',
    );
  }
  return null;
}

/**
 * @param {Record<string, unknown>} importer
 * @param {Record<string, unknown>} packageJson
 */
function validateImporterMatchesPackageJson(importer, packageJson) {
  for (const key of Object.keys(importer)) {
    if (!NPM_DEPENDENCY_SECTIONS.includes(key)) {
      return failedNpm(
        'LOCKFILE_IMPORTER_MISMATCH',
        `pnpm-lock.yaml の importers["."] に許可されないセクションがあります: ${key}`,
      );
    }
  }
  for (const section of NPM_DEPENDENCY_SECTIONS) {
    const pkgSection = isPlainObject(packageJson[section])
      ? /** @type {Record<string, string>} */ (packageJson[section])
      : {};
    const impSection = importer[section];
    const pkgNames = Object.keys(pkgSection);
    if (pkgNames.length === 0) {
      if (
        impSection !== undefined &&
        (!isPlainObject(impSection) || Object.keys(impSection).length > 0)
      ) {
        return failedNpm(
          'LOCKFILE_IMPORTER_MISMATCH',
          `pnpm-lock.yaml の ${section} が package.json と一致しません`,
        );
      }
      continue;
    }
    if (!isPlainObject(impSection)) {
      return failedNpm(
        'LOCKFILE_IMPORTER_MISMATCH',
        `pnpm-lock.yaml の ${section} が不足しています`,
      );
    }
    const impNames = Object.keys(impSection);
    if (
      impNames.length !== pkgNames.length ||
      pkgNames.some((name) => !Object.hasOwn(impSection, name))
    ) {
      return failedNpm(
        'LOCKFILE_IMPORTER_MISMATCH',
        `pnpm-lock.yaml の ${section} のパッケージ一覧が package.json と一致しません`,
      );
    }
    for (const name of pkgNames) {
      const entry = impSection[name];
      if (
        !isPlainObject(entry) ||
        entry.specifier !== pkgSection[name] ||
        typeof entry.version !== 'string' ||
        entry.version.length === 0
      ) {
        return failedNpm(
          'LOCKFILE_IMPORTER_MISMATCH',
          `pnpm-lock.yaml の ${section}.${name} が package.json と一致しません`,
        );
      }
    }
  }
  return null;
}

/** @param {Record<string, unknown>} packages */
function hasSafePackageResolutions(packages) {
  for (const entry of Object.values(packages)) {
    if (!isPlainObject(entry) || !isPlainObject(entry.resolution)) return false;
    const resolutionKeys = Object.keys(entry.resolution);
    if (resolutionKeys.length !== 1 || resolutionKeys[0] !== 'integrity') {
      return false;
    }
    const integrity = entry.resolution.integrity;
    if (typeof integrity !== 'string' || !INTEGRITY_PATTERN.test(integrity)) {
      return false;
    }
  }
  return true;
}

/** @param {string} pkgKey */
function extractPackageNameFromLockKey(pkgKey) {
  const searchFrom = pkgKey.startsWith('@') ? 1 : 0;
  const atIndex = pkgKey.indexOf('@', searchFrom);
  return atIndex > searchFrom ? pkgKey.slice(0, atIndex) : '';
}

/**
 * @param {Record<string, unknown>} packages
 * @param {readonly string[]} manualOverrides
 */
function collectManualPackageIntegrityMap(packages, manualOverrides) {
  /** @type {Map<string, string>} */
  const map = new Map();
  for (const [pkgKey, entry] of Object.entries(packages)) {
    const pkgName = extractPackageNameFromLockKey(pkgKey);
    if (!isManualNpmPackage(pkgName, manualOverrides)) continue;
    const integrity =
      isPlainObject(entry) &&
      isPlainObject(entry.resolution) &&
      typeof entry.resolution.integrity === 'string'
        ? entry.resolution.integrity
        : '';
    map.set(pkgKey, integrity);
  }
  return map;
}

/**
 * @param {Record<string, unknown>} basePackages
 * @param {Record<string, unknown>} headPackages
 * @param {readonly string[]} manualOverrides
 */
function hasManualPackageLockChanges(
  basePackages,
  headPackages,
  manualOverrides,
) {
  const baseManual = collectManualPackageIntegrityMap(
    basePackages,
    manualOverrides,
  );
  const headManual = collectManualPackageIntegrityMap(
    headPackages,
    manualOverrides,
  );
  if (baseManual.size !== headManual.size) return true;
  for (const [pkgKey, integrity] of baseManual) {
    if (headManual.get(pkgKey) !== integrity) return true;
  }
  return false;
}

/**
 * @param {{
 *   basePackageJson: unknown,
 *   headPackageJson: unknown,
 *   baseLockfile: unknown,
 *   headLockfile: unknown,
 *   manualOverrides?: readonly string[],
 * }} input
 * @returns {NpmDetectionResult}
 */
export function detectUpdatedNpmPackages({
  basePackageJson,
  headPackageJson,
  baseLockfile,
  headLockfile,
  manualOverrides = [],
}) {
  const pkgError = validatePackageJsonDiff(basePackageJson, headPackageJson);
  if (pkgError) return pkgError;

  const baseLockError = validateLockfileStructure(baseLockfile);
  if (baseLockError) return baseLockError;
  const headLockError = validateLockfileStructure(headLockfile);
  if (headLockError) return headLockError;

  const basePkg = /** @type {Record<string, unknown>} */ (basePackageJson);
  const headPkg = /** @type {Record<string, unknown>} */ (headPackageJson);
  const baseLock = /** @type {Record<string, unknown>} */ (baseLockfile);
  const headLock = /** @type {Record<string, unknown>} */ (headLockfile);

  if (!deepEqual(baseLock.settings, headLock.settings)) {
    return failedNpm(
      'LOCKFILE_SETTINGS_CHANGED',
      'pnpm-lock.yaml の settings が変更されています',
    );
  }

  const headPackages = /** @type {Record<string, unknown>} */ (
    headLock.packages
  );
  if (!hasSafePackageResolutions(headPackages)) {
    return failedNpm(
      'UNSAFE_LOCKFILE_RESOLUTION',
      'pnpm-lock.yaml の packages に registry integrity 以外の resolution が含まれています',
    );
  }

  const baseImporter = /** @type {Record<string, unknown>} */ (
    /** @type {Record<string, unknown>} */ (baseLock.importers)['.']
  );
  const headImporter = /** @type {Record<string, unknown>} */ (
    /** @type {Record<string, unknown>} */ (headLock.importers)['.']
  );

  const baseImporterError = validateImporterMatchesPackageJson(
    baseImporter,
    basePkg,
  );
  if (baseImporterError) return baseImporterError;
  const headImporterError = validateImporterMatchesPackageJson(
    headImporter,
    headPkg,
  );
  if (headImporterError) return headImporterError;

  /** @type {UpdatedNpmPackage[]} */
  const updatedPackages = [];

  for (const section of NPM_DEPENDENCY_SECTIONS) {
    const baseSection = baseImporter[section];
    const headSection = headImporter[section];
    if (!isPlainObject(baseSection) || !isPlainObject(headSection)) continue;

    for (const name of Object.keys(baseSection)) {
      const baseEntry = /** @type {{ specifier: string, version: string }} */ (
        baseSection[name]
      );
      const headEntry = /** @type {{ specifier: string, version: string }} */ (
        headSection[name]
      );
      const prevVersion = stripPeerSuffix(baseEntry.version);
      const nextVersion = stripPeerSuffix(headEntry.version);

      if (
        baseEntry.specifier === headEntry.specifier &&
        prevVersion === nextVersion
      ) {
        continue;
      }

      const prevParsed = parseStrictSemver(prevVersion);
      const nextParsed = parseStrictSemver(nextVersion);
      const updateType =
        prevParsed && nextParsed
          ? classifySemverUpgrade(prevParsed, nextParsed)
          : null;
      if (!updateType) {
        return failedNpm(
          'INVALID_SEMVER_PROGRESSION',
          `${name}: 許可されないバージョン遷移です (${prevVersion} -> ${nextVersion})`,
        );
      }

      if (!Object.hasOwn(headPackages, `${name}@${nextVersion}`)) {
        return failedNpm(
          'LOCKFILE_PACKAGE_ENTRY_MISSING',
          `${name}@${nextVersion} が pnpm-lock.yaml の packages に見つかりません`,
        );
      }

      updatedPackages.push({
        name,
        prevVersion,
        nextVersion,
        updateType,
        isManual: isManualNpmPackage(name, manualOverrides),
        isSynced: isSyncedPackage(name),
      });
    }
  }

  updatedPackages.sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );

  const basePackages = /** @type {Record<string, unknown>} */ (
    baseLock.packages
  );
  const manualDependencyTouched = hasManualPackageLockChanges(
    basePackages,
    headPackages,
    manualOverrides,
  );
  const syncedPackages = updatedPackages
    .filter((pkg) => pkg.isSynced)
    .map((pkg) => pkg.name);
  const hasManualPackage =
    manualDependencyTouched || updatedPackages.some((pkg) => pkg.isManual);
  const hasMajorUpdate = updatedPackages.some(
    (pkg) => pkg.updateType === 'major',
  );

  return {
    ok: true,
    code: 'OK',
    message: 'npm 更新の解析が完了しました',
    updatedPackages,
    syncedPackages,
    hasManualPackage,
    hasMajorUpdate,
    manualDependencyTouched,
  };
}

/**
 * @param {string} code
 * @param {string} message
 * @param {UpdatedGithubAction[]} [updates]
 * @param {boolean} [hasMajorUpdate]
 * @returns {GithubActionsDiffResult}
 */
function failedActions(code, message, updates = [], hasMajorUpdate = false) {
  return {
    ok: false,
    code,
    message,
    updates,
    hasMajorUpdate,
  };
}

/**
 * 変更されたワークフロー行から、タグ SHA 照会対象の許可済み Action (`repo@nextTag`) を抽出する。
 * @param {readonly WorkflowFileDiff[]} files
 * @returns {Array<{ repo: string, tag: string }>}
 */
export function collectUpdatedActionTagRefs(files) {
  if (!Array.isArray(files)) return [];
  /** @type {Map<string, { repo: string, tag: string }>} */
  const refs = new Map();
  for (const file of files) {
    if (
      !isPlainObject(file) ||
      typeof file.path !== 'string' ||
      !WORKFLOW_FILE_PATTERN.test(file.path) ||
      typeof file.baseContent !== 'string' ||
      typeof file.headContent !== 'string'
    ) {
      continue;
    }
    const baseLines = file.baseContent.split('\n');
    const headLines = file.headContent.split('\n');
    if (baseLines.length !== headLines.length) continue;
    for (let i = 0; i < baseLines.length; i += 1) {
      if (baseLines[i] === headLines[i]) continue;
      const baseMatch = ACTION_USES_LINE_PATTERN.exec(baseLines[i]);
      const headMatch = ACTION_USES_LINE_PATTERN.exec(headLines[i]);
      if (!baseMatch || !headMatch) continue;
      if (baseMatch[2] !== headMatch[2]) continue;
      const repo = headMatch[2];
      const tag = headMatch[5];
      if (
        !ALLOWED_GITHUB_ACTION_REPOS.includes(repo) ||
        !parseActionTagVersion(tag)
      ) {
        continue;
      }
      refs.set(`${repo}@${tag}`, { repo, tag });
    }
  }
  return [...refs.values()];
}

/**
 * @param {{
 *   files: readonly WorkflowFileDiff[],
 *   resolvedTagShas: Record<string, string> | null | undefined,
 * }} input
 * @returns {GithubActionsDiffResult}
 */
export function evaluateGithubActionsDiff({ files, resolvedTagShas }) {
  if (!Array.isArray(files) || files.length === 0) {
    return failedActions(
      'NO_ACTION_UPDATES',
      'ワークフロー差分が指定されていません',
    );
  }
  const tagShas = isPlainObject(resolvedTagShas) ? resolvedTagShas : {};

  /** @type {UpdatedGithubAction[]} */
  const updates = [];

  for (const file of files) {
    if (
      !isPlainObject(file) ||
      typeof file.path !== 'string' ||
      !WORKFLOW_FILE_PATTERN.test(file.path)
    ) {
      return failedActions(
        'INVALID_WORKFLOW_PATH',
        '対象外のワークフローファイルパスが含まれています',
      );
    }
    if (
      typeof file.baseContent !== 'string' ||
      typeof file.headContent !== 'string'
    ) {
      return failedActions(
        'WORKFLOW_CONTENT_MISSING',
        `${file.path} の base または head の内容を取得できませんでした`,
      );
    }

    const baseLines = file.baseContent.split('\n');
    const headLines = file.headContent.split('\n');
    if (baseLines.length !== headLines.length) {
      return failedActions(
        'WORKFLOW_LINE_COUNT_CHANGED',
        `${file.path} で行の追加または削除が発生しています`,
      );
    }

    let fileUpdates = 0;
    /** @type {number | null} */
    let blockScalarIndent = null;

    for (let i = 0; i < baseLines.length; i += 1) {
      const baseLine = baseLines[i];
      const headLine = headLines[i];
      const trimmedBase = baseLine.trim();
      const baseIndent = baseLine.length - baseLine.trimStart().length;

      if (
        blockScalarIndent !== null &&
        trimmedBase.length > 0 &&
        baseIndent <= blockScalarIndent
      ) {
        blockScalarIndent = null;
      }
      const inBlockScalar = blockScalarIndent !== null;

      if (baseLine !== headLine) {
        if (inBlockScalar) {
          return failedActions(
            'UNALLOWED_WORKFLOW_EDIT',
            `${file.path}:${i + 1} のブロックスカラー内に変更があります`,
          );
        }

        const baseMatch = ACTION_USES_LINE_PATTERN.exec(baseLine);
        const headMatch = ACTION_USES_LINE_PATTERN.exec(headLine);
        if (!baseMatch || !headMatch) {
          return failedActions(
            'UNALLOWED_WORKFLOW_EDIT',
            `${file.path}:${i + 1} に uses 行以外の変更があります`,
          );
        }

        const basePrefix = baseMatch[1];
        const headPrefix = headMatch[1];
        const baseRepo = baseMatch[2];
        const headRepo = headMatch[2];
        const baseSubpath = baseMatch[3] ?? '';
        const headSubpath = headMatch[3] ?? '';
        const prevSha = baseMatch[4];
        const nextSha = headMatch[4];
        const prevTag = baseMatch[5];
        const nextTag = headMatch[5];

        if (
          basePrefix !== headPrefix ||
          baseRepo !== headRepo ||
          baseSubpath !== headSubpath
        ) {
          return failedActions(
            'UNALLOWED_WORKFLOW_EDIT',
            `${file.path}:${i + 1} で Action リポジトリまたは接頭辞が変更されています`,
          );
        }

        if (!ALLOWED_GITHUB_ACTION_REPOS.includes(headRepo)) {
          return failedActions(
            'UNALLOWED_GITHUB_ACTION_REPO',
            `許可対象外の Action リポジトリです: ${headRepo}`,
          );
        }

        if (prevSha === nextSha) {
          return failedActions(
            'INVALID_ACTION_SHA_CHANGE',
            `${file.path}:${i + 1} の Action コミット SHA が更新されていません`,
          );
        }

        const prevParsed = parseActionTagVersion(prevTag);
        const nextParsed = parseActionTagVersion(nextTag);
        const updateType =
          prevParsed && nextParsed
            ? classifySemverUpgrade(prevParsed, nextParsed)
            : null;
        if (!updateType) {
          return failedActions(
            'INVALID_ACTION_TAG_PROGRESSION',
            `${headRepo}: 許可されないタグ遷移です (${prevTag} -> ${nextTag})`,
          );
        }

        const tagKey = `${headRepo}@${nextTag}`;
        if (tagShas[tagKey] !== nextSha) {
          return failedActions(
            'ACTION_TAG_SHA_MISMATCH',
            `${tagKey} のタグ実体 SHA がワークフロー記載の SHA と一致しません`,
          );
        }

        updates.push({
          path: file.path,
          repo: headRepo,
          subpath: headSubpath,
          prevSha,
          nextSha,
          prevTag,
          nextTag,
          updateType,
        });
        fileUpdates += 1;
      }

      if (!inBlockScalar) {
        const scalarMatch = BLOCK_SCALAR_START_PATTERN.exec(baseLine);
        if (scalarMatch) {
          blockScalarIndent =
            scalarMatch[1].length + (scalarMatch[2]?.length ?? 0);
        }
      }
    }

    if (fileUpdates === 0) {
      return failedActions(
        'NO_ACTION_UPDATES',
        `${file.path} に uses 行の更新がありません`,
      );
    }
  }

  const hasMajorUpdate = updates.some((entry) => entry.updateType === 'major');
  if (hasMajorUpdate) {
    return failedActions(
      'MAJOR_ACTION_UPDATE',
      'GitHub Actions のメジャー更新は手動レビューが必要です',
      updates,
      true,
    );
  }

  return {
    ok: true,
    code: 'OK',
    message: 'GitHub Actions 更新の検証が完了しました',
    updates,
    hasMajorUpdate: false,
  };
}

/**
 * @param {string} reasonCode
 * @param {string} message
 * @param {{
 *   ecosystem?: 'npm' | 'github-actions' | 'unknown',
 *   updatedPackages?: UpdatedNpmPackage[] | UpdatedGithubAction[],
 *   syncedPackages?: string[],
 * }} [extras]
 * @returns {DependabotPolicyResult}
 */
function ineligible(reasonCode, message, extras = {}) {
  return {
    eligible: false,
    reasonCode,
    message,
    ecosystem: extras.ecosystem ?? 'unknown',
    updatedPackages: extras.updatedPackages ?? [],
    syncedPackages: extras.syncedPackages ?? [],
    requiresManualReview: true,
  };
}

/**
 * @param {{
 *   pr: DependabotPrMeta | null | undefined,
 *   commits: readonly DependabotPrCommit[] | null | undefined,
 *   changedFiles: readonly string[] | null | undefined,
 *   diffTruncated?: boolean,
 *   repoFullName: string,
 *   ecosystemData?: DependabotEcosystemData | null,
 *   resolvedTagShas?: Record<string, string> | null,
 *   paused?: boolean,
 *   manualOverrides?: readonly string[],
 *   allowMerged?: boolean,
 * }} input
 * @returns {DependabotPolicyResult}
 */
export function evaluateDependabotPolicy({
  pr,
  commits,
  changedFiles,
  diffTruncated = false,
  repoFullName,
  ecosystemData = null,
  resolvedTagShas = null,
  paused = false,
  manualOverrides = [],
  allowMerged = false,
}) {
  if (paused === true) {
    return ineligible(
      'DEPENDABOT_AUTO_MERGE_PAUSED',
      'Dependabot 自動マージは一時停止中です',
    );
  }

  if (!isPlainObject(pr)) {
    return ineligible('INVALID_PR_META', 'PR メタデータが不正です');
  }
  if (allowMerged === true) {
    if (pr.state !== 'closed' || pr.merged !== true) {
      return ineligible(
        'PR_NOT_MERGED',
        `PR はマージ済みではありません (state=${String(pr.state)}, merged=${String(pr.merged)})`,
      );
    }
  } else if (pr.state !== 'open') {
    return ineligible('PR_NOT_OPEN', `PR は open ではありません (${pr.state})`);
  }
  if (pr.draft !== false) {
    return ineligible('PR_IS_DRAFT', 'Draft PR は自動マージ対象外です');
  }
  if (pr.baseRef !== 'main') {
    return ineligible(
      'PR_BASE_NOT_MAIN',
      `ベースブランチが main ではありません (${pr.baseRef})`,
    );
  }
  if (
    typeof repoFullName !== 'string' ||
    repoFullName.length === 0 ||
    pr.headRepoFullName !== repoFullName
  ) {
    return ineligible(
      'PR_FROM_FORK',
      '同一リポジトリ以外のヘッドからの PR は自動マージ対象外です',
    );
  }
  if (!isDependabotRestAuthor(pr.user)) {
    return ineligible(
      'PR_AUTHOR_NOT_DEPENDABOT',
      'PR 作成者が dependabot[bot] ではありません',
    );
  }

  if (
    !Array.isArray(commits) ||
    !Number.isInteger(pr.commitsCount) ||
    pr.commitsCount < 1 ||
    pr.commitsCount > 250 ||
    commits.length !== pr.commitsCount
  ) {
    return ineligible(
      'COMMIT_COUNT_MISMATCH',
      'PR コミット一覧の件数が一致しないか上限を超えています',
    );
  }

  for (const commit of commits) {
    if (
      !isPlainObject(commit) ||
      commit.authorLogin !== DEPENDABOT_LOGIN ||
      commit.authorType !== 'Bot' ||
      commit.committerLogin !== 'web-flow' ||
      commit.verified !== true ||
      commit.verificationReason !== 'valid'
    ) {
      return ineligible(
        'UNVERIFIED_OR_FOREIGN_COMMIT',
        'Dependabot の署名検証済みコミット以外が含まれています。スキル同期などの追加コミットを確認し、手動で判断してください',
      );
    }
  }

  const commitShas = new Set(commits.map((commit) => commit.sha));
  if (
    commitShas.size !== commits.length ||
    !commitShas.has(pr.headSha) ||
    !commits.every((commit) => isSha40(commit.sha))
  ) {
    return ineligible(
      'COMMIT_LIST_MISMATCH',
      'PR のコミット SHA に欠落・重複があるか、対象 head を確認できません',
    );
  }

  if (diffTruncated === true) {
    return ineligible(
      'DIFF_TRUNCATED',
      '変更ファイル一覧の完全性を確認できないため自動マージを中止します',
    );
  }

  if (
    !Array.isArray(changedFiles) ||
    changedFiles.length === 0 ||
    !changedFiles.every((file) => typeof file === 'string' && file.length > 0)
  ) {
    return ineligible('NO_CHANGED_FILES', '変更ファイルがありません');
  }

  if (
    changedFiles.some(
      (file) =>
        file === '.github/wrangler' || file.startsWith('.github/wrangler/'),
    )
  ) {
    return ineligible(
      'DEPLOY_WRANGLER_DIR_CHANGED',
      '配信用 Wrangler (.github/wrangler/) の更新は手動確認対象です',
      { ecosystem: 'npm' },
    );
  }

  const ecosystem = classifyDependabotFiles(changedFiles);
  if (ecosystem === 'npm') {
    if (!isPlainObject(ecosystemData)) {
      return ineligible(
        'MISSING_ECOSYSTEM_DATA',
        'npm 判定に必要なマニフェストまたはロックファイルがありません',
        { ecosystem: 'npm' },
      );
    }
    const npm = detectUpdatedNpmPackages({ ...ecosystemData, manualOverrides });
    const details = {
      ecosystem,
      updatedPackages: npm.updatedPackages,
      syncedPackages: npm.syncedPackages,
    };
    if (!npm.ok) return ineligible(npm.code, npm.message, details);
    if (npm.hasManualPackage) {
      return ineligible(
        'MANUAL_REVIEW_PACKAGE',
        '手動レビュー対象パッケージが含まれるため自動マージ対象外です',
        details,
      );
    }
    if (npm.updatedPackages.length === 0) {
      return ineligible(
        'NO_DIRECT_NPM_UPDATES',
        '直接依存パッケージの更新が検出されませんでした',
        { ecosystem: 'npm' },
      );
    }
    if (npm.hasMajorUpdate) {
      return ineligible(
        'MAJOR_NPM_UPDATE',
        'npm のメジャー更新は手動レビューが必要です',
        details,
      );
    }
    return {
      eligible: true,
      reasonCode: 'ELIGIBLE_NPM',
      message: '許可された npm 非メジャー更新のため自動マージ対象です',
      ...details,
      requiresManualReview: false,
    };
  }

  if (ecosystem === 'github-actions') {
    if (
      !isPlainObject(ecosystemData) ||
      !Array.isArray(ecosystemData.workflowFiles)
    ) {
      return ineligible(
        'MISSING_ECOSYSTEM_DATA',
        'ワークフロー差分データが不足しています',
        { ecosystem: 'github-actions' },
      );
    }
    const providedPaths = new Set(
      ecosystemData.workflowFiles.map((entry) => entry?.path),
    );
    const uniqueChanged = new Set(changedFiles);
    if (
      ecosystemData.workflowFiles.length !== uniqueChanged.size ||
      [...uniqueChanged].some((path) => !providedPaths.has(path))
    ) {
      return ineligible(
        'WORKFLOW_DIFF_INCOMPLETE',
        '変更されたワークフローファイルと取得済みの差分が一致しません',
        { ecosystem: 'github-actions' },
      );
    }
    const actions = evaluateGithubActionsDiff({
      files: ecosystemData.workflowFiles,
      resolvedTagShas,
    });
    if (!actions.ok) {
      return ineligible(actions.code, actions.message, {
        ecosystem: 'github-actions',
        updatedPackages: actions.updates,
      });
    }
    return {
      eligible: true,
      reasonCode: 'ELIGIBLE_GITHUB_ACTIONS',
      message:
        '許可された GitHub Actions 非メジャー更新のため自動マージ対象です',
      ecosystem: 'github-actions',
      updatedPackages: actions.updates,
      syncedPackages: [],
      requiresManualReview: false,
    };
  }

  return ineligible(
    'UNSUPPORTED_CHANGED_FILES',
    '自動マージ対象外のファイルが含まれています',
  );
}
