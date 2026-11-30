import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    extensions: ['.ts', '.js'],
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // The browser test removes the global Buffer, which the default (forks)
    // pool needs for its IPC; worker threads use structured clone instead.
    poolMatchGlobs: [['**/tests/unit/browser.test.ts', 'threads']],
    // Only that one file runs in threads: one worker is enough
    poolOptions: { threads: { singleThread: true } },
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
