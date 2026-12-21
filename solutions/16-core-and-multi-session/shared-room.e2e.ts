// 第 16 章「一緒にやってみる」「自分でやってみる」の 2 セッション協調テスト。
import { launch } from '@e2e-dev/core';
import { web } from '@e2e-dev/web/engine';
import type { App, Screen } from 'e2e';
import { describe, expect, test } from 'e2e';

async function openAndJoinRoom(app: App, screen: Screen, displayName: string) {
  await app.open('/practice/collab');
  const setup = screen.getByRole('region', 'Room setup');
  await setup.getByRole('button', 'Generate room').tap();
  const roomId = await setup.getByRole('textbox', 'Room ID').inputValue();
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(roomId)) {
    throw new Error(`Unexpected Room ID: ${roomId}`);
  }

  await setup.getByRole('textbox', 'Display name').fill(displayName);
  await setup.getByRole('button', 'Join room').tap();
  const approval = screen.getByRole('region', 'Approval handoff');
  const chat = screen.getByRole('region', 'Room chat');
  await approval.getByRole('status', 'Approval status').filter({ hasText: /^No request yet$/ }).waitFor();

  return { roomId, setup, approval, chat };
}

describe('shared room across two sessions', () => {
  test('syncs chat messages between two independent sessions', async ({ app, screen }) => {
    const { roomId, chat: aliceChat } = await openAndJoinRoom(app, screen, 'Alice');

    // Node.js 22 系の 22.22.3 以上と 24.8 以上の両方でそのまま動くよう try / finally で後始末する
    const host = await launch(web(), { app: { url: app.baseUrl } });
    try {
      const peer = await host.newSession();
      await peer.app.open(`/practice/collab?room=${encodeURIComponent(roomId)}`);

      const peerSetup = peer.screen.getByRole('region', 'Room setup');
      await peerSetup.getByRole('textbox', 'Display name').fill('Bob');
      await peerSetup.getByRole('button', 'Join room').tap();
      const peerChat = peer.screen.getByRole('region', 'Room chat');
      const peerMessages = peerChat.getByRole('list', 'Messages').getByRole('listitem');
      await peer.screen
        .getByRole('region', 'Approval handoff')
        .getByRole('status', 'Approval status')
        .filter({ hasText: /^No request yet$/ })
        .waitFor();

      await aliceChat.getByRole('textbox', 'Message').fill('Hello from Alice');
      await aliceChat.getByRole('button', 'Send message').tap();
      await peerMessages.filter({ hasText: 'Alice: Hello from Alice' }).waitFor();

      await peerChat.getByRole('textbox', 'Message').fill('Ready to review');
      await peerChat.getByRole('button', 'Send message').tap();

      const expectedMessages = ['Alice: Hello from Alice', 'Bob: Ready to review'];
      await expect(aliceChat.getByRole('list', 'Messages').getByRole('listitem')).toHaveText(expectedMessages);
      await expect(peerMessages).toHaveText(expectedMessages);
    } finally {
      await host.close();
    }
  });

  test('rejects self-approval even when the display name changes', async ({ app, screen }) => {
    const { setup, approval } = await openAndJoinRoom(app, screen, 'Alice');
    const approvalStatus = approval.getByRole('status', 'Approval status');

    await approval.getByRole('button', 'Request approval').tap();
    await approvalStatus.filter({ hasText: /^Pending approval from Alice$/ }).waitFor();

    // 同じセッション内で表示名を変えて承認を押しても、サーバー側の sid 判定で拒否される
    await setup.getByRole('textbox', 'Display name').fill('Bob');
    await approval.getByRole('button', 'Approve request').tap();

    await expect(screen.getByRole('alert')).toHaveText('Approver must be a different session');
    await expect(approvalStatus).toHaveText('Pending approval from Alice');
  });

  test('completes approval from a second independent session', async ({ app, screen }) => {
    const { roomId, approval: aliceApproval } = await openAndJoinRoom(app, screen, 'Alice');
    const aliceStatus = aliceApproval.getByRole('status', 'Approval status');

    await aliceApproval.getByRole('button', 'Request approval').tap();
    await aliceStatus.filter({ hasText: /^Pending approval from Alice$/ }).waitFor();

    const host = await launch(web(), { app: { url: app.baseUrl } });
    try {
      const peer = await host.newSession();
      await peer.app.open(`/practice/collab?room=${encodeURIComponent(roomId)}`);

      const peerSetup = peer.screen.getByRole('region', 'Room setup');
      await peerSetup.getByRole('textbox', 'Display name').fill('Bob');
      await peerSetup.getByRole('button', 'Join room').tap();

      const peerApproval = peer.screen.getByRole('region', 'Approval handoff');
      const peerStatus = peerApproval.getByRole('status', 'Approval status');
      await peerStatus.filter({ hasText: /^Pending approval from Alice$/ }).waitFor();

      await peerApproval.getByRole('button', 'Approve request').tap();

      await expect(peerStatus).toHaveText('Approved by Bob');
      await expect(aliceStatus).toHaveText('Approved by Bob');
    } finally {
      await host.close();
    }
  });
});
