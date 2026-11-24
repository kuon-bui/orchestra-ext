import { useCallback, useRef } from 'react';

/** A function that never changes identity and calls whatever `ref.current` is when it runs. */
export function stableHandler<A extends unknown[], R>(ref: { current: (...args: A) => R }): (...args: A) => R {
  return (...args) => ref.current(...args);
}

/**
 * `fn` as a handler of fixed identity that always calls the latest `fn`, so a memoized child that gets it does not
 * render again because the parent passed a new lambda.
 */
export function useStableHandler<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback(stableHandler(ref), []);
}
