// 第 16 章「一緒にやってみる」の await using による自動後始末の例（Node.js 24.8 以上 / Bun 向け）。
import { launch } from '@e2e-dev/core';
import { web } from '@e2e-dev/web/engine';

const appUrl = process.env.APP_URL ?? 'https://testing-sandbox.rymetry.workers.dev/';

await using host = await launch(web(), { app: { url: appUrl } });

for (const pagePath of ['/todos', '/practice/collab']) {
  // ブロックを抜けるたびにセッションが自動で閉じるため、次の newSession() と競合しない
  await using session = await host.newSession();
  await session.app.open(pagePath);
  const heading = (await session.screen.getByRole('heading', { level: 1 }).textContent())?.trim();
  console.log(`${pagePath} -> ${heading}`);
}
