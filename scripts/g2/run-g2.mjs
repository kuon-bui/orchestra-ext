// G2 driver (spec 2026-11-17-p2-g2-design.md §5.5): opens VS Code or Antigravity IDE with Playwright `_electron`,
// runs the G1 task from the Orchestra board webview (every click goes through a web-ui data-testid), opens a diff,
// keeps the branch, then grades the run with scripts/g2/evidence.mjs.
//
//   node scripts/g2/run-g2.mjs --ide vscode|antigravity [--mock [--scenario <name>]] [--ide-path <exe>]
//                              [--vsix <file> | --dev]
//
// --mock: a temp ORCHESTRA_HOME (passed with the `orchestra.coreEnv` setting) declares `claude` and `9router` as the
// mock agent on e2e/fixtures/scenarios/<scenario> (default g2-ide; g2-ide-retry fails S1 once so the driver clicks
// Retry; g2-ide-budget pauses the task on a tiny budget so the driver clicks Resume; see scripts/g2/mock-home.mjs),
// and the grading is strict (parallel implement + review→fix required).
// Without --mock the user's real ~/.orchestra is used, as in G1. The IDE always runs on a temp --user-data-dir and
// --extensions-dir. Not part of `pnpm test`: it needs a GUI.
//
// On success the IDE and the core are closed. On a driver failure (including a subtask that fails again after its
// one Retry) the driver stops and leaves the IDE, the core and every file as they are, prints how to clean up, and
// exits 1 (spec §5.5).
//
// A task paused on its budget is resumed from the board's Resume button with the raised budget the board pre-fills,
// at most twice per run (user decision 2026-11-18, docs/decisions.md P2.17); each resume is logged and recorded as
// `budgetResumes` in run.json. Any other pause, or a third budget pause, is a driver failure.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { repoHash } from '../../packages/core/src/util/paths.ts';
import { TESTIDS } from '../../packages/web-ui/src/testids.ts';
import { prepareSampleRepo, TASK_DESCRIPTION, TASK_TITLE } from '../g1/task.mjs';
import { lastEventSeq, subtaskEventsSince, taskStateEventsSince } from './core-db.mjs';
import {
  budgetResumeStep,
  cleanupInstructions,
  clickAnsweringPermissions,
  MAX_BUDGET_RESUMES,
  pendingPause,
  pollResumeAccepted,
  pollRetryAccepted,
  retryStep,
} from './driver-logic.mjs';
import { G2_DEFAULT_SCENARIO, G2_SCENARIOS, writeMockHome } from './mock-home.mjs';
import { describeEditors, openBoard, tid, waitForOrchestraGitTab } from './webview.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const USAGE =
  'Usage: node scripts/g2/run-g2.mjs --ide vscode|antigravity [--mock [--scenario <name>]] [--ide-path <exe>] [--vsix <file> | --dev]';

const IDES = {
  vscode: {
    appName: 'Visual Studio Code',
    exe: path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
  },
  antigravity: {
    appName: 'Antigravity IDE',
    exe: path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Antigravity IDE', 'Antigravity IDE.exe'),
  },
};

/** The repo narrows the allowlist so that `npm test` always has to ask (a repo config can only tighten). */
const REPO_PERMISSIONS = { network: 'deny', allowCommands: ['git status', 'git diff *'] };

let values;
try {
  ({ values } = parseArgs({
    options: {
      ide: { type: 'string' },
      mock: { type: 'boolean', default: false },
      scenario: { type: 'string' },
      'ide-path': { type: 'string' },
      vsix: { type: 'string' },
      dev: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
  }));
} catch (err) {
  console.error(`${err.message}\n${USAGE}`);
  process.exit(2);
}
if (values.help) {
  console.log(USAGE);
  process.exit(0);
}
const ide = IDES[values.ide ?? ''];
if (!ide) {
  console.error(`--ide must be vscode or antigravity\n${USAGE}`);
  process.exit(2);
}
if (values.vsix && values.dev) {
  console.error(`--vsix and --dev are exclusive\n${USAGE}`);
  process.exit(2);
}
if (!values.vsix && !values.dev) {
  console.error(`one of --vsix <file> or --dev is required\n${USAGE}`);
  process.exit(2);
}
if (values.scenario && !values.mock) {
  console.error(`--scenario needs --mock\n${USAGE}`);
  process.exit(2);
}
const scenario = values.scenario ?? G2_DEFAULT_SCENARIO;
if (!Object.hasOwn(G2_SCENARIOS, scenario)) {
  console.error(`unknown --scenario ${scenario} (known: ${Object.keys(G2_SCENARIOS).join(', ')})`);
  process.exit(2);
}
const ideExe = path.resolve(values['ide-path'] ?? ide.exe);
if (!existsSync(ideExe)) {
  console.error(`IDE executable not found: ${ideExe} (pass --ide-path)`);
  process.exit(1);
}
const vsix = values.vsix ? path.resolve(values.vsix) : undefined;
if (vsix && !existsSync(vsix)) {
  console.error(`VSIX not found: ${vsix}`);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const startedAt = Date.now();
const log = (msg) => console.log(`[g2 +${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${msg}`);

/**
 * Environment for the IDE and its CLI without the variables of the IDE this script may be running in
 * (ELECTRON_RUN_AS_NODE, VSCODE_IPC_HOOK, VSCODE_ESM_ENTRYPOINT... would turn the launch into a Node process or
 * hand it to the running instance).
 */
function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^(VSCODE_|ELECTRON_)/i.test(k) || k === 'CHROME_CRASHPAD_PIPE_NAME') continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

/** `resources/app/out/cli.js` next to the IDE executable (VS Code keeps it under a commit-hash folder). */
function findCliJs(exe) {
  const dir = path.dirname(exe);
  const direct = path.join(dir, 'resources', 'app', 'out', 'cli.js');
  if (existsSync(direct)) return direct;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const nested = path.join(dir, entry.name, 'resources', 'app', 'out', 'cli.js');
    if (entry.isDirectory() && existsSync(nested)) return nested;
  }
  throw new Error(`cli.js not found next to ${exe}`);
}

function killTree(pid) {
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

// ---------------------------------------------------------------------------------------------------------------
// 1. Sample repo, data dir, IDE profile
// ---------------------------------------------------------------------------------------------------------------
const stamp = `${values.ide}-${Date.now()}`;
const resultsDir = path.join(root, 'dist', 'g2-results', stamp);
mkdirSync(resultsDir, { recursive: true });
const tmpRoot = path.join(os.tmpdir(), `orchestra-g2-${stamp}`);
const userDataDir = path.join(tmpRoot, 'user-data');
const extensionsDir = path.join(tmpRoot, 'extensions');
mkdirSync(path.join(userDataDir, 'User'), { recursive: true });
mkdirSync(extensionsDir, { recursive: true });

let mockHome;
if (values.mock) {
  ({ home: mockHome } = writeMockHome(path.join(tmpRoot, 'orchestra-home'), { scenario }));
  log(`Mock ORCHESTRA_HOME: ${mockHome} (scenario ${scenario})`);
}
const dataHome = mockHome ?? process.env.ORCHESTRA_HOME ?? path.join(os.homedir(), '.orchestra');

const repo = prepareSampleRepo({
  config: { permissions: REPO_PERMISSIONS },
  ...(mockHome ? { home: mockHome } : {}),
});
const hash = repoHash(repo.path);
const dbPath = path.join(dataHome, 'repos', hash, 'orchestra.db');
log(`Sample repo: ${repo.path} (hash ${hash})`);

const corePath = values.dev ? path.join(root, 'dist', 'sea', process.platform === 'win32' ? 'orchestra-core.exe' : 'orchestra-core') : undefined;
if (corePath && !existsSync(corePath)) {
  console.error(`--dev needs the SEA core at ${corePath} (pnpm run build:sea)`);
  process.exit(1);
}

const settings = {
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
  ...(mockHome ? { 'orchestra.coreEnv': { ORCHESTRA_HOME: mockHome } } : {}),
};
writeFileSync(path.join(userDataDir, 'User', 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);

const extensionArgs = [];
if (vsix) {
  log(`Installing ${vsix} into ${extensionsDir}`);
  execFileSync(
    ideExe,
    [findCliJs(ideExe), '--user-data-dir', userDataDir, '--extensions-dir', extensionsDir, '--install-extension', vsix, '--force'],
    { stdio: 'inherit', env: cleanEnv({ ELECTRON_RUN_AS_NODE: '1' }) },
  );
} else {
  extensionArgs.push(`--extensionDevelopmentPath=${path.join(root, 'packages', 'vscode')}`);
}

// ---------------------------------------------------------------------------------------------------------------
// 2. Launch the IDE
// ---------------------------------------------------------------------------------------------------------------
const launchArgs = [
  ...extensionArgs,
  `--user-data-dir=${userDataDir}`,
  `--extensions-dir=${extensionsDir}`,
  '--skip-welcome',
  '--skip-release-notes',
  '--disable-workspace-trust',
  '--new-window',
  repo.path,
];
// ORCHESTRA_HOME also goes to the IDE itself as a safety net: if `orchestra.coreEnv` were ignored, the core
// would still never see the user's real ~/.orchestra (and its real agents) in a mock run.
const launchEnv = cleanEnv(mockHome ? { ORCHESTRA_HOME: mockHome } : {});

log(`Launching ${ide.appName}: ${ideExe}`);
const app = await electron.launch({ executablePath: ideExe, args: launchArgs, env: launchEnv, timeout: 120_000 });
// The IDE's Electron main process. On Windows `app.process()` can be a short-lived launcher wrapper, so ask the
// main process itself; that is the pid to kill (with its tree) or to print in the cleanup hint.
const idePid = await app.evaluate(() => process.pid).catch(() => app.process().pid);

let shot = 0;
let page;
const screenshot = async (name) => {
  const file = path.join(resultsDir, `${String(++shot).padStart(2, '0')}-${name}.png`);
  await page.screenshot({ path: file }).catch((err) => log(`screenshot ${name} failed: ${err.message}`));
  return file;
};

let diffEvidence;
let taskId;
const permissions = [];
const retried = [];
/** @type {Array<{ metric: string; current?: number; limit?: number; newLimit: number }>} */
const budgetResumes = [];
let failure;

try {
  page = await app.firstWindow({ timeout: 120_000 });
  const consoleLog = path.join(resultsDir, 'console.log');
  const appendConsole = (line) => writeFileSync(consoleLog, `${line}\n`, { flag: 'a' });
  page.on('console', (m) => appendConsole(`[${m.type()}] ${m.location().url?.slice(0, 80) ?? ''} ${m.text()}`));
  page.on('pageerror', (err) => appendConsole(`[pageerror] ${err.message}`));
  await page.waitForLoadState('domcontentloaded');
  await page.locator('.monaco-workbench').waitFor({ state: 'visible', timeout: 120_000 });
  log(`Window: ${await page.title()}`);
  await sleep(3_000);
  await screenshot('window');

  // -------------------------------------------------------------------------------------------------------------
  // 3. Board → create the task
  // -------------------------------------------------------------------------------------------------------------
  const frame = await openBoard(page, log);
  log('Board frame found.');
  await screenshot('board');

  const visible = async (selector) => {
    try {
      return await frame.locator(selector).first().isVisible();
    } catch {
      return false;
    }
  };
  const rawClick = (selector, timeout = 10_000) => frame.locator(selector).first().click({ timeout });

  const answerPermission = async () => {
    if (!(await visible(tid(TESTIDS.permissionAllowOnce)))) return false;
    const text = ((await frame.locator(tid(TESTIDS.permissionPrompt)).first().locator('xpath=../..').textContent().catch(() => '')) ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    await screenshot(`permission-${permissions.length + 1}`);
    await rawClick(tid(TESTIDS.permissionAllowOnce));
    permissions.push(text);
    log(`Permission answered with Allow once: ${text.slice(0, 160)}`);
    await sleep(500);
    return true;
  };

  /**
   * Every click first answers a pending permission question, and a click the permission modal blocks is retried
   * after answering it, so a question never waits behind board navigation (120 s auto-deny). Full 10 s timeout
   * unless a question was pending (driver-logic.mjs).
   */
  const click = (selector) => clickAnsweringPermissions({ answerPermission, rawClick }, selector);

  await click(tid(TESTIDS.newTaskButton));
  await frame.locator(tid(TESTIDS.taskTitleInput)).fill(TASK_TITLE);
  await frame.locator(tid(TESTIDS.taskDescriptionInput)).fill(TASK_DESCRIPTION);
  await click(tid(TESTIDS.taskModeOption('auto')));
  await screenshot('create-form');
  await click(tid(TESTIDS.taskCreateSubmit));
  await frame.locator(tid(TESTIDS.taskTitleInput)).waitFor({ state: 'detached', timeout: 30_000 });
  log('Task submitted.');

  await click(tid(TESTIDS.navTab('board')));
  const card = frame.locator('[data-testid^="taskCard-"]').first();
  await card.waitFor({ state: 'visible', timeout: 30_000 });
  taskId = (await card.getAttribute('data-testid')).slice('taskCard-'.length);
  log(`Task ${taskId}`);

  // -------------------------------------------------------------------------------------------------------------
  // 4. Drive the task: permissions, plan approval, retry once, diff, keep_branch
  // -------------------------------------------------------------------------------------------------------------
  const cardSel = tid(TESTIDS.taskCard(taskId));
  const taskState = async () =>
    ((await frame.locator(`${cardSel} ${tid(TESTIDS.taskState)}`).first().textContent({ timeout: 2_000 }).catch(() => null)) ?? '').trim();

  /** Re-selects the task (task.get + diff.list) and goes to `screen`. */
  const openTaskScreen = async (screen) => {
    await click(tid(TESTIDS.navTab('board')));
    await click(cardSel);
    await click(tid(TESTIDS.navTab(screen)));
  };

  /** Last event seq of the task before a click; 0 if the DB cannot be read (safe: one retry per subtask). */
  const lastSeq = () => {
    try {
      return lastEventSeq(dbPath, taskId);
    } catch (err) {
      log(`Could not read the last event seq (using 0): ${err instanceof Error ? err.message : err}`);
      return 0;
    }
  };

  /**
   * Clicks Retry once on each failed/blocked subtask and checks in the core DB that the retry was accepted; a
   * refused Retry and a second failure after the accepted retry both stop the run.
   */
  const handleFailedSubtasks = async () => {
    const buttons = frame.locator('[data-testid^="subtaskRetry-"]');
    const n = await buttons.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const button = buttons.nth(i);
      if (!(await button.isVisible().catch(() => false))) continue;
      const key = (await button.getAttribute('data-testid')).slice('subtaskRetry-'.length);
      const step = retryStep(retried, key);
      if (step.action === 'stop') {
        await screenshot(`failed-again-${key}`);
        throw new Error(step.reason);
      }
      await answerPermission();
      await screenshot(`retry-${key}`);
      const sinceSeq = lastSeq();
      await button.click({ timeout: 10_000 });
      const entry = { key, clickedAt: new Date().toISOString(), accepted: false };
      retried.push(entry);
      log(`Subtask ${key} failed: clicked Retry (the one allowed retry)`);
      // Only the subtask.state_changed rows after the click are read (SQL filter); a busy or briefly unreadable DB
      // is logged and counts as "not yet", never as a failed retry.
      entry.accepted = await pollRetryAccepted({
        read: (since) => subtaskEventsSince(dbPath, taskId, since),
        key,
        sinceSeq,
        timeoutMs: 15_000,
        log,
        sleep,
      });
      if (!entry.accepted) {
        throw new Error(
          `Retry of subtask ${key} was not accepted: no "user retry" transition in the core within 15 s of the click (the subtask.retry call failed or was refused)`,
        );
      }
      log(`Retry of subtask ${key} accepted by the core.`);
    }
  };

  /** Seqs of the pause events already resumed (the board can still show `paused` for a moment after Resume). */
  const resumedPauses = new Set();

  /**
   * The task shows `paused` on the board. A budget pause is resumed with the board's Resume button and the raised
   * budget it pre-fills (at most MAX_BUDGET_RESUMES per run); the core DB must then show the task leaving `paused`.
   * Any other pause, or one budget pause too many, stops the run. The pause is read from the core DB, so a board
   * that is merely behind (the task already resumed) is left alone.
   */
  const handlePause = async () => {
    let pause;
    try {
      pause = pendingPause(taskStateEventsSince(dbPath, taskId, 0));
    } catch (err) {
      log(`Reading the core DB failed (will look again): ${err instanceof Error ? err.message : err}`);
      return;
    }
    if (!pause || resumedPauses.has(pause.seq)) return;
    const step = budgetResumeStep(budgetResumes, pause);
    if (step.action === 'stop') {
      await screenshot('paused');
      throw new Error(step.reason);
    }

    await click(tid(TESTIDS.navTab('board')));
    const input = frame.locator(`${cardSel} ${tid(TESTIDS.taskBudgetInput)}`).first();
    await input.waitFor({ state: 'visible', timeout: 15_000 });
    const reasonText = ((await frame.locator(`${cardSel} ${tid(TESTIDS.taskPausedReason)}`).first().textContent().catch(() => '')) ?? '').trim();
    const newLimit = Number(await input.inputValue());
    const n = budgetResumes.length + 1;
    await screenshot(`budget-pause-${n}`);
    const sinceSeq = lastSeq();
    await click(`${cardSel} ${tid(TESTIDS.taskResume)}`);
    const entry = { metric: pause.metric, current: pause.current, limit: pause.limit, newLimit };
    log(
      `Budget pause ${n}/${MAX_BUDGET_RESUMES} ("${reasonText}", ${pause.metric} ${pause.current} of ${pause.limit}): clicked Resume with the pre-filled new limit ${newLimit}`,
    );
    const accepted = await pollResumeAccepted({
      read: (since) => taskStateEventsSince(dbPath, taskId, since),
      sinceSeq,
      timeoutMs: 15_000,
      log,
      sleep,
    });
    if (!accepted) {
      throw new Error(
        `Resume after budget pause ${n} was not accepted: the task did not leave paused in the core within 15 s of the click`,
      );
    }
    budgetResumes.push(entry);
    resumedPauses.add(pause.seq);
    log(`Budget resume ${n} accepted by the core.`);
  };

  const deadline = Date.now() + (values.mock ? 10 : 120) * 60_000;
  let lastState = '';
  let lastRefresh = 0;
  let planApproved = false;
  for (;;) {
    if (Date.now() > deadline) throw new Error(`task ${taskId} did not finish in time (last state ${lastState})`);
    if (page.isClosed() || frame.isDetached()) throw new Error('the IDE window or the board webview went away');
    if (await answerPermission()) continue;

    const state = await taskState();
    if (state && state !== lastState) {
      log(`Task state: ${state}`);
      lastState = state;
    }

    if (state === 'completed') break;
    if (state === 'failed' || state === 'cancelled') throw new Error(`task ${taskId} ended ${state}`);

    if (state === 'paused') {
      await handlePause();
      await sleep(500);
      continue;
    }

    if (state === 'awaiting_plan_approval' && !planApproved) {
      await openTaskScreen('plan');
      await frame.locator(tid(TESTIDS.planApprove)).first().waitFor({ state: 'visible', timeout: 15_000 });
      await screenshot('plan');
      await click(tid(TESTIDS.planApprove));
      planApproved = true;
      log('Plan approved.');
      await click(tid(TESTIDS.navTab('board')));
      continue;
    }

    if (state === 'awaiting_user_review') {
      await openTaskScreen('result');
      await handleFailedSubtasks();
      const diffButton = frame.locator('[data-testid^="diffOpen-"]').first();
      await diffButton.waitFor({ state: 'visible', timeout: 15_000 });
      await screenshot('result-review');
      const diffPath = (await diffButton.getAttribute('data-testid')).slice('diffOpen-'.length);
      await diffButton.click({ timeout: 10_000 });
      log(`Opened the diff of ${diffPath}`);
      const tab = await waitForOrchestraGitTab(page);
      const diffShot = await screenshot('diff');
      if (!tab) {
        const seen = await describeEditors(page).catch(() => null);
        throw new Error(`no editor tab with an orchestra-git: resource after opening the diff; editors: ${JSON.stringify(seen)}`);
      }
      diffEvidence = { tabTitle: `${tab.label} [${tab.resource}]`, screenshot: diffShot, resource: tab.resource, label: tab.label };
      writeFileSync(path.join(resultsDir, 'diff-evidence.json'), `${JSON.stringify(diffEvidence, null, 2)}\n`);
      log(`Diff tab in the IDE: "${tab.label}" -> ${tab.resource}`);

      await click(tid(TESTIDS.reviewKeepBranch));
      log('Clicked keep_branch.');
      await click(tid(TESTIDS.navTab('board'))).catch(() => {});
      const until = Date.now() + 60_000;
      while ((await taskState()) !== 'completed') {
        if (Date.now() > until) throw new Error(`task ${taskId} did not reach completed after keep_branch`);
        await answerPermission();
        await sleep(500);
      }
      log('Task state: completed');
      break;
    }

    // The board only refreshes the selected task's subtasks on task.get: re-select now and then to see failures.
    if (Date.now() - lastRefresh > 10_000) {
      lastRefresh = Date.now();
      try {
        await openTaskScreen('board');
      } catch (err) {
        log(`Board refresh failed (will try again): ${err instanceof Error ? err.message.split('\n')[0] : err}`);
      }
      await handleFailedSubtasks();
    }
    await sleep(500);
  }
  await screenshot('completed');
} catch (err) {
  failure = err instanceof Error ? err : new Error(String(err));
  log(`Driver error: ${failure.message}`);
  if (page && !page.isClosed()) await screenshot('error');
}

const corePid = (() => {
  const lockFile = path.join(repo.path, '.orchestra', 'core.lock');
  try {
    return JSON.parse(readFileSync(lockFile, 'utf8')).pid;
  } catch {
    return undefined;
  }
})();

if (!failure) {
  log('Closing the IDE...');
  await Promise.race([app.close().catch(() => {}), sleep(20_000)]);
  killTree(idePid);
}

// -------------------------------------------------------------------------------------------------------------
// 5. Summary, then grade with evidence.mjs (read-only on the DB and the repo; the core still owns the DB)
// -------------------------------------------------------------------------------------------------------------
const summary = {
  ide: ide.appName,
  ideExe,
  mock: values.mock,
  scenario: values.mock ? scenario : null,
  extension: vsix ?? 'dev',
  repo: repo.path,
  repoHash: hash,
  dataHome,
  db: dbPath,
  taskId: taskId ?? null,
  permissionsAnswered: permissions,
  retried,
  budgetResumes,
  diffEvidence: diffEvidence ?? null,
  driverError: failure?.message ?? null,
  idePid,
  corePid: corePid ?? null,
  leftRunning: Boolean(failure),
  tmpRoot,
  resultsDir,
};
writeFileSync(path.join(resultsDir, 'run.json'), `${JSON.stringify(summary, null, 2)}\n`);

console.log('');
console.log(`Repo:        ${repo.path}`);
console.log(`Repo hash:   ${hash}`);
console.log(`Task:        ${taskId ?? '(none)'}`);
console.log(`Screenshots: ${resultsDir}`);
console.log(`Retries:     ${retried.length === 0 ? 'none' : retried.map((r) => `${r.key} (${r.accepted ? 'accepted' : 'not accepted'})`).join(', ')}`);
console.log(
  `Budget:      ${budgetResumes.length === 0 ? 'no budget resumes' : budgetResumes.map((b) => `${b.metric} ${b.current} of ${b.limit} -> ${b.newLimit}`).join(', ')}`,
);
if (failure) console.log(`Driver:      FAILED (${failure.message})`);
console.log('');

let evidenceCode = 1;
if (existsSync(dbPath)) {
  const args = [path.join(root, 'scripts', 'g2', 'evidence.mjs'), repo.path, '--ide-name', ide.appName];
  if (taskId) args.push('--task', taskId);
  if (diffEvidence) args.push('--diff-evidence', path.join(resultsDir, 'diff-evidence.json'));
  if (values.mock) args.push('--strict');
  log(`Grading: node ${args.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ')}`);
  const child = spawn(process.execPath, args, {
    env: { ...process.env, ...(mockHome ? { ORCHESTRA_HOME: mockHome } : {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => {
    out += d;
    process.stdout.write(d);
  });
  child.stderr.on('data', (d) => {
    out += d;
    process.stderr.write(d);
  });
  evidenceCode = await new Promise((resolve) => child.on('close', (code) => resolve(code ?? 1)));
  writeFileSync(path.join(resultsDir, 'evidence.txt'), out);
} else {
  console.error(`Orchestra DB not found at ${dbPath}`);
}

if (failure) {
  // Spec §5.5: stop, keep the IDE, the core and the state as they are, and report. Playwright kills the processes
  // it launched when this process exits; drop its exit/signal handlers so the IDE survives the driver.
  for (const signal of ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP']) process.removeAllListeners(signal);
  console.log('');
  console.log(`G2 FAIL: the driver stopped (${failure.message}).`);
  console.log(cleanupInstructions({ platform: process.platform, idePid, corePid, tmpRoot, repoPath: repo.path }));
  process.exit(1);
}

if (corePid) {
  log(`Stopping the core started by the extension (pid ${corePid}).`);
  killTree(corePid);
}
const pass = evidenceCode === 0;
console.log(pass ? 'G2 PASS' : 'G2 FAIL');
process.exit(pass ? 0 : 1);
