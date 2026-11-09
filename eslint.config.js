import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '.superpowers/**',
      '**/.vscode-test/**',
    ],
  },
  ...tseslint.configs.recommended,
  {
    files: ['packages/vscode/test-integration/suite/**/*.cjs'],
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
);
