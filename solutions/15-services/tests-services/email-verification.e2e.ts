// 第 15 章「一緒にやってみる」のテスト。
import { expect } from 'e2e';
import { test } from './fixtures';

test.describe('email verification', () => {
  test('verifies the code the backend sent to a unique inbox', async ({ app, screen, services }) => {
    const inbox = await services.email.createInbox();
    const sendForm = screen.getByRole('form', 'Send code');
    const verifyForm = screen.getByRole('form', 'Verify code');
    const status = screen.getByRole('status');

    await app.open('/practice/email');
    await sendForm.getByRole('textbox', 'Email').fill(inbox.address);
    await sendForm.getByRole('button', 'Send verification code').tap();
    await status.filter({ hasText: `Verification code sent to ${inbox.address}` }).waitFor();

    const delivered = await services.email.waitForEmail(inbox.address);
    await verifyForm.getByRole('textbox', 'Verification code').fill(delivered.code);
    await verifyForm.getByRole('button', 'Verify code').tap();

    expect(delivered.subject).toBe('Your verification code');
    expect(delivered.code).toMatch(/^\d{6}$/);
    await expect(status).toHaveText(`Verified ${inbox.address}`);
  });
});
