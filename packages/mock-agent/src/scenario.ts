// Scenario file (JSON): { requireAuth?, authFails?, ignoreCancel?, prompts: Step[][] }.
// prompts[n] runs on the n-th session/prompt of the process (the last list is reused afterwards); with env
// ORCHESTRA_MOCK_STATE_FILE the index is kept in that file and so advances across processes. Steps run in order
// and the turn ends with end_turn unless a step stops it (stop, permission+onReject, cancel). Step semantics live in
// steps.ts; see stepSchemas below for the exact shapes. In say texts and writeFile paths and contents,
// `{{subtaskKey}}` becomes the `subtaskKey` of the ORCHESTRA_TASK.md front matter in the session cwd (empty if none).
import { readFileSync } from 'node:fs';
import { z } from 'zod';

const toolStatus = z.enum(['pending', 'in_progress', 'completed', 'failed']);
const permissionOption = z.strictObject({
  optionId: z.string(),
  name: z.string(),
  kind: z.enum(['allow_once', 'allow_always', 'reject_once', 'reject_always']),
});

// Each step is an object with exactly one action key (listed here) plus the sibling keys its schema allows.
// Dispatching on that key, instead of a plain union, keeps validation errors readable.
export const stepSchemas = {
  say: z.strictObject({ say: z.string(), channel: z.enum(['answer', 'thought']).optional() }),
  tool: z.strictObject({ tool: z.strictObject({ title: z.string(), status: toolStatus }) }),
  writeFile: z.strictObject({
    writeFile: z.strictObject({
      path: z.string(),
      content: z.string(),
      via: z.enum(['acp', 'direct']),
      onDeny: z.enum(['throw', 'continue']).optional(),
    }),
  }),
  readFile: z.strictObject({ readFile: z.strictObject({ path: z.string() }) }),
  terminal: z.strictObject({
    terminal: z.strictObject({ command: z.string(), args: z.array(z.string()).optional() }),
  }),
  permission: z.strictObject({
    permission: z.strictObject({ tool: z.string(), options: z.array(permissionOption).min(1).optional() }),
    onReject: z.enum(['continue', 'stop']).optional(),
  }),
  usage: z.strictObject({
    usage: z.strictObject({
      inputTokens: z.number().nonnegative(),
      outputTokens: z.number().nonnegative(),
      costUsd: z.number().nonnegative().optional(),
    }),
  }),
  result: z.strictObject({ result: z.json() }),
  resultInText: z.strictObject({ resultInText: z.json() }),
  sleep: z.strictObject({ sleep: z.number().int().nonnegative() }),
  hang: z.strictObject({ hang: z.literal(true) }),
  exit: z.strictObject({ exit: z.number().int().min(0).max(255) }),
  // Fails the session/prompt request with this JSON-RPC error (a provider error such as a rate limit).
  error: z.strictObject({
    error: z.strictObject({ message: z.string(), code: z.number().int().optional() }),
  }),
  switchModel: z.strictObject({ switchModel: z.string() }),
  stop: z.strictObject({ stop: z.enum(['end_turn', 'refusal', 'max_tokens']) }),
} as const;

export type StepKind = keyof typeof stepSchemas;
export type Step = { [K in StepKind]: z.infer<(typeof stepSchemas)[K]> }[StepKind];
export type PermissionOption = z.infer<typeof permissionOption>;

export type Scenario = {
  requireAuth?: boolean;
  authFails?: boolean;
  ignoreCancel?: boolean;
  models?: string[];
  failModels?: string[];
  fuzzyModels?: Record<string, string>;
  groupModels?: boolean;
  modes?: string[];
  defaultMode?: string;
  failModes?: string[];
  fuzzyModes?: Record<string, string>;
  prompts: Step[][];
};

const topLevelSchema = z.strictObject({
  requireAuth: z.boolean().optional(),
  authFails: z.boolean().optional(),
  ignoreCancel: z.boolean().optional(),
  models: z.array(z.string()).optional(),
  failModels: z.array(z.string()).optional(),
  fuzzyModels: z.record(z.string(), z.string()).optional(),
  groupModels: z.boolean().optional(),
  modes: z.array(z.string()).optional(),
  defaultMode: z.string().optional(),
  failModes: z.array(z.string()).optional(),
  fuzzyModes: z.record(z.string(), z.string()).optional(),
  prompts: z.array(z.array(z.record(z.string(), z.unknown()))).min(1),
});

export class ScenarioError extends Error {}

export const DEFAULT_PERMISSION_OPTIONS: PermissionOption[] = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
];

function formatIssues(prefix: string, error: z.ZodError): string[] {
  return error.issues.map((i) => `${prefix}${i.path.length ? '.' + i.path.join('.') : ''}: ${i.message}`);
}

export function parseScenario(raw: unknown): Scenario {
  const top = topLevelSchema.safeParse(raw);
  if (!top.success) throw new ScenarioError(formatIssues('scenario', top.error).join('\n'));
  const errors: string[] = [];
  const prompts = top.data.prompts.map((list, i) =>
    list.map((raw, j) => {
      const where = `prompts[${i}][${j}]`;
      const kinds = (Object.keys(stepSchemas) as StepKind[]).filter((k) => k in raw);
      const kind = kinds[0];
      if (kinds.length !== 1 || kind === undefined) {
        errors.push(
          `${where}: expected exactly one of ${Object.keys(stepSchemas).join(', ')}, got keys [${Object.keys(raw).join(', ')}]`,
        );
        return raw as Step;
      }
      const parsed = stepSchemas[kind].safeParse(raw);
      if (!parsed.success) errors.push(...formatIssues(`${where}.${kind}`, parsed.error));
      return raw as Step;
    }),
  );
  if (errors.length > 0) throw new ScenarioError(errors.join('\n'));
  const {
    requireAuth,
    authFails,
    ignoreCancel,
    models,
    failModels,
    fuzzyModels,
    groupModels,
    modes,
    defaultMode,
    failModes,
    fuzzyModes,
  } = top.data;
  return {
    requireAuth,
    authFails,
    ignoreCancel,
    models,
    failModels,
    fuzzyModels,
    groupModels,
    modes,
    defaultMode,
    failModes,
    fuzzyModes,
    prompts,
  };
}

export function loadScenario(file: string): Scenario {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    throw new ScenarioError(`cannot read scenario file ${file}: ${(e as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new ScenarioError(`scenario file ${file} is not valid JSON: ${(e as Error).message}`);
  }
  return parseScenario(json);
}

// More prompts than lists: the last list is reused.
export function stepsForPrompt(scenario: Scenario, promptIndex: number): Step[] {
  return scenario.prompts[Math.min(promptIndex, scenario.prompts.length - 1)] ?? [];
}
