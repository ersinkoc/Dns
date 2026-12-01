// Managed by oxog-standard: edit it there and run `oxog-sync`.
// A repo's eslint.config.mjs is:
//
//   import { oxogConfig } from './eslint.base.mjs';
//   export default oxogConfig({ browser: true });   // plus repo-only entries after it
//
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/**
 * Shared ESLint flat config for @oxog packages: ESLint recommended plus
 * typescript-eslint recommended-type-checked, with relaxed type-safety rules in
 * tests (mocks and fixtures are untyped by nature).
 *
 * @param {object} [options]
 * @param {string[]} [options.project] tsconfig files that cover every linted TS file
 * @param {boolean} [options.browser] add browser globals (DOM packages)
 * @param {string[]} [options.ignores] extra ignore globs
 * @returns {import('typescript-eslint').ConfigArray}
 */
export function oxogConfig({ project = ['./tsconfig.json', './tsconfig.test.json'], browser = false, ignores = [] } = {}) {
  return tseslint.config(
    {
      ignores: ['dist/**', 'coverage/**', 'website/**', 'website-*/**', 'node_modules/**', 'examples/**', ...ignores],
    },
    js.configs.recommended,
    ...tseslint.configs.recommendedTypeChecked,
    {
      languageOptions: {
        parserOptions: { project, tsconfigRootDir: process.cwd() },
        globals: { ...globals.node, ...globals.es2022, ...(browser ? globals.browser : {}) },
      },
      linterOptions: { reportUnusedDisableDirectives: 'error' },
      rules: {
        '@typescript-eslint/no-unused-vars': [
          'error',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
        ],
        '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
        eqeqeq: ['error', 'smart'],
        'prefer-const': 'error',
        'no-var': 'error',
      },
    },
    {
      // Plain JS files (configs, scripts) are not type-checked
      files: ['**/*.{js,mjs,cjs}'],
      ...tseslint.configs.disableTypeChecked,
      languageOptions: { globals: { ...globals.node } },
    },
    {
      files: ['tests/**', '**/*.test.*', '**/*.spec.*'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'off',
        '@typescript-eslint/no-unsafe-assignment': 'off',
        '@typescript-eslint/no-unsafe-member-access': 'off',
        '@typescript-eslint/no-unsafe-call': 'off',
        '@typescript-eslint/no-unsafe-argument': 'off',
        '@typescript-eslint/no-unsafe-return': 'off',
        '@typescript-eslint/unbound-method': 'off',
        '@typescript-eslint/require-await': 'off',
        '@typescript-eslint/no-empty-function': 'off',
      },
    },
  );
}
