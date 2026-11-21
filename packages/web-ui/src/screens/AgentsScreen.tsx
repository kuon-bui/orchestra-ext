import React, { useState } from 'react';
import type { AgentInfo } from '@orchestra/protocol';
import { Badge } from '../components/Badge.tsx';
import { Button } from '../components/Button.tsx';
import { TESTIDS } from '../testids.ts';
import type { TranslationDict } from '../store/i18n.ts';

/** The time a cooldown ends, as the user's clock shows it. */
export function formatCooldownEnd(until: number): string {
  return new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function AgentsScreen({
  agents,
  onRefresh,
  onCheckHealth,
  now = Date.now(),
  t,
}: {
  agents: AgentInfo[];
  onRefresh: () => Promise<void>;
  onCheckHealth?: () => Promise<void>;
  /** The clock a cooldown is measured against (only a cooldown that has not ended is shown). */
  now?: number;
  t: TranslationDict;
}): React.ReactElement {
  const [refreshing, setRefreshing] = useState(false);
  const [checking, setChecking] = useState(false);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  const handleCheckHealth = async () => {
    if (!onCheckHealth) return;
    setChecking(true);
    try {
      await onCheckHealth();
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="space-y-4 text-xs">
      <div className="flex items-center justify-between pb-3 border-b border-neutral-800">
        <div>
          <h2 className="text-lg font-semibold text-neutral-100">{t.agents}</h2>
          <p className="text-xs text-neutral-400">{t.agentTitle}</p>
        </div>
        <div className="flex items-center gap-2">
          {onCheckHealth && (
            <Button
              variant="primary"
              size="sm"
              data-testid={TESTIDS.agentsCheck}
              onClick={handleCheckHealth}
              disabled={checking}
            >
              {checking ? t.loading : t.checkAllAgents}
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={handleRefresh} disabled={refreshing}>
            {refreshing ? t.loading : '↻ Refresh'}
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3">
        {agents.map((agent) => {
          const h = agent.health;
          return (
            <div
              key={agent.id}
              className="min-w-0 p-4 bg-neutral-900 border border-neutral-800 rounded-lg space-y-3"
            >
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="min-w-0 text-sm font-semibold text-neutral-100 [overflow-wrap:anywhere]">{agent.id}</span>
                  <Badge variant="default">{agent.transport}</Badge>
                  {agent.version && (
                    <span className="min-w-0 font-mono text-neutral-400 [overflow-wrap:anywhere]">v{agent.version}</span>
                  )}
                </div>
                <Badge variant={h.ready ? 'success' : 'error'}>
                  {h.ready ? t.ready : 'Not Ready'}
                </Badge>
              </div>

              <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-neutral-300">
                <span>
                  {t.roles}:{' '}
                  <span className="font-medium text-neutral-100">{agent.roles.join(', ')}</span>
                </span>
                <span className="flex items-center gap-1.5">
                  <span
                    className={`inline-block w-2 h-2 rounded-full ${h.installed ? 'bg-emerald-500' : 'bg-rose-500'}`}
                  />
                  <span>
                    {t.installed}: {h.installed ? 'yes' : 'no'}
                  </span>
                </span>
                <span className="flex items-center gap-1.5">
                  <span
                    className={`inline-block w-2 h-2 rounded-full ${h.authenticated === true ? 'bg-emerald-500' : h.authenticated === false ? 'bg-rose-500' : 'bg-amber-500'}`}
                  />
                  <span>
                    {t.authenticated}: {String(h.authenticated)}
                  </span>
                </span>
              </div>

              {agent.models && agent.models.length > 0 && (
                <div className="space-y-1 text-neutral-300">
                  <div>{`${t.agentModelsLabel}:`}</div>
                  <ul className="space-y-0.5">
                    {agent.models.map((m) => (
                      <li
                        key={m.id}
                        data-testid={TESTIDS.agentModel(agent.id, m.id)}
                        className="min-w-0 flex flex-wrap items-center gap-x-2 gap-y-0.5"
                      >
                        <span className="min-w-0 font-mono text-neutral-100 [overflow-wrap:anywhere]">{m.id}</span>
                        {m.tier && <Badge variant="default">{m.tier}</Badge>}
                        {m.cooldownUntil !== undefined && m.cooldownUntil > now && (
                          <span
                            data-testid={TESTIDS.agentModelCooldown(agent.id, m.id)}
                            className="text-amber-300"
                          >
                            {t.agentModelCooldown.replace('{time}', formatCooldownEnd(m.cooldownUntil))}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {h.detail && (
                <div className="min-w-0 p-2.5 bg-neutral-950 border border-neutral-800 rounded text-neutral-400 font-mono text-xs [overflow-wrap:anywhere]">
                  {h.detail}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
