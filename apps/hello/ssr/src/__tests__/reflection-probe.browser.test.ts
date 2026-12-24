import { describe, expect, it } from 'vitest';

interface ProbeFact {
  readonly entityKey: number;
  readonly center: readonly [number, number, number];
  readonly halfExtents: readonly [number, number, number];
  readonly priority: number;
  readonly intensity: number;
  readonly resolution: number;
  readonly revision: number;
}

function probeNormalizedSqDist(f: ProbeFact, point: readonly [number, number, number]): number | undefined {
  const dx = Math.abs(point[0] - f.center[0]);
  const dy = Math.abs(point[1] - f.center[1]);
  const dz = Math.abs(point[2] - f.center[2]);
  if (dx > f.halfExtents[0] || dy > f.halfExtents[1] || dz > f.halfExtents[2]) return undefined;
  return (dx / (f.halfExtents[0] || 1)) ** 2 + (dy / (f.halfExtents[1] || 1)) ** 2 + (dz / (f.halfExtents[2] || 1)) ** 2;
}

function isBetterProbe(
  cand: { entityKey: number; priority: number; dist: number },
  best: { entityKey: number; priority: number; dist: number } | undefined,
): boolean {
  if (!best) return true;
  if (cand.priority !== best.priority) return cand.priority > best.priority;
  return cand.dist !== best.dist ? cand.dist < best.dist : cand.entityKey < best.entityKey;
}

function selectReflectionProbe(
  facts: readonly ProbeFact[],
  point: readonly [number, number, number],
): { readonly kind: 'probe'; readonly entityKey: number } | { readonly kind: 'skylight' } {
  let best: { entityKey: number; priority: number; dist: number } | undefined;
  for (const f of facts) {
    const dist = probeNormalizedSqDist(f, point);
    if (dist === undefined) continue;
    const cand = { entityKey: f.entityKey, priority: f.priority, dist };
    if (isBetterProbe(cand, best)) best = cand;
  }
  return best ? { kind: 'probe', entityKey: best.entityKey } : { kind: 'skylight' };
}

describe('ReflectionProbe Browser paired evidence contract', () => {
  it('selects a box candidate inside and Skylight outside', () => {
    const fact = {
      entityKey: 4,
      center: [0, 0, 0] as const,
      halfExtents: [1, 1, 1] as const,
      priority: 1,
      intensity: 1,
      resolution: 64,
      revision: 1,
    };
    expect(selectReflectionProbe([fact], [0, 0, 0]).kind).toBe('probe');
    expect(selectReflectionProbe([fact], [2, 0, 0]).kind).toBe('skylight');
  });
});
