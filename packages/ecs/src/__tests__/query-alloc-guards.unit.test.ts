import { describe, expect, it } from 'vitest';
import { defineComponent } from '../component';
import type { EntityHandle } from '../entity-handle';
import { QueryIterationActiveError } from '../errors';
import { getDerivedWriter } from '../internal';
import { createEntityLookup } from '../query/entity-lookup';
import { defineRelationship } from '../relationship-index';
import { defineSystem, defineSystemSet } from '../schedule';
import { defineSchedule, FixedUpdate, Update } from '../schedule-token';
import { Time } from '../time';
import { World } from '../world';

describe('query forEach and iterator invariants', () => {
  const Value = defineComponent('AllocGuardValue', { x: 'f32' });
  const Other = defineComponent('AllocGuardOther', { y: 'f32' });
  const Tag = defineComponent('AllocGuardTag', {}, { storage: 'sparse' });
  const { source: ChildOf } = defineRelationship({
    sourceName: 'AllocGuardChildOf',
    sourceField: 'parent',
    targetName: 'AllocGuardChildren',
    targetField: 'children',
  });

  it('tracks empty, populated, despawned, and reused entity IDs without stale row state', () => {
    const world = new World();
    const retained = world.query({ read: [Value] }).unwrap();
    const seen: number[] = [];
    retained.forEach((row) => {
      seen.push(row.entity);
    });
    expect(seen).toEqual([]);

    const first = world.spawn({ component: Value, data: { x: 1 } }).unwrap();
    const second = world.spawn({ component: Value, data: { x: 2 } }).unwrap();
    world.despawn(first).unwrap();
    world.despawn(second).unwrap();
    retained.forEach((row) => {
      seen.push(row.entity);
    });
    expect(seen).toEqual([]);

    const third = world.spawn({ component: Value, data: { x: 3 } }).unwrap();
    const freshSeen: number[] = [];
    world
      .query({ read: [Value] })
      .unwrap()
      .forEach((row) => {
        freshSeen.push(row.entity);
      });
    retained.forEach((row) => {
      seen.push(row.entity);
    });
    expect(freshSeen).toEqual([third]);
    expect(seen).toEqual([third]);
  });

  it('rechecks callback writes and catches structural mutation on the final row of temporal forEach', () => {
    const world = new World();
    const first = world.spawn({ component: Value, data: { x: 1 } }).unwrap();
    const second = world
      .spawn({ component: Value, data: { x: 2 } }, { component: Other, data: { y: 0 } })
      .unwrap();
    const changed = world.query({ read: [Value], changed: [Value] }).unwrap();

    const visited: EntityHandle[] = [];
    let mutated = false;
    changed.forEach((row) => {
      visited.push(row.entity);
      if (!mutated && row.entity === first) {
        world.set(second, Value, { x: 9 }).unwrap();
        mutated = true;
      }
    });
    expect(mutated).toBe(true);
    expect(visited).toEqual([first]);

    const nextVisited: EntityHandle[] = [];
    changed.forEach((row) => {
      nextVisited.push(row.entity);
    });
    expect(nextVisited).toEqual([second]);

    world.set(first, Value, { x: 10 }).unwrap();
    expect(() =>
      changed.forEach(() => {
        world.spawn({ component: Other, data: { y: 1 } }).unwrap();
      }),
    ).toThrow(expect.objectContaining({ code: 'query-iteration-invalidated' }));
    const retry: EntityHandle[] = [];
    changed.forEach((row) => {
      retry.push(row.entity);
    });
    expect(retry).toEqual([first]);
  });

  it('keeps temporal sparse forEach recheck, reentry and last-row invalidation intact', () => {
    const world = new World();
    const first = world
      .spawn({ component: Value, data: { x: 1 } }, { component: Tag, data: {} })
      .unwrap();
    const second = world
      .spawn(
        { component: Value, data: { x: 2 } },
        { component: Other, data: { y: 0 } },
        { component: Tag, data: {} },
      )
      .unwrap();
    const changed = world.query({ read: [Value], with: [Tag], changed: [Value] }).unwrap();
    const other = world.query({ read: [Value] }).unwrap();

    const seen: EntityHandle[] = [];
    let mutated = false;
    changed.forEach((row) => {
      expect(() => changed.forEach(() => {})).toThrow(QueryIterationActiveError);
      let nested = 0;
      other.forEach(() => {
        nested++;
      });
      expect(nested).toBe(2);
      seen.push(row.entity);
      if (!mutated && row.entity === first) {
        world.set(second, Value, { x: 42 }).unwrap();
        mutated = true;
      }
    });
    expect(seen).toEqual([first]);

    const followUp: EntityHandle[] = [];
    changed.forEach((row) => {
      followUp.push(row.entity);
    });
    expect(followUp).toEqual([second]);

    // Idle temporal sparse traversal visits nothing via the shared hasUnchangedInput() check.
    const idle: EntityHandle[] = [];
    changed.forEach((row) => {
      idle.push(row.entity);
    });
    expect(idle).toEqual([]);

    // Reentry caught inside a structural forEach must leave the outer cursor intact.
    const fullSeen: EntityHandle[] = [];
    other.forEach((row) => {
      expect(() => other.forEach(() => {})).toThrow(QueryIterationActiveError);
      fullSeen.push(row.entity);
    });
    expect(fullSeen).toEqual([first, second]);
  });

  it('preserves detached RowIterator and BatchIterator callbacks and early-close semantics', () => {
    const world = new World();
    const first = world.spawn({ component: Value, data: { x: 1 } }).unwrap();
    const second = world.spawn({ component: Value, data: { x: 2 } }).unwrap();
    const changed = world.query({ read: [Value], changed: [Value] }).unwrap();
    const rowIter = changed[Symbol.iterator]();
    const nextRow = rowIter.next;
    const closeRow = rowIter.return;
    expect(rowIter.next).toBe(nextRow);
    expect(rowIter.return).toBe(closeRow);
    expect(nextRow().value.entity).toBe(first);
    closeRow?.();
    expect(nextRow().done).toBe(true);
    expect(Array.from(changed, (row) => row.entity)).toEqual([first, second]);

    const batchQuery = world.query({ read: [Value] }).unwrap();
    const batchIter = batchQuery.batches().unwrap()[Symbol.iterator]();
    const nextBatch = batchIter.next;
    const closeBatch = batchIter.return;
    expect(batchIter.next).toBe(nextBatch);
    expect(batchIter.return).toBe(closeBatch);
    const step = nextBatch();
    expect(step.done).toBe(false);
    closeBatch?.();
    expect(nextBatch().done).toBe(true);
    expect(() => step.value.entities).toThrow();
  });

  it('handles array and non-array iterables in forEachAt and reports exact span unavailability', () => {
    const world = new World();
    const target = world.spawn({ component: Value, data: { x: 5 } }).unwrap();
    const other = world.spawn({ component: Other, data: { y: 1 } }).unwrap();
    const query = world.query({ read: [Value] }).unwrap();

    const empty: EntityHandle[] = [];
    let count = 0;
    query.forEachAt([], () => count++);
    query.forEachAt([other], () => count++);
    expect(count).toBe(0);
    query.forEachAt([other, target], (row) => empty.push(row.entity));
    query.forEachAt(new Set([other, target]), (row) => empty.push(row.entity));
    expect(empty).toEqual([target, target]);

    const sparse = world
      .query({ read: [Value], with: [Tag] })
      .unwrap()
      .spans();
    const optional = world
      .query({ read: [Value], optional: [Other] })
      .unwrap()
      .spans();
    const rel = world
      .query({ write: [ChildOf] })
      .unwrap()
      .spans();
    expect(sparse.ok ? '' : sparse.error.detail.reason).toBe('sparse-component');
    expect(optional.ok ? '' : optional.error.detail.reason).toBe('optional-data');
    expect(rel.ok ? '' : rel.error.detail.reason).toBe('relationship-component');
  });
});

describe('lookup, derived writer, schedule and clock invariants', () => {
  const Pose = defineComponent('AllocGuardPose', { pos: 'array<f32, 3>' });
  const Derived = defineComponent('AllocGuardDerived', { value: 'f32' });
  const Extra = defineComponent('AllocGuardExtra', { extra: 'f32' });

  it('refreshes EntityLookup columns across table growth and swap-remove', () => {
    const world = new World();
    const first = world.spawn({ component: Pose, data: { pos: [1, 2, 3] } }).unwrap();
    const lookup = createEntityLookup(world, [Pose], [[0, 'pos']]);
    expect(lookup.get(first)).toBe(true);
    const initialColumn = lookup.columns.fields[0];
    for (let i = 0; i < 128; i++) {
      world.spawn({ component: Pose, data: { pos: [i, 0, 0] } }).unwrap();
    }
    expect(lookup.get(first)).toBe(true);
    expect(lookup.columns.fields[0]).not.toBe(initialColumn);
    expect(lookup.columns.fields[0]?.view[lookup.row * 3]).toBe(1);
    const replacement = world.spawn({ component: Pose, data: { pos: [9, 8, 7] } }).unwrap();
    world.despawn(first).unwrap();
    expect(lookup.get(first)).toBe(false);
    expect(lookup.get(replacement)).toBe(true);
    expect(lookup.columns.fields[0]?.view[lookup.row * 3]).toBe(9);
  });

  it('clears touched binding counts cleanly across empty and multi-table writeRows calls', () => {
    const world = new World();
    const a = world
      .spawn(
        { component: Pose, data: { pos: [1, 0, 0] } },
        { component: Derived, data: { value: 0 } },
      )
      .unwrap();
    const b = world
      .spawn(
        { component: Pose, data: { pos: [2, 0, 0] } },
        { component: Derived, data: { value: 0 } },
        { component: Extra, data: { extra: 1 } },
      )
      .unwrap();
    const writer = getDerivedWriter(
      world.query({ read: [Pose], write: [Derived] }).unwrap(),
      Derived,
    ).unwrap();
    expect(writer.writeRows([], () => {}).unwrap()).toBe(0);
    const cursor = { bindingIndex: -1, row: -1 };
    expect(writer.locateEntity(a, cursor)).toBe(true);
    const rows = [cursor.bindingIndex, cursor.row];
    expect(writer.locateEntity(b, cursor)).toBe(true);
    rows.push(cursor.bindingIndex, cursor.row);
    expect(writer.writeRows(rows, () => {}).unwrap()).toBe(2);
    expect(writer.writeRows([rows[0] as number, rows[1] as number], () => {}).unwrap()).toBe(1);
  });

  it('rebuilds replaced queries, validates extra domain schedules, and tracks TimeScale leases', () => {
    const world = new World();
    const Domain = defineSchedule('AllocGuardDomain');
    const gated = defineSystemSet({ name: 'AllocGuardGated', runIf: () => true });
    let seen = 0;
    const producer = defineSystem({
      name: 'producer',
      commands: 'none',
      queries: [],
      fn: () => {},
    });
    const consumer = defineSystem({
      name: 'consumer',
      after: [producer],
      sets: [gated],
      queries: [{ read: [Derived] }],
      fn: (_world, [q]) => {
        q.forEach(() => {
          seen++;
        });
      },
    });
    world.spawn({ component: Derived, data: { value: 1 } }).unwrap();
    world.addSystem(Update, producer).unwrap();
    world.addSystem(Update, consumer).unwrap();
    world.update(1 / 60).unwrap();
    expect(seen).toBe(1);

    world
      .replaceSystem(
        Update,
        consumer,
        defineSystem({
          name: 'consumer',
          after: [producer],
          sets: [gated],
          queries: [{ read: [Extra] }],
          fn: (_world, [q]) => {
            q.forEach(() => {
              seen += 10;
            });
          },
        }),
      )
      .unwrap();
    world.spawn({ component: Extra, data: { extra: 2 } }).unwrap();
    world.update(1 / 60).unwrap();
    expect(seen).toBe(11);

    // Adding a custom domain schedule forces schedules.size > 2 validation path.
    const cross = defineSystem({
      name: 'cross',
      after: [FixedUpdate],
      queries: [],
      fn: () => {},
    });
    world.addSystem(Domain, cross).unwrap();
    expect(world.update(0)).toMatchObject({
      ok: false,
      error: { code: 'schedule-scope-mismatch' },
    });

    const clockWorld = new World();
    clockWorld.update(0.01).unwrap();
    expect(clockWorld.getResource(Time).scale).toBe(1);
    const slow = clockWorld.acquireTimeScale(0.5).unwrap();
    const slower = clockWorld.acquireTimeScale(0.25).unwrap();
    clockWorld.update(0.01).unwrap();
    expect(clockWorld.getResource(Time).scale).toBe(0.25);
    slower.release();
    clockWorld.update(0.01).unwrap();
    expect(clockWorld.getResource(Time).scale).toBe(0.5);
    slow.release();
    clockWorld.update(0.01).unwrap();
    expect(clockWorld.getResource(Time).scale).toBe(1);
  });
});
