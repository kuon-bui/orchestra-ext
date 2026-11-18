// Builds dist/sea/orchestra-core(.exe): esbuild bundle -> Node SEA blob injected into a copy of this `node`.
// Uses Node's own `--build-sea` (no postject), so the node that runs this script is the node that ships.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { readClaudeSdkPackages } from '../packages/core/src/agents/claude-executable.ts';
import { readPromptTemplates } from '../packages/core/src/orchestrator/prompts.ts';
import { readMigrations } from '../packages/core/src/store/migrate.ts';
import { assertBuildSeaSupported } from './sea-node.mjs';

// Fail before any work when this Node cannot build a SEA (Node 24 has no --build-sea).
assertBuildSeaSupported(execFileSync(process.execPath, ['--help'], { encoding: 'utf8' }), process.version);

const root = fileURLToPath(new URL('../', import.meta.url));
const outDir = path.join(root, 'dist', 'sea');
const bundle = path.join(outDir, 'orchestra-core.js');
const configFile = path.join(outDir, 'sea-config.json');
const exe = path.join(outDir, process.platform === 'win32' ? 'orchestra-core.exe' : 'orchestra-core');

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const claudeSdkPackages = readClaudeSdkPackages(readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8'));
const claudeKeys = Object.keys(claudeSdkPackages);
if (claudeKeys.length === 0) throw new Error('build-sea: no Claude Code platform packages in pnpm-lock.yaml');
const claudeAcpVersion = JSON.parse(
  readFileSync(
    path.join(root, 'packages', 'core', 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'package.json'),
    'utf8',
  ),
).version;

await build({
  entryPoints: [path.join(root, 'packages', 'core', 'src', 'cli', 'main.ts')],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  logLevel: 'warning',
  // Dev-only built-in agent: `run-once --agent mock` is not available in the binary (use --agent-command).
  // claude-agent-acp is NOT external: its pinned node_modules copy (and its dependencies, not the 285 MB
  // native Claude Code binary) is bundled as a lazily evaluated part of this bundle, run by
  // `orchestra-core adapter claude-agent-acp` (a SEA cannot import() a file from disk).
  external: ['@orchestra/mock-agent'],
  define: {
    // Pinned per-platform Claude Code packages for the one-time download, integrity from the lockfile.
    __ORCHESTRA_CLAUDE_SDK_PACKAGES__: JSON.stringify(claudeSdkPackages),
    __ORCHESTRA_MIGRATIONS__: JSON.stringify(
      readMigrations(path.join(root, 'packages', 'core', 'src', 'store', 'migrations')),
    ),
    __ORCHESTRA_PROMPTS__: JSON.stringify(
      readPromptTemplates(path.join(root, 'packages', 'core', 'src', 'orchestrator', 'prompts')),
    ),
  },
  // Bundled CommonJS dependencies may call require() on builtins; ESM output has no `require`.
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
});

/** The binary Node copies must be unsigned on macOS (and may be signed on Windows) or injection corrupts it. */
function unsignedNode() {
  if (process.platform === 'darwin') {
    const copy = path.join(outDir, 'node-unsigned');
    copyFileSync(process.execPath, copy);
    execFileSync('codesign', ['--remove-signature', copy], { stdio: 'inherit' });
    return copy;
  }
  if (process.platform === 'win32') {
    const probe = spawnSync('signtool', ['/?'], { stdio: 'ignore' });
    if (probe.error) {
      console.warn('build-sea: signtool not found, skipping signature removal (not required for the spike)');
      return undefined;
    }
    const copy = path.join(outDir, 'node-unsigned.exe');
    copyFileSync(process.execPath, copy);
    const res = spawnSync('signtool', ['remove', '/s', copy], { stdio: 'inherit' });
    if (res.status !== 0) {
      console.warn('build-sea: signtool remove failed, continuing with the original node.exe');
      rmSync(copy, { force: true });
      return undefined;
    }
    return copy;
  }
  return undefined;
}

const executable = unsignedNode();
writeFileSync(
  configFile,
  JSON.stringify(
    {
      main: bundle,
      mainFormat: 'module',
      output: exe,
      ...(executable ? { executable } : {}),
      disableExperimentalSEAWarning: true,
    },
    null,
    2,
  ),
);

execFileSync(process.execPath, ['--build-sea', configFile], { stdio: 'inherit' });
if (executable) rmSync(executable, { force: true });

if (process.platform === 'darwin') {
  execFileSync('codesign', ['--sign', '-', exe], { stdio: 'inherit' });
}

const mb = (file) => (statSync(file).size / 1024 / 1024).toFixed(1);
console.log(
  `build-sea: ${path.relative(root, exe)} ${mb(exe)} MB (bundle ${mb(bundle)} MB, node ${process.version})`,
);
console.log(
  `build-sea: embedded claude-agent-acp ${claudeAcpVersion}; Claude Code download pinned for ${claudeKeys.join(', ')} ` +
    `@ ${claudeSdkPackages[claudeKeys[0]].version}`,
);
