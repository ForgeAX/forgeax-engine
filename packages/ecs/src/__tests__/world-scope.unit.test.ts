import { describe, expect, it } from 'vitest';

import {
  createWorldScope,
  defineComponent,
  defineResource,
  defineSystem,
  Time,
  Update,
  World,
} from '../index';

const Marker = defineComponent('WorldScopeMarker', { value: 'u32' });
const marker = (value: number) => ({ component: Marker, data: { value } });

describe('WorldScope', () => {
  it('releases systems, resources and deferred work newest first, then entities', () => {
    const world = new World();
    const scope = createWorldScope(world);
    const Score = defineResource<{ value: number }>('WorldScopeScore');
    const order: string[] = [];
    let ran = 0;
    const system = defineSystem({ name: 'world-scope/count', queries: [], fn: () => void ran++ });

    const entity = scope.spawn(marker(1)).unwrap();
    scope.defer(() => order.push('first')).unwrap();
    scope.insertResource(Score, { value: 3 }).unwrap();
    scope.addSystem(Update, system).unwrap();
    scope
      .defer(() => {
        // Later registrations still see what was registered before them.
        order.push(`second:${world.hasSystem(Update, system)}:${world.hasResource(Score)}`);
        order.push(`entity:${world.hasComponent(entity, Marker)}`);
      })
      .unwrap();
    world.update(1 / 60).unwrap();
    expect(ran).toBe(1);

    expect(scope.close().ok).toBe(true);

    expect(order).toEqual(['second:true:true', 'entity:true', 'first']);
    expect(scope.active).toBe(false);
    expect(world.hasSystem(Update, system)).toBe(false);
    expect(world.hasResource(Score)).toBe(false);
    expect(world.inspect().entityCount).toBe(0);
    world.update(1 / 60).unwrap();
    expect(ran).toBe(1);
    expect(scope.close().ok).toBe(true);
  });

  it('leaves entities and systems that the scope does not own', () => {
    const world = new World();
    const outside = world.spawn(marker(1)).unwrap();
    const scope = createWorldScope(world);
    scope.spawn(marker(2)).unwrap();
    const adopted = world.spawn(marker(3)).unwrap();
    scope.adopt(adopted).unwrap();

    scope.close().unwrap();

    expect(world.hasComponent(outside, Marker)).toBe(true);
    expect(world.hasComponent(adopted, Marker)).toBe(false);
    expect(world.inspect().entityCount).toBe(1);
  });

  it('skips what gameplay already removed, including a reused entity index', () => {
    const world = new World();
    const scope = createWorldScope(world);
    const system = defineSystem({ name: 'world-scope/removed', queries: [], fn() {} });
    scope.addSystem(Update, system).unwrap();
    world.removeSystem(Update, system).unwrap();
    const collected = scope.spawn(marker(1)).unwrap();
    world.despawn(collected).unwrap();
    // The freed index is reused by an entity of another owner.
    const unrelated = world.spawn(marker(9)).unwrap();

    expect(scope.close().ok).toBe(true);

    expect(world.get(unrelated, Marker).unwrap().value).toBe(9);
  });

  it('accepts nothing after close and despawns a late adoption', () => {
    const world = new World();
    const scope = createWorldScope(world);
    scope.close().unwrap();
    const Score = defineResource<number>('WorldScopeLateScore');
    const system = defineSystem({ name: 'world-scope/late', queries: [], fn() {} });
    let released = false;

    const spawned = scope.spawn(marker(1));
    // An asynchronous load that resolves after its phase ended hands over its result.
    const late = world.spawn(marker(2)).unwrap();
    const adopted = scope.adopt(late);

    expect(spawned.ok ? undefined : spawned.error.code).toBe('world-scope-closed');
    expect(adopted.ok ? undefined : adopted.error.code).toBe('world-scope-closed');
    expect(scope.addSystem(Update, system).ok).toBe(false);
    expect(scope.insertResource(Score, 1).ok).toBe(false);
    expect(
      scope.defer(() => {
        released = true;
      }).ok,
    ).toBe(false);
    expect(world.inspect().entityCount).toBe(0);
    expect(world.hasSystem(Update, system)).toBe(false);
    expect(world.hasResource(Score)).toBe(false);
    expect(released).toBe(false);
  });

  it('attempts every release and reports the failures together', () => {
    const world = new World();
    const scope = createWorldScope(world);
    const entity = scope.spawn(marker(1)).unwrap();
    const failure = new Error('listener already gone');
    let later = false;
    scope
      .defer(() => {
        later = true;
      })
      .unwrap();
    scope
      .defer(() => {
        throw failure;
      })
      .unwrap();

    const closed = scope.close();

    expect(closed.ok).toBe(false);
    if (closed.ok) return;
    expect(closed.error.code).toBe('world-scope-close-failed');
    expect(closed.error.detail.failures).toEqual([failure]);
    expect(later).toBe(true);
    expect(world.hasComponent(entity, Marker)).toBe(false);
  });

  it('owns a pause as a time scale lease', () => {
    const world = new World();
    const paused = createWorldScope(world);
    const lease = world.acquireTimeScale(0).unwrap();
    paused.defer(() => lease.release()).unwrap();
    world.update(1 / 60).unwrap();
    expect(world.getResource(Time).delta).toBe(0);

    paused.close().unwrap();
    world.update(1 / 60).unwrap();

    expect(world.getResource(Time).delta).toBeCloseTo(1 / 60);
  });

  it('does not retain handles of entities gameplay despawned during a long run', () => {
    const world = new World();
    const scope = createWorldScope(world);
    const kept = scope.spawn(marker(0)).unwrap();
    const live = new Set<number>();
    // Pickups spawn and are collected for the whole run; close must only visit the
    // few that are still alive, whatever the run length.
    for (let index = 0; index < 20_000; index++) {
      world.despawn(scope.spawn(marker(index)).unwrap()).unwrap();
    }
    const originalDespawn = world.despawn.bind(world);
    world.despawn = (entity) => {
      live.add(entity as number);
      return originalDespawn(entity);
    };

    scope.close().unwrap();

    expect(live.has(kept as number)).toBe(true);
    expect(live.size).toBeLessThanOrEqual(128);
    expect(world.inspect().entityCount).toBe(0);
  });
});
