import { describe, expect, it } from 'vitest';
import { createKeyedMutex } from './mutex.ts';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('createKeyedMutex', () => {
  it('runs calls with the same key one at a time, in order', async () => {
    const mutex = createKeyedMutex();
    const log: string[] = [];
    const job = (name: string) =>
      mutex.run('k', async () => {
        log.push(`${name}:start`);
        await tick();
        log.push(`${name}:end`);
      });
    await Promise.all([job('a'), job('b'), job('c')]);
    expect(log).toEqual(['a:start', 'a:end', 'b:start', 'b:end', 'c:start', 'c:end']);
  });

  it('does not make different keys wait for each other', async () => {
    const mutex = createKeyedMutex();
    let release: () => void = () => {};
    const blocked = mutex.run('a', () => new Promise<void>((resolve) => (release = resolve)));
    await expect(mutex.run('b', () => 'done')).resolves.toBe('done');
    release();
    await blocked;
  });

  it('keeps going after a call fails and returns the failure to its own caller only', async () => {
    const mutex = createKeyedMutex();
    const failing = mutex.run('k', () => {
      throw new Error('boom');
    });
    const next = mutex.run('k', () => 'ok');
    await expect(failing).rejects.toThrow('boom');
    await expect(next).resolves.toBe('ok');
  });
});
