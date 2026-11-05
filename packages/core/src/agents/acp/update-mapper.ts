import type { AgentEvent, StopReason, ToolCallStatus } from '@orchestra/protocol';

// Updates come straight off the wire from an untrusted agent, so every field is checked here rather
// than trusted to match the ACP schema types.
type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

const TOOL_STATUS: Record<string, ToolCallStatus> = {
  pending: 'pending',
  in_progress: 'running',
  completed: 'done',
  failed: 'failed',
};

const STOP_REASON: Record<string, StopReason> = {
  end_turn: 'end_turn',
  cancelled: 'cancelled',
  max_tokens: 'max_tokens',
  // Our StopReason has no "too many turns"; it is the same kind of budget stop as max_tokens.
  max_turn_requests: 'max_tokens',
  refusal: 'refusal',
};

export function mapStopReason(reason: unknown): StopReason {
  return (typeof reason === 'string' ? STOP_REASON[reason] : undefined) ?? 'error';
}

type ToolState = { title: string; status: ToolCallStatus; paths?: string[] };

/**
 * Turns ACP v1 `session/update` payloads into `AgentEvent`s. One instance per session: tool-call
 * state (title/status/locations) persists across updates; the answer text is per prompt turn.
 */
export class UpdateMapper {
  private readonly tools = new Map<string, ToolState>();
  private answer = '';
  private answerMessageId: string | undefined;
  private otherSinceAnswer = false;
  private lastKnownModel: string | undefined;

  /** Answer-channel text of the current turn. */
  get finalText(): string {
    return this.answer;
  }

  setKnownModel(model: string): void {
    this.lastKnownModel = model;
  }

  startTurn(): void {
    this.answer = '';
    this.answerMessageId = undefined;
    this.otherSinceAnswer = false;
  }

  /** Events for one update; `null` when the kind has no `AgentEvent` mapping. */
  map(update: unknown): AgentEvent[] | null {
    if (!isRecord(update)) return null;
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        return this.chunk(update, 'answer');
      case 'agent_thought_chunk':
        return this.chunk(update, 'thought');
      case 'tool_call':
      case 'tool_call_update':
        this.otherSinceAnswer = true;
        return this.toolCall(update, update.sessionUpdate === 'tool_call');
      case 'plan':
        return this.plan(update);
      case 'usage_update':
        return this.usage(update);
      case 'config_option_update':
        return this.configOptionUpdate(update);
      default:
        return null;
    }
  }

  private configOptionUpdate(update: Json): AgentEvent[] | null {
    const options = update.configOptions;
    if (!Array.isArray(options)) return null;
    const modelOption = options.find(
      (o): o is Json => isRecord(o) && (o.category === 'model' || o.id === 'model'),
    );
    if (!modelOption) return null;
    const current = str(modelOption.currentValue);
    if (current === undefined || current === this.lastKnownModel) return null;
    this.lastKnownModel = current;
    return [{ kind: 'model_changed', model: current }];
  }

  private chunk(update: Json, channel: 'answer' | 'thought'): AgentEvent[] {
    const content = update.content;
    const text = isRecord(content) && content.type === 'text' ? str(content.text) : undefined;
    if (text === undefined || text === '') return [];
    if (channel === 'answer') {
      const messageId = str(update.messageId);
      const newMessage =
        (messageId !== undefined &&
          this.answerMessageId !== undefined &&
          messageId !== this.answerMessageId) ||
        this.otherSinceAnswer;
      // Separate answer messages that are clearly distinct (new message id, or tool work in between)
      // so text from two messages does not run together in finalText.
      if (newMessage && this.answer !== '' && !this.answer.endsWith('\n\n')) this.answer += '\n\n';
      this.answer += text;
      if (messageId !== undefined) this.answerMessageId = messageId;
      this.otherSinceAnswer = false;
    }
    return [{ kind: 'message', channel, text }];
  }

  private toolCall(update: Json, isNew: boolean): AgentEvent[] {
    const id = str(update.toolCallId);
    if (id === undefined) return [];
    const prev = isNew ? undefined : this.tools.get(id);
    const status =
      (typeof update.status === 'string' ? TOOL_STATUS[update.status] : undefined) ?? prev?.status;
    const state: ToolState = {
      title: str(update.title) ?? prev?.title ?? '',
      status: status ?? 'pending',
    };
    const paths = Array.isArray(update.locations)
      ? update.locations.map((l) => (isRecord(l) ? str(l.path) : undefined)).filter((p) => p !== undefined)
      : prev?.paths;
    if (paths !== undefined && paths.length > 0) state.paths = paths;
    this.tools.set(id, state);

    const events: AgentEvent[] = [{ kind: 'tool_call', id, ...state }];
    if (Array.isArray(update.content)) {
      for (const c of update.content) {
        const path = isRecord(c) && c.type === 'diff' ? str(c.path) : undefined;
        // The diff text is left to git (WorkspaceManager); ACP only carries old/new full texts.
        if (path !== undefined) events.push({ kind: 'file_edit', path });
      }
    }
    return events;
  }

  private plan(update: Json): AgentEvent[] {
    if (!Array.isArray(update.entries)) return [];
    const entries = update.entries
      .filter(isRecord)
      .map((e) => ({ content: str(e.content) ?? '', status: str(e.status) ?? 'pending' }));
    return [{ kind: 'plan', entries }];
  }

  /**
   * ACP v1 `usage_update` reports context-window occupancy (`used`/`size`), which is not an
   * input/output split, so those are not mapped. `costUsd` is `cost.amount` when the currency is
   * USD and is the CUMULATIVE session cost: consumers keep the latest value, they do not sum.
   * `inputTokens`/`outputTokens` are only filled when the agent puts numeric values under `_meta`.
   */
  private usage(update: Json): AgentEvent[] {
    const event: Extract<AgentEvent, { kind: 'usage' }> = { kind: 'usage' };
    const cost = update.cost;
    if (isRecord(cost) && cost.currency === 'USD' && num(cost.amount) !== undefined) {
      event.costUsd = num(cost.amount);
    }
    const meta = update._meta;
    if (isRecord(meta)) {
      const input = num(meta.inputTokens);
      const output = num(meta.outputTokens);
      if (input !== undefined) event.inputTokens = input;
      if (output !== undefined) event.outputTokens = output;
    }
    return Object.keys(event).length > 1 ? [event] : [];
  }
}
