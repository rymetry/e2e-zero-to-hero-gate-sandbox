// 第 05 章「自分でやってみる」の解答例: スマホ幅で動かす別の config を as const satisfies E2EConfig で書く。自分で書いてから見ること。
import { web } from '@e2e-dev/web';
import type { E2EConfig } from 'e2e';

const PUBLIC_APP_URL = 'https://testing-sandbox.rymetry.workers.dev/';

export default {
  tests: ['tests/**/*.e2e.ts'],
  targets: [
    {
      name: 'phone',
      engine: web({ viewport: { width: 390, height: 844 } }),
      app: { url: process.env.APP_URL ?? PUBLIC_APP_URL },
    },
  ],
} as const satisfies E2EConfig;
