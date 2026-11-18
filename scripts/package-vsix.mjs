import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cspViolationsInDir } from './csp-guard.mjs';
import { assertHostTarget, vsixTarget } from './vsix-target.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

// 1. Resolve target
let target;
let allowCross = false;
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--target' && process.argv[i + 1]) {
    target = process.argv[i + 1];
    i++;
  } else if (process.argv[i] === '--allow-cross') {
    allowCross = true;
  }
}
if (!target) {
  target = vsixTarget();
}
// The SEA is a copy of this machine's Node: a VSIX for another platform would carry the wrong core.
assertHostTarget(target, { allowCross });

// 2. Read extension version
const vscodePkgPath = path.join(root, 'packages', 'vscode', 'package.json');
const vscodePkg = JSON.parse(readFileSync(vscodePkgPath, 'utf8'));
const version = vscodePkg.version;

function runPnpm(args) {
  if (process.platform === 'win32') {
    const cmd = process.env.ComSpec || 'cmd.exe';
    execFileSync(cmd, ['/c', 'pnpm', ...args], { cwd: root, stdio: 'inherit' });
  } else {
    execFileSync('pnpm', args, { cwd: root, stdio: 'inherit' });
  }
}

// 3. Step 1: build web-ui
console.log('package-vsix: building web-ui...');
runPnpm(['--filter', '@orchestra/web-ui', 'build']);
// The webview CSP has no 'unsafe-eval': a bundle that compiles code at runtime shows a blank board.
const cspProblems = cspViolationsInDir(path.join(root, 'packages', 'web-ui', 'dist'));
if (cspProblems.length > 0) {
  throw new Error(
    `package-vsix: the web-ui bundle would break under the webview CSP (no 'unsafe-eval'):\n` +
      cspProblems.map((p) => `  ${path.relative(root, p.file)}: ${p.found.join(', ')}`).join('\n'),
  );
}

// 4. Step 2: build SEA core
console.log('package-vsix: building SEA core...');
const buildSeaScript = path.join(root, 'scripts', 'build-sea.mjs');
execFileSync(process.execPath, [buildSeaScript], {
  cwd: root,
  stdio: 'inherit',
});

// 5. Step 3: build vscode extension
console.log('package-vsix: building vscode extension...');
runPnpm(['--filter', 'orchestra-vscode', 'build']);

// 6. Step 4: copy SEA binary to packages/vscode/bin/
const isWin = target.startsWith('win32');
const seaBinaryName = isWin ? 'orchestra-core.exe' : 'orchestra-core';
const sourceSea = path.join(root, 'dist', 'sea', seaBinaryName);
const targetBinDir = path.join(root, 'packages', 'vscode', 'bin');
mkdirSync(targetBinDir, { recursive: true });
const targetSea = path.join(targetBinDir, seaBinaryName);

if (existsSync(sourceSea)) {
  copyFileSync(sourceSea, targetSea);
  console.log(`package-vsix: copied SEA binary to ${path.relative(root, targetSea)}`);
} else {
  throw new Error(`SEA binary not found at ${sourceSea}`);
}

// 7. Step 5: package VSIX using @vscode/vsce
const outDir = path.join(root, 'dist', 'vsix');
mkdirSync(outDir, { recursive: true });
const outVsix = path.join(outDir, `orchestra-${version}-${target}.vsix`);

const vsceBin = path.join(root, 'packages', 'vscode', 'node_modules', '@vscode', 'vsce', 'vsce');
console.log(`package-vsix: packaging ${outVsix}...`);

execFileSync(
  process.execPath,
  [
    vsceBin,
    'package',
    '--target',
    target,
    '--no-dependencies',
    '-o',
    outVsix,
  ],
  {
    cwd: path.join(root, 'packages', 'vscode'),
    stdio: 'inherit',
  },
);

console.log(outVsix);
