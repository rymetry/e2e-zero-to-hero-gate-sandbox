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
import { SKILL_SYNC_MANIFEST } from './lib/skill-sync-manifest.mjs';
import { parseSyncSkillsArgs, syncSkills } from './sync-skills.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SYNC_CLI = resolve(HERE, 'sync-skills.mjs');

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
  mkdirSync(join(root, '.agents/skills/writing-unit-tests'), {
    recursive: true,
  });
  writeFileSync(
    join(root, '.agents/skills/writing-unit-tests/SKILL.md'),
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
        join(root, '.agents/skills/writing-unit-tests/SKILL.md'),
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
