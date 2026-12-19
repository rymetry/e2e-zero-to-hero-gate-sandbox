import rawManifest from './skill-sync-manifest.json' with { type: 'json' };

/**
 * @typedef {{
 *   name: string,
 *   packageDir: string,
 *   skillsToSync: readonly string[],
 *   skillsToSkip: readonly string[],
 *   licenseFiles: readonly string[],
 * }} SkillSyncPackageEntry
 *
 * @typedef {{
 *   version: number,
 *   localSkills: readonly string[],
 *   packages: readonly SkillSyncPackageEntry[],
 * }} SkillSyncManifest
 */

const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const SAFE_LICENSE_FILE_PATTERN = /^[A-Za-z0-9._-]+$/;

/** @param {unknown} value */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** @param {unknown} value */
function isStringArray(value) {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

/**
 * @param {unknown} candidate
 * @returns {SkillSyncManifest}
 */
export function validateSkillSyncManifest(candidate) {
  if (
    typeof candidate !== 'object' ||
    candidate === null ||
    Array.isArray(candidate)
  ) {
    throw new Error('skill-sync-manifest はオブジェクトで定義してください');
  }
  const obj = /** @type {Record<string, unknown>} */ (candidate);
  if (obj.version !== 1) {
    throw new Error(
      `skill-sync-manifest の version が未対応です: ${String(obj.version)}`,
    );
  }
  if (!isStringArray(obj.localSkills)) {
    throw new Error('skill-sync-manifest.localSkills は文字列配列が必要です');
  }
  if (!Array.isArray(obj.packages) || obj.packages.length === 0) {
    throw new Error('skill-sync-manifest.packages は 1 件以上必要です');
  }

  /** @type {Set<string>} */
  const localSkills = new Set(obj.localSkills);
  /** @type {Set<string>} */
  const seenPackages = new Set();
  /** @type {Set<string>} */
  const seenSyncedSkills = new Set();

  /** @type {SkillSyncPackageEntry[]} */
  const packages = [];

  for (const rawPkg of obj.packages) {
    if (
      typeof rawPkg !== 'object' ||
      rawPkg === null ||
      Array.isArray(rawPkg)
    ) {
      throw new Error('packages の要素はオブジェクトで指定してください');
    }
    const pkg = /** @type {Record<string, unknown>} */ (rawPkg);
    if (!isNonEmptyString(pkg.name) || !isNonEmptyString(pkg.packageDir)) {
      throw new Error('各パッケージに name と packageDir が必要です');
    }
    if (seenPackages.has(pkg.name)) {
      throw new Error(`パッケージ定義が重複しています: ${pkg.name}`);
    }
    seenPackages.add(pkg.name);

    if (
      !isStringArray(pkg.skillsToSync) ||
      pkg.skillsToSync.length === 0 ||
      !isStringArray(pkg.skillsToSkip) ||
      !isStringArray(pkg.licenseFiles) ||
      pkg.licenseFiles.length === 0
    ) {
      throw new Error(
        `${pkg.name}: skillsToSync / skillsToSkip / licenseFiles の形式が不正です`,
      );
    }

    /** @type {Set<string>} */
    const seenSkip = new Set();
    for (const skip of pkg.skillsToSkip) {
      if (!SKILL_NAME_PATTERN.test(skip)) {
        throw new Error(`${pkg.name}: 不正なスキップスキル名です: ${skip}`);
      }
      seenSkip.add(skip);
    }

    for (const skill of pkg.skillsToSync) {
      if (!SKILL_NAME_PATTERN.test(skill)) {
        throw new Error(`${pkg.name}: 不正なスキル名です: ${skill}`);
      }
      if (localSkills.has(skill)) {
        throw new Error(
          `${pkg.name}: 同期スキル ${skill} がリポジトリ固有スキルと衝突しています`,
        );
      }
      if (seenSkip.has(skill)) {
        throw new Error(
          `${pkg.name}: スキル ${skill} が skillsToSync と skillsToSkip の両方に含まれています`,
        );
      }
      if (seenSyncedSkills.has(skill)) {
        throw new Error(
          `同期スキル名が複数パッケージで重複しています: ${skill}`,
        );
      }
      seenSyncedSkills.add(skill);
    }

    for (const licenseFile of pkg.licenseFiles) {
      if (
        !SAFE_LICENSE_FILE_PATTERN.test(licenseFile) ||
        licenseFile === '.' ||
        licenseFile === '..'
      ) {
        throw new Error(
          `${pkg.name}: 不正なライセンスファイル名です: ${licenseFile}`,
        );
      }
    }

    packages.push(
      Object.freeze({
        name: pkg.name,
        packageDir: pkg.packageDir,
        skillsToSync: Object.freeze([...pkg.skillsToSync]),
        skillsToSkip: Object.freeze([...pkg.skillsToSkip]),
        licenseFiles: Object.freeze([...pkg.licenseFiles]),
      }),
    );
  }

  return Object.freeze({
    version: 1,
    localSkills: Object.freeze([...obj.localSkills]),
    packages: Object.freeze(packages),
  });
}

export const SKILL_SYNC_MANIFEST = validateSkillSyncManifest(rawManifest);

export const SYNCED_PACKAGE_NAMES = Object.freeze(
  SKILL_SYNC_MANIFEST.packages.map((pkg) => pkg.name),
);

/**
 * @param {readonly string[] | null} [packageNames]
 * @returns {readonly string[]}
 */
export function allowedSkillsForPackages(packageNames) {
  if (!packageNames) {
    return Object.freeze(
      SKILL_SYNC_MANIFEST.packages.flatMap((pkg) => pkg.skillsToSync),
    );
  }
  const requested = new Set(packageNames);
  /** @type {string[]} */
  const skills = [];
  for (const pkg of SKILL_SYNC_MANIFEST.packages) {
    if (requested.has(pkg.name)) {
      skills.push(...pkg.skillsToSync);
    }
  }
  return Object.freeze(skills);
}

/**
 * @param {readonly string[] | null} [packageNames]
 * @returns {Readonly<Record<string, string>>}
 */
export function allowedSymlinksForPackages(packageNames) {
  const skills = allowedSkillsForPackages(packageNames);
  /** @type {Record<string, string>} */
  const symlinks = {};
  for (const skill of skills) {
    symlinks[`.claude/skills/${skill}`] = `../../.agents/skills/${skill}`;
  }
  return Object.freeze(symlinks);
}

/**
 * @param {string} packageName
 * @returns {boolean}
 */
export function isSyncedPackage(packageName) {
  return SYNCED_PACKAGE_NAMES.includes(packageName);
}
