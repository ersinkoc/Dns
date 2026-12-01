import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    extensions: ['.ts', '.js'],
  },
  test: {
    globals: true,
    environment: 'node',
    // The browser test removes the global Buffer, which the default (forks)
    // pool needs for its IPC; worker threads use structured clone instead.
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          include: ['tests/**/*.test.ts'],
          exclude: ['tests/unit/browser.test.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'browser-build',
          include: ['tests/unit/browser.test.ts'],
          pool: 'threads',
          // Only that one file runs in threads: one worker is enough
          maxWorkers: 1,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['src/**/*.ts'],
      exclude: [
        'node_modules/',
        'tests/',
        'website/',
        'examples/',
        'dist/',
        'scripts/',
        '.claude/',
        '*.config.*',
        'src/plugins/index.ts',
      ],
      thresholds: {
        lines: 100,
        functions: 100,
        branches: 100,
        statements: 100,
      },
    },
  },
});
