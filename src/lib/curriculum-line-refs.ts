import { scanChapterTsFences } from './chapter-ts-snippets';

export type LineRefKind = 'test-selector' | 'code-line';

const ACTION_NEEDLES = {
  'app.open': '.open(',
  'locator.fill': '.fill(',
  'locator.tap': '.tap(',
  'locator.click': '.click(',
  'locator.waitFor': '.waitFor(',
  'agent.act': '.act(',
  'agent.assert': '.assert(',
  'expect.toBeVisible': '.toBeVisible(',
  'expect.toHaveText': '.toHaveText(',
  'expect.toContainText': '.toContainText(',
} as const satisfies Record<string, string>;

export type LineRefAction = keyof typeof ACTION_NEEDLES;

export interface ChapterLineRef {
  readonly chapterSlug: string;
  readonly sourceLine: number;
  readonly filePath: string;
  readonly targetLine: number;
  readonly targetColumn?: number;
  readonly kind: LineRefKind;
  readonly expectedAction?: LineRefAction;
}

export type LineRefIssueKind =
  | 'missing-file'
  | 'line-out-of-range'
  | 'blank-or-comment-line'
  | 'invalid-column'
  | 'not-a-test-declaration'
  | 'action-mismatch';

export interface LineRefIssue {
  readonly kind: LineRefIssueKind;
  readonly ref: ChapterLineRef;
  readonly detail: string;
}

export interface LineRefCorpus {
  readonly byChapter: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly solutions: ReadonlyMap<string, string>;
}

const FILE_LINE_REF_PATTERN =
  /(?<![A-Za-z0-9._/-])((?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.m?ts):(\d+)(?::(\d+))?(?![A-Za-z0-9._/-])/g;

const PATH_QUALIFIED_TEST_FILE_PATTERN =
  /(?<![A-Za-z0-9._/-])((?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.e2e\.m?ts)(?![A-Za-z0-9._/-])/g;

const TEST_DECLARATION_PATTERN =
  /^\s*test(?:\.(?:only|skip|fixme|fail|todo|setup))?\(/;

const TOP_LEVEL_TEST_DECLARATION_PATTERN =
  /^test(?:\.(?:only|skip|fixme|fail|todo|setup))?\(/;

const COMMENT_OR_BLANK_PATTERN = /^\s*(?:$|\/\/|\/\*|\*)/;

const ACTION_TAG_PATTERN = new RegExp(
  `(?<![A-Za-z0-9._])\`?(${Object.keys(ACTION_NEEDLES)
    .map((key) => key.replace('.', '\\.'))
    .join('|')})\`?(?![A-Za-z0-9._])`,
  'g',
);

function classifyRefKind(lineText: string, matchedText: string): LineRefKind {
  const escaped = matchedText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (
    new RegExp(`\\be2e\\s+run\\b[^\\n]*${escaped}`).test(lineText) ||
    new RegExp(`\\btest\\s*:\\s*["']${escaped}["']`).test(lineText) ||
    new RegExp(`\\bFailed\\b[^\\n]*${escaped}\\s*>`).test(lineText)
  ) {
    return 'test-selector';
  }
  return 'code-line';
}

function detectExpectedAction(
  lineText: string,
  refIndex: number,
  kind: LineRefKind,
): LineRefAction | undefined {
  if (kind !== 'code-line') return undefined;
  const before = lineText.slice(0, refIndex);
  let lastAction: LineRefAction | undefined;
  for (const match of before.matchAll(ACTION_TAG_PATTERN)) {
    lastAction = match[1] as LineRefAction;
  }
  return lastAction;
}

export function extractChapterLineRefs(
  chapterSlug: string,
  source: string,
): ChapterLineRef[] {
  const refs: ChapterLineRef[] = [];
  const lines = source.split(/\r?\n/);

  for (const [index, lineText] of lines.entries()) {
    for (const match of lineText.matchAll(FILE_LINE_REF_PATTERN)) {
      const matchedText = match[0];
      const filePath = match[1];
      const targetLine = Number(match[2]);
      const targetColumn =
        match[3] !== undefined ? Number(match[3]) : undefined;
      const kind = classifyRefKind(lineText, matchedText);
      const expectedAction = detectExpectedAction(lineText, match.index, kind);

      refs.push({
        chapterSlug,
        sourceLine: index + 1,
        filePath,
        targetLine,
        ...(targetColumn !== undefined ? { targetColumn } : {}),
        kind,
        ...(expectedAction !== undefined ? { expectedAction } : {}),
      });
    }
  }

  return refs;
}

function firstCodeLine(code: string): string | undefined {
  for (const line of code.split(/\r?\n/)) {
    if (!COMMENT_OR_BLANK_PATTERN.test(line)) {
      return line;
    }
  }
  return undefined;
}

function mentionsOtherTestFile(
  lines: readonly string[],
  fromLine: number,
  toLine: number,
  activeFilePath: string,
): boolean {
  const segment = lines.slice(fromLine, toLine - 1).join('\n');
  for (const match of segment.matchAll(PATH_QUALIFIED_TEST_FILE_PATTERN)) {
    if (match[1] !== activeFilePath) {
      return true;
    }
  }
  return false;
}

export function assembleTitledTestFile(
  mdxSource: string,
  titledFilePath: string,
): string | undefined {
  const fences = scanChapterTsFences(mdxSource);
  const lines = mdxSource.split(/\r?\n/);
  const startIndex = fences.findIndex(
    (fence) => fence.normalizedPath === titledFilePath,
  );
  if (startIndex === -1) return undefined;

  const start = fences[startIndex];
  const blocks = [start.code];
  let prevEndLine = start.endLine;

  for (let i = startIndex + 1; i < fences.length; i += 1) {
    const next = fences[i];
    if (next.rawTitle !== undefined) break;
    if (
      mentionsOtherTestFile(lines, prevEndLine, next.fenceLine, titledFilePath)
    ) {
      break;
    }

    const first = firstCodeLine(next.code);
    if (first !== undefined && TOP_LEVEL_TEST_DECLARATION_PATTERN.test(first)) {
      blocks.push(next.code);
      prevEndLine = next.endLine;
    }
  }

  return blocks.join('\n\n');
}

function resolveInMap(
  filePath: string,
  chapterSlug: string,
  files: ReadonlyMap<string, string>,
): string | undefined {
  const direct = files.get(filePath);
  if (direct !== undefined) return direct;
  if (filePath.includes('/')) return undefined;

  const chapterMatch = files.get(`tests/${chapterSlug}/${filePath}`);
  if (chapterMatch !== undefined) return chapterMatch;

  const suffix = `/${filePath}`;
  const matches = [...files.entries()].filter(([path]) =>
    path.endsWith(suffix),
  );
  return matches.length === 1 ? matches[0][1] : undefined;
}

function resolveInSolutions(
  filePath: string,
  chapterSlug: string,
  solutions: ReadonlyMap<string, string>,
): string | undefined {
  return (
    solutions.get(filePath) ?? solutions.get(`tests/${chapterSlug}/${filePath}`)
  );
}

function resolveTargetCode(
  ref: ChapterLineRef,
  corpus: LineRefCorpus,
): string | undefined {
  const chapterFiles = corpus.byChapter.get(ref.chapterSlug);
  if (chapterFiles) {
    const local = resolveInMap(ref.filePath, ref.chapterSlug, chapterFiles);
    if (local !== undefined) return local;
  }

  const fromSolution = resolveInSolutions(
    ref.filePath,
    ref.chapterSlug,
    corpus.solutions,
  );
  if (fromSolution !== undefined) return fromSolution;

  if (!ref.filePath.includes('/')) return undefined;

  const crossChapterMatches: string[] = [];
  for (const files of corpus.byChapter.values()) {
    const hit = files.get(ref.filePath);
    if (hit !== undefined) {
      crossChapterMatches.push(hit);
    }
  }
  return crossChapterMatches.length === 1 ? crossChapterMatches[0] : undefined;
}

export function verifyChapterLineRefs(
  refs: readonly ChapterLineRef[],
  corpus: LineRefCorpus,
): LineRefIssue[] {
  const issues: LineRefIssue[] = [];

  for (const ref of refs) {
    const code = resolveTargetCode(ref, corpus);
    if (code === undefined) {
      issues.push({
        kind: 'missing-file',
        ref,
        detail: `target file "${ref.filePath}" was not found`,
      });
      continue;
    }

    const lines = code.split(/\r?\n/);
    if (ref.targetLine < 1 || ref.targetLine > lines.length) {
      issues.push({
        kind: 'line-out-of-range',
        ref,
        detail: `line ${ref.targetLine} is outside 1..${lines.length}`,
      });
      continue;
    }

    const lineText = lines[ref.targetLine - 1];
    if (COMMENT_OR_BLANK_PATTERN.test(lineText)) {
      issues.push({
        kind: 'blank-or-comment-line',
        ref,
        detail: `line ${ref.targetLine} is blank or comment-only: ${JSON.stringify(lineText)}`,
      });
      continue;
    }

    if (ref.targetColumn !== undefined) {
      if (
        ref.targetColumn < 1 ||
        ref.targetColumn > lineText.length ||
        /\s/.test(lineText[ref.targetColumn - 1])
      ) {
        issues.push({
          kind: 'invalid-column',
          ref,
          detail: `column ${ref.targetColumn} on line ${ref.targetLine} is invalid: ${JSON.stringify(lineText)}`,
        });
        continue;
      }
    }

    if (
      ref.kind === 'test-selector' &&
      !TEST_DECLARATION_PATTERN.test(lineText)
    ) {
      issues.push({
        kind: 'not-a-test-declaration',
        ref,
        detail: `line ${ref.targetLine} is not a test(...) declaration: ${JSON.stringify(lineText)}`,
      });
      continue;
    }

    if (ref.expectedAction !== undefined) {
      const needle = ACTION_NEEDLES[ref.expectedAction];
      if (!lineText.includes(needle)) {
        issues.push({
          kind: 'action-mismatch',
          ref,
          detail: `line ${ref.targetLine} does not match ${ref.expectedAction}: ${JSON.stringify(lineText)}`,
        });
      }
    }
  }

  return issues;
}
