import { defineConfig } from '@mizchi/mutator';

export default defineConfig({
  include: [
    'src/lib/**/*.ts',
    'scripts/lib/**/*.mjs',
    'scripts/deploy-production.mjs',
    'scripts/dependabot-auto-merge.mjs',
  ],
  exclude: ['src/lib/chapters.ts', '**/*.test.ts'],
});
