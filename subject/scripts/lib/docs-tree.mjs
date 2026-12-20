/**
 * @typedef {{ path: string, type: string, sha: string }} TreeEntry
 * @typedef {{ tree: TreeEntry[], truncated: boolean }} GitTree
 * @typedef {Record<string, string>} DocsFiles
 * @typedef {{ added: string[], modified: string[], deleted: string[] }} DocsDiff
 * @typedef {{ chapters: Record<string, string[]>, pages: Record<string, string[]> }} DocsMap
 */

const TRACKED_PATH =
  /^docs\/(?:[^/]+\.mdx|docs\.json|(?:ci|examples|frameworks|guides|integrations|migrate|reference|snippets)\/.+)$/;

/** @param {string} path */
export function isTracked(path) {
  return TRACKED_PATH.test(path);
}

/** @param {string} path */
export function isPublicPage(path) {
  return (
    isTracked(path) &&
    path.endsWith('.mdx') &&
    !path.startsWith('docs/snippets/')
  );
}

/**
 * @param {string} tag
 * @param {(ref: string, recursive: boolean) => GitTree} getTree
 * @returns {DocsFiles}
 */
export function readDocsTree(tag, getTree) {
  const root = getTree(tag, true);
  const entries = root.truncated ? readDocsSubtree(tag, getTree) : root.tree;
  return Object.fromEntries(
    entries
      .filter((entry) => entry.type === 'blob' && isTracked(entry.path))
      .map((entry) => [entry.path, entry.sha]),
  );
}

/**
 * @param {string} tag
 * @param {(ref: string, recursive: boolean) => GitTree} getTree
 */
function readDocsSubtree(tag, getTree) {
  const docs = getTree(tag, false).tree.find((entry) => entry.path === 'docs');
  const subtree = docs && getTree(docs.sha, true);
  if (!subtree || subtree.truncated) {
    throw new Error(
      `${tag} の docs/ を Git Trees API から取り切れませんでした（truncated）。差分を出せないため中断します`,
    );
  }
  return subtree.tree.map((entry) => ({
    ...entry,
    path: `docs/${entry.path}`,
  }));
}

/**
 * @param {DocsFiles} before
 * @param {DocsFiles} after
 * @returns {DocsDiff}
 */
export function diffTrees(before, after) {
  return {
    added: Object.keys(after).filter((path) => !Object.hasOwn(before, path)),
    modified: Object.keys(after).filter(
      (path) => Object.hasOwn(before, path) && before[path] !== after[path],
    ),
    deleted: Object.keys(before).filter((path) => !Object.hasOwn(after, path)),
  };
}

/**
 * @param {string} path
 * @param {DocsMap} docsMap
 */
export function targetsFor(path, docsMap) {
  const chapters = Object.entries(docsMap.chapters)
    .filter(([, files]) => files.includes(path))
    .map(([chapter]) => chapter);
  const pages = Object.entries(docsMap.pages)
    .filter(([, files]) => files.includes(path))
    .map(([page]) => `/${page}/`);
  return [...chapters, ...pages];
}
