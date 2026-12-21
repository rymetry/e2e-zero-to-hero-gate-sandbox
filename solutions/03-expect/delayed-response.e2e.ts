// 第 03 章「自分でやってみる」の解答例。自分で書いてから見ること。
import { expect, test } from 'e2e';

test('the delayed request reports its response', async ({ app, screen }) => {
  await app.open('/practice/network');
  const delayed = screen.getByRole('region', 'Delayed response');
  await delayed.getByRole('spinbutton', 'Delay (ms)').fill('1500');
  await delayed.getByRole('button', 'Send delayed request').tap();

  // 待機中の表示が消えたことではなく、その後に出る成功の表示で完了を確かめる
  await expect(delayed.getByRole('status', 'Delay status')).toHaveText('Responded after 1500ms');
  // 成功を確かめた後なので、.not が最初の読み取りで通っても見逃しにならない
  await expect(delayed.getByRole('alert')).not.toBeVisible();
});
