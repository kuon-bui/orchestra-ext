import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '.superpowers/**',
      '**/.vscode-test/**',
      // IntelliJ build output, Gradle caches and the runIde sandbox (its JCEF cache holds minified scripts).
      'intellij/build/**',
      'intellij/.gradle/**',
      'intellij/.intellijPlatform/**',
      'intellij/.kotlin/**',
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
