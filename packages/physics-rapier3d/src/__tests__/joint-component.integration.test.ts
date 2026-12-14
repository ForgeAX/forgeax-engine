// The ECS `Joint` component: each kind constrains two rigid bodies as documented, a drive is
// retargeted without rebuilding, and every failure is reported.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import {
  Collider,
  ColliderShapeValue,
  inspectPhysicsCapabilities,
  Joint,
  JointDriveValue,
  type JointErrorCode,
  JointKindValue,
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

describeDualBackend('joint-component', () => {
  async function setup() {
    const world = new World({ assets: new AssetRegistry() });
    world.components.register(Transform).unwrap();
    world.components.register(GlobalTransform).unwrap();
    registerPropagateTransforms(world);
    const pw = createRapier3DPhysicsWorld(await loadRapier3D());
    world.insertResource(PhysicsWorldResource, pw);
    const teardown = registerPhysicsSystems(world);
    const body = (
      pos: [number, number, number],
      type: number = RigidBodyTypeValue.dynamic,
      extra: Record<string, unknown> = {},
    ) =>
      world
        .spawn(
          { component: Transform, data: { pos } },
          { component: RigidBody, data: { type, mass: 1, ...extra } },
          {
            component: Collider,
            data: { shape: ColliderShapeValue.cuboid, halfExtents: [0.1, 0.1, 0.1] },
          },
        )
        .unwrap();
    const step = (seconds: number) => {
      for (let i = 0; i < seconds * 60; i++) world.update(1 / 60);
    };
    const pos = (entity: EntityHandle) => Array.from(world.get(entity, Transform).unwrap().pos);
    /** Rotation angle about Y of a body, in radians. */
    const yaw = (entity: EntityHandle) => {
      const q = world.get(entity, Transform).unwrap().quat;
      return 2 * Math.atan2(q[1] as number, q[3] as number);
    };
    /** World position of the point `x` metres along a body's local X axis. */
    const end = (entity: EntityHandle, x: number): [number, number, number] => {
      const transform = world.get(entity, Transform).unwrap();
      const [qx, qy, qz, qw] = transform.quat as unknown as [number, number, number, number];
      const p = transform.pos;
      return [
        (p[0] as number) + x * (1 - 2 * (qy * qy + qz * qz)),
        (p[1] as number) + x * 2 * (qx * qy + qz * qw),
        (p[2] as number) + x * 2 * (qx * qz - qy * qw),
      ];
    };
    return {
      world,
      pw,
      end,
      body,
      step,
      pos,
      yaw,
      dispose: () => {
        teardown();
        pw.dispose();
      },
    };
  }

  const STATIC = RigidBodyTypeValue.static;

  describe('Joint component', () => {
    it('fixed welds a body to its partner at the current relative pose', async () => {
      const t = await setup();
      try {
        expect(inspectPhysicsCapabilities(t.pw).joints).toBe(true);
        const wall = t.body([0, 2, 0], STATIC);
        const shelf = t.body([1, 2.5, 0]);
        t.world.addComponent(shelf, { component: Joint, data: { connectedTo: wall } }).unwrap();
        t.step(2);
        expect(t.pw.getJointStatus?.(Number(shelf))).toEqual({ state: 'active' });
        const p = t.pos(shelf);
        expect(p[0]).toBeCloseTo(1, 2);
        expect(p[1]).toBeCloseTo(2.5, 2);
      } finally {
        t.dispose();
      }
    });

    it('hinge swings about its axis, honours limits and follows a retargeted drive', async () => {
      const t = await setup();
      try {
        const frame = t.body([0, 1, 0], STATIC);
        // A door whose hinge is 0.5 m to its left; gravity has no moment about the vertical axis.
        const door = t.body([0.5, 1, 0]);
        t.world
          .addComponent(door, {
            component: Joint,
            data: {
              kind: JointKindValue.hinge,
              connectedTo: frame,
              anchor: [-0.5, 0, 0],
              axis: [0, 1, 0],
              limited: true,
              limitMin: -0.5,
              limitMax: 1.2,
              drive: JointDriveValue.position,
              driveTarget: 1,
              driveStiffness: 200,
              driveDamping: 20,
            },
          })
          .unwrap();
        t.step(3);
        expect(Math.abs(t.yaw(door))).toBeCloseTo(1, 1);
        const open = t.pos(door);
        // The door centre stays 0.5 m from the hinge line and at its height.
        expect(Math.hypot(open[0] as number, open[2] as number)).toBeCloseTo(0.5, 2);
        expect(open[1]).toBeCloseTo(1, 2);
        const sign = Math.sign(t.yaw(door));

        // Retargeting past the limit stops at the limit, without rebuilding the joint.
        const joints = t.pw.getJointCount?.();
        t.world.set(door, Joint, { driveTarget: 3 }).unwrap();
        t.step(3);
        expect(t.yaw(door) * sign).toBeGreaterThan(1.1);
        expect(t.yaw(door) * sign).toBeLessThan(1.3);
        expect(t.pw.getJointCount?.()).toBe(joints);

        // A velocity drive spins it back to the other limit.
        t.world
          .set(door, Joint, { drive: JointDriveValue.velocity, driveTarget: -2, driveDamping: 50 })
          .unwrap();
        t.step(3);
        expect(t.yaw(door) * sign).toBeLessThan(-0.4);
        expect(t.yaw(door) * sign).toBeGreaterThan(-0.6);
      } finally {
        t.dispose();
      }
    });

    it('slider moves only along its axis within its range and lifts with a drive', async () => {
      const t = await setup();
      try {
        const rail = t.body([0, 3, 0], STATIC);
        const lift = t.body([0, 3, 0]);
        t.world
          .addComponent(lift, {
            component: Joint,
            data: {
              kind: JointKindValue.slider,
              connectedTo: rail,
              axis: [0, 1, 0],
              limited: true,
              limitMin: -1,
              limitMax: 0.5,
            },
          })
          .unwrap();
        t.step(3);
        const down = t.pos(lift);
        expect(down[1]).toBeCloseTo(2, 1);
        expect(Math.hypot(down[0] as number, down[2] as number)).toBeLessThan(0.01);
        t.world
          .set(lift, Joint, {
            drive: JointDriveValue.position,
            driveTarget: 0.25,
            driveStiffness: 400,
            driveDamping: 40,
          })
          .unwrap();
        t.step(3);
        expect(t.pos(lift)[1]).toBeGreaterThan(3.15);
        expect(t.pos(lift)[1]).toBeLessThan(3.3);
      } finally {
        t.dispose();
      }
    });

    it('ball joints hold a hanging chain together', async () => {
      const t = await setup();
      try {
        const links = [t.body([0, 4, 0], STATIC)];
        for (let i = 1; i <= 5; i++) {
          const link = t.body([i * 0.4, 4, 0]);
          t.world
            .addComponent(link, {
              component: Joint,
              data: {
                kind: JointKindValue.ball,
                connectedTo: links[i - 1] as EntityHandle,
                anchor: [-0.2, 0, 0],
              },
            })
            .unwrap();
          links.push(link);
        }
        t.step(6);
        for (let i = 1; i <= 5; i++) {
          // Each link's left end stays on its partner's right end (the anchor's own centre).
          const a = t.end(links[i - 1] as EntityHandle, 0.2);
          const b = t.end(links[i] as EntityHandle, -0.2);
          const gap = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
          expect(gap, `link ${i}`).toBeLessThan(0.03);
        }
        // The chain has swung down from horizontal.
        expect(t.pos(links[5] as EntityHandle)[1]).toBeLessThan(3.4);
      } finally {
        t.dispose();
      }
    });

    it('distance acts as a rope and spring settles at its loaded length', async () => {
      const t = await setup();
      try {
        const hook = t.body([0, 5, 0], STATIC);
        const weight = t.body([0, 4.5, 0], RigidBodyTypeValue.dynamic, { linearDamping: 1 });
        t.world
          .addComponent(weight, {
            component: Joint,
            data: { kind: JointKindValue.distance, connectedTo: hook, length: 1.5 },
          })
          .unwrap();
        const bob = t.body([3, 4, 0], RigidBodyTypeValue.dynamic, { linearDamping: 2 });
        const post = t.body([3, 5, 0], STATIC);
        t.world
          .addComponent(bob, {
            component: Joint,
            data: {
              kind: JointKindValue.spring,
              connectedTo: post,
              length: 1,
              stiffness: 98.1,
              damping: 4,
            },
          })
          .unwrap();
        t.step(8);
        expect(t.pos(weight)[1]).toBeCloseTo(3.5, 1);
        // 1 kg on a 98.1 N/m spring stretches 0.1 m beyond its 1 m rest length.
        expect(t.pos(bob)[1]).toBeCloseTo(3.9, 1);
      } finally {
        t.dispose();
      }
    });

    it('reports every failure and recovers when repaired or disabled', async () => {
      const t = await setup();
      const seen = new Set<JointErrorCode>();
      try {
        const anchor = t.body([0, 2, 0], STATIC);
        const noPartner = t.body([1, 2, 0]);
        t.world.addComponent(noPartner, { component: Joint, data: {} }).unwrap();
        const selfJoined = t.body([2, 2, 0]);
        t.world
          .addComponent(selfJoined, { component: Joint, data: { connectedTo: selfJoined } })
          .unwrap();
        const zeroAxis = t.body([3, 2, 0]);
        t.world
          .addComponent(zeroAxis, {
            component: Joint,
            data: { kind: JointKindValue.hinge, connectedTo: anchor, axis: [0, 0, 0] },
          })
          .unwrap();
        const badLimits = t.body([4, 2, 0]);
        t.world
          .addComponent(badLimits, {
            component: Joint,
            data: {
              kind: JointKindValue.hinge,
              connectedTo: anchor,
              limited: true,
              limitMin: 1,
              limitMax: -1,
            },
          })
          .unwrap();
        // A Joint on an entity that is not a body, naming no body.
        const loose = t.world
          .spawn(
            { component: Transform, data: {} },
            { component: Joint, data: { connectedTo: anchor } },
          )
          .unwrap();
        t.step(0.1);
        const code = (entity: EntityHandle) => {
          const status = t.pw.getJointStatus?.(Number(entity));
          if (status?.state !== 'failed') return status?.state;
          seen.add(status.error.code);
          return `${status.error.code}${'end' in status.error ? `:${status.error.end}` : ''}`;
        };
        expect(code(noPartner)).toBe('joint-body-missing:connectedTo');
        expect(code(loose)).toBe('joint-body-missing:body');
        expect(code(selfJoined)).toBe('joint-same-body');
        expect(code(zeroAxis)).toBe('joint-invalid');
        expect(code(badLimits)).toBe('joint-invalid');
        expect(t.pw.getJointErrors?.()).toHaveLength(5);
        expect(t.pw.getJointCount?.()).toBe(0);

        t.world.set(zeroAxis, Joint, { axis: [0, 0, 2] }).unwrap();
        t.world.set(noPartner, Joint, { connectedTo: anchor }).unwrap();
        // A separate entity can own the joint between two other bodies.
        t.world.set(loose, Joint, { body: selfJoined, connectedTo: anchor }).unwrap();
        t.step(0.1);
        expect(code(zeroAxis)).toBe('active');
        expect(code(noPartner)).toBe('active');
        expect(code(loose)).toBe('active');
        expect(t.pw.getJointCount?.()).toBe(3);

        t.world.set(noPartner, Joint, { enabled: false }).unwrap();
        t.world.despawn(loose);
        t.step(0.1);
        expect(t.pw.getJointStatus?.(Number(noPartner))).toBeUndefined();
        expect(t.pw.getJointCount?.()).toBe(1);
        // Released, the body falls again.
        t.step(1);
        expect(t.pos(noPartner)[1]).toBeLessThan(1);
        expect([...seen].sort()).toEqual([
          'joint-body-missing',
          'joint-invalid',
          'joint-same-body',
        ]);
      } finally {
        t.dispose();
      }
    });
  });
});
