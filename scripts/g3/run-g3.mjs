// G3 driver (spec 2026-11-18-p3-g3-design.md §5.7): one core shared by IntelliJ IDEA and VS Code on one sample repo.
// The task is created in IntelliJ (step mode), its plan approved in VS Code, every permission question answered with
// "Allow once" in IntelliJ, a diff opened in IntelliJ (native DiffManager) and keep_branch clicked in IntelliJ, while
// the driver watches the task appear and change state on the VS Code board without a reload. Every click goes through
// a web-ui data-testid: Playwright `_electron` for VS Code, `chromium.connectOverCDP` for the board's JCEF page.
//
//   node scripts/g3/run-g3.mjs [--mock] [--ide-path <Code.exe>] [--vsix <file>]
//
// Needs `pnpm run build:web`, `pnpm run build:sea` and (without --vsix) `pnpm run build:vscode`. Both IDEs use the
// SEA core of this branch and the same ORCHESTRA_HOME: a temp one with the mock agents `9router` and `agy`
// (e2e/fixtures/scenarios/g3-ide) with --mock, the user's real ~/.orchestra otherwise (real 9router and agy, the
// G3_PARTNER of e2e/helpers/g3-task.ts: ask the user first). IntelliJ runs from `gradlew runIdeForG3` in a temp
// sandbox. Not part of `pnpm test`.
//
// Recovery rules as in G2: Retry at most once per failed subtask, Resume at most twice on a budget pause, both in
// run.json; never Skip or Reassign. On a driver failure everything (IDEs, core, files) is left as it is and the
// script exits 1. On success the IDEs and the core are closed; no file is ever deleted.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { repoHash } from '../../packages/core/src/util/paths.ts';
import { TESTIDS } from '../../packages/web-ui/src/testids.ts';
import { buildG3RepoConfig, TASK_DESCRIPTION, TASK_MODE, TASK_TITLE } from '../../e2e/helpers/g3-task.ts';
import { prepareSampleRepo } from '../g1/task.mjs';
import { lastEventSeq, subtaskEventsSince, taskStateEventsSince } from '../g2/core-db.mjs';
import {
  budgetResumeStep,
  clickAnsweringPermissions,
  MAX_BUDGET_RESUMES,
  pendingPause,
  pollResumeAccepted,
  pollRetryAccepted,
  retryStep,
} from '../g2/driver-logic.mjs';
import { writeG3MockHome } from '../g2/mock-home.mjs';
import { IDES, killTree, launchVsCode, SEA_CORE, vscodeWindow } from '../g2/vscode-launch.mjs';
import { openBoard, tid } from '../g2/webview.mjs';
import { clickPermission, liveUpdateSeen } from './driver-logic.mjs';
import { captureWindow, ideProductName, intellijPids, launchIntelliJ, readIdeaLog } from './intellij-launch.mjs';
import { connectBoard, freePort } from './jcef.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const USAGE = 'Usage: node scripts/g3/run-g3.mjs [--mock] [--ide-path <VS Code executable>] [--vsix <file>]';
const DIFF_LOG_LINE = 'Orchestra: opened diff';
const DIFF_TIMEOUT_MS = 120_000;

let values;
try {
  ({ values } = parseArgs({
    options: {
      mock: { type: 'boolean', default: false },
      'ide-path': { type: 'string' },
      vsix: { type: 'string' },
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

const vscode = IDES.vscode;
const ideExe = path.resolve(values['ide-path'] ?? vscode.exe);
const vsix = values.vsix ? path.resolve(values.vsix) : undefined;
const required = [
  [ideExe, 'VS Code executable (pass --ide-path)'],
  [SEA_CORE, 'SEA core (pnpm run build:sea)'],
  [path.join(root, 'packages', 'web-ui', 'dist', 'index.html'), 'web-ui build (pnpm run build:web)'],
  ...(vsix ? [[vsix, 'VSIX']] : [[path.join(root, 'packages', 'vscode', 'dist', 'extension.cjs'), 'VS Code extension build (pnpm run build:vscode)']]),
];
for (const [file, what] of required) {
  if (!existsSync(file)) {
    console.error(`${what} not found: ${file}`);
    process.exit(1);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const startedAt = Date.now();
const log = (msg) => console.log(`[g3 +${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${msg}`);
const message = (err) => (err instanceof Error ? err.message.split('\n')[0] : String(err));

// ---------------------------------------------------------------------------------------------------------------
// 1. Sample repo, data dir
// ---------------------------------------------------------------------------------------------------------------
const stamp = `${values.mock ? 'mock' : 'real'}-${Date.now()}`;
const resultsDir = path.join(root, 'dist', 'g3-results', stamp);
mkdirSync(resultsDir, { recursive: true });
const tmpRoot = path.join(os.tmpdir(), `orchestra-g3-${stamp}`);
mkdirSync(tmpRoot, { recursive: true });

let mockHome;
if (values.mock) {
  ({ home: mockHome } = writeG3MockHome(path.join(tmpRoot, 'orchestra-home')));
  log(`Mock ORCHESTRA_HOME: ${mockHome} (scenario g3-ide)`);
}
const dataHome = mockHome ?? process.env.ORCHESTRA_HOME ?? path.join(os.homedir(), '.orchestra');
const coreEnv = mockHome ? { ORCHESTRA_HOME: mockHome } : {};

const repo = prepareSampleRepo({ config: buildG3RepoConfig(), ...(mockHome ? { home: mockHome } : {}) });
// IntelliJ writes its project files to .idea/ in the repo it opens. A local exclude (not a committed .gitignore, so
// the repo content is the same as in G1/G2) keeps them out of `git status` for criterion repo-clean.
appendFileSync(path.join(repo.path, '.git', 'info', 'exclude'), '\n# IntelliJ project files (G3 driver)\n.idea/\n');
const hash = repoHash(repo.path);
const dbPath = path.join(dataHome, 'repos', hash, 'orchestra.db');
log(`Sample repo: ${repo.path} (hash ${hash})`);

// ---------------------------------------------------------------------------------------------------------------
// 2. IntelliJ first (it starts the core), then VS Code on the same repo, core and ORCHESTRA_HOME
// ---------------------------------------------------------------------------------------------------------------
const sandboxDir = path.join(tmpRoot, 'idea-sandbox');
const jcefPort = await freePort();
const intellij = await launchIntelliJ({
  repo: repo.path,
  sandboxDir,
  jcefPort,
  corePath: SEA_CORE,
  coreEnv,
  env: { ...process.env, ...coreEnv },
  log,
});
const ideaLog = intellij.ideaLog;
const intellijAlive = () => intellij.proc.exitCode === null && intellij.proc.signalCode === null;

let jbBrowser;
let jb;
let app;
let vscodePid;
let page;
let vs;
let intellijName;
let taskId;
let shot = 0;
const permissions = [];
/** Questions that went away before the driver clicked them: answered in another client (or timed out). */
const answeredElsewhere = [];
/** @type {Array<{ key: string; clickedAt: string; accepted: boolean }>} */
const retried = [];
/** @type {Array<{ metric: string; current?: number; limit?: number; newLimit: number }>} */
const budgetResumes = [];
const watch = { timeOriginAtStart: undefined, timeOriginAtEnd: undefined, states: [] };
let diff;
let failure;

/** Screenshot of the VS Code window (`vs`) or of the IntelliJ board page (`jb`, over CDP). */
const screenshot = async (where, name) => {
  const target = where === 'vs' ? page : jb;
  const file = path.join(resultsDir, `${String(++shot).padStart(2, '0')}-${where}-${name}.png`);
  if (!target) return undefined;
  await target.screenshot({ path: file, timeout: 15_000 }).catch((err) => log(`screenshot ${where} ${name} failed: ${message(err)}`));
  return file;
};

try {
  log(`Waiting for the IntelliJ board on JCEF port ${jcefPort} (first start downloads nothing but takes a while)...`);
  ({ browser: jbBrowser, page: jb } = await connectBoard(jcefPort, { alive: intellijAlive, log }));
  jb.on('pageerror', (err) => writeFileSync(path.join(resultsDir, 'jcef-console.log'), `[pageerror] ${err.message}\n`, { flag: 'a' }));
  for (const until = Date.now() + 60_000; !intellijName && Date.now() < until; await sleep(1_000)) {
    intellijName = ideProductName(readIdeaLog(ideaLog)) ?? undefined;
  }
  if (!intellijName) throw new Error(`no "IDE: <name> (build #…)" line in ${ideaLog}`);
  log(`IntelliJ board up (${intellijName}).`);
  await screenshot('jb', 'board');

  ({ app, idePid: vscodePid } = await launchVsCode({
    ideExe,
    profileDir: path.join(tmpRoot, 'vscode'),
    repoPath: repo.path,
    vsix,
    corePath: SEA_CORE,
    orchestraHome: mockHome,
    log,
  }));
  page = await vscodeWindow(app, path.join(resultsDir, 'vscode-console.log'));
  await sleep(3_000);
  vs = await openBoard(page, log);
  watch.timeOriginAtStart = await vs.evaluate(() => performance.timeOrigin);
  log('VS Code board up.');
  await screenshot('vs', 'board');

  // -------------------------------------------------------------------------------------------------------------
  // 3. Create the task in IntelliJ
  // -------------------------------------------------------------------------------------------------------------
  const visible = async (selector) => {
    try {
      return await jb.locator(selector).first().isVisible();
    } catch {
      return false;
    }
  };
  const rawClick = (selector, timeout = 10_000) => jb.locator(selector).first().click({ timeout });

  /** Answers a pending permission question on the IntelliJ board with "Allow once". */
  const answerPermission = async () => {
    if (!(await visible(tid(TESTIDS.permissionAllowOnce)))) return false;
    const text = ((await jb.locator(tid(TESTIDS.permissionPrompt)).first().locator('xpath=../..').textContent().catch(() => '')) ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    await screenshot('jb', `permission-${permissions.length + 1}`);
    const outcome = await clickPermission({
      click: () => rawClick(tid(TESTIDS.permissionAllowOnce), 5_000),
      stillShown: () => visible(tid(TESTIDS.permissionAllowOnce)),
    });
    if (outcome === 'gone') {
      answeredElsewhere.push(text);
      log(`IntelliJ: permission question was answered elsewhere before the driver clicked (not by the driver): ${text.slice(0, 160)}`);
      return false;
    }
    permissions.push(text);
    log(`IntelliJ: permission answered with Allow once: ${text.slice(0, 160)}`);
    await sleep(500);
    return true;
  };
  const click = (selector) => clickAnsweringPermissions({ answerPermission, rawClick }, selector);

  await click(tid(TESTIDS.newTaskButton));
  await jb.locator(tid(TESTIDS.taskTitleInput)).fill(TASK_TITLE);
  await jb.locator(tid(TESTIDS.taskDescriptionInput)).fill(TASK_DESCRIPTION);
  await click(tid(TESTIDS.taskModeOption(TASK_MODE)));
  await screenshot('jb', 'create-form');
  await click(tid(TESTIDS.taskCreateSubmit));
  await jb.locator(tid(TESTIDS.taskTitleInput)).waitFor({ state: 'detached', timeout: 30_000 });
  await click(tid(TESTIDS.navTab('board')));
  const jbCard = jb.locator('[data-testid^="taskCard-"]').first();
  await jbCard.waitFor({ state: 'visible', timeout: 30_000 });
  taskId = (await jbCard.getAttribute('data-testid')).slice('taskCard-'.length);
  log(`IntelliJ: created task ${taskId} (${TASK_MODE} mode)`);

  const cardSel = tid(TESTIDS.taskCard(taskId));
  const stateIn = async (target) =>
    ((await target.locator(`${cardSel} ${tid(TESTIDS.taskState)}`).first().textContent({ timeout: 2_000 }).catch(() => null)) ?? '').trim();

  /** Reads the task card on the VS Code board (never reloading it) and records each new state. */
  const observeVsCode = async () => {
    const state = await stateIn(vs);
    if (state && state !== watch.states.at(-1)) {
      watch.states.push(state);
      log(`VS Code board: task ${taskId} shows ${state}`);
      await screenshot('vs', `state-${watch.states.length}-${state}`);
    }
  };
  for (const until = Date.now() + 30_000; watch.states.length === 0; await sleep(500)) {
    if (Date.now() > until) throw new Error(`task ${taskId} did not appear on the VS Code board within 30 s`);
    await observeVsCode();
  }

  // -------------------------------------------------------------------------------------------------------------
  // 4. Drive the task: plan approval in VS Code; permissions, retry, resume, diff, keep_branch in IntelliJ
  // -------------------------------------------------------------------------------------------------------------
  /** Card click opens the detail screen once task.get answers (P4.11): wait for it before going to `screen`. */
  const openTaskScreen = async (screen) => {
    await click(tid(TESTIDS.navTab('board')));
    await click(cardSel);
    await jb.locator(tid(TESTIDS.taskDetail)).first().waitFor({ state: 'visible', timeout: 15_000 });
    await click(tid(TESTIDS.navTab(screen)));
  };
  const lastSeq = () => {
    try {
      return lastEventSeq(dbPath, taskId);
    } catch (err) {
      log(`Could not read the last event seq (using 0): ${message(err)}`);
      return 0;
    }
  };

  const handleFailedSubtasks = async () => {
    const buttons = jb.locator('[data-testid^="subtaskRetry-"]');
    const n = await buttons.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const button = buttons.nth(i);
      if (!(await button.isVisible().catch(() => false))) continue;
      const key = (await button.getAttribute('data-testid')).slice('subtaskRetry-'.length);
      const step = retryStep(retried, key);
      if (step.action === 'stop') {
        await screenshot('jb', `failed-again-${key}`);
        throw new Error(step.reason);
      }
      await answerPermission();
      await screenshot('jb', `retry-${key}`);
      const sinceSeq = lastSeq();
      await button.click({ timeout: 10_000 });
      const entry = { key, clickedAt: new Date().toISOString(), accepted: false };
      retried.push(entry);
      log(`IntelliJ: subtask ${key} failed, clicked Retry (the one allowed retry)`);
      entry.accepted = await pollRetryAccepted({
        read: (since) => subtaskEventsSince(dbPath, taskId, since),
        key,
        sinceSeq,
        timeoutMs: 15_000,
        log,
        sleep,
      });
      if (!entry.accepted) throw new Error(`Retry of subtask ${key} was not accepted by the core within 15 s`);
    }
  };

  const resumedPauses = new Set();
  const handlePause = async () => {
    let pause;
    try {
      pause = pendingPause(taskStateEventsSince(dbPath, taskId, 0));
    } catch (err) {
      log(`Reading the core DB failed (will look again): ${message(err)}`);
      return;
    }
    if (!pause || resumedPauses.has(pause.seq)) return;
    const step = budgetResumeStep(budgetResumes, pause);
    if (step.action === 'stop') {
      await screenshot('jb', 'paused');
      throw new Error(step.reason);
    }
    await click(tid(TESTIDS.navTab('board')));
    const input = jb.locator(`${cardSel} ${tid(TESTIDS.taskBudgetInput)}`).first();
    await input.waitFor({ state: 'visible', timeout: 15_000 });
    const newLimit = Number(await input.inputValue());
    const n = budgetResumes.length + 1;
    await screenshot('jb', `budget-pause-${n}`);
    const sinceSeq = lastSeq();
    await click(`${cardSel} ${tid(TESTIDS.taskResume)}`);
    log(`IntelliJ: budget pause ${n}/${MAX_BUDGET_RESUMES} (${pause.metric} ${pause.current} of ${pause.limit}), clicked Resume with ${newLimit}`);
    const accepted = await pollResumeAccepted({
      read: (since) => taskStateEventsSince(dbPath, taskId, since),
      sinceSeq,
      timeoutMs: 15_000,
      log,
      sleep,
    });
    if (!accepted) throw new Error(`Resume after budget pause ${n} was not accepted by the core within 15 s`);
    budgetResumes.push({ metric: pause.metric, current: pause.current, limit: pause.limit, newLimit });
    resumedPauses.add(pause.seq);
  };

  /** Approves the plan on the VS Code board (card → detail screen → Plan tab → Approve), then goes back to the board. */
  const approveInVsCode = async () => {
    await vs.locator(tid(TESTIDS.navTab('board'))).first().click({ timeout: 10_000 });
    await vs.locator(cardSel).first().click({ timeout: 10_000 });
    await vs.locator(tid(TESTIDS.taskDetail)).first().waitFor({ state: 'visible', timeout: 15_000 });
    await vs.locator(tid(TESTIDS.navTab('plan'))).first().click({ timeout: 10_000 });
    await vs.locator(tid(TESTIDS.planApprove)).first().waitFor({ state: 'visible', timeout: 15_000 });
    await screenshot('vs', 'plan');
    await vs.locator(tid(TESTIDS.planApprove)).first().click({ timeout: 10_000 });
    log('VS Code: plan approved.');
    await vs.locator(tid(TESTIDS.navTab('board'))).first().click({ timeout: 10_000 });
  };

  /** Opens a diff from the IntelliJ result screen and waits for the plugin's idea.log line. */
  const openDiffInIntelliJ = async () => {
    const button = jb.locator('[data-testid^="diffOpen-"]').first();
    await button.waitFor({ state: 'visible', timeout: 15_000 });
    await screenshot('jb', 'result-review');
    const diffPath = (await button.getAttribute('data-testid')).slice('diffOpen-'.length);
    const before = readIdeaLog(ideaLog).split(DIFF_LOG_LINE).length;
    await button.click({ timeout: 10_000 });
    log(`IntelliJ: opened the diff of ${diffPath}`);
    // A fresh sandbox is still indexing: the diff can take most of a minute to show (seen ~45 s in a mock run).
    let line;
    for (const until = Date.now() + DIFF_TIMEOUT_MS; !line && Date.now() < until; await sleep(500)) {
      const text = readIdeaLog(ideaLog);
      if (text.split(DIFF_LOG_LINE).length > before) {
        line = text.split(/\r?\n/).filter((l) => l.includes(DIFF_LOG_LINE)).at(-1);
      }
    }
    if (!line) {
      throw new Error(`no "${DIFF_LOG_LINE}" line in ${ideaLog} within ${DIFF_TIMEOUT_MS / 1000} s of opening the diff of ${diffPath}`);
    }
    await sleep(2_000);
    const capture = captureWindow(intellijPids(sandboxDir), path.join(resultsDir, `${String(++shot).padStart(2, '0')}-jb-diff-window.png`));
    if ('error' in capture) log(`IntelliJ window capture failed (recorded, not graded): ${capture.error}`);
    else log(`IntelliJ window captured: ${capture.file}`);
    diff = { path: diffPath, logLine: line.slice(line.indexOf(DIFF_LOG_LINE)), windowCapture: capture };
    log(`idea.log: ${diff.logLine}`);
  };

  const deadline = Date.now() + (values.mock ? 15 : 120) * 60_000;
  let lastState = '';
  let lastRefresh = 0;
  let planApproved = false;
  for (;;) {
    if (Date.now() > deadline) throw new Error(`task ${taskId} did not finish in time (last state ${lastState})`);
    if (!intellijAlive() || jb.isClosed()) throw new Error('the IntelliJ sandbox or its board went away');
    if (page.isClosed() || vs.isDetached()) throw new Error('the VS Code window or its board webview went away');
    if (await answerPermission()) continue;
    await observeVsCode();

    const state = await stateIn(jb);
    if (state && state !== lastState) {
      log(`IntelliJ board: task state ${state}`);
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
      await approveInVsCode();
      planApproved = true;
      continue;
    }
    if (state === 'awaiting_user_review') {
      await openTaskScreen('result');
      await handleFailedSubtasks();
      await openDiffInIntelliJ();
      await click(tid(TESTIDS.reviewKeepBranch));
      log('IntelliJ: clicked keep_branch.');
      await click(tid(TESTIDS.navTab('board'))).catch(() => {});
      for (const until = Date.now() + 60_000; (await stateIn(jb)) !== 'completed'; await sleep(500)) {
        if (Date.now() > until) throw new Error(`task ${taskId} did not reach completed after keep_branch`);
        await answerPermission();
      }
      log('IntelliJ board: task state completed');
      break;
    }
    if (Date.now() - lastRefresh > 10_000) {
      lastRefresh = Date.now();
      try {
        await openTaskScreen('board');
      } catch (err) {
        log(`IntelliJ board refresh failed (will try again): ${message(err)}`);
      }
      await handleFailedSubtasks();
    }
    await sleep(500);
  }

  // The VS Code board catches up with the last state change without a reload.
  for (const until = Date.now() + 15_000; watch.states.at(-1) !== 'completed' && Date.now() < until; await sleep(500)) {
    await observeVsCode();
  }
  watch.timeOriginAtEnd = await vs.evaluate(() => performance.timeOrigin).catch(() => undefined);
  await screenshot('jb', 'completed');
  await screenshot('vs', 'completed');
} catch (err) {
  failure = err instanceof Error ? err : new Error(String(err));
  log(`Driver error: ${failure.message}`);
  if (jb && !jb.isClosed()) await screenshot('jb', 'error');
  if (page && !page.isClosed()) await screenshot('vs', 'error');
}

// ---------------------------------------------------------------------------------------------------------------
// 5. run.json, close the IDEs on success, grade with scripts/g3/evidence.mjs
// ---------------------------------------------------------------------------------------------------------------
const corePid = (() => {
  try {
    return JSON.parse(readFileSync(path.join(repo.path, '.orchestra', 'core.lock'), 'utf8')).pid;
  } catch {
    return undefined;
  }
})();
const ideaPids = intellijPids(sandboxDir);
const vscodeSawLiveUpdate = liveUpdateSeen(watch);
const runJson = path.join(resultsDir, 'run.json');
writeFileSync(
  runJson,
  `${JSON.stringify(
    {
      mock: values.mock,
      scenario: values.mock ? 'g3-ide' : null,
      repo: repo.path,
      repoHash: hash,
      dataHome,
      db: dbPath,
      taskId: taskId ?? null,
      intellijName: intellijName ?? null,
      vscodeName: vscode.appName,
      ideaLog,
      gradleLog: intellij.gradleLog,
      vscodeSawLiveUpdate,
      vscodeStates: watch.states,
      vscodeTimeOrigin: { start: watch.timeOriginAtStart ?? null, end: watch.timeOriginAtEnd ?? null },
      permissionsAnswered: permissions,
      permissionsAnsweredElsewhere: answeredElsewhere,
      retried,
      budgetResumes,
      diff: diff ?? null,
      driverError: failure?.message ?? null,
      pids: { vscode: vscodePid ?? null, intellij: ideaPids, gradle: intellij.proc.pid ?? null, core: corePid ?? null },
      leftRunning: Boolean(failure),
      tmpRoot,
      resultsDir,
    },
    null,
    2,
  )}\n`,
);

if (!failure) {
  log('Closing VS Code and IntelliJ...');
  await jbBrowser?.close().catch(() => {});
  await Promise.race([app?.close().catch(() => {}), sleep(20_000)]);
  killTree(vscodePid);
  for (const pid of ideaPids) killTree(pid);
  killTree(intellij.proc.pid);
}

console.log('');
console.log(`Repo:        ${repo.path}`);
console.log(`Repo hash:   ${hash}`);
console.log(`Task:        ${taskId ?? '(none)'}`);
console.log(`Results:     ${resultsDir} (screenshots, run.json)`);
console.log(`idea.log:    ${ideaLog}`);
console.log(`VS Code:     ${watch.states.join(' -> ') || '(task never seen)'}; live update ${vscodeSawLiveUpdate ? 'yes' : 'no'}`);
console.log(`Retries:     ${retried.length === 0 ? 'none' : retried.map((r) => r.key).join(', ')}`);
console.log(`Budget:      ${budgetResumes.length === 0 ? 'no budget resumes' : `${budgetResumes.length} resumes`}`);
if (failure) console.log(`Driver:      FAILED (${failure.message})`);
console.log('');

let evidenceCode = 1;
if (existsSync(dbPath) && intellijName) {
  const args = [
    path.join(root, 'scripts', 'g3', 'evidence.mjs'),
    repo.path,
    '--intellij-name',
    intellijName,
    '--vscode-name',
    vscode.appName,
    '--idea-log',
    ideaLog,
    '--run-json',
    runJson,
  ];
  log(`Grading: node ${args.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ')}`);
  const child = spawn(process.execPath, args, { env: { ...process.env, ORCHESTRA_HOME: dataHome }, stdio: ['ignore', 'pipe', 'pipe'] });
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
  console.error(existsSync(dbPath) ? 'IntelliJ product name unknown: not graded' : `Orchestra DB not found at ${dbPath}`);
}

if (failure) {
  // Leave both IDEs, the core and every file as they are. Playwright kills what it launched when this process exits;
  // drop its handlers so VS Code survives the driver.
  for (const signal of ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP']) process.removeAllListeners(signal);
  const kill = (pid) => (process.platform === 'win32' ? `taskkill /PID ${pid} /T /F` : `kill ${pid}`);
  console.log('');
  console.log(`G3 FAIL: the driver stopped (${failure.message}).`);
  console.log('Both IDEs, the core and all files were left as they are. The core keeps running the task: kill it to stop agents.');
  console.log(`  VS Code:  ${vscodePid ? kill(vscodePid) : 'close the window'}`);
  console.log(`  IntelliJ: ${ideaPids.length > 0 ? ideaPids.map(kill).join('; ') : 'close the window'} (Gradle: ${intellij.proc.pid ? kill(intellij.proc.pid) : '-'})`);
  console.log(`  core:     ${corePid ? kill(corePid) : 'no core.lock found'}`);
  console.log(`  files:    ${tmpRoot} (profiles, sandbox, mock home) and ${path.dirname(repo.path)} (sample repo)`);
  process.exit(1);
}

if (corePid) {
  log(`Stopping the core (pid ${corePid}).`);
  killTree(corePid);
}
const pass = evidenceCode === 0;
console.log(pass ? 'G3 PASS' : 'G3 FAIL');
process.exit(pass ? 0 : 1);
