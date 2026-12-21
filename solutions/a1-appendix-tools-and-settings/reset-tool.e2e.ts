// 付録 A「自分でやってみる」の解答例: reset_session ツール（e2e.config.ts）で、agent にセッションを初期化させる。
import { describe, test } from '@e2e-dev/web';
import { expect } from 'e2e';

describe('reset_session tool', { tags: ['agent'], agent: 'tooled' }, () => {
  test('the agent resets the session through a project tool', async ({ app, screen, browser, agent }) => {
    const status = screen.getByRole('status');

    await app.open('/todos');
    await screen.getByLabel('New todo').fill('Leftover');
    await screen.getByRole('button', 'Add').tap();
    await status.filter({ hasText: /^1 remaining$/ }).waitFor();
    const sid = (await browser.cookies('/api/todos')).find((cookie) => cookie.name === 'sid')?.value;
    if (!sid) throw new Error('sid cookie is missing');

    // params はモデルへのプロンプトに入る。sid は練習アプリの値なので渡している。実務ではセッションを特定する値をモデルに渡さない。
    await agent.act(
      'Using the reset_session tool, reset the session {sid}. Then confirm with the list_todos tool that it has no todos. Do not touch the page.',
      { params: { sid } },
    );

    await app.open('/todos');

    await expect(screen.getByRole('list', 'Todos').getByRole('listitem')).toHaveCount(0);
    await expect(status).toHaveText('0 remaining');
  });
});
