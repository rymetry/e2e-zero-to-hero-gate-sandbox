// 第 01 章「自分でやってみる」の解答例。自分で書いてから見ること。
import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('todos page opens', async ({ app, browser, screen }) => {
  await app.open('/todos');

  await expect(browser).toHaveURL('/todos');
  await expect(screen.getByRole('heading', 'Todos', { level: 1 })).toBeVisible();
});
