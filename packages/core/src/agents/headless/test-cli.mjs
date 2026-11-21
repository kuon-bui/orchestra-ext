// Fake headless CLI for the HeadlessAdapter tests. Behaviour comes from env HEADLESS_TEST_MODE:
//   echo          prints {"type":"result","result":<prompt>,"source":...,"promptFile":...} and exits 0
//   chunks        prints a stream-json answer in several writes with pauses, the last line without a newline
//   exit1         prints a valid answer line, `boom` on stderr, exits 1
//   hang          prints nothing and sleeps 60 s
//   orphan        leaves a child holding stdout, prints an answer, exits 0 (child pid -> $HEADLESS_TEST_PID_FILE)
//   flaky         the first run (no file $HEADLESS_TEST_STATE_FILE yet) exits 3 without an answer, later runs echo
//   big           prints a lot of stdout and then sleeps 60 s
//   version       prints `test-cli 1.2.3`, exits 0 (never reads a prompt)
//   version-fail  prints `bad` on stderr, exits 2 (never reads a prompt)
// `--version` prints the version and exits 0 in any mode. Whenever a prompt is read (`--prompt <text>`,
// `--prompt-file <path>`, else stdin), the file $HEADLESS_TEST_PROMPT_MARKER is written, if set.
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const mode = process.env.HEADLESS_TEST_MODE ?? 'echo';
const argv = process.argv.slice(2);

function flag(name) {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

function line(obj) {
  return JSON.stringify(obj) + '\n';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function readPrompt() {
  let prompt;
  let source;
  if (flag('--prompt') !== undefined) {
    prompt = flag('--prompt');
    source = 'arg';
  } else if (flag('--prompt-file') !== undefined) {
    prompt = readFileSync(flag('--prompt-file'), 'utf8');
    source = 'file';
  } else {
    prompt = await readStdin();
    source = 'stdin';
  }
  if (process.env.HEADLESS_TEST_PROMPT_MARKER) writeFileSync(process.env.HEADLESS_TEST_PROMPT_MARKER, source);
  return { prompt, source };
}

if (mode === 'version' || argv.includes('--version')) {
  process.stdout.write('test-cli 1.2.3\n');
  process.exit(0);
}
if (mode === 'version-fail') {
  process.stderr.write('bad\n');
  process.exit(2);
}

const { prompt, source } = await readPrompt();

if (mode === 'echo') {
  process.stdout.write(
    line({ type: 'result', result: prompt, source, promptFile: flag('--prompt-file') ?? null }),
  );
} else if (mode === 'chunks') {
  process.stdout.write(line({ type: 'progress', n: 1 }));
  await sleep(30);
  process.stdout.write('{"type":"result","res');
  await sleep(30);
  process.stdout.write('ult":"câu trả lời chia nhỏ');
  await sleep(30);
  process.stdout.write(' ✓"}');
} else if (mode === 'exit1') {
  process.stdout.write(line({ type: 'result', result: 'partial answer' }));
  process.stderr.write('boom\n');
  process.exitCode = 1;
} else if (mode === 'hang') {
  await sleep(60_000);
} else if (mode === 'orphan') {
  // Detached on Windows only (see SPAWN_ORPHAN in agent-process.test.ts): on POSIX it stays in our process group.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
    stdio: ['ignore', 'inherit', 'ignore'],
    cwd: tmpdir(), // not the worktree: a live process would lock that directory on Windows
    detached: process.platform === 'win32',
  });
  child.unref();
  if (process.env.HEADLESS_TEST_PID_FILE) writeFileSync(process.env.HEADLESS_TEST_PID_FILE, String(child.pid));
  process.stdout.write(line({ type: 'result', result: 'orphan answer' }));
} else if (mode === 'flaky') {
  if (!existsSync(process.env.HEADLESS_TEST_STATE_FILE)) {
    writeFileSync(process.env.HEADLESS_TEST_STATE_FILE, '1');
    process.exitCode = 3;
  } else {
    process.stdout.write(line({ type: 'result', result: prompt }));
  }
} else if (mode === 'big') {
  for (let i = 0; i < 100; i++) process.stdout.write('x'.repeat(1000) + '\n');
  await sleep(60_000);
}
