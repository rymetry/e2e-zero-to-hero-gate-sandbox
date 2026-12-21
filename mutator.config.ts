import { defineConfig } from '@mizchi/mutator';

export default defineConfig({
  include: [
    'src/lib/**/*.ts',
    'scripts/lib/**/*.mjs',
    'scripts/actions-list.mjs',
    'scripts/deploy-production.mjs',
    'scripts/dependabot-auto-merge.mjs',
    'scripts/dependabot-fetch.mjs',
    'scripts/deployment-history.mjs',
    'scripts/release-github.mjs',
  ],
  exclude: ['src/lib/chapters.ts', '**/*.test.ts'],
});
