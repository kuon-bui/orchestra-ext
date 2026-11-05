import { describe, expect, it } from 'vitest';
import { MOCK_AGENT_NAME } from './index.ts';
import { parseScenario } from './scenario.ts';

describe('@orchestra/mock-agent', () => {
  it('exports its agent name', () => {
    expect(MOCK_AGENT_NAME).toBe('orchestra-mock-agent');
  });

  it('parses scenario with models, failModels, fuzzyModels, groupModels and switchModel step', () => {
    const raw = {
      models: ['cx/gpt-6-luna', 'ds/deepseek-v4-flash'],
      failModels: ['ds/error'],
      fuzzyModels: { 'ds/x': 'ds/x-fuzzy' },
      groupModels: true,
      prompts: [
        [
          { switchModel: 'ds/deepseek-v4-flash' },
          { say: 'switched' },
        ],
      ],
    };
    const parsed = parseScenario(raw);
    expect(parsed.models).toEqual(['cx/gpt-6-luna', 'ds/deepseek-v4-flash']);
    expect(parsed.failModels).toEqual(['ds/error']);
    expect(parsed.fuzzyModels).toEqual({ 'ds/x': 'ds/x-fuzzy' });
    expect(parsed.groupModels).toBe(true);
    expect(parsed.prompts[0]?.[0]).toEqual({ switchModel: 'ds/deepseek-v4-flash' });
  });
});

