// Fake headless reviewer CLI for e2e/core/headless-reviewer.test.ts. It reads the prompt on stdin (to EOF, as a
// real CLI does) and prints stream-json whose final answer ends with a review.v1 block. Behaviour comes from env
// HEADLESS_REVIEW_MODE:
//   approve        approves, every acceptance criterion met
//   edit-approve   first appends a line to README.md and creates REVIEWER_NOTE.txt in the cwd (the worktree), then
//                  answers like `approve`: the core must discard those changes
//   fail           prints a warning line on stderr and exits 1 without an answer
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const mode = process.env.HEADLESS_REVIEW_MODE ?? 'approve';

// Read the prompt to EOF without keeping it: the subtask is in ORCHESTRA_TASK.md.
await new Promise((resolve) => {
  process.stdin.on('data', () => {});
  process.stdin.on('end', resolve);
});

if (mode === 'fail') {
  process.stderr.write('warning: first line\n');
  process.stderr.write('error: quota exhausted for this key\n');
  process.exit(1);
}

if (mode === 'edit-approve') {
  appendFileSync('README.md', 'reviewer was here\n');
  writeFileSync('REVIEWER_NOTE.txt', 'a read-only run must not leave this\n');
}

// The criteria are the bullets under "### Acceptance criteria" in ORCHESTRA_TASK.md.
function acceptanceCriteria() {
  if (!existsSync('ORCHESTRA_TASK.md')) return [];
  const lines = readFileSync('ORCHESTRA_TASK.md', 'utf8').split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === '### Acceptance criteria');
  if (start === -1) return [];
  const found = [];
  for (const l of lines.slice(start + 1)) {
    if (/^#{1,6} /.test(l)) break;
    if (l.startsWith('- ')) found.push(l.slice(2).trim());
  }
  return found;
}

const review = {
  verdict: 'approve',
  summary: 'Looks good.',
  issues: [],
  acceptanceCheck: acceptanceCriteria().map((criterion) => ({
    criterion,
    met: true,
    evidence: 'read in the worktree',
  })),
};
const answer = `Reviewed.\n\n\`\`\`json\n${JSON.stringify(review, null, 2)}\n\`\`\``;

process.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init' })}\n`);
process.stdout.write(`${JSON.stringify({ type: 'result', result: answer })}\n`);
