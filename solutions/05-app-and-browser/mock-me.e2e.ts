// 第 05 章「自分でやってみる」の解答例。自分で書いてから見ること。
import { describe, test } from '@e2e-dev/web';
import { expect } from 'e2e';

describe('mocked /api/me', () => {
  test('signs the header in without logging in', async ({ app, browser, screen }) => {
    await browser.route('**/api/me', async (route) => {
      await route.fulfill({ json: { username: 'alice' } });
    });
    await app.open('/');

    await expect(screen.getByText('Signed in as alice')).toBeVisible();
    await expect(screen.getByRole('button', 'Sign out')).toBeVisible();
    await expect(screen.getByRole('link', 'Sign in')).toHaveCount(0);
  });
});
