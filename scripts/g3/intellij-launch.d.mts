import type { ChildProcess } from 'node:child_process';

export const G3_RUN_TASK: string;
export function sandboxPaths(sandboxDir: string): { config: string; options: string; logDir: string; ideaLog: string };
export function orchestraSettingsXml(o: { corePath?: string; coreEnv?: Record<string, string> }): string;
export function ideProductName(ideaLogText: string): string | null;
export function launchIntelliJ(o: {
  repo: string;
  sandboxDir: string;
  jcefPort: number;
  corePath?: string;
  coreEnv?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  log: (msg: string) => void;
}): Promise<{ proc: ChildProcess; ideaLog: string; gradleLog: string }>;
export function readIdeaLog(ideaLog: string): string;
export function findProcesses(needles: string[]): number[];
export function intellijPids(sandboxDir: string): number[];
export function captureWindow(pids: number[], file: string): { file: string } | { error: string };
export function ideaConfigArgs(sandboxDir: string): string[];
export function advancedSettingsXml(): string;
