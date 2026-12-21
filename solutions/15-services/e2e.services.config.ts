// 第 15 章「一緒にやってみる」の専用の設定。
import { web } from '@e2e-dev/web';
import { defineConfig } from 'e2e';
import { email } from './services/email';

export default defineConfig({
  tests: ['tests-services/*.e2e.ts'],
  trace: 'on',
  services: { email },
  targets: [
    {
      engine: web(),
      app: {
        url: 'http://127.0.0.1:0',
        command: {
          executable: 'npm',
          args: ['run', 'preview', '--', '--host', '127.0.0.1', '--port', '{port}'],
          cwd: process.env.APP_DIR ?? '../testing-sandbox',
          log: '.e2e/logs/services-app.log',
          env: ({ services }) => ({
            EMAIL_API_URL: services.email.url,
            DISABLE_WORKER_INSPECTOR: '1',
          }),
        },
      },
    },
  ],
});
