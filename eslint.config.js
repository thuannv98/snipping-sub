// Must load before typescript-eslint: see that file for why.
import './scripts/eslint-ts-classic.mjs';
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '.evidences/',
      '.claude/',
      'node_modules/',
      '.output/',
      '.wxt/',
      'public/',
      'fixtures/',
      'docs/',
      'test-results/',
      'playwright-report/',
      'spike-tests/',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.browser } },
    rules: {
      // Chrome API and OCR library calls are not fully typed yet, so `any` is still needed in places.
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', destructuredArrayIgnorePattern: '^_' },
      ],
    },
  },
  {
    // Pre-existing regex; A-01 does not touch lib/llm.ts.
    files: ['lib/llm.ts'],
    rules: { 'no-useless-escape': 'off' },
  },
  {
    files: ['*.config.{js,ts}', 'scripts/**', 'tests/**'],
    languageOptions: { globals: { ...globals.node } },
  },
  prettier,
);
