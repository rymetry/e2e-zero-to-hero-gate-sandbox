// 第 09 章「自分でやってみる」の解答例。自分で書いてから見ること。
import { describe, test } from '@e2e-dev/web';
import type { App, Screen } from 'e2e';
import { credentials, expect } from 'e2e';

async function signInAsAlice(app: App, screen: Screen): Promise<void> {
  const alice = credentials.user('alice');
  await app.open('/login');
  await screen.getByLabel('Username').fill(alice.username);
  await screen.getByLabel('Password').fill(alice.password);
  await screen.getByRole('button', 'Sign in').tap();
  await screen.getByText('Signed in as alice').waitFor();
}

// 保存セッション（session: 'alice'）は使わず、各テストの中でサインインする。
// 保存セッションは同じ sid を共有するので、サインアウトがサーバー側のログインごと切れて、
// 並列に走る billing のテストが /login に飛ばされるため。
describe('signed-in session without shared sid', () => {
  test('adds a todo while signed in', async ({ app, screen }) => {
    const title = 'Before signing out';
    await signInAsAlice(app, screen);

    await screen.getByLabel('New todo').fill(title);
    await screen.getByRole('button', 'Add').tap();

    await expect(screen.getByText('Signed in as alice')).toBeVisible();
    await expect(screen.getByRole('list', 'Todos').getByRole('checkbox', title)).toBeVisible();
    await expect(screen.getByRole('status')).toHaveText('1 remaining');
  });

  test('signs out and redirects protected pages to login', async ({ app, browser, screen }) => {
    const signInLink = screen.getByRole('link', 'Sign in');
    await signInAsAlice(app, screen);

    await screen.getByRole('button', 'Sign out').tap();
    await signInLink.waitFor();
    await app.open('/settings/billing');

    await expect(browser).toHaveURL('/login');
    await expect(signInLink).toBeVisible();
  });
});
