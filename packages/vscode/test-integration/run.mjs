import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTests } from '@vscode/test-electron';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function main() {
  const extensionDevelopmentPath = path.resolve(__dirname, '..');
  const extensionTestsPath = path.resolve(__dirname, 'suite', 'index.cjs');

  const launchArgs = [
    '--disable-extensions',
    path.resolve(__dirname, '..', '..', '..'), // open workspace root
  ];

  await runTests({
    extensionDevelopmentPath,
    extensionTestsPath,
    launchArgs,
  });
}

main().catch((err) => {
  console.error('Failed to run integration tests:', err);
  process.exit(1);
});
