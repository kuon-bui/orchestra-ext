import {
  RESULT_SCHEMAS,
  type AgentRole,
  type ModelTier,
  type PlanRecord,
  type ReportV1,
  type ReviewV1,
  type RunKind,
  type SubtaskRecord,
  type TaskRecord,
} from '@orchestra/protocol';
import { RESULT_FILE, resultSchemaFor } from './result-extractor.ts';

export const TASK_FILE = 'ORCHESTRA_TASK.md';

/** What a finished dependency subtask reported, for the subtasks that build on it. */
export type DependencySummary = { key: string; title: string; report: ReportV1 };

export type AvailableModels = {
  agentId: string;
  roles: AgentRole[];
  models: { id: string; tier: ModelTier; provider: string }[];
};

export type BuildTaskFileInput = {
  task: TaskRecord;
  /** Absent while the plan is being made. */
  plan?: PlanRecord;
  /** Required for implement, review and fix runs. */
  subtask?: SubtaskRecord;
  depSummaries: DependencySummary[];
  /** The implementer's last report; shown to the reviewer. */
  implementerReport?: ReportV1;
  /** The previous round's review of this subtask. */
  reviewFeedback?: ReviewV1;
  /** A fix run after a merge conflict: the integration branch being merged in and the conflicted files. */
  mergeConflicts?: { branch: string; files: string[] };
  /**
   * Models the planner may name in `preferredModel`, per agent: only agents that auto-select models and
   * implement or review, without models cooling down. Shown to `plan` runs only.
   */
  availableModels?: AvailableModels[];
  runKind: RunKind;
  /** 0 for the first attempt, then the review round (or retry) number. */
  round: number;
};

const READ_ONLY_KINDS: readonly RunKind[] = ['plan', 'review'];

const cell = (text: string) => text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
const code = (text: string) => `\`${text.replace(/`/g, "'")}\``;
const list = (items: string[]) => items.map((item) => `- ${item}`);

function frontMatter(input: BuildTaskFileInput): string[] {
  return [
    '---',
    `kind: ${input.runKind}`,
    `taskId: ${input.task.id}`,
    ...(input.subtask ? [`subtaskKey: ${input.subtask.key}`] : []),
    `round: ${input.round}`,
    '---',
  ];
}

function taskSection({ task }: BuildTaskFileInput): string[] {
  const lines = ['## Task', '', `**${task.title}**`, '', task.description.trim()];
  if (task.scope && task.scope.length > 0) {
    lines.push('', 'Task scope (paths the task is limited to):', ...list(task.scope.map(code)));
  }
  return lines;
}

function modelsSection({ runKind, availableModels }: BuildTaskFileInput): string[] {
  const agents = (availableModels ?? []).filter((a) => a.models.length > 0);
  if (runKind !== 'plan' || agents.length === 0) return [];
  const lines = [
    '## Available models',
    '',
    'The only models `preferredModel` may name (models cooling down after a failure are left out).',
  ];
  for (const { agentId, roles, models } of agents) {
    lines.push(
      '',
      `### ${agentId} (${roles.join(', ')})`,
      '',
      '| Model | Tier | Provider |',
      '| --- | --- | --- |',
      ...models.map((m) => `| ${code(m.id)} | ${m.tier} | ${cell(m.provider)} |`),
    );
  }
  return lines;
}

function planSection({ plan, subtask, runKind }: BuildTaskFileInput): string[] {
  if (!plan) return [];
  const { body } = plan;
  const heading = runKind === 'plan' ? 'Previous plan' : 'Plan';
  const lines = ['## ' + heading, '', `Version ${plan.version}. ${body.summary.trim()}`];
  if (body.assumptions && body.assumptions.length > 0)
    lines.push('', 'Assumptions:', ...list(body.assumptions));
  lines.push('', '| Key | Title | Depends on | Paths | Size |', '| --- | --- | --- | --- | --- |');
  for (const s of body.subtasks) {
    const key = s.key === subtask?.key ? `${s.key} (this subtask)` : s.key;
    lines.push(
      `| ${cell(key)} | ${cell(s.title)} | ${cell(s.dependsOn.join(', ') || '-')} | ` +
        `${cell(s.paths.map(code).join(', ') || '-')} | ${s.size ?? '-'} |`,
    );
  }
  if (body.verify && body.verify.length > 0) {
    lines.push('', 'Verification commands run after integration:', ...list(body.verify.map(code)));
  }
  return lines;
}

function editArea({ runKind, subtask }: BuildTaskFileInput): string[] {
  if (READ_ONLY_KINDS.includes(runKind))
    return ['This run is read-only: do not modify any file.'];
  if (!subtask) return ['Any file needed to make the failing command pass; keep the change minimal.'];
  if (subtask.spec.paths.length === 0) {
    return ['No paths were declared: edit only what the description requires.'];
  }
  return ['Edit only inside these paths:', ...list(subtask.spec.paths.map(code))];
}

/** Without a subtask (plan, integrate_fix) the edit area is a section of its own. */
function editAreaSection(input: BuildTaskFileInput): string[] {
  if (input.subtask) return [];
  return ['## Allowed edit area', '', ...editArea(input)];
}

function subtaskSection(input: BuildTaskFileInput): string[] {
  const { subtask, runKind } = input;
  if (!subtask) return [];
  const heading = runKind === 'review' ? 'Subtask under review' : 'Your subtask';
  return [
    `## ${heading}: ${subtask.key} - ${subtask.title}`,
    '',
    subtask.spec.description.trim(),
    '',
    '### Allowed edit area',
    '',
    ...editArea(input),
    '',
    '### Acceptance criteria',
    '',
    ...list(subtask.spec.acceptance),
  ];
}

function dependenciesSection({ depSummaries }: BuildTaskFileInput): string[] {
  if (depSummaries.length === 0) return [];
  const lines = ['## Completed dependencies'];
  for (const { key, title, report } of depSummaries) {
    lines.push('', `### ${key} - ${title} (${report.status})`, '', report.summary.trim());
    if (report.changedFiles.length > 0)
      lines.push('', 'Changed files:', ...list(report.changedFiles.map(code)));
    if (report.openQuestions && report.openQuestions.length > 0) {
      lines.push('', 'Open questions:', ...list(report.openQuestions));
    }
  }
  return lines;
}

function implementerReportSection({ implementerReport: report, runKind }: BuildTaskFileInput): string[] {
  if (runKind !== 'review' || !report) return [];
  const lines = [`## Implementer's report (${report.status})`, '', report.summary.trim()];
  if (report.changedFiles.length > 0)
    lines.push('', 'Changed files:', ...list(report.changedFiles.map(code)));
  if (report.testsRun && report.testsRun.length > 0) lines.push('', 'Tests run:', ...list(report.testsRun));
  if (report.openQuestions && report.openQuestions.length > 0) {
    lines.push('', 'Open questions:', ...list(report.openQuestions));
  }
  return lines;
}

function feedbackSection({ reviewFeedback }: BuildTaskFileInput): string[] {
  if (!reviewFeedback) return [];
  const lines = [
    '## Previous review',
    '',
    `Verdict: ${reviewFeedback.verdict}. ${reviewFeedback.summary.trim()}`,
  ];
  if (reviewFeedback.issues.length > 0) {
    lines.push('', 'Issues:');
    for (const issue of reviewFeedback.issues) {
      const where = issue.path
        ? ` ${code(issue.line === undefined ? issue.path : `${issue.path}:${issue.line}`)}`
        : '';
      lines.push(`- [${issue.severity}]${where} ${issue.message.trim()}`);
      if (issue.suggestion) lines.push(`  Suggestion: ${issue.suggestion.trim()}`);
    }
  }
  const unmet = reviewFeedback.acceptanceCheck.filter((c) => !c.met);
  if (unmet.length > 0) {
    lines.push('', 'Acceptance criteria not met:');
    for (const c of unmet) lines.push(`- ${c.criterion}${c.evidence ? ` (${c.evidence.trim()})` : ''}`);
  }
  return lines;
}

function conflictsSection({ mergeConflicts }: BuildTaskFileInput): string[] {
  if (!mergeConflicts) return [];
  const branch = code(mergeConflicts.branch);
  return [
    '## Merge conflicts',
    '',
    `Your subtask's branch conflicts with the integration branch ${branch}, into which other subtasks were`,
    `merged. Orchestra has started merging ${branch} into your branch in this worktree (no commit yet); these`,
    'files have conflicts:',
    '',
    ...(mergeConflicts.files.length > 0 ? list(mergeConflicts.files.map(code)) : ['- (none reported)']),
    '',
    "Resolve every conflict and remove all conflict markers, keeping both your subtask's work and what the",
    'integration branch brought. Do not run git commands: Orchestra concludes the merge when it commits.',
  ];
}

function contractSection({ runKind }: BuildTaskFileInput): string[] {
  const id = resultSchemaFor(runKind);
  // The policy refuses every write of a read-only run, the result file included: its result is its last message.
  const how = READ_ONLY_KINDS.includes(runKind)
    ? [
        `End your final message with one JSON object in a \`\`\`json block conforming to \`orchestra/${id}\`.`,
        `This run cannot write files, so do not try to write ${RESULT_FILE}.`,
      ]
    : [
        `Write ${RESULT_FILE} in the worktree root: one JSON object conforming to \`orchestra/${id}\`, with no`,
        'text around it. Do not commit it. If you cannot write files, end your final message with the same',
        'JSON object in a ```json block.',
      ];
  return [
    '## Output contract',
    '',
    ...how,
    '',
    '```json',
    JSON.stringify(RESULT_SCHEMAS[id], null, 2),
    '```',
  ];
}

const NEEDS_SUBTASK: readonly RunKind[] = ['implement', 'review', 'fix'];

/** The markdown written as `ORCHESTRA_TASK.md` at the worktree root before a run (spec section 4). */
export function buildTaskFile(input: BuildTaskFileInput): string {
  if (NEEDS_SUBTASK.includes(input.runKind) && !input.subtask) {
    throw new Error(`a ${input.runKind} run needs a subtask`);
  }
  const sections = [
    frontMatter(input),
    ['# Orchestra task file'],
    taskSection(input),
    modelsSection(input),
    planSection(input),
    subtaskSection(input),
    editAreaSection(input),
    dependenciesSection(input),
    implementerReportSection(input),
    feedbackSection(input),
    conflictsSection(input),
    contractSection(input),
  ];
  return (
    sections
      .filter((s) => s.length > 0)
      .map((s) => s.join('\n'))
      .join('\n\n') + '\n'
  );
}
