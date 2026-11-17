import type { ModelTier } from '@orchestra/protocol';
import picomatch from 'picomatch';
import type { AgentConfig } from './registry.ts';

export const DEFAULT_TIER_PATTERNS: readonly { glob: string; tier: ModelTier }[] = [
  { glob: '*flash-lite*', tier: 'fast' },
  { glob: '*haiku*', tier: 'fast' },
  { glob: '*-mini*', tier: 'fast' },
  { glob: '*nano*', tier: 'fast' },
  { glob: '*opus*', tier: 'quality' },
  { glob: '*-pro*', tier: 'quality' },
  { glob: '*gpt-6-luna*', tier: 'quality' },
  { glob: '*sonnet*', tier: 'balanced' },
  { glob: '*flash*', tier: 'balanced' },
] as const;

const COMPILED_PATTERNS = DEFAULT_TIER_PATTERNS.map((entry) => ({
  isMatch: picomatch(entry.glob, { nocase: true, contains: true }),
  tier: entry.tier,
}));

const PREFIX_PROVIDERS: Record<string, string> = {
  cx: 'openai',
  cc: 'anthropic',
  ds: 'deepseek',
  gemini: 'google',
  qw: 'alibaba',
  ag: 'google',
  'deepseek-web': 'deepseek-web',
};

const AGENT_PROVIDERS: Record<string, string> = {
  claude: 'anthropic',
  codex: 'openai',
  agy: 'google',
};

export function autoModelsEnabled(cfg?: Pick<AgentConfig, 'modelTiers'> | null): boolean {
  return cfg?.modelTiers !== undefined;
}

export function tierOf(
  cfg: Pick<AgentConfig, 'modelTiers'> | undefined,
  model: string,
): ModelTier | undefined {
  if (!autoModelsEnabled(cfg)) {
    return undefined;
  }
  const configured = cfg?.modelTiers?.[model]?.tier;
  if (configured) {
    return configured;
  }
  for (const { isMatch, tier } of COMPILED_PATTERNS) {
    if (isMatch(model)) {
      return tier;
    }
  }
  return undefined;
}

export function providerOf(
  agentId: string,
  model?: string | null,
  cfg?: Pick<AgentConfig, 'modelTiers'>,
): string {
  if (model && cfg?.modelTiers?.[model]?.provider) {
    return cfg.modelTiers[model].provider;
  }
  if (model) {
    const slashIdx = model.indexOf('/');
    if (slashIdx >= 0) {
      const prefix = model.slice(0, slashIdx);
      return PREFIX_PROVIDERS[prefix] ?? prefix;
    }
  }
  return AGENT_PROVIDERS[agentId] ?? agentId;
}
