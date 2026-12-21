import { describe, expect, it } from 'vitest';
import { checkE2eIdioms } from './e2e-idiom-checks';

const MSG_WEB_IMPORT =
  "Import test/describe/hooks from 'e2e' when the file does not use @e2e-dev/web fixtures (browser or WebApp.baseUrl).";
const MSG_AGENT_TAG =
  "Tests that use the agent fixture must include 'agent' in tags.";
const MSG_REQUIRES = "Replace deprecated 'requires' option with 'platforms'.";
const MSG_MID_EXPECT =
  'Wait for intermediate state with locator.waitFor() or browser.waitForURL() instead of calling expect() or agent.assert() before later actions.';

describe('checkE2eIdioms', () => {
  describe('unused-web-test-import', () => {
    it('flags test, describe, and hook imports from @e2e-dev/web when neither browser nor app.baseUrl is used', () => {
      const code = [
        "import { test } from '@e2e-dev/web';",
        "import { describe } from '@e2e-dev/web';",
        "import { beforeEach, afterEach, beforeAll, afterAll } from '@e2e-dev/web';",
        "import { expect } from 'e2e';",
        "import { browser } from './unrelated';",
        '',
        'interface Fake { browser: string }',
        'type Alias = { browser: number };',
        'function generic<browser>(x: browser): browser { return x; }',
        'let uninit;',
        "const config = { target: { browser: 'chromium' }, baseUrl: 'http://localhost' };",
        'void config.target.browser; void config.baseUrl; void generic; void uninit;',
        '',
        "describe('todos', () => {",
        "  test('shadows browser locally', async ({ app, screen }) => {",
        "    const browser = 'local';",
        '    void browser;',
        '    const typed: Fake = { browser };',
        '    const aliased: Alias = { browser: 1 };',
        '    void typed; void aliased;',
        "    await app.open('/todos');",
        "    await expect(screen.getByRole('heading', 'Todos')).toBeVisible();",
        '  });',
        '});',
      ].join('\n');

      expect(checkE2eIdioms('todos.e2e.ts', code)).toEqual([
        {
          rule: 'unused-web-test-import',
          file: 'todos.e2e.ts',
          line: 1,
          message: MSG_WEB_IMPORT,
        },
        {
          rule: 'unused-web-test-import',
          file: 'todos.e2e.ts',
          line: 2,
          message: MSG_WEB_IMPORT,
        },
        {
          rule: 'unused-web-test-import',
          file: 'todos.e2e.ts',
          line: 3,
          message: MSG_WEB_IMPORT,
        },
      ]);
    });

    it('flags aliased and mixed runner imports from @e2e-dev/web when browser is shadowed at top level', () => {
      const code = [
        "import { test as base, web } from '@e2e-dev/web';",
        "const browser = 'top-level-local';",
        'void web; void browser;',
        'export const customTest = base.extend({});',
      ].join('\n');

      expect(checkE2eIdioms('fixtures.ts', code)).toEqual([
        {
          rule: 'unused-web-test-import',
          file: 'fixtures.ts',
          line: 1,
          message: MSG_WEB_IMPORT,
        },
      ]);
    });

    it('allows @e2e-dev/web imports when browser or app.baseUrl is referenced, and ignores non-runner or type-only imports', () => {
      const withBrowserAccess = [
        "import { test } from '@e2e-dev/web';",
        "test('reads url', async () => { await browser.url(); });",
      ].join('\n');

      const withBrowserPropValue = [
        "import { test } from '@e2e-dev/web';",
        'const wrapper = { page: browser };',
        'void wrapper;',
      ].join('\n');

      const withAppBaseUrl = [
        "import { test } from '@e2e-dev/web';",
        "test('uses strict WebApp.baseUrl', async ({ app }) => {",
        '  const base: string = app.baseUrl;',
        '  void base;',
        '});',
      ].join('\n');

      const withInitializerBeforeShadow = [
        "import { test } from '@e2e-dev/web';",
        'const ref = browser;',
        "const browser = 'later';",
        'void ref; void browser;',
      ].join('\n');

      const nonRunnerImports = [
        "import '@e2e-dev/web';",
        "import webDefault from '@e2e-dev/web';",
        "import * as webNs from '@e2e-dev/web';",
        "import type { test as TestType } from '@e2e-dev/web';",
        "import { type test as InlineType, web } from '@e2e-dev/web';",
        "import { test } from 'e2e';",
        'void webDefault; void webNs; void web;',
        "test('runs', async ({ app }) => { await app.open('/'); });",
      ].join('\n');

      expect(checkE2eIdioms('nav.e2e.ts', withBrowserAccess)).toEqual([]);
      expect(checkE2eIdioms('wrap.e2e.ts', withBrowserPropValue)).toEqual([]);
      expect(checkE2eIdioms('base-url.e2e.ts', withAppBaseUrl)).toEqual([]);
      expect(
        checkE2eIdioms('before-shadow.e2e.ts', withInitializerBeforeShadow),
      ).toEqual([]);
      expect(checkE2eIdioms('config.ts', nonRunnerImports)).toEqual([]);
    });
  });

  describe('missing-agent-tag', () => {
    it('flags tests (including modifiers, curried helpers, and custom extended test) acquiring agent without an agent tag', () => {
      const code = [
        "import { describe as suite, test as base } from 'e2e';",
        'const custom = base.extend({});',
        '',
        "suite('tagged suite', { tags: ['agent'] }, () => {",
        "  custom('inherits tag from aliased suite', async ({ agent }) => {",
        "    await agent.act('add a todo');",
        '  });',
        '});',
        '',
        "suite('untagged', () => {",
        "  custom('inside untagged suite', async ({ app, agent }) => {",
        "    await app.open('/todos');",
        "    await agent.act('add a todo');",
        '  });',
        '});',
        '',
        "base.only('focused without tag', async ({ agent }) => {",
        "  await agent.act('add a todo');",
        '});',
        '',
        "base.skip('skipped without tag', async ({ agent }) => {",
        "  await agent.act('add a todo');",
        '});',
        '',
        "custom.each(['a', 'b'])('row %s', async (row, { agent }) => {",
        '  void row;',
        "  await agent.act('add a todo');",
        '});',
        '',
        "base.for(['a'])('for %s', { tags: ['smoke'] }, async (row, { agent: ai }) => {",
        '  void row;',
        "  await ai.act('add a todo');",
        '});',
        '',
        "base.skipIf(false)('skipIf without tag', { tags: 'agent' }, async function ({ agent }) {",
        "  await agent.act('add a todo');",
        '});',
        '',
        "base.runIf(true)('runIf without tag', async ({ agent }) => {",
        "  await agent.act('add a todo');",
        '});',
        '',
        "base.fixme('fixme without tag', async ({ agent }) => {",
        "  await agent.act('add a todo');",
        '});',
        '',
        "base.fail('fail without tag', async ({ agent }) => {",
        "  await agent.act('add a todo');",
        '});',
      ].join('\n');

      expect(checkE2eIdioms('agent.e2e.ts', code)).toEqual([
        {
          rule: 'missing-agent-tag',
          file: 'agent.e2e.ts',
          line: 11,
          message: MSG_AGENT_TAG,
        },
        {
          rule: 'missing-agent-tag',
          file: 'agent.e2e.ts',
          line: 17,
          message: MSG_AGENT_TAG,
        },
        {
          rule: 'missing-agent-tag',
          file: 'agent.e2e.ts',
          line: 21,
          message: MSG_AGENT_TAG,
        },
        {
          rule: 'missing-agent-tag',
          file: 'agent.e2e.ts',
          line: 25,
          message: MSG_AGENT_TAG,
        },
        {
          rule: 'missing-agent-tag',
          file: 'agent.e2e.ts',
          line: 30,
          message: MSG_AGENT_TAG,
        },
        {
          rule: 'missing-agent-tag',
          file: 'agent.e2e.ts',
          line: 35,
          message: MSG_AGENT_TAG,
        },
        {
          rule: 'missing-agent-tag',
          file: 'agent.e2e.ts',
          line: 39,
          message: MSG_AGENT_TAG,
        },
        {
          rule: 'missing-agent-tag',
          file: 'agent.e2e.ts',
          line: 43,
          message: MSG_AGENT_TAG,
        },
        {
          rule: 'missing-agent-tag',
          file: 'agent.e2e.ts',
          line: 47,
          message: MSG_AGENT_TAG,
        },
      ]);
    });

    it('recognizes default runner identifiers even in snippets without imports', () => {
      const code = [
        "describe('tagged group', { tags: ['agent'] }, () => {",
        "  test('inherits tag without imports', async ({ agent }) => {",
        "    await agent.act('do work');",
        '  });',
        '});',
        "test('untagged without imports', async ({ agent }) => {",
        "  await agent.act('do work');",
        '});',
        'beforeEach(async ({ screen }) => {',
        "  await expect(screen.getByRole('status')).toBeVisible();",
        "  await screen.getByRole('button', 'Add').tap();",
        '});',
        'afterEach(async ({ screen }) => {',
        "  await expect(screen.getByRole('status')).toBeVisible();",
        "  await screen.getByRole('button', 'Reset').tap();",
        '});',
      ].join('\n');

      expect(checkE2eIdioms('snippet.e2e.ts', code)).toEqual([
        {
          rule: 'missing-agent-tag',
          file: 'snippet.e2e.ts',
          line: 6,
          message: MSG_AGENT_TAG,
        },
        {
          rule: 'mid-test-expect',
          file: 'snippet.e2e.ts',
          line: 10,
          message: MSG_MID_EXPECT,
        },
        {
          rule: 'mid-test-expect',
          file: 'snippet.e2e.ts',
          line: 14,
          message: MSG_MID_EXPECT,
        },
      ]);
    });

    it('accepts agent tags on test, describe, describe.only, test.describe.fail, and ignores non-agent tests', () => {
      const code = [
        "import { describe, test } from 'e2e';",
        '',
        "test('direct tag', { tags: ['smoke', 'agent'] }, async ({ agent }) => {",
        "  await agent.act('do work');",
        '});',
        '',
        "describe.only('focused group', { tags: ['agent'] }, () => {",
        "  test('inherits from describe.only', async ({ agent }) => {",
        "    await agent.act('do work');",
        '  });',
        '});',
        '',
        "test.describe.fail('failing group', { tags: ['agent'] }, () => {",
        "  describe('nested', () => {",
        "    test('inherits nested', async ({ agent }) => {",
        "      await agent.act('do work');",
        '    });',
        '  });',
        '});',
        '',
        "test('no agent', async ({ app, screen }) => {",
        "  await app.open('/');",
        '  void screen;',
        '});',
        "test('non-destructured', async (fixtures) => { void fixtures; });",
        "test('no params', async () => {});",
        "test('non-fn callback', runShared);",
        "test('too few args');",
      ].join('\n');

      expect(checkE2eIdioms('ok-agent.e2e.ts', code)).toEqual([]);
    });

    it('does not treat unrelated helper.describe as a tagged describe block', () => {
      const code = [
        "import { test } from 'e2e';",
        "helper.describe('fake', { tags: ['agent'] }, () => {",
        "  test('still missing tag', async ({ agent }) => {",
        "    await agent.act('do work');",
        '  });',
        '});',
      ].join('\n');

      expect(checkE2eIdioms('helper-describe.e2e.ts', code)).toEqual([
        {
          rule: 'missing-agent-tag',
          file: 'helper-describe.e2e.ts',
          line: 3,
          message: MSG_AGENT_TAG,
        },
      ]);
    });
  });

  describe('deprecated-requires-option', () => {
    it('flags requires on describe, test, and test.setup while ignoring non-runner calls and type-only aliases', () => {
      const code = [
        "import { describe, test, helper } from 'e2e';",
        "import type { test as TypeOnlyTest } from 'e2e';",
        "import { type test as InlineTypeTest } from 'e2e';",
        'const notExtended = test.helper();',
        '',
        "describe('suite', { requires: ['web'] }, () => {",
        "  test('case', { requires: ['web'] }, async ({ app }) => {",
        "    await app.open('/');",
        '  });',
        '});',
        '',
        "test.setup('auth', { requires: ['web'] }, async ({ app }) => {",
        "  await app.open('/login');",
        '});',
        '',
        "TypeOnlyTest('ignored', { requires: ['web'] }, () => {});",
        "InlineTypeTest('ignored', { requires: ['web'] }, () => {});",
        "notExtended('ignored', { requires: ['web'] }, () => {});",
        "other('ok', { requires: ['web'] }, () => {});",
        "other.setup('ok', { requires: ['web'] }, () => {});",
        "test.other('ok', { requires: ['web'] }, () => {});",
        "test.other.only('ok', { requires: ['web'] }, () => {});",
        "other.describe('ok', { requires: ['web'] }, () => {});",
        "other.each(['a'])('ok', { requires: ['web'] }, () => {});",
        "test.other(['a'])('ok', { requires: ['web'] }, () => {});",
        "getRunner().setup('ok', { requires: ['web'] }, () => {});",
        "getRunner().each(['a'])('ok', { requires: ['web'] }, () => {});",
        "other.run('ok', { requires: ['web'] }, () => {});",
        "getRunner()('ok', { requires: ['web'] }, () => {});",
        "test('two args object', { requires: ['web'] });",
        "test('with var opts', sharedOpts, async () => {});",
        "test('with shorthand', { platforms, ...rest }, async () => {});",
        "test('with platforms', { platforms: ['web'] }, async () => {});",
        'helper(async ({ screen }) => {',
        "  await expect(screen.getByRole('status')).toBeVisible();",
        "  await screen.getByRole('button', 'Add').tap();",
        '});',
        'test.customHook(async ({ screen }) => {',
        "  await expect(screen.getByRole('status')).toBeVisible();",
        "  await screen.getByRole('button', 'Add').tap();",
        '});',
      ].join('\n');

      expect(checkE2eIdioms('requires.e2e.ts', code)).toEqual([
        {
          rule: 'deprecated-requires-option',
          file: 'requires.e2e.ts',
          line: 6,
          message: MSG_REQUIRES,
        },
        {
          rule: 'deprecated-requires-option',
          file: 'requires.e2e.ts',
          line: 7,
          message: MSG_REQUIRES,
        },
        {
          rule: 'deprecated-requires-option',
          file: 'requires.e2e.ts',
          line: 12,
          message: MSG_REQUIRES,
        },
      ]);
    });
  });

  describe('mid-test-expect', () => {
    it('flags expect, expect.poll, expect.soft, and agent.assert before UI, app, browser, and agent actions across steps, try/catch, Promise.all, and hooks', () => {
      const code = [
        "import { beforeEach as setupHook, afterEach, test } from '@e2e-dev/web';",
        "import { expect } from 'e2e';",
        '',
        'setupHook(async ({ app, screen }) => {',
        "  await app.open('/todos');",
        "  await expect(screen.getByRole('status')).toBeVisible();",
        "  await screen.getByRole('button', 'Add').tap();",
        '});',
        '',
        'test.afterEach(async function ({ app, screen }) {',
        "  await expect(screen.getByRole('status')).toBeVisible();",
        '  await app.clearState();',
        '});',
        '',
        'afterEach(runCleanup);',
        '',
        "test('steps and try/catch', { tags: ['agent'] }, async ({ app, browser, screen, agent }) => {",
        "  await app.open('/todos');",
        '  await expect.poll(async () => 1).toBe(1);',
        "  await expect.soft(screen.getByRole('status')).toBeVisible();",
        "  await agent.assert('todos are visible');",
        "  await test.step('block step', async () => {",
        "    await expect(screen.getByRole('list', 'Todos')).toBeVisible();",
        "    await screen.getByLabel('New todo').fill('Milk');",
        '  });',
        "  await test.step('fn expr step', async function () {",
        "    await expect(screen.getByRole('status')).toBeVisible();",
        '  });',
        '  await browser.back();',
        '  await Promise.all([',
        "    expect(screen.getByRole('status')).toBeVisible(),",
        "    getInput().fill('Next'),",
        '  ]);',
        '  try {',
        "    await expect(screen.getByRole('status')).toBeVisible();",
        '  } catch {',
        "    await expect(screen.getByRole('alert')).toBeVisible();",
        "    await peer.app.open('/retry');",
        '  } finally {',
        '    await host.close();',
        '  }',
        '  if (cond) {',
        "    await expect(screen.getByRole('status')).toBeVisible();",
        '  }',
        "  await browser.goto('/done');",
        "  await expect(screen.getByRole('status')).toHaveText('1 remaining');",
        '});',
        '',
        "test('concise test.step action flushes preceding expect', async ({ screen }) => {",
        "  await expect(screen.getByRole('status')).toBeVisible();",
        "  await test.step('concise', () => screen.getByRole('button', 'Add').tap());",
        '});',
        '',
        "test('direct agent.act flushes preceding expect', { tags: ['agent'] }, async ({ screen, agent }) => {",
        "  await expect(screen.getByRole('status')).toBeVisible();",
        "  await agent.act('add a todo');",
        '});',
        '',
        "test('peer.agent.act flushes preceding expect', async ({ screen }) => {",
        "  await expect(screen.getByRole('status')).toBeVisible();",
        "  await peer.agent.act('add a todo');",
        '});',
        '',
        "test('call-returned locator action flushes preceding expect', async ({ screen }) => {",
        "  await expect(screen.getByRole('status')).toBeVisible();",
        "  await getInput().fill('Next');",
        '});',
      ].join('\n');

      expect(checkE2eIdioms('mid-expect.e2e.ts', code)).toEqual([
        {
          rule: 'mid-test-expect',
          file: 'mid-expect.e2e.ts',
          line: 6,
          message: MSG_MID_EXPECT,
        },
        {
          rule: 'mid-test-expect',
          file: 'mid-expect.e2e.ts',
          line: 11,
          message: MSG_MID_EXPECT,
        },
        {
          rule: 'mid-test-expect',
          file: 'mid-expect.e2e.ts',
          line: 19,
          message: MSG_MID_EXPECT,
        },
        {
          rule: 'mid-test-expect',
          file: 'mid-expect.e2e.ts',
          line: 20,
          message: MSG_MID_EXPECT,
        },
        {
          rule: 'mid-test-expect',
          file: 'mid-expect.e2e.ts',
          line: 21,
          message: MSG_MID_EXPECT,
        },
        {
          rule: 'mid-test-expect',
          file: 'mid-expect.e2e.ts',
          line: 23,
          message: MSG_MID_EXPECT,
        },
        {
          rule: 'mid-test-expect',
          file: 'mid-expect.e2e.ts',
          line: 27,
          message: MSG_MID_EXPECT,
        },
        {
          rule: 'mid-test-expect',
          file: 'mid-expect.e2e.ts',
          line: 31,
          message: MSG_MID_EXPECT,
        },
        {
          rule: 'mid-test-expect',
          file: 'mid-expect.e2e.ts',
          line: 35,
          message: MSG_MID_EXPECT,
        },
        {
          rule: 'mid-test-expect',
          file: 'mid-expect.e2e.ts',
          line: 37,
          message: MSG_MID_EXPECT,
        },
        {
          rule: 'mid-test-expect',
          file: 'mid-expect.e2e.ts',
          line: 43,
          message: MSG_MID_EXPECT,
        },
        {
          rule: 'mid-test-expect',
          file: 'mid-expect.e2e.ts',
          line: 50,
          message: MSG_MID_EXPECT,
        },
        {
          rule: 'mid-test-expect',
          file: 'mid-expect.e2e.ts',
          line: 55,
          message: MSG_MID_EXPECT,
        },
        {
          rule: 'mid-test-expect',
          file: 'mid-expect.e2e.ts',
          line: 60,
          message: MSG_MID_EXPECT,
        },
        {
          rule: 'mid-test-expect',
          file: 'mid-expect.e2e.ts',
          line: 65,
          message: MSG_MID_EXPECT,
        },
      ]);
    });

    it('flags loop-body expects that run before the next iteration action across all loop statements', () => {
      const loopBodies = [
        [
          'for (const title of titles) {',
          '  await input.fill(title);',
          "  await expect(screen.getByRole('status')).toBeVisible();",
          '}',
        ],
        [
          'for (let i = 0; i < 2; i++) {',
          '  await app.back();',
          "  await expect(screen.getByRole('status')).toBeVisible();",
          '}',
        ],
        [
          'for (const k in obj) {',
          '  void k;',
          '  await browser.forward();',
          "  await expect(screen.getByRole('status')).toBeVisible();",
          '}',
        ],
        [
          'while (cond) {',
          '  await browser.reload();',
          "  await expect(screen.getByRole('status')).toBeVisible();",
          '}',
        ],
        [
          'do {',
          '  await app.restart();',
          "  await expect(screen.getByRole('status')).toBeVisible();",
          '} while (cond);',
        ],
      ];

      expect(loopBodies.length).toBeGreaterThan(0);

      for (const bodyLines of loopBodies) {
        const expectLine =
          3 + bodyLines.findIndex((line) => line.includes('expect('));
        const code = [
          "import { test } from '@e2e-dev/web';",
          "import { expect } from 'e2e';",
          "test('loop', async ({ app, browser, screen }) => {",
          ...bodyLines.map((line) => `  ${line}`),
          '});',
        ].join('\n');

        expect(checkE2eIdioms('loop.e2e.ts', code)).toEqual([
          {
            rule: 'mid-test-expect',
            file: 'loop.e2e.ts',
            line: expectLine + 1,
            message: MSG_MID_EXPECT,
          },
        ]);
      }
    });

    it('detects mid-test expect before else-branch actions without colliding across mutually exclusive branches (including standalone blocks)', () => {
      const code = [
        "import { expect, test } from 'e2e';",
        '',
        "test('mutually exclusive branches inside standalone block are independent', async ({ screen }) => {",
        '  {',
        '    if (cond) {',
        "      await expect(screen.getByRole('status')).toBeVisible();",
        '    } else {',
        "      await screen.getByRole('button', 'Add').tap();",
        '    }',
        '  }',
        '});',
        '',
        "test('expect before if collides with action inside else', async ({ screen }) => {",
        "  await expect(screen.getByRole('status')).toBeVisible();",
        '  if (cond) {',
        '    void cond;',
        '  } else {',
        "    await screen.getByRole('button', 'Add').tap();",
        '  }',
        '});',
      ].join('\n');

      expect(checkE2eIdioms('branches.e2e.ts', code)).toEqual([
        {
          rule: 'mid-test-expect',
          file: 'branches.e2e.ts',
          line: 14,
          message: MSG_MID_EXPECT,
        },
      ]);
    });

    it('allows asymmetric matchers, non-UI fill/clear after expects, trailing expects, test.setup, finally cleanup, and nested functions', () => {
      const code = [
        "import { expect, test } from 'e2e';",
        '',
        "test.setup('sign in', { sessions: ['alice'] }, async ({ app, screen, session }) => {",
        "  await app.open('/login');",
        "  await expect(screen.getByText('Signed in as alice')).toBeVisible();",
        "  await session.save('alice');",
        "  await app.open('/logout');",
        '});',
        '',
        "test('clean AAA', { tags: ['agent'] }, async ({ app, screen, agent }) => {",
        '  const expectedShape = { id: expect.any(Number), meta: expect.objectContaining({ ok: true }) };',
        '  getFn()();',
        '  void expectedShape;',
        "  await app.open('/todos');",
        "  await screen.getByRole('status').waitFor();",
        "  await agent.waitFor('todos ready');",
        '  try {',
        "    await test.step('submit', async () => {",
        "      await screen.getByRole('button', 'Add').tap();",
        '    });',
        "    await expect(screen.getByRole('status')).toBeVisible();",
        "    await expect(screen.getByRole('status')).toHaveText('1 remaining');",
        "    const padded = new Array(3).fill('x');",
        '    const inline = [1, 2].fill(0);',
        "    const created = Array(2).fill('y');",
        '    console.clear();',
        '    void padded; void inline; void created;',
        '    await app.screenshot();',
        "    await other.open('/ignored');",
        "    await peer.other.open('/ignored');",
        "    await getTarget().open('/ignored');",
        "    await other.act('ignored');",
        "    await other.assert('ignored');",
        "    await other.goto('/ignored');",
        "    await other.step('ignored', () => screen.getByRole('button', 'Add').tap());",
        "    await test.helper('ignored', async () => {",
        "      await expect(screen.getByRole('status')).toBeVisible();",
        "      await screen.getByRole('button', 'Add').tap();",
        '    });',
        '    const arrow = async () => { await screen.getByRole("button", "Add").tap(); };',
        '    const fnExpr = async function () { await screen.getByRole("button", "Add").tap(); };',
        '    async function fnDecl() { await screen.getByRole("button", "Add").tap(); }',
        '    void arrow; void fnExpr; void fnDecl;',
        '  } finally {',
        "    await app.open('/cleanup');",
        '  }',
        '});',
        '',
        "test('concise arrow', ({ app }) => app.open('/todos'));",
        "test('action inside expect argument runs before expect', async ({ screen }) => {",
        "  expect(await screen.getByRole('button', 'Add').tap()).toBeUndefined();",
        '});',
        "test('non-fn test.step ignored', async ({ screen }) => {",
        "  await expect(screen.getByRole('status')).toBeVisible();",
        "  await test.step('ref', sharedStepFn);",
        '});',
      ].join('\n');

      expect(checkE2eIdioms('clean.e2e.ts', code)).toEqual([]);
    });
  });
});
