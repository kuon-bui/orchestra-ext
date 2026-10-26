import type { ConfigV1 } from '@orchestra/protocol';

type Permissions = NonNullable<ConfigV1['permissions']>;

const DEFAULT_MODE_STRICTNESS: Record<string, number> = {
  allow_listed: 1,
  ask: 2,
  read_only: 3,
};

const NETWORK_STRICTNESS: Record<string, number> = {
  allow: 1,
  ask: 2,
  deny: 3,
};

export type TightenResult = {
  permissions: Permissions;
  warnings: string[];
};

/**
 * Tightens repository permissions against base (defaults + user) permissions.
 *
 * Rules (spec §12):
 * - defaultMode: can only move toward stricter (allow_listed -> ask -> read_only). Loosening dropped + warning.
 * - allowCommands: repo cannot add new allowed commands; effective is intersection. Disallowed additions dropped + warning.
 * - denyCommands: repo can add more deny commands; effective is union.
 * - network: can only move toward stricter (allow -> ask -> deny). Loosening dropped + warning.
 */
export function tightenPermissions(
  base?: Permissions & Record<string, unknown>,
  repo?: Permissions & Record<string, unknown>,
): TightenResult {
  const warnings: string[] = [];
  if (!repo) {
    return {
      permissions: base ? { ...base } : {},
      warnings,
    };
  }

  // Preserve unrecognized keys from repo so validateConfig can detect schema errors
  const result: Record<string, unknown> = {
    ...(base ?? {}),
    ...repo,
  };

  // 1. defaultMode
  if (repo.defaultMode !== undefined) {
    if (base?.defaultMode !== undefined) {
      const baseRank = DEFAULT_MODE_STRICTNESS[base.defaultMode] ?? 0;
      const repoRank = DEFAULT_MODE_STRICTNESS[repo.defaultMode] ?? 0;
      if (repoRank < baseRank) {
        warnings.push(
          `defaultMode cannot be loosened from "${base.defaultMode}" to "${repo.defaultMode}"; keeping "${base.defaultMode}"`,
        );
        result.defaultMode = base.defaultMode;
      } else {
        result.defaultMode = repo.defaultMode;
      }
    } else {
      result.defaultMode = repo.defaultMode;
    }
  }

  // 2. network
  if (repo.network !== undefined) {
    if (base?.network !== undefined) {
      const baseRank = NETWORK_STRICTNESS[base.network] ?? 0;
      const repoRank = NETWORK_STRICTNESS[repo.network] ?? 0;
      if (repoRank < baseRank) {
        warnings.push(
          `network permission cannot be loosened from "${base.network}" to "${repo.network}"; keeping "${base.network}"`,
        );
        result.network = base.network;
      } else {
        result.network = repo.network;
      }
    } else {
      result.network = repo.network;
    }
  }

  // 3. allowCommands
  if (repo.allowCommands !== undefined) {
    const baseSet = new Set(base?.allowCommands ?? []);
    const allowed: string[] = [];
    const disallowed: string[] = [];

    for (const cmd of repo.allowCommands) {
      if (baseSet.has(cmd)) {
        allowed.push(cmd);
      } else {
        disallowed.push(cmd);
      }
    }

    if (disallowed.length > 0) {
      warnings.push(`repo config cannot add new allowCommands: ${disallowed.join(', ')}`);
    }

    result.allowCommands = allowed;
  }

  // 4. denyCommands
  if (repo.denyCommands !== undefined) {
    const baseDeny = base?.denyCommands ?? [];
    const union = [...baseDeny];
    const seen = new Set(baseDeny);

    for (const cmd of repo.denyCommands) {
      if (!seen.has(cmd)) {
        seen.add(cmd);
        union.push(cmd);
      }
    }

    result.denyCommands = union;
  }

  return { permissions: result, warnings };
}
