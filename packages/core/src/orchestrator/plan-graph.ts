import type { PlanV1 } from '@orchestra/protocol';

/** Problems of the plan's dependency graph: duplicate keys, unknown or self dependencies, cycles. */
export function planGraphErrors(plan: PlanV1): string[] {
  const errors: string[] = [];
  const deps = new Map<string, string[]>();
  for (const s of plan.subtasks) {
    if (deps.has(s.key)) errors.push(`duplicate subtask key ${s.key}`);
    deps.set(s.key, s.dependsOn);
  }
  for (const s of plan.subtasks) {
    for (const d of new Set(s.dependsOn)) {
      if (d === s.key) errors.push(`${s.key} depends on itself`);
      else if (!deps.has(d)) errors.push(`${s.key} depends on unknown subtask ${d}`);
    }
  }
  if (errors.length > 0) return errors;

  // Kahn: whatever cannot be peeled off lies on or behind a cycle.
  const remaining = new Map([...deps].map(([key, d]) => [key, new Set(d)]));
  for (let peeled = true; peeled;) {
    peeled = false;
    for (const [key, d] of remaining) {
      if (d.size > 0) continue;
      remaining.delete(key);
      for (const other of remaining.values()) other.delete(key);
      peeled = true;
    }
  }
  if (remaining.size > 0) errors.push(`dependency cycle among ${[...remaining.keys()].join(', ')}`);
  return errors;
}
