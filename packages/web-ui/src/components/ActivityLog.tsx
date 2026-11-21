import React, { useEffect, useRef } from 'react';
import type { RunRecord, RunState, ToolCallStatus } from '@orchestra/protocol';
import { Badge } from './Badge.tsx';
import type { BadgeVariant } from './Badge.tsx';
import { Button } from './Button.tsx';
import { TESTIDS } from '../testids.ts';
import type { TranslationDict } from '../store/i18n.ts';
import type { ActivityItem, RunBlock } from '../store/timeline.ts';

const fill = (template: string, values: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (whole, key: string) => values[key] ?? whole);

/** A run under way: Stop is offered for it, and its permission requests wait for an answer. */
export const isActiveRun = (run: RunRecord): boolean => run.state === 'starting' || run.state === 'running';

function runVariant(state: RunState): BadgeVariant {
  if (state === 'running' || state === 'starting') return 'running';
  if (state === 'succeeded') return 'success';
  if (state === 'failed' || state === 'timed_out') return 'error';
  return 'default';
}

/** The kind of a tool call, guessed from its title: reading, editing, searching, or else running something. */
function toolIcon(title: string): string {
  const s = title.trim().toLowerCase();
  if (/^(read|view|open|cat|list|ls)\b/.test(s)) return '📖';
  if (/^(edit|write|create|patch|replace|apply|delete|move|rename)\b/.test(s)) return '✏️';
  if (/^(search|grep|find|glob)\b/.test(s)) return '🔍';
  if (/^(fetch|web|http)/.test(s)) return '🌐';
  return '▶';
}

const TOOL_STATUS: Record<
  ToolCallStatus,
  { key: 'toolRunning' | 'toolDone' | 'toolFailed'; className: string }
> = {
  pending: { key: 'toolRunning', className: 'text-blue-300' },
  running: { key: 'toolRunning', className: 'text-blue-300' },
  done: { key: 'toolDone', className: 'text-emerald-400' },
  failed: { key: 'toolFailed', className: 'text-rose-400' },
};

/** Every line may shrink below its content and breaks long paths and commands anywhere (a ~340px sidebar). */
const LINE = 'min-w-0 [overflow-wrap:anywhere] py-0.5 border-b border-dashed border-neutral-800/80';

function time(ts: number): string | null {
  return ts > 0 ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
}

export const ActivityLine = React.memo(function ActivityLine({
  item,
  runActive,
  onOpenPermission,
  t,
}: {
  item: ActivityItem;
  runActive: boolean;
  onOpenPermission: (requestId: string) => void;
  t: TranslationDict;
}): React.ReactElement {
  const at = time(item.ts);
  const stamp = at ? <span className="mr-1 text-neutral-500">{at}</span> : null;
  switch (item.kind) {
    case 'tool': {
      const status = TOOL_STATUS[item.status];
      return (
        <div data-testid={TESTIDS.activityItem} data-kind="tool" className={LINE}>
          {stamp}
          <span className="mr-1">{toolIcon(item.title)}</span>
          <span className="text-neutral-200">{item.title}</span>
          {item.paths && item.paths.length > 0 && (
            <span className="ml-1 font-mono text-neutral-400">{item.paths.join(', ')}</span>
          )}
          <span className={`ml-1 ${status.className}`}>{t[status.key]}</span>
        </div>
      );
    }
    case 'answer':
      return (
        <div
          data-testid={TESTIDS.activityItem}
          data-kind="answer"
          className={`${LINE} whitespace-pre-wrap text-neutral-200`}
        >
          {stamp}💬 {item.text}
        </div>
      );
    case 'thought':
      // Collapsed until clicked (spec §5.2); `<details>` needs no state and works in both IDE webviews.
      return (
        <details data-testid={TESTIDS.activityThought} className={`${LINE} text-neutral-400`}>
          <summary className="cursor-pointer select-none">
            {stamp}💭 {t.thought}
          </summary>
          <p className="mt-1 whitespace-pre-wrap">{item.text}</p>
        </details>
      );
    case 'permission': {
      const who = item.byClient ?? '?';
      const pending = item.outcome === undefined;
      const line = pending
        ? fill(t.permissionAsked, { tool: item.tool })
        : fill(item.outcome === 'allowed' ? t.permissionAllowed : t.permissionRejectedBy, {
            tool: item.tool,
            who,
          });
      return (
        <div
          data-testid={TESTIDS.activityItem}
          data-kind="permission"
          className={`${LINE} ${item.outcome === 'rejected' ? 'text-rose-300' : pending ? 'text-amber-300' : 'text-neutral-300'}`}
        >
          {stamp}🔐 {line}
          {/* Only while the run waits for the answer. */}
          {pending && runActive && (
            <Button
              size="sm"
              variant="primary"
              className="ml-2"
              data-testid={TESTIDS.permissionOpen(item.requestId)}
              onClick={() => onOpenPermission(item.requestId)}
            >
              {t.permissionAnswer}
            </Button>
          )}
        </div>
      );
    }
    case 'agent_plan': {
      // Folded to one line (done/total); the list opens on click.
      const done = item.entries.filter((e) => e.status === 'completed').length;
      return (
        <details data-testid={TESTIDS.activityAgentPlan} className={`${LINE} text-neutral-300`}>
          <summary className="cursor-pointer select-none">
            {stamp}📋 {fill(t.agentPlan, { done: String(done), total: String(item.entries.length) })}
          </summary>
          <ul className="mt-1 space-y-0.5">
            {item.entries.map((e, i) => (
              <li key={i} className="min-w-0 [overflow-wrap:anywhere]">
                {e.status === 'completed' ? '☑' : e.status === 'in_progress' ? '▸' : '☐'} {e.content}
              </li>
            ))}
          </ul>
        </details>
      );
    }
    case 'model_changed':
      return (
        <div
          data-testid={TESTIDS.activityItem}
          data-kind="model_changed"
          className={`${LINE} text-neutral-400`}
        >
          {stamp}🔁{' '}
          {fill(t.modelChanged, {
            from: item.from ?? 'default',
            to: item.to,
            reason: item.reason ?? 'agent',
          })}
        </div>
      );
  }
});

/**
 * One run under a line naming it (kind, agent, model, state, cost) with Stop while it can be stopped, then its log.
 * Memoized: a block the timeline kept (`reuseTimeline`) does not render again when another run gets a new line.
 */
export const RunBlockView = React.memo(function RunBlockView({
  block: { run, items },
  onCancelRun,
  onOpenPermission,
  t,
}: {
  block: RunBlock;
  onCancelRun: (runId: string) => void;
  onOpenPermission: (requestId: string) => void;
  t: TranslationDict;
}): React.ReactElement {
  const active = isActiveRun(run);
  return (
    <div className="min-w-0 space-y-0.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0 text-neutral-400">
        <Badge variant={runVariant(run.state)}>{run.state}</Badge>
        <span className="font-semibold text-neutral-200">{run.kind}</span>
        <span>{run.agentId}</span>
        {run.model && <span className="min-w-0 font-mono [overflow-wrap:anywhere]">{run.model}</span>}
        {typeof run.costUsd === 'number' && <span className="text-emerald-400">${run.costUsd.toFixed(2)}</span>}
        {active && (
          <Button
            size="sm"
            variant="danger"
            data-testid={TESTIDS.runCancel(run.id)}
            onClick={() => onCancelRun(run.id)}
          >
            {t.stopRun}
          </Button>
        )}
      </div>
      {items.map((item, i) => (
        <ActivityLine
          key={`${item.seq}-${i}`}
          item={item}
          runActive={active}
          onOpenPermission={onOpenPermission}
          t={t}
        />
      ))}
    </div>
  );
});

/**
 * The log of some runs, oldest first, each under a line naming the run (kind, agent, model, state, cost) with Stop
 * while it can be stopped. The box scrolls on its own and follows new lines while it is scrolled to the bottom.
 */
export const ActivityLog = React.memo(function ActivityLog({
  blocks,
  onCancelRun,
  onOpenPermission,
  t,
}: {
  blocks: RunBlock[];
  onCancelRun: (runId: string) => void;
  onOpenPermission: (requestId: string) => void;
  t: TranslationDict;
}): React.ReactElement {
  const box = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  // Changes whenever a line is added or a streamed message grows.
  const last = blocks.at(-1)?.items.at(-1);
  const growth = `${blocks.reduce((n, b) => n + b.items.length, 0)}:${last?.seq ?? ''}:${last && 'text' in last ? last.text.length : ''}:${last && last.kind === 'tool' ? last.status : ''}`;
  useEffect(() => {
    const el = box.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [growth]);

  if (blocks.length === 0) return <p className="text-neutral-500">{t.noActivityYet}</p>;
  return (
    <div
      ref={box}
      onScroll={() => {
        const el = box.current;
        if (el) atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 16;
      }}
      className="min-w-0 max-h-72 overflow-y-auto space-y-2 rounded bg-neutral-950/60 border border-neutral-800/60 p-2"
    >
      {blocks.map((block) => (
        <RunBlockView
          key={block.run.id}
          block={block}
          onCancelRun={onCancelRun}
          onOpenPermission={onOpenPermission}
          t={t}
        />
      ))}
    </div>
  );
});
