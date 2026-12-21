import releaseLock from '../../tracking/release.lock.json';

export const PINNED_PACKAGES = [
  'e2e',
  '@e2e-dev/web',
  '@e2e-dev/core',
] as const;

export type PinnedPackage = (typeof PINNED_PACKAGES)[number];

const STABLE_TAG = /^(.+)@(\d+\.\d+\.\d+)$/;

export function pinnedVersions(
  lock: Readonly<Record<string, string>>,
): Readonly<Record<PinnedPackage, string>> {
  return Object.fromEntries(
    PINNED_PACKAGES.map((name) => {
      const match = STABLE_TAG.exec(lock[name]);
      if (match?.[1] !== name) {
        throw new Error(
          `tracking/release.lock.json: "${name}" must be a stable tag like "${name}@1.2.3", got ${JSON.stringify(lock[name])}`,
        );
      }
      return [name, match[2]];
    }),
  ) as Record<PinnedPackage, string>;
}

export const PINNED_VERSIONS = pinnedVersions(releaseLock);
