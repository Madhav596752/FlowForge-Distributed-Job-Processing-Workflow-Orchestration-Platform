import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: { '@flowforge/shared': fileURLToPath(new URL('./shared/src/index.js', import.meta.url)) },
  },
  test: {
    setupFiles: ['./test/setup-env.js'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'json-summary'],
      reportsDirectory: './coverage',
      include: [
        'shared/src/**/*.js',
        'api/src/**/*.js',
        'worker/src/**/*.js',
        'scheduler/src/**/*.js',
        'reaper/src/**/*.js',
      ],
      exclude: ['**/test/**', '**/*.test.js'],
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['*/test/**/*.test.js'],
          exclude: ['**/*.int.test.js', '**/*.chaos.test.js', '**/node_modules/**'],
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          // Real Postgres + Redis (docker compose). Run files sequentially so Redis keyspaces don't collide.
          include: ['*/test/**/*.int.test.js'],
          exclude: ['**/node_modules/**'],
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
      {
        extends: true,
        test: {
          name: 'chaos',
          // Real OS child processes + SIGKILL + real Postgres/Redis recovery assertions.
          include: ['*/test/**/*.chaos.test.js'],
          exclude: ['**/node_modules/**'],
          fileParallelism: false,
          testTimeout: 45_000,
          hookTimeout: 45_000,
        },
      },
    ],
  },
});
