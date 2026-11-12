import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentConfigV1, PermissionMode } from '@orchestra/protocol';
import { orchestraHome, repoHash } from '../util/paths.ts';

export type AgentExecSpec = {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** sessionModes affect trust because they change what the agent is allowed to do. */
  sessionModes?: Partial<Record<PermissionMode, string>>;
};

/** Canonical JSON with deterministically sorted keys, omitting undefined values. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const k of keys) {
    const val = obj[k];
    if (val !== undefined) {
      entries.push(`${JSON.stringify(k)}:${canonicalJson(val)}`);
    }
  }
  return '{' + entries.join(',') + '}';
}

/** Compute sha256 of canonical JSON of { command, args, env, sessionModes }. */
export function computeAgentTrustHash(spec: AgentExecSpec): string {
  const json = canonicalJson({
    command: spec.command,
    args: spec.args,
    env: spec.env,
    sessionModes: spec.sessionModes,
  });
  return createHash('sha256').update(json).digest('hex');
}

/**
 * The trust map key of a repo's `verify` list, next to its agents' hashes. An agent of that id is never
 * trusted, so no repo can pass its verify list off as an agent spec (or the other way round).
 */
export const VERIFY_TRUST_KEY = ':verify';

/** sha256 of the canonical JSON of `{ verify }`: any edit, reorder or addition needs trusting again. */
export function computeVerifyTrustHash(verify: readonly string[]): string {
  return createHash('sha256')
    .update(canonicalJson({ verify }))
    .digest('hex');
}

export type VerifyTrustStatus = {
  status: 'trusted' | 'untrusted' | 'not_applicable';
  commands: string[];
  currentHash?: string;
  expectedHash?: string;
};

/**
 * Spec section 13: commands from the repo config run only once the user trusted them. A repo that lists no
 * verify command (or an empty list) needs no trust.
 */
export function checkRepoVerifyTrust(
  repoPath: string,
  repoVerify: unknown,
  homeDir?: string,
): VerifyTrustStatus {
  if (!Array.isArray(repoVerify) || repoVerify.length === 0) {
    return { status: 'not_applicable', commands: [] };
  }
  const commands = repoVerify.map(String);
  const currentHash = computeVerifyTrustHash(commands);
  const expectedHash = getRepoTrustMap(homeDir)[repoHash(repoPath)]?.[VERIFY_TRUST_KEY];
  return {
    status: expectedHash === currentHash ? 'trusted' : 'untrusted',
    commands,
    currentHash,
    ...(expectedHash === undefined ? {} : { expectedHash }),
  };
}

/** Returns true if the repo agent specifies command, args, env, or sessionModes. */
export function agentRequiresTrust(spec: Partial<AgentConfigV1>): boolean {
  return (
    spec.command !== undefined ||
    spec.args !== undefined ||
    spec.env !== undefined ||
    spec.sessionModes !== undefined
  );
}

export function getTrustFilePath(homeDir?: string): string {
  return path.join(homeDir ?? orchestraHome(), 'trust.json');
}

/** Read <home>/trust.json: mapping of repoHash -> { agentId: hash }. */
export function getRepoTrustMap(homeDir?: string): Record<string, Record<string, string>> {
  const file = getTrustFilePath(homeDir);
  if (!existsSync(file)) return {};
  try {
    const content = readFileSync(file, 'utf8');
    return JSON.parse(content) as Record<string, Record<string, string>>;
  } catch {
    return {};
  }
}

/** Write <home>/trust.json atomically/safely. */
export function saveRepoTrustMap(
  map: Record<string, Record<string, string>>,
  homeDir?: string,
): void {
  const file = getTrustFilePath(homeDir);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(map, null, 2) + '\n', { mode: 0o600 });
}

export type CheckTrustResult = {
  trusted: string[];
  untrusted: string[];
  notApplicable: string[];
};

/** Checks trust status for agents defined in repo layer. */
export function checkRepoTrust(
  repoPath: string,
  repoAgents?: Record<string, Partial<AgentConfigV1>>,
  homeDir?: string,
): CheckTrustResult {
  const trusted: string[] = [];
  const untrusted: string[] = [];
  const notApplicable: string[] = [];

  if (!repoAgents) {
    return { trusted, untrusted, notApplicable };
  }

  const hash = repoHash(repoPath);
  const trustMap = getRepoTrustMap(homeDir);
  const repoTrust = trustMap[hash] ?? {};

  for (const [id, agent] of Object.entries(repoAgents)) {
    if (!agentRequiresTrust(agent)) {
      notApplicable.push(id);
      continue;
    }
    const currentHash = computeAgentTrustHash(agent);
    if (repoTrust[id] === currentHash) {
      trusted.push(id);
    } else {
      untrusted.push(id);
    }
  }

  return { trusted, untrusted, notApplicable };
}


export type TrustAgentOptions = {
  repoPath: string;
  agentId?: string;
  homeDir?: string;
};

type RepoConfigFile = { agents?: Record<string, Partial<AgentConfigV1>>; verify?: unknown };

function readRepoConfigFile(configFile: string): RepoConfigFile {
  try {
    return JSON.parse(readFileSync(configFile, 'utf8')) as RepoConfigFile;
  } catch (err) {
    throw new Error(`Failed to parse ${configFile}: ${(err as Error).message}`);
  }
}

const repoConfigPath = (repoPath: string) => path.join(repoPath, '.orchestra', 'orchestra.config.json');

/**
 * Approves trust for an agent, or for every agent requiring trust and the `verify` list, in a repository.
 * Reads repo config from <repo>/.orchestra/orchestra.config.json.
 */
export function trustRepoAgent(opts: TrustAgentOptions): {
  approved: string[];
  verifyApproved: boolean;
  verifyCommands?: string[];
} {
  const configFile = repoConfigPath(opts.repoPath);
  if (!existsSync(configFile)) {
    throw new Error(`Orchestra config not found at ${configFile}`);
  }
  const repoConfig = readRepoConfigFile(configFile);

  const agents = repoConfig.agents ?? {};
  const hash = repoHash(opts.repoPath);
  const trustMap = getRepoTrustMap(opts.homeDir);
  const repoTrust = (trustMap[hash] ??= {});

  const approved: string[] = [];
  let verifyApproved = false;
  let verifyCommands: string[] | undefined;

  if (opts.agentId) {
    const agent = agents[opts.agentId];
    if (!agent || opts.agentId === VERIFY_TRUST_KEY) {
      throw new Error(`Agent "${opts.agentId}" not found in ${configFile}`);
    }
    if (!agentRequiresTrust(agent)) {
      throw new Error(`Agent "${opts.agentId}" does not define command, args, env, or sessionModes in repo config`);
    }
    repoTrust[opts.agentId] = computeAgentTrustHash(agent);
    approved.push(opts.agentId);
  } else {
    for (const [id, agent] of Object.entries(agents)) {
      if (id !== VERIFY_TRUST_KEY && agentRequiresTrust(agent)) {
        repoTrust[id] = computeAgentTrustHash(agent);
        approved.push(id);
      }
    }
    const verify = checkRepoVerifyTrust(opts.repoPath, repoConfig.verify, opts.homeDir);
    if (verify.currentHash !== undefined) {
      repoTrust[VERIFY_TRUST_KEY] = verify.currentHash;
      verifyApproved = true;
      verifyCommands = verify.commands;
    }
  }

  saveRepoTrustMap(trustMap, opts.homeDir);
  return { approved, verifyApproved, ...(verifyCommands ? { verifyCommands } : {}) };
}

export type AgentTrustStatus = {
  agentId: string;
  status: 'trusted' | 'untrusted' | 'not_applicable';
  expectedHash?: string;
  currentHash?: string;
};

/** Lists trust status for all agents and the `verify` list of <repo>/.orchestra/orchestra.config.json. */
export function listRepoAgentTrust(opts: {
  repoPath: string;
  homeDir?: string;
}): { agents: AgentTrustStatus[]; verify: VerifyTrustStatus } {
  const configFile = repoConfigPath(opts.repoPath);
  if (!existsSync(configFile)) {
    return { agents: [], verify: { status: 'not_applicable', commands: [] } };
  }
  const repoConfig = readRepoConfigFile(configFile);

  const agents = repoConfig.agents ?? {};
  const hash = repoHash(opts.repoPath);
  const trustMap = getRepoTrustMap(opts.homeDir);
  const repoTrust = trustMap[hash] ?? {};

  const result: AgentTrustStatus[] = [];

  for (const [id, agent] of Object.entries(agents)) {
    if (!agentRequiresTrust(agent)) {
      result.push({ agentId: id, status: 'not_applicable' });
      continue;
    }
    const currentHash = computeAgentTrustHash(agent);
    const expectedHash = repoTrust[id];
    if (expectedHash === currentHash) {
      result.push({ agentId: id, status: 'trusted', currentHash, expectedHash });
    } else {
      result.push({ agentId: id, status: 'untrusted', currentHash, expectedHash });
    }
  }

  return { agents: result, verify: checkRepoVerifyTrust(opts.repoPath, repoConfig.verify, opts.homeDir) };
}
