// 第 15 章「自分でやってみる」の解答例。自分で書いてから見ること。
import { expect } from 'e2e';
import { test } from './fixtures';

test.describe('single-use verification code', () => {
  test('rejects a code submitted for a different inbox', async ({ app, screen, services }) => {
    const inbox = await services.email.createInbox();
    const other = await services.email.createInbox();
    const email = screen.getByRole('form', 'Send code').getByRole('textbox', 'Email');

    await app.open('/practice/email');
    await email.fill(inbox.address);
    await screen.getByRole('button', 'Send verification code').tap();
    const { code } = await services.email.waitForEmail(inbox.address);

    await email.fill(other.address);
    await screen.getByRole('textbox', 'Verification code').fill(code);
    await screen.getByRole('button', 'Verify code').tap();

    await expect(screen.getByRole('alert')).toHaveText('Invalid verification code');
    expect(await services.email.received(inbox.address)).toHaveLength(1);
    expect(await services.email.received(other.address)).toHaveLength(0);
  });

  test('verifies a code for the matching inbox', async ({ app, screen, services }) => {
    const inbox = await services.email.createInbox();
    const email = screen.getByRole('form', 'Send code').getByRole('textbox', 'Email');

    await app.open('/practice/email');
    await email.fill(inbox.address);
    await screen.getByRole('button', 'Send verification code').tap();
    const { code } = await services.email.waitForEmail(inbox.address);

    await screen.getByRole('textbox', 'Verification code').fill(code);
    await screen.getByRole('button', 'Verify code').tap();

    await expect(screen.getByRole('status')).toHaveText(`Verified ${inbox.address}`);
    expect(await services.email.received(inbox.address)).toHaveLength(1);
  });

  test('rejects reusing a code after it has been verified', async ({ app, screen, services }) => {
    const inbox = await services.email.createInbox();
    const email = screen.getByRole('form', 'Send code').getByRole('textbox', 'Email');
    const codeInput = screen.getByRole('textbox', 'Verification code');
    const verify = screen.getByRole('button', 'Verify code');
    const status = screen.getByRole('status');

    await app.open('/practice/email');
    await email.fill(inbox.address);
    await screen.getByRole('button', 'Send verification code').tap();
    const { code } = await services.email.waitForEmail(inbox.address);
    await codeInput.fill(code);
    await verify.tap();
    await status.filter({ hasText: `Verified ${inbox.address}` }).waitFor();

    await codeInput.fill(code);
    await verify.tap();

    await expect(screen.getByRole('alert')).toHaveText('Invalid verification code');
    expect(await services.email.received(inbox.address)).toHaveLength(1);
  });
});
