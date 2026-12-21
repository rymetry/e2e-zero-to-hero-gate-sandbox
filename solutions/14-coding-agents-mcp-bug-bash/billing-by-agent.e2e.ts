// 第 14 章「自分でやってみる」の解答例。エージェントが書いたテストをレビューして直した後の形の一例。
// レビューで直した点: ログインを session に、act の前は確認ではなく開始状態を待つ、act の後に expect、agent タグ、「無いこと」は expect で。
// プランを変えるテストなので、ほかのテストと sid を共有しない別名のセッション 'alice-billing' を使う。
// このセッションを保存する setup は第 09 章「3. セッションを使う」の方法 2 のものを使う。
// 再試行は同じ sid から始まるので、1 回目がプランを上げた後に失敗すると、2 回目は Free を待つところで落ちる。
import { describe, expect, test } from 'e2e';

describe('billing', { session: 'alice-billing', tags: ['agent'] }, () => {
  test('upgrades to the Pro plan', async ({ app, agent, screen }) => {
    const status = screen.getByRole('status');

    await app.open('/settings/billing');
    await status.filter({ hasText: /^Current plan: Free$/ }).waitFor();

    await agent.act('upgrade the workspace to the Pro plan');

    await expect(status).toContainText('Pro');
    await expect(screen.getByRole('button', 'Upgrade to Pro')).toBeHidden();
  });
});
