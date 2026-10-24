import { monotonicFactory } from 'ulid';

// Monotonic so ids created within the same millisecond still sort in creation order.
const nextUlid = monotonicFactory();

export function newId(): string {
  return nextUlid();
}
