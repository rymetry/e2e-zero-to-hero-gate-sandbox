// 第 16 章「自分でやってみる」の単体自動化スクリプト（Node.js 22 系の 22.22.3 以上 / 24.8 以上共通）。
import assert from 'node:assert/strict';
import { isE2EError, launch, type SessionState } from '@e2e-dev/core';
import { web } from '@e2e-dev/web/engine';

const appUrl = process.env.APP_URL ?? 'https://testing-sandbox.rymetry.workers.dev/';
const altPathUrl = new URL('/settings', appUrl).href;
const sharedIdentity = 'testing-sandbox';
const otherIdentity = 'other-app';

const sourceHost = await launch(web(), {
  app: { url: appUrl, identity: sharedIdentity },
  secrets: { ALICE_PASSWORD: 'password123' },
});
let state: SessionState;
try {
  const session = await sourceHost.newSession();
  await session.app.open('/login');
  await session.screen.getByLabel('Username').fill('alice');
  await session.screen.getByLabel('Password').fill(sourceHost.secret('ALICE_PASSWORD'));
  await session.screen.getByRole('button', 'Sign in').tap();
  await session.screen.getByText('Signed in as alice').waitFor();

  state = await session.saveState();
  console.log(`captured state (${state.engine}/${state.platform}, identity=${sharedIdentity})`);
} finally {
  await sourceHost.close();
}

const mismatchHost = await launch(web(), {
  app: { url: appUrl, identity: otherIdentity },
});
try {
  let mismatchCode: string | undefined;
  try {
    await mismatchHost.newSession({ state });
  } catch (error) {
    if (isE2EError(error)) {
      mismatchCode = error.code;
    } else {
      throw error;
    }
  }
  assert.equal(mismatchCode, 'SESSION_MISMATCH');
  console.log(`different identity rejected with ${mismatchCode}`);
} finally {
  await mismatchHost.close();
}

const targetHost = await launch(web(), {
  app: { url: altPathUrl, identity: sharedIdentity },
});
try {
  const controller = new AbortController();
  const session = await targetHost.newSession({ state, signal: controller.signal });
  await session.app.open('/settings/billing');
  await session.screen.getByText('Signed in as alice').waitFor();
  const planText = (await session.screen.getByRole('status').textContent())?.trim();
  assert.equal(planText, 'Current plan: Free');
  console.log(`restored across paths with ${sharedIdentity}: ${planText}`);

  let cancelCode: string | undefined;
  const timer = setTimeout(() => controller.abort(), 150);
  try {
    await session.screen.getByRole('button', 'Cancel subscription').waitFor();
  } catch (error) {
    if (isE2EError(error)) {
      cancelCode = error.code;
    } else {
      throw error;
    }
  } finally {
    clearTimeout(timer);
  }
  assert.equal(cancelCode, 'CANCELLED');
  console.log(`aborted wait handled with ${cancelCode}`);
} finally {
  await targetHost.close();
}
