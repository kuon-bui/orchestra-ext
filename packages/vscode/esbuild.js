import esbuild from 'esbuild';
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const watch = process.argv.includes('--watch');

/** @type {import('esbuild').BuildOptions} */
const buildOptions = {
  entryPoints: [path.resolve(__dirname, 'src/extension.ts')],
  outfile: path.resolve(__dirname, 'dist/extension.cjs'),
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  external: ['vscode'],
  sourcemap: true,
  logLevel: 'info',
};

// Copy web-ui dist bundle to dist/web-ui
const webUiDist = path.resolve(__dirname, '../web-ui/dist');
const targetWebUi = path.resolve(__dirname, 'dist/web-ui');
if (existsSync(webUiDist)) {
  mkdirSync(targetWebUi, { recursive: true });
  cpSync(webUiDist, targetWebUi, { recursive: true, force: true });
  console.log('Copied web-ui dist to packages/vscode/dist/web-ui');
}

if (watch) {
  const ctx = await esbuild.context(buildOptions);
  await ctx.watch();
} else {
  await esbuild.build(buildOptions);
}
