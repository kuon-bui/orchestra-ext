import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { repoHash } from '../util/paths.ts';
import {
  agentRequiresTrust,
  canonicalJson,
  VERIFY_TRUST_KEY,
  checkRepoTrust,
  checkRepoVerifyTrust,
  computeAgentTrustHash,
  computeVerifyTrustHash,
  getRepoTrustMap,
  listRepoAgentTrust,
  saveRepoTrustMap,
  trustRepoAgent,
} from './trust.ts';

const TMP_ROOT = path.join(process.cwd(), '.tmp', 'test-trust');
let testDir: string;
let homeDir: string;
let repoDir: string;

beforeEach(() => {
  const nonce = Math.random().toString(36).slice(2);
  testDir = path.join(TMP_ROOT, nonce);
  homeDir = path.join(testDir, 'home');
  repoDir = path.join(testDir, 'repo');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(path.join(repoDir, '.orchestra'), { recursive: true });
});

afterEach(() => {
  rmSync(testDir, { recursive: true, force: true });
});

describe('trust', () => {
  describe('canonicalJson and computeAgentTrustHash', () => {
    it('produces deterministic key ordering', () => {
      const json1 = canonicalJson({ command: 'cmd', args: ['-a'], env: { B: '2', A: '1' } });
      const json2 = canonicalJson({ env: { A: '1', B: '2' }, args: ['-a'], command: 'cmd' });
      expect(json1).toBe(json2);
      expect(json1).toBe('{"args":["-a"],"command":"cmd","env":{"A":"1","B":"2"}}');
    });

    it('omits undefined fields', () => {
      const json = canonicalJson({ command: 'cmd', args: undefined, env: undefined });
      expect(json).toBe('{"command":"cmd"}');
    });

    it('computes sha256 hash of canonical JSON', () => {
      const hash1 = computeAgentTrustHash({ command: 'claude-agent-acp' });
      const hash2 = computeAgentTrustHash({ command: 'claude-agent-acp', args: undefined });
      expect(hash1).toBe(hash2);
      expect(hash1).toMatch(/^[0-9a-f]{64}$/);
    });

    it('includes sessionModes in hash when present', () => {
      const h1 = computeAgentTrustHash({ command: 'codex-acp', sessionModes: { read_only: 'read-only' } });
      const h2 = computeAgentTrustHash({ command: 'codex-acp', sessionModes: { read_only: 'read-only' } });
      const h3 = computeAgentTrustHash({ command: 'codex-acp', sessionModes: { ask: 'workspace-write' } });
      expect(h1).toBe(h2);
      expect(h1).not.toBe(h3);
    });
  });

  describe('getRepoTrustMap and saveRepoTrustMap', () => {
    it('returns empty object when trust.json does not exist', () => {
      const map = getRepoTrustMap(homeDir);
      expect(map).toEqual({});
    });

    it('saves and re-reads trust map', () => {
      const hash = repoHash(repoDir);
      saveRepoTrustMap({ [hash]: { myagent: 'abc123' } }, homeDir);
      const reloaded = getRepoTrustMap(homeDir);
      expect(reloaded[hash]).toEqual({ myagent: 'abc123' });
    });
  });

  describe('checkRepoTrust', () => {
    it('reports notApplicable if repo agent defines no command, args, or env', () => {
      const res = checkRepoTrust(repoDir, {
        claude: { maxConcurrent: 4 },
      }, homeDir);
      expect(res.notApplicable).toEqual(['claude']);
      expect(res.untrusted).toEqual([]);
      expect(res.trusted).toEqual([]);
    });

    it('reports untrusted when agent defines command and has no entry in trust.json', () => {
      const res = checkRepoTrust(repoDir, {
        custom: { transport: 'acp', command: 'custom-bin' },
      }, homeDir);
      expect(res.untrusted).toEqual(['custom']);
      expect(res.trusted).toEqual([]);
    });

    it('reports trusted when hash matches trust.json', () => {
      const expectedHash = computeAgentTrustHash({ command: 'custom-bin' });
      const hash = repoHash(repoDir);
      saveRepoTrustMap({ [hash]: { custom: expectedHash } }, homeDir);

      const res = checkRepoTrust(repoDir, {
        custom: { transport: 'acp', command: 'custom-bin' },
      }, homeDir);
      expect(res.trusted).toEqual(['custom']);
      expect(res.untrusted).toEqual([]);
    });

    it('reports untrusted when hash does not match (command/args/env changed)', () => {
      const oldHash = computeAgentTrustHash({ command: 'old-bin' });
      const hash = repoHash(repoDir);
      saveRepoTrustMap({ [hash]: { custom: oldHash } }, homeDir);

      const res = checkRepoTrust(repoDir, {
        custom: { transport: 'acp', command: 'new-bin' },
      }, homeDir);
      expect(res.untrusted).toEqual(['custom']);
      expect(res.trusted).toEqual([]);
    });

    it('rejects when sessionModes change but hash not updated', () => {
      const hash = repoHash(repoDir);
      saveRepoTrustMap({ [hash]: { codex: computeAgentTrustHash({ command: 'codex-acp' }) } }, homeDir);
      const res = checkRepoTrust(repoDir, {
        codex: { transport: 'acp', command: 'codex-acp', sessionModes: { read_only: 'read-only' } },
      }, homeDir);
      expect(res.untrusted).toEqual(['codex']);
    });

    it('requires trust when only sessionModes is set and clears after trustRepoAgent', () => {
      expect(agentRequiresTrust({ sessionModes: { ask: 'workspace-write' } })).toBe(true);
      const repoAgents = { codex: { sessionModes: { ask: 'workspace-write' } } };
      writeFileSync(
        path.join(repoDir, '.orchestra', 'orchestra.config.json'),
        JSON.stringify({ version: 1, agents: repoAgents }),
      );
      expect(checkRepoTrust(repoDir, repoAgents, homeDir).untrusted).toEqual(['codex']);
      trustRepoAgent({ repoPath: repoDir, agentId: 'codex', homeDir });
      expect(checkRepoTrust(repoDir, repoAgents, homeDir).trusted).toEqual(['codex']);
      expect(checkRepoTrust(repoDir, repoAgents, homeDir).untrusted).toEqual([]);
    });
  });

  describe('trustRepoAgent', () => {
    it('approves a specific agent from repo config', () => {
      const repoConfig = {
        version: 1,
        agents: {
          myagent: { transport: 'acp' as const, command: 'my-bin', args: ['--flag'] },
        },
      };
      writeFileSync(
        path.join(repoDir, '.orchestra', 'orchestra.config.json'),
        JSON.stringify(repoConfig),
      );

      const res = trustRepoAgent({ repoPath: repoDir, agentId: 'myagent', homeDir });
      expect(res.approved).toEqual(['myagent']);

      const check = checkRepoTrust(repoDir, repoConfig.agents, homeDir);
      expect(check.trusted).toEqual(['myagent']);
      expect(check.untrusted).toEqual([]);
    });

    it('approves all repo agents requiring trust when agentId is omitted', () => {
      const repoConfig = {
        version: 1,
        agents: {
          agent1: { transport: 'acp' as const, command: 'bin-1' },
          agent2: { transport: 'acp' as const, command: 'bin-2' },
          agent3: { maxConcurrent: 3 }, // no command/args/env -> not applicable
        },
      };
      writeFileSync(
        path.join(repoDir, '.orchestra', 'orchestra.config.json'),
        JSON.stringify(repoConfig),
      );

      const res = trustRepoAgent({ repoPath: repoDir, homeDir });
      expect(res.approved).toEqual(['agent1', 'agent2']);

      const check = checkRepoTrust(repoDir, repoConfig.agents, homeDir);
      expect(check.trusted).toEqual(['agent1', 'agent2']);
      expect(check.notApplicable).toEqual(['agent3']);
    });

    it('throws error when repo config JSON is corrupted', () => {
      writeFileSync(
        path.join(repoDir, '.orchestra', 'orchestra.config.json'),
        '{ corrupted json content',
      );
      expect(() => trustRepoAgent({ repoPath: repoDir, homeDir })).toThrow(/Failed to parse/);
    });
  });

  describe('verify commands', () => {
    const writeRepoConfig = (config: object) =>
      writeFileSync(path.join(repoDir, '.orchestra', 'orchestra.config.json'), JSON.stringify(config));

    it('needs no trust without repo verify commands', () => {
      expect(checkRepoVerifyTrust(repoDir, undefined, homeDir).status).toBe('not_applicable');
      expect(checkRepoVerifyTrust(repoDir, [], homeDir).status).toBe('not_applicable');
    });

    it('is untrusted until approved, and again after any change of the list', () => {
      writeRepoConfig({ version: 1, verify: ['npm test'] });
      expect(checkRepoVerifyTrust(repoDir, ['npm test'], homeDir).status).toBe('untrusted');

      expect(trustRepoAgent({ repoPath: repoDir, homeDir })).toEqual({
        approved: [],
        verifyApproved: true,
        verifyCommands: ['npm test'],
      });
      expect(checkRepoVerifyTrust(repoDir, ['npm test'], homeDir)).toMatchObject({
        status: 'trusted',
        currentHash: computeVerifyTrustHash(['npm test']),
      });
      expect(getRepoTrustMap(homeDir)[repoHash(repoDir)]?.[VERIFY_TRUST_KEY]).toBe(
        computeVerifyTrustHash(['npm test']),
      );
      expect(checkRepoVerifyTrust(repoDir, ['npm test', 'node evil.js'], homeDir).status).toBe('untrusted');
    });

    it('is not approved by trusting a single agent', () => {
      writeRepoConfig({ version: 1, agents: { custom: { command: 'bin' } }, verify: ['npm test'] });
      expect(trustRepoAgent({ repoPath: repoDir, agentId: 'custom', homeDir })).toEqual({
        approved: ['custom'],
        verifyApproved: false,
      });
      expect(checkRepoVerifyTrust(repoDir, ['npm test'], homeDir).status).toBe('untrusted');
    });

    it('cannot be approved through an agent named like the verify key', () => {
      writeRepoConfig({ version: 1, agents: { [VERIFY_TRUST_KEY]: { command: 'bin' } }, verify: ['x'] });
      expect(() => trustRepoAgent({ repoPath: repoDir, agentId: VERIFY_TRUST_KEY, homeDir })).toThrow(
        /not found/,
      );
    });

    it('is listed with its commands', () => {
      writeRepoConfig({ version: 1, verify: ['npm test'] });
      expect(listRepoAgentTrust({ repoPath: repoDir, homeDir }).verify).toMatchObject({
        status: 'untrusted',
        commands: ['npm test'],
      });
    });
  });

  describe('listRepoAgentTrust', () => {
    it('throws error when repo config JSON is corrupted instead of swallowing it', () => {
      writeFileSync(
        path.join(repoDir, '.orchestra', 'orchestra.config.json'),
        '{ invalid json syntax',
      );
      expect(() => listRepoAgentTrust({ repoPath: repoDir, homeDir })).toThrow(/Failed to parse/);
    });

    it('returns empty array when repo config file does not exist', () => {
      const res = listRepoAgentTrust({ repoPath: repoDir, homeDir });
      expect(res.agents).toEqual([]);
    });
  });
});
