import { describe, expect, it } from 'vitest';
import { autoModelsEnabled, providerOf, tierOf } from './model-catalog.ts';

describe('model-catalog', () => {
  it('default patterns, first match wins', () => {
    const cfg = { modelTiers: {} };
    const cases: [string, string | undefined][] = [
      ['gemini/gemini-3.5-flash-lite', 'fast'],
      ['cc/claude-haiku-4-5-20251001', 'fast'],
      ['cx/gpt-5-mini', 'fast'],
      ['cc/claude-opus-5', 'quality'],
      ['gemini/gemini-3-pro', 'quality'],
      ['cx/gpt-6-luna', 'quality'],
      ['cc/claude-sonnet-5', 'balanced'],
      ['gemini/gemini-3.8-flash', 'balanced'],
      ['ds/deepseek-v4-flash', 'balanced'],
      ['xx/unknown-model', undefined],
    ];
    for (const [model, expected] of cases) {
      expect(tierOf(cfg, model)).toBe(expected);
    }
  });

  it('modelTiers entry beats the pattern table', () => {
    const cfg = {
      modelTiers: {
        'ds/deepseek-v4-flash': { tier: 'fast' as const },
      },
    };
    expect(tierOf(cfg, 'ds/deepseek-v4-flash')).toBe('fast');
  });

  it('tierOf is undefined for every model when modelTiers is absent', () => {
    expect(autoModelsEnabled({})).toBe(false);
    expect(autoModelsEnabled({ modelTiers: {} })).toBe(true);
    expect(tierOf({}, 'cc/claude-opus-5')).toBeUndefined();
    expect(tierOf({}, 'cx/gpt-6-luna')).toBeUndefined();
  });

  it('providerOf maps prefixes, fallbacks, and respects modelTiers provider override', () => {
    expect(providerOf('9router', 'cx/gpt-6-luna')).toBe('openai');
    expect(providerOf('9router', 'ds/x')).toBe('deepseek');
    expect(providerOf('9router', 'gemini/x')).toBe('google');
    expect(providerOf('9router', 'cc/x')).toBe('anthropic');
    expect(providerOf('9router', 'qw/x')).toBe('alibaba');
    expect(providerOf('9router', 'ag/gemini-3.8-flash-high')).toBe('google');
    expect(providerOf('9router', 'deepseek-web/deepseek-v4-pro-think-search')).toBe('deepseek-web');
    expect(providerOf('9router', 'zz/x')).toBe('zz');

    expect(providerOf('claude', 'sonnet')).toBe('anthropic');

    expect(providerOf('claude', undefined)).toBe('anthropic');
    expect(providerOf('codex', null)).toBe('openai');
    expect(providerOf('custom')).toBe('custom');

    const cfg = {
      modelTiers: {
        'cx/gpt-6-luna': { tier: 'quality' as const, provider: 'custom-vendor' },
      },
    };
    expect(providerOf('9router', 'cx/gpt-6-luna', cfg)).toBe('custom-vendor');
  });
});
