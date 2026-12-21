import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  allowedSkillsForPackages,
  allowedSymlinksForPackages,
  isSyncedPackage,
  SKILL_SYNC_MANIFEST,
  SYNCED_PACKAGE_NAMES,
  validateSkillSyncManifest,
} from './skill-sync-manifest.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MANIFEST_JSON_PATH = resolve(HERE, 'skill-sync-manifest.json');

function makeValidManifest(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    localSkills: ['local-only', 'repo-guide'],
    packages: [
      {
        name: '@scope/alpha',
        packageDir: 'node_modules/@scope/alpha',
        skillsToSync: ['alpha-core', 'alpha-loop'],
        skillsToSkip: ['alpha-internal'],
        licenseFiles: ['LICENSE'],
      },
      {
        name: 'beta',
        packageDir: 'node_modules/beta',
        skillsToSync: ['beta'],
        skillsToSkip: [],
        licenseFiles: ['LICENSE', 'NOTICE'],
      },
    ],
    ...overrides,
  };
}

describe('validateSkillSyncManifest', () => {
  it('accepts a valid manifest, returns deeply frozen defensive copies, and supports single-char and dotted license names', () => {
    const input = makeValidManifest({
      packages: [
        {
          name: '@scope/alpha',
          packageDir: 'node_modules/@scope/alpha',
          skillsToSync: ['a', '0-skill'],
          skillsToSkip: ['z', 'skip-9'],
          licenseFiles: ['LICENSE', 'NOTICE.txt', 'COPYING_2-0.md'],
        },
      ],
    });

    const validated = validateSkillSyncManifest(input);

    expect(validated).toEqual(input);
    expect(Object.isFrozen(validated)).toBe(true);
    expect(Object.isFrozen(validated.localSkills)).toBe(true);
    expect(Object.isFrozen(validated.packages)).toBe(true);
    expect(Object.isFrozen(validated.packages[0])).toBe(true);
    expect(Object.isFrozen(validated.packages[0].skillsToSync)).toBe(true);
    expect(Object.isFrozen(validated.packages[0].skillsToSkip)).toBe(true);
    expect(Object.isFrozen(validated.packages[0].licenseFiles)).toBe(true);

    // Mutating the original input must not affect the validated manifest.
    (input.localSkills as string[]).push('mutated');
    (
      (input.packages as Array<{ skillsToSync: string[] }>)[0]
        .skillsToSync as string[]
    ).push('mutated-skill');
    expect(validated.localSkills).toEqual(['local-only', 'repo-guide']);
    expect(validated.packages[0].skillsToSync).toEqual(['a', '0-skill']);
  });

  it('rejects non-object top-level values and unsupported versions', () => {
    for (const invalid of [null, undefined, 'manifest', 1, []]) {
      expect(() => validateSkillSyncManifest(invalid)).toThrow(
        'skill-sync-manifest はオブジェクトで定義してください',
      );
    }

    for (const version of [0, 2, '1', null, undefined]) {
      expect(() =>
        validateSkillSyncManifest(makeValidManifest({ version })),
      ).toThrow(
        `skill-sync-manifest の version が未対応です: ${String(version)}`,
      );
    }
  });

  it('rejects invalid localSkills and empty or non-array packages', () => {
    for (const localSkills of [
      null,
      'pr-verification',
      [''],
      ['   '],
      ['valid', 123],
    ]) {
      expect(() =>
        validateSkillSyncManifest(makeValidManifest({ localSkills })),
      ).toThrow('skill-sync-manifest.localSkills は文字列配列が必要です');
    }

    // Empty localSkills is valid.
    expect(
      validateSkillSyncManifest(makeValidManifest({ localSkills: [] }))
        .localSkills,
    ).toEqual([]);

    for (const packages of [null, undefined, 'e2e', {}, []]) {
      expect(() =>
        validateSkillSyncManifest(makeValidManifest({ packages })),
      ).toThrow('skill-sync-manifest.packages は 1 件以上必要です');
    }
  });

  it('rejects malformed package entries, missing name/packageDir, and duplicate package names', () => {
    for (const badPkg of [null, 'e2e', 42, []]) {
      expect(() =>
        validateSkillSyncManifest(makeValidManifest({ packages: [badPkg] })),
      ).toThrow('packages の要素はオブジェクトで指定してください');
    }

    for (const badFields of [
      { name: '' },
      { name: '   ' },
      { name: 123 },
      { packageDir: '' },
      { packageDir: '   ' },
      { packageDir: null },
    ]) {
      const base = makeValidManifest();
      const first = (base.packages as Array<Record<string, unknown>>)[0];
      expect(() =>
        validateSkillSyncManifest({
          ...base,
          packages: [{ ...first, ...badFields }],
        }),
      ).toThrow('各パッケージに name と packageDir が必要です');
    }

    const base = makeValidManifest();
    const first = (base.packages as Array<Record<string, unknown>>)[0];
    expect(() =>
      validateSkillSyncManifest({
        ...base,
        packages: [
          first,
          {
            ...first,
            packageDir: 'node_modules/other-dir',
            skillsToSync: ['unique-skill'],
            skillsToSkip: [],
          },
        ],
      }),
    ).toThrow('パッケージ定義が重複しています: @scope/alpha');
  });

  it('rejects invalid skillsToSync, skillsToSkip, and licenseFiles array shapes', () => {
    const basePkg = (
      makeValidManifest().packages as Array<Record<string, unknown>>
    )[0];

    const invalidCases: Array<Record<string, unknown>> = [
      { skillsToSync: [] },
      { skillsToSync: 'alpha' },
      { skillsToSync: [''] },
      { skillsToSync: ['   '] },
      { skillsToSkip: 'alpha' },
      { skillsToSkip: [''] },
      { skillsToSkip: [123] },
      { licenseFiles: [] },
      { licenseFiles: 'LICENSE' },
      { licenseFiles: ['   '] },
    ];

    for (const override of invalidCases) {
      expect(() =>
        validateSkillSyncManifest(
          makeValidManifest({ packages: [{ ...basePkg, ...override }] }),
        ),
      ).toThrow(
        '@scope/alpha: skillsToSync / skillsToSkip / licenseFiles の形式が不正です',
      );
    }
  });

  it('rejects invalid skill names in skillsToSync and skillsToSkip', () => {
    const basePkg = (
      makeValidManifest().packages as Array<Record<string, unknown>>
    )[0];

    for (const badName of [
      '-leading-hyphen',
      'UpperCase',
      'under_score',
      'dir/slash',
      'dot.name',
      'has space',
    ]) {
      expect(() =>
        validateSkillSyncManifest(
          makeValidManifest({
            packages: [{ ...basePkg, skillsToSkip: [badName] }],
          }),
        ),
      ).toThrow(`@scope/alpha: 不正なスキップスキル名です: ${badName}`);

      expect(() =>
        validateSkillSyncManifest(
          makeValidManifest({
            packages: [{ ...basePkg, skillsToSync: [badName] }],
          }),
        ),
      ).toThrow(`@scope/alpha: 不正なスキル名です: ${badName}`);
    }
  });

  it('rejects local skill collisions, skillsToSync/skillsToSkip overlap, and duplicate synced skills', () => {
    const basePkg = (
      makeValidManifest().packages as Array<Record<string, unknown>>
    )[0];

    expect(() =>
      validateSkillSyncManifest(
        makeValidManifest({
          localSkills: ['repo-guide'],
          packages: [{ ...basePkg, skillsToSync: ['repo-guide'] }],
        }),
      ),
    ).toThrow(
      '@scope/alpha: 同期スキル repo-guide がリポジトリ固有スキルと衝突しています',
    );

    expect(() =>
      validateSkillSyncManifest(
        makeValidManifest({
          packages: [
            {
              ...basePkg,
              skillsToSync: ['overlap-skill'],
              skillsToSkip: ['overlap-skill'],
            },
          ],
        }),
      ),
    ).toThrow(
      '@scope/alpha: スキル overlap-skill が skillsToSync と skillsToSkip の両方に含まれています',
    );

    // Duplicate across two packages
    expect(() =>
      validateSkillSyncManifest(
        makeValidManifest({
          packages: [
            { ...basePkg, name: 'pkg-one', skillsToSync: ['shared-skill'] },
            {
              ...basePkg,
              name: 'pkg-two',
              packageDir: 'node_modules/pkg-two',
              skillsToSync: ['shared-skill'],
            },
          ],
        }),
      ),
    ).toThrow('同期スキル名が複数パッケージで重複しています: shared-skill');

    // Duplicate within the same package
    expect(() =>
      validateSkillSyncManifest(
        makeValidManifest({
          packages: [
            {
              ...basePkg,
              skillsToSync: ['dup-skill', 'dup-skill'],
            },
          ],
        }),
      ),
    ).toThrow('同期スキル名が複数パッケージで重複しています: dup-skill');
  });

  it('rejects unsafe or traversal license file names including dot segments', () => {
    const basePkg = (
      makeValidManifest().packages as Array<Record<string, unknown>>
    )[0];

    for (const badLicense of [
      '.',
      '..',
      '!LICENSE',
      '../LICENSE',
      'sub/LICENSE',
      'LICENSE\\NOTICE',
      'LICENSE file',
      'LICENSE$1',
    ]) {
      expect(() =>
        validateSkillSyncManifest(
          makeValidManifest({
            packages: [{ ...basePkg, licenseFiles: [badLicense] }],
          }),
        ),
      ).toThrow(`@scope/alpha: 不正なライセンスファイル名です: ${badLicense}`);
    }
  });
});

describe('SKILL_SYNC_MANIFEST and derived selectors', () => {
  const diskManifest = JSON.parse(readFileSync(MANIFEST_JSON_PATH, 'utf8')) as {
    version: number;
    localSkills: string[];
    packages: Array<{
      name: string;
      packageDir: string;
      skillsToSync: string[];
      skillsToSkip: string[];
      licenseFiles: string[];
    }>;
  };

  it('matches skill-sync-manifest.json on disk and exposes frozen package names', () => {
    expect(diskManifest.packages.length).toBeGreaterThan(0);
    expect(SKILL_SYNC_MANIFEST).toEqual(diskManifest);
    expect(SYNCED_PACKAGE_NAMES).toEqual(
      diskManifest.packages.map((pkg) => pkg.name),
    );
    expect(SYNCED_PACKAGE_NAMES).toEqual(['@mizchi/mutator', 'e2e']);
    expect(Object.isFrozen(SYNCED_PACKAGE_NAMES)).toBe(true);
  });

  it('keeps all local skills reserved when the repository renames a skill', () => {
    const synced = new Set(allowedSkillsForPackages(undefined));
    const local = readdirSync(resolve(HERE, '../../.agents/skills'), {
      withFileTypes: true,
    })
      .filter((entry) => entry.isDirectory() && !synced.has(entry.name))
      .map((entry) => entry.name)
      .sort();
    expect(local.length).toBeGreaterThan(0);
    expect([...SKILL_SYNC_MANIFEST.localSkills].sort()).toEqual(local);
  });

  it('returns allowed skills and symlinks for all packages or a requested subset in manifest order', () => {
    const allSkills = diskManifest.packages.flatMap((pkg) => pkg.skillsToSync);
    expect(allSkills.length).toBeGreaterThan(0);

    expect(allowedSkillsForPackages(undefined)).toEqual(allSkills);
    expect(allowedSkillsForPackages(null)).toEqual(allSkills);
    expect(Object.isFrozen(allowedSkillsForPackages(undefined))).toBe(true);

    expect(allowedSkillsForPackages(['@mizchi/mutator'])).toEqual([
      'mutator',
      'mutation-test-loop',
    ]);
    expect(allowedSkillsForPackages(['e2e'])).toEqual(['e2e']);
    // Manifest order is preserved even when requested in reverse order.
    expect(allowedSkillsForPackages(['e2e', '@mizchi/mutator'])).toEqual([
      'mutator',
      'mutation-test-loop',
      'e2e',
    ]);
    expect(allowedSkillsForPackages([])).toEqual([]);
    expect(allowedSkillsForPackages(['unknown-package'])).toEqual([]);

    const allSymlinks = Object.fromEntries(
      allSkills.map((skill) => [
        `.claude/skills/${skill}`,
        `../../.agents/skills/${skill}`,
      ]),
    );
    expect(allowedSymlinksForPackages(undefined)).toEqual(allSymlinks);
    expect(allowedSymlinksForPackages(null)).toEqual(allSymlinks);
    expect(Object.isFrozen(allowedSymlinksForPackages(undefined))).toBe(true);

    expect(allowedSymlinksForPackages(['@mizchi/mutator'])).toEqual({
      '.claude/skills/mutator': '../../.agents/skills/mutator',
      '.claude/skills/mutation-test-loop':
        '../../.agents/skills/mutation-test-loop',
    });
    expect(allowedSymlinksForPackages(['e2e'])).toEqual({
      '.claude/skills/e2e': '../../.agents/skills/e2e',
    });
    expect(allowedSymlinksForPackages([])).toEqual({});
    expect(allowedSymlinksForPackages(['astro'])).toEqual({});
  });

  it('distinguishes synced packages from look-alike or unrelated package names', () => {
    for (const pkg of diskManifest.packages) {
      expect(isSyncedPackage(pkg.name)).toBe(true);
    }

    for (const nonSynced of [
      '@e2e-dev/core',
      '@e2e-dev/web',
      'e2e-utils',
      '@mizchi/mutator-extra',
      'astro',
      '',
    ]) {
      expect(isSyncedPackage(nonSynced)).toBe(false);
    }
  });
});
