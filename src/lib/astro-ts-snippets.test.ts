import { describe, expect, it } from 'vitest';
import { extractAstroTsSnippets } from './astro-ts-snippets';

describe('extractAstroTsSnippets', () => {
  it('extracts direct identifier and inline literal TS Code blocks while ignoring data-* attributes and comments', () => {
    const astro = [
      '---',
      "import { Code } from 'astro-expressive-code/components';",
      'const fixturesCode = `export const answer = 42;`;',
      "const plainLabelCode = 'export const label = 1;' as const;",
      'const aliasedCode = plainLabelCode;',
      'const tsLang = `MTS`;',
      'const bashCode = `echo hi`;',
      '---',
      '{/* <Code code={missingInJsxComment} lang="ts" /> */}',
      '<!-- <Code code={missingInHtmlComment} lang="ts" /> -->',
      '<Code data-title="../ignored.ts" frame="none" other="ts" title=" tests/fixtures.ts " code={ fixturesCode } lang="TS" />',
      "<Code other={ignored} code={aliasedCode} lang={tsLang} title='not-a-file.ts.bak' />",
      '<Code code="export const inlineStr = 1;" lang={\'ts\'} title="tests/inline.ts" />',
      '<Code code={`export const obj = { a: 1, tag: "<div />" };`} lang={"typescript"} title="tests/obj.ts" />',
      '<Code code={"export const inlineDq = 3;"} lang="ts" />',
      '<Code code={\'export const inlineSq = 4;\'} lang="ts" />',
      '<Code code={bashCode} lang="bash" title="terminal" />',
      '<Code flag code="export const withFlag = 5;" lang="ts" />',
    ].join('\n');

    const result = extractAstroTsSnippets('src/pages/reference.astro', astro);
    expect(result.issues).toStrictEqual([]);
    expect(result.snippets).toStrictEqual([
      {
        chapterSlug: 'src/pages/reference.astro',
        sourceFilePath: 'src/pages/reference.astro',
        rawTitle: ' tests/fixtures.ts ',
        normalizedPath: 'tests/fixtures.ts',
        bodyStartLine: 3,
        code: 'export const answer = 42;',
      },
      {
        chapterSlug: 'src/pages/reference.astro',
        sourceFilePath: 'src/pages/reference.astro',
        rawTitle: 'not-a-file.ts.bak',
        normalizedPath: 'astro/aliasedCode.ts',
        bodyStartLine: 5,
        code: 'export const label = 1;',
      },
      {
        chapterSlug: 'src/pages/reference.astro',
        sourceFilePath: 'src/pages/reference.astro',
        rawTitle: 'tests/inline.ts',
        normalizedPath: 'tests/inline.ts',
        bodyStartLine: 13,
        code: 'export const inlineStr = 1;',
      },
      {
        chapterSlug: 'src/pages/reference.astro',
        sourceFilePath: 'src/pages/reference.astro',
        rawTitle: 'tests/obj.ts',
        normalizedPath: 'tests/obj.ts',
        bodyStartLine: 14,
        code: 'export const obj = { a: 1, tag: "<div />" };',
      },
      {
        chapterSlug: 'src/pages/reference.astro',
        sourceFilePath: 'src/pages/reference.astro',
        rawTitle: 'astro/inline-15.ts',
        normalizedPath: 'astro/inline-15.ts',
        bodyStartLine: 15,
        code: 'export const inlineDq = 3;',
      },
      {
        chapterSlug: 'src/pages/reference.astro',
        sourceFilePath: 'src/pages/reference.astro',
        rawTitle: 'astro/inline-16.ts',
        normalizedPath: 'astro/inline-16.ts',
        bodyStartLine: 16,
        code: 'export const inlineSq = 4;',
      },
      {
        chapterSlug: 'src/pages/reference.astro',
        sourceFilePath: 'src/pages/reference.astro',
        rawTitle: 'astro/inline-18.ts',
        normalizedPath: 'astro/inline-18.ts',
        bodyStartLine: 18,
        code: 'export const withFlag = 5;',
      },
    ]);
  });

  it('extracts mapped array entries with as const, satisfies, shorthand props, paren-less map, and scoped aliases', () => {
    const astro = [
      '---',
      'const shared = `export const x = 1;`;',
      'const filename = "tests/shorthand.e2e.ts";',
      'const code = `export const s = 3;`;',
      'const extra = "ignored-shorthand";',
      'const modes = ([',
      '  {',
      "    'filename': ' tests/a.e2e.ts ',",
      '    code: `export const a = 1;`,',
      '  },',
      '  {',
      "    filename: 'tests/shared.e2e.ts',",
      '    code: shared,',
      '  },',
      '  {',
      "    filename: 'tests/shared.e2e.ts',",
      '    code: shared,',
      '  },',
      '  { filename, code, extra },',
      '  { code: `export const noFilename = 4;` },',
      '] as const) satisfies readonly unknown[];',
      'const otherItems = [{ label: "not-code" }];',
      '---',
      '<Code code={x.code} lang="ts" />',
      '{otherItems.map( ( y , idx ) => (',
      '  <span>{y.label} {idx}</span>',
      '))}',
      '{modes.map( ( x , idx ) => (',
      '  <div data-dq="escaped \\" ) ) close" data-sq=\'single ) ) close\' data-bt={`tick ) ) close`} data-i={idx}>',
      '    <Code code={ x.code } lang="typescript" />',
      '  </div>',
      '))}',
      '{otherItems.map(y => <Code code={x.code} lang="ts" />)}',
      '<Code code={x.code} lang="ts" />',
      '{modes.map(item=><Code code={item.code} lang="ts" />)}',
    ].join('\n');

    const result = extractAstroTsSnippets(
      'src/components/HeroStage.astro',
      astro,
    );
    expect(result.issues).toStrictEqual([
      {
        kind: 'unresolved-code',
        astroSlug: 'src/components/HeroStage.astro',
        expression: 'x.code',
        line: 24,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'src/components/HeroStage.astro',
        expression: 'x.code',
        line: 33,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'src/components/HeroStage.astro',
        expression: 'x.code',
        line: 34,
      },
    ]);
    expect(result.snippets).toStrictEqual([
      {
        chapterSlug: 'src/components/HeroStage.astro',
        sourceFilePath: 'src/components/HeroStage.astro',
        rawTitle: ' tests/a.e2e.ts ',
        normalizedPath: 'tests/a.e2e.ts',
        bodyStartLine: 9,
        code: 'export const a = 1;',
      },
      {
        chapterSlug: 'src/components/HeroStage.astro',
        sourceFilePath: 'src/components/HeroStage.astro',
        rawTitle: 'tests/shared.e2e.ts',
        normalizedPath: 'tests/shared.e2e.ts',
        bodyStartLine: 13,
        code: 'export const x = 1;',
      },
      {
        chapterSlug: 'src/components/HeroStage.astro',
        sourceFilePath: 'src/components/HeroStage.astro',
        rawTitle: 'tests/shorthand.e2e.ts',
        normalizedPath: 'tests/shorthand.e2e.ts',
        bodyStartLine: 19,
        code: 'export const s = 3;',
      },
      {
        chapterSlug: 'src/components/HeroStage.astro',
        sourceFilePath: 'src/components/HeroStage.astro',
        rawTitle: 'astro/modes-4.ts',
        normalizedPath: 'astro/modes-4.ts',
        bodyStartLine: 20,
        code: 'export const noFilename = 4;',
      },
      {
        chapterSlug: 'src/components/HeroStage.astro',
        sourceFilePath: 'src/components/HeroStage.astro',
        rawTitle: ' tests/a.e2e.ts ',
        normalizedPath: 'tests/a.e2e.ts',
        bodyStartLine: 9,
        code: 'export const a = 1;',
      },
      {
        chapterSlug: 'src/components/HeroStage.astro',
        sourceFilePath: 'src/components/HeroStage.astro',
        rawTitle: 'tests/shared.e2e.ts',
        normalizedPath: 'tests/shared.e2e.ts',
        bodyStartLine: 13,
        code: 'export const x = 1;',
      },
      {
        chapterSlug: 'src/components/HeroStage.astro',
        sourceFilePath: 'src/components/HeroStage.astro',
        rawTitle: 'tests/shorthand.e2e.ts',
        normalizedPath: 'tests/shorthand.e2e.ts',
        bodyStartLine: 19,
        code: 'export const s = 3;',
      },
      {
        chapterSlug: 'src/components/HeroStage.astro',
        sourceFilePath: 'src/components/HeroStage.astro',
        rawTitle: 'astro/modes-4.ts',
        normalizedPath: 'astro/modes-4.ts',
        bodyStartLine: 20,
        code: 'export const noFilename = 4;',
      },
    ]);
  });

  it('handles JSX body apostrophes, parentheses, nested elements, template interpolations, comparisons, and spaced or malformed Code attributes', () => {
    const astro = [
      '---',
      'const modes = [{ filename: "tests/m.ts", code: `export const m = 1;` }];',
      'const other = [{ label: "x" }];',
      '---',
      "{other.map((m) => <p>Don't leak {m.label}</p>)}",
      '<Code code={m.code} lang="ts" />',
      `{modes.map((m) => { const r = () => { return 1; }; const a = "${'$'}{)"; const b = ')'; const c = \`price $1 a{" ${'$'}{fn({ s: "\`)" })}\`; const ok = a <b && myreturn<b && c>0 && r() > 0; return <section data-a="/>" data-c={\`/>\`}>{ok && "</section>"}1)<div data-b='/>'><span></span><br />It's fine</div>2)<Code code = {m.code} lang = "ts" /></section>; })}`,
      '<Code code={m.code} lang="ts" />',
      '{modes.map((m) => <>{ok && <Code code={m.code} lang="ts" />}</>)}',
      '<Code code={m.code} lang="ts" />',
      '<Code code="export const notSelfClosing = 1;" lang="ts">ignored</Code>',
      '<Code bad=unquoted code="export const q = 1;" lang="ts" />',
    ].join('\n');

    const result = extractAstroTsSnippets('JsxText.astro', astro);
    expect(result.snippets.map((s) => s.normalizedPath)).toStrictEqual([
      'tests/m.ts',
      'tests/m.ts',
      'astro/inline-12.ts',
    ]);
    expect(result.issues).toStrictEqual([
      {
        kind: 'unresolved-code',
        astroSlug: 'JsxText.astro',
        expression: 'm.code',
        line: 6,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'JsxText.astro',
        expression: 'm.code',
        line: 8,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'JsxText.astro',
        expression: 'm.code',
        line: 10,
      },
    ]);

    expect(
      extractAstroTsSnippets(
        'UnclosedJsx.astro',
        '---\nconst x = [{ filename: "tests/u.ts", code: `export const u = 1;` }];\n---\n{x.map((item) => <div>hi</div )}\n<Code code={item.code} lang="ts" />',
      ),
    ).toStrictEqual({
      snippets: [
        {
          chapterSlug: 'UnclosedJsx.astro',
          sourceFilePath: 'UnclosedJsx.astro',
          rawTitle: 'tests/u.ts',
          normalizedPath: 'tests/u.ts',
          bodyStartLine: 2,
          code: 'export const u = 1;',
        },
      ],
      issues: [],
    });

    expect(
      extractAstroTsSnippets(
        'EofUnclosedCloseTag.astro',
        '---\nconst x = [];\n---\n{x.map((item) => <div>hi</div',
      ),
    ).toStrictEqual({ snippets: [], issues: [] });

    expect(
      extractAstroTsSnippets(
        'UnterminatedAttr.astro',
        '---\n---\n/>\n<Code lang="ts" code="unterminated',
      ),
    ).toStrictEqual({ snippets: [], issues: [] });
  });

  it('handles spread attributes, HTML void tags, JS comments in map callbacks, and script or style blocks', () => {
    const astro = [
      '---',
      'const snippet = `export const spread = 1;`;',
      'const modes = [{ filename: "tests/v.ts", code: `export const v = 2;` }];',
      'const other = [{ label: "x" }];',
      '---',
      '<SCRIPT>const s = `<Code code="export const inScript = 1;" lang="ts" />`;</SCRIPT>',
      '<STYLE>/* <Code code="export const inStyle = 1;" lang="ts" /> */</STYLE>',
      '<Code {...shared} code={snippet} {...{ extra: 1 }} lang="ts" />',
      '{other.map((m) => <img src="a.png">)}',
      '<Code code={m.code} lang="ts" />',
      '{modes.map((m) => <div><BR><img src="a.png"><brand>1)</brand><Code code={m.code} lang="ts" /></div>)}',
      '<Code code={m.code} lang="ts" />',
      '{modes.map((m) => {',
      '// step 1)',
      'const d = 4 /*/ 1) *// 2; const e = /*" ) */ 1; return <Code code={m.code} lang="ts" />; })}',
      '<Code code={m.code} lang="ts" />',
    ].join('\n');

    const result = extractAstroTsSnippets('ScannerEdge.astro', astro);
    expect(result.snippets).toStrictEqual([
      {
        chapterSlug: 'ScannerEdge.astro',
        sourceFilePath: 'ScannerEdge.astro',
        rawTitle: 'astro/snippet.ts',
        normalizedPath: 'astro/snippet.ts',
        bodyStartLine: 2,
        code: 'export const spread = 1;',
      },
      {
        chapterSlug: 'ScannerEdge.astro',
        sourceFilePath: 'ScannerEdge.astro',
        rawTitle: 'tests/v.ts',
        normalizedPath: 'tests/v.ts',
        bodyStartLine: 3,
        code: 'export const v = 2;',
      },
      {
        chapterSlug: 'ScannerEdge.astro',
        sourceFilePath: 'ScannerEdge.astro',
        rawTitle: 'tests/v.ts',
        normalizedPath: 'tests/v.ts',
        bodyStartLine: 3,
        code: 'export const v = 2;',
      },
    ]);
    expect(result.issues).toStrictEqual([
      {
        kind: 'unresolved-code',
        astroSlug: 'ScannerEdge.astro',
        expression: 'm.code',
        line: 10,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'ScannerEdge.astro',
        expression: 'm.code',
        line: 12,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'ScannerEdge.astro',
        expression: 'm.code',
        line: 16,
      },
    ]);

    expect(
      extractAstroTsSnippets(
        'EofLineComment.astro',
        '---\nconst x = [];\n---\n{x.map((item) => // eof )',
      ),
    ).toStrictEqual({ snippets: [], issues: [] });

    expect(
      extractAstroTsSnippets(
        'EofBlockComment.astro',
        '---\nconst x = [];\n---\n{x.map((item) => /* eof )',
      ),
    ).toStrictEqual({ snippets: [], issues: [] });
  });

  it('does not leak frontmatter trailing comment openers into template comment masking', () => {
    const astro = [
      '---',
      '// {/*',
      '---',
      '<Code code="export const ok = 1;" lang="ts" />',
      '{/* */}',
    ].join('\n');

    const result = extractAstroTsSnippets('FmCommentBoundary.astro', astro);
    expect(result.issues).toStrictEqual([]);
    expect(result.snippets).toStrictEqual([
      {
        chapterSlug: 'FmCommentBoundary.astro',
        sourceFilePath: 'FmCommentBoundary.astro',
        rawTitle: 'astro/inline-4.ts',
        normalizedPath: 'astro/inline-4.ts',
        bodyStartLine: 4,
        code: 'export const ok = 1;',
      },
    ]);
  });

  it('uses the innermost enclosing map binding when nested maps reuse the same parameter name', () => {
    const astro = [
      '---',
      'const outer = [{ filename: "tests/outer.ts", code: `export const o = 1;` }];',
      'const inner = [{ filename: "tests/inner.ts", code: `export const i = 2;` }];',
      '---',
      '{outer.map((item) => (',
      '  <div>',
      '    {inner.map((item,idx)=><Code code={item.code} lang="ts" />)}',
      '    <Code code={item.code} lang="ts" />',
      '  </div>',
      '))}',
    ].join('\n');

    const result = extractAstroTsSnippets('Nested.astro', astro);
    expect(result.issues).toStrictEqual([]);
    expect(result.snippets.map((s) => s.normalizedPath)).toStrictEqual([
      'tests/inner.ts',
      'tests/outer.ts',
    ]);
  });

  it('does not split frontmatter on --- inside template literals, nested template expressions, or comments, nor on mid-line ---', () => {
    const astro = [
      '---',
      'let counter = 1;',
      '--counter;',
      'const obj = { a: 1 };',
      'const tag = "v1";',
      'const withDashes = `line 1',
      '---',
      `${'$'}{tag} mid`,
      '---',
      `${'$'}{(() => {`,
      '  const o = { inner: 1 };',
      '  return o.inner;',
      '})() // `',
      '}',
      '---',
      `${'$'}{(() => {`,
      `  const inner = \`nested ${'$'}{tag}\`;`,
      '  return inner;',
      '})() // `',
      '}',
      '---',
      'end`;',
      'const objAfter = { b: 2 };',
      'const midLine = 1; // ---',
      'const snippet = `export const after = 1;`;',
      '/* block',
      '---',
      '*/',
      'const tagInFm = `<Code code="export const leaked = 1;" lang="ts" />`;',
      '---',
      '<Code code={snippet} lang="ts" title="tests/after.ts" />',
      'const afterClose = `export const ignored = 1;`;',
      '<Code code={afterClose} lang="ts" />',
    ].join('\n');

    const result = extractAstroTsSnippets('Dashes.astro', astro);
    expect(result.issues).toStrictEqual([
      {
        kind: 'unresolved-code',
        astroSlug: 'Dashes.astro',
        expression: 'afterClose',
        line: 33,
      },
    ]);
    expect(result.snippets).toStrictEqual([
      {
        chapterSlug: 'Dashes.astro',
        sourceFilePath: 'Dashes.astro',
        rawTitle: 'tests/after.ts',
        normalizedPath: 'tests/after.ts',
        bodyStartLine: 25,
        code: 'export const after = 1;',
      },
    ]);
  });

  it('reports unresolved-code for missing bindings, unresolved mapped elements, concatenated expressions, invalid member expressions, and calls', () => {
    const astro = [
      '---',
      'const dynamic = String(1 + 1);',
      'const filename = String(2 + 2);',
      'const partial = [',
      '  "not-an-object",',
      '  { ...{}, filename: "tests/valid.ts", code: `export const n = 1;` },',
      '  {',
      '    filename: "tests/no-code.ts",',
      '  },',
      '  {',
      '    [computed]: "x",',
      '    filename: "tests/bad-code.ts",',
      '    code: unknownRef,',
      '  },',
      '  {',
      '    filename: unknownName,',
      '    code: `export const m = 2;`,',
      '  },',
      '  {',
      '    filename,',
      '    code: `export const p = 3;`,',
      '  },',
      '];',
      'const realModes = [{ filename: "tests/a.ts", code: `export const a = 1;` }];',
      '---',
      '<Code code={missing} lang="ts" />',
      '<Code code={dynamic} lang="ts" />',
      '<Code code={prefix + "x"} lang="ts" />',
      '<Code code={"x" + suffix} lang="ts" />',
      '<Code code={unknownItem.code} lang="ts" />',
      '{realModes.map((mode) => (',
      '  <>',
      '    <Code code={nested.mode.code} lang="ts" />',
      '    <Code code={mode.code.trim()} lang="ts" />',
      '  </>',
      '))}',
      '<Code code={getCode()} lang="ts" />',
      '{partial.map((entry) => <Code code={entry.code} lang="ts" />)}',
    ].join('\n');

    const result = extractAstroTsSnippets('Broken.astro', astro);
    expect(result.snippets).toStrictEqual([
      {
        chapterSlug: 'Broken.astro',
        sourceFilePath: 'Broken.astro',
        rawTitle: 'tests/valid.ts',
        normalizedPath: 'tests/valid.ts',
        bodyStartLine: 6,
        code: 'export const n = 1;',
      },
    ]);
    expect(result.issues).toStrictEqual([
      {
        kind: 'unresolved-code',
        astroSlug: 'Broken.astro',
        expression: 'missing',
        line: 26,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'Broken.astro',
        expression: 'dynamic',
        line: 27,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'Broken.astro',
        expression: 'prefix + "x"',
        line: 28,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'Broken.astro',
        expression: '"x" + suffix',
        line: 29,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'Broken.astro',
        expression: 'unknownItem.code',
        line: 30,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'Broken.astro',
        expression: 'nested.mode.code',
        line: 33,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'Broken.astro',
        expression: 'mode.code.trim()',
        line: 34,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'Broken.astro',
        expression: 'getCode()',
        line: 37,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'Broken.astro',
        expression: 'partial[0].code',
        line: 5,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'Broken.astro',
        expression: 'partial[2].code',
        line: 7,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'Broken.astro',
        expression: 'partial[3].code',
        line: 13,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'Broken.astro',
        expression: 'partial[4].filename',
        line: 16,
      },
      {
        kind: 'unresolved-code',
        astroSlug: 'Broken.astro',
        expression: 'partial[5].filename',
        line: 20,
      },
    ]);
  });

  it('reports invalid-title for escaping, nameless, absolute, or backslash .ts paths while allowing leading-dot filenames', () => {
    const astro = [
      '---',
      'const ok = `export const v = 1;`;',
      'const items = [',
      '  { filename: "../bad.ts", code: ok },',
      '  { filename: "plain-label", code: ok },',
      '  { filename: "tests/.ts", code: ok },',
      '  { filename: "..leading.ts", code: ok },',
      '];',
      '---',
      '<Code code={ok} lang="ts" title="../escape.ts" />',
      '<Code code={ok} lang="ts" title="/abs/path.ts" />',
      '<Code code={ok} lang="ts" title="win\\\\path.ts" />',
      '<Code code="export const z = 1;" lang="ts" title="../inline-bad.ts" />',
      '<Code code={ok} lang="ts" title="tests/.ts" />',
      '{items.map((item) => <Code code={item.code} lang="ts" />)}',
    ].join('\n');

    const result = extractAstroTsSnippets('InvalidTitle.astro', astro);
    expect(result.snippets).toStrictEqual([
      {
        chapterSlug: 'InvalidTitle.astro',
        sourceFilePath: 'InvalidTitle.astro',
        rawTitle: '..leading.ts',
        normalizedPath: '..leading.ts',
        bodyStartLine: 7,
        code: 'export const v = 1;',
      },
    ]);
    expect(result.issues).toStrictEqual([
      {
        kind: 'invalid-title',
        astroSlug: 'InvalidTitle.astro',
        rawTitle: '../escape.ts',
        line: 10,
      },
      {
        kind: 'invalid-title',
        astroSlug: 'InvalidTitle.astro',
        rawTitle: '/abs/path.ts',
        line: 11,
      },
      {
        kind: 'invalid-title',
        astroSlug: 'InvalidTitle.astro',
        rawTitle: 'win\\\\path.ts',
        line: 12,
      },
      {
        kind: 'invalid-title',
        astroSlug: 'InvalidTitle.astro',
        rawTitle: '../inline-bad.ts',
        line: 13,
      },
      {
        kind: 'invalid-title',
        astroSlug: 'InvalidTitle.astro',
        rawTitle: 'tests/.ts',
        line: 14,
      },
      {
        kind: 'invalid-title',
        astroSlug: 'InvalidTitle.astro',
        rawTitle: '../bad.ts',
        line: 4,
      },
      {
        kind: 'invalid-title',
        astroSlug: 'InvalidTitle.astro',
        rawTitle: 'plain-label',
        line: 5,
      },
      {
        kind: 'invalid-title',
        astroSlug: 'InvalidTitle.astro',
        rawTitle: 'tests/.ts',
        line: 6,
      },
    ]);
  });

  it('handles empty, missing, malformed, and unclosed frontmatter fences cleanly', () => {
    expect(
      extractAstroTsSnippets('NoFm.astro', '<div>hello</div>'),
    ).toStrictEqual({ snippets: [], issues: [] });
    expect(
      extractAstroTsSnippets(
        'NotAtStart.astro',
        '<div>prefix</div>\n---\nconst x = `1`;\n---\n<Code code={x} lang="ts" />',
      ),
    ).toStrictEqual({ snippets: [], issues: [] });
    expect(
      extractAstroTsSnippets(
        'ExtraOnOpen.astro',
        '---extra\nconst x = `1`;\n---\n<Code code={x} lang="ts" />',
      ),
    ).toStrictEqual({ snippets: [], issues: [] });
    expect(
      extractAstroTsSnippets(
        'ExtraOnClose.astro',
        '---\nconst x = `1`;\n---extra\n<Code code={x} lang="ts" />',
      ),
    ).toStrictEqual({ snippets: [], issues: [] });
    expect(
      extractAstroTsSnippets(
        'MidLineClose.astro',
        '---\nconst a = 1; ---\n<Code code="export const x = 1;" lang="ts" />',
      ),
    ).toStrictEqual({ snippets: [], issues: [] });
    expect(
      extractAstroTsSnippets(
        'EmptyFm.astro',
        '---\n---\n<Code code="export const e = 1;" lang="ts" />',
      ),
    ).toStrictEqual({
      snippets: [
        {
          chapterSlug: 'EmptyFm.astro',
          sourceFilePath: 'EmptyFm.astro',
          rawTitle: 'astro/inline-3.ts',
          normalizedPath: 'astro/inline-3.ts',
          bodyStartLine: 3,
          code: 'export const e = 1;',
        },
      ],
      issues: [],
    });
    expect(
      extractAstroTsSnippets('EofClose.astro', '---\nconst x = `1`;\n---'),
    ).toStrictEqual({ snippets: [], issues: [] });
    expect(
      extractAstroTsSnippets(
        'NoCodeAttr.astro',
        '---\nconst x = `1`;\n---\n<Code lang="ts" />',
      ),
    ).toStrictEqual({ snippets: [], issues: [] });
  });
});
