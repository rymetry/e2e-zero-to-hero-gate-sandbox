import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  PINNED_PACKAGES,
  PINNED_VERSIONS,
  pinnedVersions,
} from './release-lock';

const RELEASE_LOCK: Record<string, string> = JSON.parse(
  readFileSync(
    new URL('../../tracking/release.lock.json', import.meta.url),
    'utf8',
  ),
);

const VALID_LOCK = {
  $comment: 'not a package',
  e2e: 'e2e@1.2.3',
  '@e2e-dev/web': '@e2e-dev/web@4.5.6',
  '@e2e-dev/core': '@e2e-dev/core@7.8.9',
  '@e2e-dev/acp': '@e2e-dev/acp@10.11.12',
};

describe('pinnedVersions', () => {
  it('returns the version of each pinned package from its lock tag', () => {
    expect(pinnedVersions(VALID_LOCK)).toEqual({
      e2e: '1.2.3',
      '@e2e-dev/web': '4.5.6',
      '@e2e-dev/core': '7.8.9',
    });
  });

  it('accepts multi-digit version numbers', () => {
    expect(pinnedVersions({ ...VALID_LOCK, e2e: 'e2e@10.20.30' }).e2e).toBe(
      '10.20.30',
    );
  });

  it.each([
    ['a missing package', undefined],
    ['the tag of another package', '@e2e-dev/acp@4.5.6'],
    ['a prerelease', '@e2e-dev/web@4.5.6-beta.1'],
    ['a version with a prefix', '@e2e-dev/web@v4.5.6'],
    ['a version without the patch number', '@e2e-dev/web@4.5'],
    ['a bare version', '4.5.6'],
    ['a tag on a later line of the value', 'note\n@e2e-dev/web@4.5.6'],
  ])('rejects %s', (_, webTag) => {
    const lock: Record<string, string> = { ...VALID_LOCK };
    if (webTag === undefined) delete lock['@e2e-dev/web'];
    else lock['@e2e-dev/web'] = webTag;

    expect(() => pinnedVersions(lock)).toThrow(
      `tracking/release.lock.json: "@e2e-dev/web" must be a stable tag like "@e2e-dev/web@1.2.3", got ${JSON.stringify(webTag)}`,
    );
  });
});

describe('PINNED_VERSIONS', () => {
  it.each(PINNED_PACKAGES)(
    'holds the version of %s in tracking/release.lock.json',
    (name) => {
      expect(`${name}@${PINNED_VERSIONS[name]}`).toBe(RELEASE_LOCK[name]);
    },
  );
});
