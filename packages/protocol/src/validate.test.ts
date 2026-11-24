import { describe, expect, it } from 'vitest';
import { validateConfig, validatePlan, validateReport, validateReview } from './validate.ts';
import type { ConfigV1, PlanV1, ReportV1, ReviewV1 } from './types.ts';

const plan = {
  summary: 'Add Google login',
  assumptions: ['OAuth client already registered'],
  subtasks: [
    {
      key: 'S1',
      title: 'Token verifier',
      description: 'Verify Google ID tokens.',
      paths: ['src/auth/'],
      acceptance: ['Rejects expired tokens'],
      dependsOn: [],
      size: 'S',
    },
    {
      key: 'S2',
      title: 'Login route',
      description: 'POST /auth/google',
      paths: ['src/routes/auth.ts'],
      acceptance: ['Returns a session cookie'],
      dependsOn: ['S1'],
      preferredAgent: 'codex',
    },
  ],
  verify: ['npm test'],
} satisfies PlanV1;

const report = {
  status: 'done',
  summary: 'Implemented the verifier.',
  changedFiles: ['src/auth/google.ts'],
  testsRun: ['npm test'],
  openQuestions: [],
} satisfies ReportV1;

const review = {
  verdict: 'request_changes',
  summary: 'One blocker.',
  issues: [{ severity: 'blocker', path: 'src/auth/google.ts', line: 12, message: 'Expiry unchecked' }],
  acceptanceCheck: [{ criterion: 'Rejects expired tokens', met: false, evidence: 'no test' }],
} satisfies ReviewV1;

const config = {
  version: 1,
  agents: {
    claude: {
      transport: 'acp',
      command: 'claude-agent-acp',
      roles: ['planner', 'implementer', 'reviewer'],
      maxConcurrent: 2,
    },
    codex: { transport: 'acp', command: 'codex-acp', roles: ['implementer', 'reviewer'], maxConcurrent: 2 },
    agy: {
      transport: 'headless',
      command: 'agy',
      args: ['-p', '{prompt}', '--output-format', 'stream-json'],
      output: 'stream-json',
      roles: ['reviewer'],
      maxConcurrent: 1,
      idleTimeoutSec: 120,
    },
  },
  roles: { planner: 'claude', implementers: ['codex', 'claude'], reviewers: ['agy', 'claude', 'codex'] },
  orchestration: {
    mode: 'step',
    maxParallelRuns: 3,
    maxReviewRounds: 2,
    maxIntegrationFixes: 2,
    requireDifferentReviewer: true,
  },
  verify: ['npm run build', 'npm test'],
  limits: { runHardTimeoutSec: 1800, runIdleTimeoutSec: 300, taskBudgetUsd: 5, taskMaxTokens: 2000000 },
  permissions: {
    defaultMode: 'ask',
    allowCommands: ['npm test', 'npm run *', 'git status', 'git diff *'],
    denyCommands: ['git push *', 'rm -rf *', 'curl *', 'wget *'],
    network: 'ask',
  },
  git: { branchPrefix: 'orchestra/', keepBranches: true, defaultOnApprove: 'keep_branch' },
  retentionDays: 30,
} satisfies ConfigV1;

function errorsOf(result: { ok: boolean; errors?: string[] }): string[] {
  expect(result.ok).toBe(false);
  return result.errors ?? [];
}

function planWith(patch: Partial<PlanV1['subtasks'][number]>): unknown {
  return { ...plan, subtasks: [{ ...plan.subtasks[0], ...patch }] };
}

describe('validatePlan', () => {
  it('accepts a valid plan and returns the value', () => {
    const result = validatePlan(plan);
    expect(result).toEqual({ ok: true, value: plan });
  });

  it('rejects a missing required field', () => {
    expect(errorsOf(validatePlan({ ...plan, summary: undefined }))).toContain(
      "/ must have required property 'summary'",
    );
  });

  it('rejects a bad key pattern with a readable message', () => {
    expect(errorsOf(validatePlan(planWith({ key: 'task-1' })))).toContain(
      '/subtasks/0/key must match pattern "^S[0-9]+$"',
    );
  });

  it('rejects a bad size enum', () => {
    const errors = errorsOf(validatePlan(planWith({ size: 'XL' as 'S' })));
    expect(errors).toContain('/subtasks/0/size must be equal to one of the allowed values: "S", "M", "L"');
  });

  it('rejects an empty subtask list', () => {
    expect(errorsOf(validatePlan({ ...plan, subtasks: [] }))).toContain(
      '/subtasks must NOT have fewer than 1 items',
    );
  });

  it('rejects more than 12 subtasks', () => {
    const many = Array.from({ length: 13 }, (_, i) => ({ ...plan.subtasks[0], key: `S${i + 1}` }));
    expect(errorsOf(validatePlan({ ...plan, subtasks: many }))).toContain(
      '/subtasks must NOT have more than 12 items',
    );
  });

  it('rejects empty acceptance criteria and over-long titles', () => {
    const errors = errorsOf(validatePlan(planWith({ acceptance: [], title: 'x'.repeat(121) })));
    expect(errors).toContain('/subtasks/0/acceptance must NOT have fewer than 1 items');
    expect(errors).toContain('/subtasks/0/title must NOT have more than 120 characters');
  });

  it('rejects non-object input', () => {
    expect(errorsOf(validatePlan('nope'))).toEqual(['/ must be object']);
  });

  it('accepts complexity and preferredModel, rejects complexity "huge"', () => {
    const valid = planWith({ complexity: 'medium', preferredModel: 'ds/deepseek-v4-flash' });
    expect(validatePlan(valid).ok).toBe(true);
    const bad = planWith({ complexity: 'huge' as unknown as 'high' });
    expect(errorsOf(validatePlan(bad))).toContain(
      '/subtasks/0/complexity must be equal to one of the allowed values: "low", "medium", "high"',
    );
  });
});

describe('validateReport', () => {
  it('accepts a valid report', () => {
    expect(validateReport(report)).toEqual({ ok: true, value: report });
  });

  it('accepts a report with only required fields', () => {
    expect(validateReport({ status: 'blocked', summary: 's', changedFiles: [] }).ok).toBe(true);
  });

  it('rejects a missing required field', () => {
    expect(errorsOf(validateReport({ status: 'done', summary: 's' }))).toContain(
      "/ must have required property 'changedFiles'",
    );
  });

  it('rejects a bad status enum', () => {
    expect(errorsOf(validateReport({ ...report, status: 'finished' }))).toContain(
      '/status must be equal to one of the allowed values: "done", "partial", "blocked"',
    );
  });

  it('rejects wrongly typed fields', () => {
    const errors = errorsOf(validateReport({ ...report, changedFiles: 'a.ts', testsRun: [1] }));
    expect(errors).toContain('/changedFiles must be array');
    expect(errors).toContain('/testsRun/0 must be string');
  });
});

describe('validateReview', () => {
  it('accepts a valid review', () => {
    expect(validateReview(review)).toEqual({ ok: true, value: review });
  });

  it('rejects a missing required field', () => {
    expect(errorsOf(validateReview({ ...review, acceptanceCheck: undefined }))).toContain(
      "/ must have required property 'acceptanceCheck'",
    );
  });

  it('rejects a bad verdict and severity', () => {
    const errors = errorsOf(
      validateReview({ ...review, verdict: 'lgtm', issues: [{ severity: 'huge', message: 'm' }] }),
    );
    expect(errors).toContain(
      '/verdict must be equal to one of the allowed values: "approve", "request_changes", "reject"',
    );
    expect(errors).toContain(
      '/issues/0/severity must be equal to one of the allowed values: "blocker", "major", "minor", "nit"',
    );
  });

  it('rejects a non-integer line and a non-boolean met', () => {
    const errors = errorsOf(
      validateReview({
        ...review,
        issues: [{ severity: 'nit', message: 'm', line: 1.5 }],
        acceptanceCheck: [{ criterion: 'c', met: 'yes' }],
      }),
    );
    expect(errors).toContain('/issues/0/line must be integer');
    expect(errors).toContain('/acceptanceCheck/0/met must be boolean');
  });
});

describe('validateConfig', () => {
  it('accepts the full example from spec section 12', () => {
    expect(validateConfig(config)).toEqual({ ok: true, value: config });
  });

  it('accepts a minimal config', () => {
    expect(validateConfig({ version: 1 }).ok).toBe(true);
  });

  it('rejects a missing version and an unknown top-level key', () => {
    const errors = errorsOf(validateConfig({ retentionDays: 1, telemetry: true }));
    expect(errors).toContain("/ must have required property 'version'");
    expect(errors).toContain('/ must NOT have additional properties: "telemetry"');
  });

  it('rejects bad enums', () => {
    const bad = {
      version: 1,
      agents: { x: { transport: 'grpc', command: 'x', output: 'xml' } },
      permissions: { defaultMode: 'yolo', network: 'sometimes' },
      git: { defaultOnApprove: 'push' },
    };
    const errors = errorsOf(validateConfig(bad));
    expect(errors).toContain(
      '/agents/x/transport must be equal to one of the allowed values: "acp", "headless"',
    );
    expect(errors).toContain(
      '/agents/x/output must be equal to one of the allowed values: "json", "stream-json", "text"',
    );
    expect(errors).toContain(
      '/permissions/defaultMode must be equal to one of the allowed values: "ask", "allow_listed", "read_only"',
    );
    expect(errors).toContain(
      '/permissions/network must be equal to one of the allowed values: "ask", "allow", "deny"',
    );
    expect(errors).toContain(
      '/git/defaultOnApprove must be equal to one of the allowed values: "keep_branch", "merge"',
    );
  });

  it('rejects an agent without command and a wrong version', () => {
    const errors = errorsOf(validateConfig({ version: 2, agents: { x: { transport: 'acp' } } }));
    expect(errors).toContain("/agents/x must have required property 'command'");
    expect(errors).toContain('/version must be equal to constant');
  });

  it('accepts modelTiers, modelByKind, and limits.modelCooldownSec', () => {
    const cfg = {
      version: 1,
      agents: {
        r: {
          transport: 'acp',
          command: 'x',
          model: 'ds/deepseek-v4-flash',
          modelTiers: { 'cx/gpt-6-luna': { tier: 'quality', provider: 'openai' } },
          modelByKind: { plan: 'cx/gpt-6-luna' },
        },
      },
      limits: { modelCooldownSec: 60 },
    };
    expect(validateConfig(cfg).ok).toBe(true);
  });

  it('accepts answerPath and healthArgs on a headless agent, and rejects an empty answerPath', () => {
    const agent = { transport: 'headless', command: 'cli', answerPath: 'response', healthArgs: ['--version'] };
    expect(validateConfig({ version: 1, agents: { x: agent } }).ok).toBe(true);
    const errors = errorsOf(validateConfig({ version: 1, agents: { x: { ...agent, answerPath: '' } } }));
    expect(errors.some((e) => e.startsWith('/agents/x/answerPath'))).toBe(true);
    const bad = errorsOf(validateConfig({ version: 1, agents: { x: { ...agent, healthArgs: [1] } } }));
    expect(bad.some((e) => e.startsWith('/agents/x/healthArgs'))).toBe(true);
  });

  it('rejects an unknown tier and an unknown run kind in modelByKind', () => {
    const bad = {
      version: 1,
      agents: {
        r: {
          transport: 'acp',
          command: 'x',
          modelTiers: { 'cx/gpt-6-luna': { tier: 'best' as unknown as 'quality' } },
          modelByKind: { deploy: 'x' as unknown as string },
        },
      },
    };
    const errors = errorsOf(validateConfig(bad));
    expect(errors).toContain(
      '/agents/r/modelTiers/cx~1gpt-6-luna/tier must be equal to one of the allowed values: "quality", "balanced", "fast"',
    );
    expect(errors.some((e) => e.includes('modelByKind') || e.includes('deploy'))).toBe(true);
  });

  it('accepts codex with valid sessionModes', () => {
    const res = validateConfig({
      version: 1,
      agents: {
        codex: {
          transport: 'acp',
          command: 'codex-acp',
          sessionModes: { read_only: 'read-only', ask: 'workspace-write', allow_listed: 'workspace-write' },
        },
      },
    });
    expect(res.ok).toBe(true);
  });

  it('rejects sessionModes containing reserved values or unknown mode keys', () => {
    const badAgent = { transport: 'acp' as const, command: 'x' };
    const cases = [
      { sessionModes: { ask: 'agent' } },
      { sessionModes: { ask: 'agent-full-access' } },
      { sessionModes: { ask: '' } },
      { sessionModes: { full: 'workspace-write' } as Record<string, string> },
    ];
    for (const c of cases) {
      const res = validateConfig({ version: 1, agents: { codex: { ...badAgent, ...c } } });
      expect(res.ok).toBe(false);
    }
  });
});
