export class MockUri {
  readonly scheme: string;
  readonly authority: string;
  readonly path: string;
  readonly query: string;
  readonly fragment: string;
  readonly fsPath: string;

  constructor(scheme: string, authority: string, path: string, query = '', fragment = '') {
    this.scheme = scheme;
    this.authority = authority;
    this.path = path;
    this.query = query;
    this.fragment = fragment;
    this.fsPath = path;
  }

  static file(fsPath: string): MockUri {
    return new MockUri('file', '', fsPath.replace(/\\/g, '/'));
  }

  static parse(value: string): MockUri {
    const u = new URL(value);
    return new MockUri(u.protocol.replace(':', ''), u.host, u.pathname, u.search, u.hash);
  }

  static joinPath(base: MockUri, ...pathSegments: string[]): MockUri {
    const joined = [base.path, ...pathSegments].join('/').replace(/\/+/g, '/');
    return new MockUri(base.scheme, base.authority, joined);
  }

  toString(): string {
    return `${this.scheme}://${this.authority}${this.path}${this.query ? `?${this.query}` : ''}${this.fragment ? `#${this.fragment}` : ''}`;
  }
}

export class MockEventEmitter<T> {
  private listeners: ((e: T) => void)[] = [];

  get event() {
    return (listener: (e: T) => void) => {
      this.listeners.push(listener);
      return {
        dispose: () => {
          this.listeners = this.listeners.filter((l) => l !== listener);
        },
      };
    };
  }

  fire(data: T): void {
    for (const l of this.listeners) l(data);
  }

  dispose(): void {
    this.listeners = [];
  }
}

export class MockDisposable {
  private readonly callOnDispose: () => void;
  constructor(callOnDispose: () => void) {
    this.callOnDispose = callOnDispose;
  }
  dispose(): void {
    this.callOnDispose();
  }
}

export const StatusBarAlignment = {
  Left: 1,
  Right: 2,
} as const;

export class MockRange {
  readonly startLine: number;
  readonly startCharacter: number;
  readonly endLine: number;
  readonly endCharacter: number;

  constructor(
    startLine: number,
    startCharacter: number,
    endLine: number,
    endCharacter: number,
  ) {
    this.startLine = startLine;
    this.startCharacter = startCharacter;
    this.endLine = endLine;
    this.endCharacter = endCharacter;
  }
}

export function createMockVscode() {
  const executedCommands: { command: string; args: unknown[] }[] = [];
  const registeredCommands = new Map<string, (...args: unknown[]) => unknown>();
  const messages: { level: 'info' | 'warn' | 'error'; message: string; items: string[] }[] = [];
  // User (global) settings, and workspace settings that override them for `get` (as in VS Code).
  const settings = new Map<string, unknown>();
  const workspaceSettings = new Map<string, unknown>();

  return {
    Uri: MockUri,
    Range: MockRange,
    EventEmitter: MockEventEmitter,
    Disposable: MockDisposable,
    StatusBarAlignment,
    commands: {
      registerCommand(command: string, callback: (...args: unknown[]) => unknown) {
        registeredCommands.set(command, callback);
        return new MockDisposable(() => registeredCommands.delete(command));
      },
      async executeCommand(command: string, ...args: unknown[]) {
        executedCommands.push({ command, args });
        const handler = registeredCommands.get(command);
        if (handler) {
          return handler(...args);
        }
        return undefined;
      },
      getExecuted: () => executedCommands,
    },
    window: {
      state: { focused: true },
      activeTextEditor: undefined as { document: { getText: (range?: unknown) => string } } | undefined,
      showInformationMessage: async (message: string, ...items: string[]) => {
        messages.push({ level: 'info', message, items });
        return items[0];
      },
      showWarningMessage: async (message: string, ...items: string[]) => {
        messages.push({ level: 'warn', message, items });
        return items[0];
      },
      showErrorMessage: async (message: string, ...items: string[]) => {
        messages.push({ level: 'error', message, items });
        return items[0];
      },
      createStatusBarItem: (..._args: unknown[]) => {
        void _args;
        let text = '';
        let tooltip = '';
        let command: unknown = '';
        let visible = false;

        return {
          get text() {
            return text;
          },
          set text(val: string) {
            text = val;
          },
          get tooltip() {
            return tooltip;
          },
          set tooltip(val: string) {
            tooltip = val;
          },
          get command() {
            return command;
          },
          set command(val: unknown) {
            command = val;
          },
          show: () => {
            visible = true;
          },
          hide: () => {
            visible = false;
          },
          dispose: () => {},
          isVisible: () => visible,
        };
      },
      registerWebviewViewProvider: (viewId: string, provider: unknown, options?: unknown) => {
        void viewId;
        void provider;
        void options;
        return new MockDisposable(() => {});
      },
      getMessages: () => messages,
    },
    workspace: {
      // Settings are keyed `section.key`; tests set them with `setSetting`.
      getConfiguration: (section?: string) => ({
        get: <T>(key: string, defaultValue?: T): T | undefined => {
          const full = section ? `${section}.${key}` : key;
          if (workspaceSettings.has(full)) return workspaceSettings.get(full) as T;
          return (settings.has(full) ? settings.get(full) : defaultValue) as T | undefined;
        },
        inspect: <T>(key: string) => {
          const full = section ? `${section}.${key}` : key;
          return {
            key: full,
            globalValue: settings.get(full) as T | undefined,
            workspaceValue: workspaceSettings.get(full) as T | undefined,
            workspaceFolderValue: undefined as T | undefined,
          };
        },
      }),
      setSetting: (key: string, value: unknown) => {
        settings.set(key, value);
      },
      setWorkspaceSetting: (key: string, value: unknown) => {
        workspaceSettings.set(key, value);
      },
      registerTextDocumentContentProvider: (scheme: string, provider: unknown) => {
        void scheme;
        void provider;
        return new MockDisposable(() => {});
      },
      workspaceFolders: [
        {
          uri: MockUri.file(process.cwd()),
          name: 'workspace',
          index: 0,
        },
      ],
      asRelativePath: (pathOrUri: string | MockUri) => {
        const str = typeof pathOrUri === 'string' ? pathOrUri : pathOrUri.fsPath;
        return str.replace(/^[A-Za-z]:[/\\]/, '').replace(/\\/g, '/');
      },
    },
  };
}
