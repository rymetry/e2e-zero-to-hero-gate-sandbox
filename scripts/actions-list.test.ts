import { describe, expect, it } from 'vitest';
import {
  fetchCompleteActionsList,
  InvalidActionsListError,
} from './actions-list.mjs';

describe('fetchCompleteActionsList', () => {
  it('accepts 999 filtered runs and refuses a saturated search', () => {
    const list = (count: number) => {
      const runs = Array.from({ length: count }, (_, i) => ({ id: i + 1 }));
      return fetchCompleteActionsList(
        (page) => ({
          total_count: count,
          workflow_runs: runs.slice((page - 1) * 100, page * 100),
        }),
        'workflow_runs',
        'runs',
      );
    };
    expect(list(999)).toHaveLength(999);
    expect(() => list(1000)).toThrow('検索上限');
  });

  it('restarts a changing run list at page one and drops partial results', () => {
    const pages: number[] = [];
    const logs: string[] = [];
    const runs = fetchCompleteActionsList(
      (page) => {
        pages.push(page);
        if (pages.length === 1)
          return {
            total_count: 101,
            workflow_runs: Array.from({ length: 100 }, (_, i) => ({
              id: i + 1,
            })),
          };
        if (page === 2) return { total_count: 100, workflow_runs: [] };
        return { total_count: 1, workflow_runs: [{ id: 7 }] };
      },
      'workflow_runs',
      'runs',
      (line) => logs.push(line),
    );
    expect(pages).toEqual([1, 2, 1]);
    expect(runs).toEqual([{ id: 7 }]);
    expect(logs).toEqual([
      expect.stringMatching(/page=2.*expected=101.*actual=100.*attempt=1\/3/),
    ]);
  });

  it.each([
    [102, [100, 101], 'retry'],
    [101, [100], 'reject'],
    [102, [101, 101], 'reject'],
    [102, [0, 101], 'reject'],
  ] as const)(
    'distinguishes page drift from invalid IDs %#',
    (total, ids, expected) => {
      const pages: number[] = [];
      const logs: string[] = [];
      const read = () =>
        fetchCompleteActionsList(
          (page) => {
            pages.push(page);
            if (pages.length === 1)
              return {
                total_count: 101,
                workflow_runs: Array.from({ length: 100 }, (_, i) => ({
                  id: i + 1,
                })),
              };
            if (page === 2)
              return {
                total_count: total,
                workflow_runs: ids.map((id) => ({ id })),
              };
            return { total_count: 1, workflow_runs: [{ id: 31 }] };
          },
          'workflow_runs',
          'runs',
          (line) => logs.push(line),
        );
      if (expected === 'retry') {
        expect(read()).toEqual([{ id: 31 }]);
        expect(pages).toEqual([1, 2, 1]);
        expect(logs).toEqual([
          expect.stringMatching(
            /page=2.*expected=101.*actual=102.*attempt=1\/3/,
          ),
        ]);
      } else {
        expect(read).toThrow('ID');
        expect(pages).toEqual([1, 2]);
        expect(logs).toEqual([]);
      }
    },
  );

  it.each([
    [{ workflow_runs: [] }, 'total_count'],
    [{ total_count: '1', workflow_runs: [] }, 'total_count'],
    [{ total_count: 1, workflow_runs: null }, '配列'],
    [
      {
        total_count: 101,
        workflow_runs: Array.from({ length: 101 }, (_, i) => ({ id: i + 1 })),
      },
      '上限',
    ],
    [{ total_count: 0, workflow_runs: [{}] }, 'ID'],
    [{ total_count: 1, workflow_runs: [{ id: 1 }, { id: 1 }] }, 'ID'],
    [new Error('HTTP 403'), 'HTTP 403'],
  ] as const)(
    'never retries malformed or failed run pages %#',
    (response, reason) => {
      let reads = 0;
      expect(() =>
        fetchCompleteActionsList(
          () => {
            reads++;
            if (response instanceof Error) throw response;
            return response;
          },
          'workflow_runs',
          'runs',
        ),
      ).toThrow(reason);
      expect(reads).toBe(1);
    },
  );

  it.each(['jobs', 'check_runs'] as const)(
    'never retries mismatched %s',
    (key) => {
      let reads = 0;
      expect(() =>
        fetchCompleteActionsList(
          () => {
            reads++;
            return { total_count: 1, [key]: [] };
          },
          key,
          key,
        ),
      ).toThrow(InvalidActionsListError);
      expect(reads).toBe(1);
    },
  );

  it.each(['workflow_runs', 'jobs', 'check_runs'] as const)(
    'requires total_count on every %s page even when all IDs are present',
    (key) => {
      const first = Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }));
      const last = [{ id: 101 }];
      const fetchList = (missingPage?: number) =>
        fetchCompleteActionsList(
          (page) => ({
            ...(page === missingPage ? {} : { total_count: 101 }),
            [key]: page === 1 ? first : last,
          }),
          key,
          key,
        );

      expect(fetchList()).toEqual([...first, ...last]);
      expect(() => fetchList(1)).toThrow(InvalidActionsListError);
      expect(() => fetchList(2)).toThrow(InvalidActionsListError);
    },
  );

  it.each([null, { total_count: 1, jobs: [null] }])(
    'reports malformed API data as an invalid list (%j)',
    (response) => {
      expect(() =>
        fetchCompleteActionsList(() => response, 'jobs', 'jobs'),
      ).toThrow(InvalidActionsListError);
    },
  );

  it('stops before requesting another page once the total is exceeded', () => {
    const jobs = Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }));
    const pages: number[] = [];
    expect(() =>
      fetchCompleteActionsList(
        (page) => {
          pages.push(page);
          return { total_count: 99, jobs: page === 1 ? jobs : [] };
        },
        'jobs',
        'jobs',
      ),
    ).toThrow(InvalidActionsListError);
    expect(pages).toEqual([1]);
  });
});
