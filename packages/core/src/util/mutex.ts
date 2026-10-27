export type KeyedMutex = {
  /** Runs `fn` once every earlier call with the same key has settled; calls with other keys do not wait. */
  run<T>(key: string, fn: () => Promise<T> | T): Promise<T>;
};

export function createKeyedMutex(): KeyedMutex {
  const tails = new Map<string, Promise<unknown>>();
  return {
    run(key, fn) {
      const previous = tails.get(key) ?? Promise.resolve();
      // A failure of an earlier call must not stop the queue.
      const result = previous.then(fn, fn);
      const tail = result.catch(() => {});
      tails.set(key, tail);
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      return result;
    },
  };
}
