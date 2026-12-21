import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { maskAstroIgnoredBlocks } from './astro-ts-snippets';
import {
  type ChapterPart,
  filterChapters,
  type ModelRequirement,
  PART_2_PREVIEW,
  sortChapters,
} from './chapter-utils';
import { linesOutsideFences } from './site-guards';

const CHAPTERS_DIR = new URL('../content/chapters/', import.meta.url);

function frontmatterValue(source: string, key: string): string {
  const frontmatter = source.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
  const match = frontmatter.match(
    new RegExp(`^${key}:\\s*(["']?)(.*)\\1\\s*$`, 'm'),
  );
  if (!match) throw new Error(`frontmatter has no ${key}`);
  return match[2];
}

const CHAPTERS = readdirSync(CHAPTERS_DIR)
  .filter((file) => file.endsWith('.mdx'))
  .map((file) => {
    const source = readFileSync(new URL(file, CHAPTERS_DIR), 'utf8');
    return {
      slug: file.replace(/\.mdx$/, ''),
      order: Number(frontmatterValue(source, 'order')),
      part: frontmatterValue(source, 'part') as ChapterPart,
      chapterNumber: frontmatterValue(source, 'chapterNumber'),
      modelRequirement: frontmatterValue(
        source,
        'modelRequirement',
      ) as ModelRequirement,
      source,
    };
  });

const PART_1_NUMBERS = CHAPTERS.filter(({ part }) => part === 'part-1').map(
  ({ chapterNumber }) => Number(chapterNumber),
);

describe('chapter order', () => {
  it('gives every chapter its own order', () => {
    expect(CHAPTERS.length).toBeGreaterThan(0);
    const orders = CHAPTERS.map(({ order }) => order);
    expect(
      orders.filter((order, index) => orders.indexOf(order) !== index),
    ).toEqual([]);
  });

  it('leads from the setup page through Part 1 to the appendices', () => {
    const parts = sortChapters(CHAPTERS).map(({ part }) => part);
    const sections = parts.filter((part, index) => part !== parts[index - 1]);
    expect(sections).toEqual<ChapterPart[]>(['setup', 'part-1', 'appendix']);
  });

  it('walks Part 1 by chapter number from 00 without gaps', () => {
    const numbers = sortChapters(CHAPTERS)
      .filter(({ part }) => part === 'part-1')
      .map(({ chapterNumber }) => Number(chapterNumber));
    expect(numbers.length).toBeGreaterThan(0);
    expect(numbers).toEqual(numbers.map((_, index) => index));
  });
});

describe('PART_2_PREVIEW', () => {
  it('numbers each previewed chapter after the last published Part 1 chapter, once each in ascending order, with a title', () => {
    expect(PART_2_PREVIEW.length).toBeGreaterThan(0);
    expect(PART_1_NUMBERS.length).toBeGreaterThan(0);
    const lastPublished = Math.max(...PART_1_NUMBERS);
    const numbers = PART_2_PREVIEW.map(({ chapterNumber }) =>
      Number(chapterNumber),
    );

    expect(numbers.filter((number) => !(number > lastPublished))).toEqual([]);
    expect(numbers).toEqual([...new Set(numbers)].sort((a, b) => a - b));
    for (const { title } of PART_2_PREVIEW) {
      expect(title.trim()).not.toBe('');
    }
  });
});

describe('connection guidance', () => {
  const LOCAL_SANDBOX_NOTICE =
    '第 15 章の実習にはローカルの Testing Sandbox が必要です。';

  it.each([
    'src/content/chapters/setup.mdx',
    'src/pages/index.astro',
    'README.md',
  ])(
    'tells readers of %s that chapter 15 needs the local Testing Sandbox',
    (path) => {
      const text = readFileSync(
        new URL(`../../${path}`, import.meta.url),
        'utf8',
      );
      expect(text).toContain(LOCAL_SANDBOX_NOTICE);
    },
  );
});

describe('no-model learning path and filter consistency', () => {
  const CHAPTERS_BY_SLUG = new Map(CHAPTERS.map((ch) => [ch.slug, ch]));
  const NO_MODEL_PATH_PARTIAL_SLUGS = [
    '08-debugging',
    '11-page-objects-and-visual',
  ] as const;

  function extractSection(source: string, heading: string): string | undefined {
    const lines = linesOutsideFences(source);
    const headingLine = `## ${heading}`;
    const start = lines.findIndex((line) => line.trimEnd() === headingLine);
    if (start === -1) return undefined;

    const body: string[] = [];
    for (let i = start + 1; i < lines.length; i += 1) {
      if (/^##\s/.test(lines[i])) break;
      body.push(lines[i]);
    }
    return body.join('\n').trim();
  }

  function extractChapterSlugs(text: string): string[] {
    return [...text.matchAll(/\/chapters\/([a-z0-9-]+)\//g)].map(
      (match) => match[1],
    );
  }

  function extractNoModelGuideSlugs(astroSource: string): string[] | undefined {
    const guideSection = maskAstroIgnoredBlocks(astroSource).match(
      /<section\b[^>]*\bdata-no-model-path\b[^>]*>([\s\S]*?)<\/section>/,
    )?.[1];
    if (guideSection === undefined) return undefined;
    return extractChapterSlugs(guideSection);
  }

  // ## 前提 の箇条書き項目（折り返し継続行を含む）のみを対象とし、箇条書き外の補足段落（任意のスキップ案内など）は必須前提とみなさない。
  function extractPrerequisiteBulletSlugs(section: string): string[] {
    const bulletLines: string[] = [];
    let inBullet = false;
    let seenBullet = false;

    for (const line of section.split(/\r?\n/)) {
      if (/^\s*[-*+]\s+/.test(line)) {
        inBullet = true;
        seenBullet = true;
        bulletLines.push(line);
      } else if (line.trim() === '') {
        inBullet = false;
      } else if (
        (inBullet || (seenBullet && /^(?: {2,}|\t)/.test(line))) &&
        !/^(?:#|>|\|)/.test(line.trim())
      ) {
        inBullet = true;
        bulletLines.push(line);
      } else {
        inBullet = false;
        seenBullet = false;
      }
    }

    return extractChapterSlugs(bulletLines.join('\n'));
  }

  it('extracts multi-line prerequisite sections across blank lines, wrapped continuations, trailing heading spaces, and EOF while ignoring fenced code blocks and MDX comments', () => {
    const withNextHeading = [
      '## 前提   ',
      '',
      '- [第 04 章](/chapters/04-test-structure/)を終えており、',
      '  [第 06 章](/chapters/06-agent-steps/)の修了が必須です。',
      '- 別の前提項目',
      '[第 07 章](/chapters/07-replay-cache/)も前提です。',
      '',
      '```md',
      '- [第 13 章](/chapters/13-explore/)のコード例内箇条書きは無視されます。',
      '```',
      '',
      '{/* - [第 14 章](/chapters/14-coding-agents-mcp-bug-bash/)のコメント内箇条書きも無視されます。 */}',
      '',
      '補足として[第 13 章](/chapters/13-explore/)も参照できます。',
      '',
      '## 一緒にやってみる',
      '',
      '- [第 12 章](/chapters/12-ci-and-reporters/)への本文リンク。',
    ].join('\n');

    const extracted = extractSection(withNextHeading, '前提');
    expect(extracted).toBeDefined();
    expect(extractPrerequisiteBulletSlugs(extracted ?? '')).toEqual([
      '04-test-structure',
      '06-agent-steps',
      '07-replay-cache',
    ]);

    const atEof = [
      '## 概要',
      '',
      '本文',
      '',
      '## 前提',
      '',
      '- [第 05 章](/chapters/05-app-and-browser/)を終えていること。',
      '- [第 09 章](/chapters/09-authentication/)を終えていること。',
    ].join('\n');

    const eofExtracted = extractSection(atEof, '前提');
    expect(eofExtracted).toBeDefined();
    expect(extractPrerequisiteBulletSlugs(eofExtracted ?? '')).toEqual([
      '05-app-and-browser',
      '09-authentication',
    ]);
    expect(extractSection(atEof, '存在しない見出し')).toBeUndefined();
  });

  it('ignores HTML and JSX comments when extracting links from the curriculum no-model guide', () => {
    const astroSource = [
      '<section data-no-model-path>',
      '  <a href="/chapters/01-setup-and-first-run/">第 01 章</a>',
      '  <!-- <a href="/chapters/08-debugging/">第 08 章</a> -->',
      '  {/* <a href="/chapters/11-page-objects-and-visual/">第 11 章</a> */}',
      '</section>',
    ].join('\n');

    expect(extractNoModelGuideSlugs(astroSource)).toEqual([
      '01-setup-and-first-run',
    ]);
    expect(
      extractNoModelGuideSlugs(
        '<!-- <section data-no-model-path><a href="/chapters/01-setup-and-first-run/">第 01 章</a></section> -->',
      ),
    ).toBeUndefined();
  });

  it('classifies real chapters consistently across no-model and uses-model filters', () => {
    const sorted = sortChapters(CHAPTERS);
    const noModel = filterChapters(sorted, 'no-model', new Set());
    const usesModel = filterChapters(sorted, 'uses-model', new Set());

    expect(noModel.length).toBeGreaterThan(0);
    expect(usesModel.length).toBeGreaterThan(0);
    expect(noModel.map((ch) => ch.slug)).toEqual(
      sorted
        .filter(
          (ch) =>
            ch.modelRequirement === 'none' ||
            ch.modelRequirement === 'optional',
        )
        .map((ch) => ch.slug),
    );
    expect(usesModel.map((ch) => ch.slug)).toEqual(
      sorted
        .filter((ch) => ch.modelRequirement !== 'none')
        .map((ch) => ch.slug),
    );
    for (const ch of sorted.filter((c) => c.modelRequirement === 'optional')) {
      expect(noModel.map((c) => c.slug)).toContain(ch.slug);
      expect(usesModel.map((c) => c.slug)).toContain(ch.slug);
    }
    for (const ch of noModel) {
      expect(ch.modelRequirement).not.toBe('partial');
      expect(ch.modelRequirement).not.toBe('required');
    }
  });

  it('lists valid non-required chapters covering all none, optional, and filter-hidden partial path chapters in the curriculum no-model guide', () => {
    const curriculumSource = readFileSync(
      new URL('../pages/curriculum.astro', import.meta.url),
      'utf8',
    );
    const linkedSlugs = extractNoModelGuideSlugs(curriculumSource);

    expect(linkedSlugs).toBeDefined();
    expect((linkedSlugs ?? []).length).toBeGreaterThan(0);

    for (const slug of linkedSlugs ?? []) {
      const chapter = CHAPTERS_BY_SLUG.get(slug);
      expect(
        chapter,
        `unknown chapter slug "${slug}" in no-model guide`,
      ).toBeDefined();
      expect(
        chapter?.modelRequirement,
        `required-model chapter "${slug}" must not appear in the no-model guide`,
      ).not.toBe('required');
    }

    const linkedSet = new Set(linkedSlugs);
    for (const ch of CHAPTERS) {
      if (
        ch.modelRequirement === 'none' ||
        ch.modelRequirement === 'optional'
      ) {
        expect(
          linkedSet.has(ch.slug),
          `chapter "${ch.slug}" (${ch.modelRequirement}) should be linked in the no-model guide`,
        ).toBe(true);
      }
    }

    const noModelFilterSlugs = new Set(
      filterChapters(sortChapters(CHAPTERS), 'no-model', new Set()).map(
        (ch) => ch.slug,
      ),
    );
    for (const slug of NO_MODEL_PATH_PARTIAL_SLUGS) {
      const chapter = CHAPTERS_BY_SLUG.get(slug);
      expect(chapter?.modelRequirement).toBe('partial');
      expect(noModelFilterSlugs.has(slug)).toBe(false);
      expect(
        linkedSet.has(slug),
        `partial chapter "${slug}" is hidden by the no-model filter and must be linked in the no-model guide`,
      ).toBe(true);
    }
  });

  it('does not link model-required chapters in prerequisite bullets of model-none chapters', () => {
    const noneChapters = CHAPTERS.filter(
      (ch) => ch.modelRequirement === 'none',
    );
    expect(noneChapters.length).toBeGreaterThan(0);

    let inspectedChapters = 0;
    let inspectedLinks = 0;

    for (const ch of noneChapters) {
      const prereqSection = extractSection(ch.source, '前提');
      if (prereqSection === undefined) continue;

      inspectedChapters += 1;
      expect(
        prereqSection.length,
        `model-none chapter "${ch.slug}" has an empty 前提 section`,
      ).toBeGreaterThan(0);

      const slugs = extractPrerequisiteBulletSlugs(prereqSection);
      expect(
        slugs.length,
        `model-none chapter "${ch.slug}" has no chapter links in 前提 bullets`,
      ).toBeGreaterThan(0);

      for (const slug of slugs) {
        inspectedLinks += 1;
        const target = CHAPTERS_BY_SLUG.get(slug);
        expect(
          target,
          `model-none chapter "${ch.slug}" links unknown chapter "${slug}" in 前提`,
        ).toBeDefined();
        expect(
          target?.modelRequirement,
          `model-none chapter "${ch.slug}" links model-required chapter "${slug}" in 前提`,
        ).not.toBe('required');
      }
    }

    expect(inspectedChapters).toBeGreaterThan(0);
    expect(inspectedLinks).toBeGreaterThan(0);
  });
});
