#!/usr/bin/env node
// Builds the IntelliJ plugin zip (spec §5.4.1): the web-ui first (Gradle never runs pnpm), then `gradlew buildPlugin`.
//
//   node scripts/package-intellij.mjs [--checksums <core-checksums.json>]
//
// With --checksums (a release, see scripts/core-checksums.mjs) the zip embeds the core checksum table and downloads
// the core on first use; without it the zip is a dev build whose users set the core path themselves.
// Output: intellij/build/distributions/orchestra-intellij-<version>.zip
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({ options: { checksums: { type: 'string' } } });

function run(command, args, cwd) {
  console.log(`package-intellij: ${command} ${args.join(' ')}`);
  // pnpm and gradlew.bat are batch files on Windows: run them through cmd /c, as package-vsix.mjs does (no `shell`
  // option, so Node still quotes each argument).
  const result =
    process.platform === 'win32'
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/c', command, ...args], { cwd, stdio: 'inherit' })
      : spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.status !== 0) {
    console.error(`package-intellij: ${command} exited with ${result.status ?? result.signal}`);
    process.exit(result.status ?? 1);
  }
}

const checksums = values.checksums ? path.resolve(values.checksums) : undefined;
if (checksums && !existsSync(checksums)) {
  console.error(`package-intellij: --checksums ${checksums} does not exist`);
  process.exit(2);
}

run('pnpm', ['run', 'build:web'], root);
const intellij = path.join(root, 'intellij');
// An absolute path: cmd.exe may be set not to look in the current directory.
const gradlew = path.join(intellij, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
run(gradlew, ['buildPlugin', '--console=plain', ...(checksums ? [`-PcoreChecksums=${checksums}`] : [])], intellij);

const dist = path.join(root, 'intellij', 'build', 'distributions');
const zips = readdirSync(dist).filter((f) => f.endsWith('.zip'));
console.log(`package-intellij: ${zips.map((z) => path.join(dist, z)).join(', ')}${checksums ? '' : ' (dev build: no core checksum table)'}`);
