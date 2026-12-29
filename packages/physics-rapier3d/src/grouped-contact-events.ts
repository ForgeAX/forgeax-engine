import type { PhysicsContactObservation } from '@forgeax/engine-physics';
import type { Collider, RigidBody, World } from '../pkg/rapier.mjs';
import type { DerivedBodyRecord, DerivedShapeRecord } from './derived-candidate-records.js';
import { isolationKey, type Rapier3DCollisionEvent } from './physics-entity-records.js';

interface Owner {
  readonly entity: number;
  readonly id?: string;
  readonly grouped?: boolean;
  readonly groupIndex?: number;
}
interface Pair {
  readonly handleA: number;
  readonly handleB: number;
  readonly groupA?: number;
  readonly groupB?: number;
}
interface LogicalPair {
  readonly observation: Omit<PhysicsContactObservation, 'phase' | 'fixedStep'>;
  readonly pairs: Map<string, Pair>;
}

/** Only opted-in multi-collider shapes enter this ledger. Coalesce a complete
 * native drain, so migration/replacement between groups is not a logical stop/start.
 * Membership is bounded by the native contact pairs; retired entities clear it. */
export class GroupedContactEvents {
  private readonly logical = new Map<string, LogicalPair>();
  private readonly native = new Map<string, string>();
  private readonly changes = new Map<string, { before: boolean; pair: Pair }>();

  get active(): boolean {
    return this.logical.size > 0;
  }

  /** Admission-only seeding of an already active whole collider before splitting. */
  seed(handleA: number, handleB: number, a: Owner, b: Owner): void {
    this.consume(handleA, handleB, true, { ...a, grouped: true }, b);
    this.changes.clear();
  }

  private admitPair(
    handleA: number,
    handleB: number,
    a: Owner,
    b: Owner,
  ): { key: string; pair: Pair } | undefined {
    const ak = JSON.stringify([a.entity, a.id ?? ['native', handleA]]);
    const bk = JSON.stringify([b.entity, b.id ?? ['native', handleB]]);
    const reversed = ak > bk;
    const key = reversed ? `${bk}/${ak}` : `${ak}/${bk}`;
    if (!a.grouped && !b.grouped && !this.logical.has(key)) return undefined;
    if (!this.logical.has(key)) {
      const first = reversed ? b : a,
        second = reversed ? a : b;
      this.logical.set(key, {
        observation: {
          entityA: first.entity,
          entityB: second.entity,
          ...(first.id === undefined ? {} : { shapeA: first.id }),
          ...(second.id === undefined ? {} : { shapeB: second.id }),
        },
        pairs: new Map(),
      });
    }
    const pair = reversed
      ? {
          handleA: handleB,
          handleB: handleA,
          groupA: b.groupIndex ?? 0,
          groupB: a.groupIndex ?? 0,
        }
      : { handleA, handleB, groupA: a.groupIndex ?? 0, groupB: b.groupIndex ?? 0 };
    return { key, pair };
  }

  consume(handleA: number, handleB: number, started: boolean, a?: Owner, b?: Owner): boolean {
    if (this.logical.size === 0 && !a?.grouped && !b?.grouped) return false;
    const nativeKey = handleA < handleB ? `${handleA}/${handleB}` : `${handleB}/${handleA}`;
    let key = this.native.get(nativeKey);
    let pair: Pair = { handleA, handleB };
    if (key === undefined) {
      if (a === undefined || b === undefined) return false;
      const admitted = this.admitPair(handleA, handleB, a, b);
      if (!admitted) return false;
      key = admitted.key;
      pair = admitted.pair;
    } else {
      pair = this.logical.get(key)?.pairs.get(nativeKey) ?? pair;
    }
    const state = this.logical.get(key);
    if (state === undefined) throw new Error('Missing logical contact owner');
    if (!this.changes.has(key)) this.changes.set(key, { before: state.pairs.size > 0, pair });
    if (started) {
      state.pairs.set(nativeKey, pair);
      this.native.set(nativeKey, key);
    } else {
      state.pairs.delete(nativeKey);
      this.native.delete(nativeKey);
    }
    return true;
  }

  drain(
    fixedStep: number,
    emit: (observation: PhysicsContactObservation, a: number, b: number) => void,
  ): void {
    if (this.changes.size === 0) return;
    for (const [key, change] of this.changes) {
      const state = this.logical.get(key);
      if (state === undefined) throw new Error('Missing logical contact owner');
      const active = state.pairs.size > 0;
      if (change.before !== active) {
        let pair = active ? (state.pairs.values().next().value ?? change.pair) : change.pair;
        if (active) {
          // Stable spatial roster order, independent of Native event queue order.
          for (const candidate of state.pairs.values())
            if (
              (candidate.groupA ?? 0) < (pair.groupA ?? 0) ||
              ((candidate.groupA ?? 0) === (pair.groupA ?? 0) &&
                (candidate.groupB ?? 0) < (pair.groupB ?? 0))
            )
              pair = candidate;
        }
        emit(
          { ...state.observation, phase: active ? 'started' : 'stopped', fixedStep },
          pair.handleA,
          pair.handleB,
        );
      }
      if (!active) this.logical.delete(key);
    }
    this.changes.clear();
  }

  private removeWhere(predicate: (obs: LogicalPair['observation']) => boolean): void {
    for (const [key, state] of this.logical) {
      if (!predicate(state.observation)) continue;
      for (const native of state.pairs.keys()) this.native.delete(native);
      this.logical.delete(key);
      this.changes.delete(key);
    }
  }

  removeEntity(entity: number): void {
    this.removeWhere((obs) => obs.entityA === entity || obs.entityB === entity);
  }

  removeShapes(entity: number, shapes: ReadonlySet<string>): void {
    this.removeWhere(
      (obs) =>
        (obs.entityA === entity && obs.shapeA !== undefined && shapes.has(obs.shapeA)) ||
        (obs.entityB === entity && obs.shapeB !== undefined && shapes.has(obs.shapeB)),
    );
  }

  clear(): void {
    this.logical.clear();
    this.native.clear();
    this.changes.clear();
  }
}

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
    if (this.stopped.size === 0) return;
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

/** One-time layout transition fence. Seed only contacts that were already active
 * before the whole collider is disabled. Native started/stopped ordering then
 * cannot turn an internal replacement into a new logical impact. No scene scan. */
export function primeGroupedContacts(
  world: World,
  previous: DerivedBodyRecord | undefined,
  next: readonly DerivedShapeRecord[],
  owners: ReadonlyMap<number, { entity: number; id: string; grouped?: boolean }>,
  ledger: GroupedContactEvents,
): void {
  if (!previous || !next.some((shape) => (shape.colliderHandles?.length ?? 0) > 1)) return;
  let visits = 0;
  for (const shape of previous.shapes) {
    if (
      shape.colliderHandles ||
      !next.some((row) => row.input.id === shape.input.id && row.colliderHandles)
    )
      continue;
    const collider = world.getCollider(shape.colliderHandle);
    if (!collider || collider.handle !== shape.colliderHandle || !collider.isEnabled()) continue;
    const seed = (other: typeof collider) => {
      if (++visits > 4096)
        throw new Error('compound layout contact transition exceeds 4096 neighbors');
      if (!other?.isEnabled()) return;
      const parent = other.parent();
      if (typeof parent?.userData !== 'number') return;
      if (hasActiveColliderContact(world, collider, other, 'compound layout contact transition'))
        ledger.seed(
          collider.handle,
          other.handle,
          { entity: previous.entity, id: shape.input.id },
          { entity: parent.userData, ...owners.get(other.handle) },
        );
    };
    world.contactPairsWith(collider, seed);
    world.intersectionPairsWith(collider, seed);
  }
}

/** Publish contact restorations after the existing native event drain. */
export function restoreStaticContactObservations(
  transitions: StaticContactTransitions,
  raw: World,
  fixedStep: number,
  addPair: (a: number, b: number) => boolean,
  shapeId: (handle: number) => string | undefined,
  observe: (observation: PhysicsContactObservation, first: number, second: number) => void,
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
    observe({ phase: 'started', fixedStep, entityA: a, entityB: b, ...shapes }, first, second);
    publish({ type: 'started', fixedStep, entityA: a, entityB: b, ...shapes });
  });
}
