import type * as vscode from 'vscode';

export type MachineSettings = {
  /** `orchestra.corePath` from the user settings; undefined when unset or blank. */
  corePath?: string;
  /** `orchestra.coreEnv` from the user settings, string values only. */
  coreEnv: Record<string, string>;
};

type MachineKey = 'corePath' | 'coreEnv';

const warnedKeys = new WeakMap<object, Set<MachineKey>>();

/**
 * `orchestra.corePath` names the binary the extension spawns and `orchestra.coreEnv` can set PATH, NODE_OPTIONS or
 * CLAUDE_CODE_EXECUTABLE for it, so a cloned repository's `.vscode/settings.json` must never set them. Both are
 * declared `machine`-scoped; here only the user (global) value is read, whatever the workspace says, and a
 * workspace value is reported once per setting.
 */
export function readMachineSettings(
  vsc: typeof vscode,
  warn: (message: string) => void = (m) => console.warn(m),
): MachineSettings {
  const config = vsc.workspace.getConfiguration?.('orchestra');
  const warned = warnedKeys.get(vsc) ?? new Set<MachineKey>();
  warnedKeys.set(vsc, warned);
  const globalValue = <T>(key: MachineKey): T | undefined => {
    const info = config?.inspect?.<T>(key);
    if (
      (info?.workspaceValue !== undefined || info?.workspaceFolderValue !== undefined) &&
      !warned.has(key)
    ) {
      warned.add(key);
      warn(
        `Orchestra: ignoring orchestra.${key} from the workspace settings; set it in your user settings instead.`,
      );
    }
    return info?.globalValue;
  };

  const path = globalValue<unknown>('corePath');
  const env = globalValue<unknown>('coreEnv');
  const coreEnv: Record<string, string> = {};
  if (typeof env === 'object' && env !== null && !Array.isArray(env)) {
    for (const [k, v] of Object.entries(env)) if (typeof v === 'string') coreEnv[k] = v;
  }
  return {
    corePath: typeof path === 'string' && path.trim().length > 0 ? path.trim() : undefined,
    coreEnv,
  };
}
