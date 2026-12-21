import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPagefindInstance,
  createSearchController,
  isImeComposing,
  type PagefindModule,
  type PagefindResultData,
  resolveFocusTrapTarget,
  type SearchState,
  type SearchStateDiff,
} from './search-controller';

const EXPECTED_IDLE_MESSAGE =
  'キーワードを入力してサイト全体を検索できます（解答例のネタバレは検索対象外です）。';
const EXPECTED_SEARCHING_MESSAGE = '検索中...';
const EXPECTED_DEV_UNAVAILABLE_MESSAGE =
  '検索インデックスはビルド後（pnpm build）に有効になります。開発中はカリキュラムやエラーコード逆引きから探してください。';
const EXPECTED_LOAD_ERROR_MESSAGE =
  '検索インデックスの読み込みに失敗しました。時間をおいて再度お試しください。';
const EXPECTED_SEARCH_ERROR_MESSAGE =
  '検索中にエラーが発生しました。時間をおいて再度お試しください。';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHit(data: PagefindResultData) {
  return { data: vi.fn(async () => data) };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('isImeComposing', () => {
  it('returns true during composition via isComposing or Safari keyCode 229', () => {
    expect(isImeComposing({ isComposing: true })).toBe(true);
    expect(isImeComposing({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeComposing({ keyCode: 229 })).toBe(true);
  });

  it('returns false when not composing and keyCode is outside 229', () => {
    expect(isImeComposing({})).toBe(false);
    expect(isImeComposing({ isComposing: false, keyCode: 228 })).toBe(false);
    expect(isImeComposing({ isComposing: false, keyCode: 230 })).toBe(false);
    expect(isImeComposing({ isComposing: false, keyCode: 13 })).toBe(false);
  });
});

describe('createPagefindInstance', () => {
  it('calls createInstance and returns a validated PagefindModule', () => {
    const instance: PagefindModule = {
      search: vi.fn(async () => ({ results: [] })),
    };
    const createInstance = vi.fn(() => instance);

    expect(createPagefindInstance({ createInstance })).toBe(instance);
    expect(createInstance).toHaveBeenCalledTimes(1);
  });

  it('throws when module export is invalid or createInstance is missing', () => {
    for (const invalid of [
      null,
      undefined,
      'pagefind',
      123,
      {},
      { createInstance: 'nope' },
    ]) {
      expect(() => createPagefindInstance(invalid)).toThrow(
        'Invalid Pagefind module: createInstance is missing',
      );
    }
  });

  it('throws when createInstance returns an object without search()', () => {
    for (const badInstance of [
      null,
      undefined,
      'bad',
      42,
      {},
      { search: true },
    ]) {
      expect(() =>
        createPagefindInstance({ createInstance: () => badInstance }),
      ).toThrow('Invalid Pagefind instance: search is missing');
    }
  });
});

describe('resolveFocusTrapTarget', () => {
  const first = { id: 'first' };
  const middle = { id: 'middle' };
  const last = { id: 'last' };

  it('returns null when no focusable elements exist', () => {
    expect(resolveFocusTrapTarget([], null, false, false)).toBeNull();
    expect(resolveFocusTrapTarget([], null, true, true)).toBeNull();
  });

  it('pulls focus back into the modal when activeElement is outside', () => {
    expect(
      resolveFocusTrapTarget([first, middle, last], null, false, false),
    ).toBe(first);
    expect(
      resolveFocusTrapTarget([first, middle, last], null, false, true),
    ).toBe(last);
  });

  it('wraps only at first/last boundaries when focus is inside the modal', () => {
    const list = [first, middle, last];
    expect(resolveFocusTrapTarget(list, first, true, true)).toBe(last);
    expect(resolveFocusTrapTarget(list, first, true, false)).toBeNull();
    expect(resolveFocusTrapTarget(list, middle, true, false)).toBeNull();
    expect(resolveFocusTrapTarget(list, middle, true, true)).toBeNull();
    expect(resolveFocusTrapTarget(list, last, true, false)).toBe(first);
    expect(resolveFocusTrapTarget(list, last, true, true)).toBeNull();
  });

  it('keeps focus trapped on a single focusable element for both Tab directions', () => {
    expect(resolveFocusTrapTarget([first], first, true, false)).toBe(first);
    expect(resolveFocusTrapTarget([first], first, true, true)).toBe(first);
  });
});

describe('createSearchController', () => {
  it('starts closed with idle guidance, caches Pagefind across searches, and ignores redundant open/close', async () => {
    const preload = vi.fn(async () => {});
    const search = vi.fn(async (q: string) => ({
      results: [makeHit({ url: `/q/${q}/`, meta: { title: q } })],
    }));
    const loadPagefind = vi.fn(
      async (): Promise<PagefindModule> => ({
        preload,
        search,
      }),
    );
    const events: Array<{ state: SearchState; diff: SearchStateDiff }> = [];

    const controller = createSearchController({
      loadPagefind,
      onStateChange: (state, diff) => {
        events.push({ state, diff });
      },
    });

    expect(controller.getState()).toEqual({
      isOpen: false,
      query: '',
      statusMessage: EXPECTED_IDLE_MESSAGE,
      results: [],
      activeIndex: -1,
      expanded: false,
    });

    controller.close();
    expect(events).toHaveLength(0);

    controller.open();
    controller.open();
    await flushMicrotasks();

    expect(loadPagefind).toHaveBeenCalledTimes(1);
    expect(preload).toHaveBeenCalledTimes(1);
    expect(preload).toHaveBeenCalledWith('');
    expect(events).toEqual([
      {
        state: {
          isOpen: true,
          query: '',
          statusMessage: EXPECTED_IDLE_MESSAGE,
          results: [],
          activeIndex: -1,
          expanded: false,
        },
        diff: {
          openChanged: true,
          statusChanged: false,
          resultsChanged: false,
          activeChanged: false,
          expandedChanged: false,
          scrollActiveIntoView: false,
        },
      },
    ]);

    // デバウンス待機中に open() を再呼び出ししても即時実行しない
    controller.handleInput('first');
    controller.open();
    expect(search).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();

    controller.handleInput('second');
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();

    expect(loadPagefind).toHaveBeenCalledTimes(1);
    expect(preload).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledTimes(2);

    controller.close();
    controller.close();
    expect(events.at(-1)?.diff).toEqual({
      openChanged: true,
      statusChanged: false,
      resultsChanged: false,
      activeChanged: false,
      expandedChanged: true,
      scrollActiveIntoView: false,
    });
  });

  it('deduplicates concurrent Pagefind loads and supports modules without preload', async () => {
    const deferredLoad = createDeferred<PagefindModule>();
    const search = vi.fn(async () => ({
      results: [
        makeHit({
          url: '/chapters/02-locators/',
          meta: { title: '第2章 ロケータ' },
          excerpt: 'getByRole',
        }),
      ],
    }));
    const loadPagefind = vi.fn(() => deferredLoad.promise);

    const controller = createSearchController({ loadPagefind });
    controller.open();
    controller.handleInput('locator');
    await vi.advanceTimersByTimeAsync(150);

    expect(loadPagefind).toHaveBeenCalledTimes(1);

    deferredLoad.resolve({ search });
    await flushMicrotasks();

    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith('locator');
    expect(controller.getState().results).toEqual([
      {
        url: '/chapters/02-locators/',
        title: '第2章 ロケータ',
        excerpt: 'getByRole',
      },
    ]);
  });

  it('debounces at 150ms, trims queries, caps at 10 results, and emits accurate diffs', async () => {
    const hits = Array.from({ length: 11 }, (_, idx) =>
      makeHit(
        idx === 0
          ? {
              url: '/chapters/01/',
              meta: { title: '第1章' },
              excerpt: '<b>hit</b>',
            }
          : idx === 1
            ? { url: '/chapters/02/', meta: {} }
            : { url: `/chapters/${String(idx + 1).padStart(2, '0')}/` },
      ),
    );
    const search = vi.fn(async () => ({ results: hits }));
    const diffs: SearchStateDiff[] = [];
    const controller = createSearchController({
      loadPagefind: async () => ({ search }),
      onStateChange: (_state, diff) => {
        diffs.push(diff);
      },
    });

    controller.open();
    await flushMicrotasks();

    controller.handleInput('  locator  ');
    expect(controller.getState().statusMessage).toBe(
      EXPECTED_SEARCHING_MESSAGE,
    );
    expect(controller.getState().expanded).toBe(false);
    expect(diffs.at(-1)).toEqual({
      openChanged: false,
      statusChanged: true,
      resultsChanged: false,
      activeChanged: false,
      expandedChanged: false,
      scrollActiveIntoView: false,
    });

    await vi.advanceTimersByTimeAsync(149);
    expect(search).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();

    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith('locator');
    expect(hits[9].data).toHaveBeenCalledTimes(1);
    expect(hits[10].data).not.toHaveBeenCalled();

    const state = controller.getState();
    expect(state.statusMessage).toBe('11 件ヒット（上位 10 件を表示）');
    expect(state.results).toHaveLength(10);
    expect(state.results[0]).toEqual({
      url: '/chapters/01/',
      title: '第1章',
      excerpt: '<b>hit</b>',
    });
    expect(state.results[1]).toEqual({
      url: '/chapters/02/',
      title: '/chapters/02/',
      excerpt: '',
    });
    expect(state.activeIndex).toBe(-1);
    expect(state.expanded).toBe(true);
    expect(diffs.at(-1)).toEqual({
      openChanged: false,
      statusChanged: true,
      resultsChanged: true,
      activeChanged: false,
      expandedChanged: true,
      scrollActiveIntoView: false,
    });
  });

  it('deduplicates repeated searching updates, clears pending timer on empty input, and does not search on reopen', async () => {
    const search = vi.fn(async () => ({
      results: [makeHit({ url: '/chapters/03/', meta: { title: '第3章' } })],
    }));
    const onStateChange = vi.fn();

    const controller = createSearchController({
      loadPagefind: async () => ({ search }),
      onStateChange,
    });

    controller.open();
    await flushMicrotasks();
    expect(onStateChange).toHaveBeenCalledTimes(1);

    controller.handleInput('l');
    expect(onStateChange).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);

    controller.handleInput('lo');
    controller.handleInput('loc');
    expect(onStateChange).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    expect(controller.getState().query).toBe('loc');

    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith('loc');
    expect(onStateChange).toHaveBeenCalledTimes(3);

    controller.handleInput('temp');
    expect(vi.getTimerCount()).toBe(1);
    controller.handleInput('   ');
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(300);
    expect(search).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toEqual({
      isOpen: true,
      query: '',
      statusMessage: EXPECTED_IDLE_MESSAGE,
      results: [],
      activeIndex: -1,
      expanded: false,
    });

    controller.close();
    controller.open();
    await flushMicrotasks();
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('shows empty-match guidance and does not re-search on reopen after zero hits', async () => {
    const search = vi.fn(async () => ({ results: [] }));
    const controller = createSearchController({
      loadPagefind: async () => ({ search }),
    });

    controller.open();
    controller.handleInput('  missing-keyword  ');
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();

    expect(controller.getState().statusMessage).toBe(
      '「missing-keyword」に一致するページが見つかりませんでした。',
    );
    expect(controller.getState().results).toEqual([]);
    expect(controller.getState().expanded).toBe(false);

    controller.close();
    controller.open();
    await flushMicrotasks();
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('discards stale async responses across Pagefind load, search, rejection, and data resolution', async () => {
    const firstSearch = createDeferred<{
      results: Array<{ data: () => Promise<PagefindResultData> }>;
    }>();
    const secondSearch = createDeferred<{
      results: Array<{ data: () => Promise<PagefindResultData> }>;
    }>();
    const firstData = createDeferred<PagefindResultData>();
    const thirdSearch = createDeferred<{
      results: Array<{ data: () => Promise<PagefindResultData> }>;
    }>();

    let call = 0;
    const search = vi.fn(() => {
      call += 1;
      if (call === 1) return firstSearch.promise;
      if (call === 2) return secondSearch.promise;
      return thirdSearch.promise;
    });

    const controller = createSearchController({
      loadPagefind: async () => ({ search }),
    });

    controller.open();
    await flushMicrotasks();

    controller.handleInput('first');
    await vi.advanceTimersByTimeAsync(150);

    controller.handleInput('second');
    await vi.advanceTimersByTimeAsync(150);

    secondSearch.resolve({
      results: [{ data: () => firstData.promise }],
    });
    await flushMicrotasks();

    firstSearch.resolve({
      results: [makeHit({ url: '/stale/', meta: { title: 'Stale' } })],
    });
    await flushMicrotasks();
    expect(controller.getState().results).toEqual([]);

    controller.handleInput('third');
    await vi.advanceTimersByTimeAsync(150);

    thirdSearch.resolve({
      results: [makeHit({ url: '/fresh/', meta: { title: 'Fresh' } })],
    });
    await flushMicrotasks();

    firstData.resolve({ url: '/stale-data/', meta: { title: 'Stale Data' } });
    await flushMicrotasks();

    expect(controller.getState().results).toEqual([
      { url: '/fresh/', title: 'Fresh', excerpt: '' },
    ]);
    expect(controller.getState().statusMessage).toBe(
      '1 件ヒット（上位 1 件を表示）',
    );
  });

  it('discards stale search rejection and stale loadPagefind resolution after newer input', async () => {
    const loadDeferred = createDeferred<PagefindModule>();
    const staleRejectSearch = createDeferred<{
      results: Array<{ data: () => Promise<PagefindResultData> }>;
    }>();

    let searchCount = 0;
    const search = vi.fn(() => {
      searchCount += 1;
      if (searchCount === 1) return staleRejectSearch.promise;
      return Promise.resolve({
        results: [makeHit({ url: '/ok/', meta: { title: 'OK' } })],
      });
    });

    const controller = createSearchController({
      loadPagefind: () => loadDeferred.promise,
    });

    controller.open();
    controller.handleInput('before-clear');
    await vi.advanceTimersByTimeAsync(150);
    controller.handleInput('');

    loadDeferred.resolve({ search });
    await flushMicrotasks();
    expect(search).not.toHaveBeenCalled();
    expect(controller.getState().statusMessage).toBe(EXPECTED_IDLE_MESSAGE);

    controller.handleInput('will-reject');
    await vi.advanceTimersByTimeAsync(150);
    controller.handleInput('will-succeed');
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();

    staleRejectSearch.reject(new Error('network blip'));
    await flushMicrotasks();

    expect(controller.getState().statusMessage).toBe(
      '1 件ヒット（上位 1 件を表示）',
    );
    expect(controller.getState().results).toEqual([
      { url: '/ok/', title: 'OK', excerpt: '' },
    ]);
  });

  it('cancels pending debounce timer on close and resumes search on reopen without getting stuck', async () => {
    const search = vi.fn(async (q: string) => ({
      results: [makeHit({ url: `/q/${q}/`, meta: { title: `Result ${q}` } })],
    }));

    const controller = createSearchController({
      loadPagefind: async () => ({ search }),
    });

    controller.open();
    await flushMicrotasks();

    controller.handleInput('cache');
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(50);
    controller.close();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(500);
    expect(search).not.toHaveBeenCalled();
    expect(controller.getState().isOpen).toBe(false);
    expect(controller.getState().expanded).toBe(false);

    controller.open();
    await flushMicrotasks();

    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith('cache');
    expect(controller.getState().results).toEqual([
      { url: '/q/cache/', title: 'Result cache', excerpt: '' },
    ]);
    expect(controller.getState().expanded).toBe(true);

    controller.setActiveIndex(0, false);
    controller.close();
    expect(controller.getState().activeIndex).toBe(-1);
    expect(controller.getState().expanded).toBe(false);

    controller.open();
    await flushMicrotasks();
    expect(search).toHaveBeenCalledTimes(1);
    expect(controller.getState().expanded).toBe(true);
  });

  it('cancels in-flight search on close and re-runs cleanly when reopened', async () => {
    const firstFlight = createDeferred<{
      results: Array<{ data: () => Promise<PagefindResultData> }>;
    }>();
    const secondFlight = createDeferred<{
      results: Array<{ data: () => Promise<PagefindResultData> }>;
    }>();
    const staleHitData = vi.fn(async () => ({
      url: '/stale/',
      meta: { title: 'Stale' },
    }));

    let calls = 0;
    const search = vi.fn(() => {
      calls += 1;
      return calls === 1 ? firstFlight.promise : secondFlight.promise;
    });

    const controller = createSearchController({
      loadPagefind: async () => ({ search }),
    });

    controller.open();
    await flushMicrotasks();
    controller.handleInput('replay');
    await vi.advanceTimersByTimeAsync(150);

    controller.close();
    firstFlight.resolve({ results: [{ data: staleHitData }] });
    await flushMicrotasks();

    expect(staleHitData).not.toHaveBeenCalled();
    expect(controller.getState().results).toEqual([]);

    controller.open();
    secondFlight.resolve({
      results: [makeHit({ url: '/replay/', meta: { title: 'Replay' } })],
    });
    await flushMicrotasks();

    expect(controller.getState().results).toEqual([
      { url: '/replay/', title: 'Replay', excerpt: '' },
    ]);
    expect(controller.getState().expanded).toBe(true);
  });

  it('retries the next input when an older query was waiting on a failed index', async () => {
    const metadata = createDeferred<void>();
    const failedSearch = vi.fn(async () => ({ results: [] }));
    const destroy = vi.fn(async () => {});
    const loadPagefind = vi
      .fn<() => Promise<PagefindModule>>()
      .mockResolvedValueOnce({
        preload: () => metadata.promise,
        search: failedSearch,
        destroy,
      })
      .mockResolvedValue({
        search: async () => ({ results: [makeHit({ url: '/recovered/' })] }),
      });
    const controller = createSearchController({ loadPagefind });
    controller.open();
    controller.handleInput('loc');
    await vi.advanceTimersByTimeAsync(150);
    controller.handleInput('locator');
    metadata.reject(new Error('entry unavailable'));
    await flushMicrotasks();
    expect(controller.getState().statusMessage).toBe(
      EXPECTED_SEARCHING_MESSAGE,
    );
    expect(failedSearch).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(150);
    expect(controller.getState().results).toEqual([
      { url: '/recovered/', title: '/recovered/', excerpt: '' },
    ]);
    expect(loadPagefind).toHaveBeenCalledTimes(2);
  });

  it('disposes a broken instance on pf.search failure, waits for disposal before reloading, and recovers', async () => {
    const disposal = createDeferred<void>();
    const brokenDestroy = vi.fn(() => disposal.promise);
    const brokenSearch = vi.fn(async () => {
      throw new Error('Worker not initialized');
    });
    const recoveredSearch = vi.fn(async () => ({
      results: [
        makeHit({ url: '/after-worker-crash/', meta: { title: 'OK' } }),
      ],
    }));
    const loadPagefind = vi
      .fn<() => Promise<PagefindModule>>()
      .mockResolvedValueOnce({
        search: brokenSearch,
        destroy: brokenDestroy,
      })
      .mockResolvedValueOnce({
        search: recoveredSearch,
      });

    const controller = createSearchController({ loadPagefind });
    controller.open();
    await flushMicrotasks();
    expect(loadPagefind).toHaveBeenCalledTimes(1);

    controller.handleInput('crash');
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();

    expect(controller.getState().statusMessage).toBe(
      EXPECTED_SEARCH_ERROR_MESSAGE,
    );
    expect(brokenDestroy).toHaveBeenCalledTimes(1);

    // 破棄完了を待ってから次回ロードが走ることを検証する
    controller.handleInput('recover');
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    expect(loadPagefind).toHaveBeenCalledTimes(1);

    disposal.resolve();
    await flushMicrotasks();

    expect(loadPagefind).toHaveBeenCalledTimes(2);
    expect(recoveredSearch).toHaveBeenCalledTimes(1);
    expect(controller.getState().results).toEqual([
      { url: '/after-worker-crash/', title: 'OK', excerpt: '' },
    ]);
  });

  it('disposes a broken instance when item.data() fails during total, partial, or stale fetches and recovers on next search', async () => {
    const disposal = createDeferred<void>();
    const firstDestroy = vi.fn(() => disposal.promise);
    const secondDestroy = vi.fn(async () => {});
    const thirdDestroy = vi.fn(async () => {});
    const staleData = createDeferred<PagefindResultData>();

    const loadPagefind = vi
      .fn<() => Promise<PagefindModule>>()
      .mockResolvedValueOnce({
        search: async () => ({
          results: [
            {
              data: async () => {
                throw new Error('Worker failed, falling back to main thread');
              },
            },
          ],
        }),
        destroy: firstDestroy,
      })
      .mockResolvedValueOnce({
        search: async () => ({
          results: [
            makeHit({ url: '/partial-ok/', meta: { title: 'Partial OK' } }),
            {
              data: async () => {
                throw new Error('Worker failed, falling back to main thread');
              },
            },
          ],
        }),
        destroy: secondDestroy,
      })
      .mockResolvedValueOnce({
        search: async () => ({
          results: [{ data: () => staleData.promise }],
        }),
        destroy: thirdDestroy,
      })
      .mockResolvedValueOnce({
        search: async (q: string) => ({
          results: [makeHit({ url: `/fresh/${q}/`, meta: { title: q } })],
        }),
      });

    const controller = createSearchController({ loadPagefind });
    controller.open();
    await flushMicrotasks();

    // 候補詳細の全件失敗後に破棄完了を待ってから新インスタンスで復帰する
    controller.handleInput('all-fail');
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    expect(controller.getState().statusMessage).toBe(
      EXPECTED_SEARCH_ERROR_MESSAGE,
    );
    expect(firstDestroy).toHaveBeenCalledTimes(1);

    controller.handleInput('partial-fail');
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    expect(loadPagefind).toHaveBeenCalledTimes(1);

    disposal.resolve();
    await flushMicrotasks();
    expect(loadPagefind).toHaveBeenCalledTimes(2);
    expect(controller.getState().results).toEqual([
      { url: '/partial-ok/', title: 'Partial OK', excerpt: '' },
    ]);
    expect(secondDestroy).toHaveBeenCalledTimes(1);

    // 部分失敗後の次回検索は新インスタンスで実行される
    controller.handleInput('stale-data-fail');
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    expect(loadPagefind).toHaveBeenCalledTimes(3);

    // 新しい検索語を入力した後に古い候補詳細取得が失敗しても、壊れたインスタンスを破棄して次回検索で復帰する
    controller.handleInput('recovered');
    staleData.reject(new Error('Worker failed, falling back to main thread'));
    await flushMicrotasks();
    expect(controller.getState().statusMessage).toBe(
      EXPECTED_SEARCHING_MESSAGE,
    );
    expect(thirdDestroy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    expect(loadPagefind).toHaveBeenCalledTimes(4);
    expect(controller.getState().results).toEqual([
      { url: '/fresh/recovered/', title: 'recovered', excerpt: '' },
    ]);
  });

  it('disposes a broken instance once even when a stale pf.search rejects and ignores late failures from old instances', async () => {
    const firstBroken = createDeferred<{
      results: Array<{ data: () => Promise<PagefindResultData> }>;
    }>();
    const secondBroken = createDeferred<{
      results: Array<{ data: () => Promise<PagefindResultData> }>;
    }>();
    let brokenCall = 0;
    const brokenDestroy = vi.fn(async () => {
      throw new Error('destroy failed');
    });
    const healthySearch = vi.fn(async (q: string) => ({
      results: [makeHit({ url: `/healthy/${q}/`, meta: { title: q } })],
    }));

    const loadPagefind = vi
      .fn<() => Promise<PagefindModule>>()
      .mockResolvedValueOnce({
        search: () => {
          brokenCall += 1;
          return brokenCall === 1 ? firstBroken.promise : secondBroken.promise;
        },
        destroy: brokenDestroy,
      })
      .mockResolvedValueOnce({
        search: healthySearch,
      });

    const controller = createSearchController({ loadPagefind });
    controller.open();
    await flushMicrotasks();

    // 同一の壊れたインスタンス上で 2 件の検索を走らせた後、3 件目の入力へ移る
    controller.handleInput('q1');
    await vi.advanceTimersByTimeAsync(150);
    controller.handleInput('q2');
    await vi.advanceTimersByTimeAsync(150);
    controller.handleInput('q3');

    // 先行クエリの失敗で表示中ステータスを上書きせず、destroy() が失敗しても破棄を 1 回で終える
    firstBroken.reject(new Error('Worker crashed'));
    await flushMicrotasks();
    expect(controller.getState().statusMessage).toBe(
      EXPECTED_SEARCHING_MESSAGE,
    );
    expect(brokenDestroy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    expect(loadPagefind).toHaveBeenCalledTimes(2);
    expect(controller.getState().results).toEqual([
      { url: '/healthy/q3/', title: 'q3', excerpt: '' },
    ]);

    // 旧インスタンスの遅延失敗で、差し替え済みの正常インスタンスを破棄しない
    secondBroken.reject(new Error('late error from old worker'));
    await flushMicrotasks();
    expect(brokenDestroy).toHaveBeenCalledTimes(1);

    controller.handleInput('q4');
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    expect(loadPagefind).toHaveBeenCalledTimes(2);
    expect(controller.getState().results).toEqual([
      { url: '/healthy/q4/', title: 'q4', excerpt: '' },
    ]);
  });

  it('re-runs the current query on a fresh instance when a stale failure disposed the instance it was using', async () => {
    type SearchResponse = {
      results: Array<{ data: () => Promise<PagefindResultData> }>;
    };
    const staleSearch = createDeferred<SearchResponse>();
    const currentSearch = createDeferred<SearchResponse>();
    const firstDestroy = vi.fn(async () => {});
    const secondLoad = createDeferred<PagefindModule>();
    let firstCall = 0;

    const staleData = createDeferred<PagefindResultData>();
    const currentData = createDeferred<PagefindResultData>();
    const secondDestroy = vi.fn(async () => {});
    const thirdLoad = createDeferred<PagefindModule>();
    const secondSearch = vi.fn(async (q: string) => {
      const dataByQuery: Record<string, () => Promise<PagefindResultData>> = {
        q3: () => staleData.promise,
        q4: () => currentData.promise,
      };
      return {
        results: [
          dataByQuery[q]
            ? { data: dataByQuery[q] }
            : makeHit({ url: `/second/${q}/`, meta: { title: q } }),
        ],
      };
    });

    const loadPagefind = vi
      .fn<() => Promise<PagefindModule>>()
      .mockResolvedValueOnce({
        search: () => {
          firstCall += 1;
          return firstCall === 1 ? staleSearch.promise : currentSearch.promise;
        },
        destroy: firstDestroy,
      })
      .mockImplementationOnce(() => secondLoad.promise)
      .mockImplementationOnce(() => thirdLoad.promise);

    const statusHistory: string[] = [];
    const controller = createSearchController({
      loadPagefind,
      onStateChange: (state, diff) => {
        if (diff.statusChanged) {
          statusHistory.push(state.statusMessage);
        }
      },
    });
    controller.open();
    await flushMicrotasks();

    // pf.search: q1 の失敗で破棄されたインスタンス上の q2 も失敗するが、エラーを出さず作り直して再検索する
    controller.handleInput('q1');
    await vi.advanceTimersByTimeAsync(150);
    controller.handleInput('q2');
    await vi.advanceTimersByTimeAsync(150);
    staleSearch.reject(new Error('Worker crashed'));
    await flushMicrotasks();
    expect(firstDestroy).toHaveBeenCalledTimes(1);
    currentSearch.reject(new Error('Pagefind worker terminated'));
    await flushMicrotasks();

    // 再検索の待機中にエラー表示へ落ちず、開いたまま自動で新しい結果に到達する
    expect(statusHistory).toEqual([EXPECTED_SEARCHING_MESSAGE]);
    expect(loadPagefind).toHaveBeenCalledTimes(2);
    secondLoad.resolve({ search: secondSearch, destroy: secondDestroy });
    await flushMicrotasks();
    expect(secondSearch).toHaveBeenCalledWith('q2');
    expect(controller.getState().results).toEqual([
      { url: '/second/q2/', title: 'q2', excerpt: '' },
    ]);
    expect(statusHistory).toEqual([
      EXPECTED_SEARCHING_MESSAGE,
      '1 件ヒット（上位 1 件を表示）',
    ]);

    // item.data(): q3 の失敗で破棄された後の q4 の取得失敗も、エラーを出さず作り直して再検索する
    controller.handleInput('q3');
    await vi.advanceTimersByTimeAsync(150);
    controller.handleInput('q4');
    await vi.advanceTimersByTimeAsync(150);
    staleData.reject(new Error('Worker crashed'));
    await flushMicrotasks();
    expect(secondDestroy).toHaveBeenCalledTimes(1);
    currentData.reject(new Error('Pagefind worker terminated'));
    await flushMicrotasks();

    expect(statusHistory).toEqual([
      EXPECTED_SEARCHING_MESSAGE,
      '1 件ヒット（上位 1 件を表示）',
      EXPECTED_SEARCHING_MESSAGE,
    ]);
    expect(loadPagefind).toHaveBeenCalledTimes(3);
    thirdLoad.resolve({
      search: async (q: string) => ({
        results: [makeHit({ url: `/third/${q}/`, meta: { title: q } })],
      }),
    });
    await flushMicrotasks();
    expect(controller.getState().results).toEqual([
      { url: '/third/q4/', title: 'q4', excerpt: '' },
    ]);
    expect(statusHistory).toEqual([
      EXPECTED_SEARCHING_MESSAGE,
      '1 件ヒット（上位 1 件を表示）',
      EXPECTED_SEARCHING_MESSAGE,
      '1 件ヒット（上位 1 件を表示）',
    ]);
  });

  it('resumes a retried search after close and reopen while reloading', async () => {
    type SearchResponse = {
      results: Array<{ data: () => Promise<PagefindResultData> }>;
    };
    const staleSearch = createDeferred<SearchResponse>();
    const currentSearch = createDeferred<SearchResponse>();
    const secondLoad = createDeferred<PagefindModule>();
    let firstCall = 0;

    const staleData = createDeferred<PagefindResultData>();
    const currentData = createDeferred<PagefindResultData>();
    const thirdLoad = createDeferred<PagefindModule>();
    const secondSearch = async (q: string) => {
      const dataByQuery: Record<string, () => Promise<PagefindResultData>> = {
        q3: () => staleData.promise,
        q4: () => currentData.promise,
      };
      return {
        results: [
          dataByQuery[q]
            ? { data: dataByQuery[q] }
            : makeHit({ url: `/second/${q}/`, meta: { title: q } }),
        ],
      };
    };

    const loadPagefind = vi
      .fn<() => Promise<PagefindModule>>()
      .mockResolvedValueOnce({
        search: () => {
          firstCall += 1;
          return firstCall === 1 ? staleSearch.promise : currentSearch.promise;
        },
        destroy: async () => {},
      })
      .mockImplementationOnce(() => secondLoad.promise)
      .mockImplementationOnce(() => thirdLoad.promise);

    const controller = createSearchController({ loadPagefind });
    controller.open();
    await flushMicrotasks();

    // pf.search の再ロード中に閉じて開き直しても needsSearch が維持されて q2 を再検索する
    controller.handleInput('q1');
    await vi.advanceTimersByTimeAsync(150);
    controller.handleInput('q2');
    await vi.advanceTimersByTimeAsync(150);
    staleSearch.reject(new Error('Worker crashed'));
    await flushMicrotasks();
    currentSearch.reject(new Error('Pagefind worker terminated'));
    await flushMicrotasks();

    expect(loadPagefind).toHaveBeenCalledTimes(2);
    controller.close();
    controller.open();
    secondLoad.resolve({ search: secondSearch, destroy: async () => {} });
    await flushMicrotasks();
    expect(loadPagefind).toHaveBeenCalledTimes(2);
    expect(controller.getState().results).toEqual([
      { url: '/second/q2/', title: 'q2', excerpt: '' },
    ]);

    // item.data() の再ロード中に閉じて開き直しても needsSearch が維持されて q4 を再検索する
    controller.handleInput('q3');
    await vi.advanceTimersByTimeAsync(150);
    controller.handleInput('q4');
    await vi.advanceTimersByTimeAsync(150);
    staleData.reject(new Error('Worker crashed'));
    await flushMicrotasks();
    currentData.reject(new Error('Pagefind worker terminated'));
    await flushMicrotasks();

    expect(loadPagefind).toHaveBeenCalledTimes(3);
    controller.close();
    controller.open();
    thirdLoad.resolve({
      search: async (q: string) => ({
        results: [makeHit({ url: `/third/${q}/`, meta: { title: q } })],
      }),
    });
    await flushMicrotasks();
    expect(loadPagefind).toHaveBeenCalledTimes(3);
    expect(controller.getState().results).toEqual([
      { url: '/third/q4/', title: 'q4', excerpt: '' },
    ]);
  });

  it('does not reload Pagefind when a stale query fails after close on an already-disposed instance', async () => {
    type SearchResponse = {
      results: Array<{ data: () => Promise<PagefindResultData> }>;
    };
    const staleSearch1 = createDeferred<SearchResponse>();
    const staleSearch2 = createDeferred<SearchResponse>();
    const searchDestroy = vi.fn(async () => {});
    let searchCall = 0;

    const loadSearchPagefind = vi
      .fn<() => Promise<PagefindModule>>()
      .mockResolvedValueOnce({
        search: () => {
          searchCall += 1;
          return searchCall === 1 ? staleSearch1.promise : staleSearch2.promise;
        },
        destroy: searchDestroy,
      });

    const searchController = createSearchController({
      loadPagefind: loadSearchPagefind,
    });
    searchController.open();
    await flushMicrotasks();

    // pf.search: モーダルを閉じた後に 2 件の古い検索が連続失敗しても再ロードしない
    searchController.handleInput('q1');
    await vi.advanceTimersByTimeAsync(150);
    searchController.handleInput('q2');
    await vi.advanceTimersByTimeAsync(150);
    searchController.close();
    staleSearch1.reject(new Error('Worker crashed'));
    await flushMicrotasks();
    staleSearch2.reject(new Error('Pagefind worker terminated'));
    await flushMicrotasks();
    expect(searchDestroy).toHaveBeenCalledTimes(1);
    expect(loadSearchPagefind).toHaveBeenCalledTimes(1);

    // item.data(): 独立したコントローラで 2 件の古い詳細取得だけが連続失敗しても再ロードしない
    const staleData1 = createDeferred<PagefindResultData>();
    const staleData2 = createDeferred<PagefindResultData>();
    const dataDestroy = vi.fn(async () => {});
    const dataSearch = vi.fn(async (q: string) => ({
      results: [
        {
          data: () => (q === 'q1' ? staleData1.promise : staleData2.promise),
        },
      ],
    }));
    const loadDataPagefind = vi
      .fn<() => Promise<PagefindModule>>()
      .mockResolvedValueOnce({
        search: dataSearch,
        destroy: dataDestroy,
      });

    const dataController = createSearchController({
      loadPagefind: loadDataPagefind,
    });
    dataController.open();
    await flushMicrotasks();
    dataController.handleInput('q1');
    await vi.advanceTimersByTimeAsync(150);
    dataController.handleInput('q2');
    await vi.advanceTimersByTimeAsync(150);
    dataController.close();
    staleData1.reject(new Error('Worker crashed'));
    await flushMicrotasks();
    staleData2.reject(new Error('Pagefind worker terminated'));
    await flushMicrotasks();
    expect(dataSearch).toHaveBeenCalledTimes(2);
    expect(dataDestroy).toHaveBeenCalledTimes(1);
    expect(loadDataPagefind).toHaveBeenCalledTimes(1);
  });

  it('keeps successfully fetched results without re-searching after a stale failure disposed the instance', async () => {
    const staleData = createDeferred<PagefindResultData>();
    const currentData = createDeferred<PagefindResultData>();
    const destroy = vi.fn(async () => {});
    const loadPagefind = vi
      .fn<() => Promise<PagefindModule>>()
      .mockResolvedValueOnce({
        search: async (q: string) => ({
          results: [
            {
              data: () =>
                q === 'q1' ? staleData.promise : currentData.promise,
            },
          ],
        }),
        destroy,
      });

    const controller = createSearchController({ loadPagefind });
    controller.open();
    await flushMicrotasks();

    controller.handleInput('q1');
    await vi.advanceTimersByTimeAsync(150);
    controller.handleInput('q2');
    await vi.advanceTimersByTimeAsync(150);
    staleData.reject(new Error('Worker crashed'));
    await flushMicrotasks();
    expect(destroy).toHaveBeenCalledTimes(1);

    currentData.resolve({ url: '/kept/', meta: { title: 'Kept' } });
    await flushMicrotasks();
    await flushMicrotasks();
    expect(loadPagefind).toHaveBeenCalledTimes(1);
    expect(controller.getState().results).toEqual([
      { url: '/kept/', title: 'Kept', excerpt: '' },
    ]);
  });

  it('shows partial results instead of re-searching when a stale failure disposed the instance mid-fetch', async () => {
    const staleData = createDeferred<PagefindResultData>();
    const lostData = createDeferred<PagefindResultData>();
    const loadPagefind = vi
      .fn<() => Promise<PagefindModule>>()
      .mockResolvedValueOnce({
        search: async (q: string) => ({
          results:
            q === 'q1'
              ? [{ data: () => staleData.promise }]
              : [
                  makeHit({ url: '/kept/', meta: { title: 'Kept' } }),
                  { data: () => lostData.promise },
                ],
        }),
        destroy: vi.fn(async () => {}),
      })
      // 再検索すると再初期化に失敗する。部分結果を捨てていれば 0 件のエラー表示になる
      .mockRejectedValue(new Error('HTTP 503'));

    const controller = createSearchController({ loadPagefind });
    controller.open();
    await flushMicrotasks();

    controller.handleInput('q1');
    await vi.advanceTimersByTimeAsync(150);
    controller.handleInput('q2');
    await vi.advanceTimersByTimeAsync(150);
    staleData.reject(new Error('Worker crashed'));
    await flushMicrotasks();
    lostData.reject(new Error('Pagefind worker terminated'));
    await flushMicrotasks();
    await flushMicrotasks();

    expect(loadPagefind).toHaveBeenCalledTimes(1);
    expect(controller.getState().results).toEqual([
      { url: '/kept/', title: 'Kept', excerpt: '' },
    ]);
    expect(controller.getState().statusMessage).toBe(
      '2 件ヒット（上位 2 件中 1 件を表示、1 件を読み込めませんでした）',
    );
  });

  it('recovers cleanly even when destroy() rejects during preload failure', async () => {
    const preloadDeferred = createDeferred<void>();
    const destroy = vi.fn(async () => {
      throw new Error('destroy error');
    });
    const loadPagefind = vi
      .fn<() => Promise<PagefindModule>>()
      .mockResolvedValueOnce({
        preload: () => preloadDeferred.promise,
        destroy,
        search: async () => ({ results: [] }),
      })
      .mockResolvedValueOnce({
        search: async () => ({
          results: [makeHit({ url: '/ok/', meta: { title: 'OK' } })],
        }),
      });

    const controller = createSearchController({ loadPagefind });
    controller.open();
    controller.handleInput('test');
    await vi.advanceTimersByTimeAsync(150);

    preloadDeferred.reject(new Error('meta 500'));
    await flushMicrotasks();

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(controller.getState().statusMessage).toBe(
      EXPECTED_LOAD_ERROR_MESSAGE,
    );

    controller.handleInput('retry');
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();

    expect(loadPagefind).toHaveBeenCalledTimes(2);
    expect(controller.getState().results).toEqual([
      { url: '/ok/', title: 'OK', excerpt: '' },
    ]);
  });

  it('recovers from pf.search errors and partial/total item.data() failures without re-searching on reopen', async () => {
    let mode: 'throw-search' | 'partial-data' | 'all-data-fail' =
      'throw-search';
    const search = vi.fn(async () => {
      if (mode === 'throw-search') {
        throw new Error('WASM error');
      }
      if (mode === 'partial-data') {
        return {
          results: [
            makeHit({ url: '/a/', meta: { title: 'A' }, excerpt: 'ok A' }),
            {
              data: vi.fn(async () => {
                throw new Error('chunk 404');
              }),
            },
            makeHit({ url: '/c/', meta: { title: 'C' }, excerpt: 'ok C' }),
            makeHit({ url: '/outside-limit/' }),
          ],
        };
      }
      return {
        results: [
          {
            data: vi.fn(async () => {
              throw new Error('chunk 1 fail');
            }),
          },
          {
            data: vi.fn(async () => {
              throw new Error('chunk 2 fail');
            }),
          },
        ],
      };
    });

    const controller = createSearchController({
      loadPagefind: async () => ({ search }),
      maxResults: 3,
    });

    controller.open();
    await flushMicrotasks();

    controller.handleInput('err1');
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    expect(controller.getState().statusMessage).toBe(
      EXPECTED_SEARCH_ERROR_MESSAGE,
    );
    expect(controller.getState().results).toEqual([]);
    expect(controller.getState().expanded).toBe(false);

    controller.close();
    controller.open();
    await flushMicrotasks();
    expect(search).toHaveBeenCalledTimes(1);

    mode = 'partial-data';
    controller.handleInput('partial');
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    expect(controller.getState().statusMessage).toBe(
      '4 件ヒット（上位 3 件中 2 件を表示、1 件を読み込めませんでした）',
    );
    expect(controller.getState().results).toEqual([
      { url: '/a/', title: 'A', excerpt: 'ok A' },
      { url: '/c/', title: 'C', excerpt: 'ok C' },
    ]);
    expect(controller.getState().expanded).toBe(true);

    mode = 'all-data-fail';
    controller.handleInput('all-fail');
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    expect(controller.getState().statusMessage).toBe(
      EXPECTED_SEARCH_ERROR_MESSAGE,
    );
    expect(controller.getState().results).toEqual([]);
    expect(controller.getState().expanded).toBe(false);
  });

  it('caches Pagefind unavailability in dev mode, but defaults to retryable production errors', async () => {
    const devLoader = vi.fn(async () => {
      throw new Error('missing in dev');
    });
    const devController = createSearchController({
      isDev: true,
      loadPagefind: devLoader,
    });

    devController.open();
    await flushMicrotasks();
    devController.handleInput('first');
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();

    expect(devController.getState().statusMessage).toBe(
      EXPECTED_DEV_UNAVAILABLE_MESSAGE,
    );
    expect(devLoader).toHaveBeenCalledTimes(1);

    devController.handleInput('second');
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    expect(devLoader).toHaveBeenCalledTimes(1);

    // isDev を省略して本番既定の挙動を検証する
    let attempt = 0;
    const disposal = createDeferred<void>();
    const recoveredSearch = vi.fn(async () => ({
      results: [makeHit({ url: '/recovered/', meta: { title: 'Recovered' } })],
    }));
    const prodLoader = vi.fn(async (): Promise<PagefindModule> => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('offline');
      }
      if (attempt === 2) {
        return {
          preload: async () => {
            throw new Error('index unavailable');
          },
          destroy: () => disposal.promise,
          search: recoveredSearch,
        };
      }
      return {
        search: recoveredSearch,
      };
    });

    const prodController = createSearchController({
      loadPagefind: prodLoader,
    });

    prodController.open();
    await flushMicrotasks();
    expect(prodLoader).toHaveBeenCalledTimes(1);

    // 失敗したインスタンスを解放してから再試行を受け付ける。
    prodController.handleInput('retry');
    await vi.advanceTimersByTimeAsync(150);
    expect(prodController.getState().statusMessage).toBe(
      EXPECTED_SEARCHING_MESSAGE,
    );
    disposal.resolve();
    await flushMicrotasks();
    expect(prodLoader).toHaveBeenCalledTimes(2);
    expect(prodController.getState().statusMessage).toBe(
      EXPECTED_LOAD_ERROR_MESSAGE,
    );

    prodController.close();
    prodController.open();
    await flushMicrotasks();
    expect(prodLoader).toHaveBeenCalledTimes(3);
    expect(recoveredSearch).not.toHaveBeenCalled();

    prodController.handleInput('retry-ok');
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    expect(prodLoader).toHaveBeenCalledTimes(3);
    expect(recoveredSearch).toHaveBeenCalledTimes(1);
    expect(prodController.getState().results).toEqual([
      { url: '/recovered/', title: 'Recovered', excerpt: '' },
    ]);
  });

  it('handles keyboard navigation, wrap-around, selection bounds, and IME guards accurately', async () => {
    const diffs: SearchStateDiff[] = [];
    const controller = createSearchController({
      loadPagefind: async () => ({
        search: async () => ({
          results: [
            makeHit({ url: '/r0/', meta: { title: 'R0' } }),
            makeHit({ url: '/r1/', meta: { title: 'R1' } }),
            makeHit({ url: '/r2/', meta: { title: 'R2' } }),
          ],
        }),
      }),
      onStateChange: (_state, diff) => {
        diffs.push(diff);
      },
    });

    expect(
      controller.handleGlobalKeydown({
        key: 'k',
        metaKey: true,
        isComposing: true,
      }),
    ).toBe('ignore');
    expect(
      controller.handleGlobalKeydown({
        key: 'k',
        ctrlKey: true,
        keyCode: 229,
      }),
    ).toBe('ignore');
    expect(controller.handleGlobalKeydown({ key: 'k' })).toBe('ignore');
    expect(controller.handleGlobalKeydown({ key: 'j', metaKey: true })).toBe(
      'ignore',
    );
    expect(controller.handleGlobalKeydown({ key: 'a', ctrlKey: true })).toBe(
      'ignore',
    );
    expect(controller.handleGlobalKeydown({ key: 'Escape' })).toBe('ignore');
    expect(controller.handleGlobalKeydown({ key: 'Tab' })).toBe('ignore');
    expect(controller.getState().isOpen).toBe(false);

    expect(controller.handleGlobalKeydown({ key: 'K', ctrlKey: true })).toBe(
      'open',
    );
    expect(controller.getState().isOpen).toBe(true);

    expect(controller.handleGlobalKeydown({ key: 'Tab' })).toBe('trapTab');
    expect(
      controller.handleGlobalKeydown({ key: 'Tab', isComposing: true }),
    ).toBe('ignore');
    expect(controller.handleGlobalKeydown({ key: 'Tab', keyCode: 229 })).toBe(
      'ignore',
    );
    expect(controller.handleGlobalKeydown({ key: 'a' })).toBe('ignore');
    expect(controller.getState().isOpen).toBe(true);

    expect(controller.handleInputKeydown({ key: 'ArrowDown' })).toEqual({
      type: 'ignore',
    });
    expect(controller.handleInputKeydown({ key: 'ArrowUp' })).toEqual({
      type: 'ignore',
    });
    expect(controller.handleInputKeydown({ key: 'Enter' })).toEqual({
      type: 'ignore',
    });

    controller.handleInput('items');
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();

    expect(controller.handleInputKeydown({ key: 'Enter' })).toEqual({
      type: 'ignore',
    });
    expect(controller.getState().isOpen).toBe(true);

    expect(controller.handleInputKeydown({ key: 'ArrowDown' })).toEqual({
      type: 'move',
      activeIndex: 0,
    });
    expect(diffs.at(-1)).toEqual({
      openChanged: false,
      statusChanged: false,
      resultsChanged: false,
      activeChanged: true,
      expandedChanged: false,
      scrollActiveIntoView: true,
    });
    expect(controller.handleInputKeydown({ key: 'ArrowDown' })).toEqual({
      type: 'move',
      activeIndex: 1,
    });
    expect(controller.handleInputKeydown({ key: 'ArrowDown' })).toEqual({
      type: 'move',
      activeIndex: 2,
    });
    expect(controller.handleInputKeydown({ key: 'ArrowDown' })).toEqual({
      type: 'move',
      activeIndex: 0,
    });

    expect(controller.handleInputKeydown({ key: 'ArrowUp' })).toEqual({
      type: 'move',
      activeIndex: 2,
    });
    expect(diffs.at(-1)).toEqual({
      openChanged: false,
      statusChanged: false,
      resultsChanged: false,
      activeChanged: true,
      expandedChanged: false,
      scrollActiveIntoView: true,
    });
    expect(controller.handleInputKeydown({ key: 'ArrowUp' })).toEqual({
      type: 'move',
      activeIndex: 1,
    });

    const countBeforeSame = diffs.length;
    controller.setActiveIndex(1);
    expect(diffs).toHaveLength(countBeforeSame);

    controller.setActiveIndex(2);
    expect(diffs.at(-1)?.scrollActiveIntoView).toBe(false);
    expect(controller.getState().activeIndex).toBe(2);

    controller.setActiveIndex(-2);
    expect(controller.getState().activeIndex).toBe(-1);

    controller.setActiveIndex(0);
    controller.setActiveIndex(3);
    expect(controller.getState().activeIndex).toBe(-1);

    expect(controller.handleInputKeydown({ key: 'ArrowUp' })).toEqual({
      type: 'move',
      activeIndex: 2,
    });

    expect(
      controller.handleInputKeydown({ key: 'ArrowDown', isComposing: true }),
    ).toEqual({ type: 'ignore' });
    expect(
      controller.handleInputKeydown({ key: 'ArrowUp', keyCode: 229 }),
    ).toEqual({ type: 'ignore' });
    expect(
      controller.handleInputKeydown({ key: 'Enter', isComposing: true }),
    ).toEqual({ type: 'ignore' });
    expect(
      controller.handleInputKeydown({ key: 'Enter', keyCode: 229 }),
    ).toEqual({ type: 'ignore' });
    expect(
      controller.handleGlobalKeydown({ key: 'Escape', isComposing: true }),
    ).toBe('ignore');
    expect(
      controller.handleGlobalKeydown({ key: 'Escape', keyCode: 229 }),
    ).toBe('ignore');
    expect(controller.getState().activeIndex).toBe(2);
    expect(controller.getState().isOpen).toBe(true);

    expect(controller.handleInputKeydown({ key: 'a' })).toEqual({
      type: 'ignore',
    });

    expect(controller.handleInputKeydown({ key: 'Enter' })).toEqual({
      type: 'navigate',
      url: '/r2/',
    });
    expect(controller.getState().isOpen).toBe(false);
    expect(controller.getState().activeIndex).toBe(-1);
    expect(controller.getState().expanded).toBe(false);

    expect(controller.handleGlobalKeydown({ key: 'k', metaKey: true })).toBe(
      'open',
    );
    expect(controller.handleGlobalKeydown({ key: 'k', metaKey: true })).toBe(
      'close',
    );
    expect(controller.handleGlobalKeydown({ key: 'k', metaKey: true })).toBe(
      'open',
    );
    expect(controller.handleGlobalKeydown({ key: 'Escape' })).toBe('close');
    expect(controller.getState().isOpen).toBe(false);
  });
});
