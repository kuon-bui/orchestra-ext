import React from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'outline' | 'ghost';
export type ButtonSize = 'sm' | 'md' | 'lg';

const VARIANT_STYLES: Record<ButtonVariant, string> = {
  primary: 'bg-blue-600 hover:bg-blue-500 text-white font-medium shadow-sm active:bg-blue-700',
  secondary: 'bg-neutral-800 hover:bg-neutral-700 text-neutral-200 border border-neutral-700',
  danger: 'bg-rose-600 hover:bg-rose-500 text-white font-medium active:bg-rose-700',
  outline: 'border border-neutral-700 text-neutral-300 hover:bg-neutral-800 hover:text-white',
  ghost: 'text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800/50',
};

const SIZE_STYLES: Record<ButtonSize, string> = {
  sm: 'px-2.5 py-1 text-xs rounded',
  md: 'px-3.5 py-1.5 text-sm rounded-md',
  lg: 'px-4 py-2 text-base rounded-md',
};

export function Button({
  children,
  variant = 'secondary',
  size = 'md',
  onClick,
  disabled = false,
  className = '',
  type = 'button',
  'data-testid': testId,
  ...rest
}: {
  children: React.ReactNode;
  variant?: ButtonVariant;
  size?: ButtonSize;
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  className?: string;
  type?: 'button' | 'submit' | 'reset';
  'data-testid'?: string;
} & React.ButtonHTMLAttributes<HTMLButtonElement>): React.ReactElement {
  const base =
    'inline-flex items-center justify-center transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed select-none';
  const vClass = VARIANT_STYLES[variant];
  const sClass = SIZE_STYLES[size];

  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      data-testid={testId}
      className={`${base} ${vClass} ${sClass} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}
