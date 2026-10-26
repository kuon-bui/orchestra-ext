import type { ConfigV1 } from '@orchestra/protocol';
import { describe, expect, it } from 'vitest';
import { tightenPermissions } from './tighten.ts';

type Permissions = NonNullable<ConfigV1['permissions']>;

describe('tightenPermissions', () => {
  describe('defaultMode', () => {
    it('allows tightening allow_listed -> ask', () => {
      const base: Permissions = { defaultMode: 'allow_listed' };
      const repo: Permissions = { defaultMode: 'ask' };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.defaultMode).toBe('ask');
      expect(res.warnings).toHaveLength(0);
    });

    it('allows tightening allow_listed -> read_only', () => {
      const base: Permissions = { defaultMode: 'allow_listed' };
      const repo: Permissions = { defaultMode: 'read_only' };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.defaultMode).toBe('read_only');
      expect(res.warnings).toHaveLength(0);
    });

    it('allows tightening ask -> read_only', () => {
      const base: Permissions = { defaultMode: 'ask' };
      const repo: Permissions = { defaultMode: 'read_only' };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.defaultMode).toBe('read_only');
      expect(res.warnings).toHaveLength(0);
    });

    it('keeps same defaultMode without warning', () => {
      const base: Permissions = { defaultMode: 'ask' };
      const repo: Permissions = { defaultMode: 'ask' };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.defaultMode).toBe('ask');
      expect(res.warnings).toHaveLength(0);
    });

    it('drops loosening ask -> allow_listed and emits warning', () => {
      const base: Permissions = { defaultMode: 'ask' };
      const repo: Permissions = { defaultMode: 'allow_listed' };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.defaultMode).toBe('ask');
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toContain('defaultMode');
    });

    it('drops loosening read_only -> ask and emits warning', () => {
      const base: Permissions = { defaultMode: 'read_only' };
      const repo: Permissions = { defaultMode: 'ask' };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.defaultMode).toBe('read_only');
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toContain('defaultMode');
    });

    it('drops loosening read_only -> allow_listed and emits warning', () => {
      const base: Permissions = { defaultMode: 'read_only' };
      const repo: Permissions = { defaultMode: 'allow_listed' };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.defaultMode).toBe('read_only');
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toContain('defaultMode');
    });
  });

  describe('network', () => {
    it('allows tightening allow -> ask', () => {
      const base: Permissions = { network: 'allow' };
      const repo: Permissions = { network: 'ask' };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.network).toBe('ask');
      expect(res.warnings).toHaveLength(0);
    });

    it('allows tightening allow -> deny', () => {
      const base: Permissions = { network: 'allow' };
      const repo: Permissions = { network: 'deny' };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.network).toBe('deny');
      expect(res.warnings).toHaveLength(0);
    });

    it('allows tightening ask -> deny', () => {
      const base: Permissions = { network: 'ask' };
      const repo: Permissions = { network: 'deny' };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.network).toBe('deny');
      expect(res.warnings).toHaveLength(0);
    });

    it('drops loosening ask -> allow and emits warning', () => {
      const base: Permissions = { network: 'ask' };
      const repo: Permissions = { network: 'allow' };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.network).toBe('ask');
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toContain('network');
    });

    it('drops loosening deny -> ask and emits warning', () => {
      const base: Permissions = { network: 'deny' };
      const repo: Permissions = { network: 'ask' };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.network).toBe('deny');
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toContain('network');
    });

    it('drops loosening deny -> allow and emits warning', () => {
      const base: Permissions = { network: 'deny' };
      const repo: Permissions = { network: 'allow' };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.network).toBe('deny');
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toContain('network');
    });
  });

  describe('allowCommands', () => {
    it('keeps subset of allowCommands without warning', () => {
      const base: Permissions = { allowCommands: ['npm test', 'git status', 'git diff *'] };
      const repo: Permissions = { allowCommands: ['npm test', 'git status'] };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.allowCommands).toEqual(['npm test', 'git status']);
      expect(res.warnings).toHaveLength(0);
    });

    it('filters out added commands not present in base and emits warning', () => {
      const base: Permissions = { allowCommands: ['npm test', 'git status'] };
      const repo: Permissions = { allowCommands: ['npm test', 'rm -rf /', 'curl *'] };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.allowCommands).toEqual(['npm test']);
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toContain('allowCommands');
      expect(res.warnings[0]).toContain('rm -rf /');
      expect(res.warnings[0]).toContain('curl *');
    });

    it('preserves base allowCommands when repo does not specify', () => {
      const base: Permissions = { allowCommands: ['npm test'] };
      const repo: Permissions = {};
      const res = tightenPermissions(base, repo);
      expect(res.permissions.allowCommands).toEqual(['npm test']);
      expect(res.warnings).toHaveLength(0);
    });

    it('allows repo to empty allowCommands', () => {
      const base: Permissions = { allowCommands: ['npm test'] };
      const repo: Permissions = { allowCommands: [] };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.allowCommands).toEqual([]);
      expect(res.warnings).toHaveLength(0);
    });
  });

  describe('denyCommands', () => {
    it('unions repo denyCommands with base denyCommands', () => {
      const base: Permissions = { denyCommands: ['git push *', 'curl *'] };
      const repo: Permissions = { denyCommands: ['rm -rf *', 'wget *'] };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.denyCommands).toEqual(['git push *', 'curl *', 'rm -rf *', 'wget *']);
      expect(res.warnings).toHaveLength(0);
    });

    it('deduplicates denyCommands', () => {
      const base: Permissions = { denyCommands: ['git push *', 'curl *'] };
      const repo: Permissions = { denyCommands: ['git push *', 'rm -rf *'] };
      const res = tightenPermissions(base, repo);
      expect(res.permissions.denyCommands).toEqual(['git push *', 'curl *', 'rm -rf *']);
      expect(res.warnings).toHaveLength(0);
    });

    it('preserves base denyCommands when repo does not specify', () => {
      const base: Permissions = { denyCommands: ['git push *'] };
      const repo: Permissions = {};
      const res = tightenPermissions(base, repo);
      expect(res.permissions.denyCommands).toEqual(['git push *']);
      expect(res.warnings).toHaveLength(0);
    });
  });

  describe('handles undefined base or repo', () => {
    it('handles undefined repo permissions', () => {
      const base: Permissions = { defaultMode: 'ask', network: 'ask' };
      const res = tightenPermissions(base, undefined);
      expect(res.permissions).toEqual(base);
      expect(res.warnings).toHaveLength(0);
    });

    it('handles undefined base permissions', () => {
      const repo: Permissions = { defaultMode: 'read_only', network: 'deny', denyCommands: ['rm -rf *'] };
      const res = tightenPermissions(undefined, repo);
      expect(res.permissions.defaultMode).toBe('read_only');
      expect(res.permissions.network).toBe('deny');
      expect(res.permissions.denyCommands).toEqual(['rm -rf *']);
    });
  });

  describe('unrecognized keys', () => {
    it('preserves unrecognized keys from repo.permissions so schema validator can flag them', () => {
      const base: Permissions = { defaultMode: 'ask' };
      const repo = { defaultMode: 'read_only', allowCommand: ['npm test'] } as unknown as Permissions;
      const res = tightenPermissions(base, repo);
      expect((res.permissions as Record<string, unknown>)['allowCommand']).toEqual(['npm test']);
      expect(res.permissions.defaultMode).toBe('read_only');
    });
  });
});
