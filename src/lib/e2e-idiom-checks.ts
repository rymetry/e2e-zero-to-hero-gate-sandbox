import ts from 'typescript';

export type E2eIdiomRule =
  | 'unused-web-test-import'
  | 'missing-agent-tag'
  | 'deprecated-requires-option'
  | 'mid-test-expect';

export interface E2eIdiomIssue {
  readonly rule: E2eIdiomRule;
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

type RunnerCallKind = 'describe' | 'test' | 'setup' | 'hook';

interface RunnerIdentifiers {
  readonly testNames: ReadonlySet<string>;
  readonly describeNames: ReadonlySet<string>;
  readonly hookNames: ReadonlySet<string>;
}

export const WEB_RUNNER_IMPORT_NAMES: ReadonlySet<string> = new Set([
  'test',
  'describe',
  'beforeEach',
  'afterEach',
  'beforeAll',
  'afterAll',
]);

export const LOCATOR_ACTION_METHODS: ReadonlySet<string> = new Set([
  'tap',
  'click',
  'doubleTap',
  'dblclick',
  'secondaryTap',
  'longPress',
  'fill',
  'pressSequentially',
  'clear',
  'press',
  'check',
  'uncheck',
  'selectOption',
  'focus',
  'blur',
  'hover',
  'setInputFiles',
  'dragTo',
  'scrollIntoView',
  'swipe',
  'tapAt',
  'doubleTapAt',
  'scrollUntilVisible',
  'scrollTo',
]);

export const APP_ACTION_METHODS: ReadonlySet<string> = new Set([
  'open',
  'restart',
  'clearState',
  'back',
]);

export const BROWSER_ACTION_METHODS: ReadonlySet<string> = new Set([
  'goto',
  'reload',
  'back',
  'forward',
  'waitForPopup',
  'newTab',
  'waitForDownload',
  'waitForDownloads',
]);

export const AGENT_ACTION_METHODS: ReadonlySet<string> = new Set(['act']);

const TEST_MODIFIERS = new Set(['only', 'skip', 'fixme', 'fail']);
const TEST_CURRIED_MODIFIERS = new Set(['each', 'for', 'skipIf', 'runIf']);
const DESCRIBE_MODIFIERS = new Set(['only', 'fail']);
const HOOK_METHOD_NAMES = new Set(['beforeEach', 'afterEach']);
const EXPECT_PROPERTY_ASSERTIONS = new Set(['poll', 'soft']);

function lineOf(sourceFile: ts.SourceFile, node: ts.Node): number {
  return (
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
  );
}

function collectRunnerIdentifiers(
  sourceFile: ts.SourceFile,
): RunnerIdentifiers {
  const testNames = new Set(['test']);
  const describeNames = new Set(['describe']);
  const hookNames = new Set(['beforeEach', 'afterEach']);

  for (const statement of sourceFile.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      statement.importClause &&
      statement.importClause.phaseModifier !== ts.SyntaxKind.TypeKeyword &&
      statement.importClause.namedBindings &&
      ts.isNamedImports(statement.importClause.namedBindings)
    ) {
      for (const specifier of statement.importClause.namedBindings.elements) {
        if (specifier.isTypeOnly) {
          continue;
        }
        const imported = (specifier.propertyName ?? specifier.name).text;
        const local = specifier.name.text;
        if (imported === 'test') {
          testNames.add(local);
        } else if (imported === 'describe') {
          describeNames.add(local);
        } else if (HOOK_METHOD_NAMES.has(imported)) {
          hookNames.add(local);
        }
      }
      continue;
    }

    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          ts.isCallExpression(decl.initializer) &&
          ts.isPropertyAccessExpression(decl.initializer.expression) &&
          decl.initializer.expression.name.text === 'extend' &&
          ts.isIdentifier(decl.initializer.expression.expression) &&
          testNames.has(decl.initializer.expression.expression.text)
        ) {
          testNames.add(decl.name.text);
        }
      }
    }
  }

  return { testNames, describeNames, hookNames };
}

function isDescribeTarget(
  expression: ts.Expression,
  runners: RunnerIdentifiers,
): boolean {
  if (ts.isIdentifier(expression)) {
    return runners.describeNames.has(expression.text);
  }
  return (
    ts.isPropertyAccessExpression(expression) &&
    expression.name.text === 'describe' &&
    ts.isIdentifier(expression.expression) &&
    runners.testNames.has(expression.expression.text)
  );
}

function getRunnerCallKind(
  expression: ts.Expression,
  runners: RunnerIdentifiers,
): RunnerCallKind | undefined {
  if (ts.isIdentifier(expression)) {
    if (runners.describeNames.has(expression.text)) {
      return 'describe';
    }
    if (runners.testNames.has(expression.text)) {
      return 'test';
    }
    if (runners.hookNames.has(expression.text)) {
      return 'hook';
    }
    return undefined;
  }

  if (ts.isPropertyAccessExpression(expression)) {
    const propName = expression.name.text;
    if (
      DESCRIBE_MODIFIERS.has(propName) &&
      isDescribeTarget(expression.expression, runners)
    ) {
      return 'describe';
    }
    if (
      ts.isIdentifier(expression.expression) &&
      runners.testNames.has(expression.expression.text)
    ) {
      if (propName === 'describe') {
        return 'describe';
      }
      if (propName === 'setup') {
        return 'setup';
      }
      if (TEST_MODIFIERS.has(propName)) {
        return 'test';
      }
      if (HOOK_METHOD_NAMES.has(propName)) {
        return 'hook';
      }
    }
    return undefined;
  }

  if (
    ts.isCallExpression(expression) &&
    ts.isPropertyAccessExpression(expression.expression) &&
    TEST_CURRIED_MODIFIERS.has(expression.expression.name.text) &&
    ts.isIdentifier(expression.expression.expression) &&
    runners.testNames.has(expression.expression.expression.text)
  ) {
    return 'test';
  }

  return undefined;
}

function isTestStepCall(
  call: ts.CallExpression,
  runners: RunnerIdentifiers,
): boolean {
  return (
    ts.isPropertyAccessExpression(call.expression) &&
    call.expression.name.text === 'step' &&
    ts.isIdentifier(call.expression.expression) &&
    runners.testNames.has(call.expression.expression.text)
  );
}

function findObjectProperty(
  options: ts.Expression | undefined,
  propertyName: string,
): ts.PropertyAssignment | undefined {
  if (!options || !ts.isObjectLiteralExpression(options)) {
    return undefined;
  }
  for (const property of options.properties) {
    if (
      ts.isPropertyAssignment(property) &&
      ts.isIdentifier(property.name) &&
      property.name.text === propertyName
    ) {
      return property;
    }
  }
  return undefined;
}

function hasAgentTag(options: ts.Expression | undefined): boolean {
  const tagsProperty = findObjectProperty(options, 'tags');
  if (!tagsProperty || !ts.isArrayLiteralExpression(tagsProperty.initializer)) {
    return false;
  }
  return tagsProperty.initializer.elements.some(
    (element) => ts.isStringLiteral(element) && element.text === 'agent',
  );
}

function acquiresAgentFixture(
  callback: ts.ArrowFunction | ts.FunctionExpression,
): boolean {
  const fixtureParam = callback.parameters[callback.parameters.length - 1];
  if (!fixtureParam || !ts.isObjectBindingPattern(fixtureParam.name)) {
    return false;
  }
  return fixtureParam.name.elements.some((element) => {
    const bound = element.propertyName ?? element.name;
    return ts.isIdentifier(bound) && bound.text === 'agent';
  });
}

function isNamedReceiver(expression: ts.Expression, name: string): boolean {
  if (ts.isIdentifier(expression)) {
    return expression.text === name;
  }
  return (
    ts.isPropertyAccessExpression(expression) && expression.name.text === name
  );
}

function isNonUiReceiver(expression: ts.Expression): boolean {
  if (
    ts.isArrayLiteralExpression(expression) ||
    ts.isNewExpression(expression)
  ) {
    return true;
  }
  if (ts.isIdentifier(expression) && expression.text === 'console') {
    return true;
  }
  return (
    ts.isCallExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === 'Array'
  );
}

function isAssertionCall(call: ts.CallExpression): boolean {
  if (ts.isIdentifier(call.expression)) {
    return call.expression.text === 'expect';
  }
  if (!ts.isPropertyAccessExpression(call.expression)) {
    return false;
  }
  const propName = call.expression.name.text;
  if (
    ts.isIdentifier(call.expression.expression) &&
    call.expression.expression.text === 'expect'
  ) {
    return EXPECT_PROPERTY_ASSERTIONS.has(propName);
  }
  return (
    propName === 'assert' &&
    isNamedReceiver(call.expression.expression, 'agent')
  );
}

function isUiOrAgentActionCall(call: ts.CallExpression): boolean {
  if (!ts.isPropertyAccessExpression(call.expression)) {
    return false;
  }
  const receiver = call.expression.expression;
  const methodName = call.expression.name.text;

  if (APP_ACTION_METHODS.has(methodName) && isNamedReceiver(receiver, 'app')) {
    return true;
  }
  if (
    BROWSER_ACTION_METHODS.has(methodName) &&
    isNamedReceiver(receiver, 'browser')
  ) {
    return true;
  }
  if (
    AGENT_ACTION_METHODS.has(methodName) &&
    isNamedReceiver(receiver, 'agent')
  ) {
    return true;
  }
  return LOCATOR_ACTION_METHODS.has(methodName) && !isNonUiReceiver(receiver);
}

function mergePending(
  first: readonly ts.Node[],
  second: readonly ts.Node[],
): ts.Node[] {
  return [...new Set([...first, ...second])];
}

function checkMidTestExpects(
  sourceFile: ts.SourceFile,
  file: string,
  body: ts.ConciseBody,
  runners: RunnerIdentifiers,
  issues: E2eIdiomIssue[],
): void {
  if (!ts.isBlock(body)) {
    return;
  }

  const reported = new Set<ts.Node>();

  const flushPending = (pending: ts.Node[]): void => {
    for (const assertionNode of pending) {
      if (!reported.has(assertionNode)) {
        reported.add(assertionNode);
        issues.push({
          rule: 'mid-test-expect',
          file,
          line: lineOf(sourceFile, assertionNode),
          message:
            'Wait for intermediate state with locator.waitFor() or browser.waitForURL() instead of calling expect() or agent.assert() before later actions.',
        });
      }
    }
    pending.length = 0;
  };

  const scanExpression = (node: ts.Node, pending: ts.Node[]): void => {
    if (
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionDeclaration(node)
    ) {
      return;
    }

    if (ts.isCallExpression(node)) {
      if (isTestStepCall(node, runners)) {
        const stepCallback = node.arguments[1];
        if (
          stepCallback &&
          (ts.isArrowFunction(stepCallback) ||
            ts.isFunctionExpression(stepCallback))
        ) {
          if (ts.isBlock(stepCallback.body)) {
            const next = scanBlock(stepCallback.body.statements, pending);
            pending.length = 0;
            pending.push(...next);
          } else {
            scanExpression(stepCallback.body, pending);
          }
        }
        return;
      }

      scanExpression(node.expression, pending);
      for (const arg of node.arguments) {
        scanExpression(arg, pending);
      }

      if (isAssertionCall(node)) {
        pending.push(node);
      } else if (isUiOrAgentActionCall(node)) {
        flushPending(pending);
      }
      return;
    }

    ts.forEachChild(node, (child) => scanExpression(child, pending));
  };

  const scanStatement = (
    statement: ts.Statement,
    incoming: readonly ts.Node[],
  ): ts.Node[] => {
    if (ts.isBlock(statement)) {
      return scanBlock(statement.statements, incoming);
    }

    if (ts.isTryStatement(statement)) {
      const afterTry = scanBlock(statement.tryBlock.statements, incoming);
      if (!statement.catchClause) {
        return afterTry;
      }
      const afterCatch = scanBlock(
        statement.catchClause.block.statements,
        mergePending(incoming, afterTry),
      );
      return mergePending(afterTry, afterCatch);
    }

    if (ts.isIfStatement(statement)) {
      const afterThen = scanStatement(statement.thenStatement, incoming);
      if (!statement.elseStatement) {
        return afterThen;
      }
      const afterElse = scanStatement(statement.elseStatement, incoming);
      return mergePending(afterThen, afterElse);
    }

    if (
      ts.isForStatement(statement) ||
      ts.isForOfStatement(statement) ||
      ts.isForInStatement(statement) ||
      ts.isWhileStatement(statement) ||
      ts.isDoStatement(statement)
    ) {
      const afterFirst = scanStatement(statement.statement, incoming);
      const loopPending = mergePending(incoming, afterFirst);
      scanStatement(statement.statement, loopPending);
      return loopPending;
    }

    const pending = [...incoming];
    scanExpression(statement, pending);
    return pending;
  };

  const scanBlock = (
    statements: readonly ts.Statement[],
    incoming: readonly ts.Node[],
  ): ts.Node[] => {
    let pending = [...incoming];
    for (const statement of statements) {
      pending = scanStatement(statement, pending);
    }
    return pending;
  };

  scanBlock(body.statements, []);
}

function isTypeOnlyNode(node: ts.Node): boolean {
  return (
    ts.isTypeNode(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isTypeParameterDeclaration(node)
  );
}

function usesWebOnlyFixtures(sourceFile: ts.SourceFile): boolean {
  let found = false;

  const visit = (node: ts.Node, localBrowserShadowed: boolean): void => {
    if (ts.isImportDeclaration(node) || isTypeOnlyNode(node)) {
      return;
    }

    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'baseUrl' &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'app'
    ) {
      found = true;
      return;
    }

    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      let shadowed = localBrowserShadowed;
      for (const statement of node.statements) {
        if (ts.isVariableStatement(statement)) {
          for (const decl of statement.declarationList.declarations) {
            if (decl.initializer) {
              visit(decl.initializer, shadowed);
            }
            if (ts.isIdentifier(decl.name) && decl.name.text === 'browser') {
              shadowed = true;
            }
          }
          continue;
        }
        visit(statement, shadowed);
      }
      return;
    }

    if (
      !localBrowserShadowed &&
      ts.isIdentifier(node) &&
      node.text === 'browser' &&
      !(
        ts.isPropertyAccessExpression(node.parent) && node.parent.name === node
      ) &&
      !(ts.isPropertyAssignment(node.parent) && node.parent.name === node)
    ) {
      found = true;
      return;
    }

    ts.forEachChild(node, (child) => visit(child, localBrowserShadowed));
  };

  visit(sourceFile, false);
  return found;
}

function checkWebTestImports(
  sourceFile: ts.SourceFile,
  file: string,
  issues: E2eIdiomIssue[],
): void {
  const webTestImports: ts.ImportDeclaration[] = [];

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) {
      continue;
    }
    if (
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== '@e2e-dev/web'
    ) {
      continue;
    }
    const clause = statement.importClause;
    if (
      !clause ||
      clause.phaseModifier === ts.SyntaxKind.TypeKeyword ||
      !clause.namedBindings ||
      !ts.isNamedImports(clause.namedBindings)
    ) {
      continue;
    }
    const importsRunner = clause.namedBindings.elements.some((specifier) => {
      if (specifier.isTypeOnly) {
        return false;
      }
      const importedName = (specifier.propertyName ?? specifier.name).text;
      return WEB_RUNNER_IMPORT_NAMES.has(importedName);
    });
    if (importsRunner) {
      webTestImports.push(statement);
    }
  }

  if (usesWebOnlyFixtures(sourceFile)) {
    return;
  }

  for (const decl of webTestImports) {
    issues.push({
      rule: 'unused-web-test-import',
      file,
      line: lineOf(sourceFile, decl),
      message:
        "Import test/describe/hooks from 'e2e' when the file does not use @e2e-dev/web fixtures (browser or WebApp.baseUrl).",
    });
  }
}

export function checkE2eIdioms(file: string, code: string): E2eIdiomIssue[] {
  const sourceFile = ts.createSourceFile(
    file,
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const runners = collectRunnerIdentifiers(sourceFile);
  const issues: E2eIdiomIssue[] = [];

  checkWebTestImports(sourceFile, file, issues);

  const visit = (node: ts.Node, inAgentDescribe: boolean): void => {
    if (ts.isCallExpression(node)) {
      const kind = getRunnerCallKind(node.expression, runners);
      if (kind !== undefined) {
        if (kind === 'hook') {
          const hookCallback = node.arguments[0];
          if (
            hookCallback &&
            (ts.isArrowFunction(hookCallback) ||
              ts.isFunctionExpression(hookCallback))
          ) {
            checkMidTestExpects(
              sourceFile,
              file,
              hookCallback.body,
              runners,
              issues,
            );
          }
          return;
        }

        const hasOptions = node.arguments.length === 3;
        const optionsArg = hasOptions ? node.arguments[1] : undefined;
        const callbackArg = hasOptions ? node.arguments[2] : node.arguments[1];

        const requiresProp = findObjectProperty(optionsArg, 'requires');
        if (requiresProp) {
          issues.push({
            rule: 'deprecated-requires-option',
            file,
            line: lineOf(sourceFile, requiresProp),
            message: "Replace deprecated 'requires' option with 'platforms'.",
          });
        }

        if (
          callbackArg &&
          (ts.isArrowFunction(callbackArg) ||
            ts.isFunctionExpression(callbackArg))
        ) {
          if (kind === 'describe') {
            visit(callbackArg.body, inAgentDescribe || hasAgentTag(optionsArg));
            return;
          }
          if (kind === 'test') {
            if (
              acquiresAgentFixture(callbackArg) &&
              !inAgentDescribe &&
              !hasAgentTag(optionsArg)
            ) {
              issues.push({
                rule: 'missing-agent-tag',
                file,
                line: lineOf(sourceFile, node),
                message:
                  "Tests that use the agent fixture must include 'agent' in tags.",
              });
            }
            checkMidTestExpects(
              sourceFile,
              file,
              callbackArg.body,
              runners,
              issues,
            );
            return;
          }
          // test.setup は session.save() 前の確認と複数ペルソナのループ（authentication.mdx）が公式仕様のため mid-test-expect を除外する。
          return;
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, inAgentDescribe));
  };

  visit(sourceFile, false);
  return issues;
}
