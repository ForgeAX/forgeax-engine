import type { Component, EntityHandle, World } from '@forgeax/engine-ecs';

type Pairs = Map<number, Set<number>>;

/** Add both directions once; backends own retirement and empty writeback rows. */
export function addCollisionPair(pairs: Pairs, a: number, b: number): boolean {
  let first = pairs.get(a);
  if (first === undefined) {
    first = new Set();
    pairs.set(a, first);
  }
  if (first.has(b)) return false;
  first.add(b);
  let second = pairs.get(b);
  if (second === undefined) {
    second = new Set();
    pairs.set(b, second);
  }
  second.add(a);
  return true;
}

export function removeCollisionPair(
  pairs: Pairs,
  a: number,
  b: number,
  ensureEmpty = false,
): boolean {
  const first = pairs.get(a);
  const second = pairs.get(b);
  const removedA = first?.delete(b) ?? false;
  const removedB = second?.delete(a) ?? false;
  if (ensureEmpty) {
    if (first === undefined) pairs.set(a, new Set());
    if (second === undefined) pairs.set(b, new Set());
  }
  return removedA || removedB;
}

export function snapshotCollisionPairs(pairs: Pairs): Pairs {
  const copy = new Map<number, Set<number>>();
  for (const [entity, others] of pairs) copy.set(entity, new Set(others));
  return copy;
}

export function writebackCollisionPairs(pairs: Pairs, world: World, component: Component): void {
  for (const [entity, others] of pairs) {
    const handle = entity as EntityHandle;
    if (world.hasComponent(handle, component))
      world.set(handle, component, { entities: [...others] });
  }
}
