import type { EntityHandle } from '@forgeax/engine-ecs';
import {
  Collider,
  ColliderShapeValue,
  Joint,
  JointDriveValue,
  JointKindValue,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import { Transform } from '@forgeax/engine-scene';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RigidBody as NativeBody } from '../../pkg/rapier.mjs';
import { describeDualBackend } from './support/dual-backend.js';
import { createTestWorld2D, type TestWorld2D } from './support/world-2d.js';

describeDualBackend('joints', () => {
  describe('Joint components on the Rapier 2D WASM', () => {
    let t: TestWorld2D;
    beforeEach(async () => {
      t = await createTestWorld2D();
    });
    afterEach(() => t.dispose());

    const body = (x: number, y: number, type: number, extra: object = {}) =>
      t.world
        .spawn(
          { component: Transform, data: { pos: [x, y, 0] } },
          { component: RigidBody, data: { type, ...extra } },
          {
            component: Collider,
            data: { shape: ColliderShapeValue.cuboid, halfExtents: [0.25, 0.25, 0.5] },
          },
        )
        .unwrap();
    const fixedBody = (x: number, y: number) => body(x, y, RigidBodyTypeValue.static);
    const dynamic = (x: number, y: number, extra: object = {}) =>
      body(x, y, RigidBodyTypeValue.dynamic, extra);
    const join = (entity: EntityHandle, data: object) =>
      t.world.addComponent(entity, { component: Joint, data }).unwrap();
    const native = (entity: EntityHandle): NativeBody => {
      let found: NativeBody | undefined;
      t.physics.raw.forEachRigidBody((candidate: NativeBody) => {
        if (candidate.userData === entity) found = candidate;
      });
      if (found === undefined) throw new Error(`no native body for ${entity}`);
      return found;
    };
    const distance = (a: EntityHandle, b: EntityHandle) => {
      const [ax, ay] = t.position(a);
      const [bx, by] = t.position(b);
      return Math.hypot(ax - bx, ay - by);
    };
    const jointCount = () => t.physics.raw.impulseJoints.len() as number;

    it('swings a hinged body around its anchor', () => {
      const pivot = fixedBody(0, 5);
      const bob = dynamic(2, 5);
      t.step();
      // Anchor two metres to the bob's left: the pivot's position.
      join(bob, { kind: JointKindValue.hinge, connectedTo: pivot, anchor: [-2, 0, 0] });
      let lowest = 5;
      for (let i = 0; i < 240; i++) {
        t.step();
        expect(distance(bob, pivot)).toBeCloseTo(2, 1);
        lowest = Math.min(lowest, t.position(bob)[1]);
      }
      expect(t.physics.getJointStatus(bob)).toEqual({ state: 'active' });
      expect(lowest).toBeLessThan(3.2);
      expect(jointCount()).toBe(1);
    });

    it('spins an unlimited hinge past a full turn under a velocity drive', () => {
      const axle = fixedBody(0, 0);
      const wheel = dynamic(0, 0, { gravityScale: 0 });
      t.step();
      join(wheel, {
        kind: JointKindValue.hinge,
        connectedTo: axle,
        drive: JointDriveValue.velocity,
        driveTarget: 6,
        driveDamping: 100,
      });
      let turned = 0;
      let previous = native(wheel).rotation();
      for (let i = 0; i < 180; i++) {
        t.step();
        const now = native(wheel).rotation();
        turned += Math.atan2(Math.sin(now - previous), Math.cos(now - previous));
        previous = now;
      }
      expect(turned).toBeGreaterThan(2 * Math.PI);
      expect(Math.abs(native(wheel).angvel() - 6)).toBeLessThan(0.5);
    });

    it('stops a limited hinge at its limit', () => {
      const post = fixedBody(0, 5);
      const gate = dynamic(1, 5);
      t.step();
      join(gate, {
        kind: JointKindValue.hinge,
        connectedTo: post,
        anchor: [-1, 0, 0],
        limited: true,
        limitMin: -0.5,
        limitMax: 0.5,
      });
      t.step(240);
      expect(native(gate).rotation()).toBeGreaterThan(-0.56);
      expect(native(gate).rotation()).toBeLessThan(-0.4);
    });

    it('drives a slider platform to its target along the authored axis', () => {
      const rail = fixedBody(0, 0);
      const lift = dynamic(3, 0, { gravityScale: 0 });
      t.step();
      join(lift, {
        kind: JointKindValue.slider,
        connectedTo: rail,
        axis: [0, 1, 0],
        drive: JointDriveValue.position,
        driveTarget: 2,
        driveStiffness: 400,
        driveDamping: 60,
      });
      t.step(300);
      const [x, y] = t.position(lift);
      expect(x).toBeCloseTo(3, 2);
      expect(y).toBeCloseTo(2, 1);
      t.world.set(lift, Joint, { driveTarget: -1 }).unwrap();
      t.step(300);
      expect(t.position(lift)[1]).toBeCloseTo(-1, 1);
      expect(jointCount()).toBe(1);
    });

    it('holds a rope at its length and a spring near its rest length', () => {
      const hook = fixedBody(0, 10);
      const crate = dynamic(0, 9.5);
      const beam = fixedBody(5, 10);
      const weight = dynamic(5, 8, { linearDamping: 2 });
      t.step();
      join(crate, { kind: JointKindValue.distance, connectedTo: hook, length: 3 });
      join(weight, {
        kind: JointKindValue.spring,
        connectedTo: beam,
        length: 2,
        stiffness: 200,
        damping: 20,
      });
      for (let i = 0; i < 300; i++) {
        t.step();
        expect(distance(crate, hook)).toBeLessThan(3.05);
      }
      expect(distance(crate, hook)).toBeCloseTo(3, 1);
      expect(distance(weight, beam)).toBeGreaterThan(2);
      expect(distance(weight, beam)).toBeLessThan(2.3);
    });

    it('welds a fixed joint at the current relative pose', () => {
      const base = fixedBody(0, 0);
      const shelf = dynamic(1.5, 0.75);
      t.step();
      join(shelf, { connectedTo: base });
      t.step(120);
      const [x, y] = t.position(shelf);
      expect(x).toBeCloseTo(1.5, 2);
      expect(y).toBeCloseTo(0.75, 2);
      expect(native(shelf).rotation()).toBeCloseTo(0, 2);
    });

    it('reports what keeps a joint from existing', () => {
      const lone = dynamic(0, 0);
      const tilted = dynamic(2, 0);
      const other = fixedBody(4, 0);
      t.step();
      join(lone, {});
      join(tilted, { kind: JointKindValue.hinge, connectedTo: other, anchor: [0, 0, 1] });
      t.step();
      expect(t.physics.getJointStatus(lone)).toMatchObject({
        state: 'failed',
        error: { code: 'joint-body-missing', end: 'connectedTo' },
      });
      expect(t.physics.getJointStatus(tilted)).toMatchObject({
        state: 'failed',
        error: { code: 'joint-invalid' },
      });
      expect(t.physics.getJointErrors()).toHaveLength(2);
      expect(jointCount()).toBe(0);
      t.world.set(tilted, Joint, { anchor: [0, 0, 0] }).unwrap();
      t.step();
      expect(t.physics.getJointStatus(tilted)).toEqual({ state: 'active' });
      expect(jointCount()).toBe(1);
    });

    it('removes the native joint with its component, its switch and either body', () => {
      const pivot = fixedBody(0, 5);
      const bob = dynamic(2, 5);
      t.step();
      join(bob, { kind: JointKindValue.hinge, connectedTo: pivot, anchor: [-2, 0, 0] });
      t.step();
      expect(jointCount()).toBe(1);

      t.world.set(bob, Joint, { enabled: false }).unwrap();
      t.step();
      expect(jointCount()).toBe(0);
      expect(t.physics.getJointStatus(bob)).toBeUndefined();
      t.world.set(bob, Joint, { enabled: true }).unwrap();
      t.step();
      expect(jointCount()).toBe(1);

      t.world.despawn(pivot);
      t.step();
      expect(jointCount()).toBe(0);
      expect(t.physics.getJointStatus(bob)).toMatchObject({
        state: 'failed',
        error: { code: 'joint-body-missing', end: 'connectedTo' },
      });

      const replacement = fixedBody(0, 5);
      t.world.set(bob, Joint, { connectedTo: replacement }).unwrap();
      t.step();
      expect(t.physics.getJointStatus(bob)).toEqual({ state: 'active' });
      expect(jointCount()).toBe(1);

      t.world.removeComponent(bob, Joint).unwrap();
      t.step();
      expect(jointCount()).toBe(0);
      t.step(30);
      expect(t.position(bob)[1]).toBeLessThan(5);
    });

    it('repeats the same motion from the same start', async () => {
      const run = async () => {
        const w = await createTestWorld2D();
        try {
          const spawn = (x: number, y: number, type: number) =>
            w.world
              .spawn(
                { component: Transform, data: { pos: [x, y, 0] } },
                { component: RigidBody, data: { type } },
                {
                  component: Collider,
                  data: { shape: ColliderShapeValue.cuboid, halfExtents: [0.25, 0.25, 0.5] },
                },
              )
              .unwrap();
          const pivot = spawn(0, 5, RigidBodyTypeValue.static);
          const links = [1, 2, 3, 4].map((x) => spawn(x, 5, RigidBodyTypeValue.dynamic));
          w.step();
          let previous = pivot;
          for (const link of links) {
            w.world
              .addComponent(link, {
                component: Joint,
                data: { kind: JointKindValue.hinge, connectedTo: previous, anchor: [-0.5, 0, 0] },
              })
              .unwrap();
            previous = link;
          }
          w.step(300);
          return links.flatMap((link) => [...w.position(link)]);
        } finally {
          w.dispose();
        }
      };
      const first = await run();
      expect(await run()).toEqual(first);
      expect(first.every(Number.isFinite)).toBe(true);
    });
  });
});
