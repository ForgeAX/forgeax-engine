import {
  createWorldContext,
  defineSystem,
  type EntityHandle,
  FixedTime,
  FixedUpdate,
  Time,
  Update,
  World,
} from '@forgeax/engine-ecs';
import { describe, expect, it, vi } from 'vitest';
import {
  ChildOf,
  GlobalTransform,
  readPresentationWorldMatrix,
  registerPropagateTransforms,
  resetTransformInterpolation,
  scenePlugin,
  Transform,
  TransformInterpolation,
} from '../index';
import {
  collectPresentationTransformSpans,
  createPresentationMatrixReader,
  type PresentationSpan,
} from '../presentation';
import { PropagateTransforms, PropagateTransformsFixed } from '../systems/propagate-transforms';

function x(world: World, entity: EntityHandle): number {
  const matrix = readPresentationWorldMatrix(world, entity);
  if (matrix === undefined || matrix[12] === undefined)
    throw new Error('expected presentation translation');
  return matrix[12];
}

it('locates interpolation membership with the live matrix row across structural changes', async () => {
  const world = new World();
  const ctx = await createWorldContext(world, [scenePlugin()]);
  try {
    const read = createPresentationMatrixReader(world);
    const entity = world.spawn({ component: Transform, data: { pos: [4, 0, 0] } }).unwrap();
    world.update(1 / 60).unwrap();
    const sibling = world.spawn({ component: Transform, data: { pos: [73, 0, 0] } }).unwrap();
    world.update(1 / 60).unwrap();
    expect(read.locate(sibling)).toBe(true);
    expect(read.values[read.offset + 12]).toBe(73);
    expect(read.offset).toBeGreaterThan(0);
    for (const tagged of [false, true, false]) {
      if (tagged)
        world.addComponent(entity, { component: TransformInterpolation, data: {} }).unwrap();
      else if (world.hasComponent(entity, TransformInterpolation))
        world.removeComponent(entity, TransformInterpolation).unwrap();
      // Keep the World between prepared frames while its archetype and pose change.
      world.set(entity, Transform, { pos: [tagged ? 8 : 6, 0, 0] }).unwrap();
      const expected = readPresentationWorldMatrix(world, entity);
      expect(read.locate(entity)).toBe(true);
      expect(read.values.slice(read.offset, read.offset + 16)).toEqual(expected);
    }
    world.despawn(entity).unwrap();
    world.spawn({ component: Transform, data: {} }).unwrap();
    expect(read.locate(entity)).toBe(false);
  } finally {
    await ctx.fiber.dispose();
  }
});

describe('fixed-step transform presentation', () => {
  it('samples every display frame while retaining the exact simulation pose', async () => {
    const world = new World();
    const ctx = await createWorldContext(world, [scenePlugin()]);
    const root = world
      .spawn({ component: Transform, data: {} }, { component: TransformInterpolation, data: {} })
      .unwrap();
    const child = world
      .spawn(
        { component: Transform, data: { pos: [1, 0, 0] } },
        { component: ChildOf, data: { parent: root } },
      )
      .unwrap();
    const systemToken1 = defineSystem({
      name: 'physics-like-writeback',
      after: [PropagateTransformsFixed],
      queries: [],
      fn: () => {
        world
          .set(root, Transform, { pos: [world.getResource(FixedTime).tick / 10, 0, 0] })
          .unwrap();
      },
    });
    world.addSystem(FixedUpdate, systemToken1).unwrap();
    try {
      world.update(2 / 60).unwrap();
      let previous = x(world, root);
      for (let frame = 0; frame < 120; frame += 1) {
        world.update(1 / 120).unwrap();
        const rowReads = vi.spyOn(world, 'get');
        const rootPose = x(world, root);
        expect(rootPose - previous, `display frame ${frame}`).toBeCloseTo(0.05, 5);
        expect(x(world, child)).toBeCloseTo(rootPose + 1, 5);
        expect(rowReads).not.toHaveBeenCalled();
        rowReads.mockRestore();
        expect(world.get(root, Transform).unwrap().pos[0]).toBeCloseTo(
          world.getResource(FixedTime).tick / 10,
          5,
        );
        expect(world.get(root, GlobalTransform).unwrap().world[12]).toBeCloseTo(
          world.get(root, Transform).unwrap().pos[0] ?? Number.NaN,
          5,
        );
        previous = rootPose;
      }
    } finally {
      await ctx.fiber.dispose();
    }
  });
});

it('captures the final two catch-up ticks and retires presentation changes on stop', async () => {
  const world = new World();
  const ctx = await createWorldContext(world, [scenePlugin()]);
  const entity = world
    .spawn({ component: Transform, data: {} }, { component: TransformInterpolation, data: {} })
    .unwrap();
  let moving = true;
  const systemToken2 = defineSystem({
    name: 'move',
    queries: [],
    fn: () => {
      if (moving)
        world
          .set(entity, Transform, {
            pos: [(world.get(entity, Transform).unwrap().pos[0] ?? 0) + 1, 0, 0],
          })
          .unwrap();
    },
  });
  world.addSystem(FixedUpdate, systemToken2).unwrap();
  try {
    world.update(3 / 60).unwrap();
    expect(x(world, entity)).toBeCloseTo(2);
    world.update(1 / 120).unwrap();
    expect(x(world, entity)).toBeCloseTo(2.5);
    const changed = world.query({ read: [GlobalTransform], changed: [GlobalTransform] }).unwrap();
    Array.from(changed);
    moving = false;
    world.update(1 / 120).unwrap();
    expect(x(world, entity)).toBeCloseTo(3);
    expect(Array.from(changed, (row) => row.entity)).toContain(entity);
    world.update(1 / 120).unwrap();
    expect(x(world, entity)).toBeCloseTo(3);
    expect(Array.from(changed)).toHaveLength(0);
  } finally {
    await ctx.fiber.dispose();
  }
});

it('keeps required static interpolation tags without row snapshots or stale teleport poses', async () => {
  const world = new World();
  const ctx = await createWorldContext(world, [scenePlugin()]);
  const root = world
    .spawn({ component: Transform, data: {} }, { component: TransformInterpolation, data: {} })
    .unwrap();
  const child = world
    .spawn(
      { component: Transform, data: { pos: [2, 0, 0] } },
      { component: TransformInterpolation, data: {} },
      { component: ChildOf, data: { parent: root } },
    )
    .unwrap();
  try {
    world.update(2 / 60).unwrap();
    const reads = vi.spyOn(world, 'get');
    try {
      world.update(1 / 60).unwrap();
      expect(reads.mock.calls.filter(([, component]) => component === Transform)).toHaveLength(0);
    } finally {
      reads.mockRestore();
    }
    expect(world.hasComponent(root, TransformInterpolation)).toBe(true);
    expect(world.hasComponent(child, TransformInterpolation)).toBe(true);
    world.set(root, Transform, { pos: [8, 0, 0] }).unwrap();
    world.update(1 / 120).unwrap();
    expect(x(world, root)).toBeCloseTo(8);
    expect(x(world, child)).toBeCloseTo(10);
    world.removeComponent(root, TransformInterpolation).unwrap();
    world.update(1 / 60).unwrap();
    expect(x(world, root)).toBeCloseTo(8);
    expect(x(world, child)).toBeCloseTo(10);
  } finally {
    await ctx.fiber.dispose();
  }
});

it('keeps variable-rate child animation on the interpolated parent', async () => {
  const world = new World();
  const ctx = await createWorldContext(world, [scenePlugin()]);
  const root = world
    .spawn({ component: Transform, data: {} }, { component: TransformInterpolation, data: {} })
    .unwrap();
  const child = world
    .spawn(
      { component: Transform, data: {} },
      { component: TransformInterpolation, data: {} },
      { component: ChildOf, data: { parent: root } },
    )
    .unwrap();
  const systemToken3 = defineSystem({
    name: 'move',
    queries: [],
    fn: () =>
      world.set(root, Transform, { pos: [world.getResource(FixedTime).tick, 0, 0] }).unwrap(),
  });
  world.addSystem(FixedUpdate, systemToken3).unwrap();
  const systemToken4 = defineSystem({
    name: 'animate',
    after: [FixedUpdate],
    before: [PropagateTransforms],
    queries: [],
    fn: () =>
      world.set(child, Transform, { pos: [world.getResource(Time).elapsed, 0, 0] }).unwrap(),
  });
  world.addSystem(Update, systemToken4).unwrap();
  try {
    world.update(2 / 60).unwrap();
    for (const dt of [1 / 240, 1 / 120, 3 / 60, 1 / 30, 1 / 60]) {
      world.update(dt).unwrap();
      expect(x(world, child)).toBeCloseTo(x(world, root) + world.getResource(Time).elapsed, 5);
    }
  } finally {
    await ctx.fiber.dispose();
  }
});

it('snaps teleports, reparenting and capped catch-up instead of blending unrelated poses', async () => {
  const world = new World();
  const ctx = await createWorldContext(world, [scenePlugin()]);
  const root = world
    .spawn({ component: Transform, data: {} }, { component: TransformInterpolation, data: {} })
    .unwrap();
  const parent = world.spawn({ component: Transform, data: { pos: [10, 0, 0] } }).unwrap();
  const systemToken5 = defineSystem({
    name: 'move',
    queries: [],
    fn: () =>
      world
        .set(root, Transform, {
          pos: [(world.get(root, Transform).unwrap().pos[0] ?? 0) + 1, 0, 0],
        })
        .unwrap(),
  });
  world.addSystem(FixedUpdate, systemToken5).unwrap();
  try {
    world.update(2 / 60).unwrap();
    world.set(root, Transform, { pos: [30, 0, 0] }).unwrap();
    world.update(0).unwrap();
    expect(x(world, root)).toBeCloseTo(30);
    world.addComponent(root, { component: ChildOf, data: { parent } }).unwrap();
    world.update(0).unwrap();
    expect(x(world, root)).toBeCloseTo(40);
    world.update(0.1).unwrap();
    expect(world.getResource(FixedTime).droppedUpdates).toBe(1);
    expect(x(world, root)).toBeCloseTo(44);
    world.set(root, Transform, { pos: [80, 0, 0] }).unwrap();
    resetTransformInterpolation(world, root);
    expect(x(world, root)).toBeCloseTo(90);
    world.update(0).unwrap();
    expect(x(world, root)).toBeCloseTo(90);
  } finally {
    await ctx.fiber.dispose();
  }
});

it('shares one sampler lease and releases it with the propagation owner', () => {
  const world = new World();
  const entity = world
    .spawn({ component: Transform, data: {} }, { component: TransformInterpolation, data: {} })
    .unwrap();
  const first = registerPropagateTransforms(world),
    second = registerPropagateTransforms(world);
  const systems = () =>
    world.inspect().systems.filter((system) => system.name.startsWith('captureTransform'));
  expect(systems()).toHaveLength(2);
  first();
  expect(systems()).toHaveLength(2);
  world.update(1 / 60).unwrap();
  second();
  expect(systems()).toHaveLength(0);
  expect(x(world, entity)).toBe(0);
});

it('addresses changed presentation matrices in query order across unavailable poses', async () => {
  const world = new World();
  const ctx = await createWorldContext(world, [scenePlugin()]);
  try {
    const mesh = world.spawn({ component: Transform, data: { pos: [3, 0, 0] } }).unwrap();
    const unavailable = world
      .spawn(
        { component: GlobalTransform, data: {} },
        { component: TransformInterpolation, data: {} },
      )
      .unwrap();
    const joint = world
      .spawn(
        { component: Transform, data: { pos: [5, 0, 0] } },
        { component: TransformInterpolation, data: {} },
      )
      .unwrap();
    const query = world.query({ read: [GlobalTransform] }).unwrap();
    const spans: PresentationSpan[] = [];
    const addresses = new Map<number, number | undefined>();
    collectPresentationTransformSpans(world, query, spans, (entities, first) => {
      for (let i = 0; i < entities.length; i++)
        addresses.set(entities[i] as number, first === undefined ? undefined : first + i);
    });
    expect([...addresses.keys()]).toEqual(Array.from(query, (row) => row.entity));
    expect(addresses.has(unavailable)).toBe(true);
    expect(addresses.get(unavailable)).toBeUndefined();
    const published = spans.flatMap((span) => Array.from(span.entities));
    expect(published).toHaveLength(2);
    for (const entity of [mesh, joint])
      expect(published[addresses.get(entity) as number]).toBe(entity);
  } finally {
    await ctx.fiber.dispose();
  }
});

it('handles pre-tick plus fixed-tick overlap and resets stopped entities outside frameArena', async () => {
  const world = new World();
  const ctx = await createWorldContext(world, [scenePlugin()]);
  const entity = world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0] } },
      { component: TransformInterpolation, data: {} },
    )
    .unwrap();
  let fixedPos = 0;
  let active = true;
  world
    .addSystem(
      FixedUpdate,
      defineSystem({
        name: 'overlap-fixed-move',
        queries: [],
        fn: () => {
          if (!active) return;
          fixedPos += 2;
          world.set(entity, Transform, { pos: [fixedPos, 0, 0] }).unwrap();
        },
      }),
    )
    .unwrap();
  try {
    world.update(2 / 60).unwrap();
    // Pre-tick author discontinuity followed by a fixed-tick write on the same entity.
    world.set(entity, Transform, { pos: [10, 0, 0] }).unwrap();
    world.update(1 / 60).unwrap();
    // One step behind simulation: pre-tick captured 10, fixed tick wrote 6, overstep is 0.
    expect(x(world, entity)).toBeCloseTo(10, 5);
    world.update(1 / 120).unwrap();
    const mid = x(world, entity);
    expect(mid).toBeCloseTo(8, 5);
    // Stop moving; presentation must settle back to the simulation world pose.
    active = false;
    world.update(1 / 60).unwrap();
    expect(x(world, entity)).toBeCloseTo(6, 5);
    expect(world.get(entity, GlobalTransform).unwrap().presentation[12]).toBeCloseTo(6, 5);
    // Direct publishPresentationTransforms call outside frameArena also succeeds.
    const { publishPresentationTransforms } = await import('../presentation');
    publishPresentationTransforms(world);
    expect(x(world, entity)).toBeCloseTo(6, 5);
  } finally {
    await ctx.fiber.dispose();
  }
});

it('normalizes equal non-unit and slightly-off-unit rotations during interpolation', async () => {
  const world = new World();
  const ctx = await createWorldContext(world, [scenePlugin()]);
  const entity = world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0], quat: [0, 2, 0, 0] } },
      { component: TransformInterpolation, data: {} },
    )
    .unwrap();
  const nearUnit = world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0], quat: [0, 1.0000004, 0, 0] } },
      { component: TransformInterpolation, data: {} },
    )
    .unwrap();
  let step = 0;
  world
    .addSystem(
      FixedUpdate,
      defineSystem({
        name: 'non-unit-rot-move',
        queries: [],
        fn: () => {
          step += 1;
          world.set(entity, Transform, { pos: [step, 0, 0] }).unwrap();
          world.set(nearUnit, Transform, { pos: [step, 0, 0] }).unwrap();
        },
      }),
    )
    .unwrap();
  try {
    world.update(2 / 60).unwrap();
    world.update(1 / 120).unwrap();
    const matrix = readPresentationWorldMatrix(world, entity);
    expect(matrix).toBeDefined();
    // Normalized [0, 2, 0, 0] is a 180-degree Y rotation: diag(-1, 1, -1).
    expect(matrix?.[0]).toBeCloseTo(-1, 5);
    expect(matrix?.[5]).toBeCloseTo(1, 5);
    expect(matrix?.[10]).toBeCloseTo(-1, 5);
    const nearMatrix = readPresentationWorldMatrix(world, nearUnit);
    expect(nearMatrix).toBeDefined();
    // Equal slightly-off-unit quaternions still go through quat.slerp/nlerp normalization.
    expect(nearMatrix?.[0]).toBe(-1);
    expect(nearMatrix?.[10]).toBe(-1);
  } finally {
    await ctx.fiber.dispose();
  }
});
