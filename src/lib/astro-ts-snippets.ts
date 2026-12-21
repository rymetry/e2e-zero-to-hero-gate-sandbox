import ts from 'typescript';
import {
  type ChapterTsSnippet,
  normalizeSnippetPath,
} from './chapter-ts-snippets';

export type AstroSnippetIssue =
  | {
      readonly kind: 'unresolved-code';
      readonly astroSlug: string;
      readonly expression: string;
      readonly line: number;
    }
  | {
      readonly kind: 'invalid-title';
      readonly astroSlug: string;
      readonly rawTitle: string;
      readonly line: number;
    };

export interface ExtractAstroTsSnippetsResult {
  readonly snippets: readonly ChapterTsSnippet[];
  readonly issues: readonly AstroSnippetIssue[];
}

export interface AstroFrontmatterSplit {
  readonly frontmatter: string;
  readonly templateStart: number;
}

interface StringBinding {
  readonly value: string;
  readonly line: number;
}

type ArrayCodeEntry =
  | {
      readonly ok: true;
      readonly filename: string | undefined;
      readonly code: string;
      readonly line: number;
    }
  | {
      readonly ok: false;
      readonly expression: string;
      readonly line: number;
    };

interface MapScope {
  readonly arrayName: string;
  readonly paramName: string;
  readonly start: number;
  readonly end: number;
}

type AttrValue =
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'expr'; readonly expression: string };

interface CodeTagMatch {
  readonly index: number;
  readonly attrs: ReadonlyMap<string, AttrValue>;
}

const FRONTMATTER_OPEN = /^---[ \t]*\r?\n/;
const FRONTMATTER_CLOSE_AT_POS = /^---[ \t]*(?:\r?\n|$)/;
const ASTRO_IGNORED_BLOCKS =
  /\{\/\*[\s\S]*?\*\/\}|<!--[\s\S]*?-->|<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>/gi;
const CODE_TAG_OPEN = /<Code(?=[\s/>])/g;
const MAP_CALL_PATTERN =
  /([A-Za-z_$][\w$]*)\.map\(\s*(?:\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^)]*)?\)|([A-Za-z_$][\w$]*))\s*=>/g;
const TS_LANGUAGES = new Set(['ts', 'typescript', 'mts']);
const TS_EXTENSION_PATTERN = /\.m?ts$/;
const IDENTIFIER_PATTERN = /^[A-Za-z_$][\w$]*$/;
const MEMBER_CODE_PATTERN = /^([A-Za-z_$][\w$]*)\.code$/;
const STRING_LITERAL_EXPR = /^(?:"([^"]*)"|'([^']*)'|`([^`]*)`)$/;
const JSX_TAG_START = /<(?:[A-Za-z_]|>)/y;
const HTML_VOID_TAG =
  /<(?:area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)(?=[\s/>])/iy;
const ATTR_NAME_PATTERN = /[A-Za-z_:@$][\w.:@-]*/y;
const JS_VALUE_END_CHAR = /[A-Za-z0-9_)\]]/;

function lineNumberAt(source: string, index: number): number {
  return source.slice(0, index).split('\n').length;
}

export function splitAstroFrontmatter(
  source: string,
): AstroFrontmatterSplit | undefined {
  const openMatch = FRONTMATTER_OPEN.exec(source);
  if (!openMatch) return undefined;

  const afterOpen = source.slice(openMatch[0].length);
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    afterOpen,
  );
  const templateBraceDepths: number[] = [];

  for (
    let token = scanner.scan();
    token !== ts.SyntaxKind.EndOfFileToken;
    token = scanner.scan()
  ) {
    if (token === ts.SyntaxKind.TemplateHead) {
      templateBraceDepths.push(0);
      continue;
    }
    if (templateBraceDepths.length > 0) {
      if (token === ts.SyntaxKind.OpenBraceToken) {
        templateBraceDepths[templateBraceDepths.length - 1] += 1;
        continue;
      }
      if (token === ts.SyntaxKind.CloseBraceToken) {
        const depth = templateBraceDepths.pop();
        if (depth === 0) {
          if (
            scanner.reScanTemplateToken(false) === ts.SyntaxKind.TemplateMiddle
          ) {
            templateBraceDepths.push(0);
          }
        } else if (depth !== undefined) {
          templateBraceDepths.push(depth - 1);
        }
        continue;
      }
    }

    const pos = scanner.getTokenStart();
    if (pos !== 0 && afterOpen[pos - 1] !== '\n') continue;
    const closeMatch = FRONTMATTER_CLOSE_AT_POS.exec(afterOpen.slice(pos));
    if (!closeMatch) continue;

    return {
      frontmatter: afterOpen.slice(0, pos),
      templateStart: openMatch[0].length + pos + closeMatch[0].length,
    };
  }

  return undefined;
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isParenthesizedExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function stringLiteralValue(node: ts.Expression): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return undefined;
}

function propertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function resolveStringExpression(
  node: ts.Expression,
  constStrings: ReadonlyMap<string, StringBinding>,
): string | undefined {
  const unwrapped = unwrapExpression(node);
  const literal = stringLiteralValue(unwrapped);
  if (literal !== undefined) return literal;
  if (ts.isIdentifier(unwrapped)) {
    return constStrings.get(unwrapped.text)?.value;
  }
  return undefined;
}

function parseFrontmatterBindings(
  astroSlug: string,
  frontmatter: string,
): {
  readonly constStrings: ReadonlyMap<string, StringBinding>;
  readonly arrayCodeEntries: ReadonlyMap<string, readonly ArrayCodeEntry[]>;
} {
  const sourceFile = ts.createSourceFile(
    astroSlug,
    frontmatter,
    ts.ScriptTarget.Latest,
    undefined,
    ts.ScriptKind.TS,
  );
  const constStrings = new Map<string, StringBinding>();
  const arrayCodeEntries = new Map<string, ArrayCodeEntry[]>();
  const frontmatterLine = (node: ts.Node): number =>
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line +
    2;

  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const decl of statement.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      const declLine = frontmatterLine(decl);

      const text = resolveStringExpression(decl.initializer, constStrings);
      if (text !== undefined) {
        constStrings.set(decl.name.text, { value: text, line: declLine });
        continue;
      }

      const unwrapped = unwrapExpression(decl.initializer);
      if (!ts.isArrayLiteralExpression(unwrapped)) continue;

      const entries: ArrayCodeEntry[] = [];
      for (const [index, element] of unwrapped.elements.entries()) {
        const elementUnwrapped = unwrapExpression(element);
        const elementLine = frontmatterLine(element);
        if (!ts.isObjectLiteralExpression(elementUnwrapped)) {
          entries.push({
            ok: false,
            expression: `${decl.name.text}[${index}].code`,
            line: elementLine,
          });
          continue;
        }

        let hasFilenameProp = false;
        let filename: string | undefined;
        let filenameLine = elementLine;
        let code: string | undefined;
        let codeLine = elementLine;

        for (const prop of elementUnwrapped.properties) {
          if (ts.isShorthandPropertyAssignment(prop)) {
            const propLine = frontmatterLine(prop);
            if (prop.name.text === 'filename') {
              hasFilenameProp = true;
              filename = constStrings.get(prop.name.text)?.value;
              filenameLine = propLine;
            } else if (prop.name.text === 'code') {
              code = constStrings.get(prop.name.text)?.value;
              codeLine = propLine;
            }
            continue;
          }
          if (!ts.isPropertyAssignment(prop)) continue;
          const propName = propertyNameText(prop.name);
          const valueLine = frontmatterLine(prop.initializer);
          if (propName === 'filename') {
            hasFilenameProp = true;
            filename = resolveStringExpression(prop.initializer, constStrings);
            filenameLine = valueLine;
          } else if (propName === 'code') {
            code = resolveStringExpression(prop.initializer, constStrings);
            codeLine = valueLine;
          }
        }

        if (code === undefined) {
          entries.push({
            ok: false,
            expression: `${decl.name.text}[${index}].code`,
            line: codeLine,
          });
        } else if (hasFilenameProp && filename === undefined) {
          entries.push({
            ok: false,
            expression: `${decl.name.text}[${index}].filename`,
            line: filenameLine,
          });
        } else {
          entries.push({ ok: true, filename, code, line: codeLine });
        }
      }

      arrayCodeEntries.set(decl.name.text, entries);
    }
  }

  return { constStrings, arrayCodeEntries };
}

export function maskAstroIgnoredBlocks(template: string): string {
  return template.replace(ASTRO_IGNORED_BLOCKS, (match) =>
    match.replace(/[^\n]/g, ' '),
  );
}

function isJsxTagStart(text: string, index: number): boolean {
  JSX_TAG_START.lastIndex = index;
  return JSX_TAG_START.test(text);
}

function isSelfClosingTag(
  text: string,
  ltIndex: number,
  gtIndex: number,
): boolean {
  if (text[gtIndex - 1] === '/') return true;
  HTML_VOID_TAG.lastIndex = ltIndex;
  return HTML_VOID_TAG.test(text);
}

function skipSpaces(text: string, index: number): number {
  let i = index;
  while (/\s/.test(text[i])) {
    i += 1;
  }
  return i;
}

function skipJsString(text: string, quoteIndex: number): number {
  const quote = text[quoteIndex];
  for (let i = quoteIndex + 1; text[i] !== undefined; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1;
    } else if (quote === '`' && ch === '$' && text[i + 1] === '{') {
      i = scanJsUntilClose(text, i + 1, '}');
    } else if (ch === quote) {
      return i;
    }
  }
  return text.length;
}

function skipJsxOpeningTag(text: string, ltIndex: number): number {
  for (let i = ltIndex + 1; text[i] !== undefined; i += 1) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = skipJsString(text, i);
    } else if (ch === '{') {
      i = scanJsUntilClose(text, i, '}');
    } else if (ch === '>') {
      return i;
    }
  }
  return text.length;
}

function skipJsxElement(text: string, ltIndex: number): number {
  const openingEnd = skipJsxOpeningTag(text, ltIndex);
  if (isSelfClosingTag(text, ltIndex, openingEnd)) return openingEnd;

  let jsxDepth = 1;
  for (let i = openingEnd + 1; text[i] !== undefined; i += 1) {
    const ch = text[i];
    if (ch === '{') {
      i = scanJsUntilClose(text, i, '}');
    } else if (text.startsWith('</', i)) {
      const closeGt = text.indexOf('>', i + 2);
      if (closeGt === -1) return text.length;
      i = closeGt;
      jsxDepth -= 1;
      if (jsxDepth === 0) return i;
    } else if (isJsxTagStart(text, i)) {
      const nestedEnd = skipJsxOpeningTag(text, i);
      if (!isSelfClosingTag(text, i, nestedEnd)) {
        jsxDepth += 1;
      }
      i = nestedEnd;
    }
  }
  return text.length;
}

function canStartJsxBefore(text: string, ltIndex: number): boolean {
  let prev = ltIndex - 1;
  while (/\s/.test(text[prev])) {
    prev -= 1;
  }
  if (!JS_VALUE_END_CHAR.test(text[prev])) return true;
  return /\breturn$/.test(text.slice(0, prev + 1));
}

function scanJsUntilClose(
  text: string,
  openIndex: number,
  closeChar: ')' | '}',
): number {
  const openChar = closeChar === ')' ? '(' : '{';
  let depth = 0;
  for (let i = openIndex; text[i] !== undefined; i += 1) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipJsString(text, i);
    } else if (text.startsWith('//', i)) {
      const lineEnd = text.indexOf('\n', i + 2);
      i = lineEnd === -1 ? text.length : lineEnd;
    } else if (text.startsWith('/*', i)) {
      const commentEnd = text.indexOf('*/', i + 2);
      i = commentEnd === -1 ? text.length : commentEnd + 1;
    } else if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    } else if (isJsxTagStart(text, i) && canStartJsxBefore(text, i)) {
      i = skipJsxElement(text, i);
    }
  }
  return text.length;
}

function findMapScopes(template: string): MapScope[] {
  const scopes: MapScope[] = [];
  for (const match of template.matchAll(MAP_CALL_PATTERN)) {
    const end = scanJsUntilClose(template, match.index, ')');
    scopes.push({
      arrayName: match[1],
      paramName: match[2] ?? match[3],
      start: match.index,
      end,
    });
  }
  return scopes;
}

function resolveMappedArray(
  scopes: readonly MapScope[],
  alias: string,
  offset: number,
): string | undefined {
  let matched: string | undefined;
  for (const scope of scopes) {
    if (
      scope.paramName === alias &&
      scope.start < offset &&
      offset < scope.end
    ) {
      matched = scope.arrayName;
    }
  }
  return matched;
}

function findCodeTags(template: string): CodeTagMatch[] {
  const tags: CodeTagMatch[] = [];
  for (const match of template.matchAll(CODE_TAG_OPEN)) {
    const attrs = new Map<string, AttrValue>();
    let i = match.index + match[0].length;
    for (;;) {
      i = skipSpaces(template, i);
      if (template.startsWith('/>', i)) {
        tags.push({ index: match.index, attrs });
        break;
      }
      if (template[i] === '{') {
        i = scanJsUntilClose(template, i, '}') + 1;
        continue;
      }
      ATTR_NAME_PATTERN.lastIndex = i;
      const nameMatch = ATTR_NAME_PATTERN.exec(template);
      if (!nameMatch) break;
      const attrName = nameMatch[0];
      i = skipSpaces(template, ATTR_NAME_PATTERN.lastIndex);
      if (template[i] !== '=') continue;

      i = skipSpaces(template, i + 1);
      const valueStart = template[i];
      if (valueStart === '"' || valueStart === "'") {
        const valueEnd = template.indexOf(valueStart, i + 1);
        if (valueEnd === -1) break;
        attrs.set(attrName, {
          kind: 'string',
          value: template.slice(i + 1, valueEnd),
        });
        i = valueEnd + 1;
      } else if (valueStart === '{') {
        const valueEnd = scanJsUntilClose(template, i, '}');
        attrs.set(attrName, {
          kind: 'expr',
          expression: template.slice(i + 1, valueEnd).trim(),
        });
        i = valueEnd + 1;
      }
    }
  }
  return tags;
}

function resolveInlineStringExpr(
  expression: string,
  constStrings: ReadonlyMap<string, StringBinding>,
): string | undefined {
  const literal = STRING_LITERAL_EXPR.exec(expression);
  if (literal) return literal[1] ?? literal[2] ?? literal[3];
  return constStrings.get(expression)?.value;
}

function resolveAttrString(
  attr: AttrValue | undefined,
  constStrings: ReadonlyMap<string, StringBinding>,
): string | undefined {
  if (!attr) return undefined;
  if (attr.kind === 'string') return attr.value;
  return resolveInlineStringExpr(attr.expression, constStrings);
}

function resolveSnippetPath(
  astroSlug: string,
  rawTitle: string,
  fallbackPath: string,
  line: number,
  issues: AstroSnippetIssue[],
): string | undefined {
  const trimmedTitle = rawTitle.trim();
  if (!TS_EXTENSION_PATTERN.test(trimmedTitle)) {
    return fallbackPath;
  }
  const safePath = normalizeSnippetPath(trimmedTitle);
  if (!safePath) {
    issues.push({ kind: 'invalid-title', astroSlug, rawTitle, line });
    return undefined;
  }
  return safePath;
}

export function extractAstroTsSnippets(
  astroSlug: string,
  source: string,
): ExtractAstroTsSnippetsResult {
  const split = splitAstroFrontmatter(source);
  if (!split) {
    return { snippets: [], issues: [] };
  }

  const { constStrings, arrayCodeEntries } = parseFrontmatterBindings(
    astroSlug,
    split.frontmatter,
  );
  const maskedTemplate = maskAstroIgnoredBlocks(
    source.slice(split.templateStart),
  );
  const mapScopes = findMapScopes(maskedTemplate);

  const snippets: ChapterTsSnippet[] = [];
  const issues: AstroSnippetIssue[] = [];

  for (const tag of findCodeTags(maskedTemplate)) {
    const lang = resolveAttrString(tag.attrs.get('lang'), constStrings)
      ?.trim()
      .toLowerCase();
    if (!lang || !TS_LANGUAGES.has(lang)) continue;

    const codeAttr = tag.attrs.get('code');
    if (!codeAttr) continue;

    const tagLine = lineNumberAt(source, split.templateStart + tag.index);
    const titleAttr = resolveAttrString(tag.attrs.get('title'), constStrings);

    const pushLiteralSnippet = (literalCode: string): void => {
      const fallbackPath = `astro/inline-${tagLine}.ts`;
      const rawTitle = titleAttr ?? fallbackPath;
      const normalizedPath = resolveSnippetPath(
        astroSlug,
        rawTitle,
        fallbackPath,
        tagLine,
        issues,
      );
      if (normalizedPath) {
        snippets.push({
          chapterSlug: astroSlug,
          sourceFilePath: astroSlug,
          rawTitle,
          normalizedPath,
          bodyStartLine: tagLine,
          code: literalCode,
        });
      }
    };

    if (codeAttr.kind === 'string') {
      pushLiteralSnippet(codeAttr.value);
      continue;
    }

    const codeExpr = codeAttr.expression;
    const inlineMatch = STRING_LITERAL_EXPR.exec(codeExpr);
    if (inlineMatch) {
      pushLiteralSnippet(inlineMatch[1] ?? inlineMatch[2] ?? inlineMatch[3]);
      continue;
    }

    if (IDENTIFIER_PATTERN.test(codeExpr)) {
      const binding = constStrings.get(codeExpr);
      if (!binding) {
        issues.push({
          kind: 'unresolved-code',
          astroSlug,
          expression: codeExpr,
          line: tagLine,
        });
        continue;
      }

      const fallbackPath = `astro/${codeExpr}.ts`;
      const rawTitle = titleAttr ?? fallbackPath;
      const normalizedPath = resolveSnippetPath(
        astroSlug,
        rawTitle,
        fallbackPath,
        tagLine,
        issues,
      );
      if (normalizedPath) {
        snippets.push({
          chapterSlug: astroSlug,
          sourceFilePath: astroSlug,
          rawTitle,
          normalizedPath,
          bodyStartLine: binding.line,
          code: binding.value,
        });
      }
      continue;
    }

    const memberMatch = codeExpr.match(MEMBER_CODE_PATTERN);
    if (memberMatch) {
      const arrayName = resolveMappedArray(
        mapScopes,
        memberMatch[1],
        tag.index,
      );
      const entries = arrayName ? arrayCodeEntries.get(arrayName) : undefined;
      if (!entries) {
        issues.push({
          kind: 'unresolved-code',
          astroSlug,
          expression: codeExpr,
          line: tagLine,
        });
        continue;
      }

      const seenIdentical = new Set<string>();
      for (const [index, entry] of entries.entries()) {
        if (!entry.ok) {
          issues.push({
            kind: 'unresolved-code',
            astroSlug,
            expression: entry.expression,
            line: entry.line,
          });
          continue;
        }
        const rawTitle = entry.filename ?? `astro/${arrayName}-${index}.ts`;
        const safePath = normalizeSnippetPath(rawTitle.trim());
        if (!safePath) {
          issues.push({
            kind: 'invalid-title',
            astroSlug,
            rawTitle,
            line: entry.line,
          });
          continue;
        }
        const dedupKey = `${safePath}\0${entry.code}`;
        if (seenIdentical.has(dedupKey)) continue;
        seenIdentical.add(dedupKey);
        snippets.push({
          chapterSlug: astroSlug,
          sourceFilePath: astroSlug,
          rawTitle,
          normalizedPath: safePath,
          bodyStartLine: entry.line,
          code: entry.code,
        });
      }
      continue;
    }

    issues.push({
      kind: 'unresolved-code',
      astroSlug,
      expression: codeExpr,
      line: tagLine,
    });
  }

  return { snippets, issues };
}
