export type IdeMethods = {
  'ide.openFile': {
    params: { path: string; line?: number };
    result: null;
  };
  'ide.openDiff': {
    params: { path: string; leftRef: string; rightRef: string; title?: string };
    result: null;
  };
  'ide.notify': {
    params: { level: 'info' | 'warn' | 'error'; message: string; actions?: string[] };
    result: string | null;
  };
  /** The core keeps crashing and the host stopped restarting it: restart it now. `retried` is false when not stopped. */
  'ide.retryCore': {
    params: Record<string, never>;
    result: { retried: boolean };
  };
  'ide.getContext': {
    params: Record<string, never> | undefined;
    result: {
      workspaceRoot: string;
      theme?: 'light' | 'dark';
      language?: 'en' | 'vi';
      selectedCode?: string;
    };
  };
};

export type IdeMethodName = keyof IdeMethods;
export type IdeParams<M extends IdeMethodName> = IdeMethods[M]['params'];
export type IdeResult<M extends IdeMethodName> = IdeMethods[M]['result'];

export type HostBridge = {
  /** Send message to host (core RPC or IDE message) */
  send(message: unknown): void;
  /** Listen to messages from host (RPC response, event notification, IDE push) */
  onMessage(listener: (message: unknown) => void): () => void;
  /** Execute an IDE command handled by host (VS Code or IntelliJ) */
  callIde<M extends IdeMethodName>(method: M, params: IdeParams<M>): Promise<IdeResult<M>>;
};
