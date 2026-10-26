import { describe, expect, it } from 'vitest';
import { waitFor } from '../../../test/helpers/mock-adapter.ts';
import { isAlive } from '../../util/process-tree.ts';
import { AgentProcess } from './agent-process.ts';

// See SPAWN_ORPHAN in terminals.test.ts for why the child is detached on Windows only.
const SPAWN_ORPHAN =
  "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', cwd: require('os').tmpdir(), detached: process.platform === 'win32' }); console.log(c.pid); c.unref();";

describe('AgentProcess.kill', () => {
  // Windows: taskkill /T cannot find descendants once their parent has exited (would need a Job
  // Object; see docs/decisions.md), so there the orphan is expected to survive.
  it('kills children the agent left behind after it exited on its own (POSIX)', async () => {
    const proc = await AgentProcess.spawn(
      { file: process.execPath, args: ['-e', SPAWN_ORPHAN] },
      { cwd: process.cwd() },
    );
    let out = '';
    proc.child.stdout!.setEncoding('utf8').on('data', (s: string) => (out += s));
    await proc.ended;
    const orphan = Number(out.trim());
    expect(isAlive(orphan)).toBe(true);
    try {
      await proc.kill();
      if (process.platform === 'win32') {
        expect(isAlive(orphan)).toBe(true);
      } else {
        await waitFor(() => !isAlive(orphan));
      }
    } finally {
      if (isAlive(orphan)) {
        process.kill(orphan);
        await waitFor(() => !isAlive(orphan));
      }
    }
  });
});
