/**
 * @typedef {{ tag_name: string, draft: boolean, prerelease: boolean, published_at: string, html_url: string, body: string | null }} GitHubRelease
 * @typedef {{ package: string, tag: string, publishedAt: string, url: string, notes: string }} Release
 * @typedef {Record<string, string>} ReleaseLock
 */

const STABLE_TAG = /^(.+)@(\d+)\.(\d+)\.(\d+)$/;
const DOCS_PACKAGE = 'e2e';

/** @param {string} tag */
export function parseTag(tag) {
  const match = STABLE_TAG.exec(tag);
  return match && { package: match[1], version: match.slice(2).map(Number) };
}

/**
 * @param {number[]} a
 * @param {number[]} b
 */
function compareVersions(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** @param {ReleaseLock} lock */
export function packagesOf(lock) {
  return Object.keys(lock).filter((key) => !key.startsWith('$'));
}

/**
 * @param {ReleaseLock} lock
 * @param {GitHubRelease[]} releases
 * @returns {Release[]}
 */
export function selectNewReleases(lock, releases) {
  const stable = releases
    .filter((release) => !release.draft && !release.prerelease)
    .map((release) => ({ release, parsed: parseTag(release.tag_name) }))
    .filter(({ parsed }) => parsed);
  return packagesOf(lock).flatMap((name) => {
    const locked = parseTag(lock[name]);
    if (locked?.package !== name) {
      throw new Error(
        `tracking/release.lock.json の "${name}" を ${name}@x.y.z の形にしてください`,
      );
    }
    return stable
      .filter(
        ({ parsed }) =>
          parsed.package === name &&
          compareVersions(parsed.version, locked.version) > 0,
      )
      .sort((a, b) => compareVersions(a.parsed.version, b.parsed.version))
      .map(({ release }) => ({
        package: name,
        tag: release.tag_name,
        publishedAt: release.published_at,
        url: release.html_url,
        notes: release.body ?? '',
      }));
  });
}

/**
 * @param {ReleaseLock} lock
 * @param {Release[]} releases
 */
export function docsTagChain(lock, releases) {
  const tags = releases
    .filter((release) => release.package === DOCS_PACKAGE)
    .map((release) => release.tag);
  return tags.length === 0 ? [] : [lock[DOCS_PACKAGE], ...tags];
}

/**
 * @param {ReleaseLock} lock
 * @param {string} tag
 * @returns {ReleaseLock}
 */
export function updateLock(lock, tag) {
  const packages = packagesOf(lock);
  const parsed = parseTag(tag);
  if (!parsed || !packages.includes(parsed.package)) {
    throw new Error(
      `--update には ${packages.map((name) => `${name}@x.y.z`).join(' / ')} の形のタグを渡してください`,
    );
  }
  return { ...lock, [parsed.package]: tag };
}
