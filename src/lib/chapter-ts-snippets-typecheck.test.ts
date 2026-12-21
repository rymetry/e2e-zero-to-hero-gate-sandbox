import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { extractAstroTsSnippets } from './astro-ts-snippets';
import {
  type ChapterTsSnippet,
  extractChapterTsSnippets,
  type FormattedSnippetDiagnostic,
  formatSnippetDiagnostics,
  planVirtualWorkspace,
  resolveSetupConfigFallback,
  type SnippetPlanIssue,
  type TypecheckDiagnosticInput,
} from './chapter-ts-snippets';

function toPosixPath(filePath: string): string {
  return filePath.replaceAll('\\', '/');
}

const ROOT_DIR = toPosixPath(
  fileURLToPath(new URL('../../', import.meta.url)),
).replace(/\/$/, '');
const CHAPTERS_DIR = new URL('../content/chapters/', import.meta.url);
const VIRTUAL_ROOT = posix.join(ROOT_DIR, '__chapter_ts_snippets__');
const SOLUTIONS_TSCONFIG_PATH = posix.join(ROOT_DIR, 'tsconfig.solutions.json');

// .ts として読み込むことで skipLibCheck: true でも上流の型名変更を検出する。
const VIRTUAL_MODULE_SHIMS = `declare module '@ai-sdk/google' {
  import type { ModelInstance } from '@e2e-dev/core/agent';
  export function google(modelId: string): ModelInstance;
}

declare module '@e2e-dev/github' {
  import type { Reporter } from 'e2e';
  export function github(options?: { readonly key?: string }): Reporter;
}

declare module '@e2e-dev/html-reporter' {
  import type { Reporter } from 'e2e';
  export function htmlReporter(options?: {
    readonly media?: 'link' | 'embed' | 'none';
    readonly outputFile?: string;
  }): Reporter;
}
`;

interface ChapterSource {
  readonly slug: string;
  readonly source: string;
}

interface TypecheckResult {
  readonly snippets: readonly ChapterTsSnippet[];
  readonly issues: readonly SnippetPlanIssue[];
  readonly diagnostics: readonly FormattedSnippetDiagnostic[];
  readonly solutionsSourceFiles: readonly string[];
}

function loadSolutionsCompilerOptions(): ts.CompilerOptions {
  const readResult = ts.readConfigFile(
    SOLUTIONS_TSCONFIG_PATH,
    ts.sys.readFile,
  );
  if (readResult.error) {
    throw new Error(
      ts.flattenDiagnosticMessageText(readResult.error.messageText, '\n'),
    );
  }
  const parsed = ts.parseJsonConfigFileContent(
    { ...readResult.config, include: [], files: [] },
    ts.sys,
    ROOT_DIR,
    undefined,
    SOLUTIONS_TSCONFIG_PATH,
  );
  if (parsed.errors.length > 0) {
    throw new Error(
      parsed.errors
        .map((error) =>
          ts.flattenDiagnosticMessageText(error.messageText, '\n'),
        )
        .join('\n'),
    );
  }
  return parsed.options;
}

const COMPILER_OPTIONS = loadSolutionsCompilerOptions();
const EXTERNAL_SOURCE_FILES = new Map<string, ts.SourceFile>();

const REAL_CHAPTERS: readonly ChapterSource[] = readdirSync(CHAPTERS_DIR)
  .filter((file) => file.endsWith('.mdx'))
  .sort()
  .map((file) => ({
    slug: file.replace(/\.mdx$/, ''),
    source: readFileSync(new URL(file, CHAPTERS_DIR), 'utf8'),
  }));

function typecheckSnippets(
  snippets: readonly ChapterTsSnippet[],
  extractionIssues: readonly SnippetPlanIssue[] = [],
  shimCode = VIRTUAL_MODULE_SHIMS,
): TypecheckResult {
  const plan = planVirtualWorkspace(snippets, {
    virtualRoot: VIRTUAL_ROOT,
    shimCode,
  });

  const host = ts.createCompilerHost(COMPILER_OPTIONS, true);
  const originalFileExists = host.fileExists.bind(host);
  const originalReadFile = host.readFile.bind(host);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  const originalDirectoryExists = host.directoryExists?.bind(host);
  const originalRealpath = host.realpath?.bind(host);
  const moduleResolutionCache = ts.createModuleResolutionCache(
    ROOT_DIR,
    (fileName) => host.getCanonicalFileName(fileName),
    COMPILER_OPTIONS,
  );

  const readVirtualCode = (filePath: string): string | undefined => {
    const entry = plan.files.get(toPosixPath(filePath));
    if (!entry) {
      return undefined;
    }
    return entry.kind === 'shim'
      ? entry.code
      : `${entry.snippet.code}\nexport {};`;
  };

  host.fileExists = (filePath) =>
    plan.files.has(toPosixPath(filePath)) || originalFileExists(filePath);

  host.readFile = (filePath) =>
    readVirtualCode(filePath) ?? originalReadFile(filePath);

  host.getSourceFile = (
    filePath,
    languageVersionOrOptions,
    onError,
    shouldCreateNewSourceFile,
  ) => {
    const normalizedPath = toPosixPath(filePath);
    const virtualCode = readVirtualCode(normalizedPath);
    if (virtualCode !== undefined) {
      return ts.createSourceFile(
        normalizedPath,
        virtualCode,
        languageVersionOrOptions,
        true,
      );
    }
    if (!shouldCreateNewSourceFile) {
      const cached = EXTERNAL_SOURCE_FILES.get(normalizedPath);
      if (cached) {
        return cached;
      }
    }
    const sourceFile = originalGetSourceFile(
      filePath,
      languageVersionOrOptions,
      onError,
      shouldCreateNewSourceFile,
    );
    if (sourceFile && !shouldCreateNewSourceFile) {
      EXTERNAL_SOURCE_FILES.set(normalizedPath, sourceFile);
    }
    return sourceFile;
  };

  host.directoryExists = (directoryPath) =>
    plan.directories.has(toPosixPath(directoryPath)) ||
    (originalDirectoryExists ? originalDirectoryExists(directoryPath) : false);

  if (originalRealpath) {
    host.realpath = (targetPath) => {
      const normalizedPath = toPosixPath(targetPath);
      if (
        plan.files.has(normalizedPath) ||
        plan.directories.has(normalizedPath)
      ) {
        return normalizedPath;
      }
      return originalRealpath(targetPath);
    };
  }

  host.resolveModuleNameLiterals = (
    moduleLiterals,
    containingFile,
    redirectedReference,
    options,
    containingSourceFile,
  ) => {
    const normalizedContaining = toPosixPath(containingFile);
    return moduleLiterals.map((literal) => {
      const resolved = ts.resolveModuleName(
        literal.text,
        normalizedContaining,
        options,
        host,
        moduleResolutionCache,
        redirectedReference,
        ts.getModeForUsageLocation(containingSourceFile, literal, options),
      );
      if (resolved.resolvedModule) {
        return resolved;
      }

      const fallbackPath = resolveSetupConfigFallback(
        normalizedContaining,
        literal.text,
        VIRTUAL_ROOT,
        plan.setupConfigPath,
      );
      if (!fallbackPath) {
        return resolved;
      }

      return {
        resolvedModule: {
          resolvedFileName: fallbackPath,
          extension: ts.Extension.Ts,
          isExternalLibraryImport: false,
        },
      };
    });
  };

  const program = ts.createProgram(plan.rootNames, COMPILER_OPTIONS, host);
  const solutionsPrefix = `${posix.join(ROOT_DIR, 'solutions')}/`;
  const solutionsSourceFiles = program
    .getSourceFiles()
    .map((sourceFile) => toPosixPath(sourceFile.fileName))
    .filter((filePath) => filePath.startsWith(solutionsPrefix));

  const diagnosticInputs: TypecheckDiagnosticInput[] = ts
    .getPreEmitDiagnostics(program)
    .map((diagnostic) => {
      const message = ts.flattenDiagnosticMessageText(
        diagnostic.messageText,
        '\n',
      );
      if (!diagnostic.file) {
        return { code: diagnostic.code, message };
      }
      const filePath = toPosixPath(diagnostic.file.fileName);
      if (diagnostic.start === undefined) {
        return { code: diagnostic.code, message, filePath };
      }
      const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(
        diagnostic.start,
      );
      return { code: diagnostic.code, message, filePath, line, character };
    });

  return {
    snippets,
    issues: [...extractionIssues, ...plan.issues],
    diagnostics: formatSnippetDiagnostics(diagnosticInputs, plan.files),
    solutionsSourceFiles,
  };
}

function typecheckChapters(
  chapters: readonly ChapterSource[],
  shimCode = VIRTUAL_MODULE_SHIMS,
): TypecheckResult {
  const snippets: ChapterTsSnippet[] = [];
  const extractionIssues: SnippetPlanIssue[] = [];

  for (const chapter of chapters) {
    const extracted = extractChapterTsSnippets(chapter.slug, chapter.source);
    snippets.push(...extracted.snippets);
    extractionIssues.push(...extracted.issues);
  }

  return typecheckSnippets(snippets, extractionIssues, shimCode);
}

describe('chapter TypeScript snippet typechecking', () => {
  it('passes strict typechecking for all titled TypeScript snippets across curriculum chapters without loading solutions/', () => {
    const result = typecheckChapters(REAL_CHAPTERS);

    expect(result.issues).toEqual([]);
    expect(result.snippets.length).toBeGreaterThan(0);
    const extractedFiles = new Set(
      result.snippets.map(
        (snippet) => `${snippet.chapterSlug}/${snippet.normalizedPath}`,
      ),
    );
    expect(extractedFiles).toContain('setup/e2e.config.ts');
    expect(extractedFiles).toContain(
      '04-test-structure/tests/04-test-structure/accounts.ts',
    );
    expect(extractedFiles).toContain('15-services/services/email.ts');
    expect(extractedFiles).toContain('15-services/tests-services/fixtures.ts');
    expect(result.solutionsSourceFiles).toEqual([]);
    expect(result.diagnostics).toEqual([]);
  }, 20_000);

  it.each([
    { label: 'LF', lineEnding: '\n' },
    { label: 'CRLF', lineEnding: '\r\n' },
  ])(
    'reports TS2339 with the exact MDX path and line number on a synthetic agent snippet ($label)',
    ({ lineEnding }) => {
      const source = [
        '# Synthetic Agent Chapter',
        '',
        '```ts title="scripts/core-agent.ts"',
        "import { google } from '@ai-sdk/google';",
        "import { launch } from '@e2e-dev/core';",
        "import { createAgent } from '@e2e-dev/core/agent';",
        "import { web } from '@e2e-dev/web/engine';",
        '',
        "const host = await launch(web(), { app: { url: 'http://localhost:3000' } });",
        'const session = await host.newSession();',
        "const agent = createAgent(session, { model: google('gemini-3.8-flash') });",
        "const step = await agent.act('add a todo');",
        'export const replayed = step.cache?.replayed;',
        '```',
      ].join(lineEnding);

      const result = typecheckChapters([{ slug: 'synthetic-agent', source }]);

      expect(result.issues).toEqual([]);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]).toMatchObject({
        code: 'TS2339',
        chapter: 'synthetic-agent',
        file: 'scripts/core-agent.ts',
        line: 13,
        column: 37,
      });
      expect(result.diagnostics[0].text).toContain(
        'src/content/chapters/synthetic-agent.mdx:13:37 (scripts/core-agent.ts) [TS2339]',
      );
    },
  );

  it('validates virtual module shims, catches call-site mismatches, and detects upstream type renames inside __shims__.ts', () => {
    const validResult = typecheckChapters([
      {
        slug: 'synthetic-valid-shims',
        source: [
          '```ts title="valid-github.ts"',
          "import { github } from '@e2e-dev/github';",
          "import { web } from '@e2e-dev/web';",
          "import { defineConfig } from 'e2e';",
          "export default defineConfig({ targets: [{ engine: web(), app: { url: 'http://localhost:3000' } }], reporters: [github(), github({ key: 'chromium' })] });",
          '```',
        ].join('\n'),
      },
    ]);

    expect(validResult.issues).toEqual([]);
    expect(validResult.diagnostics).toEqual([]);

    const callSiteResult = typecheckChapters([
      {
        slug: 'synthetic-shims',
        source: [
          '```ts title="bad-google.ts"',
          "import { google } from '@ai-sdk/google';",
          'export const model = google(12345);',
          '```',
          '',
          '```ts title="bad-github-prop.ts"',
          "import { github } from '@e2e-dev/github';",
          'export const missing = github().nonExistent;',
          '```',
          '',
          '```ts title="bad-github-option.ts"',
          "import { github } from '@e2e-dev/github';",
          'export const badOption = github({ invalidOption: true });',
          '```',
        ].join('\n'),
      },
    ]);

    expect(callSiteResult.issues).toEqual([]);
    expect(
      callSiteResult.diagnostics.map(({ code, chapter, file, line }) => ({
        code,
        chapter,
        file,
        line,
      })),
    ).toEqual([
      {
        code: 'TS2353',
        chapter: 'synthetic-shims',
        file: 'bad-github-option.ts',
        line: 13,
      },
      {
        code: 'TS2339',
        chapter: 'synthetic-shims',
        file: 'bad-github-prop.ts',
        line: 8,
      },
      {
        code: 'TS2345',
        chapter: 'synthetic-shims',
        file: 'bad-google.ts',
        line: 3,
      },
    ]);

    const findLineNumbers = (source: string, needle: string): number[] => {
      const lines = source
        .split('\n')
        .flatMap((line, index) => (line.includes(needle) ? [index + 1] : []));
      expect(lines.length).toBeGreaterThan(0);
      return lines;
    };

    const brokenShim = VIRTUAL_MODULE_SHIMS.replaceAll(
      'ModelInstance',
      'NonExistentModelType',
    ).replaceAll('Reporter', 'NonExistentReporterType');
    const modelImportLines = findLineNumbers(
      brokenShim,
      'import type { NonExistentModelType }',
    );
    const reporterImportLines = findLineNumbers(
      brokenShim,
      'import type { NonExistentReporterType }',
    );
    expect(reporterImportLines).toHaveLength(2);
    const shimRenameResult = typecheckChapters([], brokenShim);

    expect(shimRenameResult.issues).toEqual([]);
    expect(
      shimRenameResult.diagnostics.map(({ code, chapter, file, line }) => ({
        code,
        chapter,
        file,
        line,
      })),
    ).toEqual(
      [...modelImportLines, ...reporterImportLines].map((line) => ({
        code: 'TS2305',
        chapter: '__shims__',
        file: '__shims__.ts',
        line,
      })),
    );
  });

  it('resolves ./e2e.config via setup fallback while isolating chapter-local e2e.config.ts and rejecting .mts fallback', () => {
    const setupValid: ChapterSource = {
      slug: 'setup',
      source: [
        '```ts title="e2e.config.ts"',
        "import { web } from '@e2e-dev/web';",
        "import { defineConfig } from 'e2e';",
        "export default defineConfig({ tests: ['tests/**/*.e2e.ts'], targets: [{ engine: web(), app: { url: 'http://localhost:3000' } }] });",
        '```',
      ].join('\n'),
    };
    const setupBroken: ChapterSource = {
      slug: 'setup',
      source: [
        '```ts title="e2e.config.ts"',
        "export default { targets: 'invalid' as const };",
        '```',
      ].join('\n'),
    };
    const ciChapter: ChapterSource = {
      slug: '12-ci',
      source: [
        '```ts title="e2e.merge.config.ts"',
        "import { github } from '@e2e-dev/github';",
        "import { defineConfig } from 'e2e';",
        "import base from './e2e.config';",
        'export default defineConfig({ ...base, reporters: [github()] });',
        '```',
      ].join('\n'),
    };
    const localConfigValid: ChapterSource = {
      slug: '99-local-config',
      source: [
        '```ts title="e2e.config.ts"',
        "import { web } from '@e2e-dev/web';",
        "import { defineConfig } from 'e2e';",
        "export const marker = 'local' as const;",
        "export default defineConfig({ tests: ['tests/**/*.e2e.ts'], targets: [{ engine: web(), app: { url: 'http://localhost:3000' } }] });",
        '```',
        '',
        '```ts title="e2e.merge.config.ts"',
        "import { github } from '@e2e-dev/github';",
        "import { defineConfig } from 'e2e';",
        "import base, { marker } from './e2e.config';",
        "export const check: 'local' = marker;",
        'export default defineConfig({ ...base, reporters: [github()] });',
        '```',
      ].join('\n'),
    };

    const fallbackFailure = typecheckChapters([setupBroken, ciChapter]);
    expect(fallbackFailure.issues).toEqual([]);
    expect(fallbackFailure.diagnostics).toHaveLength(1);
    expect(fallbackFailure.diagnostics[0]).toMatchObject({
      code: 'TS2345',
      chapter: '12-ci',
      file: 'e2e.merge.config.ts',
      line: 5,
    });

    const isolatedCoexistence = typecheckChapters([
      setupValid,
      ciChapter,
      localConfigValid,
    ]);
    expect(isolatedCoexistence.issues).toEqual([]);
    expect(isolatedCoexistence.diagnostics).toEqual([]);

    const localConfigBroken: ChapterSource = {
      slug: '99-local-config',
      source: localConfigValid.source.replace(
        "export const marker = 'local' as const;",
        'export const marker = 123 as const;',
      ),
    };
    const isolatedFailure = typecheckChapters([
      setupValid,
      ciChapter,
      localConfigBroken,
    ]);
    expect(isolatedFailure.issues).toEqual([]);
    expect(isolatedFailure.diagnostics).toHaveLength(1);
    expect(isolatedFailure.diagnostics[0]).toMatchObject({
      code: 'TS2322',
      chapter: '99-local-config',
      file: 'e2e.merge.config.ts',
      line: 12,
    });

    const mtsFallbackRejected = typecheckChapters([
      setupValid,
      {
        slug: '12-ci',
        source: [
          '```ts title="e2e.merge.config.ts"',
          "import base from './e2e.config.mts';",
          'export default base;',
          '```',
        ].join('\n'),
      },
    ]);
    expect(mtsFallbackRejected.issues).toEqual([]);
    expect(mtsFallbackRejected.diagnostics).toHaveLength(1);
    expect(mtsFallbackRejected.diagnostics[0]).toMatchObject({
      code: 'TS2307',
      chapter: '12-ci',
      file: 'e2e.merge.config.ts',
      line: 2,
    });
  });

  it('isolates import/export-less snippets across chapters so top-level declarations do not collide or leak', () => {
    const chapterA: ChapterSource = {
      slug: '80-script-a',
      source: [
        '```ts title="script.ts"',
        "const shared = 'from-a';",
        'console.log(shared.toUpperCase());',
        '```',
      ].join('\n'),
    };
    const chapterB: ChapterSource = {
      slug: '81-script-b',
      source: [
        '```ts title="script.ts"',
        'const shared = 42;',
        'console.log(shared.toFixed(0));',
        '```',
      ].join('\n'),
    };

    const isolated = typecheckChapters([chapterA, chapterB]);
    expect(isolated.issues).toEqual([]);
    expect(isolated.diagnostics).toEqual([]);

    const chapterC: ChapterSource = {
      slug: '82-script-c',
      source: ['```ts title="reader.ts"', 'console.log(shared);', '```'].join(
        '\n',
      ),
    };
    const noLeak = typecheckChapters([chapterA, chapterB, chapterC]);
    expect(noLeak.issues).toEqual([]);
    expect(noLeak.diagnostics).toHaveLength(1);
    expect(noLeak.diagnostics[0]).toMatchObject({
      code: 'TS2304',
      chapter: '82-script-c',
      file: 'reader.ts',
      line: 2,
    });
  });

  it('prevents silent skips on malformed fences, comments, container fences, comment-titled fences, and duplicate files while keeping snippets after inline code spans', () => {
    const issueResult = typecheckChapters([
      {
        slug: '90-unclosed-comment',
        source: [
          '{/* unclosed',
          '```ts title="hidden.ts"',
          'const x = 1;',
          '```',
        ].join('\n'),
      },
      {
        slug: '91-unclosed-fence',
        source: ['```ts title="unclosed.ts"', 'const y = 2;'].join('\n'),
      },
      {
        slug: '92-blockquote-fence',
        source: ['> ```ts title="a.ts"', '> const z = 3;', '> ```'].join('\n'),
      },
      {
        slug: '93-missing-prev-close',
        source: [
          '```bash',
          'pnpm test',
          '',
          '```ts title="swallowed.ts"',
          "const broken: number = 'oops';",
          '```',
        ].join('\n'),
      },
      {
        slug: '94-list-fence',
        source: [
          '- ```ts title="in-list.ts"',
          "  const brokenA: number = 'oops';",
          '  ```',
          '',
          '```ts title="after-list.ts"',
          "const brokenB: number = 'oops';",
          '```',
        ].join('\n'),
      },
      {
        slug: '95-duplicate-file',
        source: [
          '```ts title="dup.ts"',
          'export const first = 1;',
          '```',
          '',
          '```ts title="dup.ts"',
          'export const second = 2;',
          '```',
        ].join('\n'),
      },
      {
        slug: '96-comment-titled-fence',
        source: [
          '```ts',
          '// hidden.ts',
          "const broken: number = 'oops';",
          '```',
        ].join('\n'),
      },
    ]);

    expect(issueResult.issues).toEqual([
      {
        kind: 'unclosed-comment',
        chapterSlug: '90-unclosed-comment',
        commentLine: 1,
      },
      {
        kind: 'unclosed-fence',
        chapterSlug: '91-unclosed-fence',
        fenceLine: 1,
      },
      {
        kind: 'container-fence',
        chapterSlug: '92-blockquote-fence',
        fenceLine: 1,
      },
      {
        kind: 'nested-titled-fence',
        chapterSlug: '93-missing-prev-close',
        fenceLine: 4,
      },
      {
        kind: 'container-fence',
        chapterSlug: '94-list-fence',
        fenceLine: 1,
      },
      {
        kind: 'nested-titled-fence',
        chapterSlug: '94-list-fence',
        fenceLine: 5,
      },
      {
        kind: 'comment-titled-fence',
        chapterSlug: '96-comment-titled-fence',
        commentPath: 'hidden.ts',
        fenceLine: 1,
        commentLine: 2,
      },
      {
        kind: 'duplicate-file',
        chapterSlug: '95-duplicate-file',
        rawTitle: 'dup.ts',
        normalizedPath: 'dup.ts',
        firstLine: 2,
        duplicateLine: 6,
      },
    ]);

    const inlineCodeResult = typecheckChapters([
      {
        slug: '97-inline-code',
        source: [
          'Use `{/*` to explain MDX comment syntax.',
          '',
          '```ts title="checked.ts"',
          "const count: number = 'broken';",
          '```',
        ].join('\n'),
      },
    ]);

    expect(inlineCodeResult.issues).toEqual([]);
    expect(inlineCodeResult.diagnostics).toHaveLength(1);
    expect(inlineCodeResult.diagnostics[0]).toMatchObject({
      code: 'TS2322',
      chapter: '97-inline-code',
      file: 'checked.ts',
      line: 4,
    });
  });

  it('passes strict typechecking for all TypeScript snippets in .astro pages and components', () => {
    const srcDir = join(ROOT_DIR, 'src');
    const astroFiles = readdirSync(srcDir, {
      recursive: true,
      withFileTypes: true,
    })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.astro'))
      .map((entry) =>
        relative(srcDir, join(entry.parentPath, entry.name))
          .split(sep)
          .join('/'),
      )
      .sort();
    expect(astroFiles.length).toBeGreaterThan(0);

    const astroSnippets: ChapterTsSnippet[] = [];
    for (const relPath of astroFiles) {
      const sourcePath = `src/${relPath}`;
      const source = readFileSync(join(srcDir, relPath), 'utf8');
      const { snippets, issues } = extractAstroTsSnippets(sourcePath, source);
      expect(issues, sourcePath).toEqual([]);
      astroSnippets.push(...snippets);
    }

    const keys = astroSnippets.map(
      (snippet) => `${snippet.chapterSlug}:${snippet.normalizedPath}`,
    );
    expect(keys).toContain('src/pages/reference.astro:tests/fixtures.ts');
    expect(keys).toContain('src/pages/reference.astro:tests/todos.e2e.ts');
    expect(keys).toContain('src/pages/reference.astro:astro/requestSnippet.ts');
    expect(keys).toContain(
      'src/pages/reference.astro:astro/reporterSnippet.ts',
    );
    expect(keys).toContain(
      'src/components/HeroStage.astro:tests/02-locators/todo.e2e.ts',
    );
    expect(keys).toContain(
      'src/components/HeroStage.astro:tests/07-replay-cache/todo-agent.e2e.ts',
    );

    const result = typecheckSnippets(astroSnippets);
    expect(result.issues).toEqual([]);
    expect(result.solutionsSourceFiles).toEqual([]);
    expect(result.diagnostics).toEqual([]);
  });

  it('rejects merged multi-file snippets with declaration and missing-module errors and reports the real .astro path', () => {
    const mergedAstro = [
      '---',
      "const merged = `import { test as base } from '@e2e-dev/web';",
      'export const test = base.extend({});',
      "import { test } from './fixtures';",
      "test('dup', async () => {});`;",
      '---',
      '<Code code={merged} lang="ts" title="tests/merged.e2e.ts" />',
    ].join('\n');

    const extracted = extractAstroTsSnippets(
      'src/pages/merged.astro',
      mergedAstro,
    );
    expect(extracted.issues).toEqual([]);
    const result = typecheckSnippets(extracted.snippets);
    const codes = new Set(result.diagnostics.map((d) => d.code));
    expect(codes.has('TS2395')).toBe(true);
    expect(codes.has('TS2307')).toBe(true);
    for (const diagnostic of result.diagnostics) {
      expect(diagnostic.text.startsWith('src/pages/merged.astro:')).toBe(true);
    }
  });

  it('enforces verbatimModuleSyntax by rejecting non-type imports of type-only symbols in .astro snippets', () => {
    const typeImportAstro = [
      '---',
      "const bad = `import { Reporter } from 'e2e';",
      'export type CustomReporter = Reporter;`;',
      '---',
      '<Code code={bad} lang="ts" title="tests/type-import.ts" />',
    ].join('\n');

    const extracted = extractAstroTsSnippets(
      'src/pages/type-import.astro',
      typeImportAstro,
    );
    expect(extracted.issues).toEqual([]);
    const result = typecheckSnippets(extracted.snippets);
    expect(result.diagnostics.map((d) => d.code)).toContain('TS1484');
    expect(
      result.diagnostics.every((d) =>
        d.text.startsWith('src/pages/type-import.astro:'),
      ),
    ).toBe(true);
  });
});
