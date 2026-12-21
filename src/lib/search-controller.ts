export interface PagefindResultData {
  url: string;
  meta?: { title?: string };
  excerpt?: string;
}

export interface PagefindModule {
  preload?: (query: string) => Promise<void>;
  destroy?: () => Promise<void>;
  search: (query: string) => Promise<{
    results: Array<{ data: () => Promise<PagefindResultData> }>;
  }>;
}

export interface SearchResultItem {
  url: string;
  title: string;
  excerpt: string;
}

export interface SearchState {
  isOpen: boolean;
  query: string;
  statusMessage: string;
  results: SearchResultItem[];
  activeIndex: number;
  expanded: boolean;
}

export interface SearchStateDiff {
  openChanged: boolean;
  statusChanged: boolean;
  resultsChanged: boolean;
  activeChanged: boolean;
  expandedChanged: boolean;
  scrollActiveIntoView: boolean;
}

export interface KeyEventLike {
  key: string;
  isComposing?: boolean;
  keyCode?: number;
  metaKey?: boolean;
  ctrlKey?: boolean;
}

export type InputKeyAction =
  | { type: 'ignore' }
  | { type: 'move'; activeIndex: number }
  | { type: 'navigate'; url: string };

export type GlobalKeyAction = 'ignore' | 'open' | 'close' | 'trapTab';

export interface SearchControllerOptions {
  loadPagefind: () => Promise<PagefindModule>;
  isDev?: boolean;
  debounceMs?: number;
  maxResults?: number;
  onStateChange?: (state: SearchState, diff: SearchStateDiff) => void;
}

export interface SearchController {
  getState: () => SearchState;
  open: () => void;
  close: () => void;
  handleInput: (rawValue: string) => void;
  setActiveIndex: (nextIndex: number, scrollIntoView?: boolean) => void;
  handleInputKeydown: (event: KeyEventLike) => InputKeyAction;
  handleGlobalKeydown: (event: KeyEventLike) => GlobalKeyAction;
}

export const SEARCH_MESSAGES = {
  idle: 'キーワードを入力してサイト全体を検索できます（解答例のネタバレは検索対象外です）。',
  searching: '検索中...',
  devUnavailable:
    '検索インデックスはビルド後（pnpm build）に有効になります。開発中はカリキュラムやエラーコード逆引きから探してください。',
  loadError:
    '検索インデックスの読み込みに失敗しました。時間をおいて再度お試しください。',
  searchError: '検索中にエラーが発生しました。時間をおいて再度お試しください。',
  noResults: (query: string) =>
    `「${query}」に一致するページが見つかりませんでした。`,
  hitCount: (total: number, shown: number) =>
    `${total} 件ヒット（上位 ${shown} 件を表示）`,
  partialResults: (
    total: number,
    attempted: number,
    shown: number,
    failed: number,
  ) =>
    `${total} 件ヒット（上位 ${attempted} 件中 ${shown} 件を表示、${failed} 件を読み込めませんでした）`,
} as const;

const EMPTY_RESULTS: SearchResultItem[] = [];
const DEFAULT_DEBOUNCE_MS = 150;
const DEFAULT_MAX_RESULTS = 10;

export function createPagefindInstance(moduleExport: unknown): PagefindModule {
  const createInstance =
    moduleExport !== null && typeof moduleExport === 'object'
      ? Reflect.get(moduleExport, 'createInstance')
      : undefined;
  if (typeof createInstance !== 'function') {
    throw new Error('Invalid Pagefind module: createInstance is missing');
  }

  const instance: unknown = createInstance();
  const search =
    instance !== null && typeof instance === 'object'
      ? Reflect.get(instance, 'search')
      : undefined;
  if (typeof search !== 'function') {
    throw new Error('Invalid Pagefind instance: search is missing');
  }

  return instance as PagefindModule;
}

export function resolveFocusTrapTarget<T>(
  focusables: readonly T[],
  activeElement: unknown,
  isInsideModal: boolean,
  shiftKey: boolean,
): T | null {
  if (focusables.length === 0) return null;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (!isInsideModal) {
    return shiftKey ? last : first;
  }
  if (shiftKey && activeElement === first) return last;
  if (!shiftKey && activeElement === last) return first;
  return null;
}

export function isImeComposing(
  event: Pick<KeyEventLike, 'isComposing' | 'keyCode'>,
): boolean {
  // Safari の古い挙動では IME 変換中の keydown で isComposing が false でも keyCode 229 が立つ
  return Boolean(event.isComposing) || event.keyCode === 229;
}

export function createSearchController(
  options: SearchControllerOptions,
): SearchController {
  const {
    loadPagefind,
    isDev = false,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    maxResults = DEFAULT_MAX_RESULTS,
    onStateChange,
  } = options;

  let isOpen = false;
  let query = '';
  let statusMessage: string = SEARCH_MESSAGES.idle;
  let results: SearchResultItem[] = EMPTY_RESULTS;
  let activeIndex = -1;
  let needsSearch = false;

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let searchSeq = 0;

  let pagefind: PagefindModule | null = null;
  let pagefindPromise: Promise<PagefindModule | null> | null = null;
  let disposalPromise: Promise<void> | null = null;
  let pagefindUnavailable = false;

  let prevState: SearchState = {
    isOpen,
    query,
    statusMessage,
    results,
    activeIndex,
    expanded: false,
  };

  function emit(scrollActiveIntoView = false): void {
    const expanded = isOpen && results.length > 0;
    const diff: SearchStateDiff = {
      openChanged: isOpen !== prevState.isOpen,
      statusChanged: statusMessage !== prevState.statusMessage,
      resultsChanged: results !== prevState.results,
      activeChanged: activeIndex !== prevState.activeIndex,
      expandedChanged: expanded !== prevState.expanded,
      scrollActiveIntoView,
    };

    const nextState: SearchState = {
      isOpen,
      query,
      statusMessage,
      results,
      activeIndex,
      expanded,
    };

    if (!diff.openChanged && !diff.statusChanged && !diff.activeChanged) {
      prevState = nextState;
      return;
    }

    prevState = nextState;
    onStateChange?.(nextState, diff);
  }

  function cancelPendingSearch(): void {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    searchSeq += 1;
  }

  function applyPlainMessage(message: string): void {
    statusMessage = message;
    results = EMPTY_RESULTS;
    activeIndex = -1;
    emit();
  }

  async function safeDestroy(instance: PagefindModule): Promise<void> {
    try {
      await instance.destroy?.();
    } catch {
      // 破棄時のエラーで再試行経路を塞がない
    }
  }

  function invalidatePagefind(instance: PagefindModule): void {
    if (pagefind === instance) {
      pagefind = null;
      // 壊れた共有 Worker を終了させてから次回インスタンスを生成できるよう破棄完了を待つ
      disposalPromise = safeDestroy(instance);
    }
  }

  async function ensurePagefind(): Promise<PagefindModule | null> {
    if (pagefind) return pagefind;
    if (pagefindUnavailable) return null;
    if (pagefindPromise) return pagefindPromise;

    pagefindPromise = (async () => {
      try {
        await disposalPromise;
        const mod = await loadPagefind();
        try {
          // Pagefind の init() はメタ情報の取得完了を待たない。空の語で索引の準備だけを待つ。
          await mod.preload?.('');
        } catch (error) {
          await safeDestroy(mod);
          throw error;
        }
        pagefind = mod;
        return mod;
      } catch {
        // 開発サーバーでは Pagefind 生成物が存在しないため繰り返し取得しない
        if (isDev) {
          pagefindUnavailable = true;
        }
        return null;
      } finally {
        pagefindPromise = null;
      }
    })();

    return pagefindPromise;
  }

  async function runSearch(
    targetQuery: string,
    currentSeq: number,
  ): Promise<void> {
    const pf = await ensurePagefind();
    if (currentSeq !== searchSeq) return;

    if (!pf) {
      needsSearch = false;
      applyPlainMessage(
        isDev ? SEARCH_MESSAGES.devUnavailable : SEARCH_MESSAGES.loadError,
      );
      return;
    }

    let totalCount: number;
    let topItems: Array<{ data: () => Promise<PagefindResultData> }>;
    try {
      const response = await pf.search(targetQuery);
      if (currentSeq !== searchSeq) return;
      totalCount = response.results.length;
      topItems = response.results.slice(0, maxResults);
    } catch {
      const disposedByOther = pagefind !== pf;
      invalidatePagefind(pf);
      if (currentSeq !== searchSeq) return;
      if (disposedByOther) {
        // 古い検索の失敗で共有インスタンスが破棄され、巻き込まれて失敗しただけなので作り直して再検索する
        void runSearch(targetQuery, currentSeq);
        return;
      }
      needsSearch = false;
      applyPlainMessage(SEARCH_MESSAGES.searchError);
      return;
    }

    if (topItems.length === 0) {
      needsSearch = false;
      applyPlainMessage(SEARCH_MESSAGES.noResults(targetQuery));
      return;
    }

    const settled = await Promise.allSettled(
      topItems.map((item) => item.data()),
    );
    const resolved: SearchResultItem[] = [];
    for (const entry of settled) {
      if (entry.status === 'fulfilled') {
        resolved.push({
          url: entry.value.url,
          title: entry.value.meta?.title || entry.value.url,
          excerpt: entry.value.excerpt || '',
        });
      }
    }

    const failed = topItems.length - resolved.length;
    const disposedByOther = pagefind !== pf;
    if (failed > 0) {
      invalidatePagefind(pf);
    }
    if (currentSeq !== searchSeq) return;
    // 1 件でも取得できていれば部分結果として表示し、再検索の失敗で失わない
    if (resolved.length === 0 && disposedByOther) {
      void runSearch(targetQuery, currentSeq);
      return;
    }

    needsSearch = false;
    if (resolved.length === 0) {
      applyPlainMessage(SEARCH_MESSAGES.searchError);
      return;
    }

    statusMessage = failed
      ? SEARCH_MESSAGES.partialResults(
          totalCount,
          topItems.length,
          resolved.length,
          failed,
        )
      : SEARCH_MESSAGES.hitCount(totalCount, resolved.length);
    results = resolved;
    activeIndex = -1;
    emit();
  }

  function open(): void {
    if (isOpen) return;
    isOpen = true;
    emit();

    if (needsSearch) {
      void runSearch(query, searchSeq);
    } else {
      void ensurePagefind();
    }
  }

  function close(): void {
    cancelPendingSearch();
    isOpen = false;
    activeIndex = -1;
    emit();
  }

  function handleInput(rawValue: string): void {
    cancelPendingSearch();
    const nextQuery = rawValue.trim();
    query = nextQuery;

    if (!nextQuery) {
      needsSearch = false;
      applyPlainMessage(SEARCH_MESSAGES.idle);
      return;
    }

    const currentSeq = searchSeq;
    needsSearch = true;
    applyPlainMessage(SEARCH_MESSAGES.searching);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runSearch(nextQuery, currentSeq);
    }, debounceMs);
  }

  function setActiveIndex(nextIndex: number, scrollIntoView = false): void {
    activeIndex = nextIndex < 0 || nextIndex >= results.length ? -1 : nextIndex;
    emit(scrollIntoView);
  }

  function handleInputKeydown(event: KeyEventLike): InputKeyAction {
    if (isImeComposing(event)) {
      return { type: 'ignore' };
    }

    if (event.key === 'ArrowDown') {
      if (results.length === 0) return { type: 'ignore' };
      const nextIndex = (activeIndex + 1) % results.length;
      setActiveIndex(nextIndex, true);
      return { type: 'move', activeIndex: nextIndex };
    }

    if (event.key === 'ArrowUp') {
      if (results.length === 0) return { type: 'ignore' };
      const nextIndex = activeIndex <= 0 ? results.length - 1 : activeIndex - 1;
      setActiveIndex(nextIndex, true);
      return { type: 'move', activeIndex: nextIndex };
    }

    if (event.key === 'Enter') {
      const activeItem = results[activeIndex];
      if (!activeItem) return { type: 'ignore' };
      close();
      return { type: 'navigate', url: activeItem.url };
    }

    return { type: 'ignore' };
  }

  function handleGlobalKeydown(event: KeyEventLike): GlobalKeyAction {
    if (isImeComposing(event)) {
      return 'ignore';
    }

    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      if (isOpen) {
        close();
        return 'close';
      }
      open();
      return 'open';
    }

    if (isOpen && event.key === 'Escape') {
      close();
      return 'close';
    }

    if (isOpen && event.key === 'Tab') return 'trapTab';
    return 'ignore';
  }

  return {
    getState: () => prevState,
    open,
    close,
    handleInput,
    setActiveIndex,
    handleInputKeydown,
    handleGlobalKeydown,
  };
}
