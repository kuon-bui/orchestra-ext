#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';

// ponytail: direct SDK fallback via packages/core require.resolve. Upgrade to root import if workspace hoists.
let sdk;
try {
  sdk = await import('@agentclientprotocol/sdk');
} catch {
  const { createRequire } = await import('node:module');
  const { pathToFileURL } = await import('node:url');
  const require = createRequire(new URL('../packages/core/package.json', import.meta.url));
  sdk = await import(pathToFileURL(require.resolve('@agentclientprotocol/sdk')).href);
}
const { client, methods, ndJsonStream, PROTOCOL_VERSION } = sdk;

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log('Usage: node scripts/agy-probe.mjs [path/to/agy]');
  console.log('Probes agy ACP capabilities, available modes, auth methods, and models.');
  process.exit(0);
}

function resolveAgyBin(explicitPath) {
  if (explicitPath) return path.resolve(explicitPath);
  const home = os.homedir();
  const candidates = [
    path.join(home, '.gemini', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy'),
    path.join(home, '.gemini', 'bin', 'agy.exe'),
    path.join(home, '.gemini', 'bin', 'agy'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'agy';
}

const agyBin = resolveAgyBin(process.argv[2]);

// Setup temporary clean git repository for cwd
const tmpBase = path.join(process.cwd(), '.tmp');
fs.mkdirSync(tmpBase, { recursive: true });
const tempRepo = fs.mkdtempSync(path.join(tmpBase, 'agy-probe-repo-'));

try {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: tempRepo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Probe'], { cwd: tempRepo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'probe@example.com'], { cwd: tempRepo, stdio: 'ignore' });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: tempRepo, stdio: 'ignore' });
  execFileSync('git', ['commit', '--allow-empty', '-q', '-m', 'init'], { cwd: tempRepo, stdio: 'ignore' });
} catch (err) {
  console.error('Failed to initialize temporary git repository:', err);
  try {
    fs.rmSync(tempRepo, { recursive: true, force: true });
  } catch {}
  process.exit(1);
}

// Spawn agy with 'acp'
// Note: Never launch with --dangerously-skip-permissions and never select session mode 'auto'
const child = spawn(agyBin, ['acp'], {
  cwd: tempRepo,
  stdio: ['pipe', 'pipe', 'inherit'],
  windowsHide: true,
  env: process.env,
});

child.on('error', (err) => {
  console.error(`Failed to spawn agy (${agyBin}):`, err.message);
  try {
    fs.rmSync(tempRepo, { recursive: true, force: true });
  } catch {}
  process.exit(1);
});

const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));

const clientApp = client({ name: 'orchestra-agy-probe', version: '0.0.0' })
  .onNotification(methods.client.session.update, () => {})
  .onRequest(methods.client.session.requestPermission, async () => {
    return { decision: 'cancel' };
  })
  .onRequest(methods.client.fs.readTextFile, async () => {
    throw new Error('readTextFile not implemented in probe');
  })
  .onRequest(methods.client.fs.writeTextFile, async () => {
    throw new Error('writeTextFile not implemented in probe');
  });

const conn = clientApp.connect(stream);

try {
  // 1. initialize
  const initRes = await conn.agent.request(methods.agent.initialize, {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: true },
      terminal: true,
    },
    clientInfo: { name: 'orchestra-agy-probe', version: '0.0.0' },
  });

  // 2. session/new (never send session/prompt)
  const sessionRes = await conn.agent.request(methods.agent.session.new, {
    cwd: tempRepo,
    mcpServers: [],
  });

  let modes = sessionRes.modes;
  const configOptions = sessionRes.configOptions;
  let models;
  if (Array.isArray(configOptions)) {
    const modelOption = configOptions.find(
      (o) => o && typeof o === 'object' && (o.category === 'model' || o.id === 'model'),
    );
    if (modelOption) {
      models = modelOption;
    }
    if (!modes) {
      const modeOption = configOptions.find(
        (o) => o && typeof o === 'object' && (o.category === 'mode' || o.id === 'mode'),
      );
      if (modeOption) {
        modes = modeOption;
      }
    }
  }

  const output = {
    agentInfo: initRes.agentInfo,
    authMethods: initRes.authMethods,
    protocolVersion: initRes.protocolVersion,
    agentCapabilities: initRes.agentCapabilities,
    sessionId: sessionRes.sessionId,
    modes,
    models,
    configOptions,
  };

  console.log(JSON.stringify(output, null, 2));
} catch (err) {
  console.error('Probe failed:', err);
  process.exitCode = 1;
} finally {
  try {
    conn.close();
  } catch {}
  try {
    child.stdin?.end();
  } catch {}
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      resolve();
    }, 1000);
    child.on('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  try {
    fs.rmSync(tempRepo, { recursive: true, force: true });
  } catch {}
}
