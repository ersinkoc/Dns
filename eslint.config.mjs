import { oxogConfig } from './eslint.base.mjs';

export default [
  ...oxogConfig(),
  {
    // eslint.base.mjs turns type-checked linting off for plain JS files, but its
    // `languageOptions: { globals }` replaces the parserOptions of
    // tseslint.configs.disableTypeChecked, so JS files outside the tsconfig
    // projects (tests/package/*.mjs) fail to parse. Restore them here.
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: { parserOptions: { project: false, program: null, projectService: false } },
  },
  {
    // CommonJS smoke tests (tests/package/*.cjs) load the package with require()
    files: ['**/*.cjs'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    // The fake DNS/DoH servers answer from async Node event handlers ('data',
    // 'message', 'end'); a failure there surfaces as an unhandled rejection,
    // which vitest reports as a test error.
    files: ['tests/helpers/**'],
    rules: { '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { arguments: false } }] },
  },
];
