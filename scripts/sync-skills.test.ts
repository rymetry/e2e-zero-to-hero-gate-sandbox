import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { validateAndApplySkillSyncPlan } from './apply-skill-sync.mjs';
import {
  BUNDLE_VERSION,
  validateSkillSyncBundleContent,
} from './lib/skill-sync-guard.mjs';
import { SKILL_SYNC_MANIFEST } from './lib/skill-sync-manifest.mjs';
import { parseSyncSkillsArgs, syncSkills } from './sync-skills.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SYNC_CLI = resolve(HERE, 'sync-skills.mjs');
const APPLY_CLI = resolve(HERE, 'apply-skill-sync.mjs');

const tempDirs: string[] = [];

function createTempRepo() {
  const root = mkdtempSync(join(tmpdir(), 'sync-skills-test-'));
  tempDirs.push(root);

  writeFileSync(join(root, 'package.json'), '{"name":"fixture"}\n', 'utf8');

  // Fixture for @mizchi/mutator
  mkdirSync(
    join(root, 'node_modules/@mizchi/mutator/skills/mutator/references'),
    {
      recursive: true,
    },
  );
  mkdirSync(
    join(root, 'node_modules/@mizchi/mutator/skills/mutation-test-loop'),
    {
      recursive: true,
    },
  );
  writeFileSync(
    join(root, 'node_modules/@mizchi/mutator/LICENSE'),
    'MIT License\n',
    'utf8',
  );
  writeFileSync(
    join(root, 'node_modules/@mizchi/mutator/skills/mutator/SKILL.md'),
    '# mutator\n',
    'utf8',
  );
  writeFileSync(
    join(
      root,
      'node_modules/@mizchi/mutator/skills/mutator/references/guide.md',
    ),
    '# mutator guide\n',
    'utf8',
  );
  writeFileSync(
    join(
      root,
      'node_modules/@mizchi/mutator/skills/mutation-test-loop/SKILL.md',
    ),
    '# mutation-test-loop\n',
    'utf8',
  );

  // Fixture for e2e
  mkdirSync(join(root, 'node_modules/e2e/skills/e2e/references'), {
    recursive: true,
  });
  writeFileSync(
    join(root, 'node_modules/e2e/LICENSE'),
    'Apache License 2.0\n',
    'utf8',
  );
  writeFileSync(
    join(root, 'node_modules/e2e/NOTICE'),
    'e2e inc. NOTICE\n',
    'utf8',
  );
  writeFileSync(
    join(root, 'node_modules/e2e/skills/e2e/SKILL.md'),
    '# e2e skill\n',
    'utf8',
  );
  writeFileSync(
    join(root, 'node_modules/e2e/skills/e2e/references/setup.md'),
    '# e2e setup\n',
    'utf8',
  );

  // Local repo-only skill that must remain untouched
  mkdirSync(join(root, '.agents/skills/unit-integration-tests'), {
    recursive: true,
  });
  writeFileSync(
    join(root, '.agents/skills/unit-integration-tests/SKILL.md'),
    '# local skill\n',
    'utf8',
  );

  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('parseSyncSkillsArgs', () => {
  it('parses default, --check, --root <dir>, and --root=<dir>, and rejects invalid flags', () => {
    expect(parseSyncSkillsArgs([], '/work/repo')).toEqual({
      checkOnly: false,
      rootDir: '/work/repo',
    });
    expect(parseSyncSkillsArgs(['--check'], '/work/repo')).toEqual({
      checkOnly: true,
      rootDir: '/work/repo',
    });
    expect(
      parseSyncSkillsArgs(['--root', 'nested', '--check'], '/work/repo'),
    ).toEqual({
      checkOnly: true,
      rootDir: '/work/repo/nested',
    });
    expect(parseSyncSkillsArgs(['--root=/abs/dir'], '/work/repo')).toEqual({
      checkOnly: false,
      rootDir: '/abs/dir',
    });

    expect(() => parseSyncSkillsArgs(['--root'], '/work/repo')).toThrow(
      'sync-skills: --root にはディレクトリを指定してください。',
    );
    expect(() => parseSyncSkillsArgs(['--root=   '], '/work/repo')).toThrow(
      'sync-skills: --root にはディレクトリを指定してください。',
    );
    expect(() => parseSyncSkillsArgs(['--unknown'], '/work/repo')).toThrow(
      'sync-skills: 未対応の引数です: --unknown',
    );
  });
});

describe('syncSkills and scripts/sync-skills.mjs CLI', () => {
  it('syncs both @mizchi/mutator and e2e (including LICENSE, NOTICE, references, symlinks), preserves local skills, and passes --check via CLI from another cwd', () => {
    const root = createTempRepo();

    // Invoke CLI from the temp repo cwd (same pattern as cd .pr && bash ../.base/.github/scripts/sync-skills.sh).
    execFileSync(process.execPath, [SYNC_CLI], { cwd: root, stdio: 'pipe' });

    expect(
      readFileSync(join(root, '.agents/skills/mutator/SKILL.md'), 'utf8'),
    ).toBe('# mutator\n');
    expect(
      readFileSync(
        join(root, '.agents/skills/mutator/references/guide.md'),
        'utf8',
      ),
    ).toBe('# mutator guide\n');
    expect(
      readFileSync(join(root, '.agents/skills/mutator/LICENSE'), 'utf8'),
    ).toBe('MIT License\n');
    expect(
      readFileSync(
        join(root, '.agents/skills/mutation-test-loop/SKILL.md'),
        'utf8',
      ),
    ).toBe('# mutation-test-loop\n');
    expect(
      readFileSync(
        join(root, '.agents/skills/mutation-test-loop/LICENSE'),
        'utf8',
      ),
    ).toBe('MIT License\n');

    expect(
      readFileSync(join(root, '.agents/skills/e2e/SKILL.md'), 'utf8'),
    ).toBe('# e2e skill\n');
    expect(
      readFileSync(
        join(root, '.agents/skills/e2e/references/setup.md'),
        'utf8',
      ),
    ).toBe('# e2e setup\n');
    expect(readFileSync(join(root, '.agents/skills/e2e/LICENSE'), 'utf8')).toBe(
      'Apache License 2.0\n',
    );
    expect(readFileSync(join(root, '.agents/skills/e2e/NOTICE'), 'utf8')).toBe(
      'e2e inc. NOTICE\n',
    );

    expect(
      lstatSync(join(root, '.agents/skills/e2e/SKILL.md')).mode & 0o777,
    ).toBe(0o644);
    expect(
      lstatSync(join(root, '.agents/skills/e2e/NOTICE')).mode & 0o777,
    ).toBe(0o644);

    for (const skill of ['mutator', 'mutation-test-loop', 'e2e']) {
      const linkPath = join(root, '.claude/skills', skill);
      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(linkPath)).toBe(`../../.agents/skills/${skill}`);
    }

    // Local repo skill must remain untouched.
    expect(
      readFileSync(
        join(root, '.agents/skills/unit-integration-tests/SKILL.md'),
        'utf8',
      ),
    ).toBe('# local skill\n');

    // --check succeeds via CLI (both default cwd and explicit --root) and running sync a second time is idempotent.
    execFileSync(process.execPath, [SYNC_CLI, '--check'], {
      cwd: root,
      stdio: 'pipe',
    });
    execFileSync(process.execPath, [SYNC_CLI, '--root', root, '--check'], {
      cwd: HERE,
      stdio: 'pipe',
    });
    execFileSync(process.execPath, [SYNC_CLI], { cwd: root, stdio: 'pipe' });
    execFileSync(process.execPath, [SYNC_CLI, '--check'], {
      cwd: root,
      stdio: 'pipe',
    });

    // CLI exits 1 with sync-skills: stderr message when drift exists.
    writeFileSync(join(root, '.agents/skills/e2e/NOTICE'), 'drifted\n', 'utf8');
    const failedCheck = spawnSync(process.execPath, [SYNC_CLI, '--check'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(failedCheck.status).toBe(1);
    expect(failedCheck.stderr).toContain(
      'sync-skills: .agents/skills/e2e/NOTICE の内容が同梱元と一致しません。',
    );
  });

  it('cleans up stale extra files, empty subdirectories, and stale symlinks inside synced skill directories', () => {
    const root = createTempRepo();
    syncSkills({ rootDir: root });

    // Inject stale artifacts inside .agents/skills/e2e/ and fix executable mode drift.
    mkdirSync(join(root, '.agents/skills/e2e/old-dir/nested'), {
      recursive: true,
    });
    writeFileSync(
      join(root, '.agents/skills/e2e/old-dir/nested/obsolete.md'),
      'old\n',
      'utf8',
    );
    symlinkSync('/etc/hosts', join(root, '.agents/skills/e2e/stale-link'));
    chmodSync(join(root, '.agents/skills/e2e/SKILL.md'), 0o755);

    expect(() => syncSkills({ rootDir: root, checkOnly: true })).toThrow(
      'sync-skills:',
    );

    syncSkills({ rootDir: root });

    expect(existsSync(join(root, '.agents/skills/e2e/old-dir'))).toBe(false);
    expect(existsSync(join(root, '.agents/skills/e2e/stale-link'))).toBe(false);
    expect(
      lstatSync(join(root, '.agents/skills/e2e/SKILL.md')).mode & 0o777,
    ).toBe(0o644);
    expect(() => syncSkills({ rootDir: root, checkOnly: true })).not.toThrow();
  });

  it.each([
    '.git/config',
    '.gitattributes',
    '.gitignore',
    '.gitmodules',
    'references/.GIT/config',
  ])('rejects bundled Git metadata %s before writing it', (path) => {
    const root = createTempRepo();
    const sourcePath = join(root, 'node_modules/e2e/skills/e2e', path);
    mkdirSync(dirname(sourcePath), { recursive: true });
    writeFileSync(sourcePath, '* -diff\n');
    expect(() => syncSkills({ rootDir: root })).toThrow('許可されていないパス');
    expect(existsSync(join(root, '.agents/skills/e2e', path))).toBe(false);
  });

  it('rejects ignored bundled files in a Git working tree', () => {
    const root = createTempRepo();
    execFileSync('git', ['init', '-q'], { cwd: root });
    writeFileSync(join(root, '.gitignore'), 'build/\n');
    const sourcePath = join(
      root,
      'node_modules/e2e/skills/e2e/references/build/guide.md',
    );
    mkdirSync(dirname(sourcePath), { recursive: true });
    writeFileSync(sourcePath, '# ignored\n');
    expect(() => syncSkills({ rootDir: root })).toThrow('Git の除外対象');
    expect(
      existsSync(join(root, '.agents/skills/e2e/references/build/guide.md')),
    ).toBe(false);
  });

  it('rejects executable mode drift in --check', () => {
    const root = createTempRepo();
    syncSkills({ rootDir: root });
    chmodSync(join(root, '.agents/skills/e2e/SKILL.md'), 0o755);
    expect(() => syncSkills({ rootDir: root, checkOnly: true })).toThrow(
      '実行ビット',
    );
    syncSkills({ rootDir: root });
    expect(() => syncSkills({ rootDir: root, checkOnly: true })).not.toThrow();
  });

  it('detects content drift, missing files, extra files, empty stale directories, and broken .claude/skills symlinks in --check mode', () => {
    const root = createTempRepo();
    syncSkills({ rootDir: root });

    // 1. Content drift in NOTICE
    writeFileSync(
      join(root, '.agents/skills/e2e/NOTICE'),
      'tampered\n',
      'utf8',
    );
    expect(() => syncSkills({ rootDir: root, checkOnly: true })).toThrow(
      'sync-skills: .agents/skills/e2e/NOTICE の内容が同梱元と一致しません。',
    );
    syncSkills({ rootDir: root });

    // 2. Missing file
    unlinkSync(join(root, '.agents/skills/e2e/references/setup.md'));
    expect(() => syncSkills({ rootDir: root, checkOnly: true })).toThrow(
      'sync-skills: .agents/skills/e2e/references/setup.md が不足しています。',
    );
    syncSkills({ rootDir: root });

    // 3. Extra file
    writeFileSync(join(root, '.agents/skills/e2e/extra.md'), 'extra\n', 'utf8');
    expect(() => syncSkills({ rootDir: root, checkOnly: true })).toThrow(
      'sync-skills: .agents/skills/e2e/extra.md は不要なファイルです。',
    );
    syncSkills({ rootDir: root });

    // 4. Extra empty directory
    mkdirSync(join(root, '.agents/skills/e2e/empty-dir'));
    expect(() => syncSkills({ rootDir: root, checkOnly: true })).toThrow(
      'sync-skills: .agents/skills/e2e/empty-dir は不要な空ディレクトリです。',
    );
    syncSkills({ rootDir: root });

    // 5. Wrong symlink target
    unlinkSync(join(root, '.claude/skills/e2e'));
    symlinkSync('../../scripts', join(root, '.claude/skills/e2e'));
    expect(() => syncSkills({ rootDir: root, checkOnly: true })).toThrow(
      'sync-skills: .claude/skills/e2e が ../../.agents/skills/e2e へのシンボリックリンクではありません。',
    );

    // 6. Missing symlink
    unlinkSync(join(root, '.claude/skills/e2e'));
    expect(() => syncSkills({ rootDir: root, checkOnly: true })).toThrow(
      'sync-skills: .claude/skills/e2e が ../../.agents/skills/e2e へのシンボリックリンクではありません。',
    );
  });

  it('rejects unapproved newly bundled skills, deleted/renamed skills, and respects skillsToSkip', () => {
    // Unapproved extra skill directory
    const rootExtra = createTempRepo();
    mkdirSync(join(rootExtra, 'node_modules/e2e/skills/surprise-skill'), {
      recursive: true,
    });
    expect(() => syncSkills({ rootDir: rootExtra })).toThrow(
      'sync-skills: e2e: 一覧にないスキル surprise-skill が同梱されています。',
    );

    // Deleted / renamed expected skill
    const rootDeleted = createTempRepo();
    rmSync(join(rootDeleted, 'node_modules/e2e/skills/e2e'), {
      recursive: true,
    });
    expect(() => syncSkills({ rootDir: rootDeleted })).toThrow(
      'sync-skills: e2e: e2e がパッケージに同梱されていません。',
    );

    // Skipped skill in custom manifest is allowed and not copied
    const rootSkipped = createTempRepo();
    mkdirSync(join(rootSkipped, 'node_modules/e2e/skills/internal-only'), {
      recursive: true,
    });
    writeFileSync(
      join(rootSkipped, 'node_modules/e2e/skills/internal-only/SKILL.md'),
      '# skipped\n',
      'utf8',
    );
    const customManifest = {
      ...SKILL_SYNC_MANIFEST,
      packages: SKILL_SYNC_MANIFEST.packages.map((pkg) =>
        pkg.name === 'e2e' ? { ...pkg, skillsToSkip: ['internal-only'] } : pkg,
      ),
    };
    syncSkills({ rootDir: rootSkipped, manifest: customManifest });
    expect(existsSync(join(rootSkipped, '.agents/skills/internal-only'))).toBe(
      false,
    );
    expect(existsSync(join(rootSkipped, '.agents/skills/e2e/SKILL.md'))).toBe(
      true,
    );
  });

  it('rejects symlinks in package skills dir, bundled skill files, LICENSE, and NOTICE, as well as missing package.json or non-symlink .claude/skills target', () => {
    // Missing package.json
    const noPkgRoot = mkdtempSync(join(tmpdir(), 'sync-skills-nopkg-'));
    tempDirs.push(noPkgRoot);
    expect(() => syncSkills({ rootDir: noPkgRoot })).toThrow(
      'package.json が見つかりません',
    );

    // Symlink in LICENSE
    const rootLicSymlink = createTempRepo();
    unlinkSync(join(rootLicSymlink, 'node_modules/@mizchi/mutator/LICENSE'));
    symlinkSync(
      join(rootLicSymlink, 'package.json'),
      join(rootLicSymlink, 'node_modules/@mizchi/mutator/LICENSE'),
    );
    expect(() => syncSkills({ rootDir: rootLicSymlink })).toThrow(
      'sync-skills: @mizchi/mutator: ライセンスファイル node_modules/@mizchi/mutator/LICENSE が通常ファイルではありません。',
    );

    // Symlink in NOTICE
    const rootNoticeSymlink = createTempRepo();
    unlinkSync(join(rootNoticeSymlink, 'node_modules/e2e/NOTICE'));
    symlinkSync(
      join(rootNoticeSymlink, 'package.json'),
      join(rootNoticeSymlink, 'node_modules/e2e/NOTICE'),
    );
    expect(() => syncSkills({ rootDir: rootNoticeSymlink })).toThrow(
      'sync-skills: e2e: ライセンスファイル node_modules/e2e/NOTICE が通常ファイルではありません。',
    );

    // Missing NOTICE
    const rootNoticeMissing = createTempRepo();
    unlinkSync(join(rootNoticeMissing, 'node_modules/e2e/NOTICE'));
    expect(() => syncSkills({ rootDir: rootNoticeMissing })).toThrow(
      'sync-skills: e2e: ライセンスファイル node_modules/e2e/NOTICE が見つかりません。',
    );

    // Symlink inside bundled skill
    const rootBundledSymlink = createTempRepo();
    symlinkSync(
      join(rootBundledSymlink, 'package.json'),
      join(
        rootBundledSymlink,
        'node_modules/e2e/skills/e2e/references/exfil.md',
      ),
    );
    expect(() => syncSkills({ rootDir: rootBundledSymlink })).toThrow(
      'sync-skills: e2e: 同梱スキル内にシンボリックリンクが含まれています: node_modules/e2e/skills/e2e/references/exfil.md',
    );

    // Symlink as package skills directory itself
    const rootSkillsDirSymlink = createTempRepo();
    const externalDir = mkdtempSync(join(tmpdir(), 'sync-skills-ext-'));
    tempDirs.push(externalDir);
    rmSync(join(rootSkillsDirSymlink, 'node_modules/e2e/skills'), {
      recursive: true,
    });
    symlinkSync(
      externalDir,
      join(rootSkillsDirSymlink, 'node_modules/e2e/skills'),
    );
    expect(() => syncSkills({ rootDir: rootSkillsDirSymlink })).toThrow(
      'sync-skills: node_modules/e2e/skills が通常のディレクトリではありません。',
    );

    // Existing real directory at .claude/skills/e2e must fail without overwriting it
    const rootDirAtLink = createTempRepo();
    mkdirSync(join(rootDirAtLink, '.claude/skills/e2e'), { recursive: true });
    writeFileSync(
      join(rootDirAtLink, '.claude/skills/e2e/keep.txt'),
      'keep\n',
      'utf8',
    );
    expect(() => syncSkills({ rootDir: rootDirAtLink })).toThrow(
      'sync-skills: .claude/skills/e2e が ../../.agents/skills/e2e へのシンボリックリンクではありません。',
    );
    expect(
      readFileSync(join(rootDirAtLink, '.claude/skills/e2e/keep.txt'), 'utf8'),
    ).toBe('keep\n');
  });
});

function createApplyCliFixture(setupFiles: (prDir: string) => void) {
  const workDir = mkdtempSync(join(tmpdir(), 'apply-skill-sync-test-'));
  tempDirs.push(workDir);
  const prDir = join(workDir, 'pr');
  const fakeBinDir = join(workDir, 'bin');
  mkdirSync(prDir, { recursive: true });
  mkdirSync(fakeBinDir, { recursive: true });

  mkdirSync(join(prDir, '.agents/skills/e2e'), { recursive: true });
  writeFileSync(
    join(prDir, '.agents/skills/e2e/SKILL.md'),
    '# initial e2e\n',
    'utf8',
  );
  setupFiles(prDir);

  const headSha = 'a'.repeat(40);
  const repo = 'owner/repo';
  const headRef = 'dependabot/npm_and_yarn/e2e-0.27.0';
  const livePrJson = JSON.stringify({
    number: 99,
    state: 'open',
    user: { login: 'dependabot[bot]' },
    head: {
      ref: headRef,
      sha: headSha,
      repo: { full_name: repo },
    },
  });
  const syncedSha = 'b'.repeat(40);
  const fakeGhPath = join(fakeBinDir, 'gh');
  writeFileSync(
    fakeGhPath,
    `#!/bin/sh
case "$2" in
  repos/${repo}/pulls/99) printf '%s\\n' '${livePrJson}' ;;
  repos/${repo}/commits/${syncedSha}/check-runs\\?check_name=check\\&*) read -r line < checks.json && printf '%s\\n' "$line" ;;
  *) exit 2 ;;
esac
`,
    'utf8',
  );
  chmodSync(fakeGhPath, 0o755);

  const fakeGitPath = join(fakeBinDir, 'git');
  writeFileSync(
    fakeGitPath,
    `#!/bin/sh
while [ "$1" = -c ]; do shift 2; done
case "$1" in
  rev-parse) if [ -f ../committed ]; then echo '${syncedSha}'; else echo '${headSha}'; fi ;;
  diff)
    if [ -f ../diff-error ]; then echo 'failed to read index' >&2; exit 128; fi
    if [ -f ../unchanged ]; then exit 0; fi
    case "$*" in *--quiet*) exit 1 ;; *) echo '.agents/skills/e2e/SKILL.md' ;; esac ;;
  add) exit 0 ;;
  commit) : > ../committed ;;
  push) : > ../pushed ;;
  *) exit 2 ;;
esac
`,
    'utf8',
  );
  chmodSync(fakeGitPath, 0o755);

  return { workDir, prDir, fakeBinDir, headSha, repo, headRef, syncedSha };
}

function runApplyCli({
  apply = false,
  workDir,
  prDir,
  fakeBinDir,
  repo,
  bundle,
}: {
  workDir: string;
  prDir: string;
  fakeBinDir: string;
  repo: string;
  bundle: Record<string, unknown>;
  apply?: boolean;
}) {
  const bundlePath = join(workDir, 'bundle.json');
  writeFileSync(bundlePath, JSON.stringify(bundle, null, 2), 'utf8');
  const args = apply ? [APPLY_CLI] : [APPLY_CLI, '--dry-run'];
  return spawnSync(process.execPath, args, {
    cwd: workDir,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: fakeBinDir,
      GH_TOKEN: 'fixture',
      GITHUB_STEP_SUMMARY: join(workDir, 'summary.md'),
      POST_SYNC_POLL_ATTEMPTS: '1',
      BUNDLE_PATH: bundlePath,
      PR_DIR: prDir,
      GITHUB_REPOSITORY: repo,
      EXPECTED_TARGET_PACKAGES: 'e2e',
    },
  });
}

function buildValidatedPlan({
  files,
  deletedPaths,
}: {
  files: Array<{ kind: 'file'; path: string; content: string }>;
  deletedPaths: string[];
}) {
  const validation = validateSkillSyncBundleContent({
    version: BUNDLE_VERSION,
    targetPackages: ['e2e'],
    files: files.map((file) => ({
      kind: 'file',
      path: file.path,
      mode: '100644',
      contentBase64: Buffer.from(file.content, 'utf8').toString('base64'),
    })),
    deletedPaths,
  });
  expect(validation.ok).toBe(true);
  if (!validation.ok) {
    throw new Error(`unexpected validation failure: ${validation.message}`);
  }
  return {
    normalizedFiles: validation.normalizedFiles,
    normalizedDeletes: validation.normalizedDeletes,
  };
}

describe('skill sync CLI result after applying an update', () => {
  function runUpdate(
    totalCount: number,
    diff?: 'diff-error' | 'unchanged',
    unidentifiable = false,
  ) {
    const fixture = createApplyCliFixture(() => {});
    const { workDir, headRef, headSha, syncedSha } = fixture;
    if (diff) writeFileSync(join(workDir, diff), '');
    const check = {
      id: 123,
      name: 'check',
      app: { id: 15368 },
      head_sha: syncedSha,
      status: 'completed',
      conclusion: 'success',
    };
    writeFileSync(
      join(workDir, 'checks.json'),
      `${JSON.stringify({
        total_count: totalCount,
        check_runs: unidentifiable
          ? [check, { ...check, id: 124, app: null, conclusion: 'failure' }]
          : totalCount
            ? [check]
            : [],
      })}\n`,
    );
    const result = runApplyCli({
      ...fixture,
      apply: true,
      bundle: {
        version: BUNDLE_VERSION,
        prNumber: 99,
        headRef,
        expectedHeadSha: headSha,
        targetPackages: ['e2e'],
        files: [
          {
            kind: 'file',
            path: '.agents/skills/e2e/SKILL.md',
            mode: '100644',
            contentBase64: Buffer.from('# updated e2e\n').toString('base64'),
          },
        ],
        deletedPaths: [],
      },
    });
    return { result, workDir, syncedSha };
  }

  it.each([
    [0, 'missing'],
    [1, 'passed'],
  ] as const)(
    'reports %s matching checks on the new head as %s',
    (count, expected) => {
      const { result, workDir, syncedSha } = runUpdate(count);
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(join(workDir, 'pushed'))).toBe(true);
      const summary = readFileSync(join(workDir, 'summary.md'), 'utf8');
      expect(summary).toContain(syncedSha);
      expect(summary).toContain(`必須チェック (\`check\`): \`${expected}\``);
    },
  );

  it('directs reviewers to verify the new head when an app cannot be identified', () => {
    const { result, workDir, syncedSha } = runUpdate(2, undefined, true);
    expect(result.status, result.stderr).toBe(0);
    const summary = readFileSync(join(workDir, 'summary.md'), 'utf8');
    expect(summary).toContain(syncedSha);
    expect(summary).toContain('必須チェック (`check`): `unknown`');
    expect(summary).toContain('確認不能');
    expect(summary).not.toContain('未起動');
    expect(result.stdout).not.toContain('state=passed');
  });

  it('does not report success from an incomplete list of check runs', () => {
    const { result, workDir } = runUpdate(2);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('expected=2, actual=1');
    expect(result.stdout).not.toContain('state=passed');
    expect(existsSync(join(workDir, 'pushed'))).toBe(true);
  });

  it('does not commit or push an already applied update', () => {
    const { result, workDir } = runUpdate(1, 'unchanged');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('ステージ対象の差分はありません');
    expect(existsSync(join(workDir, 'committed'))).toBe(false);
    expect(existsSync(join(workDir, 'pushed'))).toBe(false);
  });

  it('does not commit or push after a staged diff error', () => {
    const { result, workDir } = runUpdate(1, 'diff-error');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('failed to read index');
    expect(existsSync(join(workDir, 'committed'))).toBe(false);
    expect(existsSync(join(workDir, 'pushed'))).toBe(false);
  });
});

describe('validateAndApplySkillSyncPlan and apply-skill-sync.mjs CLI', () => {
  it('replaces a regular file with a directory tree (forward replacement) in both dryRun and real apply', () => {
    const fixture = createApplyCliFixture((prDir) => {
      writeFileSync(
        join(prDir, '.agents/skills/e2e/reference'),
        'legacy reference file\n',
        'utf8',
      );
    });
    const plan = buildValidatedPlan({
      files: [
        {
          kind: 'file',
          path: '.agents/skills/e2e/reference/commands.md',
          content: '# commands\n',
        },
        {
          kind: 'file',
          path: '.agents/skills/e2e/reference/nested/guide.md',
          content: '# nested guide\n',
        },
      ],
      deletedPaths: ['.agents/skills/e2e/reference'],
    });

    // CLI --dry-run succeeds without mutating the working tree
    const cliDryRun = runApplyCli({
      ...fixture,
      bundle: {
        version: BUNDLE_VERSION,
        prNumber: 99,
        headRef: fixture.headRef,
        expectedHeadSha: fixture.headSha,
        targetPackages: ['e2e'],
        files: plan.normalizedFiles,
        deletedPaths: plan.normalizedDeletes,
      },
    });
    expect(cliDryRun.status).toBe(0);
    expect(cliDryRun.stdout).toContain('[dry-run] 検証成功:');
    expect(
      readFileSync(join(fixture.prDir, '.agents/skills/e2e/reference'), 'utf8'),
    ).toBe('legacy reference file\n');

    // Helper dryRun succeeds without mutating the working tree
    expect(() =>
      validateAndApplySkillSyncPlan({
        rootDir: fixture.prDir,
        ...plan,
        dryRun: true,
      }),
    ).not.toThrow();
    expect(
      lstatSync(join(fixture.prDir, '.agents/skills/e2e/reference')).isFile(),
    ).toBe(true);

    // Real apply replaces the regular file with the directory and writes both files with mode 0644
    validateAndApplySkillSyncPlan({
      rootDir: fixture.prDir,
      ...plan,
      dryRun: false,
    });

    const dirStat = lstatSync(
      join(fixture.prDir, '.agents/skills/e2e/reference'),
    );
    expect(dirStat.isDirectory()).toBe(true);
    expect(dirStat.isSymbolicLink()).toBe(false);
    expect(
      readFileSync(
        join(fixture.prDir, '.agents/skills/e2e/reference/commands.md'),
        'utf8',
      ),
    ).toBe('# commands\n');
    expect(
      readFileSync(
        join(fixture.prDir, '.agents/skills/e2e/reference/nested/guide.md'),
        'utf8',
      ),
    ).toBe('# nested guide\n');
    expect(
      lstatSync(join(fixture.prDir, '.agents/skills/e2e/reference/commands.md'))
        .mode & 0o777,
    ).toBe(0o644);
    expect(
      lstatSync(
        join(fixture.prDir, '.agents/skills/e2e/reference/nested/guide.md'),
      ).mode & 0o777,
    ).toBe(0o644);
  });

  it('replaces a fully deleted directory tree with a regular file (reverse replacement) in both dryRun and real apply', () => {
    const fixture = createApplyCliFixture((prDir) => {
      mkdirSync(join(prDir, '.agents/skills/e2e/reference/nested'), {
        recursive: true,
      });
      writeFileSync(
        join(prDir, '.agents/skills/e2e/reference/commands.md'),
        '# old commands\n',
        'utf8',
      );
      writeFileSync(
        join(prDir, '.agents/skills/e2e/reference/nested/old.md'),
        '# old nested\n',
        'utf8',
      );
    });
    const plan = buildValidatedPlan({
      files: [
        {
          kind: 'file',
          path: '.agents/skills/e2e/reference',
          content: '# flat reference\n',
        },
      ],
      deletedPaths: [
        '.agents/skills/e2e/reference/commands.md',
        '.agents/skills/e2e/reference/nested/old.md',
      ],
    });

    // CLI --dry-run succeeds without mutating the working tree
    const cliDryRun = runApplyCli({
      ...fixture,
      bundle: {
        version: BUNDLE_VERSION,
        prNumber: 99,
        headRef: fixture.headRef,
        expectedHeadSha: fixture.headSha,
        targetPackages: ['e2e'],
        files: plan.normalizedFiles,
        deletedPaths: plan.normalizedDeletes,
      },
    });
    expect(cliDryRun.status).toBe(0);
    expect(cliDryRun.stdout).toContain('[dry-run] 検証成功:');
    expect(
      lstatSync(
        join(fixture.prDir, '.agents/skills/e2e/reference'),
      ).isDirectory(),
    ).toBe(true);

    // Helper dryRun succeeds without mutating the working tree
    expect(() =>
      validateAndApplySkillSyncPlan({
        rootDir: fixture.prDir,
        ...plan,
        dryRun: true,
      }),
    ).not.toThrow();
    expect(
      existsSync(
        join(fixture.prDir, '.agents/skills/e2e/reference/commands.md'),
      ),
    ).toBe(true);

    // Real apply deletes all files, prunes empty dirs, and writes the regular file with mode 0644
    validateAndApplySkillSyncPlan({
      rootDir: fixture.prDir,
      ...plan,
      dryRun: false,
    });

    const fileStat = lstatSync(
      join(fixture.prDir, '.agents/skills/e2e/reference'),
    );
    expect(fileStat.isFile()).toBe(true);
    expect(fileStat.isSymbolicLink()).toBe(false);
    expect(fileStat.mode & 0o777).toBe(0o644);
    expect(
      readFileSync(join(fixture.prDir, '.agents/skills/e2e/reference'), 'utf8'),
    ).toBe('# flat reference\n');
  });

  it('rejects a symlink ancestor even when listed in deletedPaths, in both dryRun and real apply without side effects', () => {
    const externalDir = mkdtempSync(join(tmpdir(), 'apply-sync-ext-'));
    tempDirs.push(externalDir);
    const fixture = createApplyCliFixture((prDir) => {
      symlinkSync(externalDir, join(prDir, '.agents/skills/e2e/reference'));
    });
    const plan = buildValidatedPlan({
      files: [
        {
          kind: 'file',
          path: '.agents/skills/e2e/reference/commands.md',
          content: '# escaped\n',
        },
      ],
      deletedPaths: ['.agents/skills/e2e/reference'],
    });
    const expectedError =
      '中間ディレクトリがシンボリックリンクのため反映を中止しました: .agents/skills/e2e/reference';

    const cliDryRun = runApplyCli({
      ...fixture,
      bundle: {
        version: BUNDLE_VERSION,
        prNumber: 99,
        headRef: fixture.headRef,
        expectedHeadSha: fixture.headSha,
        targetPackages: ['e2e'],
        files: plan.normalizedFiles,
        deletedPaths: plan.normalizedDeletes,
      },
    });
    expect(cliDryRun.status).toBe(1);
    expect(cliDryRun.stderr).toContain(expectedError);

    for (const dryRun of [true, false]) {
      expect(() =>
        validateAndApplySkillSyncPlan({
          rootDir: fixture.prDir,
          ...plan,
          dryRun,
        }),
      ).toThrow(expectedError);
    }

    expect(
      lstatSync(
        join(fixture.prDir, '.agents/skills/e2e/reference'),
      ).isSymbolicLink(),
    ).toBe(true);
    expect(existsSync(join(externalDir, 'commands.md'))).toBe(false);
  });

  it('rejects writing beneath an existing regular file that is not listed in deletedPaths', () => {
    const fixture = createApplyCliFixture((prDir) => {
      writeFileSync(
        join(prDir, '.agents/skills/e2e/reference'),
        'untouched regular file\n',
        'utf8',
      );
    });
    const plan = buildValidatedPlan({
      files: [
        {
          kind: 'file',
          path: '.agents/skills/e2e/reference/commands.md',
          content: '# commands\n',
        },
      ],
      deletedPaths: [],
    });
    const expectedError =
      '中間パスがディレクトリではありません: .agents/skills/e2e/reference';

    for (const dryRun of [true, false]) {
      expect(() =>
        validateAndApplySkillSyncPlan({
          rootDir: fixture.prDir,
          ...plan,
          dryRun,
        }),
      ).toThrow(expectedError);
    }

    expect(
      readFileSync(join(fixture.prDir, '.agents/skills/e2e/reference'), 'utf8'),
    ).toBe('untouched regular file\n');
  });

  it('rejects overwriting an existing directory when an extra file, symlink, or empty directory remains outside deletedPaths', () => {
    // 1. Extra regular file not in deletedPaths (also verified via CLI --dry-run)
    const extraFileFixture = createApplyCliFixture((prDir) => {
      mkdirSync(join(prDir, '.agents/skills/e2e/reference'), {
        recursive: true,
      });
      writeFileSync(
        join(prDir, '.agents/skills/e2e/reference/commands.md'),
        '# old commands\n',
        'utf8',
      );
      writeFileSync(
        join(prDir, '.agents/skills/e2e/reference/extra.md'),
        'must remain\n',
        'utf8',
      );
    });
    const extraFilePlan = buildValidatedPlan({
      files: [
        {
          kind: 'file',
          path: '.agents/skills/e2e/reference',
          content: '# new flat reference\n',
        },
      ],
      deletedPaths: ['.agents/skills/e2e/reference/commands.md'],
    });
    const dirOverwriteError =
      '既存ディレクトリに削除対象外のファイルが残っているため上書きできません: .agents/skills/e2e/reference';

    const cliDryRun = runApplyCli({
      ...extraFileFixture,
      bundle: {
        version: BUNDLE_VERSION,
        prNumber: 99,
        headRef: extraFileFixture.headRef,
        expectedHeadSha: extraFileFixture.headSha,
        targetPackages: ['e2e'],
        files: extraFilePlan.normalizedFiles,
        deletedPaths: extraFilePlan.normalizedDeletes,
      },
    });
    expect(cliDryRun.status).toBe(1);
    expect(cliDryRun.stderr).toContain(dirOverwriteError);

    for (const dryRun of [true, false]) {
      expect(() =>
        validateAndApplySkillSyncPlan({
          rootDir: extraFileFixture.prDir,
          ...extraFilePlan,
          dryRun,
        }),
      ).toThrow(dirOverwriteError);
    }
    // Pre-check must abort before unlinking any planned delete
    expect(
      readFileSync(
        join(
          extraFileFixture.prDir,
          '.agents/skills/e2e/reference/commands.md',
        ),
        'utf8',
      ),
    ).toBe('# old commands\n');
    expect(
      readFileSync(
        join(extraFileFixture.prDir, '.agents/skills/e2e/reference/extra.md'),
        'utf8',
      ),
    ).toBe('must remain\n');

    // 2. Symlink inside existing directory (rejected even if listed in deletedPaths)
    const dirSymlinkFixture = createApplyCliFixture((prDir) => {
      mkdirSync(join(prDir, '.agents/skills/e2e/reference'), {
        recursive: true,
      });
      symlinkSync(
        '../SKILL.md',
        join(prDir, '.agents/skills/e2e/reference/link.md'),
      );
    });
    const dirSymlinkPlan = buildValidatedPlan({
      files: [
        {
          kind: 'file',
          path: '.agents/skills/e2e/reference',
          content: '# flat reference\n',
        },
      ],
      deletedPaths: ['.agents/skills/e2e/reference/link.md'],
    });
    for (const dryRun of [true, false]) {
      expect(() =>
        validateAndApplySkillSyncPlan({
          rootDir: dirSymlinkFixture.prDir,
          ...dirSymlinkPlan,
          dryRun,
        }),
      ).toThrow(dirOverwriteError);
    }
    expect(
      lstatSync(
        join(dirSymlinkFixture.prDir, '.agents/skills/e2e/reference/link.md'),
      ).isSymbolicLink(),
    ).toBe(true);

    // 3. Nested empty subdirectory alongside a deleted file (cannot be pruned by delete phase)
    const emptySubdirFixture = createApplyCliFixture((prDir) => {
      mkdirSync(join(prDir, '.agents/skills/e2e/reference/empty-sub'), {
        recursive: true,
      });
      writeFileSync(
        join(prDir, '.agents/skills/e2e/reference/commands.md'),
        '# old commands\n',
        'utf8',
      );
    });
    for (const dryRun of [true, false]) {
      expect(() =>
        validateAndApplySkillSyncPlan({
          rootDir: emptySubdirFixture.prDir,
          ...extraFilePlan,
          dryRun,
        }),
      ).toThrow(dirOverwriteError);
    }
    expect(
      existsSync(
        join(
          emptySubdirFixture.prDir,
          '.agents/skills/e2e/reference/commands.md',
        ),
      ),
    ).toBe(true);

    // 4. Direct symlink at file write target (never overwritten with a regular file)
    const targetSymlinkFixture = createApplyCliFixture((prDir) => {
      symlinkSync('SKILL.md', join(prDir, '.agents/skills/e2e/reference'));
    });
    const targetSymlinkPlan = buildValidatedPlan({
      files: [
        {
          kind: 'file',
          path: '.agents/skills/e2e/reference',
          content: '# overwrite attempt\n',
        },
      ],
      deletedPaths: [],
    });
    const symlinkTargetError =
      '既存エントリがシンボリックリンクのため上書きを中止しました: .agents/skills/e2e/reference';
    for (const dryRun of [true, false]) {
      expect(() =>
        validateAndApplySkillSyncPlan({
          rootDir: targetSymlinkFixture.prDir,
          ...targetSymlinkPlan,
          dryRun,
        }),
      ).toThrow(symlinkTargetError);
    }
    expect(
      lstatSync(
        join(targetSymlinkFixture.prDir, '.agents/skills/e2e/reference'),
      ).isSymbolicLink(),
    ).toBe(true);
    expect(
      readFileSync(
        join(targetSymlinkFixture.prDir, '.agents/skills/e2e/SKILL.md'),
        'utf8',
      ),
    ).toBe('# initial e2e\n');

    // 5. Delete-only plan targeting a symlink must also be rejected without unlinking
    const deleteSymlinkFixture = createApplyCliFixture((prDir) => {
      symlinkSync('SKILL.md', join(prDir, '.agents/skills/e2e/reference'));
    });
    const deleteSymlinkPlan = buildValidatedPlan({
      files: [],
      deletedPaths: ['.agents/skills/e2e/reference'],
    });
    const deleteSymlinkError =
      'シンボリックリンクは削除対象にできません: .agents/skills/e2e/reference';
    for (const dryRun of [true, false]) {
      expect(() =>
        validateAndApplySkillSyncPlan({
          rootDir: deleteSymlinkFixture.prDir,
          ...deleteSymlinkPlan,
          dryRun,
        }),
      ).toThrow(deleteSymlinkError);
    }
    expect(
      lstatSync(
        join(deleteSymlinkFixture.prDir, '.agents/skills/e2e/reference'),
      ).isSymbolicLink(),
    ).toBe(true);
  });
});
