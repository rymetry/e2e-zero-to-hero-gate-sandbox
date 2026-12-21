// 第 07 章「自分でやってみる」の解答例。テスト名や title を変えて走らせ、cache の mode を見比べる。
import { describe, expect, test } from 'e2e';

// 1. このまま 2 回走らせる → 2 回目は self-finalized
// 2. テスト名を 'adds a todo (renamed)' に変える → missed no-entry（鍵にテスト名が入っている）
// 3. 名前を戻し、title を 'Milk' に変える → missed no-entry（鍵に params が入っている）
describe('replay cache key', {
  tags: ['agent'],
  agentContext: 'After Add, the input clears first and the new todo appears in the Todos list a moment later. Observe the screen again before deciding it did not appear.',
}, () => {
  test('adds a todo', async ({ app, agent, screen }) => {
    // params と expect の両方がこの値を使うので、手順 3 ではここだけを変える
    const title = 'Buy milk';
    await app.open('/todos');
    const result = await agent.act('add a todo named {title}', { params: { title } });
    console.log('cache:', result.cache?.mode, result.cache?.reason ?? '');

    await expect(screen.getByRole('checkbox', title)).toBeVisible();
  });
});
