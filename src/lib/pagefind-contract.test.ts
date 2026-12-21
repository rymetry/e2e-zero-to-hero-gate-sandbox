import * as pagefindBuilder from 'pagefind';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  createPagefindInstance,
  createSearchController,
} from './search-controller';

describe('Pagefind runtime contract', () => {
  let assetMap: Map<string, Uint8Array>;
  let pagefindModuleUrl: string;

  beforeAll(async () => {
    const { index } = await pagefindBuilder.createIndex();
    if (!index) {
      throw new Error('Failed to create in-memory Pagefind index');
    }
    await index.addCustomRecord({
      url: '/chapters/02-locators/',
      content: 'ロケータ getByRole テストで要素を特定する手順です。',
      language: 'ja',
      meta: { title: '第2章 ロケータ' },
    });
    const { files } = await index.getFiles();
    await pagefindBuilder.close();

    assetMap = new Map(
      files.map((file) => [`/pagefind/${file.path}`, file.content]),
    );
    const jsBytes = assetMap.get('/pagefind/pagefind.js');
    if (!jsBytes) {
      throw new Error('Generated Pagefind bundle is missing pagefind.js');
    }
    pagefindModuleUrl = `data:text/javascript;base64,${Buffer.from(jsBytes).toString('base64')}`;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  function stubPagefindFetch(failMetaOnce = false) {
    let metaAttempts = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const rawUrl = typeof input === 'string' ? input : input.toString();
      const pathname = rawUrl.split('?')[0];
      if (failMetaOnce && pathname.endsWith('.pf_meta')) {
        metaAttempts += 1;
        if (metaAttempts === 1) {
          return new Response('server error', { status: 500 });
        }
      }
      const bytes = assetMap.get(pathname);
      if (!bytes) {
        return new Response('not found', { status: 404 });
      }
      return new Response(new Uint8Array(bytes), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  async function waitForStatus(
    readStatus: () => string,
    predicate: (status: string) => boolean,
  ) {
    for (let i = 0; i < 60; i += 1) {
      if (predicate(readStatus())) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for status; last: ${readStatus()}`);
  }

  it('connects createPagefindInstance to the real Pagefind 1.6 bundle and returns matches', async () => {
    stubPagefindFetch(false);
    const mod: unknown = await import(/* @vite-ignore */ pagefindModuleUrl);

    const controller = createSearchController({
      debounceMs: 0,
      loadPagefind: async () => createPagefindInstance(mod),
    });

    controller.open();
    controller.handleInput('ロケータ');
    await waitForStatus(
      () => controller.getState().statusMessage,
      (msg) => msg.includes('件ヒット'),
    );

    expect(controller.getState().statusMessage).toBe(
      '1 件ヒット（上位 1 件を表示）',
    );
    expect(controller.getState().results).toHaveLength(1);
    expect(controller.getState().results[0].url).toBe('/chapters/02-locators/');
    expect(controller.getState().results[0].title).toBe('第2章 ロケータ');
    expect(controller.getState().results[0].excerpt).toContain('<mark>');
  });

  it('recovers with a fresh createInstance() after a transient .pf_meta failure in real Pagefind', async () => {
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    try {
      stubPagefindFetch(true);
      const mod: unknown = await import(/* @vite-ignore */ pagefindModuleUrl);

      const controller = createSearchController({
        debounceMs: 0,
        loadPagefind: async () => createPagefindInstance(mod),
      });

      controller.open();
      controller.handleInput('ロケータ');
      await waitForStatus(
        () => controller.getState().statusMessage,
        (msg) => msg.includes('読み込みに失敗'),
      );
      expect(controller.getState().results).toEqual([]);

      controller.handleInput('getByRole');
      await waitForStatus(
        () => controller.getState().statusMessage,
        (msg) => msg.includes('件ヒット'),
      );
      expect(controller.getState().results[0].url).toBe(
        '/chapters/02-locators/',
      );
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
