import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { validateConfig } from '@orchestra/protocol';
import type { AgentRole, ConfigV1 } from '@orchestra/protocol';
import type { AgentConfig } from '../agents/registry.ts';
import { builtinAgents } from '../agents/registry.ts';
import { orchestraHome } from '../util/paths.ts';
import { DEFAULT_CONFIG } from './defaults.ts';
import { tightenPermissions } from './tighten.ts';
import { checkRepoTrust, checkRepoVerifyTrust } from './trust.ts';

export type LoadConfigOptions = {
  homeDir?: string;
  overrides?: Partial<ConfigV1>;
};

export type LoadedConfig = {
  config: ConfigV1;
  errors: string[];
  warnings: string[];
  sources: string[];
  untrustedAgents: string[];
  /**
   * The effective `verify` list comes from the repo config and the user has not trusted it (spec section 13):
   * it must not run until `orchestra trust` approves it.
   */
  untrustedVerify: boolean;
};

/** Deep merge two objects. Arrays replace existing arrays. */
export function deepMerge<T extends Record<string, unknown>>(target: T, source: Record<string, unknown>): T {
  const output: Record<string, unknown> = { ...target };
  for (const key of Object.keys(source)) {
    const sourceVal = source[key];
    const targetVal = target[key];
    if (sourceVal === undefined) {
      continue;
    }
    if (
      sourceVal !== null &&
      typeof sourceVal === 'object' &&
      !Array.isArray(sourceVal) &&
      targetVal !== null &&
      typeof targetVal === 'object' &&
      !Array.isArray(targetVal)
    ) {
      output[key] = deepMerge(
        targetVal as Record<string, unknown>,
        sourceVal as Record<string, unknown>,
      );
    } else if (Array.isArray(sourceVal)) {
      output[key] = [...sourceVal];
    } else {
      output[key] = sourceVal;
    }
  }
  return output as T;
}

/**
 * Loads and merges configuration in precedence order:
 * core defaults -> <home>/config.json -> <repo>/.orchestra/orchestra.config.json.
 * Validates the merged result against config.v1 schema.
 * Enforces permission tightening and checks repo agent trust.
 */
export function loadConfig(repoPath?: string, options: LoadConfigOptions = {}): LoadedConfig {
  const homeDir = options.homeDir ?? orchestraHome();
  const errors: string[] = [];
  const warnings: string[] = [];
  const sources: string[] = ['defaults'];
  const untrustedAgents: string[] = [];

  let merged = structuredClone(DEFAULT_CONFIG) as Record<string, unknown>;

  // 1. Home layer (<home>/config.json)
  const homeConfigPath = path.join(homeDir, 'config.json');
  if (existsSync(homeConfigPath)) {
    try {
      const raw = readFileSync(homeConfigPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        sources.push(homeConfigPath);
        const homeObj = parsed as Record<string, unknown>;
        if (homeObj['permissions']) {
          const probe = validateConfig({
            ...DEFAULT_CONFIG,
            permissions: homeObj['permissions'] as ConfigV1['permissions'],
          });
          if (!probe.ok && probe.errors.some((e) => e.includes('/permissions'))) {
            warnings.push(
              `home permissions invalid (${probe.errors.filter((e) => e.includes('/permissions')).join('; ')}); using DEFAULT_CONFIG.permissions`,
            );
            homeObj['permissions'] = structuredClone(DEFAULT_CONFIG.permissions);
          }
        }

        // Per-layer sessionModes validation (home): reject invalid on this layer only.
        // Invalid home sessionModes must error/warn even if repo later provides valid override.
        if (homeObj['agents'] && typeof homeObj['agents'] === 'object' && !Array.isArray(homeObj['agents'])) {
          const homeAgents = homeObj['agents'] as Record<string, unknown>;
          for (const [id, agentVal] of Object.entries(homeAgents)) {
            if (agentVal && typeof agentVal === 'object' && !Array.isArray(agentVal)) {
              const ag = agentVal as Record<string, unknown>;
              if (ag['sessionModes'] !== undefined) {
                const probe = validateConfig({
                  ...DEFAULT_CONFIG,
                  agents: { [id]: { transport: 'acp', command: 'x', sessionModes: ag['sessionModes'] } as any },
                });
                if (!probe.ok && probe.errors.some((e) => e.includes('sessionModes'))) {
                  errors.push(
                    `home sessionModes for agent '${id}' invalid (${probe.errors.filter((e) => e.includes('sessionModes')).join('; ')}); ignoring`,
                  );
                  delete ag['sessionModes'];
                }
              }
            }
          }
        }

        merged = deepMerge(merged, homeObj);
      } else {
        errors.push(`${homeConfigPath}: expected top-level object`);
      }
    } catch (err) {
      errors.push(`${homeConfigPath}: ${(err as Error).message}`);
    }
  }

  // 2. Repo layer (<repo>/.orchestra/orchestra.config.json)
  let repoConfig: Record<string, unknown> | null = null;
  if (repoPath) {
    const repoConfigPath = path.join(repoPath, '.orchestra', 'orchestra.config.json');
    if (existsSync(repoConfigPath)) {
      try {
        const raw = readFileSync(repoConfigPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          sources.push(repoConfigPath);
          repoConfig = structuredClone(parsed) as Record<string, unknown>;

          // Fail-closed before tighten: tighten coerces bad types into schema-valid junk
          // (e.g. denyCommands string → char array) and rewrites invalid defaultMode silently.
          if (repoConfig['permissions']) {
            const rawPerms = repoConfig['permissions'];
            const probe = validateConfig({
              ...DEFAULT_CONFIG,
              permissions: rawPerms as ConfigV1['permissions'],
            });
            if (!probe.ok && probe.errors.some((e) => e.includes('/permissions'))) {
              warnings.push(
                `repo permissions invalid (${probe.errors.filter((e) => e.includes('/permissions')).join('; ')}); ignoring repo permissions`,
              );
              delete repoConfig['permissions'];
            } else {
              const tightened = tightenPermissions(
                merged['permissions'] as ConfigV1['permissions'],
                rawPerms as ConfigV1['permissions'],
              );
              warnings.push(...tightened.warnings);
              repoConfig['permissions'] = tightened.permissions;
            }
          }

          // Per-layer sessionModes validation (repo): reject invalid on this layer only.
          // If repo has invalid sessionModes, delete from repoConfig before merge (so home/default remain).
          if (repoConfig['agents'] && typeof repoConfig['agents'] === 'object' && !Array.isArray(repoConfig['agents'])) {
            const repoAgents = repoConfig['agents'] as Record<string, unknown>;
            for (const [id, agentVal] of Object.entries(repoAgents)) {
              if (agentVal && typeof agentVal === 'object' && !Array.isArray(agentVal)) {
                const ag = agentVal as Record<string, unknown>;
                if (ag['sessionModes'] !== undefined) {
                  const probe = validateConfig({
                    ...DEFAULT_CONFIG,
                    agents: { [id]: { transport: 'acp', command: 'x', sessionModes: ag['sessionModes'] } as any },
                  });
                  if (!probe.ok && probe.errors.some((e) => e.includes('sessionModes'))) {
                    errors.push(
                      `repo sessionModes for agent '${id}' invalid (${probe.errors.filter((e) => e.includes('sessionModes')).join('; ')}); ignoring`,
                    );
                    delete ag['sessionModes'];
                  }
                }
              }
            }
          }

          merged = deepMerge(merged, repoConfig);
        } else {
          errors.push(`${repoConfigPath}: expected top-level object`);
        }
      } catch (err) {
        errors.push(`${repoConfigPath}: ${(err as Error).message}`);
      }
    }
  }

  // 3. Optional programmatic overrides
  if (options.overrides) {
    merged = deepMerge(merged, options.overrides as Record<string, unknown>);
  }

  // 4. Validate; fail-closed permissions so a bad repo permissions block does not wipe agents/roles.
  let validation = validateConfig(merged);
  if (!validation.ok) {
    const permErrors = validation.errors.filter((e) => e.includes('/permissions'));
    if (permErrors.length > 0) {
      merged = {
        ...merged,
        permissions: structuredClone(DEFAULT_CONFIG.permissions),
      };
      warnings.push(
        `permissions invalid (${permErrors.join('; ')}); using DEFAULT_CONFIG.permissions`,
      );
      validation = validateConfig(merged);
    }
    if (!validation.ok) {
      errors.push(...validation.errors);
    }
  }

  // 5. Trust check on repo agents
  if (repoPath && repoConfig?.['agents']) {
    const repoAgents = repoConfig['agents'] as Record<string, Record<string, unknown>>;
    const trustCheck = checkRepoTrust(repoPath, repoAgents, homeDir);
    untrustedAgents.push(...trustCheck.untrusted);
  }

  // 6. Trust check on the repo's verify commands, unless an override replaced them
  const untrustedVerify =
    repoPath !== undefined &&
    options.overrides?.verify === undefined &&
    checkRepoVerifyTrust(repoPath, repoConfig?.['verify'], homeDir).status === 'untrusted';

  return {
    config: merged as unknown as ConfigV1,
    errors,
    warnings,
    sources,
    untrustedAgents,
    untrustedVerify,
  };
}

/**
 * Builds AgentConfig array for AgentRegistry from LoadedConfig (headless agents included: the registry
 * lists them as not ready).
 * Sets untrusted: true for agents listed in loaded.untrustedAgents
 * without mutating the underlying loaded.config.
 */
export function buildRegistryAgentConfigs(loaded: LoadedConfig): AgentConfig[] {
  const result: AgentConfig[] = [];
  const untrustedSet = new Set(loaded.untrustedAgents);
  const builtins = builtinAgents();

  for (const [id, agent] of Object.entries(loaded.config.agents ?? {})) {
    const builtin = builtins.find((b) => b.id === id);
    // The default config names the adapter bare; the pinned copy shipped with core wins (spec §5).
    const isDefaultCommand = agent.command === DEFAULT_CONFIG.agents?.[id]?.command;
    result.push({
      id,
      transport: agent.transport,
      command: builtin && isDefaultCommand ? builtin.command : agent.command,
      args: agent.args,
      env: agent.env,
      roles: (agent.roles as AgentRole[]) ?? ['implementer'],
      maxConcurrent: agent.maxConcurrent ?? 1,
      model: agent.model,
      modelTiers: agent.modelTiers,
      modelByKind: agent.modelByKind,
      sessionModes: agent.sessionModes,
      hint: builtin?.hint,
      untrusted: untrustedSet.has(id),
    });
  }
  return result;
}
