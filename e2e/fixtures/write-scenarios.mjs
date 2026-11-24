import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'scenarios');

const plan3 = {
  prompts: [
    [
      { say: 'Planning three subtasks.', channel: 'thought' },
      {
        result: {
          summary: 'Add multiply and divide helpers, then document them.',
          assumptions: ['sample-repo has node --test'],
          subtasks: [
            {
              key: 'S1',
              title: 'Add multiply helper',
              description: 'Create src/multiply.js exporting multiply(a,b).',
              paths: ['src/multiply.js'],
              acceptance: ['src/multiply.js exports multiply'],
              dependsOn: [],
              size: 'S',
            },
            {
              key: 'S2',
              title: 'Add divide helper',
              description: 'Create src/divide.js exporting divide(a,b).',
              paths: ['src/divide.js'],
              acceptance: ['src/divide.js exports divide'],
              dependsOn: [],
              size: 'S',
            },
            {
              key: 'S3',
              title: 'Document helpers',
              description: 'Create docs/helpers.md describing multiply and divide.',
              paths: ['docs/helpers.md'],
              acceptance: ['docs/helpers.md exists'],
              dependsOn: ['S1', 'S2'],
              size: 'S',
            },
          ],
          verify: ['node --test'],
        },
      },
      { say: 'Plan ready.' },
    ],
  ],
};

const plan1 = (extra = {}) => ({
  prompts: [
    [
      {
        result: {
          summary: 'One subtask.',
          subtasks: [
            {
              key: 'S1',
              title: 'Add note',
              description: 'Write src/note.txt.',
              paths: ['src/note.txt'],
              acceptance: ['src/note.txt exists'],
              dependsOn: [],
              size: 'S',
              ...(extra.subtask ?? {}),
            },
          ],
          verify: extra.verify ?? ['node --test'],
        },
      },
    ],
  ],
});

const planConflict = {
  prompts: [
    [
      {
        result: {
          summary: 'Two subtasks touch the same file.',
          subtasks: [
            {
              key: 'S1',
              title: 'Write shared A',
              description: 'Write shared.txt as A.',
              paths: ['shared.txt'],
              acceptance: ['shared.txt exists'],
              dependsOn: [],
            },
            {
              key: 'S2',
              title: 'Write shared B',
              description: 'Write shared.txt as B.',
              paths: ['shared.txt'],
              acceptance: ['shared.txt exists'],
              dependsOn: [],
            },
          ],
          verify: ['node --test'],
        },
      },
    ],
  ],
};

const implementS1 = {
  prompts: [
    [
      {
        writeFile: {
          path: 'src/multiply.js',
          content: 'export function multiply(a, b) { return a * b; }\n',
          via: 'direct',
        },
      },
      { usage: { inputTokens: 200, outputTokens: 80, costUsd: 0.02 } },
      {
        result: {
          status: 'done',
          summary: 'Added multiply.',
          changedFiles: ['src/multiply.js'],
          testsRun: [],
        },
      },
    ],
  ],
};
const implementS2 = {
  prompts: [
    [
      {
        writeFile: {
          path: 'src/divide.js',
          content: 'export function divide(a, b) { return a / b; }\n',
          via: 'direct',
        },
      },
      { usage: { inputTokens: 200, outputTokens: 80, costUsd: 0.02 } },
      {
        result: {
          status: 'done',
          summary: 'Added divide.',
          changedFiles: ['src/divide.js'],
          testsRun: [],
        },
      },
    ],
  ],
};
const implementS3 = {
  prompts: [
    [
      {
        writeFile: {
          path: 'docs/helpers.md',
          content: '# Helpers\n\nmultiply and divide.\n',
          via: 'direct',
        },
      },
      { usage: { inputTokens: 100, outputTokens: 40, costUsd: 0.01 } },
      {
        result: {
          status: 'done',
          summary: 'Documented helpers.',
          changedFiles: ['docs/helpers.md'],
          testsRun: [],
        },
      },
    ],
  ],
};

const implementNote = {
  prompts: [
    [
      { writeFile: { path: 'src/note.txt', content: 'note\n', via: 'direct' } },
      { usage: { inputTokens: 100, outputTokens: 40, costUsd: 0.01 } },
      {
        result: {
          status: 'done',
          summary: 'Wrote note.',
          changedFiles: ['src/note.txt'],
          testsRun: [],
        },
      },
    ],
  ],
};

const implementOther = {
  prompts: [
    [
      { writeFile: { path: 'src/other.txt', content: 'other\n', via: 'direct' } },
      { usage: { inputTokens: 100, outputTokens: 40, costUsd: 0.01 } },
      {
        result: {
          status: 'done',
          summary: 'Wrote other.',
          changedFiles: ['src/other.txt'],
          testsRun: [],
        },
      },
    ],
  ],
};

const planReviewFix2 = {
  prompts: [
    [
      {
        result: {
          summary: 'Two parallel notes with footers.',
          subtasks: [
            {
              key: 'S1',
              title: 'Add note',
              description: 'Write src/note.txt.',
              paths: ['src/note.txt'],
              acceptance: ['src/note.txt exists'],
              dependsOn: [],
              size: 'S',
            },
            {
              key: 'S2',
              title: 'Add other note',
              description: 'Write src/other.txt.',
              paths: ['src/other.txt'],
              acceptance: ['src/other.txt exists'],
              dependsOn: [],
              size: 'S',
            },
          ],
          verify: ['node --test'],
        },
      },
    ],
  ],
};

const implementNoteExpensive = {
  prompts: [
    [
      { writeFile: { path: 'src/note.txt', content: 'note\n', via: 'direct' } },
      { usage: { inputTokens: 1000, outputTokens: 500, costUsd: 1.0 } },
      {
        result: {
          status: 'done',
          summary: 'Wrote note (expensive).',
          changedFiles: ['src/note.txt'],
          testsRun: [],
        },
      },
    ],
  ],
};

const implementShared = {
  prompts: [
    [
      { sleep: 200 },
      { writeFile: { path: 'shared.txt', content: 'written by {{subtaskKey}}\n', via: 'direct' } },
      {
        result: {
          status: 'done',
          summary: 'Wrote shared.txt',
          changedFiles: ['shared.txt'],
          testsRun: [],
        },
      },
    ],
  ],
};

const implementFixShared = {
  prompts: [
    [
      { writeFile: { path: 'shared.txt', content: 'merged by {{subtaskKey}}\n', via: 'direct' } },
      {
        result: {
          status: 'done',
          summary: 'Resolved shared.txt conflict.',
          changedFiles: ['shared.txt'],
          testsRun: [],
        },
      },
    ],
  ],
};

const implementHang = {
  prompts: [[{ say: 'Working...' }, { hang: true }]],
};

const implementCrashThenOk = {
  prompts: [
    [
      { say: 'Crashing {{subtaskKey}}' },
      {
        writeFile: {
          path: 'src/{{subtaskKey}}-partial.txt',
          content: 'partial\n',
          via: 'direct',
        },
      },
      { exit: 3 },
    ],
    [
      { writeFile: { path: 'src/note.txt', content: 'recovered\n', via: 'direct' } },
      {
        result: {
          status: 'done',
          summary: 'Recovered after crash.',
          changedFiles: ['src/note.txt'],
          testsRun: [],
        },
      },
    ],
  ],
};

const implementBadTwice = {
  prompts: [
    [
      { writeFile: { path: 'src/note.txt', content: 'x\n', via: 'direct' } },
      { result: { status: 'finished', summary: 42 } },
    ],
    [{ result: { status: 'finished', summary: 99 } }],
  ],
};

const implementSlow = {
  prompts: [
    [
      { sleep: 800 },
      { writeFile: { path: 'src/note.txt', content: 'after-restart\n', via: 'direct' } },
      {
        result: {
          status: 'done',
          summary: 'Finished after delay.',
          changedFiles: ['src/note.txt'],
          testsRun: [],
        },
      },
    ],
  ],
};

// Slow enough for the continue test to wait for S1 to merge and then modify the main repo while this runs.
const implementOtherSlow = {
  prompts: [
    [
      { sleep: 8000 },
      { writeFile: { path: 'src/other.txt', content: 'other\n', via: 'direct' } },
      {
        result: {
          status: 'done',
          summary: 'Wrote other after a delay.',
          changedFiles: ['src/other.txt'],
          testsRun: [],
        },
      },
    ],
  ],
};

const implementMissingMarker = {
  prompts: [
    [
      { writeFile: { path: 'src/note.txt', content: 'note\n', via: 'direct' } },
      {
        result: {
          status: 'done',
          summary: 'Wrote note without marker.',
          changedFiles: ['src/note.txt'],
          testsRun: [],
        },
      },
    ],
  ],
};

const integrateFixOk = {
  prompts: [
    [
      { writeFile: { path: 'src/marker.txt', content: 'ok\n', via: 'direct' } },
      {
        result: {
          status: 'done',
          summary: 'Added marker for verify.',
          changedFiles: ['src/marker.txt'],
          testsRun: [],
        },
      },
    ],
  ],
};

const reviewApprove = {
  prompts: [
    [
      {
        result: {
          verdict: 'approve',
          summary: 'Looks good.',
          issues: [],
          acceptanceCheck: [{ criterion: 'done', met: true }],
        },
      },
    ],
  ],
};

const reviewRequestChanges = {
  prompts: [
    [
      {
        result: {
          verdict: 'request_changes',
          summary: 'Need a footer.',
          issues: [
            {
              severity: 'major',
              message: 'Add a footer line.',
              suggestion: 'Append footer.',
            },
          ],
          acceptanceCheck: [{ criterion: 'footer present', met: false }],
        },
      },
    ],
  ],
};

const reviewApproveAfterFix = {
  prompts: [
    [
      {
        result: {
          verdict: 'approve',
          summary: 'Footer added; approved.',
          issues: [],
          acceptanceCheck: [{ criterion: 'footer present', met: true }],
        },
      },
    ],
  ],
};

const fixAfterReview = {
  prompts: [
    [
      { writeFile: { path: 'src/note.txt', content: 'note\nfooter\n', via: 'direct' } },
      {
        result: {
          status: 'done',
          summary: 'Added footer.',
          changedFiles: ['src/note.txt'],
          testsRun: [],
        },
      },
    ],
  ],
};

const fixOtherAfterReview = {
  prompts: [
    [
      { writeFile: { path: 'src/other.txt', content: 'other\nfooter\n', via: 'direct' } },
      {
        result: {
          status: 'done',
          summary: 'Added footer to other.',
          changedFiles: ['src/other.txt'],
          testsRun: [],
        },
      },
    ],
  ],
};

function write(caseName, agent, files) {
  const dir = path.join(root, caseName, agent);
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), `${JSON.stringify(body, null, 2)}\n`);
  }
}

/** A case whose files every mock agent shares (one ORCHESTRA_MOCK_SCENARIO_DIR, as in the G2/G3/G4 mock homes). */
function writeShared(caseName, files) {
  write(caseName, '.', files);
}

write('happy', 'mock-claude', {
  'plan.json': plan3,
  'implement-S1.json': implementS1,
  'implement-S2.json': implementS2,
  'implement-S3.json': implementS3,
  'integrate_fix.json': integrateFixOk,
});
write('happy', 'mock-codex', {
  'implement-S1.json': implementS1,
  'implement-S2.json': implementS2,
  'implement-S3.json': implementS3,
  'integrate_fix.json': integrateFixOk,
});
write('happy', 'mock-reviewer', { 'review.json': reviewApprove });

write('review-fix', 'mock-claude', {
  'plan.json': planReviewFix2,
  'implement-S1.json': implementNote,
  'implement-S2.json': implementOther,
  'implement.json': implementNote,
  'fix-S1.json': fixAfterReview,
  'fix-S2.json': fixOtherAfterReview,
  'fix.json': fixAfterReview,
});
write('review-fix', 'mock-codex', {
  'implement-S1.json': implementNote,
  'implement-S2.json': implementOther,
  'implement.json': implementNote,
  'fix-S1.json': fixAfterReview,
  'fix-S2.json': fixOtherAfterReview,
  'fix.json': fixAfterReview,
});
// resolveScenarioFile prefers kind-rN over kind; emit round files as source of truth.
// review.json is a safe r1 fallback if round is missing.
write('review-fix', 'mock-reviewer', {
  'review-r0.json': reviewRequestChanges,
  'review-r1.json': reviewApproveAfterFix,
  'review.json': reviewApproveAfterFix,
});

const planVerifyMarker = plan1({
  verify: ['node scripts/check-marker.mjs'],
});
write('verify-fix', 'mock-claude', {
  'plan.json': planVerifyMarker,
  'implement-S1.json': implementMissingMarker,
  'implement.json': implementMissingMarker,
  'integrate_fix.json': integrateFixOk,
});
write('verify-fix', 'mock-codex', {
  'implement-S1.json': implementMissingMarker,
  'implement.json': implementMissingMarker,
  'integrate_fix.json': integrateFixOk,
});
write('verify-fix', 'mock-reviewer', { 'review.json': reviewApprove });

write('conflict', 'mock-claude', {
  'plan.json': planConflict,
  'implement-S1.json': implementShared,
  'implement-S2.json': implementShared,
  'implement.json': implementShared,
  'fix.json': implementFixShared,
  'fix-S1.json': implementFixShared,
  'fix-S2.json': implementFixShared,
});
write('conflict', 'mock-codex', {
  'implement-S1.json': implementShared,
  'implement-S2.json': implementShared,
  'implement.json': implementShared,
  'fix.json': implementFixShared,
  'fix-S1.json': implementFixShared,
  'fix-S2.json': implementFixShared,
});
write('conflict', 'mock-reviewer', { 'review.json': reviewApprove });

write('hang', 'mock-claude', {
  'plan.json': plan1(),
  'implement-S1.json': implementHang,
  'implement.json': implementHang,
});
write('hang', 'mock-codex', {
  'implement-S1.json': implementNote,
  'implement.json': implementNote,
});
write('hang', 'mock-reviewer', { 'review.json': reviewApprove });

write('crash', 'mock-claude', {
  'plan.json': plan1(),
  'implement-S1.json': implementCrashThenOk,
  'implement.json': implementCrashThenOk,
});
write('crash', 'mock-codex', {
  'implement-S1.json': implementCrashThenOk,
  'implement.json': implementCrashThenOk,
});
write('crash', 'mock-reviewer', { 'review.json': reviewApprove });

write('bad-schema', 'mock-claude', {
  'plan.json': plan1(),
  'implement-S1.json': implementBadTwice,
  'implement.json': implementBadTwice,
});
write('bad-schema', 'mock-codex', {
  'implement-S1.json': implementBadTwice,
  'implement.json': implementBadTwice,
});
write('bad-schema', 'mock-reviewer', { 'review.json': reviewApprove });

write('restart', 'mock-claude', {
  'plan.json': plan1(),
  'implement-S1.json': implementSlow,
  'implement.json': implementSlow,
});
write('restart', 'mock-codex', {
  'implement-S1.json': implementSlow,
  'implement.json': implementSlow,
});
write('restart', 'mock-reviewer', { 'review.json': reviewApprove });

write('budget', 'mock-claude', {
  'plan.json': plan1(),
  'implement-S1.json': implementNoteExpensive,
  'implement.json': implementNoteExpensive,
});
write('budget', 'mock-codex', {
  'implement-S1.json': implementNoteExpensive,
  'implement.json': implementNoteExpensive,
});
write('budget', 'mock-reviewer', { 'review.json': reviewApprove });

// P5.5 (e2e/core/headless-reviewer.test.ts): one subtask; the reviewer is a fake headless CLI, so no mock-reviewer.
write('headless-review', 'mock-claude', {
  'plan.json': plan1({ verify: [] }),
  'implement-S1.json': implementNote,
  'implement.json': implementNote,
});

// S1 and S2 in parallel; S2 sleeps 8 s before writing, so S1 is merged before the test modifies the main repo.
write('continue', 'mock-claude', {
  'plan.json': planReviewFix2,
  'implement-S1.json': implementNote,
  'implement-S2.json': implementOtherSlow,
});
write('continue', 'mock-codex', {
  'implement-S1.json': implementNote,
  'implement-S2.json': implementOtherSlow,
});
write('continue', 'mock-reviewer', { 'review.json': reviewApprove });

// run-g4.mjs --mock (scripts/g2/mock-home.mjs writeG4MockHome): the continue case for the G4 mock home, one folder
// shared by the mock `claude` and `9router`. The planner puts S1 on claude and S2 on 9router; every run leaves a last
// activity for the board (implement: a tool call, review: an answer line). S2 sleeps 15 s after its tool call: the
// window in which the driver sees S1 merged and S2's last activity, then edits README.md in the main repo.
const G4_S2_SLEEP_MS = 15_000;
const prefer = (plan, agents) => ({
  prompts: plan.prompts.map((steps) =>
    steps.map((step) =>
      step.result
        ? {
            result: {
              ...step.result,
              subtasks: step.result.subtasks.map((s) => ({ ...s, preferredAgent: agents[s.key] })),
            },
          }
        : step,
    ),
  ),
});
const before = (steps, scenario) => ({ prompts: scenario.prompts.map((p) => [...steps, ...p]) });
const tool = (title) => ({ tool: { title, status: 'completed' } });
writeShared('g4', {
  'plan.json': prefer(planReviewFix2, { S1: 'claude', S2: '9router' }),
  'implement-S1.json': before([tool('Write src/note.txt')], implementNote),
  // implementOtherSlow with the tool call first and a longer sleep.
  'implement-S2.json': {
    prompts: [[tool('Write src/other.txt'), { sleep: G4_S2_SLEEP_MS }, ...implementOtherSlow.prompts[0].slice(1)]],
  },
  'review.json': before([{ say: 'Reviewed {{subtaskKey}}: looks good.' }], reviewApprove),
});

console.log('scenarios written under', root);

// Guard: review-fix must keep round-aware reviewer files (resolveScenarioFile prefers kind-rN).
{
  const reviewerDir = path.join(root, 'review-fix', 'mock-reviewer');
  for (const name of ['review-r0.json', 'review-r1.json', 'review.json']) {
    const p = path.join(reviewerDir, name);
    if (!existsSync(p)) throw new Error(`missing ${p}`);
  }
  const r0 = JSON.parse(readFileSync(path.join(reviewerDir, 'review-r0.json'), 'utf8'));
  const r1 = JSON.parse(readFileSync(path.join(reviewerDir, 'review-r1.json'), 'utf8'));
  const fallback = JSON.parse(readFileSync(path.join(reviewerDir, 'review.json'), 'utf8'));
  if (r0.prompts?.[0]?.[0]?.result?.verdict !== 'request_changes') {
    throw new Error('review-r0.json must request_changes');
  }
  if (r1.prompts?.[0]?.[0]?.result?.verdict !== 'approve') {
    throw new Error('review-r1.json must approve');
  }
  if (fallback.prompts?.[0]?.[0]?.result?.verdict !== 'approve') {
    throw new Error('review.json fallback must approve');
  }
  if ((r0.prompts?.length ?? 0) !== 1 || (r1.prompts?.length ?? 0) !== 1) {
    throw new Error('review-rN files must be single-prompt (round selects file, not prompt index)');
  }
}
