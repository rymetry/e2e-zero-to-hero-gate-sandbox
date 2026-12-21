import { posix } from 'node:path';
import { MetaOptions } from 'astro-expressive-code';

export interface ChapterTsSnippet {
  readonly chapterSlug: string;
  readonly rawTitle: string;
  readonly normalizedPath: string;
  readonly bodyStartLine: number;
  readonly code: string;
  readonly sourceFilePath?: string;
}

export interface ChapterTsFence {
  readonly fenceLine: number;
  readonly bodyStartLine: number;
  readonly endLine: number;
  readonly rawTitle: string | undefined;
  readonly normalizedPath: string | undefined;
  readonly code: string;
}

export type SnippetPlanIssue =
  | {
      readonly kind: 'invalid-title';
      readonly chapterSlug: string;
      readonly rawTitle: string;
      readonly fenceLine: number;
    }
  | {
      readonly kind: 'duplicate-file';
      readonly chapterSlug: string;
      readonly rawTitle: string;
      readonly normalizedPath: string;
      readonly firstLine: number;
      readonly duplicateLine: number;
    }
  | {
      readonly kind: 'unclosed-comment';
      readonly chapterSlug: string;
      readonly commentLine: number;
    }
  | {
      readonly kind: 'unclosed-fence';
      readonly chapterSlug: string;
      readonly fenceLine: number;
    }
  | {
      readonly kind: 'container-fence';
      readonly chapterSlug: string;
      readonly fenceLine: number;
    }
  | {
      readonly kind: 'nested-titled-fence';
      readonly chapterSlug: string;
      readonly fenceLine: number;
    }
  | {
      readonly kind: 'comment-titled-fence';
      readonly chapterSlug: string;
      readonly commentPath: string;
      readonly fenceLine: number;
      readonly commentLine: number;
    };

export interface ExtractChapterTsSnippetsResult {
  readonly snippets: readonly ChapterTsSnippet[];
  readonly issues: readonly SnippetPlanIssue[];
}

export type VirtualFileEntry =
  | { readonly kind: 'shim'; readonly code: string }
  | { readonly kind: 'snippet'; readonly snippet: ChapterTsSnippet };

export interface PlanVirtualWorkspaceOptions {
  readonly virtualRoot: string;
  readonly shimCode: string;
}

export interface VirtualWorkspacePlan {
  readonly rootNames: readonly string[];
  readonly files: ReadonlyMap<string, VirtualFileEntry>;
  readonly directories: ReadonlySet<string>;
  readonly setupConfigPath: string | undefined;
  readonly issues: readonly SnippetPlanIssue[];
}

export interface TypecheckDiagnosticInput {
  readonly code: number;
  readonly message: string;
  readonly filePath?: string;
  readonly line?: number;
  readonly character?: number;
}

export interface FormattedSnippetDiagnostic {
  readonly code: string;
  readonly chapter: string;
  readonly file: string;
  readonly line?: number;
  readonly column?: number;
  readonly message: string;
  readonly text: string;
}

type ScannerState =
  | { readonly kind: 'text' }
  | { readonly kind: 'comment'; readonly commentLine: number }
  | {
      readonly kind: 'fence';
      readonly char: '`' | '~';
      readonly length: number;
      readonly fenceLine: number;
      readonly info: string;
      readonly bodyLines: string[];
    };

const OPENING_FENCE = /^[ \t]*(`{3,}|~{3,})(.*)/;
const CONTAINER_OPENING_FENCE =
  /^[ \t]*(?:>[ \t]*|(?:[-+*]|\d+[.)])[ \t]+)+(`{3,}|~{3,})(.*)/;
const CLOSING_FENCE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const TS_LANGUAGES = new Set(['ts', 'typescript', 'mts']);
const FENCE_INFO = /(\S+)(?:\s(.+))?/;
const COMMENT_TITLE_SCAN_LINES = 4;
const COMMENT_TITLE_LINE =
  /^[ \t]*(?:\/\/[ \t]*(\S+)|\/\*[ \t]*(\S+?)[ \t]*\*\/)[ \t]*$/;
const VALID_TS_FILENAME = /.\.m?ts$/;
const SHIM_FILE_NAME = '__shims__.ts';
const SETUP_CHAPTER_SLUG = 'setup';
const SETUP_CONFIG_FILE = 'e2e.config.ts';
const SETUP_CONFIG_TARGETS = new Set(['e2e.config', 'e2e.config.ts']);

function parseOpeningFence(
  line: string,
  pattern: RegExp,
):
  | {
      readonly char: '`' | '~';
      readonly length: number;
      readonly info: string;
    }
  | undefined {
  const match = pattern.exec(line);
  if (!match) {
    return undefined;
  }
  const marker = match[1];
  const info = match[2];
  const char = marker[0] as '`' | '~';
  // CommonMark 4.5: バッククォートフェンスの info string にはバッククォートを含められない。
  if (char === '`' && info.includes('`')) {
    return undefined;
  }
  return { char, length: marker.length, info };
}

function isClosingFence(
  line: string,
  openChar: '`' | '~',
  openLength: number,
): boolean {
  const match = CLOSING_FENCE.exec(line);
  if (!match) {
    return false;
  }
  const marker = match[1];
  return marker[0] === openChar && marker.length >= openLength;
}

function skipInlineCodeSpanOnLine(line: string, tickIndex: number): number {
  let openLength = 0;
  for (const run of line.slice(tickIndex).matchAll(/`+/g)) {
    if (openLength === 0) {
      openLength = run[0].length;
    } else if (run[0].length === openLength) {
      return tickIndex + run.index + run[0].length;
    }
  }
  return tickIndex + openLength;
}

function scanMdxCommentState(line: string, inComment: boolean): boolean {
  let active = inComment;
  let cursor = 0;

  while (true) {
    if (active) {
      const closeIndex = line.indexOf('*/}', cursor);
      if (closeIndex === -1) {
        return true;
      }
      cursor = closeIndex + 3;
      active = false;
    } else {
      const openIndex = line.indexOf('{/*', cursor);
      if (openIndex === -1) {
        return false;
      }
      const tickIndex = line.slice(cursor, openIndex).indexOf('`');
      if (tickIndex !== -1) {
        cursor = skipInlineCodeSpanOnLine(line, cursor + tickIndex);
        continue;
      }
      cursor = openIndex + 3;
      active = true;
    }
  }
}

function parseTsFenceInfo(
  info: string,
): { readonly rawTitle: string | undefined } | undefined {
  const infoMatch = FENCE_INFO.exec(info);
  if (!infoMatch || !TS_LANGUAGES.has(infoMatch[1].toLowerCase())) {
    return undefined;
  }
  const meta = infoMatch[2];
  return {
    rawTitle:
      meta !== undefined ? new MetaOptions(meta).getString('title') : undefined,
  };
}

function hasTitledTsOpeningFence(line: string): boolean {
  const opening =
    parseOpeningFence(line, OPENING_FENCE) ??
    parseOpeningFence(line, CONTAINER_OPENING_FENCE);
  return (
    opening !== undefined &&
    parseTsFenceInfo(opening.info)?.rawTitle !== undefined
  );
}

export function normalizeSnippetPath(rawTitle: string): string | undefined {
  if (rawTitle.includes('\\')) {
    return undefined;
  }
  const segments = rawTitle.split('/');
  if (
    segments.some(
      (segment) =>
        segment === '' ||
        segment === '.' ||
        segment === '..' ||
        segment.trim() !== segment,
    )
  ) {
    return undefined;
  }
  const fileName = segments[segments.length - 1];
  if (!VALID_TS_FILENAME.test(fileName)) {
    return undefined;
  }
  return rawTitle;
}

function findCommentTitle(
  bodyLines: readonly string[],
): { readonly commentPath: string; readonly lineIndex: number } | undefined {
  for (const [lineIndex, line] of bodyLines
    .slice(0, COMMENT_TITLE_SCAN_LINES)
    .entries()) {
    const match = COMMENT_TITLE_LINE.exec(line);
    if (!match) {
      continue;
    }
    const commentPath = match[1] ?? match[2];
    if (normalizeSnippetPath(commentPath) !== undefined) {
      return { commentPath, lineIndex };
    }
  }
  return undefined;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

type RawSnippetPlanIssue = DistributiveOmit<SnippetPlanIssue, 'chapterSlug'>;

function scanMdxTsFences(mdxSource: string): {
  readonly fences: readonly ChapterTsFence[];
  readonly issues: readonly RawSnippetPlanIssue[];
} {
  const fences: ChapterTsFence[] = [];
  const issues: RawSnippetPlanIssue[] = [];
  const lines = mdxSource.split(/\r?\n/);
  let state: ScannerState = { kind: 'text' };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const lineNumber = lineIndex + 1;

    if (state.kind === 'fence') {
      if (isClosingFence(line, state.char, state.length)) {
        const tsFence = parseTsFenceInfo(state.info);
        if (tsFence !== undefined) {
          const code = state.bodyLines.join('\n');
          let normalizedPath: string | undefined;
          if (tsFence.rawTitle !== undefined) {
            normalizedPath = normalizeSnippetPath(tsFence.rawTitle);
            if (normalizedPath === undefined) {
              issues.push({
                kind: 'invalid-title',
                rawTitle: tsFence.rawTitle,
                fenceLine: state.fenceLine,
              });
            }
          } else {
            const commentTitle = findCommentTitle(state.bodyLines);
            if (commentTitle !== undefined) {
              issues.push({
                kind: 'comment-titled-fence',
                commentPath: commentTitle.commentPath,
                fenceLine: state.fenceLine,
                commentLine: state.fenceLine + 1 + commentTitle.lineIndex,
              });
            }
          }
          fences.push({
            fenceLine: state.fenceLine,
            bodyStartLine: state.fenceLine + 1,
            endLine: lineNumber,
            rawTitle: tsFence.rawTitle,
            normalizedPath,
            code,
          });
        }
        state = { kind: 'text' };
      } else {
        if (hasTitledTsOpeningFence(line)) {
          issues.push({
            kind: 'nested-titled-fence',
            fenceLine: lineNumber,
          });
        }
        state.bodyLines.push(line);
      }
      continue;
    }

    if (state.kind === 'comment') {
      if (!scanMdxCommentState(line, true)) {
        state = { kind: 'text' };
      }
      continue;
    }

    const openingFence = parseOpeningFence(line, OPENING_FENCE);
    if (openingFence) {
      state = {
        kind: 'fence',
        char: openingFence.char,
        length: openingFence.length,
        fenceLine: lineNumber,
        info: openingFence.info,
        bodyLines: [],
      };
      continue;
    }

    const containerFence = parseOpeningFence(line, CONTAINER_OPENING_FENCE);
    if (
      containerFence &&
      parseTsFenceInfo(containerFence.info)?.rawTitle !== undefined
    ) {
      issues.push({
        kind: 'container-fence',
        fenceLine: lineNumber,
      });
    }

    if (scanMdxCommentState(line, false)) {
      state = { kind: 'comment', commentLine: lineNumber };
    }
  }

  if (state.kind === 'comment') {
    issues.push({
      kind: 'unclosed-comment',
      commentLine: state.commentLine,
    });
  } else if (state.kind === 'fence') {
    issues.push({
      kind: 'unclosed-fence',
      fenceLine: state.fenceLine,
    });
  }

  return { fences, issues };
}

export function scanChapterTsFences(mdxSource: string): ChapterTsFence[] {
  return [...scanMdxTsFences(mdxSource).fences];
}

export function extractChapterTsSnippets(
  chapterSlug: string,
  mdxSource: string,
): ExtractChapterTsSnippetsResult {
  const { fences, issues } = scanMdxTsFences(mdxSource);
  const snippets: ChapterTsSnippet[] = [];
  for (const fence of fences) {
    if (fence.rawTitle !== undefined && fence.normalizedPath !== undefined) {
      snippets.push({
        chapterSlug,
        rawTitle: fence.rawTitle,
        normalizedPath: fence.normalizedPath,
        bodyStartLine: fence.bodyStartLine,
        code: fence.code,
      });
    }
  }
  return {
    snippets,
    issues: issues.map((issue) => ({ ...issue, chapterSlug })),
  };
}

function normalizeVirtualRoot(virtualRoot: string): string {
  const normalized = posix.normalize(virtualRoot);
  return normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

function addVirtualDirectories(
  directories: Set<string>,
  filePath: string,
  virtualRoot: string,
): void {
  const prefix = `${virtualRoot}/`;
  for (
    let current = posix.dirname(filePath);
    current.startsWith(prefix);
    current = posix.dirname(current)
  ) {
    directories.add(current);
  }
}

export function planVirtualWorkspace(
  snippets: readonly ChapterTsSnippet[],
  options: PlanVirtualWorkspaceOptions,
): VirtualWorkspacePlan {
  const root = normalizeVirtualRoot(options.virtualRoot);
  const shimPath = posix.join(root, SHIM_FILE_NAME);
  const files = new Map<string, VirtualFileEntry>([
    [shimPath, { kind: 'shim', code: options.shimCode }],
  ]);
  const directories = new Set<string>([root]);

  const rootNames: string[] = [shimPath];
  const issues: SnippetPlanIssue[] = [];
  let setupConfigPath: string | undefined;

  for (const snippet of snippets) {
    const virtualPath = posix.join(
      root,
      snippet.chapterSlug,
      snippet.normalizedPath,
    );
    const existing = files.get(virtualPath);
    if (existing?.kind === 'snippet') {
      issues.push({
        kind: 'duplicate-file',
        chapterSlug: snippet.chapterSlug,
        rawTitle: snippet.rawTitle,
        normalizedPath: snippet.normalizedPath,
        firstLine: existing.snippet.bodyStartLine,
        duplicateLine: snippet.bodyStartLine,
      });
      continue;
    }

    files.set(virtualPath, { kind: 'snippet', snippet });
    rootNames.push(virtualPath);
    addVirtualDirectories(directories, virtualPath, root);

    if (
      snippet.chapterSlug === SETUP_CHAPTER_SLUG &&
      snippet.normalizedPath === SETUP_CONFIG_FILE
    ) {
      setupConfigPath = virtualPath;
    }
  }

  return { rootNames, files, directories, setupConfigPath, issues };
}

export function resolveSetupConfigFallback(
  containingFile: string,
  specifier: string,
  virtualRoot: string,
  setupConfigPath: string | undefined,
): string | undefined {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    return undefined;
  }

  const root = normalizeVirtualRoot(virtualRoot);
  const rootPrefix = `${root}/`;
  const normalizedContaining = posix.normalize(containingFile);
  if (!normalizedContaining.startsWith(rootPrefix)) {
    return undefined;
  }

  const relativeContaining = normalizedContaining.slice(rootPrefix.length);
  const slashIndex = relativeContaining.indexOf('/');
  if (slashIndex === -1) {
    return undefined;
  }

  const chapterSlug = relativeContaining.slice(0, slashIndex);
  if (chapterSlug === SETUP_CHAPTER_SLUG) {
    return undefined;
  }

  const chapterRoot = `${rootPrefix}${chapterSlug}/`;
  const resolvedTarget = posix.join(
    posix.dirname(normalizedContaining),
    specifier,
  );
  if (!resolvedTarget.startsWith(chapterRoot)) {
    return undefined;
  }

  const chapterRelativeTarget = resolvedTarget.slice(chapterRoot.length);
  return SETUP_CONFIG_TARGETS.has(chapterRelativeTarget)
    ? setupConfigPath
    : undefined;
}

function formatDiagnosticLocation(
  target: string,
  line: number | undefined,
  column: number | undefined,
): string {
  if (line === undefined) {
    return target;
  }
  return column !== undefined
    ? `${target}:${line}:${column}`
    : `${target}:${line}`;
}

export function formatSnippetDiagnostics(
  diagnostics: readonly TypecheckDiagnosticInput[],
  files: ReadonlyMap<string, VirtualFileEntry>,
): FormattedSnippetDiagnostic[] {
  return diagnostics.map((input) => {
    const code = `TS${input.code}`;
    const column =
      input.character !== undefined ? input.character + 1 : undefined;

    let chapter: string;
    let file: string;
    let lineOffset = 1;
    let sourceFilePath: string | undefined;
    let isSnippet = false;

    if (input.filePath === undefined) {
      chapter = '<global>';
      file = '';
    } else {
      const entry = files.get(input.filePath);
      if (entry?.kind === 'snippet') {
        chapter = entry.snippet.chapterSlug;
        file = entry.snippet.rawTitle;
        lineOffset = entry.snippet.bodyStartLine;
        sourceFilePath = entry.snippet.sourceFilePath;
        isSnippet = true;
      } else if (entry?.kind === 'shim') {
        chapter = '__shims__';
        file = posix.basename(input.filePath);
      } else {
        chapter = '<external>';
        file = input.filePath;
      }
    }

    const line = input.line !== undefined ? lineOffset + input.line : undefined;
    let text: string;
    if (file === '') {
      text = `${chapter} [${code}]: ${input.message}`;
    } else if (isSnippet) {
      const location = formatDiagnosticLocation(
        sourceFilePath ?? `src/content/chapters/${chapter}.mdx`,
        line,
        column,
      );
      text = `${location} (${file}) [${code}]: ${input.message}`;
    } else {
      const location = formatDiagnosticLocation(file, line, column);
      text = `${chapter} (${location}) [${code}]: ${input.message}`;
    }

    return {
      code,
      chapter,
      file,
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
      message: input.message,
      text,
    };
  });
}
