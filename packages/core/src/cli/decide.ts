import { realpathSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { REVIEW_DECISIONS } from '@orchestra/protocol';
import type { ReviewDecision } from '@orchestra/protocol';
import { connectOrSpawn } from '../rpc/client.ts';
import type { CliIo } from './io.ts';

export const DECIDE_USAGE = `Usage: orchestra decide <taskId> <decision> [options]

Apply a final review decision to a task in awaiting_user_review.

Decisions: keep_branch | merge | request_changes | reject

Options:
  --repo <path>       Git repository (default: cwd)
  --feedback <text>   Feedback (for request_changes)
  -h, --help          Show this help
`;

export async function runDecide(argv: string[], io: CliIo): Promise<number> {
  let values: { repo?: string; feedback?: string; help?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: {
        repo: { type: 'string' },
        feedback: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: true,
    }));
  } catch (e) {
    io.stderr.write(`orchestra decide: ${(e as Error).message}\n\n${DECIDE_USAGE}`);
    return 2;
  }
  if (values.help) {
    io.stdout.write(DECIDE_USAGE);
    return 0;
  }

  const [taskId, decisionRaw] = positionals;
  if (!taskId || !decisionRaw) {
    io.stderr.write(`orchestra decide: taskId and decision are required\n\n${DECIDE_USAGE}`);
    return 2;
  }
  if (!(REVIEW_DECISIONS as readonly string[]).includes(decisionRaw)) {
    io.stderr.write(
      `orchestra decide: unknown decision "${decisionRaw}" (expected ${REVIEW_DECISIONS.join('|')})\n`,
    );
    return 2;
  }

  let repoPath: string;
  try {
    repoPath = realpathSync.native(path.resolve(values.repo ?? process.cwd()));
  } catch (e) {
    io.stderr.write(`orchestra decide: ${(e as Error).message}\n`);
    return 1;
  }

  const client = await connectOrSpawn(repoPath, { clientName: 'cli-decide' });
  try {
    await client.call('review.decide', {
      taskId,
      decision: decisionRaw as ReviewDecision,
      feedback: values.feedback,
    });
    io.stdout.write(`decided ${decisionRaw} for ${taskId}\n`);
    return 0;
  } catch (e) {
    io.stderr.write(`orchestra decide: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  } finally {
    await client.close().catch(() => {});
  }
}
