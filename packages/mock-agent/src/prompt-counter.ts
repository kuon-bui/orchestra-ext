import { readFileSync, writeFileSync } from 'node:fs';

/**
 * Index of the next prompt. Per process by default; with a state file it is shared by every mock process
 * that points at the same file, so `prompts[n]` advances across runs (core starts one process per run).
 * Processes using one file must not prompt at the same time.
 */
export function createPromptCounter(stateFile: string | undefined): () => number {
  if (!stateFile) {
    let count = 0;
    return () => count++;
  }
  return () => {
    let index = 0;
    try {
      const stored = Number.parseInt(readFileSync(stateFile, 'utf8'), 10);
      if (Number.isInteger(stored) && stored >= 0) index = stored;
    } catch {
      // A missing or unreadable file means the first prompt.
    }
    writeFileSync(stateFile, String(index + 1));
    return index;
  };
}
