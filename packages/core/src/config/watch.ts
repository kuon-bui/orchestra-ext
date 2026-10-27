import { existsSync, mkdirSync, watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import path from 'node:path';
import type { ConfigV1 } from '@orchestra/protocol';
import { orchestraHome } from '../util/paths.ts';
import { DEFAULT_CONFIG } from './defaults.ts';
import { loadConfig } from './load.ts';
import { getTrustFilePath } from './trust.ts';
import type { LoadedConfig } from './load.ts';

export type ConfigServiceOptions = {
  repoPath?: string;
  homeDir?: string;
  debounceMs?: number;
};

export class ConfigService {
  private readonly repoPath?: string;
  private readonly homeDir: string;
  private readonly debounceMs: number;

  private current: LoadedConfig;
  private lastValidConfig: ConfigV1;
  private readonly listeners = new Set<(config: LoadedConfig) => void>();
  private readonly watchers: FSWatcher[] = [];
  private debounceTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(options: ConfigServiceOptions = {}) {
    this.repoPath = options.repoPath;
    this.homeDir = options.homeDir ?? orchestraHome();
    this.debounceMs = options.debounceMs ?? 200;

    const initial = loadConfig(this.repoPath, { homeDir: this.homeDir });
    if (initial.errors.length === 0) {
      this.current = initial;
      this.lastValidConfig = initial.config;
    } else {
      this.current = {
        ...initial,
        config: DEFAULT_CONFIG,
      };
      this.lastValidConfig = DEFAULT_CONFIG;
    }

    this.initWatchers();
  }

  /** Returns the current loaded config state. */
  public get(): LoadedConfig {
    return this.current;
  }

  /** Re-reads configuration files and notifies onChange listeners. */
  public reload(): LoadedConfig {
    if (this.closed) return this.current;

    const next = loadConfig(this.repoPath, { homeDir: this.homeDir });
    if (next.errors.length > 0) {
      // Keep last valid config, update errors, warnings, sources, untrustedAgents
      this.current = {
        config: this.lastValidConfig,
        errors: next.errors,
        warnings: next.warnings,
        sources: next.sources,
        untrustedAgents: next.untrustedAgents,
        // The trust state belongs to the config kept, not to the one rejected.
        untrustedVerify: this.current.untrustedVerify,
      };
    } else {
      this.current = next;
      this.lastValidConfig = next.config;
    }

    for (const listener of this.listeners) {
      try {
        listener(this.current);
      } catch {
        // Listener failure should not break reload
      }
    }

    return this.current;
  }

  /** Subscribes to configuration changes. Returns an unsubscribe function. */
  public onChange(listener: (config: LoadedConfig) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Stops file watchers and cleans up resources. */
  public close(): void {
    this.closed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this.watchers.length = 0;
    this.listeners.clear();
  }

  private scheduleReload(): void {
    if (this.closed) return;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (!this.closed) {
        this.reload();
      }
    }, this.debounceMs);
  }

  private initWatchers(): void {
    const trigger = () => this.scheduleReload();

    // 1. Home config: <home>/config.json
    const homeConfig = path.join(this.homeDir, 'config.json');
    this.watchFileOrDirectory(homeConfig, trigger);
    // `orchestra trust` writes here; the repo's verify commands may run once it did.
    this.watchFileOrDirectory(getTrustFilePath(this.homeDir), trigger);

    // 2. Repo config: <repo>/.orchestra/orchestra.config.json
    if (this.repoPath) {
      const repoConfig = path.join(this.repoPath, '.orchestra', 'orchestra.config.json');
      this.watchFileOrDirectory(repoConfig, trigger);
    }
  }

  private watchFileOrDirectory(targetFile: string, onTrigger: () => void): void {
    const targetDir = path.dirname(targetFile);
    const targetBase = path.basename(targetFile);

    if (!existsSync(targetDir)) {
      try {
        mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      } catch {
        // ignore if cannot create
      }
    }

    const tryWatch = (dir: string, filterName?: string): boolean => {
      try {
        if (!existsSync(dir)) return false;
        const w = watch(dir, (_event, filename) => {
          if (!filename || !filterName || filename === filterName) {
            onTrigger();
          }
        });
        w.on('error', () => {
          // ignore error
        });
        this.watchers.push(w);
        return true;
      } catch {
        return false;
      }
    };

    if (existsSync(targetDir)) {
      tryWatch(targetDir, targetBase);
    } else {
      const parentDir = path.dirname(targetDir);
      if (existsSync(parentDir)) {
        tryWatch(parentDir, path.basename(targetDir));
      }
    }
  }
}

/** Factory helper for ConfigService. */
export function createConfigService(options: ConfigServiceOptions = {}): ConfigService {
  return new ConfigService(options);
}
