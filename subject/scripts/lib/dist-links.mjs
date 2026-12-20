/**
 * @typedef {{
 *   readonly sourceFile: string,
 *   readonly href: string,
 *   readonly kind: 'unknown-route' | 'missing-anchor' | 'hash-on-asset' | 'invalid-anchor' | 'relative-path',
 *   readonly detail: string,
 * }} DistLinkIssue
 *
 * @typedef {{
 *   readonly pages: number,
 *   readonly internalLinks: number,
 *   readonly samePageAnchors: number,
 *   readonly issues: readonly DistLinkIssue[],
 * }} DistLinkReport
 */

const NON_CONTENT_BLOCKS =
  /<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>|<!--[\s\S]*?-->/gi;
const ELEMENT_ID_PATTERN = /<[a-zA-Z][^>]*?\sid=(?:"([^"]+)"|'([^']+)')/g;
const LINK_HREF_PATTERN = /<(?:a|link)\b[^>]*?\shref=(?:"([^"]+)"|'([^']+)')/gi;
const SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/** @param {string} value */
function decodeHtmlAmp(value) {
  return value.replace(/&amp;/g, '&');
}

/** @param {string} rawHash */
function decodeHash(rawHash) {
  try {
    return decodeURIComponent(rawHash);
  } catch {
    return null;
  }
}

/** @param {string} relativeHtmlPath */
export function distHtmlRoute(relativeHtmlPath) {
  if (relativeHtmlPath === 'index.html') return '/';
  if (relativeHtmlPath.endsWith('/index.html')) {
    return `/${relativeHtmlPath.slice(0, -'index.html'.length)}`;
  }
  return `/${relativeHtmlPath}`;
}

/** @param {string} html */
function stripNonContentHtml(html) {
  return html.replace(NON_CONTENT_BLOCKS, '');
}

/**
 * @param {ReadonlyMap<string, string>} htmlByRelPath
 * @param {ReadonlySet<string>} assetRelPaths
 * @returns {DistLinkReport}
 */
export function checkDistLinks(htmlByRelPath, assetRelPaths) {
  /** @type {Map<string, { relPath: string, stripped: string, ids: Set<string> }>} */
  const pagesByRoute = new Map();

  for (const [relPath, rawHtml] of htmlByRelPath) {
    const stripped = stripNonContentHtml(rawHtml);
    const ids = new Set();
    for (const match of stripped.matchAll(ELEMENT_ID_PATTERN)) {
      ids.add(decodeHtmlAmp(match[1] ?? match[2]));
    }
    pagesByRoute.set(distHtmlRoute(relPath), { relPath, stripped, ids });
  }

  /** @type {DistLinkIssue[]} */
  const issues = [];
  let internalLinks = 0;
  let samePageAnchors = 0;

  for (const page of pagesByRoute.values()) {
    for (const match of page.stripped.matchAll(LINK_HREF_PATTERN)) {
      const rawHref = decodeHtmlAmp(match[1] ?? match[2]);
      if (SCHEME_PREFIX.test(rawHref) || rawHref.startsWith('//')) {
        continue;
      }

      if (!rawHref.startsWith('/') && !rawHref.startsWith('#')) {
        internalLinks += 1;
        issues.push({
          sourceFile: page.relPath,
          href: rawHref,
          kind: 'relative-path',
          detail: `relative href ${rawHref} must start with / or #`,
        });
        continue;
      }

      const hashIndex = rawHref.indexOf('#');
      const rawPath = hashIndex === -1 ? rawHref : rawHref.slice(0, hashIndex);
      const rawHash = hashIndex === -1 ? '' : rawHref.slice(hashIndex + 1);
      const decoded = decodeHash(rawHash);

      if (rawPath === '') {
        samePageAnchors += 1;
        if (decoded === null) {
          issues.push({
            sourceFile: page.relPath,
            href: rawHref,
            kind: 'invalid-anchor',
            detail: `malformed percent-encoding in #${rawHash}`,
          });
        } else if (!page.ids.has(decoded)) {
          issues.push({
            sourceFile: page.relPath,
            href: rawHref,
            kind: 'missing-anchor',
            detail: `same-page anchor #${decoded} not found in ${page.relPath}`,
          });
        }
        continue;
      }

      internalLinks += 1;
      const queryIndex = rawPath.indexOf('?');
      const targetPath =
        queryIndex === -1 ? rawPath : rawPath.slice(0, queryIndex);

      const targetPage = pagesByRoute.get(targetPath);
      if (targetPage) {
        if (decoded === null) {
          issues.push({
            sourceFile: page.relPath,
            href: rawHref,
            kind: 'invalid-anchor',
            detail: `malformed percent-encoding in #${rawHash}`,
          });
        } else if (decoded !== '' && !targetPage.ids.has(decoded)) {
          issues.push({
            sourceFile: page.relPath,
            href: rawHref,
            kind: 'missing-anchor',
            detail: `anchor #${decoded} not found on ${targetPath}`,
          });
        }
        continue;
      }

      const assetRel = targetPath.slice(1);
      if (assetRelPaths.has(assetRel)) {
        if (rawHash !== '') {
          issues.push({
            sourceFile: page.relPath,
            href: rawHref,
            kind: 'hash-on-asset',
            detail: `unexpected hash #${rawHash} on static asset ${targetPath}`,
          });
        }
        continue;
      }

      issues.push({
        sourceFile: page.relPath,
        href: rawHref,
        kind: 'unknown-route',
        detail: `target route or asset ${targetPath} not found in dist`,
      });
    }
  }

  return {
    pages: pagesByRoute.size,
    internalLinks,
    samePageAnchors,
    issues,
  };
}
