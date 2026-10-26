import type { AgentEvent, CoreEvent } from '@orchestra/protocol';

const MAX_TEXT = 300;

/** One printable line: control characters (terminal escapes) are replaced, whitespace collapsed. */
export function singleLine(text: string, max = MAX_TEXT): string {
  const clean = text
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function renderAgentEvent(event: AgentEvent): string | undefined {
  switch (event.kind) {
    case 'message':
      return `${event.channel === 'thought' ? 'thought' : 'agent'}: ${singleLine(event.text)}`;
    case 'tool_call':
      return `tool [${event.status}] ${singleLine(event.title)}`;
    case 'file_edit':
      return `edit ${singleLine(event.path)}`;
    case 'terminal': {
      const exit = event.exitCode === undefined ? '' : ` (exit ${event.exitCode})`;
      return `terminal $ ${singleLine(event.command)}${exit}`;
    }
    case 'plan':
      return `plan: ${event.entries.map((e) => `[${e.status}] ${singleLine(e.content, 80)}`).join('; ')}`;
    case 'usage': {
      const parts = [
        event.inputTokens === undefined ? undefined : `in=${event.inputTokens}`,
        event.outputTokens === undefined ? undefined : `out=${event.outputTokens}`,
        event.costUsd === undefined ? undefined : `cost=$${event.costUsd}`,
      ].filter((p) => p !== undefined);
      return `usage: ${parts.join(' ')}`;
    }
    case 'done':
      return `done: ${event.stopReason}`;
    case 'permission_request':
      // The permission.requested core event carries the same request and is printed instead.
      return undefined;
  }
}

/** Human-readable line for a core event, or undefined when it is not worth printing. */
export function renderCoreEvent(event: CoreEvent): string | undefined {
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  switch (event.type) {
    case 'run.started':
      return `run started (agent ${String(payload.agentId)}, mode ${String(payload.mode)})`;
    case 'run.output':
      return renderAgentEvent(event.payload as AgentEvent);
    case 'run.ended': {
      const error = payload.error as { kind?: string; message?: string } | undefined;
      const why = error ? ` - ${error.kind}: ${singleLine(String(error.message))}` : '';
      return `run ended: ${String(payload.state)}${why}`;
    }
    case 'permission.resolved': {
      const reason = payload.reason === undefined ? '' : `, ${String(payload.reason)}`;
      return `permission ${String(payload.tool)}: ${String(payload.decision)} (by ${String(payload.decidedBy)}${reason})`;
    }
    default:
      return undefined;
  }
}
