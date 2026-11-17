import React from 'react';
import type { RunRecord, RunState } from '@orchestra/protocol';
import { Badge } from '../components/Badge.tsx';
import type { BadgeVariant } from '../components/Badge.tsx';
import { Button } from '../components/Button.tsx';
import { TESTIDS } from '../testids.ts';
import type { TranslationDict } from '../store/i18n.ts';

function runStateBadgeVariant(state: RunState): BadgeVariant {
  switch (state) {
    case 'running':
    case 'starting':
      return 'running';
    case 'succeeded':
      return 'success';
    case 'failed':
      return 'error';
    case 'cancelled':
      return 'default';
    default:
      return 'default';
  }
}

export function ActivityFeedScreen({
  runs,
  onCancelRun,
  t,
}: {
  runs: RunRecord[];
  onCancelRun?: (runId: string) => void;
  t: TranslationDict;
}): React.ReactElement {
  return (
    <div className="space-y-4">
      <div className="pb-3 border-b border-neutral-800">
        <h2 className="text-lg font-semibold text-neutral-100">{t.activity}</h2>
        <p className="text-xs text-neutral-400">{t.activeRuns}</p>
      </div>

      {runs.length === 0 ? (
        <div className="p-8 text-center text-xs text-neutral-400 border border-dashed border-neutral-800 rounded-lg">
          {t.noActivity}
        </div>
      ) : (
        <div className="grid gap-3">
          {runs.map((r) => {
            const cost = typeof r.costUsd === 'number' ? `$${r.costUsd.toFixed(2)}` : null;
            const isRunning = r.state === 'running' || r.state === 'starting';
            return (
              <div
                key={r.id}
                className="p-4 bg-neutral-900 border border-neutral-800 rounded-lg space-y-2 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Badge variant={runStateBadgeVariant(r.state)}>{r.state}</Badge>
                    <span className="font-semibold text-neutral-200">[{r.kind}]</span>
                    {r.subtaskId && (
                      <span className="font-mono text-neutral-400">subtask: {r.subtaskId}</span>
                    )}
                  </div>
                  <div className="flex items-center gap-2 text-neutral-400 font-mono">
                    {cost && <span className="text-emerald-400 font-semibold">{cost}</span>}
                    {isRunning && onCancelRun && (
                      <Button
                        size="sm"
                        variant="danger"
                        data-testid={TESTIDS.runCancel(r.id)}
                        onClick={() => onCancelRun(r.id)}
                      >
                        {t.stopRun}
                      </Button>
                    )}
                    {r.startedAt && (
                      <span>
                        {new Date(r.startedAt).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                          second: '2-digit',
                        })}
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-4 text-neutral-300">
                  <span>
                    {t.agent}: <Badge variant="default">{r.agentId}</Badge>
                  </span>
                  {r.stopReason && (
                    <span className="text-neutral-400">stop: {r.stopReason}</span>
                  )}
                </div>

                {r.finalText && (
                  <div className="mt-2 p-2.5 bg-neutral-950 border border-neutral-800/80 rounded font-mono text-neutral-300 whitespace-pre-wrap max-h-48 overflow-y-auto">
                    {r.finalText}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
