import React from 'react';

export type BadgeVariant =
  | 'default'
  | 'success'
  | 'warning'
  | 'error'
  | 'info'
  | 'running'
  | 'merged';

const VARIANT_CLASSES: Record<BadgeVariant, string> = {
  default: 'bg-neutral-800 text-neutral-300 border-neutral-700',
  success: 'bg-emerald-950/60 text-emerald-300 border-emerald-800',
  warning: 'bg-amber-950/60 text-amber-300 border-amber-800',
  error: 'bg-rose-950/60 text-rose-300 border-rose-800',
  info: 'bg-sky-950/60 text-sky-300 border-sky-800',
  running: 'bg-blue-950/60 text-blue-300 border-blue-800 animate-pulse',
  merged: 'bg-purple-950/60 text-purple-300 border-purple-800',
};

export function Badge({
  children,
  variant = 'default',
  className = '',
}: {
  children: React.ReactNode;
  variant?: BadgeVariant;
  className?: string;
}): React.ReactElement {
  const base = 'inline-flex items-center px-2 py-0.5 rounded text-xs font-medium border';
  const vClass = VARIANT_CLASSES[variant] ?? VARIANT_CLASSES.default;
  return <span className={`${base} ${vClass} ${className}`}>{children}</span>;
}
