// 第 05 章「自分でやってみる」の解答例: Add が送る POST /api/todos を、waitForRequest にパターンを渡して確かめる。自分で書いてから見ること。
import { describe, test } from '@e2e-dev/web';
import { expect } from 'e2e';

describe('todo creation request', () => {
  test('Add sends the title in a POST request', async ({ app, browser, screen }) => {
    await app.open('/todos');
    await screen.getByLabel('New todo').fill('Sent by Add');
    const [request] = await Promise.all([
      browser.waitForRequest({ method: 'POST', url: '**/api/todos' }),
      screen.getByRole('button', 'Add').tap(),
    ]);

    expect(JSON.parse(request.postData ?? '{}')).toEqual({ title: 'Sent by Add' });
  });
});
