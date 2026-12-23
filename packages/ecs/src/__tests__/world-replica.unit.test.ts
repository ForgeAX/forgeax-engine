// World replica: after any sequence of edits, the replica holds the declared component set of
// the source World, and a read costs the rows that changed.

import { type AssetReferenceOwner, ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { type Component, defineComponent } from '../component';
import type { EntityHandle } from '../entity-handle';
import { defineRelationship } from '../relationship-index';
import { createWorldReplica, createWorldReplicaSource } from '../replica/index';
import { World } from '../world';

const Pose = defineComponent('ReplicaPose', {
  pos: { type: 'array<f32, 3>' },
  speed: { type: 'f32', default: 0 },
});
const Flag = defineComponent('ReplicaFlag', { on: { type: 'bool', default: false } });
const Link = defineComponent('ReplicaLink', {
  target: { type: 'entity' },
  friends: { type: 'array<entity>' },
});
const Label = defineComponent('ReplicaLabel', {
  name: { type: 'string', default: '' },
  weights: { type: 'array<f32>' },
});
const MeshRef = defineComponent('ReplicaMeshRef', { mesh: { type: 'asset<mesh>' } });
const Local = defineComponent('ReplicaLocalOnly', { value: { type: 'f32', default: 0 } });

const Target = defineComponent('ReplicaTargetView', {
  fov: { type: 'f32', default: 1 },
  target: { type: 'shared<ReplicaSurface>' },
});

const Spin = defineComponent('ReplicaSpin', {
  quat: { type: 'array<f32, 4>', default: new Float32Array([0, 0, 0, 1]) },
});

const DECLARED = [Pose, Flag, Link, Label, MeshRef] as unknown as readonly Component[];
/** Pose mixes a fixed-size array with a scalar; Spin holds only a fixed-size array. */
const PACKED = [Pose, Spin] as unknown as readonly Component[];
const ASSET_OFFSET = 1000;

/** Accepts every handle; the replica translates handles, it does not own assets. */
function assetOwner(identity: string): AssetReferenceOwner {
  return {
    identity,
    attach: () => ok(undefined),
    read: () => ok(undefined as never),
    validate: () => ok(undefined),
    retain: () => ok(undefined),
    release: () => ok(undefined),
  };
}

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function plain(value: unknown): unknown {
  if (ArrayBuffer.isView(value)) return Array.from(value as unknown as ArrayLike<number>);
  return value;
}

/** Declared rows of a World, with references expressed as source handles. */
function snapshot(
  world: World,
  entities: Iterable<EntityHandle>,
  sourceOf: (entity: EntityHandle) => number | undefined,
  assetOffset: number,
): Map<number, Record<string, unknown>> {
  const out = new Map<number, Record<string, unknown>>();
  const toSource = (value: unknown): unknown =>
    typeof value === 'number' ? (sourceOf(value as EntityHandle) ?? null) : null;
  for (const entity of entities) {
    const row: Record<string, unknown> = {};
    for (const component of DECLARED) {
      const read = world.get(entity, component);
      if (!read.ok) continue;
      const value: Record<string, unknown> = {};
      for (const [field, raw] of Object.entries(read.value as Record<string, unknown>)) {
        if (component === (Link as unknown) && field === 'target') value[field] = toSource(raw);
        else if (component === (Link as unknown) && field === 'friends')
          value[field] = Array.from(raw as ArrayLike<unknown>, toSource);
        else if (component === (MeshRef as unknown))
          value[field] = typeof raw === 'number' && raw !== 0 ? raw - assetOffset : raw;
        else value[field] = plain(raw);
      }
      row[component.name] = value;
    }
    const source = sourceOf(entity);
    if (source !== undefined && Object.keys(row).length > 0) out.set(source, row);
  }
  return out;
}

describe('World replica', () => {
  it('matches the source after randomized edits, including slot reuse and references', () => {
    const next = random(20261206);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
    const source = new World({ assets: assetOwner('source') });
    const target = new World({ assets: assetOwner('target') });
    const live: EntityHandle[] = [];
    const replicaSource = createWorldReplicaSource(source, DECLARED);
    const replica = createWorldReplica(target, DECLARED, {
      remapAsset: (handle) => handle + ASSET_OFFSET,
    });
    // A reference resolves once its live target has carried a declared component at a sync.
    const everHeld = new Set<EntityHandle>();
    const held = (entity: EntityHandle): number | undefined =>
      everHeld.has(entity) ? entity : undefined;

    const data = (component: Component): Record<string, unknown> => {
      if (component === (Pose as unknown))
        return { pos: [next(), next(), next()].map(Math.fround), speed: Math.fround(next()) };
      if (component === (Flag as unknown)) return { on: next() < 0.5 };
      if (component === (Link as unknown))
        return {
          target: live.length > 0 && next() < 0.8 ? pick(live) : null,
          friends: live.length > 0 ? [pick(live), pick(live)] : [],
        };
      if (component === (Label as unknown))
        return { name: `n${Math.floor(next() * 99)}`, weights: [Math.fround(next())] };
      return { mesh: 1 + Math.floor(next() * 20) };
    };

    for (let step = 0; step < 4000; step++) {
      const roll = next();
      if (roll < 0.22 || live.length < 4) {
        const first = pick(DECLARED);
        const entity = source
          .spawn(
            { component: first, data: data(first) } as never,
            ...(next() < 0.3 ? [{ component: Local, data: { value: 1 } } as never] : []),
          )
          .unwrap();
        live.push(entity);
      } else if (roll < 0.36) {
        const at = Math.floor(next() * live.length);
        source.despawn(live[at] as EntityHandle).unwrap();
        everHeld.delete(live[at] as EntityHandle);
        live.splice(at, 1);
      } else if (roll < 0.58) {
        const entity = pick(live);
        const component = pick(DECLARED);
        if (source.hasComponent(entity, component))
          source.set(entity, component as never, data(component) as never).unwrap();
        else source.addComponent(entity, { component, data: data(component) } as never).unwrap();
      } else if (roll < 0.7) {
        const entity = pick(live);
        const component = pick(DECLARED);
        if (source.hasComponent(entity, component))
          source.removeComponent(entity, component as never).unwrap();
      } else {
        const entity = pick(live);
        if (source.hasComponent(entity, Pose))
          source.set(entity, Pose, { speed: Math.fround(next()) }).unwrap();
      }
      if (step % 7 !== 0) continue;
      for (const entity of live)
        if (DECLARED.some((component) => source.hasComponent(entity, component)))
          everHeld.add(entity);
      const read = replicaSource.read();
      // The delta crosses a thread boundary in production.
      replica.apply(structuredClone(read.delta)).unwrap();
      read.accept();
      const expected = snapshot(source, live, held, 0);
      const replicated: EntityHandle[] = [];
      for (const entity of live) {
        const local = replica.entity(entity);
        if (local !== undefined) replicated.push(local);
      }
      const actual = snapshot(target, replicated, (entity) => replica.source(entity), ASSET_OFFSET);
      expect(actual, `step ${step}`).toEqual(expected);
      expect(replica.size, `step ${step}`).toBe(everHeld.size);
    }
  }, 120_000);

  it('visits only edited rows and resends everything after invalidation', () => {
    const source = new World();
    const entities: EntityHandle[] = [];
    for (let index = 0; index < 2000; index++)
      entities.push(source.spawn({ component: Pose, data: { pos: [index, 0, 0] } }).unwrap());
    const replicaSource = createWorldReplicaSource(source, DECLARED);
    const first = replicaSource.read();
    expect(first.delta.baseline).toBe(true);
    expect(first.delta.sections[0]?.entities.length).toBe(2000);
    first.accept();

    const idle = replicaSource.read();
    expect(idle.visitedRows).toBe(0);
    expect(idle.delta.sections.length).toBe(0);
    idle.accept();

    source.set(entities[7] as EntityHandle, Pose, { speed: 2 }).unwrap();
    source.spawn({ component: Local, data: { value: 3 } }).unwrap();
    const sparse = replicaSource.read();
    expect(sparse.visitedRows).toBeLessThanOrEqual(2);
    expect(sparse.delta.sections.map((section) => section.entities)).toEqual([[entities[7]]]);
    // An unaccepted read is offered again.
    const again = replicaSource.read();
    expect(again.delta.sections.map((section) => section.entities)).toEqual([[entities[7]]]);
    again.accept();

    replicaSource.invalidate();
    const resent = replicaSource.read();
    expect(resent.delta.baseline).toBe(true);
    expect(resent.delta.sections[0]?.entities.length).toBe(2000);
  });

  it('sends each fixed-size numeric array field of a section as one array', () => {
    const source = new World();
    const target = new World();
    const a = source.spawn({ component: Pose, data: { pos: [1, 2, 3], speed: 4 } }).unwrap();
    const b = source.spawn({ component: Pose, data: { pos: [5, 6, 7], speed: 8 } }).unwrap();
    const c = source.spawn({ component: Spin, data: { quat: [0, 0, 0, 1] } }).unwrap();
    const replicaSource = createWorldReplicaSource(source, PACKED);
    const replica = createWorldReplica(target, PACKED);
    const first = replicaSource.read();
    replica.apply(first.delta).unwrap();
    first.accept();

    source.set(a, Pose, { pos: [9, 9, 9] }).unwrap();
    source.set(b, Pose, { pos: [10, 11, 12], speed: 13 }).unwrap();
    source.set(c, Spin, { quat: [0, 1, 0, 0] }).unwrap();
    const { delta } = replicaSource.read();
    const pose = delta.sections.find((section) => section.component === 0);
    const spin = delta.sections.find((section) => section.component === 1);
    // Rows keep only the other fields; a section of array fields only carries no rows.
    expect(pose?.packed?.pos).toEqual(new Float32Array([9, 9, 9, 10, 11, 12]));
    expect(pose?.values).toEqual([{ speed: 4 }, { speed: 13 }]);
    expect(spin?.packed?.quat).toEqual(new Float32Array([0, 1, 0, 0]));
    expect(spin?.values).toBeUndefined();

    replica.apply(structuredClone(delta)).unwrap();
    const local = (entity: EntityHandle) => replica.entity(entity) as EntityHandle;
    expect(Array.from(target.get(local(a), Pose).unwrap().pos)).toEqual([9, 9, 9]);
    expect(Array.from(target.get(local(b), Pose).unwrap().pos)).toEqual([10, 11, 12]);
    expect(target.get(local(b), Pose).unwrap().speed).toBe(13);
    expect(Array.from(target.get(local(c), Spin).unwrap().quat)).toEqual([0, 1, 0, 0]);
  });

  it('rejects a section whose packed fields do not match its rows', () => {
    const source = new World();
    source.spawn({ component: Spin, data: { quat: [0, 0, 0, 1] } }).unwrap();
    const { delta } = createWorldReplicaSource(source, PACKED).read();
    const spin = delta.sections.find((section) => section.component === 1);
    if (spin?.packed === undefined) throw new Error('expected a packed Spin section');
    spin.packed.quat = new Float32Array(3);
    const applied = createWorldReplica(new World(), PACKED).apply(delta);
    expect(applied.ok ? undefined : applied.error.code).toBe('replica-section-shape');
  });

  it('resolves an asset reference once its asset arrives', () => {
    const source = new World({ assets: assetOwner('source') });
    const target = new World({ assets: assetOwner('target') });
    const entity = source.spawn({ component: MeshRef, data: { mesh: 7 } } as never).unwrap();
    const held = new Map<number, number>();
    const replica = createWorldReplica(target, DECLARED, {
      remapAsset: (handle) => held.get(handle) ?? 0,
    });
    const read = createWorldReplicaSource(source, DECLARED).read();
    expect(replica.apply(read.delta).unwrap().pendingReferences).toBe(1);
    const local = replica.entity(entity) as EntityHandle;
    expect(target.get(local, MeshRef).unwrap().mesh).toBe(0);
    expect(replica.resolveReferences().unwrap()).toBe(1);
    held.set(7, 70);
    expect(replica.resolveReferences().unwrap()).toBe(0);
    expect(target.get(local, MeshRef).unwrap().mesh).toBe(70);
  });

  it('writes again only the deferred rows whose references gained a counterpart', () => {
    const source = new World({ assets: assetOwner('source') });
    const target = new World({ assets: assetOwner('target') });
    const waiting = source.spawn({ component: MeshRef, data: { mesh: 7 } } as never).unwrap();
    const arriving = source.spawn({ component: MeshRef, data: { mesh: 8 } } as never).unwrap();
    const held = new Map<number, number>();
    const replica = createWorldReplica(target, DECLARED, {
      remapAsset: (handle) => held.get(handle) ?? 0,
    });
    const read = createWorldReplicaSource(source, DECLARED).read();
    expect(replica.apply(read.delta).unwrap().pendingReferences).toBe(2);
    // The receiver World's own edits, as a later reader of it would see them.
    const edits = createWorldReplicaSource(target, DECLARED);
    edits.read().accept();

    held.set(8, 80);
    expect(replica.resolveReferences().unwrap()).toBe(1);
    const after = edits.read();
    expect(after.delta.sections.map((section) => section.entities)).toEqual([
      [replica.entity(arriving)],
    ]);
    after.accept();
    expect(target.get(replica.entity(arriving) as EntityHandle, MeshRef).unwrap().mesh).toBe(80);

    // Nothing new arrived: no row is written.
    expect(replica.resolveReferences().unwrap()).toBe(1);
    expect(edits.read().delta.sections).toEqual([]);

    held.set(7, 70);
    expect(replica.resolveReferences().unwrap()).toBe(0);
    expect(target.get(replica.entity(waiting) as EntityHandle, MeshRef).unwrap().mesh).toBe(70);
  });

  it('withholds a row while it binds a process-local reference', () => {
    const source = new World();
    const target = new World();
    const components = [Pose, Target] as unknown as readonly Component[];
    const surface = source.allocSharedRef('ReplicaSurface', { width: 4 });
    const bound = source
      .spawn(
        { component: Pose, data: { speed: 1 } },
        { component: Target, data: { fov: 2, target: surface } as never },
      )
      .unwrap();
    const free = source.spawn({ component: Target, data: { fov: 3 } }).unwrap();
    const replicaSource = createWorldReplicaSource(source, components);
    const replica = createWorldReplica(target, components);
    const sync = (): void => {
      const read = replicaSource.read();
      replica.apply(structuredClone(read.delta)).unwrap();
      read.accept();
    };
    sync();
    const localBound = replica.entity(bound) as EntityHandle;
    expect(target.hasComponent(localBound, Pose)).toBe(true);
    expect(target.hasComponent(localBound, Target)).toBe(false);
    expect(target.get(replica.entity(free) as EntityHandle, Target).unwrap().fov).toBe(3);

    // Binding withdraws the component from the replica; unbinding restores it.
    const other = source.allocSharedRef('ReplicaSurface', { width: 8 });
    source.set(free, Target, { target: other } as never).unwrap();
    sync();
    expect(target.hasComponent(replica.entity(free) as EntityHandle, Target)).toBe(false);
    source.set(free, Target, { target: null, fov: 5 } as never).unwrap();
    sync();
    expect(target.get(replica.entity(free) as EntityHandle, Target).unwrap().fov).toBe(5);
  });

  it('holds a row that binds a process-local reference when the receiver binds its own', () => {
    const source = new World();
    const target = new World();
    const components = [Pose, Target] as unknown as readonly Component[];
    const surfaces = new Map<number, { width: number }>();
    const camera = source
      .spawn({
        component: Target,
        data: { fov: 2, target: source.allocSharedRef('ReplicaSurface', { width: 4 }) } as never,
      })
      .unwrap();
    const unmapped = source
      .spawn({
        component: Target,
        data: { fov: 7, target: source.allocSharedRef('ReplicaSurface', { width: 9 }) } as never,
      })
      .unwrap();
    const replicaSource = createWorldReplicaSource(source, components);
    const replica = createWorldReplica(target, components, {
      bindLocal: (component, entity) => {
        const surface = component === (Target as unknown) ? surfaces.get(entity) : undefined;
        return surface === undefined
          ? undefined
          : { target: target.internSharedRef('ReplicaSurface', surface) };
      },
    });
    const sync = (): void => {
      const read = replicaSource.read();
      replica.apply(structuredClone(read.delta)).unwrap();
      read.accept();
    };
    const mine = { width: 16 };
    surfaces.set(camera, mine);
    sync();
    const held = target.get(replica.entity(camera) as EntityHandle, Target).unwrap();
    expect(held.fov).toBe(2);
    expect(target.sharedRefs.resolve(held.target as never).unwrap()).toBe(mine);
    expect(target.hasComponent(replica.entity(unmapped) as EntityHandle, Target)).toBe(false);

    // The receiver's counterpart going away withdraws the component on the next write of the row.
    surfaces.delete(camera);
    source.set(camera, Target, { fov: 3 } as never).unwrap();
    sync();
    expect(target.hasComponent(replica.entity(camera) as EntityHandle, Target)).toBe(false);
  });

  it('rejects a baseline for a different component set', () => {
    const source = new World();
    source.spawn({ component: Pose, data: {} }).unwrap();
    const read = createWorldReplicaSource(source, [Pose, Flag] as never).read();
    const applied = createWorldReplica(new World(), [Flag, Pose] as never).apply(read.delta);
    expect(applied.ok).toBe(false);
    if (!applied.ok) expect(applied.error.code).toBe('replica-component-set-mismatch');
  });
});

it('keeps a reparented child and its unchanged rows across removal and immediate reuse of the old parent', () => {
  const pair = defineRelationship({
    sourceName: 'ReplicaChildOf',
    sourceField: 'parent',
    targetName: 'ReplicaChildren',
    targetField: 'children',
    linkedSpawn: true,
  });
  const components = [Pose, Flag, pair.source] as unknown as readonly Component[];
  const source = new World();
  const target = new World();
  const old = source.spawn({ component: Pose, data: { speed: 2 } }).unwrap();
  const next = source.spawn({ component: Pose, data: { speed: 3 } }).unwrap();
  const child = source
    .spawn(
      { component: Pose, data: { speed: 4 } },
      { component: Flag, data: { on: true } },
      { component: pair.source, data: { parent: old } },
    )
    .unwrap();
  const src = createWorldReplicaSource(source, components);
  const replica = createWorldReplica(target, components);
  function sync() {
    const read = src.read();
    replica.apply(structuredClone(read.delta)).unwrap();
    read.accept();
  }
  sync();
  const before = replica.entity(child);
  if (before === undefined) throw new Error('Child missing after baseline');
  source.set(child, pair.source, { parent: next }).unwrap();
  source.set(child, Pose, { speed: 5 }).unwrap();
  source.despawn(old).unwrap();
  const replacement = source.spawn({ component: Pose, data: { speed: 6 } }).unwrap();
  sync();
  expect(replica.entity(child)).toBe(before);
  expect(target.get(before, Pose).unwrap().speed).toBe(5);
  expect(target.get(before, Flag).unwrap().on).toBe(true);
  expect(target.get(before, pair.source).unwrap().parent).toBe(replica.entity(next));
  expect(replica.entity(old)).toBeUndefined();
  const fresh = replica.entity(replacement);
  if (fresh === undefined) throw new Error('Replacement missing after slot reuse');
  expect(target.get(fresh, Pose).unwrap().speed).toBe(6);
  source.despawn(next).unwrap();
  sync();
  expect(replica.entity(child)).toBeUndefined();
  expect(replica.size).toBe(1);
});
