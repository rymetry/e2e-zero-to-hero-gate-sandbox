import { describe, expect, it } from 'vitest';
import {
  type ChapterPart,
  calculateProgress,
  filterChapters,
  formatChapterDisplayTitle,
  formatChapterListLabel,
  formatChapterShortLabel,
  formatChapterSidebarBadge,
  formatModelRequirement,
  getAdjacentChapters,
  getChapterUrl,
  getResumeChapter,
  type ModelRequirement,
  sortChapters,
} from './chapter-utils';

describe('sortChapters', () => {
  it('sorts chapters ascending by order without mutating input', () => {
    const input = [
      { slug: '03-expect', order: 30 },
      { slug: '01-setup', order: 10 },
      { slug: '02-locators', order: 20 },
    ];
    const snapshot = [...input];

    const result = sortChapters(input);

    expect(result).toEqual([
      { slug: '01-setup', order: 10 },
      { slug: '02-locators', order: 20 },
      { slug: '03-expect', order: 30 },
    ]);
    expect(input).toEqual(snapshot);
    expect(result).not.toBe(input);
  });

  it('returns an empty array for empty input', () => {
    expect(sortChapters([])).toEqual([]);
  });
});

describe('getAdjacentChapters', () => {
  const chapters = [
    { slug: '03-expect', order: 3 },
    { slug: '01-setup', order: 1 },
    { slug: '02-locators', order: 2 },
  ];

  it('returns null prev and next chapter for the first chapter in order', () => {
    expect(getAdjacentChapters(chapters, '01-setup')).toEqual({
      prev: null,
      next: { slug: '02-locators', order: 2 },
    });
  });

  it('returns both prev and next chapters for a middle chapter', () => {
    expect(getAdjacentChapters(chapters, '02-locators')).toEqual({
      prev: { slug: '01-setup', order: 1 },
      next: { slug: '03-expect', order: 3 },
    });
  });

  it('returns prev chapter and null next for the last chapter in order', () => {
    expect(getAdjacentChapters(chapters, '03-expect')).toEqual({
      prev: { slug: '02-locators', order: 2 },
      next: null,
    });
  });

  it('returns null for both prev and next when slug is not found', () => {
    expect(getAdjacentChapters(chapters, 'missing-slug')).toEqual({
      prev: null,
      next: null,
    });
  });
});

describe('filterChapters', () => {
  const chapters = [
    { slug: '01-setup', modelRequirement: 'none' as const },
    { slug: '06-agent', modelRequirement: 'required' as const },
    { slug: '07-cache', modelRequirement: 'partial' as const },
    { slug: '12-ci', modelRequirement: 'optional' as const },
  ];
  const completed = new Set(['01-setup', '07-cache']);

  it('returns a copy of all chapters when filter is all', () => {
    const result = filterChapters(chapters, 'all', completed);
    expect(result).toEqual(chapters);
    expect(result).not.toBe(chapters);
  });

  it('returns none and optional chapters when filter is no-model', () => {
    expect(filterChapters(chapters, 'no-model', completed)).toEqual([
      { slug: '01-setup', modelRequirement: 'none' },
      { slug: '12-ci', modelRequirement: 'optional' },
    ]);
  });

  it('returns partial, optional, and required chapters when filter is uses-model', () => {
    expect(filterChapters(chapters, 'uses-model', completed)).toEqual([
      { slug: '06-agent', modelRequirement: 'required' },
      { slug: '07-cache', modelRequirement: 'partial' },
      { slug: '12-ci', modelRequirement: 'optional' },
    ]);
  });

  it('includes optional chapters in both no-model and uses-model filters', () => {
    const noModelSlugs = filterChapters(chapters, 'no-model', completed).map(
      (chapter) => chapter.slug,
    );
    const usesModelSlugs = filterChapters(
      chapters,
      'uses-model',
      completed,
    ).map((chapter) => chapter.slug);

    expect(noModelSlugs).toContain('12-ci');
    expect(usesModelSlugs).toContain('12-ci');
    expect(noModelSlugs).not.toContain('06-agent');
    expect(noModelSlugs).not.toContain('07-cache');
  });

  it('returns only uncompleted chapters when filter is incomplete', () => {
    expect(filterChapters(chapters, 'incomplete', completed)).toEqual([
      { slug: '06-agent', modelRequirement: 'required' },
      { slug: '12-ci', modelRequirement: 'optional' },
    ]);
  });
});

describe('getChapterUrl', () => {
  it('formats chapter slug with leading and trailing slashes', () => {
    expect(getChapterUrl('01-setup-and-first-run')).toBe(
      '/chapters/01-setup-and-first-run/',
    );
  });
});

describe('formatChapterSidebarBadge', () => {
  it.each<[ChapterPart, string, string]>([
    ['setup', '準備', '準備'],
    ['setup', 'S', '準備'],
    ['part-1', '00', '00'],
    ['part-1', '14', '14'],
    ['appendix', 'A', '付A'],
    ['appendix', 'B', '付B'],
  ])('formats %s (%s) as %s', (part, chapterNumber, expected) => {
    expect(formatChapterSidebarBadge({ part, chapterNumber })).toBe(expected);
  });
});

describe('formatChapterListLabel', () => {
  it.each<[ChapterPart, string, string]>([
    ['setup', '準備', '準備'],
    ['setup', 'S', '準備'],
    ['part-1', '00', '第 00 章'],
    ['part-1', '12', '第 12 章'],
    ['appendix', 'A', '付録 A'],
    ['appendix', 'B', '付録 B'],
  ])('formats %s (%s) as %s', (part, chapterNumber, expected) => {
    expect(formatChapterListLabel({ part, chapterNumber })).toBe(expected);
  });
});

describe('formatChapterShortLabel', () => {
  it.each<[ChapterPart, string, string]>([
    ['setup', '準備', '環境セットアップ'],
    ['setup', 'S', '環境セットアップ'],
    ['part-1', '01', '第 01 章'],
    ['part-1', '14', '第 14 章'],
    ['appendix', 'A', '付録 A'],
    ['appendix', 'B', '付録 B'],
  ])('formats %s (%s) as %s', (part, chapterNumber, expected) => {
    expect(formatChapterShortLabel({ part, chapterNumber })).toBe(expected);
  });
});

describe('formatChapterDisplayTitle', () => {
  it('returns raw title without prefix or separator for setup chapters', () => {
    expect(
      formatChapterDisplayTitle({
        part: 'setup',
        chapterNumber: '準備',
        title: '環境セットアップ',
      }),
    ).toBe('環境セットアップ');
    expect(
      formatChapterDisplayTitle(
        {
          part: 'setup',
          chapterNumber: '準備',
          title: '環境セットアップ',
        },
        ' ',
      ),
    ).toBe('環境セットアップ');
  });

  it('uses full-width space by default and honors custom separators for part-1 and appendix', () => {
    expect(
      formatChapterDisplayTitle({
        part: 'part-1',
        chapterNumber: '02',
        title: 'ロケータ',
      }),
    ).toBe('第 02 章　ロケータ');
    expect(
      formatChapterDisplayTitle(
        {
          part: 'part-1',
          chapterNumber: '02',
          title: 'ロケータ',
        },
        ' ',
      ),
    ).toBe('第 02 章 ロケータ');

    expect(
      formatChapterDisplayTitle({
        part: 'appendix',
        chapterNumber: 'A',
        title: 'プロジェクトツール',
      }),
    ).toBe('付録 A　プロジェクトツール');
    expect(
      formatChapterDisplayTitle(
        {
          part: 'appendix',
          chapterNumber: 'B',
          title: '補足資料',
        },
        ' ',
      ),
    ).toBe('付録 B 補足資料');
  });
});

describe('formatModelRequirement', () => {
  it.each<[ModelRequirement, string]>([
    ['none', 'モデル不要'],
    ['partial', '一部モデル使用'],
    ['optional', 'モデル任意'],
    ['required', 'モデル必要'],
  ])('formats %s as %s', (requirement, expected) => {
    expect(formatModelRequirement(requirement)).toBe(expected);
  });
});

describe('calculateProgress', () => {
  it('returns zero counts and percent when totalSlugs is empty', () => {
    expect(calculateProgress([], new Set(['01-setup']))).toEqual({
      completed: 0,
      total: 0,
      percent: 0,
    });
  });

  it('counts only completed slugs present in totalSlugs and rounds percent', () => {
    const allSlugs = ['01-setup', '02-locators', '03-expect'];

    expect(calculateProgress(allSlugs, new Set())).toEqual({
      completed: 0,
      total: 3,
      percent: 0,
    });
    expect(
      calculateProgress(allSlugs, new Set(['01-setup', 'unknown-slug'])),
    ).toEqual({
      completed: 1,
      total: 3,
      percent: 33,
    });
    expect(
      calculateProgress(allSlugs, new Set(['01-setup', '03-expect'])),
    ).toEqual({
      completed: 2,
      total: 3,
      percent: 67,
    });
    expect(calculateProgress(allSlugs, new Set(allSlugs))).toEqual({
      completed: 3,
      total: 3,
      percent: 100,
    });
  });
});

describe('getResumeChapter', () => {
  const chapters = [
    { slug: '03-expect', order: 3 },
    { slug: '01-setup', order: 1 },
    { slug: '02-locators', order: 2 },
  ];

  it('returns null when chapters list is empty', () => {
    expect(getResumeChapter([], new Set())).toBeNull();
  });

  it('returns the first incomplete chapter by order', () => {
    expect(getResumeChapter(chapters, new Set())).toEqual({
      slug: '01-setup',
      order: 1,
    });
    expect(
      getResumeChapter(chapters, new Set(['01-setup', '03-expect'])),
    ).toEqual({
      slug: '02-locators',
      order: 2,
    });
  });

  it('returns the first chapter in order when all chapters are completed', () => {
    expect(
      getResumeChapter(
        chapters,
        new Set(['01-setup', '02-locators', '03-expect']),
      ),
    ).toEqual({
      slug: '01-setup',
      order: 1,
    });
  });

  describe('with setup (-1) and chapter 00 (0) before main track (order >= 1)', () => {
    const curriculum = [
      { slug: '10-api-testing', order: 10 },
      { slug: '02-locators', order: 2 },
      { slug: 'setup', order: -1 },
      { slug: '06-agent-steps', order: 6 },
      { slug: '00-typescript-basics', order: 0 },
      { slug: 'a1-appendix', order: 15 },
      { slug: '01-setup-and-first-run', order: 1 },
      { slug: '05-app-and-browser', order: 5 },
    ];

    it('follows setup and 00 in order while no main-track chapter is completed', () => {
      expect(getResumeChapter(curriculum, new Set())).toEqual({
        slug: 'setup',
        order: -1,
      });
      expect(getResumeChapter(curriculum, new Set(['setup']))).toEqual({
        slug: '00-typescript-basics',
        order: 0,
      });
      expect(
        getResumeChapter(curriculum, new Set(['00-typescript-basics'])),
      ).toEqual({
        slug: 'setup',
        order: -1,
      });
    });

    it('skips 00 when setup and 01 are completed', () => {
      expect(
        getResumeChapter(
          curriculum,
          new Set(['setup', '01-setup-and-first-run']),
        ),
      ).toEqual({
        slug: '02-locators',
        order: 2,
      });
    });

    it('skips uncompleted setup for existing learners who completed 00 through 05', () => {
      expect(
        getResumeChapter(
          curriculum,
          new Set([
            '00-typescript-basics',
            '01-setup-and-first-run',
            '02-locators',
            '05-app-and-browser',
          ]),
        ),
      ).toEqual({
        slug: '06-agent-steps',
        order: 6,
      });
    });

    it('returns the earliest incomplete main-track chapter when reading ahead', () => {
      expect(
        getResumeChapter(
          curriculum,
          new Set([
            'setup',
            '00-typescript-basics',
            '01-setup-and-first-run',
            '10-api-testing',
          ]),
        ),
      ).toEqual({
        slug: '02-locators',
        order: 2,
      });
      expect(getResumeChapter(curriculum, new Set(['02-locators']))).toEqual({
        slug: '01-setup-and-first-run',
        order: 1,
      });
    });

    it('falls back to incomplete setup or 00 once all main-track chapters are completed, and to setup when all are done', () => {
      const mainTrackSlugs = [
        '01-setup-and-first-run',
        '02-locators',
        '05-app-and-browser',
        '06-agent-steps',
        '10-api-testing',
        'a1-appendix',
      ];

      expect(getResumeChapter(curriculum, new Set(mainTrackSlugs))).toEqual({
        slug: 'setup',
        order: -1,
      });
      expect(
        getResumeChapter(curriculum, new Set(['setup', ...mainTrackSlugs])),
      ).toEqual({
        slug: '00-typescript-basics',
        order: 0,
      });
      expect(
        getResumeChapter(
          curriculum,
          new Set(['setup', '00-typescript-basics', ...mainTrackSlugs]),
        ),
      ).toEqual({
        slug: 'setup',
        order: -1,
      });
    });
  });
});
