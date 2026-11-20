import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigService } from './watch.ts';

const TMP_ROOT = path.join(process.cwd(), '.tmp', 'test-watch');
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

describe('ConfigService', () => {
  it('returns initial loaded config via get()', () => {
    const service = new ConfigService({ repoPath: repoDir, homeDir });
    try {
      const current = service.get();
      expect(current.errors).toEqual([]);
      expect(current.config.version).toBe(1);
    } finally {
      service.close();
    }
  });

  it('reloads when reload() is called and notifies onChange', () => {
    const service = new ConfigService({ repoPath: repoDir, homeDir });
    try {
      let notified = false;
      const unsubscribe = service.onChange((cfg) => {
        notified = true;
        expect(cfg.config.limits?.taskBudgetUsd).toBe(15);
      });

      // Write home config
      writeFileSync(
        path.join(homeDir, 'config.json'),
        JSON.stringify({ limits: { taskBudgetUsd: 15 } }),
      );

      const reloaded = service.reload();
      expect(reloaded.config.limits?.taskBudgetUsd).toBe(15);
      expect(notified).toBe(true);

      unsubscribe();
      notified = false;
      service.reload();
      expect(notified).toBe(false);
    } finally {
      service.close();
    }
  });

  it('keeps last valid config when reload encounters invalid config', () => {
    // Start with valid custom budget
    writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({ limits: { taskBudgetUsd: 42 } }),
    );

    const service = new ConfigService({ repoPath: repoDir, homeDir });
    try {
      expect(service.get().config.limits?.taskBudgetUsd).toBe(42);

      // Now corrupt the file with syntax error
      writeFileSync(path.join(homeDir, 'config.json'), '{ invalid json');

      const reloaded = service.reload();
      expect(reloaded.errors.length).toBeGreaterThan(0);
      // Keeps last valid config
      expect(reloaded.config.limits?.taskBudgetUsd).toBe(42);
      expect(service.get().config.limits?.taskBudgetUsd).toBe(42);
    } finally {
      service.close();
    }
  });

  it('keeps last valid config when schema validation fails on change', () => {
    writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({ limits: { taskBudgetUsd: 50 } }),
    );

    const service = new ConfigService({ repoPath: repoDir, homeDir });
    try {
      expect(service.get().config.limits?.taskBudgetUsd).toBe(50);

      // Write invalid schema (taskBudgetUsd cannot be negative)
      writeFileSync(
        path.join(homeDir, 'config.json'),
        JSON.stringify({ limits: { taskBudgetUsd: -10 } }),
      );

      const reloaded = service.reload();
      expect(reloaded.errors.length).toBeGreaterThan(0);
      expect(reloaded.config.limits?.taskBudgetUsd).toBe(50);
    } finally {
      service.close();
    }
  });

  it('watches files and automatically reloads debounced', async () => {
    const service = new ConfigService({
      repoPath: repoDir,
      homeDir,
      debounceMs: 50,
    });

    try {
      let notifiedBudget: number | undefined;
      service.onChange((cfg) => {
        notifiedBudget = cfg.config.limits?.taskBudgetUsd;
      });

      // Write repo config
      writeFileSync(
        path.join(repoDir, '.orchestra', 'orchestra.config.json'),
        JSON.stringify({ limits: { taskBudgetUsd: 99 } }),
      );

      // Wait for debounced reload
      await new Promise<void>((resolve) => {
        const start = Date.now();
        const check = () => {
          if (notifiedBudget === 99 || Date.now() - start > 2000) {
            resolve();
          } else {
            setTimeout(check, 25);
          }
        };
        check();
      });

      expect(notifiedBudget).toBe(99);
      expect(service.get().config.limits?.taskBudgetUsd).toBe(99);
    } finally {
      service.close();
    }
  });

  it('creates directory and attaches watcher when target directory does not exist yet', async () => {
    const nonExistentHome = path.join(testDir, 'fresh-home');
    const freshRepo = path.join(testDir, 'fresh-repo');
    mkdirSync(freshRepo, { recursive: true });
    // freshRepo has no .orchestra yet
    expect(existsSync(path.join(freshRepo, '.orchestra'))).toBe(false);
    expect(existsSync(nonExistentHome)).toBe(false);

    const service = new ConfigService({
      repoPath: freshRepo,
      homeDir: nonExistentHome,
      debounceMs: 50,
    });

    try {
      // Directories should be created
      expect(existsSync(nonExistentHome)).toBe(true);
      expect(existsSync(path.join(freshRepo, '.orchestra'))).toBe(true);

      let notified = false;
      service.onChange(() => {
        notified = true;
      });

      // macOS FSEvents can drop an event in the first moments of a new watcher (this test failed on macOS CI on main
      // and on PR #5 that way); let the watcher settle before the write.
      await new Promise((resolve) => setTimeout(resolve, 300));

      // Now create orchestra.config.json in the created .orchestra directory
      writeFileSync(
        path.join(freshRepo, '.orchestra', 'orchestra.config.json'),
        JSON.stringify({ limits: { taskBudgetUsd: 77 } }),
      );

      await new Promise<void>((resolve) => {
        const start = Date.now();
        const check = () => {
          if (notified || Date.now() - start > 2000) resolve();
          else setTimeout(check, 25);
        };
        check();
      });

      expect(notified).toBe(true);
      expect(service.get().config.limits?.taskBudgetUsd).toBe(77);
    } finally {
      service.close();
    }
  });

  it('ignores changes to unrelated files in repo or .orchestra directory', async () => {
    const service = new ConfigService({
      repoPath: repoDir,
      homeDir,
      debounceMs: 50,
    });

    try {
      let reloadCount = 0;
      service.onChange(() => {
        reloadCount++;
      });

      // Write unrelated file in repoDir
      writeFileSync(path.join(repoDir, 'unrelated.txt'), 'hello');
      // Write unrelated file in .orchestra
      writeFileSync(path.join(repoDir, '.orchestra', 'unrelated.json'), '{}');

      // Wait 150ms to ensure no debounce trigger
      await new Promise((r) => setTimeout(r, 150));
      expect(reloadCount).toBe(0);
    } finally {
      service.close();
    }
  });
});
