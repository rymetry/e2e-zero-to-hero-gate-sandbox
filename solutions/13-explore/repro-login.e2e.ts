// 第 13 章「自分でやってみる」の解答例。サインインフォームの探索で出やすい finding の再現テスト。
// finding はモデル次第で変わるので、自分の finding で書くこと。
import { describe, test } from '@e2e-dev/web';
import { expect } from 'e2e';

describe('sign-in form validation', () => {
  test('an empty sign-in form is rejected with a message', async ({ app, browser, screen }) => {
    await app.open('/login');
    await screen.getByRole('button', 'Sign in').tap();

    await expect(screen.getByRole('alert')).toHaveText('Invalid username or password');
    await expect(browser).toHaveURL('/login');
  });

  test('a wrong password shows an error, keeps the username and focuses the password field', async ({
    app,
    browser,
    screen,
  }) => {
    const username = screen.getByLabel('Username');
    const password = screen.getByLabel('Password');

    await app.open('/login');
    await username.fill('alice');
    await password.fill('wrong');
    await screen.getByRole('button', 'Sign in').tap();

    await expect(screen.getByRole('alert')).toBeVisible();
    await expect(browser).toHaveURL('/login');
    await expect(username).toHaveValue('alice');
    await expect(password).toBeFocused();
  });
});
