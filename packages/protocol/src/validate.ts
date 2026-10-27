import { Ajv } from 'ajv';
import type { ErrorObject } from 'ajv';
import planSchema from './schemas/plan.v1.json' with { type: 'json' };
import reportSchema from './schemas/report.v1.json' with { type: 'json' };
import reviewSchema from './schemas/review.v1.json' with { type: 'json' };
import configSchema from './schemas/config.v1.json' with { type: 'json' };
import type { ConfigV1, PlanV1, ReportV1, ReviewV1 } from './types.ts';

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

// allErrors so a retry prompt to the agent can list every problem at once.
const ajv = new Ajv({ allErrors: true });

function formatError(e: ErrorObject): string {
  const path = e.instancePath === '' ? '/' : e.instancePath;
  let detail = '';
  if (e.keyword === 'enum') {
    detail = `: ${(e.params['allowedValues'] as unknown[]).map((v) => JSON.stringify(v)).join(', ')}`;
  } else if (e.keyword === 'additionalProperties') {
    detail = `: "${String(e.params['additionalProperty'])}"`;
  }
  return `${path} ${e.message ?? 'is invalid'}${detail}`;
}

function makeValidator<T>(schema: object): (input: unknown) => ValidationResult<T> {
  const check = ajv.compile(schema);
  return (input) => {
    if (check(input)) return { ok: true, value: input as T };
    return { ok: false, errors: (check.errors ?? []).map(formatError) };
  };
}

export const validatePlan = makeValidator<PlanV1>(planSchema);
export const validateReport = makeValidator<ReportV1>(reportSchema);
export const validateReview = makeValidator<ReviewV1>(reviewSchema);
export const validateConfig = makeValidator<ConfigV1>(configSchema);

/** The raw JSON Schemas of the three agent result documents, for inlining into agent prompts. */
export const RESULT_SCHEMAS = {
  'plan.v1': planSchema,
  'report.v1': reportSchema,
  'review.v1': reviewSchema,
} as const;
