export class InvalidActionsListError extends Error {}

/**
 * @param {(page: number) => any} fetchPage
 * @param {'workflow_runs' | 'jobs' | 'check_runs'} key
 * @param {string} label
 */
export function fetchCompleteActionsList(fetchPage, key, label) {
  const items = [];
  const ids = new Set();
  let totalCount = null;
  for (let page = 1; ; page += 1) {
    const response = fetchPage(page);
    const entries = response?.[key];
    if (!Array.isArray(entries)) {
      throw new InvalidActionsListError(
        `${label}応答が配列ではありません (page=${page})`,
      );
    }
    if (key === 'check_runs' || Object.hasOwn(response, 'total_count')) {
      const count = response.total_count;
      if (
        !Number.isSafeInteger(count) ||
        count < 0 ||
        (totalCount !== null && count !== totalCount)
      ) {
        throw new InvalidActionsListError(
          `${label}の total_count が不正です (page=${page})`,
        );
      }
      totalCount = count;
    }
    for (const item of entries) {
      if (!Number.isSafeInteger(item?.id) || item.id < 1 || ids.has(item.id)) {
        throw new InvalidActionsListError(
          `${label}の ID が不正または重複しています (page=${page})`,
        );
      }
      ids.add(item.id);
      items.push(item);
    }
    if (totalCount !== null && items.length > totalCount) {
      throw new InvalidActionsListError(
        `${label}の取得件数が total_count を超えています`,
      );
    }
    if (entries.length < 100) {
      if (totalCount !== null && items.length !== totalCount) {
        throw new InvalidActionsListError(
          `${label}の取得件数が total_count と一致しません`,
        );
      }
      return items;
    }
  }
}
