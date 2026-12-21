import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { extractAstroTsSnippets } from './astro-ts-snippets';
import { extractChapterTsSnippets } from './chapter-ts-snippets';
import {
  AGENT_ACTION_METHODS,
  APP_ACTION_METHODS,
  BROWSER_ACTION_METHODS,
  checkE2eIdioms,
  type E2eIdiomIssue,
  type E2eIdiomRule,
  LOCATOR_ACTION_METHODS,
  WEB_RUNNER_IMPORT_NAMES,
} from './e2e-idiom-checks';

const SRC_DIR = fileURLToPath(new URL('../', import.meta.url));
const CHAPTERS_DIR = fileURLToPath(
  new URL('../content/chapters/', import.meta.url),
);
const SOLUTIONS_DIR = fileURLToPath(
  new URL('../../solutions/', import.meta.url),
);
const CORE_TYPES_PATH = fileURLToPath(
  new URL('../../node_modules/@e2e-dev/core/dist/types.d.ts', import.meta.url),
);
const WEB_BROWSER_TYPES_PATH = fileURLToPath(
  new URL('../../node_modules/@e2e-dev/web/dist/browser.d.ts', import.meta.url),
);
const WEB_INDEX_TYPES_PATH = fileURLToPath(
  new URL('../../node_modules/@e2e-dev/web/dist/index.d.ts', import.meta.url),
);

// 第 08 章第 1 節の broken.e2e.ts はファイルの先頭断片で、後続の第 4 節（無題ブロック）で browser.route() を使う。
const EXPECTED_CHAPTER_EXEMPTIONS: readonly {
  readonly file: string;
  readonly rule: E2eIdiomRule;
}[] = [
  {
    file: '08-debugging:tests/08-debugging/broken.e2e.ts',
    rule: 'unused-web-test-import',
  },
];

function collectSolutionTsFiles(dir: string, prefix = ''): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSolutionTsFiles(full, relative));
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.mts')) {
      results.push(relative);
    }
  }
  return results;
}

function readInterfaceMethodNames(
  dtsPath: string,
  interfaceNames: readonly string[],
): Set<string> {
  const source = readFileSync(dtsPath, 'utf8');
  const sourceFile = ts.createSourceFile(
    dtsPath,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const targets = new Set(interfaceNames);
  const methods = new Set<string>();

  for (const statement of sourceFile.statements) {
    if (
      ts.isInterfaceDeclaration(statement) &&
      targets.has(statement.name.text)
    ) {
      for (const member of statement.members) {
        if (ts.isMethodSignature(member) && ts.isIdentifier(member.name)) {
          methods.add(member.name.text);
        }
      }
    }
  }

  return methods;
}

function readExportedValueNames(dtsPath: string): Set<string> {
  const source = readFileSync(dtsPath, 'utf8');
  const sourceFile = ts.createSourceFile(
    dtsPath,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const exported = new Set<string>();

  for (const statement of sourceFile.statements) {
    if (ts.isVariableStatement(statement)) {
      const hasExport = statement.modifiers?.some(
        (m) => m.kind === ts.SyntaxKind.ExportKeyword,
      );
      if (hasExport) {
        for (const decl of statement.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) {
            exported.add(decl.name.text);
          }
        }
      }
    }
  }

  return exported;
}

describe('e2e idiom checks on curriculum and solutions', () => {
  it('aligns every tracked action method and web runner import name with installed e2e type definitions', () => {
    const locatorAndScreenMethods = readInterfaceMethodNames(CORE_TYPES_PATH, [
      'Locator',
      'Screen',
    ]);
    const appMethods = readInterfaceMethodNames(CORE_TYPES_PATH, ['App']);
    const agentMethods = readInterfaceMethodNames(CORE_TYPES_PATH, ['Agent']);
    const browserMethods = readInterfaceMethodNames(WEB_BROWSER_TYPES_PATH, [
      'Browser',
    ]);
    const webExports = readExportedValueNames(WEB_INDEX_TYPES_PATH);

    expect(locatorAndScreenMethods.size).toBeGreaterThan(0);
    expect(appMethods.size).toBeGreaterThan(0);
    expect(agentMethods.size).toBeGreaterThan(0);
    expect(browserMethods.size).toBeGreaterThan(0);
    expect(webExports.size).toBeGreaterThan(0);

    for (const method of LOCATOR_ACTION_METHODS) {
      expect(
        locatorAndScreenMethods.has(method),
        `LOCATOR_ACTION_METHODS contains unknown method "${method}"`,
      ).toBe(true);
    }
    for (const method of APP_ACTION_METHODS) {
      expect(
        appMethods.has(method),
        `APP_ACTION_METHODS contains unknown method "${method}"`,
      ).toBe(true);
    }
    for (const method of AGENT_ACTION_METHODS) {
      expect(
        agentMethods.has(method),
        `AGENT_ACTION_METHODS contains unknown method "${method}"`,
      ).toBe(true);
    }
    for (const method of BROWSER_ACTION_METHODS) {
      expect(
        browserMethods.has(method),
        `BROWSER_ACTION_METHODS contains unknown method "${method}"`,
      ).toBe(true);
    }
    for (const name of WEB_RUNNER_IMPORT_NAMES) {
      expect(
        webExports.has(name),
        `WEB_RUNNER_IMPORT_NAMES contains unknown export "${name}"`,
      ).toBe(true);
    }
  });

  it('passes all titled TypeScript snippets across curriculum chapters', () => {
    const chapterFiles = readdirSync(CHAPTERS_DIR)
      .filter((file) => file.endsWith('.mdx'))
      .sort();
    expect(chapterFiles.length).toBeGreaterThan(0);

    const checkedFiles: string[] = [];
    const issues: E2eIdiomIssue[] = [];

    for (const file of chapterFiles) {
      const slug = file.replace(/\.mdx$/, '');
      const source = readFileSync(join(CHAPTERS_DIR, file), 'utf8');
      const { snippets, issues: extractIssues } = extractChapterTsSnippets(
        slug,
        source,
      );
      expect(extractIssues).toEqual([]);

      for (const snippet of snippets) {
        const label = `${slug}:${snippet.normalizedPath}`;
        checkedFiles.push(label);
        issues.push(...checkE2eIdioms(label, snippet.code));
      }
    }

    expect(checkedFiles.length).toBeGreaterThan(0);
    expect(checkedFiles).toContain(
      '04-test-structure:tests/04-test-structure/accounts.ts',
    );
    expect(checkedFiles).toContain(
      '10-api-testing:tests/10-api-testing/signed-in-api.ts',
    );
    expect(checkedFiles).toContain(
      '11-page-objects-and-visual:tests/11-page-objects-and-visual/fixtures.ts',
    );
    expect(checkedFiles).toContain('15-services:tests-services/fixtures.ts');
    expect(issues.map(({ file, rule }) => ({ file, rule }))).toEqual(
      EXPECTED_CHAPTER_EXEMPTIONS,
    );
  });

  it('passes all TypeScript files under solutions/', () => {
    const files = collectSolutionTsFiles(SOLUTIONS_DIR);
    expect(files.length).toBeGreaterThan(0);
    expect(files).toContain('11-page-objects-and-visual/login-page.ts');
    expect(files).toContain('15-services/tests-services/fixtures.ts');
    expect(files).toContain('16-core-and-multi-session/shared-room.e2e.ts');

    const issues: E2eIdiomIssue[] = [];
    for (const relative of files) {
      const code = readFileSync(join(SOLUTIONS_DIR, relative), 'utf8');
      issues.push(...checkE2eIdioms(`solutions/${relative}`, code));
    }

    expect(issues).toEqual([]);
  });

  it('passes all TypeScript snippets inside .astro pages and components', () => {
    const astroFiles = readdirSync(SRC_DIR, {
      recursive: true,
      withFileTypes: true,
    })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.astro'))
      .map((entry) =>
        relative(SRC_DIR, join(entry.parentPath, entry.name))
          .split(sep)
          .join('/'),
      )
      .sort();
    expect(astroFiles.length).toBeGreaterThan(0);

    const checkedFiles: string[] = [];
    const issues: E2eIdiomIssue[] = [];

    for (const relPath of astroFiles) {
      const sourcePath = `src/${relPath}`;
      const source = readFileSync(join(SRC_DIR, relPath), 'utf8');
      const { snippets, issues: extractIssues } = extractAstroTsSnippets(
        sourcePath,
        source,
      );
      expect(extractIssues, sourcePath).toEqual([]);

      for (const snippet of snippets) {
        const label = `${sourcePath}:${snippet.normalizedPath}`;
        checkedFiles.push(label);
        issues.push(...checkE2eIdioms(label, snippet.code));
      }
    }

    expect(checkedFiles).toContain(
      'src/pages/reference.astro:tests/fixtures.ts',
    );
    expect(checkedFiles).toContain(
      'src/pages/reference.astro:tests/todos.e2e.ts',
    );
    expect(checkedFiles).toContain(
      'src/components/HeroStage.astro:tests/02-locators/todo.e2e.ts',
    );
    expect(checkedFiles).toContain(
      'src/components/HeroStage.astro:tests/07-replay-cache/todo-agent.e2e.ts',
    );
    expect(issues).toEqual([]);
  });
});
