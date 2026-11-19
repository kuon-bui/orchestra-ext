#!/usr/bin/env node
// Writes the core checksum table the IntelliJ plugin embeds (spec §5.4.3, §5.6):
//
//   node scripts/core-checksums.mjs <dir> --repo <owner/name> --tag <tag> --version <x.y.z> --out <file>
//
// <dir> holds the release's `orchestra-core-<target>[.exe]` files. The table is
// { "version": "x.y.z", "targets": { "<target>": { "url", "sha256", "size" } } } with the GitHub Release download URL
// of each file. It fails unless all five targets are present, so a release never ships a plugin that cannot download
// the core on some platform.
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const TARGETS = ['win32-x64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'];

/** Release asset name of the core for a target (the plugin's `coreFileName`). */
function coreFileName(target) {
  return `orchestra-core-${target}${target.startsWith('win32') ? '.exe' : ''}`;
}

/**
 * @param {{ dir: string; repo: string; tag: string; version: string }} options
 */
function buildTable({ dir, repo, tag, version }) {
  const missing = TARGETS.filter((t) => !existsSync(path.join(dir, coreFileName(t))));
  if (missing.length > 0) {
    throw new Error(`core-checksums: missing ${missing.map(coreFileName).join(', ')} in ${dir}`);
  }
  const targets = {};
  for (const target of TARGETS) {
    const file = path.join(dir, coreFileName(target));
    targets[target] = {
      url: `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${coreFileName(target)}`,
      sha256: createHash('sha256').update(readFileSync(file)).digest('hex'),
      size: statSync(file).size,
    };
  }
  return { version, targets };
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: 'string' },
      tag: { type: 'string' },
      version: { type: 'string' },
      out: { type: 'string' },
    },
  });
  const dir = positionals[0];
  for (const [name, value] of [['<dir>', dir], ['--repo', values.repo], ['--tag', values.tag], ['--version', values.version], ['--out', values.out]]) {
    if (!value) {
      console.error(`core-checksums: ${name} is required\nUsage: node scripts/core-checksums.mjs <dir> --repo <owner/name> --tag <tag> --version <x.y.z> --out <file>`);
      process.exit(2);
    }
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(values.repo)) {
    console.error(`core-checksums: --repo must be <owner>/<name>, got ${values.repo}`);
    process.exit(2);
  }
  try {
    const table = buildTable({ dir, repo: values.repo, tag: values.tag, version: values.version });
    writeFileSync(values.out, `${JSON.stringify(table, null, 2)}\n`);
    console.log(`core-checksums: wrote ${values.out} (${Object.keys(table.targets).length} targets)`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

main();
