export type ModelRequirement = 'none' | 'partial' | 'optional' | 'required';

export type ChapterPart = 'setup' | 'part-1' | 'appendix';

export interface SolutionFileRef {
  filename: string;
  lang: string;
  sourcePath: string;
}

export interface ChapterMeta {
  slug: string;
  chapterNumber: string;
  order: number;
  part: ChapterPart;
  title: string;
  summary: string;
  modelRequirement: ModelRequirement;
  estimatedMinutes: number;
  prerequisites: string[];
  solutionFiles: SolutionFileRef[];
}

export type CurriculumFilter = 'all' | 'no-model' | 'uses-model' | 'incomplete';

export const PART_2_PREVIEW: readonly {
  chapterNumber: string;
  title: string;
}[] = [
  { chapterNumber: '17', title: 'モバイルテスト環境構築（Expo）' },
  { chapterNumber: '18', title: 'iOS・Android シミュレータでの操作と検証' },
  { chapterNumber: '19', title: 'クロスプラットフォーム構成と CI 実行' },
];

const MODEL_REQUIREMENT_LABELS: Record<ModelRequirement, string> = {
  none: 'モデル不要',
  partial: '一部モデル使用',
  optional: 'モデル任意',
  required: 'モデル必要',
};

export function sortChapters<T extends Pick<ChapterMeta, 'order'>>(
  chapters: readonly T[],
): T[] {
  return [...chapters].sort((a, b) => a.order - b.order);
}

export function getAdjacentChapters<
  T extends Pick<ChapterMeta, 'slug' | 'order'>,
>(
  chapters: readonly T[],
  currentSlug: string,
): { prev: T | null; next: T | null } {
  const sorted = sortChapters(chapters);
  const index = sorted.findIndex((chapter) => chapter.slug === currentSlug);
  if (index === -1) {
    return { prev: null, next: null };
  }
  return {
    prev: sorted[index - 1] ?? null,
    next: sorted[index + 1] ?? null,
  };
}

export function filterChapters<
  T extends Pick<ChapterMeta, 'slug' | 'modelRequirement'>,
>(
  chapters: readonly T[],
  filter: CurriculumFilter,
  completedSlugs: ReadonlySet<string>,
): T[] {
  switch (filter) {
    case 'all':
      return [...chapters];
    case 'no-model':
      return chapters.filter(
        (chapter) =>
          chapter.modelRequirement === 'none' ||
          chapter.modelRequirement === 'optional',
      );
    case 'uses-model':
      return chapters.filter((chapter) => chapter.modelRequirement !== 'none');
    case 'incomplete':
      return chapters.filter((chapter) => !completedSlugs.has(chapter.slug));
  }
}

export function getChapterUrl(slug: string): string {
  return `/chapters/${slug}/`;
}

type ChapterPartNumber = Pick<ChapterMeta, 'part' | 'chapterNumber'>;
type ChapterDisplayInput = Pick<
  ChapterMeta,
  'part' | 'chapterNumber' | 'title'
>;

export function formatChapterSidebarBadge(chapter: ChapterPartNumber): string {
  switch (chapter.part) {
    case 'setup':
      return '準備';
    case 'appendix':
      return `付${chapter.chapterNumber}`;
    case 'part-1':
      return chapter.chapterNumber;
  }
}

export function formatChapterListLabel(chapter: ChapterPartNumber): string {
  switch (chapter.part) {
    case 'setup':
      return '準備';
    case 'appendix':
      return `付録 ${chapter.chapterNumber}`;
    case 'part-1':
      return `第 ${chapter.chapterNumber} 章`;
  }
}

export function formatChapterShortLabel(chapter: ChapterPartNumber): string {
  switch (chapter.part) {
    case 'setup':
      return '環境セットアップ';
    case 'appendix':
      return `付録 ${chapter.chapterNumber}`;
    case 'part-1':
      return `第 ${chapter.chapterNumber} 章`;
  }
}

export function formatChapterDisplayTitle(
  chapter: ChapterDisplayInput,
  separator = '　',
): string {
  if (chapter.part === 'setup') {
    return chapter.title;
  }
  return `${formatChapterListLabel(chapter)}${separator}${chapter.title}`;
}

export function formatModelRequirement(req: ModelRequirement): string {
  return MODEL_REQUIREMENT_LABELS[req];
}

export function calculateProgress(
  totalSlugs: readonly string[],
  completedSlugs: ReadonlySet<string>,
): { completed: number; total: number; percent: number } {
  const total = totalSlugs.length;
  if (total === 0) {
    return { completed: 0, total: 0, percent: 0 };
  }
  const completed = totalSlugs.filter((slug) =>
    completedSlugs.has(slug),
  ).length;
  const percent = Math.round((completed / total) * 100);
  return { completed, total, percent };
}

export function getResumeChapter<T extends Pick<ChapterMeta, 'slug' | 'order'>>(
  chapters: readonly T[],
  completedSlugs: ReadonlySet<string>,
): T | null {
  const sorted = sortChapters(chapters);
  const first = sorted[0];
  if (!first) {
    return null;
  }
  const hasStartedMainTrack = sorted.some(
    (chapter) => chapter.order >= 1 && completedSlugs.has(chapter.slug),
  );
  if (hasStartedMainTrack) {
    const nextMainTrack = sorted.find(
      (chapter) => chapter.order >= 1 && !completedSlugs.has(chapter.slug),
    );
    if (nextMainTrack) {
      return nextMainTrack;
    }
  }
  return sorted.find((chapter) => !completedSlugs.has(chapter.slug)) ?? first;
}
