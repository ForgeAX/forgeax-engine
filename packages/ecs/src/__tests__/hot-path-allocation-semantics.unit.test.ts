import type { AssetHandle, AssetReferenceOwner } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import type { CommandBuffer } from '../commands';
import { defineComponent } from '../component';
import { Disabled } from '../entity';
import type { EntityHandle } from '../entity-handle';
import { QueryIterationActiveError } from '../errors';
import { createStateProjection } from '../projection/state-projection';
import { defineRelationship } from '../relationship-index';
import { defineSystem, defineSystemSet } from '../schedule';
import { defineSchedule, FixedUpdate, Update } from '../schedule-token';
import { World } from '../world';

const Position = defineComponent('AllocSemPosition', { x: 'f32', y: 'f32' });
const Extra = defineComponent('AllocSemExtra', { v: 'f32' });
const SparseFlag = defineComponent('AllocSemSparseFlag', {}, { storage: 'sparse' });
const VarNumbers = defineComponent('AllocSemVarNumbers', { values: 'array<f32>' });
const FixedAssets = defineComponent('AllocSemFixedAssets', { refs: 'array<asset<mesh>, 2>' });
const VarAssets = defineComponent('AllocSemVarAssets', { refs: 'array<asset<mesh>>' });

const { source: ChildOf, target: Children } = defineRelationship({
  sourceName: 'AllocSemChildOf',
  sourceField: 'parent',
  targetName: 'AllocSemChildren',
  targetField: 'entities',
  exclusive: true,
});

function createAssetOwnerStub(): AssetReferenceOwner {
  return {
    identity: { kind: 'test', id: 'alloc-sem' },
    attach: () => ({ ok: true as const, value: () => {}, unwrap: () => () => {} }),
    retain: () => ({ ok: true as const, value: undefined, unwrap: () => undefined }),
    release: () => ({ ok: true as const, value: undefined, unwrap: () => undefined }),
    validate: () => ({ ok: true as const, value: undefined, unwrap: () => undefined }),
    read: () => undefined,
  } as unknown as AssetReferenceOwner;
}

describe('query forEach and SpanIterator invariants', () => {
  it('matches iterator filtering, order, invalidation, and observation semantics', () => {
    const world = new World();
    const query = world.query({ read: [Position] }).unwrap();
    const seen: EntityHandle[] = [];
    const collect = (row: { readonly entity: EntityHandle }) => {
      seen.push(row.entity);
    };
    query.forEach(collect);
    expect(seen).toEqual([]);
    expect(Array.from(query, (row) => row.entity)).toEqual([]);

    const e1 = world.spawn({ component: Position, data: { x: 1, y: 0 } }).unwrap();
    const e2 = world
      .spawn({ component: Position, data: { x: 2, y: 0 } }, { component: Extra, data: { v: 1 } })
      .unwrap();
    const disabled = world
      .spawn({ component: Position, data: { x: 3, y: 0 } }, { component: Disabled, data: {} })
      .unwrap();
    query.forEach(collect);
    expect(seen).toEqual([e1, e2]);
    expect(Array.from(query, (row) => row.entity)).toEqual(seen);
    expect(seen).not.toContain(disabled);

    // Emptying and repopulating matched tables must stay accurate.
    world.despawn(e1).unwrap();
    world.despawn(e2).unwrap();
    seen.length = 0;
    query.forEach(collect);
    expect(seen).toEqual([]);

    const e3 = world.spawn({ component: Position, data: { x: 3, y: 0 } }).unwrap();
    world.addComponent(e3, { component: SparseFlag, data: {} }).unwrap();
    const sparseQuery = world.query({ read: [Position], with: [SparseFlag] }).unwrap();
    sparseQuery.forEach(collect);
    expect(seen).toEqual([e3]);
    expect(Array.from(sparseQuery, (row) => row.entity)).toEqual(seen);
  });

  it('guards reentrancy, last-row structural mutation, and visitor throws', () => {
    const world = new World();
    const e1 = world.spawn({ component: Position, data: { x: 1, y: 0 } }).unwrap();
    const query = world.query({ read: [Position] }).unwrap();

    expect(() =>
      query.forEach(() => {
        query.forEach(() => {});
      }),
    ).toThrow(QueryIterationActiveError);

    expect(() =>
      query.forEach(() => {
        world.spawn({ component: Extra, data: { v: 9 } }).unwrap();
      }),
    ).toThrow(expect.objectContaining({ code: 'query-iteration-invalidated' }));

    // Active guard must be cleared after invalidation or user exception.
    expect(() =>
      query.forEach(() => {
        throw new Error('visitor boom');
      }),
    ).toThrow('visitor boom');

    const seen: EntityHandle[] = [];
    query.forEach((row) => {
      seen.push(row.entity);
    });
    expect(seen).toEqual([e1]);
  });

  it('preserves temporal changed/added semantics and epoch rollback on throw via RowIterator', () => {
    const world = new World();
    const e1 = world.spawn({ component: Position, data: { x: 1, y: 0 } }).unwrap();
    const e2 = world
      .spawn({ component: Position, data: { x: 2, y: 0 } }, { component: Extra, data: { v: 1 } })
      .unwrap();

    const changed = world.query({ read: [Position], changed: [Position] }).unwrap();
    const seen: EntityHandle[] = [];
    const collect = (row: { readonly entity: EntityHandle }) => {
      seen.push(row.entity);
    };
    changed.forEach(collect);
    expect(seen).toEqual([e1, e2]);

    seen.length = 0;
    changed.forEach(collect);
    expect(seen).toEqual([]);

    // Rotating partial edit; throwing midway must not advance observation epoch.
    world.set(e2, Position, { x: 5 }).unwrap();
    expect(() =>
      changed.forEach(() => {
        throw new Error('abort temporal');
      }),
    ).toThrow('abort temporal');
    changed.forEach(collect);
    expect(seen).toEqual([e2]);

    // Last-row structural mutation must reject and leave observation uncommitted.
    world.set(e1, Position, { x: 6 }).unwrap();
    expect(() =>
      changed.forEach(() => {
        world.addComponent(e1, { component: SparseFlag, data: {} }).unwrap();
      }),
    ).toThrow(expect.objectContaining({ code: 'query-iteration-invalidated' }));
    seen.length = 0;
    changed.forEach(collect);
    expect(seen).toEqual([e1]);

    // Sparse temporal route via added sparse tag.
    const addedSparse = world.query({ read: [Position], added: [SparseFlag] }).unwrap();
    seen.length = 0;
    addedSparse.forEach(collect);
    expect(seen).toEqual([e1]);
    seen.length = 0;
    addedSparse.forEach(collect);
    expect(seen).toEqual([]);
  });

  it('returns distinct IteratorResult objects and preserves held values across consecutive SpanIterator.next() calls', () => {
    const world = new World();
    const e0 = world.spawn({ component: Position, data: { x: 0, y: 0 } }).unwrap();
    const e1 = world
      .spawn({ component: Position, data: { x: 1, y: 0 } }, { component: Extra, data: { v: 1 } })
      .unwrap();
    const e2 = world.spawn({ component: Position, data: { x: 2, y: 0 } }).unwrap();

    // Structural multi-table spans: exact regression for consecutive next() retention.
    const structural = world.query({ read: [Position] }).unwrap();
    const sIter = structural.spans().unwrap()[Symbol.iterator]();
    const first = sIter.next();
    if (first.done) throw new Error('expected first structural span');
    const heldFirst = first.value;
    const second = sIter.next();
    if (second.done) throw new Error('expected second structural span');
    expect(first).not.toBe(second);
    expect(first.value).toBe(heldFirst);
    expect(first.value).not.toBe(second.value);
    expect(Array.from(first.value.entities)).toEqual([e0, e2]);
    expect(Array.from(second.value.entities)).toEqual([e1]);
    expect(sIter.next().done).toBe(true);

    // Temporal disjoint changed spans: same non-aliasing guarantee.
    const temporal = world.query({ read: [Position], changed: [Position] }).unwrap();
    const tIter = temporal.spans().unwrap()[Symbol.iterator]();
    const tFirst = tIter.next();
    if (tFirst.done) throw new Error('expected first changed span');
    const heldTFirst = tFirst.value;
    const tSecond = tIter.next();
    if (tSecond.done) throw new Error('expected second changed span');
    expect(tFirst).not.toBe(tSecond);
    expect(tFirst.value).toBe(heldTFirst);
    expect(tFirst.value).not.toBe(tSecond.value);
    tIter.return?.();

    // Early close via return() must not advance the temporal epoch.
    expect([...temporal.spans().unwrap()].flatMap((s) => Array.from(s.entities))).toEqual([
      e0,
      e2,
      e1,
    ]);
  });
});

describe('readRow slice, writeArrayField single-path invariants, and checkedBlocks enumerability', () => {
  it('returns detached fresh arrays for asset fields and relationship target mirrors', () => {
    const world = new World({ assets: createAssetOwnerStub() });
    const zeroRef = 0 as unknown as AssetHandle<'mesh'>;
    const parent = world
      .spawn(
        { component: FixedAssets, data: { refs: [zeroRef, zeroRef] } },
        { component: VarAssets, data: { refs: [] } },
        { component: Children, data: { entities: [] } },
      )
      .unwrap();
    const child = world.spawn({ component: ChildOf, data: { parent } }).unwrap();

    const fixedA = world.get(parent, FixedAssets).unwrap().refs;
    const fixedB = world.get(parent, FixedAssets).unwrap().refs;
    expect(fixedA).not.toBe(fixedB);
    expect(fixedA).toBeInstanceOf(Uint32Array);
    (fixedA as unknown as Uint32Array)[0] = 999;
    expect(world.get(parent, FixedAssets).unwrap().refs[0]).toBe(0);

    const varEmptyA = world.get(parent, VarAssets).unwrap().refs;
    const varEmptyB = world.get(parent, VarAssets).unwrap().refs;
    expect(varEmptyA).not.toBe(varEmptyB);
    expect(varEmptyA.length).toBe(0);

    const mirrorA = world.get(parent, Children).unwrap().entities;
    const mirrorB = world.get(parent, Children).unwrap().entities;
    expect(mirrorA).not.toBe(mirrorB);
    expect(Array.from(mirrorA)).toEqual([child]);
    (mirrorA as Uint32Array)[0] = 0;
    expect(Array.from(world.get(parent, Children).unwrap().entities)).toEqual([child]);
  });

  it('reads Proxy length once in writeArrayField, handles throwing getters without extent leaks, and avoids reentrant aliasing', () => {
    const world = new World();
    const entity = world.spawn({ component: VarNumbers, data: { values: [1, 2, 3] } }).unwrap();

    // Array Proxy whose length getter returns 2 first, then 99 if read again.
    let lengthReads = 0;
    const proxied = new Proxy([11, 22, 33, 44], {
      get(target, property, receiver) {
        if (property === 'length') {
          lengthReads += 1;
          return lengthReads === 1 ? 2 : 99;
        }
        return Reflect.get(target, property, receiver);
      },
    });
    world.set(entity, VarNumbers, { values: proxied }).unwrap();
    expect(lengthReads).toBe(1);
    expect(Array.from(world.get(entity, VarNumbers).unwrap().values)).toEqual([11, 22]);

    // Non-numeric coercion and empty array write.
    world.set(entity, VarNumbers, { values: [4, 'x' as unknown as number, 6] }).unwrap();
    expect(Array.from(world.get(entity, VarNumbers).unwrap().values)).toEqual([4, 0, 6]);
    world.set(entity, VarNumbers, { values: [] }).unwrap();
    expect(world.get(entity, VarNumbers).unwrap().values.length).toBe(0);

    const liveBefore = world.memoryStats().arrays.liveArrays;
    const throwingArray: number[] = [7, 8, 9];
    Object.defineProperty(throwingArray, 1, {
      enumerable: true,
      get() {
        throw new Error('element getter failed');
      },
    });
    expect(() => world.set(entity, VarNumbers, { values: throwingArray })).toThrow(
      'element getter failed',
    );
    expect(world.memoryStats().arrays.liveArrays).toBe(liveBefore);
    expect(world.get(entity, VarNumbers).unwrap().values.length).toBe(0);
    expect(world.execution.health).toBe('healthy');

    // Reentrant getter mutating the same entity and another entity must not alias or corrupt.
    const other = world.spawn({ component: VarNumbers, data: { values: [5, 6] } }).unwrap();
    const reentrantArray: number[] = [10, 20];
    Object.defineProperty(reentrantArray, 0, {
      enumerable: true,
      get() {
        world.set(entity, VarNumbers, { values: [42, 43, 44] }).unwrap();
        world.set(other, VarNumbers, { values: [99, 98] }).unwrap();
        return 10;
      },
    });
    world.set(entity, VarNumbers, { values: reentrantArray }).unwrap();
    expect(Array.from(world.get(entity, VarNumbers).unwrap().values)).toEqual([10, 20]);
    expect(Array.from(world.get(other, VarNumbers).unwrap().values)).toEqual([99, 98]);
  });

  it('keeps checkedBlocks as an own enumerable property on StateProjectionBatch', () => {
    const world = new World();
    world.spawn({ component: Position, data: { x: 1, y: 2 } }).unwrap();
    const projection = createStateProjection(world, [Position]);
    const batch = projection.read();
    expect(batch.checkedBlocks).toBe(0);
    expect(Object.hasOwn(batch, 'checkedBlocks')).toBe(true);
    expect(Object.keys(batch)).toContain('checkedBlocks');
    batch.accept();
  });
});

describe('schedule command buffer edge-flush, ordering, and preflight invariants', () => {
  it('closes an empty producer along dependency edges and preserves distinct buffer handles', () => {
    const world = new World();
    const captured: CommandBuffer[] = [];
    let shouldFail = false;

    const producer = defineSystem({
      name: 'AllocSemEmptyProducer',
      before: [FixedUpdate],
      queries: [],
      fn: (_world, _q, cmd) => {
        captured.push(cmd);
      },
    });
    const consumer = defineSystem({
      name: 'AllocSemEdgeConsumer',
      before: [FixedUpdate],
      after: [producer],
      queries: [],
      fn: (_world, _q, cmd) => {
        // Empty predecessor is flushed and committed along its explicit edge.
        expect(captured[0]?.status).toBe('committed');
        captured.push(cmd);
      },
    });
    const afterFixed = defineSystem({
      name: 'AllocSemAfterFixed',
      after: [FixedUpdate],
      queries: [],
      fn: (_world, _q, cmd) => {
        captured.push(cmd);
        if (shouldFail) throw new Error('segment 2 boom');
      },
    });
    world.addSystem(Update, producer).unwrap();
    world.addSystem(Update, consumer).unwrap();
    world.addSystem(Update, afterFixed).unwrap();
    world
      .addSystem(FixedUpdate, defineSystem({ name: 'AllocSemFixed', queries: [], fn: () => {} }))
      .unwrap();

    world.update(1 / 60).unwrap();
    expect(captured).toHaveLength(3);
    expect(captured[0]).not.toBe(captured[1]);
    expect(captured[1]).not.toBe(captured[2]);
    expect(captured.map((c) => c.status)).toEqual(['committed', 'committed', 'committed']);
    expect(() => captured[0]?.despawn(1 as EntityHandle)).toThrow(/committed/);

    captured.length = 0;
    shouldFail = true;
    expect(world.update(1 / 60).ok).toBe(false);
    expect(captured.map((c) => c.status)).toEqual(['committed', 'aborted', 'aborted']);
  });

  it('keeps gated-set runIf evaluation once per run with reentrancy', () => {
    const Domain = defineSchedule('AllocSemGatedDomain');
    const world = new World();
    const calls: number[] = [];
    const runLog: number[] = [];
    let nested = false;

    for (let i = 0; i < 4; i++) {
      const idx = i;
      calls.push(0);
      const set = defineSystemSet({
        name: `AllocSemGate${idx}`,
        runIf: () => {
          calls[idx] = (calls[idx] ?? 0) + 1;
          return idx !== 2;
        },
      });
      for (let m = 0; m < 2; m++) {
        world
          .addSystem(
            Domain,
            defineSystem({
              name: `AllocSemGatedSys${idx}_${m}`,
              sets: [set],
              commands: 'none',
              queries: [],
              fn: () => {
                runLog.push(idx);
                if (idx === 0 && m === 0 && !nested) {
                  nested = true;
                  world.run(Domain).unwrap();
                  nested = false;
                }
              },
            }),
          )
          .unwrap();
      }
    }

    world.run(Domain).unwrap();
    expect(calls.every((count) => count === 2)).toBe(true);
    expect(runLog.includes(2)).toBe(false);
    expect(runLog.includes(0)).toBe(true);
    expect(runLog.includes(3)).toBe(true);
  });

  it('keeps preflight validation order without relationships and detects stale despawn conflicts', () => {
    const world = new World();
    const existing = world.spawn({ component: Position, data: { x: 1, y: 2 } }).unwrap();
    let stageValid = false;

    world
      .addSystem(
        Update,
        defineSystem({
          name: 'AllocSemPreflight',
          queries: [],
          fn: (_world, _q, cmd) => {
            const fresh = cmd.spawn({ component: Position, data: { x: 3, y: 4 } });
            cmd.addComponent(fresh, { component: Extra, data: { v: 7 } });
            cmd.despawn(existing);
            if (!stageValid) {
              cmd.addComponent(existing, { component: Extra, data: { v: 8 } });
            }
          },
        }),
      )
      .unwrap();

    const failed = world.update(1 / 60);
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.code).toBe('command-failed');
    }
    expect(world.execution.health).toBe('healthy');
    expect(world.hasComponent(existing, Position)).toBe(true);

    stageValid = true;
    world.update(1 / 60).unwrap();
    expect(world.hasComponent(existing, Position)).toBe(false);
    const rows: number[] = [];
    world
      .query({ read: [Position, Extra] })
      .unwrap()
      .forEach((row) => {
        rows.push(row.get(Extra).v);
      });
    expect(rows).toEqual([7]);
  });
});
