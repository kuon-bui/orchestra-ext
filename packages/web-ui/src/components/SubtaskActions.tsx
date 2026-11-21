import React, { useState } from 'react';
import type { SubtaskRecord } from '@orchestra/protocol';
import { Button } from './Button.tsx';
import { Modal } from './Modal.tsx';
import { TESTIDS } from '../testids.ts';
import type { TranslationDict } from '../store/i18n.ts';

/**
 * Retry/Skip/Reassign of a `failed` or `blocked` subtask (nothing otherwise), each shown when its handler is given.
 * Skip asks first; Reassign asks for the agent. The board, the result screen and the task screen all use it.
 */
export function SubtaskActions({
  subtask,
  onRetry,
  onSkip,
  onReassign,
  className = 'flex flex-wrap items-center gap-2',
  t,
}: {
  subtask: SubtaskRecord;
  onRetry?: (subtaskId: string) => void;
  onSkip?: (subtaskId: string, reason?: string) => void;
  onReassign?: (subtaskId: string, agentId: string) => void;
  /** Classes of the button row. */
  className?: string;
  t: TranslationDict;
}): React.ReactElement | null {
  const [confirmSkip, setConfirmSkip] = useState(false);
  const [agent, setAgent] = useState<string | null>(null);
  if (subtask.state !== 'failed' && subtask.state !== 'blocked') return null;
  if (!onRetry && !onSkip && !onReassign) return null;
  const key = subtask.key;
  return (
    <div className={className}>
      {onRetry && (
        <Button
          size="sm"
          variant="primary"
          data-testid={TESTIDS.subtaskRetry(key)}
          onClick={() => onRetry(subtask.id)}
        >
          {t.retry}
        </Button>
      )}
      {onSkip && (
        <Button
          size="sm"
          variant="danger"
          data-testid={TESTIDS.subtaskSkip(key)}
          onClick={() => setConfirmSkip(true)}
        >
          {t.skip}
        </Button>
      )}
      {onReassign && (
        <Button
          size="sm"
          variant="outline"
          data-testid={TESTIDS.subtaskReassign(key)}
          onClick={() => setAgent(subtask.assignedAgent ?? '')}
        >
          {t.reassign}
        </Button>
      )}

      <Modal title={t.skipConfirmTitle} isOpen={confirmSkip} onClose={() => setConfirmSkip(false)}>
        <div className="space-y-4 text-xs">
          <p className="text-neutral-300">{t.skipConfirmMessage}</p>
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-neutral-800">
            <Button variant="ghost" onClick={() => setConfirmSkip(false)}>
              {t.cancel}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                onSkip?.(subtask.id);
                setConfirmSkip(false);
              }}
            >
              {t.skip}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal title={t.reassign} isOpen={agent !== null} onClose={() => setAgent(null)}>
        <div className="space-y-4 text-xs">
          <label className="block space-y-1.5">
            <span className="block text-neutral-300 font-medium">{t.reassignTo}:</span>
            <input
              type="text"
              value={agent ?? ''}
              onChange={(e) => setAgent(e.target.value)}
              placeholder="agent-id"
              className="w-full px-3 py-1.5 bg-neutral-900 border border-neutral-800 rounded text-neutral-100"
            />
          </label>
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-neutral-800">
            <Button variant="ghost" onClick={() => setAgent(null)}>
              {t.cancel}
            </Button>
            <Button
              variant="primary"
              disabled={!agent?.trim()}
              onClick={() => {
                const id = agent?.trim();
                if (id) onReassign?.(subtask.id, id);
                setAgent(null);
              }}
            >
              {t.reassign}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
