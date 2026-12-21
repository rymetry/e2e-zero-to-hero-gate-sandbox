// 第 06 章「自分でやってみる」の解答例。自分で書いてから見ること。
import { describe, expect, test } from 'e2e';

// 保存セッション（session: 'alice'）は使わず、このテストの中でサインインする。
// プランはサーバー側に sid ごとに保存されるので、同じ保存セッションを使う別のテストと
// プランを共有してしまう（第 09 章「3. セッションを使う」）。
describe('billing upgrade', { tags: ['agent'] }, () => {
  test('the agent upgrades the plan', async ({ app, agent, screen }) => {
    const status = screen.getByRole('status');

    // 練習用アプリの公開アカウントなので直書きしている。第 09 章の後は credentials.user('alice') を使う
    await app.open('/login');
    await screen.getByLabel('Username').fill('alice');
    await screen.getByLabel('Password').fill('password123');
    await screen.getByRole('button', 'Sign in').tap();
    // 途中の準備待ちは expect ではなく waitFor() を使う。待たないと次の app.open と競合する
    await screen.getByText('Signed in as alice').waitFor();

    await app.open('/settings/billing');
    await status.filter({ hasText: /^Current plan: Free$/ }).waitFor();

    // 確認ダイアログを通るのは「途中の手順」。結果は「Pro になる」の 1 つなので 1 ゴール。
    await agent.act('upgrade the workspace to the Pro plan');

    await expect(status).toContainText('Pro');
    // 同じ表示について、ロケータでの検証とモデルによる判定を比べる。
    await agent.assert('the current plan shown on the page is Pro');
    // 「無いこと」は expect で確かめる。agent.assert でも通ることはあるが、判断材料が足りず
    // ASSERTION_INCONCLUSIVE になる場合があり、結果が揺れやすい
    await expect(screen.getByRole('button', 'Upgrade to Pro')).toBeHidden();
  });
});
