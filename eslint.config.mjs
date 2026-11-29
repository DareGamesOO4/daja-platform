import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/coverage/**', 'node_modules/**'] },
  js.configs.recommended,
  {
    files: ['scripts/*.cjs', 'scripts/*.mjs', 'firebase/**/*.js', 'eslint.config.mjs'],
    languageOptions: { globals: globals.node }
  },
  {
    files: ['scripts/local-image-studio/panel.js'],
    languageOptions: { globals: globals.browser }
  },
  {
    files: ['infra/edge-gateway/worker.mjs'],
    languageOptions: { globals: globals.serviceworker }
  },
  {
    files: ['**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.eslint.json'],
        tsconfigRootDir: import.meta.dirname
      },
      globals: globals.node
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', ignoreRestSiblings: true, reportUsedIgnorePattern: true }
      ],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/consistent-type-imports': 'error'
    }
  }
);
