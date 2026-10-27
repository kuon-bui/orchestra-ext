import { buildRegistryAgentConfigs } from '../config/load.ts';
import type { ConfigService } from '../config/watch.ts';
import { AgentRegistry } from './registry.ts';
import type { AgentRegistryOptions } from './registry.ts';

/**
 * A registry built from the loaded config that follows `ConfigService` reloads (agents added, removed
 * or changed). `dispose` stops following; it does not touch sessions.
 */
export function createConfiguredRegistry(
  configService: Pick<ConfigService, 'get' | 'onChange'>,
  options: AgentRegistryOptions = {},
): { registry: AgentRegistry; dispose: () => void } {
  const registry = new AgentRegistry(buildRegistryAgentConfigs(configService.get()), options);
  const dispose = configService.onChange((loaded) => registry.update(buildRegistryAgentConfigs(loaded)));
  return { registry, dispose };
}
