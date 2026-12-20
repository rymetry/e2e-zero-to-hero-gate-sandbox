/**
 * @template T
 * @param {(page: number) => T[]} fetchPage
 * @returns {T[]}
 */
export function collectPages(fetchPage) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const batch = fetchPage(page);
    if (batch.length === 0) return items;
    items.push(...batch);
  }
}
