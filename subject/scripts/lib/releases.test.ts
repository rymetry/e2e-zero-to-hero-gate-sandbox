import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { collectPages } from './pages.mjs';
import {
  docsTagChain,
  type GitHubRelease,
  packagesOf,
  parseTag,
  type Release,
  selectNewReleases,
  updateLock,
} from './releases.mjs';

const LOCK = {
  $comment: 'lock for tests',
  e2e: 'e2e@0.25.0',
  '@e2e-dev/web': '@e2e-dev/web@0.17.0',
};

function release(
  tag: string,
  overrides: Partial<GitHubRelease> = {},
): GitHubRelease {
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: `2026-11-30T00:00:00Z ${tag}`,
    html_url: `https://example.test/releases/${tag}`,
    body: `notes of ${tag}`,
    ...overrides,
  };
}

function selected(name: string, tag: string): Release {
  return {
    package: name,
    tag,
    publishedAt: `2026-11-30T00:00:00Z ${tag}`,
    url: `https://example.test/releases/${tag}`,
    notes: `notes of ${tag}`,
  };
}

describe('collectPages', () => {
  it('requests pages from 1 until a page comes back empty', () => {
    const pages = [['a', 'b'], ['c'], [], ['never']];
    const requested: number[] = [];

    const items = collectPages((page) => {
      requested.push(page);
      return pages[page - 1];
    });

    expect(items).toEqual(['a', 'b', 'c']);
    expect(requested).toEqual([1, 2, 3]);
  });
});

describe('parseTag', () => {
  it('splits scoped and unscoped stable tags into package and numeric version', () => {
    expect(parseTag('e2e@0.26.1')).toEqual({
      package: 'e2e',
      version: [0, 26, 1],
    });
    expect(parseTag('@e2e-dev/web@10.17.12')).toEqual({
      package: '@e2e-dev/web',
      version: [10, 17, 12],
    });
  });

  it.each([
    'e2e@0.27.0-beta.1',
    'e2e@0.27.0+build.5',
    'e2e@0.27',
    'e2e@0.27.0.1',
    'e2e@v0.27.0',
    'e2e',
    '@0.27.0',
    '0.27.0',
    'notes\ne2e@0.27.0',
  ])('rejects %s as not a stable package tag', (tag) => {
    expect(parseTag(tag)).toBeNull();
  });
});

describe('packagesOf', () => {
  it('lists the lock keys in order without metadata keys', () => {
    expect(packagesOf(LOCK)).toEqual(['e2e', '@e2e-dev/web']);
  });

  it('accepts every entry of the committed lock as a stable tag of its own package', () => {
    const lock = JSON.parse(
      readFileSync(
        new URL('../../tracking/release.lock.json', import.meta.url),
        'utf8',
      ),
    );
    const names = packagesOf(lock);

    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect(parseTag(lock[name])?.package).toBe(name);
    }
    expect(selectNewReleases(lock, [])).toEqual([]);
  });
});

describe('selectNewReleases', () => {
  it('returns the stable releases newer than the lock, grouped in lock order and sorted by numeric version', () => {
    const releases = [
      release('@e2e-dev/web@0.17.10'),
      release('e2e@1.0.0'),
      release('e2e@0.24.9'),
      release('e2e@0.26.1'),
      release('@e2e-dev/web@0.17.2'),
      release('e2e@0.25.0'),
      release('e2e@0.25.1'),
      release('e2e@0.26.0'),
      release('@e2e-dev/web@0.16.9'),
    ];

    expect(selectNewReleases(LOCK, releases)).toEqual([
      selected('e2e', 'e2e@0.25.1'),
      selected('e2e', 'e2e@0.26.0'),
      selected('e2e', 'e2e@0.26.1'),
      selected('e2e', 'e2e@1.0.0'),
      selected('@e2e-dev/web', '@e2e-dev/web@0.17.2'),
      selected('@e2e-dev/web', '@e2e-dev/web@0.17.10'),
    ]);
  });

  it('excludes drafts, prereleases, prerelease versions and packages outside the lock', () => {
    const releases = [
      release('e2e@0.26.0', { draft: true }),
      release('e2e@0.26.1', { prerelease: true }),
      release('e2e@0.27.0-beta.1'),
      release('@e2e-dev/eas@0.3.7'),
      release('e2e@0.26.2'),
    ];

    expect(selectNewReleases(LOCK, releases).map((entry) => entry.tag)).toEqual(
      ['e2e@0.26.2'],
    );
  });

  it('treats a missing release body as empty notes', () => {
    expect(
      selectNewReleases(LOCK, [release('e2e@0.26.0', { body: null })]),
    ).toEqual([{ ...selected('e2e', 'e2e@0.26.0'), notes: '' }]);
  });

  it('finds a release that only the second page lists', () => {
    const pages = [
      [release('@e2e-dev/web@0.17.1'), release('e2e@0.24.0')],
      [release('e2e@0.26.0')],
      [],
    ];

    const releases = selectNewReleases(
      LOCK,
      collectPages((page) => pages[page - 1]),
    );

    expect(releases.map((entry) => entry.tag)).toEqual([
      'e2e@0.26.0',
      '@e2e-dev/web@0.17.1',
    ]);
  });

  it.each([
    [{ ...LOCK, e2e: 'e2e@0.25' }, 'e2e'],
    [{ ...LOCK, '@e2e-dev/web': 'e2e@0.17.0' }, '@e2e-dev/web'],
  ])(
    'rejects a lock entry that is not a stable tag of its key',
    (lock, key) => {
      expect(() => selectNewReleases(lock, [])).toThrow(
        `tracking/release.lock.json の "${key}" を ${key}@x.y.z の形にしてください`,
      );
    },
  );
});

describe('docsTagChain', () => {
  it('starts at the locked e2e tag and follows the new e2e releases in order', () => {
    const releases = [
      selected('e2e', 'e2e@0.26.0'),
      selected('e2e', 'e2e@0.26.1'),
      selected('@e2e-dev/web', '@e2e-dev/web@0.17.2'),
    ];

    expect(docsTagChain(LOCK, releases)).toEqual([
      'e2e@0.25.0',
      'e2e@0.26.0',
      'e2e@0.26.1',
    ]);
  });

  it('is empty when no new e2e release exists', () => {
    expect(
      docsTagChain(LOCK, [selected('@e2e-dev/web', '@e2e-dev/web@0.17.2')]),
    ).toEqual([]);
  });
});

describe('updateLock', () => {
  it('moves only the package of the tag and keeps the key order', () => {
    const updated = updateLock(LOCK, '@e2e-dev/web@0.17.2');

    expect(Object.entries(updated)).toEqual([
      ['$comment', 'lock for tests'],
      ['e2e', 'e2e@0.25.0'],
      ['@e2e-dev/web', '@e2e-dev/web@0.17.2'],
    ]);
    expect(LOCK['@e2e-dev/web']).toBe('@e2e-dev/web@0.17.0');
  });

  it.each(['@e2e-dev/eas@0.3.7', 'e2e@0.27.0-beta.1', undefined])(
    'rejects %s',
    (tag) => {
      expect(() => updateLock(LOCK, tag as string)).toThrow(
        '--update には e2e@x.y.z / @e2e-dev/web@x.y.z の形のタグを渡してください',
      );
    },
  );
});
