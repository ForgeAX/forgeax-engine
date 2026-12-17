import {
  Collider,
  ColliderShapeValue,
  collisionLayers,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import { Transform } from '@forgeax/engine-scene';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { describeDualBackend } from './support/dual-backend.js';
import { createTestWorld2D, type TestWorld2D } from './support/world-2d.js';

describeDualBackend('scene-queries', () => {
  const layers = collisionLayers(['world', 'pickup']);

  describe('2D shape casts and overlaps on the Rapier WASM', () => {
    let t: TestWorld2D;
    beforeEach(async () => {
      t = await createTestWorld2D();
    });
    afterEach(() => t.dispose());

    const box = (x: number, y: number, hx: number, hy: number, collider: object = {}) =>
      t.world
        .spawn(
          { component: Transform, data: { pos: [x, y, 0] } },
          { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
          {
            component: Collider,
            data: { shape: ColliderShapeValue.cuboid, halfExtents: [hx, hy, 0.5], ...collider },
          },
        )
        .unwrap();

    it('casts a box onto the surface below it and reports clear space as undefined', () => {
      const floor = box(0, -0.5, 10, 0.5);
      t.step();
      const feet = { kind: 'box', halfExtents: [0.4, 0.1] } as const;
      const hit = t.physics.castShape(feet, { position: [2, 3] }, [0, -2], 10).unwrap();
      expect(hit?.entity).toBe(floor);
      expect(hit?.distance).toBeCloseTo(2.9, 4);
      expect(hit?.point[1]).toBeCloseTo(0, 4);
      expect(hit?.normal[0]).toBeCloseTo(0, 4);
      expect(hit?.normal[1]).toBeCloseTo(1, 4);
      expect(t.physics.castShape(feet, { position: [2, 3] }, [0, -1], 2).unwrap()).toBeUndefined();
      expect(t.physics.castShape(feet, { position: [2, 3] }, [0, 1], 50).unwrap()).toBeUndefined();
    });

    it('applies the pose rotation to the cast shape', () => {
      box(0, -0.5, 10, 0.5);
      t.step();
      const capsule = { kind: 'capsule', radius: 0.25, halfHeight: 0.75 } as const;
      const upright = t.physics.castShape(capsule, { position: [0, 3] }, [0, -1], 10).unwrap();
      const lying = t.physics
        .castShape(capsule, { position: [0, 3], rotation: Math.PI / 2 }, [0, -1], 10)
        .unwrap();
      expect(upright?.distance).toBeCloseTo(2, 3);
      expect(lying?.distance).toBeCloseTo(2.75, 3);
    });

    it('filters by excluded entity, collision groups and sensors', () => {
      const wall = box(3, 0, 0.5, 2, { collisionGroups: layers.groups('world', ['world']) });
      const coin = box(1.5, 0, 0.2, 0.2, {
        isSensor: true,
        collisionGroups: layers.groups('pickup', ['world']),
      });
      t.step();
      const probe = { kind: 'sphere', radius: 0.25 } as const;
      const cast = (filter?: Parameters<typeof t.physics.castShape>[4]) =>
        t.physics.castShape(probe, { position: [0, 0] }, [1, 0], 10, filter).unwrap()?.entity;
      expect(cast()).toBe(wall);
      expect(cast({ includeSensors: true })).toBe(coin);
      expect(cast({ includeSensors: true, excludeEntities: [coin] })).toBe(wall);
      expect(cast({ excludeEntities: [wall] })).toBeUndefined();
      expect(cast({ includeSensors: true, groups: layers.query(['pickup']) })).toBe(coin);
      expect(cast({ includeSensors: true, groups: layers.query(['world']) })).toBe(wall);
    });

    it('lists each overlapped entity once and follows removal and reuse', () => {
      const a = box(0, 0, 1, 1);
      const b = box(1.5, 0, 1, 1);
      box(20, 0, 1, 1);
      t.step();
      const area = { kind: 'box', halfExtents: [2, 0.5] } as const;
      const overlap = () => t.physics.overlapShape(area, { position: [0.75, 0] }).unwrap();
      expect(overlap()).toEqual([a, b].sort((x, y) => x - y));
      t.world.despawn(a);
      t.step();
      expect(overlap()).toEqual([b]);
      const c = box(0, 0, 1, 1);
      t.step();
      expect(overlap()).toEqual([b, c].sort((x, y) => x - y));
      expect(t.physics.overlapShape(area, { position: [0.75, 10] }).unwrap()).toEqual([]);
    });

    it('names the invalid input instead of querying', () => {
      box(0, -0.5, 10, 0.5);
      t.step();
      const ball = { kind: 'sphere', radius: 0.5 } as const;
      const field = (result: {
        ok: boolean;
        error?: { code: string; detail: { field: string } };
      }) => (result.ok ? 'ok' : `${result.error?.code}:${result.error?.detail.field}`);
      const p = t.physics;
      expect(field(p.castShape(ball, { position: [0, 3] }, [0, 0], 5))).toBe(
        'query-input-invalid:direction',
      );
      expect(field(p.castShape(ball, { position: [0, 3] }, [0, -1], 0))).toBe(
        'query-input-invalid:maxDistance',
      );
      expect(
        field(p.castShape({ kind: 'sphere', radius: -1 }, { position: [0, 3] }, [0, -1], 5)),
      ).toBe('query-input-invalid:shape.radius');
      expect(
        field(p.overlapShape({ kind: 'box', halfExtents: [1, 0] }, { position: [0, 0] })),
      ).toBe('query-input-invalid:shape.halfExtents');
      expect(field(p.overlapShape(ball, { position: [0, Number.NaN] }))).toBe(
        'query-input-invalid:pose.position',
      );
      expect(field(p.overlapShape(ball, { position: [0, 0], rotation: Number.NaN }))).toBe(
        'query-input-invalid:pose.rotation',
      );
      expect(field(p.overlapShape(ball, { position: [0, 0] }, { groups: -1 }))).toBe(
        'query-input-invalid:filter.groups',
      );
    });
  });
});
