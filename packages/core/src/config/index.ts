export { DEFAULT_CONFIG } from './defaults.ts';
export { tightenPermissions, type TightenResult } from './tighten.ts';
export {
  canonicalJson,
  computeAgentTrustHash,
  agentRequiresTrust,
  getTrustFilePath,
  getRepoTrustMap,
  saveRepoTrustMap,
  checkRepoTrust,
  trustRepoAgent,
  listRepoAgentTrust,
  VERIFY_TRUST_KEY,
  checkRepoVerifyTrust,
  computeVerifyTrustHash,
  type VerifyTrustStatus,
  type AgentExecSpec,
  type CheckTrustResult,
  type TrustAgentOptions,
  type AgentTrustStatus,
} from './trust.ts';
export {
  loadConfig,
  deepMerge,
  buildRegistryAgentConfigs,
  type LoadConfigOptions,
  type LoadedConfig,
} from './load.ts';
export {
  ConfigService,
  createConfigService,
  type ConfigServiceOptions,
} from './watch.ts';
