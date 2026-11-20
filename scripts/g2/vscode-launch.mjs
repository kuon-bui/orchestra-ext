// Launches VS Code (or Antigravity IDE) for the G2 and G3 drivers with Playwright `_electron`: a temp profile
// (--user-data-dir, --extensions-dir) whose User settings point the Orchestra extension at a core binary and an
// ORCHESTRA_HOME, the extension from a VSIX or from source (--extensionDevelopmentPath), and the repo as the folder.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';

const root = fileURLToPath(new URL('../../', import.meta.url));

export const IDES = {
  vscode: {
    appName: 'Visual Studio Code',
    exe: path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
  },
  antigravity: {
    appName: 'Antigravity IDE',
    exe: path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Antigravity IDE', 'Antigravity IDE.exe'),
  },
};

/** The SEA core built by `pnpm run build:sea`. */
export const SEA_CORE = path.join(root, 'dist', 'sea', process.platform === 'win32' ? 'orchestra-core.exe' : 'orchestra-core');

/**
 * Environment for the IDE and its CLI without the variables of the IDE this script may be running in
 * (ELECTRON_RUN_AS_NODE, VSCODE_IPC_HOOK, VSCODE_ESM_ENTRYPOINT... would turn the launch into a Node process or
 * hand it to the running instance).
 */
export function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^(VSCODE_|ELECTRON_)/i.test(k) || k === 'CHROME_CRASHPAD_PIPE_NAME') continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

/** `resources/app/out/cli.js` next to the IDE executable (VS Code keeps it under a commit-hash folder). */
export function findCliJs(exe) {
  const dir = path.dirname(exe);
  const direct = path.join(dir, 'resources', 'app', 'out', 'cli.js');
  if (existsSync(direct)) return direct;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const nested = path.join(dir, entry.name, 'resources', 'app', 'out', 'cli.js');
    if (entry.isDirectory() && existsSync(nested)) return nested;
  }
  throw new Error(`cli.js not found next to ${exe}`);
}

export function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // already gone
  }
}

/** User settings of the temp profile: no first-run UI, the Orchestra core path and env when given. */
export function vscodeSettings({ corePath, orchestraHome } = {}) {
  return {
    'workbench.startupEditor': 'none',
    'workbench.welcomePage.experimentalOnboarding': false,
    'workbench.welcomePage.walkthroughs.openOnInstall': false,
    'workbench.tips.enabled': false,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'chat.commandCenter.enabled': false,
    'chat.disableAIFeatures': true,
    'security.workspace.trust.enabled': false,
    'window.restoreWindows': 'none',
    'telemetry.telemetryLevel': 'off',
    'update.mode': 'none',
    'extensions.autoUpdate': false,
    'extensions.autoCheckUpdates': false,
    'git.openRepositoryInParentFolders': 'never',
    ...(corePath ? { 'orchestra.corePath': corePath } : {}),
    ...(orchestraHome ? { 'orchestra.coreEnv': { ORCHESTRA_HOME: orchestraHome } } : {}),
  };
}

/**
 * Writes the temp profile under `profileDir`, installs the VSIX (or uses the extension sources), and launches the IDE
 * on `repoPath`. `orchestraHome` also goes to the IDE's own environment as a safety net: if `orchestra.coreEnv` were
 * ignored, the core would still never see the user's real ~/.orchestra in a mock run.
 *
 * @param {{ ideExe: string; profileDir: string; repoPath: string; vsix?: string; corePath?: string;
 *   orchestraHome?: string; log: (msg: string) => void }} o
 * @returns {Promise<{ app: import('playwright').ElectronApplication; idePid: number | undefined; userDataDir: string;
 *   extensionsDir: string }>}
 */
export async function launchVsCode(o) {
  const userDataDir = path.join(o.profileDir, 'user-data');
  const extensionsDir = path.join(o.profileDir, 'extensions');
  mkdirSync(path.join(userDataDir, 'User'), { recursive: true });
  mkdirSync(extensionsDir, { recursive: true });
  const settings = vscodeSettings({ corePath: o.corePath, orchestraHome: o.orchestraHome });
  writeFileSync(path.join(userDataDir, 'User', 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);

  const extensionArgs = [];
  if (o.vsix) {
    o.log(`Installing ${o.vsix} into ${extensionsDir}`);
    execFileSync(
      o.ideExe,
      [findCliJs(o.ideExe), '--user-data-dir', userDataDir, '--extensions-dir', extensionsDir, '--install-extension', o.vsix, '--force'],
      { stdio: 'inherit', env: cleanEnv({ ELECTRON_RUN_AS_NODE: '1' }) },
    );
  } else {
    extensionArgs.push(`--extensionDevelopmentPath=${path.join(root, 'packages', 'vscode')}`);
  }

  const args = [
    ...extensionArgs,
    `--user-data-dir=${userDataDir}`,
    `--extensions-dir=${extensionsDir}`,
    '--skip-welcome',
    '--skip-release-notes',
    '--disable-workspace-trust',
    '--new-window',
    o.repoPath,
  ];
  const env = cleanEnv(o.orchestraHome ? { ORCHESTRA_HOME: o.orchestraHome } : {});
  o.log(`Launching ${o.ideExe}`);
  const app = await electron.launch({ executablePath: o.ideExe, args, env, timeout: 120_000 });
  // The IDE's Electron main process. On Windows `app.process()` can be a short-lived launcher wrapper, so ask the
  // main process itself; that is the pid to kill (with its tree) or to print in the cleanup hint.
  const idePid = await app.evaluate(() => process.pid).catch(() => app.process().pid);
  return { app, idePid, userDataDir, extensionsDir };
}

/**
 * The first IDE window once the workbench is visible, with its console and page errors appended to `consoleLog`.
 *
 * @param {import('playwright').ElectronApplication} app
 * @param {string} consoleLog
 */
export async function vscodeWindow(app, consoleLog) {
  const page = await app.firstWindow({ timeout: 120_000 });
  const append = (line) => writeFileSync(consoleLog, `${line}\n`, { flag: 'a' });
  page.on('console', (m) => append(`[${m.type()}] ${m.location().url?.slice(0, 80) ?? ''} ${m.text()}`));
  page.on('pageerror', (err) => append(`[pageerror] ${err.message}`));
  await page.waitForLoadState('domcontentloaded');
  await page.locator('.monaco-workbench').waitFor({ state: 'visible', timeout: 120_000 });
  return page;
}
