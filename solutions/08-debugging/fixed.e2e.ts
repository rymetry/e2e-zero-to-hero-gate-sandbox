// 第 08 章「一緒にやってみる」の修正版テスト（fixed.e2e.ts）。
import { describe, test } from '@e2e-dev/web';
import { expect } from 'e2e';

describe('debugging fixes', () => {
  test('1. fixed: use the name on screen', async ({ app, screen }) => {
    await app.open('/todos');
    await screen.getByLabel('New todo').fill('Buy milk');
    await screen.getByRole('button', 'Add').tap();

    await expect(screen.getByRole('status')).toHaveText('1 remaining');
  });

  test('2. fixed: assert on the right node', async ({ app, screen }) => {
    await app.open('/slow');

    await expect(screen.getByRole('heading', 'Loaded')).toBeVisible();
    await expect(screen.getByRole('status')).toBeHidden();
  });

  test('3. fixed: wait instead of reading', async ({ app, screen }) => {
    await app.open('/todos');
    await screen.getByLabel('New todo').fill('Buy milk');
    await screen.getByRole('button', 'Add').tap();

    await expect(screen.getByRole('status')).toHaveText('1 remaining');
  });

  test('4. fixed: the app error is the finding, the test stays', async ({ app, browser, screen }) => {
    // 本物のアプリが落ちていたらテストは失敗すべき。ここでは「落ちていない」ことを確かめる形にする。
    await app.open('/todos');
    await screen.getByLabel('New todo').fill('Buy milk');
    // 同じ URL の GET（一覧の読み込み）と区別するため method で絞り、Promise.all で tap より先に待ち始める。
    const [created] = await Promise.all([
      browser.waitForResponse({ method: 'POST', url: '**/api/todos' }),
      screen.getByRole('button', 'Add').tap(),
    ]);

    expect(created.status).toBeLessThan(400);
    await expect(screen.getByRole('status')).toHaveText('1 remaining');
  });

  test('6. fixed: give the test the time the app needs', async ({ app, screen }) => {
    // 期待は正しいので、timeout の上書きを外してテスト全体の制限時間を既定の 120 秒に戻す。
    // 見出しを待つ上限は、expect の既定の 5 秒が決める。
    await app.open('/slow');

    await expect(screen.getByRole('heading', 'Loaded')).toBeVisible();
  });
});
