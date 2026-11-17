import React, { useEffect, useState } from 'react';
import { Button } from '../components/Button.tsx';
import { TESTIDS } from '../testids.ts';
import type { PendingPermission } from '../store/types.ts';
import type { TranslationDict } from '../store/i18n.ts';

export function PermissionScreen({
  request,
  onRespond,
  t,
}: {
  request: PendingPermission;
  onRespond: (requestId: string, optionId: string) => Promise<void>;
  t: TranslationDict;
}): React.ReactElement {
  const [secondsLeft, setSecondsLeft] = useState<number>(() => {
    if (request.expiresAt) {
      return Math.max(0, Math.round((request.expiresAt - Date.now()) / 1000));
    }
    return 120;
  });
  const [responding, setResponding] = useState(false);

  useEffect(() => {
    setSecondsLeft(
      request.expiresAt ? Math.max(0, Math.round((request.expiresAt - Date.now()) / 1000)) : 120,
    );
    const timer = setInterval(() => {
      setSecondsLeft((s) => {
        if (s <= 1) {
          clearInterval(timer);
          // Auto-respond with first deny option if timeout expired
          const denyOpt = request.options.find((o) => o.kind.startsWith('reject') || o.kind.startsWith('deny'));
          if (denyOpt) void onRespond(request.requestId, denyOpt.optionId);
          return 0;
        }
        return s - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [request.requestId, request.expiresAt, onRespond, request.options]);

  const handleSelectOption = async (optionId: string) => {
    setResponding(true);
    try {
      await onRespond(request.requestId, optionId);
    } catch {
      setResponding(false);
    }
  };

  return (
    <div className="space-y-4 text-xs">
      <div className="border-b border-neutral-800 pb-2">
        <h3 className="text-base font-semibold text-neutral-100">{t.permissionTitle}</h3>
        <p className="text-neutral-400 mt-1" data-testid={TESTIDS.permissionPrompt}>{t.permissionPrompt}</p>
      </div>

      <div className="p-3 bg-neutral-950 border border-neutral-800 rounded-lg space-y-2 font-mono">
        <div>
          <span className="text-neutral-400 font-sans">{t.toolLabel}: </span>
          <span className="text-blue-400 font-bold">{request.tool}</span>
        </div>
        {request.command && (
          <div>
            <span className="text-neutral-400 font-sans">{t.commandLabel}: </span>
            <span className="text-emerald-300 break-all">{request.command}</span>
          </div>
        )}
        {request.path && (
          <div>
            <span className="text-neutral-400 font-sans">{t.pathLabel}: </span>
            <span className="text-amber-300 break-all">{request.path}</span>
          </div>
        )}
      </div>

      <div className="flex items-center justify-between text-xs text-neutral-400 pt-1">
        <span>
          {t.countdown}
          <span className={`font-mono font-bold ${secondsLeft <= 30 ? 'text-rose-400 animate-pulse' : 'text-neutral-200'}`}>
            {secondsLeft}s
          </span>
        </span>
      </div>

      <div className="flex flex-col gap-2 pt-2 border-t border-neutral-800">
        {request.options.map((opt) => {
          const isAllowOnce =
            opt.kind === 'allow_once' ||
            opt.name.toLowerCase().includes('allow once') ||
            opt.name.toLowerCase().includes('cho phép 1 lần');
          return (
            <Button
              key={opt.optionId}
              variant={opt.kind.startsWith('allow') ? 'primary' : 'danger'}
              size="md"
              data-testid={isAllowOnce ? TESTIDS.permissionAllowOnce : undefined}
              disabled={responding}
              onClick={() => handleSelectOption(opt.optionId)}
              className="w-full text-left justify-start"
            >
              {opt.name}
            </Button>
          );
        })}
      </div>
    </div>
  );
}
