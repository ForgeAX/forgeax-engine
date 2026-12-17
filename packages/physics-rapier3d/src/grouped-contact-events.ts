import type { Collider, RigidBody, World } from '../pkg/rapier.mjs';
import { isolationKey, type Rapier3DCollisionEvent } from './physics-entity-records.js';

interface StoppedPair {
  readonly a: number;
  readonly b: number;
  readonly bodyA: number;
  readonly bodyB: number;
}

function hasActiveColliderContact(
  world: World,
  collider: Collider,
  other: Collider,
  label: string,
): boolean {
  if (collider.isSensor() || other.isSensor()) return world.intersectionPair(collider, other);
  // Rapier ContactPair.has_any_active_contact is defined by nonempty solver contacts.
  const contacts = world.narrowPhase.contactPairHasSolverContact(
    collider.handle,
    other.handle,
    4096,
  );
  if (contacts.manifoldCount > 4096) throw new Error(`${label} exceeds 4096 manifolds`);
  return contacts.touching;
}

/** One-shot work from actual stopped logical pairs, not a second contact authority. */
export class StaticContactTransitions {
  private readonly stopped = new Map<string, StoppedPair>();
  private readonly adjacency = new Map<number, Set<string>>();
  get size(): number {
    return this.stopped.size;
  }
  constructor(private readonly body: (entity: number) => RigidBody | undefined) {}
  remember(a: number, b: number): void {
    const first = this.body(a),
      second = this.body(b);
    if (first === undefined || second === undefined) return;
    const key = isolationKey(a, b);
    this.stopped.set(key, { a, b, bodyA: first.handle, bodyB: second.handle });
    for (const entity of [a, b]) {
      let keys = this.adjacency.get(entity);
      if (keys === undefined) {
        keys = new Set();
        this.adjacency.set(entity, keys);
      }
      keys.add(key);
    }
  }
  reconcile(
    raw: World,
    restore: (a: number, b: number, first: number, second: number) => void,
  ): void {
    for (const [key, pair] of this.stopped) {
      const first = this.body(pair.a),
        second = this.body(pair.b);
      this.remove(key, pair);
      if (
        first?.handle !== pair.bodyA ||
        second?.handle !== pair.bodyB ||
        !first.isEnabled() ||
        !second.isEnabled()
      )
        continue;
      const contact = touchingPair(raw, first, second);
      if (contact !== undefined) restore(pair.a, pair.b, contact[0], contact[1]);
    }
  }
  private remove(key: string, pair: StoppedPair): void {
    this.stopped.delete(key);
    for (const entity of [pair.a, pair.b]) {
      const keys = this.adjacency.get(entity);
      keys?.delete(key);
      if (keys?.size === 0) this.adjacency.delete(entity);
    }
  }
  forget(entity: number, expectedBody?: number): void {
    const keys = this.adjacency.get(entity);
    if (keys === undefined) return;
    for (const key of keys) {
      const pair = this.stopped.get(key);
      if (pair === undefined)
        throw new Error('static contact transition index lost its owned work');
      if (
        expectedBody !== undefined &&
        (pair.a === entity ? pair.bodyA : pair.bodyB) !== expectedBody
      )
        continue;
      this.remove(key, pair);
    }
  }
  clear(): void {
    this.stopped.clear();
    this.adjacency.clear();
  }
}

/** Called only after a completed native step; solver contacts define actual solid touching. */
function touchingPair(
  raw: World,
  first: RigidBody,
  second: RigidBody,
): readonly [number, number] | undefined {
  for (let index = 0; index < first.numColliders(); index++) {
    const collider = first.collider(index);
    if (!collider.isEnabled()) continue;
    let result: readonly [number, number] | undefined;
    const visit = (other: Collider) => {
      if (result !== undefined || other.parent()?.handle !== second.handle || !other.isEnabled())
        return;
      if (hasActiveColliderContact(raw, collider, other, 'static contact transition'))
        result = [collider.handle, other.handle];
    };
    raw.contactPairsWith(collider, visit);
    raw.intersectionPairsWith(collider, visit);
    if (result !== undefined) return result;
  }
  return undefined;
}

/** Publish contact restorations after the existing native event drain. */
export function restoreStaticContactEvents(
  transitions: StaticContactTransitions,
  raw: World,
  fixedStep: number,
  addPair: (a: number, b: number) => boolean,
  shapeId: (handle: number) => string | undefined,
  publish: (event: Omit<Rapier3DCollisionEvent, 'sequence'>) => void,
): void {
  transitions.reconcile(raw, (a, b, first, second) => {
    if (!addPair(a, b)) return;
    const shapeA = shapeId(first),
      shapeB = shapeId(second);
    const shapes = {
      ...(shapeA === undefined ? {} : { shapeA }),
      ...(shapeB === undefined ? {} : { shapeB }),
    };
    publish({ type: 'started', fixedStep, entityA: a, entityB: b, ...shapes });
  });
}
