import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentRole, HealthStatus } from '@orchestra/protocol';
import { which } from '../util/which.ts';
import { AcpAdapter } from './acp/acp-adapter.ts';
import type { AgentAdapter } from './types.ts';

export type AgentConfig = {
  id: string;
  transport: 'acp';
  /** Executable name (resolved on PATH) or absolute path. */
  command: string;
  args?: string[];
  env?: Record<string, string>;
  roles: AgentRole[];
  maxConcurrent: number;
  /** Shown with a failed health check when the agent is installed but did not answer `initialize`. */
  hint?: string;
  /** True when repo layer configured command/args/env without trust approval. */
  untrusted?: boolean;
};

/** Spec §5: the adapter probe is bounded so a hung agent cannot stall the workspace opening. */
export const HEALTH_TIMEOUT_MS = 15_000;

const CORE_PACKAGE_DIR = fileURLToPath(new URL('../../', import.meta.url));

/**
 * Spec §5: the ACP adapters ship pinned with core and are never fetched with `npx …@latest`. The
 * package's own `node_modules/.bin` wins; a bare name falls back to PATH.
 */
export function resolveBundledBin(bin: string, packageDir: string = CORE_PACKAGE_DIR): string {
  return which(path.join(packageDir, 'node_modules', '.bin', bin)) ?? bin;
}

export function builtinAgents(packageDir: string = CORE_PACKAGE_DIR): AgentConfig[] {
  return [
    {
      id: 'claude',
      transport: 'acp',
      command: resolveBundledBin('claude-agent-acp', packageDir),
      roles: ['planner', 'implementer', 'reviewer'],
      maxConcurrent: 2,
      hint: 'Sign in to Claude Code (run `claude` once and log in)',
    },
    {
      id: 'codex',
      transport: 'acp',
      command: resolveBundledBin('codex-acp', packageDir),
      roles: ['implementer', 'reviewer'],
      maxConcurrent: 2,
      hint: 'Install Codex CLI and run `codex login`',
    },
  ];
}

export type AgentRegistryOptions = {
  healthTimeoutMs?: number;
};

/** The configured agents and their adapters. Config loading arrives with the config module. */
export class AgentRegistry {
  private readonly configs = new Map<string, AgentConfig>();
  private readonly adapterMap = new Map<string, AgentAdapter>();
  private readonly healthTimeoutMs: number;

  constructor(configs: AgentConfig[], options: AgentRegistryOptions = {}) {
    this.healthTimeoutMs = options.healthTimeoutMs ?? HEALTH_TIMEOUT_MS;
    for (const config of configs) {
      if (this.configs.has(config.id)) throw new Error(`duplicate agent id: ${config.id}`);
      this.configs.set(config.id, config);
      this.adapterMap.set(config.id, this.adapterFor(config));
    }
  }

  ids(): string[] {
    return [...this.configs.keys()];
  }

  config(id: string): AgentConfig | undefined {
    return this.configs.get(id);
  }

  /** The adapters by agent id, in the shape `RunManager` takes. */
  adapters(): Map<string, AgentAdapter> {
    return this.adapterMap;
  }

  /**
   * Spawns the agent, sends `initialize`, kills it. Never calls `authenticate`, so login problems only
   * show up when a session is opened (`authenticated` stays `'unknown'`).
   */
  async healthCheck(id: string): Promise<HealthStatus> {
    const config = this.configs.get(id);
    if (!config) {
      return {
        ready: false,
        installed: false,
        authenticated: 'unknown',
        detail: `unknown agent: ${id}`,
        hint: 'Add the agent to the Orchestra config.',
      };
    }
    if (config.untrusted) {
      return {
        ready: false,
        installed: true,
        authenticated: 'unknown',
        detail: `agent '${id}' configured by repository is untrusted`,
        hint: 'run `orchestra trust`',
      };
    }
    // A dedicated adapter so the short startup bound does not apply to real sessions.
    const probe = this.adapterFor(config, this.healthTimeoutMs);
    const status = await probe.healthCheck();
    if (!status.ready && status.installed && config.hint) return { ...status, hint: config.hint };
    return status;
  }

  private adapterFor(config: AgentConfig, startupTimeoutMs?: number): AcpAdapter {
    return new AcpAdapter({
      id: config.id,
      command: config.command,
      args: config.args,
      env: config.env,
      startupTimeoutMs,
    });
  }
}
