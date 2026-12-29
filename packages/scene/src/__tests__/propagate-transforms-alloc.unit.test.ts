import { Disabled, type EntityHandle, World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { type Mat4, mat4 } from '@forgeax/engine-math';
import { describe, expect, it, vi } from 'vitest';

const worldInternal: unique symbol = Symbol.for(
  'forgeax.ecs.worldInternal',
) as unknown as typeof worldInternal;
interface EpochInjection {
  readonly [worldInternal]: { nextMutationEpoch(): number };
}

import {
  ChildOf,
  GlobalTransform,
  propagateTransforms,
  setTransformLookAt,
  Transform,
} from '../index';
import {
  beginTransformPropagationTrace,
  endTransformPropagationTrace,
} from '../systems/propagate-transforms';

function spawnNode(
  world: World,
  pos: readonly [number, number, number],
  quat: readonly [number, number, number, number],
  scale: readonly [number, number, number],
  parent?: EntityHandle,
): EntityHandle {
  const transform = {
    component: Transform,
    data: { pos: [...pos], quat: [...quat], scale: [...scale] },
  };
  if (parent === undefined) return world.spawn(transform).unwrap();
  return world.spawn(transform, { component: ChildOf, data: { parent } }).unwrap();
}

function expectedWorld(world: World, entity: EntityHandle, depth = 0): Mat4 {
  const local = world.get(entity, Transform).unwrap();
  const localMat = mat4.create();
  mat4.compose(localMat, local.pos, local.quat, local.scale);
  const edge = world.get(entity, ChildOf);
  if (!edge.ok || depth > 256) return localMat;
  const parentMat = expectedWorld(world, edge.value.parent as EntityHandle, depth + 1);
  const out = mat4.create();
  mat4.multiply(out, parentMat, localMat);
  return out;
}

function assertMatchesOracle(world: World, entities: readonly EntityHandle[]): void {
  for (const entity of entities) {
    const actual = world.get(entity, GlobalTransform).unwrap().world;
    const expected = expectedWorld(world, entity);
    for (let index = 0; index < 16; index += 1) {
      expect(actual[index], `entity ${entity} [${index}]`).toBeCloseTo(
        expected[index] as number,
        5,
      );
    }
  }
}

describe('propagateTransforms gating, reuse, and identity-rotation paths', () => {
  it('handles zero-edit frames and immediately catches subsequent Transform, ChildOf, and GlobalTransform edits', () => {
    const world = new World();
    const flat = spawnNode(world, [1, 2, 3], [0, 0, 0, 1], [2, 3, 4]);
    const root = spawnNode(world, [4, 5, 6], [0, 0, 0, -1], [1, 1, 1]);
    const child = spawnNode(world, [7, 8, 9], [0, 0, 0, 1], [1, 2, 1], root);
    const leaf = spawnNode(world, [1, -1, 2], [0, 0.6, 0, 0.8], [-1, 1.5, 2], child);
    const live = [flat, root, child, leaf];

    propagateTransforms(world).unwrap();
    assertMatchesOracle(world, live);

    // Zero-edit frame performs no hierarchy evaluations or lookups.
    beginTransformPropagationTrace();
    propagateTransforms(world).unwrap();
    const quietTrace = endTransformPropagationTrace();
    expect(quietTrace.hierarchyRowsEvaluated).toBe(0);
    expect(quietTrace.hierarchyEntityLookups).toBe(0);

    // Spawn a new flat node (added GlobalTransform only, no Transform write after spawn).
    const addedFlat = spawnNode(world, [10, 20, 30], [0, 0, 0, -1], [2, 1, 3]);
    live.push(addedFlat);
    propagateTransforms(world).unwrap();
    assertMatchesOracle(world, live);

    // External GlobalTransform overwrite on both a flat row and a hierarchy row.
    const bad = new Float32Array(16).fill(99);
    world.set(flat, GlobalTransform, { world: bad }).unwrap();
    world.set(child, GlobalTransform, { world: bad }).unwrap();
    propagateTransforms(world).unwrap();
    assertMatchesOracle(world, live);

    // Local ChildOf reparent without editing Transform.
    world.set(leaf, ChildOf, { parent: root }).unwrap();
    propagateTransforms(world).unwrap();
    assertMatchesOracle(world, live);

    // Move only a hierarchy root (no flat spans should be missed on a later flat move).
    world.set(root, Transform, { pos: [9, 8, 7] }).unwrap();
    propagateTransforms(world).unwrap();
    assertMatchesOracle(world, live);

    world
      .set(flat, Transform, { pos: [-3, -2, -1], quat: [0, 0, 0, -1], scale: [1, 1, 1] })
      .unwrap();
    propagateTransforms(world).unwrap();
    assertMatchesOracle(world, live);
  });

  it('matches the matrix oracle across alternating dense, sparse, identity-quat, and rotated runs', () => {
    const world = new World();
    const entities: EntityHandle[] = [];
    for (let r = 0; r < 6; r += 1) {
      const root = spawnNode(
        world,
        [r, 1, 0],
        r % 2 === 0 ? [0, 0, 0, 1] : [0, 0.258819, 0, 0.9659258],
        r % 3 === 0 ? [1, 1, 1] : [1.5, 0.5, 2],
      );
      entities.push(root);
      for (let c = 0; c < 4; c += 1) {
        const mid = spawnNode(
          world,
          [c, 0.5, -0.25],
          c % 2 === 0 ? [0, 0, 0, -1] : [0.1, 0.2, 0.3, Math.sqrt(1 - 0.14)],
          c === 0 ? [1, 1, 1] : [0.75, 1.25, -1],
          root,
        );
        entities.push(mid);
        const leaf = spawnNode(world, [0.25, c, r * 0.1], [0, 0, 0, 1], [1, 1, 1], mid);
        entities.push(leaf);
      }
    }
    propagateTransforms(world).unwrap();
    assertMatchesOracle(world, entities);

    const pos = new Float32Array(3);
    const quat = new Float32Array(4);
    for (let frame = 0; frame < 10; frame += 1) {
      const count = frame % 2 === 0 ? entities.length : 4;
      for (let i = 0; i < count; i += 1) {
        const entity = entities[(frame * 5 + i) % entities.length] as EntityHandle;
        pos[0] = (frame + i) * 0.125;
        pos[1] = (i % 5) - 2;
        pos[2] = frame * -0.2;
        world.setArrayRange(entity, Transform, 'pos', 0, pos).unwrap();
        if (i % 3 === 0) {
          const angle = (frame + i) * 0.08;
          quat[0] = 0;
          quat[1] = Math.sin(angle);
          quat[2] = 0;
          quat[3] = Math.cos(angle);
          world.setArrayRange(entity, Transform, 'quat', 0, quat).unwrap();
        } else if (i % 3 === 1) {
          quat[0] = 0;
          quat[1] = 0;
          quat[2] = 0;
          quat[3] = i % 2 === 0 ? 1 : -1;
          world.setArrayRange(entity, Transform, 'quat', 0, quat).unwrap();
        }
      }
      propagateTransforms(world).unwrap();
      assertMatchesOracle(world, entities);
    }
  });

  it('preserves detach, despawn, slot reuse, and disabled re-enable semantics', () => {
    const world = new World();
    const root = spawnNode(world, [1, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
    const child = spawnNode(world, [2, 3, 0], [0, 0, 0, 1], [2, 1, 1], root);
    const grand = spawnNode(world, [4, 0, 5], [0, 0, 0, -1], [1, 1, 1], child);
    propagateTransforms(world).unwrap();
    assertMatchesOracle(world, [root, child, grand]);

    // Disable and re-enable child while root moves.
    world.addComponent(child, { component: Disabled, data: {} }).unwrap();
    world.set(root, Transform, { pos: [10, 0, 0] }).unwrap();
    propagateTransforms(world).unwrap();
    world.removeComponent(child, Disabled).unwrap();
    propagateTransforms(world).unwrap();
    assertMatchesOracle(world, [root, child, grand]);

    // Detach child -> becomes root; grand stays under child.
    world.removeComponent(child, ChildOf).unwrap();
    propagateTransforms(world).unwrap();
    assertMatchesOracle(world, [root, child, grand]);

    // Despawn grand and respawn a new entity (slot reuse path).
    world.despawn(grand).unwrap();
    const replacement = spawnNode(world, [-1, 2, -3], [0, 0, 0, 1], [3, 3, 3], child);
    propagateTransforms(world).unwrap();
    assertMatchesOracle(world, [root, child, replacement]);
  });

  it('reports missing GlobalTransform pair errors cleanly and recovers after fixing', () => {
    const world = new World();
    const okEntity = spawnNode(world, [1, 2, 3], [0, 0, 0, 1], [1, 1, 1]);
    world.removeComponent(okEntity, GlobalTransform).unwrap();
    const failed = propagateTransforms(world);
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.code).toBe('hierarchy-broken');
      expect(failed.error.detail?.entity).toBe(okEntity);
    }

    world
      .addComponent(okEntity, {
        component: GlobalTransform,
        data: { world: new Float32Array(16) },
      })
      .unwrap();
    propagateTransforms(world).unwrap();
    assertMatchesOracle(world, [okEntity]);
  });

  it('updates non-3-length eye inputs in setTransformLookAt without breaking no-op detection', () => {
    const world = new World();
    const camera = spawnNode(world, [0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
    const eye4 = new Float32Array([3, 4, 5, 1]);
    const target: [number, number, number] = [0, 0, 0];

    expect(setTransformLookAt(world, camera, eye4, target).unwrap()).toBe(true);
    const pos1 = Array.from(world.get(camera, Transform).unwrap().pos);
    expect(pos1).toEqual([3, 4, 5]);
    expect(setTransformLookAt(world, camera, eye4, target).unwrap()).toBe(false);

    eye4[0] = -2;
    eye4[1] = 1;
    eye4[2] = 6;
    expect(setTransformLookAt(world, camera, eye4, target).unwrap()).toBe(true);
    const pos2 = Array.from(world.get(camera, Transform).unwrap().pos);
    expect(pos2).toEqual([-2, 1, 6]);
    expect(setTransformLookAt(world, camera, eye4, target).unwrap()).toBe(false);
  });

  it('isolates re-entrant propagateTransforms calls across Worlds inside readRemoved and query.forEach callbacks', () => {
    const worldA = new World();
    const rootA = spawnNode(worldA, [1, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
    const childA = spawnNode(worldA, [2, 0, 0], [0, 0, 0, 1], [1, 1, 1], rootA);
    const leafA = spawnNode(worldA, [3, 0, 0], [0, 0, 0, 1], [1, 1, 1], childA);
    propagateTransforms(worldA).unwrap();

    // Case 1: World B fails with hierarchy-broken while World A is inside readRemoved(Disabled).
    const brokenB = new World();
    const brokenEntity = spawnNode(brokenB, [5, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
    brokenB.removeComponent(brokenEntity, GlobalTransform).unwrap();

    worldA.addComponent(childA, { component: Disabled, data: {} }).unwrap();
    worldA.set(rootA, Transform, { pos: [10, 0, 0] }).unwrap();
    propagateTransforms(worldA).unwrap();
    worldA.removeComponent(childA, Disabled).unwrap();

    const readA = worldA[worldRead];
    const origReadRemoved = readA.readRemoved.bind(readA);
    let enteredDisabled = false;
    const readSpy = vi
      .spyOn(readA, 'readRemoved')
      .mockImplementation((component, cursor, visit) => {
        return origReadRemoved(component, cursor, (entity) => {
          if (component === Disabled && !enteredDisabled) {
            enteredDisabled = true;
            const resB = propagateTransforms(brokenB);
            expect(resB.ok).toBe(false);
            if (!resB.ok) expect(resB.error.code).toBe('hierarchy-broken');
          }
          visit(entity);
        });
      });
    try {
      expect(propagateTransforms(worldA).ok).toBe(true);
    } finally {
      readSpy.mockRestore();
    }
    expect(enteredDisabled).toBe(true);
    assertMatchesOracle(worldA, [rootA, childA, leafA]);

    // Case 2: World C fails with epoch exhaustion inside World A's readRemoved(ChildOf),
    // and World D runs a healthy dense update inside World A's dense flagAllRoots (allRoots.forEach).
    const orphanA = spawnNode(worldA, [4, 0, 0], [0, 0, 0, 1], [1, 1, 1], rootA);
    propagateTransforms(worldA).unwrap();
    worldA.removeComponent(orphanA, ChildOf).unwrap();

    const worldC = new World();
    const rootC = spawnNode(worldC, [7, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
    const childC = spawnNode(worldC, [1, 0, 0], [0, 0, 0, 1], [1, 1, 1], rootC);
    propagateTransforms(worldC).unwrap();
    worldC.set(rootC, Transform, { pos: [9, 0, 0] }).unwrap();
    worldC.set(childC, Transform, { pos: [2, 0, 0] }).unwrap();

    let enteredChildOf = false;
    const childOfSpy = vi
      .spyOn(readA, 'readRemoved')
      .mockImplementation((component, cursor, visit) => {
        return origReadRemoved(component, cursor, (entity) => {
          if (component === ChildOf && !enteredChildOf) {
            enteredChildOf = true;
            const epochSpy = vi
              .spyOn((worldC as unknown as EpochInjection)[worldInternal], 'nextMutationEpoch')
              .mockImplementation(() => {
                throw new Error('epoch exhausted in worldC');
              });
            try {
              expect(propagateTransforms(worldC).ok).toBe(false);
            } finally {
              epochSpy.mockRestore();
            }
          }
          visit(entity);
        });
      });
    try {
      expect(propagateTransforms(worldA).ok).toBe(true);
    } finally {
      childOfSpy.mockRestore();
    }
    expect(enteredChildOf).toBe(true);
    assertMatchesOracle(worldA, [rootA, childA, leafA, orphanA]);

    // Case 3: Re-entrant call inside missingGlobalQuery.forEach on a fresh World E.
    const worldE = new World();
    let enteredMissing = false;
    const origQueryE = worldE.query.bind(worldE);
    const querySpyE = vi.spyOn(worldE, 'query').mockImplementation((desc) => {
      const result = origQueryE(desc);
      if (
        result.ok &&
        desc.with?.includes(Transform) &&
        desc.without?.includes(GlobalTransform) &&
        !enteredMissing
      ) {
        const origForEach = result.value.forEach.bind(result.value);
        vi.spyOn(result.value, 'forEach').mockImplementation((visit) => {
          if (!enteredMissing) {
            enteredMissing = true;
            const resB = propagateTransforms(brokenB);
            expect(resB.ok).toBe(false);
          }
          origForEach(visit);
        });
      }
      return result;
    });
    const nodeE = spawnNode(worldE, [2, 3, 4], [0, 0, 0, 1], [1, 1, 1]);
    try {
      expect(propagateTransforms(worldE).ok).toBe(true);
    } finally {
      querySpyE.mockRestore();
    }
    expect(enteredMissing).toBe(true);
    assertMatchesOracle(worldE, [nodeE]);
    expect(worldC.execution.health).toBe('healthy');
    // Pre-existing ECS behavior: SpanIterator commits lastObservedEpoch before flagAllRoots
    // reserves an epoch, so re-assert worldC recovers cleanly without cross-World residue.
    worldC.set(rootC, Transform, { pos: [9, 0, 0] }).unwrap();
    worldC.set(childC, Transform, { pos: [2, 0, 0] }).unwrap();
    expect(propagateTransforms(worldC).ok).toBe(true);
    assertMatchesOracle(worldC, [rootC, childC]);

    // Case 4: Re-entrant call inside dense flagAllRoots (allRoots.forEach) on a fresh World F
    // with World G failing epoch exhaustion inside flagAllRoots.
    const worldF = new World();
    let enteredAllRoots = false;
    const origQueryF = worldF.query.bind(worldF);
    const querySpyF = vi.spyOn(worldF, 'query').mockImplementation((desc) => {
      const result = origQueryF(desc);
      if (
        result.ok &&
        desc.with !== undefined &&
        desc.without !== undefined &&
        !('changed' in desc) &&
        !desc.with.includes(Transform) &&
        !desc.with.includes(GlobalTransform)
      ) {
        const origForEach = result.value.forEach.bind(result.value);
        vi.spyOn(result.value, 'forEach').mockImplementation((visit) => {
          origForEach((row) => {
            if (!enteredAllRoots) {
              enteredAllRoots = true;
              const worldG = new World();
              const rootG = spawnNode(worldG, [1, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
              const childG = spawnNode(worldG, [2, 0, 0], [0, 0, 0, 1], [1, 1, 1], rootG);
              propagateTransforms(worldG).unwrap();
              worldG.set(rootG, Transform, { pos: [3, 0, 0] }).unwrap();
              worldG.set(childG, Transform, { pos: [4, 0, 0] }).unwrap();
              const gEpochSpy = vi
                .spyOn((worldG as unknown as EpochInjection)[worldInternal], 'nextMutationEpoch')
                .mockImplementation(() => {
                  throw new Error('epoch exhausted in worldG');
                });
              try {
                expect(propagateTransforms(worldG).ok).toBe(false);
              } finally {
                gEpochSpy.mockRestore();
              }
            }
            visit(row);
          });
        });
      }
      return result;
    });
    const rootF = spawnNode(worldF, [1, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
    const childF = spawnNode(worldF, [2, 0, 0], [0, 0, 0, 1], [1, 1, 1], rootF);
    propagateTransforms(worldF).unwrap();
    worldF.set(rootF, Transform, { pos: [8, 0, 0] }).unwrap();
    worldF.set(childF, Transform, { pos: [5, 0, 0] }).unwrap();
    try {
      expect(propagateTransforms(worldF).ok).toBe(true);
    } finally {
      querySpyF.mockRestore();
    }
    expect(enteredAllRoots).toBe(true);
    assertMatchesOracle(worldF, [rootF, childF]);
  });
});
