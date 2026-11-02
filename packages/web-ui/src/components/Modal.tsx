import React from 'react';

export function Modal({
  title,
  isOpen,
  onClose,
  children,
  maxWidth = 'max-w-lg',
}: {
  title?: string;
  isOpen: boolean;
  onClose?: () => void;
  children: React.ReactNode;
  maxWidth?: string;
}): React.ReactElement | null {
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-in fade-in duration-150">
      <div
        className={`w-full ${maxWidth} bg-neutral-900 border border-neutral-800 rounded-lg shadow-xl overflow-hidden`}
        role="dialog"
        aria-modal="true"
      >
        {title && (
          <div className="flex items-center justify-between px-5 py-3 border-b border-neutral-800">
            <h3 className="text-sm font-semibold text-neutral-100">{title}</h3>
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="text-neutral-400 hover:text-neutral-200 transition-colors p-1"
                aria-label="Close"
              >
                ✕
              </button>
            )}
          </div>
        )}
        <div className="p-5">{children}</div>
      </div>
    </div>
  );
}
