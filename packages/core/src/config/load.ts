import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { validateConfig } from '@orchestra/protocol';
import type { ConfigV1 } from '@orchestra/protocol';
import { orchestraHome } from '../util/paths.ts';
import { DEFAULT_CONFIG } from './defaults.ts';
import { tightenPermissions } from './tighten.ts';
import { checkRepoTrust } from './trust.ts';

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
        merged = deepMerge(merged, parsed as Record<string, unknown>);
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

          // Apply tightening rules to repo permissions
          if (repoConfig['permissions']) {
            const tightened = tightenPermissions(
              merged['permissions'] as ConfigV1['permissions'],
              repoConfig['permissions'] as ConfigV1['permissions'],
            );
            warnings.push(...tightened.warnings);
            repoConfig['permissions'] = tightened.permissions;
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

  // 4. Validate merged config with validateConfig
  const validation = validateConfig(merged);
  if (!validation.ok) {
    errors.push(...validation.errors);
  }

  // 5. Trust check on repo agents
  if (repoPath && repoConfig?.['agents']) {
    const repoAgents = repoConfig['agents'] as Record<string, Record<string, unknown>>;
    const trustCheck = checkRepoTrust(repoPath, repoAgents, homeDir);
    untrustedAgents.push(...trustCheck.untrusted);
    for (const id of trustCheck.untrusted) {
      const agents = merged['agents'] as Record<string, Record<string, unknown>> | undefined;
      if (agents?.[id]) {
        agents[id]['untrusted'] = true;
      }
    }
  }

  return {
    config: merged as unknown as ConfigV1,
    errors,
    warnings,
    sources,
    untrustedAgents,
  };
}
