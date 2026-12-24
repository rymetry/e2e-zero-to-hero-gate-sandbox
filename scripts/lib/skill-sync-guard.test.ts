import { describe, expect, it } from 'vitest';
import {
  ALLOWED_SKILLS,
  buildSkillSyncSummaryLines,
  evaluatePostSyncCheck,
  isAllowedSkillFilePath,
  isSafeRelativePosixPath,
  type LiveDependabotPr,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  parseTargetPackages,
  type SkillSyncBundle,
  strictBase64ByteLength,
  validateSkillSyncBundle,
  validateSkillSyncBundleContent,
} from './skill-sync-guard.mjs';
import {
  allowedSkillsForPackages,
  allowedSymlinksForPackages,
} from './skill-sync-manifest.mjs';

const REPO = 'org/e2e-zero-to-hero';
const HEAD_SHA_1 = '1111111111111111111111111111111111111111';
const HEAD_SHA_2 = '2222222222222222222222222222222222222222';
const NEW_HEAD_SHA = '3333333333333333333333333333333333333333';

const HELLO_BASE64 = Buffer.from('hello world\n', 'utf8').toString('base64');
const SKILL_MD_BASE64 = Buffer.from('# Skill\n', 'utf8').toString('base64');
const LICENSE_BASE64 = Buffer.from('Apache-2.0\n', 'utf8').toString('base64');
const NOTICE_BASE64 = Buffer.from('Notice\n', 'utf8').toString('base64');

function makeLivePr(
  overrides: Partial<LiveDependabotPr> = {},
): LiveDependabotPr {
  return {
    number: 55,
    state: 'open',
    user: { login: 'dependabot[bot]' },
    headRef: 'dependabot/npm_and_yarn/mizchi/mutator-0.6.0',
    headSha: HEAD_SHA_1,
    headRepoFullName: REPO,
    ...overrides,
  };
}

function makeBundle(overrides: Partial<SkillSyncBundle> = {}): SkillSyncBundle {
  return {
    version: 1,
    prNumber: 55,
    headRef: 'dependabot/npm_and_yarn/mizchi/mutator-0.6.0',
    expectedHeadSha: HEAD_SHA_1,
    targetPackages: ['@mizchi/mutator'],
    files: [
      {
        kind: 'symlink',
        path: '.claude/skills/mutator',
        target: '../../.agents/skills/mutator',
      },
      {
        kind: 'file',
        path: '.agents/skills/mutator/SKILL.md',
        mode: '100644',
        contentBase64: HELLO_BASE64,
      },
      {
        kind: 'file',
        path: '.agents/skills/mutation-test-loop/SKILL.md',
        mode: '100644',
        contentBase64: SKILL_MD_BASE64,
      },
    ],
    deletedPaths: [
      '.agents/skills/mutator/old.md',
      '.agents/skills/mutation-test-loop/legacy.md',
    ],
    ...overrides,
  };
}

describe('manifest-derived constants, targetPackages parser, and path/base64 primitives', () => {
  it('matches skill names and allowed link paths from the manifest', () => {
    expect(ALLOWED_SKILLS).toEqual(allowedSkillsForPackages());
    expect(Object.keys(allowedSymlinksForPackages())).toEqual(
      ALLOWED_SKILLS.map((skill) => `.claude/skills/${skill}`),
    );
  });

  it('parses comma-separated TARGET_PACKAGES into manifest order and rejects empty or disallowed entries', () => {
    expect(parseTargetPackages('@mizchi/mutator')).toEqual(['@mizchi/mutator']);
    expect(parseTargetPackages('e2e')).toEqual(['e2e']);
    expect(parseTargetPackages(' e2e , @mizchi/mutator ')).toEqual([
      '@mizchi/mutator',
      'e2e',
    ]);
    expect(parseTargetPackages('e2e, e2e')).toEqual(['e2e']);

    for (const empty of [undefined, null, '', '   ']) {
      expect(() => parseTargetPackages(empty)).toThrow(
        'TARGET_PACKAGES はカンマ区切りで 1 件以上指定してください',
      );
    }

    for (const badSegment of ['e2e,', ',e2e', 'e2e,,@mizchi/mutator']) {
      expect(() => parseTargetPackages(badSegment)).toThrow(
        `TARGET_PACKAGES に空の要素が含まれています: ${badSegment}`,
      );
    }

    for (const disallowed of ['astro', '@e2e-dev/core', 'e2e,astro']) {
      expect(() => parseTargetPackages(disallowed)).toThrow(
        'TARGET_PACKAGES に許可対象外のパッケージが含まれています:',
      );
    }
  });

  it('accepts safe relative POSIX paths and rejects traversal, absolute, Windows, null, empty, and .git segments', () => {
    expect(isSafeRelativePosixPath('.agents/skills/mutator/SKILL.md')).toBe(
      true,
    );
    expect(isSafeRelativePosixPath('.claude/skills/mutator')).toBe(true);

    for (const bad of [
      '',
      '/etc/passwd',
      '.agents/skills/mutator/',
      '.agents/skills//mutator/SKILL.md',
      '.agents/skills/./mutator/SKILL.md',
      '.agents/skills/../mutator/SKILL.md',
      '../outside.txt',
      '.',
      '..',
      '.git/config',
      '.agents/skills/mutator/.git/hooks',
      '.agents/skills/mutator/.GIT/config',
      '.agents/skills/mutator/.gitattributes',
      '.agents/skills/mutator/.gitignore',
      '.agents/skills/mutator/.gitmodules',
      '.agents\\skills\\mutator\\SKILL.md',
      '.agents/skills/mutator/SKILL.md\0.txt',
      null,
    ]) {
      expect(isSafeRelativePosixPath(bad)).toBe(false);
    }
  });

  it('allows only files strictly inside manifest-approved skill directories (or an explicit subset)', () => {
    expect(isAllowedSkillFilePath('.agents/skills/mutator/SKILL.md')).toBe(
      true,
    );
    expect(
      isAllowedSkillFilePath('.agents/skills/mutator/references/guide.md'),
    ).toBe(true);
    expect(
      isAllowedSkillFilePath('.agents/skills/mutation-test-loop/LICENSE'),
    ).toBe(true);
    expect(isAllowedSkillFilePath('.agents/skills/e2e/SKILL.md')).toBe(true);
    expect(
      isAllowedSkillFilePath('.agents/skills/e2e/references/setup.md'),
    ).toBe(true);
    expect(isAllowedSkillFilePath('.agents/skills/e2e/NOTICE')).toBe(true);

    // Explicit subset rejects skills outside that subset.
    expect(
      isAllowedSkillFilePath(
        '.agents/skills/e2e/SKILL.md',
        allowedSkillsForPackages(['@mizchi/mutator']),
      ),
    ).toBe(false);
    expect(
      isAllowedSkillFilePath(
        '.agents/skills/mutator/SKILL.md',
        allowedSkillsForPackages(['e2e']),
      ),
    ).toBe(false);

    for (const disallowed of [
      '.agents/skills/mutator',
      '.agents/skills/mutation-test-loop',
      '.agents/skills/e2e',
      '.agents/skills/other-skill/SKILL.md',
      '.agents/skills/unit-integration-tests/SKILL.md',
      '.agents/other/mutator/SKILL.md',
      '.agents/hooks/self-test.sh',
      '.claude/skills/mutator/SKILL.md',
      '.claude/skills/e2e/SKILL.md',
      'tracking/release.lock.json',
      'scripts/apply-skill-sync.mjs',
      '.github/workflows/ci.yml',
      '.agents/skills/mutator/../other/SKILL.md',
    ]) {
      expect(isAllowedSkillFilePath(disallowed)).toBe(false);
    }
  });

  it('computes exact decoded byte lengths for strict RFC 4648 base64 and rejects malformed strings', () => {
    expect(strictBase64ByteLength('')).toBe(0);
    expect(strictBase64ByteLength(Buffer.from('a').toString('base64'))).toBe(1);
    expect(strictBase64ByteLength(Buffer.from('ab').toString('base64'))).toBe(
      2,
    );
    expect(strictBase64ByteLength(Buffer.from('abc').toString('base64'))).toBe(
      3,
    );
    expect(strictBase64ByteLength(Buffer.from('abcd').toString('base64'))).toBe(
      4,
    );

    for (const invalid of [
      null,
      123,
      'abc',
      'ab=c',
      'a===',
      '====',
      'YWJj\n',
      'YWJj ',
      'YWJ!',
      `!${HELLO_BASE64}`,
      'YWJj-_==',
    ]) {
      expect(strictBase64ByteLength(invalid)).toBeNull();
    }
  });
});

describe('validateSkillSyncBundle', () => {
  it('validates and deterministically sorts files, symlinks, and deletes while computing totalBytes', () => {
    const res = validateSkillSyncBundle({
      bundle: makeBundle(),
      livePr: makeLivePr(),
      repoFullName: REPO,
    });

    expect(res).toEqual({
      ok: true,
      normalizedTargetPackages: ['@mizchi/mutator'],
      normalizedFiles: [
        {
          kind: 'file',
          path: '.agents/skills/mutation-test-loop/SKILL.md',
          mode: '100644',
          contentBase64: SKILL_MD_BASE64,
          byteLength: 8,
        },
        {
          kind: 'file',
          path: '.agents/skills/mutator/SKILL.md',
          mode: '100644',
          contentBase64: HELLO_BASE64,
          byteLength: 12,
        },
        {
          kind: 'symlink',
          path: '.claude/skills/mutator',
          target: '../../.agents/skills/mutator',
        },
      ],
      normalizedDeletes: [
        '.agents/skills/mutation-test-loop/legacy.md',
        '.agents/skills/mutator/old.md',
      ],
      totalBytes: 20,
    });
  });

  it('scopes allowed files, deletes, and symlinks strictly to targetPackages (mutator-only, e2e-only, and group PR)', () => {
    // e2e-only PR bundle writing SKILL.md, references/setup.md, LICENSE, NOTICE, and symlink SUCCEEDS.
    const e2eResult = validateSkillSyncBundle({
      bundle: makeBundle({
        targetPackages: ['e2e'],
        files: [
          {
            kind: 'file',
            path: '.agents/skills/e2e/SKILL.md',
            mode: '100644',
            contentBase64: SKILL_MD_BASE64,
          },
          {
            kind: 'file',
            path: '.agents/skills/e2e/references/setup.md',
            mode: '100644',
            contentBase64: HELLO_BASE64,
          },
          {
            kind: 'file',
            path: '.agents/skills/e2e/LICENSE',
            mode: '100644',
            contentBase64: LICENSE_BASE64,
          },
          {
            kind: 'file',
            path: '.agents/skills/e2e/NOTICE',
            mode: '100644',
            contentBase64: NOTICE_BASE64,
          },
          {
            kind: 'symlink',
            path: '.claude/skills/e2e',
            target: '../../.agents/skills/e2e',
          },
        ],
        deletedPaths: ['.agents/skills/e2e/references/old.md'],
      }),
      livePr: makeLivePr(),
      repoFullName: REPO,
      expectedTargetPackages: ['e2e'],
    });
    expect(e2eResult).toEqual({
      ok: true,
      normalizedTargetPackages: ['e2e'],
      normalizedFiles: [
        {
          kind: 'file',
          path: '.agents/skills/e2e/LICENSE',
          mode: '100644',
          contentBase64: LICENSE_BASE64,
          byteLength: 11,
        },
        {
          kind: 'file',
          path: '.agents/skills/e2e/NOTICE',
          mode: '100644',
          contentBase64: NOTICE_BASE64,
          byteLength: 7,
        },
        {
          kind: 'file',
          path: '.agents/skills/e2e/SKILL.md',
          mode: '100644',
          contentBase64: SKILL_MD_BASE64,
          byteLength: 8,
        },
        {
          kind: 'file',
          path: '.agents/skills/e2e/references/setup.md',
          mode: '100644',
          contentBase64: HELLO_BASE64,
          byteLength: 12,
        },
        {
          kind: 'symlink',
          path: '.claude/skills/e2e',
          target: '../../.agents/skills/e2e',
        },
      ],
      normalizedDeletes: ['.agents/skills/e2e/references/old.md'],
      totalBytes: 38,
    });

    // @mizchi/mutator-only PR bundle attempting to touch e2e files, symlink, or deletes is REJECTED.
    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          targetPackages: ['@mizchi/mutator'],
          files: [
            {
              kind: 'file',
              path: '.agents/skills/e2e/SKILL.md',
              mode: '100644',
              contentBase64: SKILL_MD_BASE64,
            },
          ],
          deletedPaths: [],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'DISALLOWED_FILE_PATH' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          targetPackages: ['@mizchi/mutator'],
          files: [
            {
              kind: 'symlink',
              path: '.claude/skills/e2e',
              target: '../../.agents/skills/e2e',
            },
          ],
          deletedPaths: [],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'DISALLOWED_SYMLINK_PATH' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          targetPackages: ['@mizchi/mutator'],
          files: [],
          deletedPaths: ['.agents/skills/e2e/SKILL.md'],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'DISALLOWED_DELETE_PATH' });

    // e2e-only PR bundle attempting to touch mutator files or symlink is REJECTED.
    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          targetPackages: ['e2e'],
          files: [
            {
              kind: 'file',
              path: '.agents/skills/mutator/SKILL.md',
              mode: '100644',
              contentBase64: HELLO_BASE64,
            },
          ],
          deletedPaths: [],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'DISALLOWED_FILE_PATH' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          targetPackages: ['e2e'],
          files: [
            {
              kind: 'symlink',
              path: '.claude/skills/mutator',
              target: '../../.agents/skills/mutator',
            },
          ],
          deletedPaths: [],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'DISALLOWED_SYMLINK_PATH' });

    // Group PR ['e2e', '@mizchi/mutator'] writing both packages SUCCEEDS and normalizes order.
    const groupResult = validateSkillSyncBundle({
      bundle: makeBundle({
        targetPackages: ['e2e', '@mizchi/mutator'],
        files: [
          {
            kind: 'file',
            path: '.agents/skills/e2e/SKILL.md',
            mode: '100644',
            contentBase64: SKILL_MD_BASE64,
          },
          {
            kind: 'file',
            path: '.agents/skills/mutator/SKILL.md',
            mode: '100644',
            contentBase64: HELLO_BASE64,
          },
          {
            kind: 'symlink',
            path: '.claude/skills/e2e',
            target: '../../.agents/skills/e2e',
          },
          {
            kind: 'symlink',
            path: '.claude/skills/mutator',
            target: '../../.agents/skills/mutator',
          },
        ],
        deletedPaths: [],
      }),
      livePr: makeLivePr(),
      repoFullName: REPO,
      expectedTargetPackages: ['@mizchi/mutator', 'e2e'],
    });
    expect(groupResult).toMatchObject({
      ok: true,
      normalizedTargetPackages: ['@mizchi/mutator', 'e2e'],
      totalBytes: 20,
    });

    // tracking/release.lock.json is ALWAYS rejected even in a full group PR.
    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          targetPackages: ['@mizchi/mutator', 'e2e'],
          files: [
            {
              kind: 'file',
              path: 'tracking/release.lock.json',
              mode: '100644',
              contentBase64: HELLO_BASE64,
            },
          ],
          deletedPaths: [],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'DISALLOWED_FILE_PATH' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          targetPackages: ['@mizchi/mutator', 'e2e'],
          files: [],
          deletedPaths: ['tracking/release.lock.json'],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'DISALLOWED_DELETE_PATH' });
  });

  it('rejects missing, invalid, duplicate, disallowed, or mismatched targetPackages', () => {
    expect(
      validateSkillSyncBundle({
        bundle: { ...makeBundle(), targetPackages: undefined },
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_TARGET_PACKAGES' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({ targetPackages: [] }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_TARGET_PACKAGES' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({ targetPackages: ['astro'] }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'DISALLOWED_TARGET_PACKAGE' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({ targetPackages: ['@e2e-dev/core'] }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'DISALLOWED_TARGET_PACKAGE' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({ targetPackages: ['e2e', 'e2e'] }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'DUPLICATE_TARGET_PACKAGE' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({ targetPackages: ['@mizchi/mutator'] }),
        livePr: makeLivePr(),
        repoFullName: REPO,
        expectedTargetPackages: ['e2e'],
      }),
    ).toMatchObject({ ok: false, code: 'TARGET_PACKAGES_MISMATCH' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({ targetPackages: ['@mizchi/mutator'] }),
        livePr: makeLivePr(),
        repoFullName: REPO,
        expectedTargetPackages: ['@mizchi/mutator', 'e2e'],
      }),
    ).toMatchObject({ ok: false, code: 'TARGET_PACKAGES_MISMATCH' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({ targetPackages: ['@mizchi/mutator'] }),
        livePr: makeLivePr(),
        repoFullName: REPO,
        expectedTargetPackages: [],
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_TARGET_PACKAGES' });
  });

  it('accepts the mutation-test-loop allowlisted symlink and delete-only bundles', () => {
    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          files: [
            {
              kind: 'symlink',
              path: '.claude/skills/mutation-test-loop',
              target: '../../.agents/skills/mutation-test-loop',
            },
          ],
          deletedPaths: [],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toEqual({
      ok: true,
      normalizedTargetPackages: ['@mizchi/mutator'],
      normalizedFiles: [
        {
          kind: 'symlink',
          path: '.claude/skills/mutation-test-loop',
          target: '../../.agents/skills/mutation-test-loop',
        },
      ],
      normalizedDeletes: [],
      totalBytes: 0,
    });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          files: [],
          deletedPaths: ['.agents/skills/mutator/removed.md'],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toEqual({
      ok: true,
      normalizedTargetPackages: ['@mizchi/mutator'],
      normalizedFiles: [],
      normalizedDeletes: ['.agents/skills/mutator/removed.md'],
      totalBytes: 0,
    });
  });

  it('rejects invalid version, PR context, non-open PR, non-dependabot author, fork PR, and metadata/head mismatches', () => {
    expect(
      validateSkillSyncBundle({
        bundle: { ...makeBundle(), version: 2 },
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_BUNDLE_VERSION' });

    expect(
      validateSkillSyncBundle({
        bundle: null,
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_BUNDLE_VERSION' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle(),
        livePr: null,
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_PR_CONTEXT' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle(),
        livePr: makeLivePr(),
        repoFullName: '   ',
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_PR_CONTEXT' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle(),
        livePr: makeLivePr({ state: 'closed' }),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'PR_NOT_OPEN' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle(),
        livePr: makeLivePr({ user: { login: 'some-user' } }),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'UNAUTHORIZED_PR_AUTHOR' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle(),
        livePr: makeLivePr({ user: null }),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'UNAUTHORIZED_PR_AUTHOR' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle(),
        livePr: makeLivePr({ headRepoFullName: 'attacker/e2e-zero-to-hero' }),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'FORK_PR_DISALLOWED' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({ prNumber: 56 }),
        livePr: makeLivePr({ number: 55 }),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'PR_NUMBER_MISMATCH' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({ prNumber: 0 }),
        livePr: makeLivePr({ number: 0 }),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'PR_NUMBER_MISMATCH' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({ prNumber: 1 }),
        livePr: makeLivePr({ number: 1 }),
        repoFullName: REPO,
      }).ok,
    ).toBe(true);

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({ prNumber: 1.5 }),
        livePr: makeLivePr({ number: 1.5 }),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'PR_NUMBER_MISMATCH' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({ headRef: 'dependabot/other' }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'HEAD_REF_MISMATCH' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({ headRef: '   ' }),
        livePr: makeLivePr({ headRef: '   ' }),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'HEAD_REF_MISMATCH' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({ expectedHeadSha: 'not-a-sha' }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_HEAD_SHA' });

    for (const badSha of [`x${HEAD_SHA_1}`, `${HEAD_SHA_1}x`, 'SHORT']) {
      expect(
        validateSkillSyncBundle({
          bundle: makeBundle({ expectedHeadSha: badSha }),
          livePr: makeLivePr({ headSha: badSha }),
          repoFullName: REPO,
        }),
      ).toMatchObject({ ok: false, code: 'INVALID_HEAD_SHA' });
    }

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({ expectedHeadSha: HEAD_SHA_1 }),
        livePr: makeLivePr({ headSha: HEAD_SHA_2 }),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'HEAD_SHA_MISMATCH' });
  });

  it('rejects empty bundles, non-array schema fields, traversal paths, duplicates, overlaps, bad modes, bad kinds, and disallowed symlinks', () => {
    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({ files: [], deletedPaths: [] }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'EMPTY_BUNDLE' });

    expect(
      validateSkillSyncBundle({
        bundle: { ...makeBundle(), files: 'not-array' },
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_BUNDLE_SCHEMA' });

    expect(
      validateSkillSyncBundle({
        bundle: { ...makeBundle(), deletedPaths: 'not-array' },
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_BUNDLE_SCHEMA' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          files: [null as unknown as SkillSyncBundle['files'][number]],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_BUNDLE_SCHEMA' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          files: [
            {
              kind: 'file',
              path: '.agents/skills/mutator/../../evil.sh',
              mode: '100644',
              contentBase64: HELLO_BASE64,
            },
          ],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_PATH' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          deletedPaths: ['.agents/skills/mutator/../escape.md'],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_PATH' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          files: [
            {
              kind: 'file',
              path: '.github/workflows/ci.yml',
              mode: '100644',
              contentBase64: HELLO_BASE64,
            },
          ],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'DISALLOWED_FILE_PATH' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          deletedPaths: ['.agents/skills/unit-integration-tests/SKILL.md'],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'DISALLOWED_DELETE_PATH' });

    for (const mode of ['100755', '160000', '120000']) {
      expect(
        validateSkillSyncBundle({
          bundle: makeBundle({
            files: [
              {
                kind: 'file',
                path: '.agents/skills/mutator/run.sh',
                mode,
                contentBase64: HELLO_BASE64,
              },
            ],
          }),
          livePr: makeLivePr(),
          repoFullName: REPO,
        }),
      ).toMatchObject({ ok: false, code: 'DISALLOWED_FILE_MODE' });
    }

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          files: [
            {
              kind: 'file',
              path: '.agents/skills/mutator/SKILL.md',
              mode: '100644',
              contentBase64: 'not base64!',
            },
          ],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_BASE64' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          files: [
            {
              kind: 'symlink',
              path: '.agents/skills/mutator/escape',
              target: '/etc/passwd',
            },
          ],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'DISALLOWED_SYMLINK_PATH' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          files: [
            {
              kind: 'symlink',
              path: '.claude/skills/mutator',
              target: '../../scripts',
            },
          ],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'DISALLOWED_SYMLINK_TARGET' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          files: [
            {
              kind: 'submodule',
              path: '.agents/skills/mutator/sub',
              mode: '160000',
              contentBase64: '',
            } as unknown as SkillSyncBundle['files'][number],
          ],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'DISALLOWED_FILE_KIND' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          files: [
            {
              kind: 'file',
              path: '.agents/skills/mutator/SKILL.md',
              mode: '100644',
              contentBase64: HELLO_BASE64,
            },
            {
              kind: 'file',
              path: '.agents/skills/mutator/SKILL.md',
              mode: '100644',
              contentBase64: SKILL_MD_BASE64,
            },
          ],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'DUPLICATE_PATH' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          deletedPaths: [
            '.agents/skills/mutator/old.md',
            '.agents/skills/mutator/old.md',
          ],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'DUPLICATE_PATH' });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          files: [
            {
              kind: 'file',
              path: '.agents/skills/mutator/SKILL.md',
              mode: '100644',
              contentBase64: HELLO_BASE64,
            },
          ],
          deletedPaths: ['.agents/skills/mutator/SKILL.md'],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'OVERLAPPING_PATH' });
  });

  it('enforces exact per-file (256 KiB) and total (2 MiB) byte limits at the boundary', () => {
    const exactMaxFile = Buffer.alloc(MAX_FILE_BYTES, 0x61).toString('base64');
    const overMaxFile = Buffer.alloc(MAX_FILE_BYTES + 1, 0x61).toString(
      'base64',
    );

    const atFileLimit = validateSkillSyncBundle({
      bundle: makeBundle({
        files: [
          {
            kind: 'file',
            path: '.agents/skills/mutator/exact.txt',
            mode: '100644',
            contentBase64: exactMaxFile,
          },
        ],
        deletedPaths: [],
      }),
      livePr: makeLivePr(),
      repoFullName: REPO,
    });
    expect(atFileLimit).toMatchObject({ ok: true, totalBytes: 262144 });

    expect(
      validateSkillSyncBundle({
        bundle: makeBundle({
          files: [
            {
              kind: 'file',
              path: '.agents/skills/mutator/over.txt',
              mode: '100644',
              contentBase64: overMaxFile,
            },
          ],
          deletedPaths: [],
        }),
        livePr: makeLivePr(),
        repoFullName: REPO,
      }),
    ).toMatchObject({ ok: false, code: 'FILE_TOO_LARGE' });

    const eightMaxFiles = Array.from({ length: 8 }, (_, index) => ({
      kind: 'file' as const,
      path: `.agents/skills/mutator/part-${index}.txt`,
      mode: '100644',
      contentBase64: exactMaxFile,
    }));
    const atTotalLimit = validateSkillSyncBundle({
      bundle: makeBundle({ files: eightMaxFiles, deletedPaths: [] }),
      livePr: makeLivePr(),
      repoFullName: REPO,
    });
    expect(atTotalLimit).toMatchObject({
      ok: true,
      totalBytes: MAX_TOTAL_BYTES,
    });

    const overTotalLimit = validateSkillSyncBundle({
      bundle: makeBundle({
        files: [
          ...eightMaxFiles,
          {
            kind: 'file',
            path: '.agents/skills/mutator/one-extra-byte.txt',
            mode: '100644',
            contentBase64: Buffer.from('x').toString('base64'),
          },
        ],
        deletedPaths: [],
      }),
      livePr: makeLivePr(),
      repoFullName: REPO,
    });
    expect(overTotalLimit).toMatchObject({
      ok: false,
      code: 'BUNDLE_TOO_LARGE',
    });
  });
});

describe('evaluatePostSyncCheck', () => {
  it('filters strictly by newHeadSha, check name, and GitHub Actions App ID, never reusing old head runs', () => {
    const oldHeadPass = {
      id: 900,
      name: 'check',
      head_sha: HEAD_SHA_1,
      status: 'completed',
      conclusion: 'success',
      run_attempt: 1,
      details_url: 'https://github.com/org/repo/actions/runs/900',
      app: { id: 15368 },
    };
    const wrongName = {
      id: 901,
      name: 'other-check',
      head_sha: NEW_HEAD_SHA,
      status: 'completed',
      conclusion: 'success',
      run_attempt: 1,
      app: { id: 15368 },
    };
    const wrongApp = {
      id: 902,
      name: 'check',
      head_sha: NEW_HEAD_SHA,
      status: 'completed',
      conclusion: 'success',
      run_attempt: 1,
      app: { id: 99999 },
    };
    const missingApp = {
      id: 903,
      name: 'check',
      head_sha: NEW_HEAD_SHA,
      status: 'completed',
      conclusion: 'success',
      run_attempt: 1,
      app: null,
    };

    const shortNewHeadSha = NEW_HEAD_SHA.slice(0, 7);
    const missing = evaluatePostSyncCheck({
      newHeadSha: NEW_HEAD_SHA,
      checkRuns: [wrongApp],
    });
    expect(missing).toEqual({
      state: 'missing',
      runId: null,
      runAttempt: null,
      detailsUrl: null,
      manualSteps: [
        `新 head コミット ${shortNewHeadSha} に対する必須チェック "check"（App ID: 15368）が未起動です。`,
        `まず GitHub Actions 画面で新 head コミット ${shortNewHeadSha} に対する承認待ち・待機中の実行がないか確認し、存在する場合は承認して起動してください。`,
        `該当する実行がない場合は、同期前の既存ランを再実行せず（再実行は旧 SHA のままになります）、PR ブランチを対象に CI ワークフロー（.github/workflows/ci.yml）を workflow_dispatch で手動起動するか、PR をクローズして再オープンし、新 head コミット ${shortNewHeadSha} 上で "check" を実行してください。`,
      ],
    });
    expect(missing.manualSteps.join('\n')).not.toContain('手動の再実行');

    for (const row of [oldHeadPass, wrongName, missingApp]) {
      const result = evaluatePostSyncCheck({
        newHeadSha: NEW_HEAD_SHA,
        checkRuns: [row],
      });
      expect(result.state).toBe('unknown');
      expect(result.runId).toBeNull();
    }
    const invalidShaResult = evaluatePostSyncCheck({
      newHeadSha: 'invalid',
      checkRuns: [
        {
          id: 904,
          name: 'check',
          head_sha: 'invalid',
          status: 'completed',
          conclusion: 'success',
          app: { id: 15368 },
        },
      ],
    });
    expect(invalidShaResult.state).toBe('unknown');
    expect(invalidShaResult.manualSteps[0]).toContain('invalid');
  });

  it.each([
    { app: null },
    { app: undefined },
    { app: { id: 0 } },
    { app: { id: -1 } },
    { app: { id: 1.5 } },
    { app: { id: Number.MAX_SAFE_INTEGER + 1 } },
    { name: 'other' },
    { head_sha: HEAD_SHA_1 },
  ])(
    'does not reuse a success when a scoped check cannot be identified: %j',
    (patch) => {
      const success = {
        name: 'check',
        app: { id: 15368 },
        head_sha: NEW_HEAD_SHA,
        status: 'completed',
        conclusion: 'success',
        id: 101,
      };
      for (const id of [100, 102]) {
        const other = { ...success, conclusion: 'failure', id, ...patch };
        for (const checkRuns of [
          [success, other],
          [other, success],
        ]) {
          const result = evaluatePostSyncCheck({
            newHeadSha: NEW_HEAD_SHA,
            checkRuns,
          });
          expect(result).toEqual({
            state: 'unknown',
            runId: null,
            runAttempt: null,
            detailsUrl: null,
            manualSteps: [
              '新 head コミット ' +
                NEW_HEAD_SHA.slice(0, 7) +
                ' の必須チェック "check"（App ID: 15368）は確認不能です。GitHub Actions で対象 SHA、チェック名、App ID と最新の実行結果を照合してください。',
            ],
          });
        }
      }
    },
  );

  it('reports unknown for a malformed list or missing row instead of inferring a missing run', () => {
    for (const input of [null, {}, [null]]) {
      const checkRuns = input as unknown as Parameters<
        typeof evaluatePostSyncCheck
      >[0]['checkRuns'];
      expect(
        evaluatePostSyncCheck({ newHeadSha: NEW_HEAD_SHA, checkRuns }),
      ).toMatchObject({ state: 'unknown', runId: null });
    }
  });

  it('uses the highest matching check ID and ignores identified other apps', () => {
    const success = {
      name: 'check',
      app: { id: 15368 },
      head_sha: NEW_HEAD_SHA,
      status: 'completed',
      conclusion: 'success',
      id: 101,
    };
    const failure = { ...success, id: 102, conclusion: 'failure' };
    const other = { ...failure, id: 103, app: { id: 1 } };
    expect(
      evaluatePostSyncCheck({
        newHeadSha: NEW_HEAD_SHA,
        checkRuns: [other, success],
      }),
    ).toMatchObject({ state: 'passed', runId: 101 });
    expect(
      evaluatePostSyncCheck({
        newHeadSha: NEW_HEAD_SHA,
        checkRuns: [failure, success, other],
      }),
    ).toMatchObject({ state: 'failed', runId: 102 });
  });

  it('distinguishes passed, pending, action_required, and failed states and selects the latest matching run by id', () => {
    const firstAttemptActionRequired = {
      id: 1001,
      name: 'check',
      head_sha: NEW_HEAD_SHA,
      status: 'completed',
      conclusion: 'action_required',
      run_attempt: 1,
      details_url: 'https://github.com/org/repo/actions/runs/1001',
      app: { id: 15368 },
    };
    const secondAttemptPassed = {
      id: 1005,
      name: 'check',
      head_sha: NEW_HEAD_SHA,
      status: 'completed',
      conclusion: 'success',
      run_attempt: 2,
      html_url: 'https://github.com/org/repo/runs/1005',
      app: { id: 15368 },
    };

    expect(
      evaluatePostSyncCheck({
        newHeadSha: NEW_HEAD_SHA,
        checkRuns: [firstAttemptActionRequired, secondAttemptPassed],
      }),
    ).toEqual({
      state: 'passed',
      runId: 1005,
      runAttempt: 2,
      detailsUrl: 'https://github.com/org/repo/runs/1005',
      manualSteps: [],
    });

    const actionRequired = evaluatePostSyncCheck({
      newHeadSha: NEW_HEAD_SHA,
      checkRuns: [firstAttemptActionRequired],
    });
    expect(actionRequired).toEqual({
      state: 'action_required',
      runId: 1001,
      runAttempt: 1,
      detailsUrl: 'https://github.com/org/repo/actions/runs/1001',
      manualSteps: [
        `新 head コミット ${NEW_HEAD_SHA.slice(0, 7)} のチェック "check" が action_required で停止しています。`,
        'GitHub Actions の実行画面（https://github.com/org/repo/actions/runs/1001）で承認または再実行を行ってください。',
      ],
    });

    const actionRequiredNoUrl = evaluatePostSyncCheck({
      newHeadSha: NEW_HEAD_SHA,
      checkRuns: [
        {
          ...firstAttemptActionRequired,
          run_attempt: null,
          details_url: null,
          html_url: null,
        },
      ],
    });
    expect(actionRequiredNoUrl).toEqual({
      state: 'action_required',
      runId: 1001,
      runAttempt: null,
      detailsUrl: null,
      manualSteps: [
        `新 head コミット ${NEW_HEAD_SHA.slice(0, 7)} のチェック "check" が action_required で停止しています。`,
        'GitHub Actions の実行画面で該当ランを承認または再実行してください。',
      ],
    });

    const pending = evaluatePostSyncCheck({
      newHeadSha: NEW_HEAD_SHA,
      checkRuns: [
        {
          id: 1002,
          name: 'check',
          head_sha: NEW_HEAD_SHA,
          status: 'in_progress',
          conclusion: null,
          run_attempt: 1,
          details_url: 'https://github.com/org/repo/actions/runs/1002',
          app: { id: 15368 },
        },
      ],
    });
    expect(pending).toEqual({
      state: 'pending',
      runId: 1002,
      runAttempt: 1,
      detailsUrl: 'https://github.com/org/repo/actions/runs/1002',
      manualSteps: [],
    });

    const failed = evaluatePostSyncCheck({
      newHeadSha: NEW_HEAD_SHA,
      checkRuns: [
        {
          id: 1003,
          name: 'check',
          head_sha: NEW_HEAD_SHA,
          status: 'completed',
          conclusion: 'failure',
          run_attempt: 1,
          details_url: null,
          html_url: null,
          app: { id: 15368 },
        },
      ],
    });
    expect(failed).toEqual({
      state: 'failed',
      runId: 1003,
      runAttempt: 1,
      detailsUrl: null,
      manualSteps: [
        `新 head コミット ${NEW_HEAD_SHA.slice(0, 7)} のチェック "check" が failure で終了しました。`,
        '実行ログを確認し、原因を解消して再実行してください。',
      ],
    });

    const failedWithUrlAndNullConclusion = evaluatePostSyncCheck({
      newHeadSha: NEW_HEAD_SHA,
      checkRuns: [
        {
          id: 1004,
          name: 'check',
          head_sha: NEW_HEAD_SHA,
          status: 'completed',
          conclusion: null,
          run_attempt: 1,
          details_url: 'https://github.com/org/repo/actions/runs/1004',
          app: { id: 15368 },
        },
      ],
    });
    expect(failedWithUrlAndNullConclusion).toEqual({
      state: 'failed',
      runId: 1004,
      runAttempt: 1,
      detailsUrl: 'https://github.com/org/repo/actions/runs/1004',
      manualSteps: [
        `新 head コミット ${NEW_HEAD_SHA.slice(0, 7)} のチェック "check" が unknown で終了しました。`,
        '実行ログ（https://github.com/org/repo/actions/runs/1004）を確認し、原因を解消して再実行してください。',
      ],
    });
  });
});

describe('buildSkillSyncSummaryLines', () => {
  it('renders package-specific human review checklists for e2e, @mizchi/mutator, and grouped updates', () => {
    const passedCheck = {
      state: 'passed' as const,
      runId: 1005,
      runAttempt: 1,
      detailsUrl: 'https://github.com/org/repo/actions/runs/1005',
      manualSteps: [],
    };

    const e2eSummary = buildSkillSyncSummaryLines({
      targetPackages: ['e2e'],
      newHeadSha: NEW_HEAD_SHA,
      checkResult: passedCheck,
    }).join('\n');
    expect(e2eSummary).toContain('- 対象パッケージ: `e2e`');
    expect(e2eSummary).toContain(
      '- 実行 URL: https://github.com/org/repo/actions/runs/1005',
    );
    expect(e2eSummary).toContain('tracking/release.lock.json');
    expect(e2eSummary).toContain('pnpm release:diff');
    expect(e2eSummary).toContain('.agents/skills/e2e/');
    expect(e2eSummary).not.toContain('mutator.config.ts');
    expect(e2eSummary).not.toContain('### 手動対応手順');

    const mutatorSummary = buildSkillSyncSummaryLines({
      targetPackages: ['@mizchi/mutator'],
      newHeadSha: NEW_HEAD_SHA,
      requiredCheckName: 'custom-check',
      checkResult: {
        state: 'missing',
        runId: null,
        runAttempt: null,
        detailsUrl: null,
        manualSteps: ['CI を手動で再実行してください。'],
      },
    }).join('\n');
    expect(mutatorSummary).toContain('- 対象パッケージ: `@mizchi/mutator`');
    expect(mutatorSummary).toContain(
      '- 必須チェック (`custom-check`): `missing`',
    );
    expect(mutatorSummary).not.toContain('- 実行 URL:');
    expect(mutatorSummary).toContain('### 手動対応手順');
    expect(mutatorSummary).toContain('- CI を手動で再実行してください。');
    expect(mutatorSummary).toContain('mutator.config.ts');
    expect(mutatorSummary).toContain('pnpm mutate');
    expect(mutatorSummary).not.toContain('tracking/release.lock.json');

    const groupSummary = buildSkillSyncSummaryLines({
      targetPackages: ['@mizchi/mutator', 'e2e'],
      newHeadSha: NEW_HEAD_SHA,
      checkResult: passedCheck,
    }).join('\n');
    expect(groupSummary).toContain(
      '- 対象パッケージ: `@mizchi/mutator`, `e2e`',
    );
    expect(groupSummary).toContain('tracking/release.lock.json');
    expect(groupSummary).toContain('mutator.config.ts');

    const emptyReviewSummary = buildSkillSyncSummaryLines({
      targetPackages: [],
      newHeadSha: NEW_HEAD_SHA,
      checkResult: passedCheck,
    }).join('\n');
    expect(emptyReviewSummary).not.toContain('### 人手確認チェックリスト');
  });
});

describe('validateSkillSyncBundleContent', () => {
  it('validates bundle version and entries independently of live PR metadata', () => {
    expect(validateSkillSyncBundleContent(null)).toMatchObject({
      ok: false,
      code: 'INVALID_BUNDLE_VERSION',
    });
    expect(
      validateSkillSyncBundleContent({ ...makeBundle(), version: 2 }),
    ).toMatchObject({
      ok: false,
      code: 'INVALID_BUNDLE_VERSION',
    });

    const valid = validateSkillSyncBundleContent(makeBundle());
    expect(valid).toEqual({
      ok: true,
      normalizedTargetPackages: ['@mizchi/mutator'],
      normalizedFiles: [
        {
          kind: 'file',
          path: '.agents/skills/mutation-test-loop/SKILL.md',
          mode: '100644',
          contentBase64: SKILL_MD_BASE64,
          byteLength: 8,
        },
        {
          kind: 'file',
          path: '.agents/skills/mutator/SKILL.md',
          mode: '100644',
          contentBase64: HELLO_BASE64,
          byteLength: 12,
        },
        {
          kind: 'symlink',
          path: '.claude/skills/mutator',
          target: '../../.agents/skills/mutator',
        },
      ],
      normalizedDeletes: [
        '.agents/skills/mutation-test-loop/legacy.md',
        '.agents/skills/mutator/old.md',
      ],
      totalBytes: 20,
    });
  });
});
