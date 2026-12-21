import { describe, expect, it, vi } from 'vitest';
import { fetchLiveDependabotPrContext } from './dependabot-fetch.mjs';

const exec = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFileSync: exec }));

describe('fetchLiveDependabotPrContext', () => {
  const path = 'repos/owner/repo/pulls/31';
  const fetchContext = () => fetchLiveDependabotPrContext('owner/repo', 31);

  it.each(['commits', 'files'])(
    'rejects a malformed %s page even when the previous page matched the reported total',
    (source) => {
      const requests: string[] = [];
      exec.mockImplementation((_bin, [, url]) => {
        requests.push(url);
        if (url === path)
          return JSON.stringify({ commits: 100, changed_files: 100 });
        if (url === `${path}/${source}?per_page=100&page=2`) return '{}';
        if (url.endsWith('page=2')) return '[]';
        return JSON.stringify(
          Array.from({ length: 100 }, (_, i) => ({ filename: `file-${i}` })),
        );
      });
      expect(fetchContext).toThrow(
        `${path}/${source} の応答が配列ではありません (page=2)`,
      );
      expect(requests.at(-1)).toBe(`${path}/${source}?per_page=100&page=2`);
    },
  );

  it('accepts an empty final page and preserves both paths of a rename', () => {
    const files = Array.from({ length: 99 }, (_, i) => ({
      filename: `file-${i}`,
    }));
    exec.mockImplementation((_bin, [, url]) => {
      if (url === path)
        return JSON.stringify({ commits: 1, changed_files: 100 });
      if (url === `${path}/commits?per_page=100&page=1`) return '[{}]';
      if (url === `${path}/files?per_page=100&page=1`)
        return JSON.stringify([
          ...files,
          { filename: 'file-99', status: 'renamed', previous_filename: 'old' },
        ]);
      if (url === `${path}/files?per_page=100&page=2`) return '[]';
      throw new Error(`Unexpected call: ${url}`);
    });
    const result = fetchContext();
    expect(result.diffTruncated).toBe(false);
    expect(result.changedFiles).toEqual([
      ...files.map((f) => f.filename),
      'file-99',
      'old',
    ]);
  });
});
