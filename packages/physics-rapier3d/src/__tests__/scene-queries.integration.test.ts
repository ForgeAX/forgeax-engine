// Scene queries report ECS entities for rigid bodies, static colliders and deformables through
// one filter and one hit shape.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  Collider,
  ColliderShapeValue,
  collisionLayers,
  inspectPhysicsCapabilities,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import { GlobalTransform, registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { registerPhysicsSystems } from '../physics-sync.js';
import { createRapier3DPhysicsWorld } from '../rapier-physics-world-3d.js';
import { loadRapier3D } from '../wasm-loader.js';
import { describeDualBackend } from './support/dual-backend.js';

describeDualBackend('scene-queries', () => {
  const layers = collisionLayers(['world', 'crate', 'trigger']);

  async function setup() {
    const world = new World({ assets: new AssetRegistry() });
    world.components.register(Transform).unwrap();
    world.components.register(GlobalTransform).unwrap();
    registerPropagateTransforms(world);
    const pw = createRapier3DPhysicsWorld(await loadRapier3D());
    world.insertResource(PhysicsWorldResource, pw);
    const teardown = registerPhysicsSystems(world);
    const floor = world
      .spawn(
        { component: Transform, data: { pos: [0, -0.5, 0] } },
        {
          component: Collider,
          data: {
            shape: ColliderShapeValue.cuboid,
            halfExtents: [20, 0.5, 20],
            collisionGroups: layers.groups('world'),
          },
        },
      )
      .unwrap();
    const crate = (x: number, y: number) =>
      world
        .spawn(
          { component: Transform, data: { pos: [x, y, 0] } },
          { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
          {
            component: Collider,
            data: {
              shape: ColliderShapeValue.cuboid,
              halfExtents: [0.5, 0.5, 0.5],
              collisionGroups: layers.groups('crate'),
            },
          },
        )
        .unwrap();
    const near = crate(3, 0.5);
    const far = crate(6, 0.5);
    const sensor = world
      .spawn(
        { component: Transform, data: { pos: [1.5, 0.5, 0] } },
        {
          component: Collider,
          data: {
            shape: ColliderShapeValue.sphere,
            radius: 0.4,
            isSensor: true,
            collisionGroups: layers.groups('trigger'),
          },
        },
      )
      .unwrap();
    world.update(1 / 60);
    return {
      pw,
      ids: { floor: Number(floor), near: Number(near), far: Number(far), sensor: Number(sensor) },
      dispose: () => {
        teardown();
        pw.dispose();
      },
    };
  }

  describe('scene queries', () => {
    it('raycastAll lists every surface nearest first and honours the filter', async () => {
      const { pw, ids, dispose } = await setup();
      try {
        expect(inspectPhysicsCapabilities(pw).sceneQueries).toBe(true);
        const all = pw.raycastAll?.([0, 0.5, 0], [2, 0, 0], 20).unwrap() ?? [];
        expect(all.map((hit) => hit.entity)).toEqual([ids.near, ids.far]);
        expect(all[0]?.distance).toBeCloseTo(2.5, 4);
        expect(all[0]?.point[0]).toBeCloseTo(2.5, 4);
        expect(all[0]?.normal[0]).toBeCloseTo(-1, 4);
        expect(all[1]?.distance).toBeCloseTo(5.5, 4);

        const withSensors = pw.raycastAll?.([0, 0.5, 0], [1, 0, 0], 20, { includeSensors: true });
        expect(withSensors?.unwrap().map((hit) => hit.entity)).toEqual([
          ids.sensor,
          ids.near,
          ids.far,
        ]);
        const skipNear = pw.raycastAll?.([0, 0.5, 0], [1, 0, 0], 20, {
          excludeEntities: [ids.near],
        });
        expect(skipNear?.unwrap().map((hit) => hit.entity)).toEqual([ids.far]);
        const worldOnly = pw.raycastAll?.([0, 0.5, 0], [1, 0, 0], 20, {
          groups: layers.query(['world']),
        });
        expect(worldOnly?.unwrap()).toEqual([]);
        expect(pw.raycastAll?.([0, 0.5, 0], [1, 0, 0], 2).unwrap()).toEqual([]);
      } finally {
        dispose();
      }
    });

    it('castShape reports the first contact of a moving sphere, box and capsule', async () => {
      const { pw, ids, dispose } = await setup();
      try {
        const down = pw
          .castShape?.({ kind: 'sphere', radius: 0.25 }, { position: [0, 3, 0] }, [0, -1, 0], 10)
          .unwrap();
        expect(down?.entity).toBe(ids.floor);
        expect(down?.distance).toBeCloseTo(2.75, 3);
        expect(down?.point[1]).toBeCloseTo(0, 3);
        expect(down?.normal[1]).toBeCloseTo(1, 3);

        const box = pw
          .castShape?.(
            { kind: 'box', halfExtents: [0.25, 0.25, 0.25] },
            { position: [0, 0.5, 0] },
            [1, 0, 0],
            10,
          )
          .unwrap();
        expect(box?.entity).toBe(ids.near);
        expect(box?.distance).toBeCloseTo(2.25, 3);
        expect(box?.point[0]).toBeCloseTo(2.5, 3);
        expect(box?.normal[0]).toBeCloseTo(-1, 3);

        // A capsule lying along X (rotated 90 degrees about Z) reaches half its length further.
        const lying = pw
          .castShape?.(
            { kind: 'capsule', radius: 0.2, halfHeight: 0.5 },
            { position: [0, 0.5, 0], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2] },
            [1, 0, 0],
            10,
            { groups: layers.query(['crate']) },
          )
          .unwrap();
        expect(lying?.entity).toBe(ids.near);
        expect(lying?.distance).toBeCloseTo(1.8, 3);

        const clear = pw.castShape?.(
          { kind: 'sphere', radius: 0.25 },
          { position: [0, 3, 0] },
          [0, 1, 0],
          10,
        );
        expect(clear?.unwrap()).toBeUndefined();
      } finally {
        dispose();
      }
    });

    it('overlapShape lists each intersecting entity once', async () => {
      const { pw, ids, dispose } = await setup();
      try {
        const region = { kind: 'box', halfExtents: [2.5, 0.4, 0.4] } as const;
        expect(pw.overlapShape?.(region, { position: [4.5, 0.5, 0] }).unwrap()).toEqual(
          [ids.near, ids.far].sort((a, b) => a - b),
        );
        expect(
          pw
            .overlapShape?.(
              { kind: 'sphere', radius: 0.3 },
              { position: [1.5, 0.5, 0] },
              { includeSensors: true },
            )
            .unwrap(),
        ).toEqual([ids.sensor]);
        expect(
          pw.overlapShape?.({ kind: 'sphere', radius: 0.3 }, { position: [1.5, 0.5, 0] }).unwrap(),
        ).toEqual([]);
      } finally {
        dispose();
      }
    });

    it('closestPoint finds the nearest surface within range', async () => {
      const { pw, ids, dispose } = await setup();
      try {
        const hit = pw.closestPoint?.([3, 2, 0], 5, { groups: layers.query(['crate']) }).unwrap();
        expect(hit?.entity).toBe(ids.near);
        expect(hit?.distance).toBeCloseTo(1, 4);
        expect(hit?.point[1]).toBeCloseTo(1, 4);
        expect(hit?.inside).toBe(false);
        expect(pw.closestPoint?.([3, 0.5, 0], 5).unwrap()?.inside).toBe(true);
        expect(
          pw.closestPoint?.([3, 2, 0], 0.5, { groups: layers.query(['crate']) }).unwrap(),
        ).toBeUndefined();
      } finally {
        dispose();
      }
    });

    it('rejects malformed input with the offending field', async () => {
      const { pw, dispose } = await setup();
      try {
        const field = (result: {
          ok: boolean;
          error?: { code: string; detail: { field: string } };
        }) => (result.ok ? 'ok' : `${result.error?.code}:${result.error?.detail.field}`);
        const sphere = { kind: 'sphere', radius: 0.25 } as const;
        const at = { position: [0, 3, 0] } as const;
        expect(field(pw.raycastAll?.([0, 0, 0], [0, 0, 0], 5) as never)).toBe(
          'query-input-invalid:direction',
        );
        expect(field(pw.raycastAll?.([0, Number.NaN, 0], [0, 1, 0], 5) as never)).toBe(
          'query-input-invalid:origin',
        );
        expect(
          field(pw.castShape?.({ kind: 'sphere', radius: 0 }, at, [0, -1, 0], 5) as never),
        ).toBe('query-input-invalid:shape.radius');
        expect(field(pw.castShape?.(sphere, at, [0, -1, 0], -1) as never)).toBe(
          'query-input-invalid:maxDistance',
        );
        expect(
          field(
            pw.castShape?.(
              sphere,
              { position: [0, 3, 0], rotation: [0, 0, 0, 2] },
              [0, -1, 0],
              5,
            ) as never,
          ),
        ).toBe('query-input-invalid:pose.rotation');
        expect(field(pw.overlapShape?.(sphere, at, { groups: -1 }) as never)).toBe(
          'query-input-invalid:filter.groups',
        );
        expect(() => collisionLayers(['a', 'a'])).toThrow(RangeError);
      } finally {
        dispose();
      }
    });
  });
});
