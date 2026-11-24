// G4 driver (spec 2026-11-20-p4-design.md §5.7.4): the G4 scenario in VS Code, with the mock agent (--mock, a
// regression test) or with the real agents (--real: Claude + 9router from the user's ~/.orchestra; costs quota, ask
// the user first). Playwright `_electron` opens VS Code on a fresh sample repo; every click goes through a web-ui
// data-testid.
//
//   node scripts/g4/run-g4.mjs (--mock | --real) [--dev | --vsix <file>] [--ide-path <Code.exe>]
//
// --real differs from --mock only where real agents need it: a real two-subtask task text, longer waits, every
// permission question answered with "Allow once" (as in G2/G3), and README.md edited as soon as the task runs with a
// subtask still implementing (real timing cannot promise that S1 is merged by then).
//
// 1. Creates a two-subtask task from the board (auto mode) and waits until a subtask card shows its last activity,
//    S1 is merged and S2's implement run still works (the g4 mock scenario sleeps 15 s there).
// 2. Appends a line to README.md in the main repo; the task fails with `main_repo_modified`. Undoes the edit
//    (`git checkout -- README.md`), clicks Continue on the failed card and confirms in the Continue dialog after
//    checking that it lists README.md.
// 3. Waits for awaiting_user_review, checks on the detail screen that both subtasks have tool-call log lines and a
//    review, clicks Keep branch on the result screen.
// 4. Reloads the window and checks that the card's step bar is at `result`, both subtasks still show a last activity
//    and the detail screen still has the logs.
// Then grades the run with scripts/g4/evidence.mjs. Results: dist/g4-results/mock-<ts>/ (run.json, screenshots,
// evidence.json, evidence.txt, console.log).
//
// --mock: a temp ORCHESTRA_HOME declares `claude` and `9router` as the mock agent on e2e/fixtures/scenarios/g4 and the
// built-in agy as not installed (scripts/g2/mock-home.mjs writeG4MockHome). --real uses the user's ORCHESTRA_HOME (or
// ~/.orchestra) and its agents; the sample repo config (G1: planner claude, claude + 9router) is the same in both
// modes. Results: dist/g4-results/<mock|real>-<ts>/. The extension runs from source (--dev,
// the default; needs `pnpm run build:vscode`) or from a VSIX, always with the SEA core (`pnpm run build:sea`) and the
// web-ui build (`pnpm run build:web`). Not part of `pnpm test`: it needs a GUI.
//
// On success VS Code and the core are closed. On a driver failure the driver stops, leaves VS Code, the core and every
// file as they are, prints how to clean up, and exits 1.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { repoHash } from '../../packages/core/src/util/paths.ts';
import { TESTIDS } from '../../packages/web-ui/src/testids.ts';
import { prepareSampleRepo } from '../g1/task.mjs';
import { cleanupInstructions, clickAnsweringPermissions } from '../g2/driver-logic.mjs';
import { writeG4MockHome } from '../g2/mock-home.mjs';
import { IDES, killTree, launchVsCode, SEA_CORE, vscodeWindow } from '../g2/vscode-launch.mjs';
import { openBoard, runPaletteCommand, tid } from '../g2/webview.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const USAGE = 'Usage: node scripts/g4/run-g4.mjs (--mock | --real) [--dev | --vsix <file>] [--ide-path <Code.exe>]';

const TASK_TITLE = 'G4: two notes, continued after main_repo_modified';
const TASK_DESCRIPTION = 'Write src/note.txt (S1) and src/other.txt (S2) in parallel.';
/** The real run's task: small, two independent subtasks, one per agent, with tests (`npm test`, verify `node --test`). */
const REAL_TASK_TITLE = 'G4: add clamp and slugify with unit tests';
const REAL_TASK_DESCRIPTION = `Plan must split the work into exactly 2 independent subtasks (dependsOn: [] for both) with non-overlapping file paths:
- Subtask S1 (preferredAgent: "claude"): implement clamp(value, min, max) in src/clamp.js and tests in test/clamp.test.js.
- Subtask S2 (preferredAgent: "9router"): implement slugify(text) in src/slugify.js and tests in test/slugify.test.js.

Run the tests with the plain command \`npm test\` only; other commands may be refused. Code and tests must follow every rule in docs/CONVENTIONS.md; reference that file in each subtask's acceptance criteria.

Behaviour of clamp(value, min, max): returns value limited to the closed range [min, max]. Throws a TypeError if any argument is not a finite number, and a RangeError if min > max.

Behaviour of slugify(text): lowercases the text, replaces every run of characters other than ASCII letters and digits with a single "-", and removes leading and trailing "-". Throws a TypeError if text is not a string.

Reviewers must check every behaviour rule above and every rule in docs/CONVENTIONS.md, and return request_changes for any criterion that is not met.`;
/** Waits (ms) per mode: real agents plan, implement and review for minutes. */
const WAITS = {
  mock: { live: 120_000, failed: 60_000, review: 180_000, completed: 60_000 },
  real: { live: 30 * 60_000, failed: 30 * 60_000, review: 60 * 60_000, completed: 2 * 60_000 },
};
/** --real: when set, `node $G4_9ROUTER_CLI --check` must exit 0 before VS Code starts (prints nothing of the config). */
const NINEROUTER_CLI = process.env.G4_9ROUTER_CLI;
const STEPS = ['plan', 'approve', 'implement', 'integrate', 'result'];
/** Three parallel runs: S1's review runs while S2's implement run still sleeps. */
const ORCHESTRATION = {
  mode: 'auto',
  maxParallelRuns: 3,
  maxReviewRounds: 2,
  maxIntegrationFixes: 1,
  requireDifferentReviewer: true,
};

let values;
try {
  ({ values } = parseArgs({
    options: {
      mock: { type: 'boolean', default: false },
      real: { type: 'boolean', default: false },
      dev: { type: 'boolean', default: false },
      vsix: { type: 'string' },
      'ide-path': { type: 'string' },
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
if (values.mock === values.real) {
  console.error(`pass exactly one of --mock and --real\n${USAGE}`);
  process.exit(2);
}
const mode = values.mock ? 'mock' : 'real';
const waits = WAITS[mode];
if (values.vsix && values.dev) {
  console.error(`--vsix and --dev are exclusive\n${USAGE}`);
  process.exit(2);
}
const ide = IDES.vscode;
const ideExe = path.resolve(values['ide-path'] ?? ide.exe);
const vsix = values.vsix ? path.resolve(values.vsix) : undefined;
const required = [
  [ideExe, 'VS Code executable (pass --ide-path)'],
  [SEA_CORE, 'SEA core (pnpm run build:sea)'],
  [path.join(root, 'packages', 'web-ui', 'dist', 'index.html'), 'web-ui build (pnpm run build:web)'],
  ...(vsix
    ? [[vsix, 'VSIX']]
    : [[path.join(root, 'packages', 'vscode', 'dist', 'extension.cjs'), 'VS Code extension build (pnpm run build:vscode)']]),
];
for (const [file, what] of required) {
  if (!existsSync(file)) {
    console.error(`${what} not found: ${file}`);
    process.exit(1);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const startedAt = Date.now();
const log = (msg) => console.log(`[g4 +${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${msg}`);

// ---------------------------------------------------------------------------------------------------------------
// 1. Mock home, sample repo, VS Code
// ---------------------------------------------------------------------------------------------------------------
const stamp = `${mode}-${Date.now()}`;
const resultsDir = path.join(root, 'dist', 'g4-results', stamp);
mkdirSync(resultsDir, { recursive: true });
const tmpRoot = path.join(os.tmpdir(), `orchestra-g4-${stamp}`);
mkdirSync(tmpRoot, { recursive: true });
let mockHome;
if (mode === 'mock') {
  ({ home: mockHome } = writeG4MockHome(path.join(tmpRoot, 'orchestra-home')));
  log(`Mock ORCHESTRA_HOME: ${mockHome} (scenario g4)`);
} else if (NINEROUTER_CLI) {
  // The router's /v1/models sometimes answers slowly on the first call: up to three tries.
  let check;
  for (let attempt = 1; attempt <= 3; attempt++) {
    check = spawnSync(process.execPath, [NINEROUTER_CLI, '--check'], { stdio: 'ignore', timeout: 60_000 });
    if (check.status === 0) break;
    log(`9router check attempt ${attempt} exited ${check.status ?? check.signal}`);
  }
  if (check.status !== 0) {
    console.error(`9router check failed (node ${NINEROUTER_CLI} --check exited ${check.status ?? check.signal})`);
    process.exit(1);
  }
  log('9router check passed.');
}
const dataHome = mockHome ?? process.env.ORCHESTRA_HOME ?? path.join(os.homedir(), '.orchestra');
log(`ORCHESTRA_HOME: ${dataHome} (${mode})`);

const repo = prepareSampleRepo({ config: { orchestration: ORCHESTRATION }, ...(mockHome ? { home: mockHome } : {}) });
const hash = repoHash(repo.path);
const dbPath = path.join(dataHome, 'repos', hash, 'orchestra.db');
log(`Sample repo: ${repo.path} (hash ${hash})`);

log(`Launching ${ide.appName}`);
const { app, idePid } = await launchVsCode({
  ideExe,
  profileDir: tmpRoot,
  repoPath: repo.path,
  vsix,
  corePath: SEA_CORE,
  orchestraHome: mockHome,
  log,
});

let page;
let shot = 0;
const screenshots = [];
const screenshot = async (name) => {
  const file = path.join(resultsDir, `${String(++shot).padStart(2, '0')}-${name}.png`);
  await page.screenshot({ path: file }).catch((err) => log(`screenshot ${name} failed: ${err.message}`));
  screenshots.push(file);
  return file;
};

let taskId;
/** What the driver saw on the board and the detail screen, in run.json. */
const observed = {};
let failure;

try {
  page = await vscodeWindow(app, path.join(resultsDir, 'console.log'));
  log(`Window: ${await page.title()}`);
  await sleep(3_000);
  let frame = await openBoard(page, log);
  log('Board frame found.');
  await screenshot('board');

  const loc = (selector) => frame.locator(selector).first();
  const visible = (selector) => loc(selector).isVisible().catch(() => false);
  const rawClick = (selector, timeout = 10_000) => loc(selector).click({ timeout });
  /** Real agents may ask before a command: answered with "Allow once", as in G2/G3. Never shown with --mock. */
  const permissions = [];
  observed.permissions = permissions;
  const answerPermission = async () => {
    if (!(await visible(tid(TESTIDS.permissionAllowOnce)))) return false;
    const prompt = ((await frame.locator(tid(TESTIDS.permissionPrompt)).first().locator('xpath=../..').textContent().catch(() => '')) ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    await screenshot(`permission-${permissions.length + 1}`);
    await rawClick(tid(TESTIDS.permissionAllowOnce)).catch((err) => log(`permission click failed: ${err.message}`));
    permissions.push(prompt);
    log(`Permission answered with Allow once: ${prompt.slice(0, 160)}`);
    await sleep(500);
    return true;
  };
  const click = (selector) => clickAnsweringPermissions({ answerPermission, rawClick }, selector);
  const text = async (selector) =>
    ((await loc(selector).textContent({ timeout: 2_000 }).catch(() => null)) ?? '').replace(/\s+/g, ' ').trim();

  /** Polls `probe` every 250 ms until it returns a truthy value; throws `what` after `timeoutMs`. */
  const waitFor = async (what, timeoutMs, probe) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (page.isClosed() || frame.isDetached()) throw new Error('the VS Code window or the board webview went away');
      await answerPermission();
      const value = await probe();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs / 1000} s waiting for ${what}`);
      await sleep(250);
    }
  };

  // -------------------------------------------------------------------------------------------------------------
  // 2. Create the task from the board
  // -------------------------------------------------------------------------------------------------------------
  await click(tid(TESTIDS.newTaskButton));
  await loc(tid(TESTIDS.taskTitleInput)).fill(mode === 'real' ? REAL_TASK_TITLE : TASK_TITLE);
  await loc(tid(TESTIDS.taskDescriptionInput)).fill(mode === 'real' ? REAL_TASK_DESCRIPTION : TASK_DESCRIPTION);
  await click(tid(TESTIDS.taskModeOption('auto')));
  await screenshot('create-form');
  await click(tid(TESTIDS.taskCreateSubmit));
  await loc(tid(TESTIDS.taskTitleInput)).waitFor({ state: 'detached', timeout: 30_000 });
  log('Task submitted.');

  await click(tid(TESTIDS.navTab('board')));
  const firstCard = frame.locator('[data-testid^="taskCard-"]').first();
  await firstCard.waitFor({ state: 'visible', timeout: 30_000 });
  taskId = (await firstCard.getAttribute('data-testid')).slice('taskCard-'.length);
  log(`Task ${taskId}`);
  const card = tid(TESTIDS.taskCard(taskId));
  const inCard = (id) => `${card} ${tid(id)}`;
  const taskState = () => text(inCard(TESTIDS.taskState));
  const subtaskState = (key) => text(inCard(TESTIDS.subtaskState(key)));
  const subtaskLast = (key) => text(inCard(TESTIDS.subtaskLast(key)));
  const stepBar = async () => {
    const bar = {};
    for (const step of STEPS) {
      bar[step] = (await loc(tid(TESTIDS.taskStep(taskId, step))).getAttribute('data-status', { timeout: 2_000 }).catch(() => null)) ?? 'missing';
    }
    return bar;
  };
  const expectStep = (bar, step, status, when) => {
    const want = Object.fromEntries(STEPS.map((s, i) => [s, s === step ? status : i < STEPS.indexOf(step) ? 'done' : 'todo']));
    if (JSON.stringify(bar) !== JSON.stringify(want)) {
      throw new Error(`step bar ${when}: ${JSON.stringify(bar)}, expected ${JSON.stringify(want)}`);
    }
  };
  /** Fails when the task reached a state the scenario does not expect at this point. */
  const notIn = async (states, when) => {
    const state = await taskState();
    if (states.includes(state)) throw new Error(`task ${taskId} is ${state} ${when}`);
    return state;
  };

  // -------------------------------------------------------------------------------------------------------------
  // 3. Live progress, then break the task by editing the main repo while S2's implement run still works
  // -------------------------------------------------------------------------------------------------------------
  // Mock: S1 merged while S2's implement run sleeps. Real: the task runs, a subtask card shows its last activity and a
  // subtask still implements (which subtask finishes first is up to the agents).
  const liveWhat =
    mode === 'mock'
      ? 'a last activity on a subtask card, S1 merged and S2 still working'
      : 'the task running with a last activity on a subtask card and a subtask still implementing';
  const live = await waitFor(liveWhat, waits.live, async () => {
    const state = await notIn(['failed', 'cancelled', 'awaiting_user_review', 'completed'], 'before README.md was edited');
    const [s1, s2, last1, last2] = await Promise.all([subtaskState('S1'), subtaskState('S2'), subtaskLast('S1'), subtaskLast('S2')]);
    if (!(last1 || last2)) return null;
    if (mode === 'mock' ? s1 !== 'merged' || s2 !== 'in_progress' : state !== 'running' || ![s1, s2].includes('in_progress')) return null;
    return { s1, s2, last: { S1: last1, S2: last2 } };
  });
  observed.live = { ...live, stepBar: await stepBar() };
  log(`Live board: S1 ${live.s1}, S2 ${live.s2}; last activity S1 "${live.last.S1}", S2 "${live.last.S2}"`);
  expectStep(observed.live.stepBar, 'implement', 'current', 'while running');
  await screenshot('board-live');

  appendFileSync(path.join(repo.path, 'README.md'), 'edited by the G4 driver\n');
  observed.readmeEditedAt = new Date().toISOString();
  log('Appended a line to README.md in the main repo.');

  await waitFor('the failed card with Continue', waits.failed, async () => {
    const state = await notIn(['awaiting_user_review', 'completed', 'cancelled'], 'after README.md was edited (the edit came too late)');
    return state === 'failed' && (await visible(inCard(TESTIDS.taskContinue(taskId))));
  });
  observed.failed = { reason: await text(inCard(TESTIDS.taskFailedReason(taskId))), stepBar: await stepBar() };
  log(`Task failed: "${observed.failed.reason}"`);
  expectStep(observed.failed.stepBar, 'implement', 'failed', 'after the failure');
  await screenshot('failed');

  repo.git(['checkout', '--', 'README.md']);
  const porcelain = repo.git(['status', '--porcelain']);
  if (porcelain) throw new Error(`main repo not clean after git checkout -- README.md: ${porcelain}`);
  log('Undid the README.md edit (git checkout -- README.md).');

  // -------------------------------------------------------------------------------------------------------------
  // 4. Continue, confirm the main repo, run to the review
  // -------------------------------------------------------------------------------------------------------------
  await click(inCard(TESTIDS.taskContinue(taskId)));
  await loc(tid(TESTIDS.continueConfirm)).waitFor({ state: 'visible', timeout: 15_000 });
  const changedFiles = [];
  for (let i = 0; await visible(tid(TESTIDS.continueChangedFile(i))); i++) changedFiles.push(await text(tid(TESTIDS.continueChangedFile(i))));
  observed.continueDialog = { changedFiles };
  log(`Continue dialog lists the changed files: ${changedFiles.join(', ') || '(none)'}`);
  await screenshot('continue-dialog');
  if (!changedFiles.includes('README.md')) throw new Error(`the Continue dialog does not list README.md: ${JSON.stringify(changedFiles)}`);
  await click(tid(TESTIDS.continueConfirm));
  await loc(tid(TESTIDS.continueDialog)).waitFor({ state: 'detached', timeout: 15_000 });
  log('Confirmed Continue.');

  let lastState = '';
  await waitFor('awaiting_user_review after the continue', waits.review, async () => {
    const state = await notIn(['failed', 'cancelled', 'completed'], 'after the continue');
    if (state && state !== lastState) {
      log(`Task state: ${state}`);
      lastState = state;
    }
    return state === 'awaiting_user_review';
  });
  observed.review = { stepBar: await stepBar() };
  expectStep(observed.review.stepBar, 'result', 'current', 'at awaiting_user_review');
  await screenshot('board-review');

  /** Opens the task's detail screen from its card and checks the tool-call log and review of both subtasks. */
  const checkDetail = async (when) => {
    await click(tid(TESTIDS.navTab('board')));
    // Near the card's top-left corner: a click in the middle can land on a subtask row, which keeps its clicks to
    // itself (stopPropagation) and does not open the detail screen. Real cards are tall enough for that.
    await answerPermission();
    await loc(card).click({ position: { x: 12, y: 12 }, timeout: 10_000 });
    await loc(tid(TESTIDS.taskDetail)).waitFor({ state: 'visible', timeout: 15_000 });
    const tools = (key) => frame.locator(`${tid(TESTIDS.subtaskBlock(key))} ${tid(TESTIDS.activityItem)}[data-kind="tool"]`);
    const counts = await waitFor(`tool-call log lines of S1 and S2 on the detail screen ${when}`, 20_000, async () => {
      const [s1, s2] = await Promise.all([tools('S1').count(), tools('S2').count()]);
      return s1 > 0 && s2 > 0 ? { S1: s1, S2: s2 } : null;
    });
    const reviews = {
      S1: await visible(tid(TESTIDS.subtaskReview('S1'))),
      S2: await visible(tid(TESTIDS.subtaskReview('S2'))),
    };
    const planning = await visible(tid(TESTIDS.planningBlock));
    log(`Detail ${when}: tool lines S1 ${counts.S1}, S2 ${counts.S2}; reviews S1 ${reviews.S1}, S2 ${reviews.S2}; plan block ${planning}`);
    if (!reviews.S1 || !reviews.S2 || !planning) {
      throw new Error(`detail screen ${when} misses the plan or a review: ${JSON.stringify({ planning, reviews })}`);
    }
    return { toolLines: counts, reviews, planning };
  };

  observed.detail = await checkDetail('at awaiting_user_review');
  await screenshot('detail');

  await click(tid(TESTIDS.openResult));
  await click(tid(TESTIDS.reviewKeepBranch));
  log('Clicked Keep branch.');
  await click(tid(TESTIDS.navTab('board')));
  await waitFor('completed after Keep branch', waits.completed, async () => (await taskState()) === 'completed');
  log('Task state: completed');
  await screenshot('completed');

  // -------------------------------------------------------------------------------------------------------------
  // 5. Reload the window: the board and the detail screen come back from the core
  // -------------------------------------------------------------------------------------------------------------
  log('Reloading the window (Developer: Reload Window)...');
  if (!(await runPaletteCommand(page, 'Developer: Reload Window'))) throw new Error('could not run Developer: Reload Window');
  await sleep(3_000);
  await page.locator('.monaco-workbench').waitFor({ state: 'visible', timeout: 120_000 });
  await sleep(3_000);
  frame = await openBoard(page, log);
  await loc(card).waitFor({ state: 'visible', timeout: 30_000 });
  const reloaded = await waitFor('the step bar and the last activity of both subtasks after the reload', 30_000, async () => {
    const [state, last1, last2] = await Promise.all([taskState(), subtaskLast('S1'), subtaskLast('S2')]);
    return state === 'completed' && last1 && last2 ? { state, last: { S1: last1, S2: last2 } } : null;
  });
  observed.afterReload = { ...reloaded, stepBar: await stepBar() };
  log(`After the reload: ${reloaded.state}; last activity S1 "${reloaded.last.S1}", S2 "${reloaded.last.S2}"`);
  expectStep(observed.afterReload.stepBar, 'result', 'current', 'after the reload');
  await screenshot('board-after-reload');
  observed.afterReload.detail = await checkDetail('after the reload');
  await screenshot('detail-after-reload');
} catch (err) {
  failure = err instanceof Error ? err : new Error(String(err));
  log(`Driver error: ${failure.message}`);
  if (page && !page.isClosed()) await screenshot('error');
}

const corePid = (() => {
  try {
    return JSON.parse(readFileSync(path.join(repo.path, '.orchestra', 'core.lock'), 'utf8')).pid;
  } catch {
    return undefined;
  }
})();

if (!failure) {
  log('Closing VS Code...');
  await Promise.race([app.close().catch(() => {}), sleep(20_000)]);
  killTree(idePid);
}

// ---------------------------------------------------------------------------------------------------------------
// 6. run.json, then grade with evidence.mjs (read-only on the DB and the repo)
// ---------------------------------------------------------------------------------------------------------------
const summary = {
  mode,
  ide: ide.appName,
  ideExe,
  extension: vsix ?? 'dev',
  repo: repo.path,
  repoHash: hash,
  dataHome,
  db: dbPath,
  taskId: taskId ?? null,
  observed,
  screenshots,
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
console.log(`Task:        ${taskId ?? '(none)'}`);
console.log(`Results:     ${resultsDir}`);
if (failure) console.log(`Driver:      FAILED (${failure.message})`);
console.log('');

let evidenceCode = 1;
if (existsSync(dbPath)) {
  const args = [path.join(root, 'scripts', 'g4', 'evidence.mjs'), repo.path, '--out', path.join(resultsDir, 'evidence.json')];
  if (taskId) args.push('--task', taskId);
  log(`Grading: node ${args.join(' ')}`);
  const child = spawn(process.execPath, args, {
    env: { ...process.env, ORCHESTRA_HOME: dataHome },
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
  // Keep VS Code, the core and the state as they are; drop Playwright's exit handlers so VS Code survives the driver.
  for (const signal of ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP']) process.removeAllListeners(signal);
  console.log('');
  console.log(`G4 FAIL: the driver stopped (${failure.message}).`);
  console.log(cleanupInstructions({ platform: process.platform, idePid, corePid, tmpRoot, repoPath: repo.path }));
  process.exit(1);
}

if (corePid) {
  log(`Stopping the core started by the extension (pid ${corePid}).`);
  killTree(corePid);
}
let evidence;
try {
  evidence = JSON.parse(readFileSync(path.join(resultsDir, 'evidence.json'), 'utf8'));
} catch {
  evidence = undefined;
}
const pass = evidenceCode === 0 && evidence?.pass === true;
console.log(`G4 ${pass ? 'PASS' : 'FAIL'} ${evidence ? `${evidence.passed}/${evidence.total}` : '(no evidence.json)'}`);
process.exit(pass ? 0 : 1);
