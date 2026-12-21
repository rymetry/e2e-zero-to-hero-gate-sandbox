// 第 16 章「一緒にやってみる」「自分でやってみる」の単体自動化スクリプト（Node.js 22 系の 22.22.3 以上 / 24.8 以上共通）。
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isE2EError, launch, SessionState } from '@e2e-dev/core';
import { web } from '@e2e-dev/web/engine';

const appUrl = process.env.APP_URL ?? 'https://testing-sandbox.rymetry.workers.dev/';
const key = randomBytes(32);
const tempDir = await mkdtemp(path.join(os.tmpdir(), 'e2e-core-state-'));
const stateFile = path.join(tempDir, 'alice.session');

try {
  // 1. サインインし、セッション状態を 32 バイト鍵で暗号化して保存する
  const firstHost = await launch(web(), {
    app: { url: appUrl },
    // 公開アカウントの固定パスワード。実務では process.env から読む
    secrets: { ALICE_PASSWORD: 'password123' },
  });
  try {
    const session = await firstHost.newSession();
    await session.app.open('/login');
    await session.screen.getByLabel('Username').fill('alice');
    await session.screen.getByLabel('Password').fill(firstHost.secret('ALICE_PASSWORD'));
    await session.screen.getByRole('button', 'Sign in').tap();
    await session.screen.getByText('Signed in as alice').waitFor();

    const state = await session.saveState();
    const encrypted = await state.export({ key });
    await writeFile(stateFile, encrypted);
    console.log(`saved encrypted state (${encrypted.byteLength} bytes, ${state.engine}/${state.platform})`);
  } finally {
    await firstHost.close();
  }

  // 2. 誤った鍵での復号は SESSION_INVALID になることを isE2EError で確かめる
  const savedBytes = await readFile(stateFile);
  let invalidKeyCode: string | undefined;
  try {
    await SessionState.import(savedBytes, { key: randomBytes(32) });
  } catch (error) {
    if (isE2EError(error)) {
      invalidKeyCode = error.code;
    } else {
      throw error;
    }
  }
  assert.equal(invalidKeyCode, 'SESSION_INVALID');
  console.log(`wrong key rejected with ${invalidKeyCode}`);

  // 3. 正しい鍵で復元し、同じアプリ・エンジン・プラットフォームの別ホストで引き継ぐ
  const restored = await SessionState.import(savedBytes, { key });
  const secondHost = await launch(web(), { app: { url: appUrl } });
  try {
    const session = await secondHost.newSession({ state: restored });
    await session.app.open('/settings/billing');
    await session.screen.getByText('Signed in as alice').waitFor();
    const planText = (await session.screen.getByRole('status').textContent())?.trim();
    assert.equal(planText, 'Current plan: Free');
    console.log(`restored billing status: ${planText}`);

    // 待機上限を短くして、存在しない要素への操作で LOCATOR_NOT_FOUND を判定する
    session.setDefaultTimeout(1_500);
    let missingCode: string | undefined;
    try {
      await session.screen.getByRole('button', 'Cancel subscription').tap();
    } catch (error) {
      if (isE2EError(error) && error.code === 'LOCATOR_NOT_FOUND') {
        missingCode = error.code;
      } else {
        throw error;
      }
    }
    assert.equal(missingCode, 'LOCATOR_NOT_FOUND');
    console.log(`missing button handled with ${missingCode}`);
  } finally {
    await secondHost.close();
  }
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
