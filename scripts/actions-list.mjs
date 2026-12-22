import { parseStrictIsoMs } from './lib/release-shared.mjs';

const RUN_SEARCH_LIMIT = 1000;
const RUN_LIST_LIMIT = 40_000;
// GITHUB_TOKEN の通常枠 1,000 回/時を履歴の読み取りだけで使い切らない。
const HISTORY_REQUEST_LIMIT = 800;

export class InvalidActionsListError extends Error {}

class ActionsCountMismatch extends InvalidActionsListError {}

// 状態で絞り込んだ一覧は同じ応答内でも件数がずれることがある。異なる取得結果は混ぜない。
function readRuns(read, warn) {
  const attempts = 3;
  for (let attempt = 1; ; attempt++) {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof ActionsCountMismatch)) throw error;
      const message = `${error.message} (attempt=${attempt}/${attempts})`;
      if (attempt === attempts)
        throw new InvalidActionsListError(message, { cause: error });
      warn(`${message}。先頭から再取得します`);
    }
  }
}

/**
 * @param {(page: number) => any} fetchPage
 * @param {'workflow_runs' | 'jobs' | 'check_runs'} key
 * @param {string} label
 * @param {(line: string) => void} [warn]
 */
export function fetchCompleteActionsList(
  fetchPage,
  key,
  label,
  warn = console.warn,
) {
  if (key !== 'workflow_runs') return readPages(fetchPage, key, label).items;
  return readRuns(() => {
    const { items, count } = readPages(fetchPage, key, label, RUN_SEARCH_LIMIT);
    if (count >= RUN_SEARCH_LIMIT)
      throw new InvalidActionsListError(
        `${label}が検索上限に達しました (total_count=${count})`,
      );
    return items;
  }, warn);
}

function readPages(
  fetchPage,
  key,
  label,
  limit = Infinity,
  validate = undefined,
) {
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
    const count = response.total_count;
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new InvalidActionsListError(
        `${label}の total_count が不正です (page=${page})`,
      );
    }
    if (key === 'workflow_runs' && entries.length > 100)
      throw new InvalidActionsListError(
        `${label}が 1 ページの上限を超えています (page=${page})`,
      );
    const countChanged = totalCount !== null && count !== totalCount;
    // 総件数が変わると前ページの末尾が再掲され得る。同じ応答内の重複は常に拒否する。
    const pageIds = countChanged && key === 'workflow_runs' ? new Set() : ids;
    for (const item of entries) {
      if (
        !Number.isSafeInteger(item?.id) ||
        item.id < 1 ||
        pageIds.has(item.id)
      ) {
        throw new InvalidActionsListError(
          `${label}の ID が不正または重複しています (page=${page})`,
        );
      }
      validate?.(item);
      pageIds.add(item.id);
      items.push(item);
    }
    if (countChanged) {
      throw new ActionsCountMismatch(
        `${label}の total_count が変化しました (page=${page}, expected=${totalCount}, actual=${count}, fetched=${items.length})`,
      );
    }
    totalCount = count;
    if (
      items.length > count ||
      (entries.length < 100 && items.length !== count)
    ) {
      throw new ActionsCountMismatch(
        `${label}の取得件数が total_count と一致しません (page=${page}, expected=${count}, actual=${items.length})`,
      );
    }
    if (entries.length < 100 || count >= limit) return { items, count };
  }
}

/**
 * @param {(page: number, created: string | null) => any} fetchPage
 * @param {{sourceRunId: number, self: number, now: () => string, warn: (line: string) => void}} options
 */
export function findRecoveryRun(fetchPage, { sourceRunId, self, now, warn }) {
  const label = 'RECOVERY_SOURCE_RUN: 復旧時の実行一覧';
  const iso = (second) =>
    new Date(second * 1000).toISOString().replace('.000Z', 'Z');
  let calls = 0;
  return readRuns(() => {
    const ids = new Set();
    let recoveryRun;
    function scan(from, to, unfiltered = false) {
      const created = unfiltered ? null : `${iso(from)}..${iso(to)}`;
      const limit = unfiltered ? RUN_LIST_LIMIT : RUN_SEARCH_LIMIT;
      const { items, count } = readPages(
        (page) => {
          if (++calls > HISTORY_REQUEST_LIMIT)
            throw new InvalidActionsListError(
              `${label}の取得上限 ${HISTORY_REQUEST_LIMIT} 回に達しました`,
            );
          return fetchPage(page, created);
        },
        'workflow_runs',
        label,
        limit,
        (run) => {
          if (run.id === sourceRunId)
            throw new InvalidActionsListError(
              'RECOVERY_SOURCE_RUN: 実行元の削除を確認できません',
            );
          if (ids.has(run.id))
            throw new InvalidActionsListError(
              `${label}の異なる区間で ID が重複しています`,
            );
          if (!unfiltered) {
            const ms = parseStrictIsoMs(run.created_at);
            if (ms === null || ms < from * 1000 || ms >= (to + 1) * 1000)
              throw new InvalidActionsListError(
                `${label}の created_at が不正または区間外です`,
              );
          }
        },
      );
      if (count < limit) {
        for (const run of items) {
          ids.add(run.id);
          if (run.id === self) recoveryRun = run;
        }
        return;
      }

      // GitHub の created は秒単位で両端を含む。上限ちょうどの総数は打ち切りと区別できない。
      if (from >= to)
        throw new InvalidActionsListError(
          `${label}が 1 秒間で検索上限に達しました`,
        );
      const before = ids.size;
      const mid = Math.floor((from + to) / 2);
      scan(from, mid);
      scan(mid + 1, to);
      if (items.some((run) => !ids.has(run.id)))
        throw new InvalidActionsListError(
          `${label}の区間分割で ID が欠落しています`,
        );
      const actual = ids.size - before;
      if (actual < count || (actual > count && count !== limit))
        throw new ActionsCountMismatch(
          `${label}の区間合計が total_count と一致しません (page=1, expected=${count}, actual=${actual})`,
        );
    }
    scan(0, Math.floor(Date.parse(now()) / 1000), true);
    return recoveryRun;
  }, warn);
}
