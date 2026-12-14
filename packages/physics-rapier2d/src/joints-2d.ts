// `Joint` components on the Rapier 2D solver. The shared JointManager reads the ECS rows and
// derives the second body's frame; this host maps its description onto planar joints.

import {
  applyJointDrive,
  type JointBackendHost,
  type ManagedJointBinding,
  type ManagedJointInput,
  ManagedPhysicsError,
  type ManagedPhysicsFailure,
  validateManagedJoints,
  validJointDrive,
} from '@forgeax/engine-physics';
import { err, ok, type Result } from '@forgeax/engine-types';
import type { JointData, RigidBody, UnitImpulseJoint, World } from '../pkg/rapier.mjs';
import type { Rapier2DModule } from './wasm-loader';

const planar = (v: readonly number[]) => Math.abs(v[2] as number) <= 1e-6;
const point = (v: readonly number[]) => ({ x: v[0] as number, y: v[1] as number });
/** Angle of a rotation about Z. */
const angle = (q: readonly number[]) => 2 * Math.atan2(q[2] as number, q[3] as number);

/** The planar joint for one description, or why it has none. */
function jointData(rapier: Rapier2DModule, input: ManagedJointInput): JointData | string {
  if (!planar(input.anchorA) || !planar(input.anchorB))
    return '2D joint anchors lie in the XY plane';
  const a = point(input.anchorA);
  const b = point(input.anchorB);
  switch (input.kind) {
    // A planar hinge turns about the screen normal whatever axis was authored; a ball joint is
    // the same constraint without limits.
    case 'hinge':
    case 'ball':
      return rapier.JointData.revolute(a, b);
    case 'fixed':
      return rapier.JointData.fixed(a, angle(input.frameA), b, angle(input.frameB));
    case 'slider':
      return planar(input.axis)
        ? rapier.JointData.prismatic(a, b, point(input.axis))
        : 'a 2D slider axis lies in the XY plane';
    case 'distance':
      return rapier.JointData.rope(input.maxLength, a, b);
    case 'spring':
      return rapier.JointData.spring(input.restLength, input.stiffness, input.damping, a, b);
  }
}

const invalid = (index: number, reason: string) =>
  err(new ManagedPhysicsError('managed-joint-invalid', { index, reason }));

/** Joint creation and body poses for the shared JointManager. */
export function createJointHost2D(
  rapier: Rapier2DModule,
  world: World,
  bodyOf: (entity: number) => RigidBody | undefined,
): JointBackendHost {
  const remove = (handle: number) => {
    const joint = world.getImpulseJoint(handle);
    if (joint != null) world.removeImpulseJoint(joint, true);
  };
  return {
    jointBodyPose(entity) {
      const body = bodyOf(entity);
      if (body === undefined) return undefined;
      const { x, y } = body.translation();
      const half = body.rotation() / 2;
      return {
        handle: body.handle,
        position: { x, y, z: 0 },
        rotation: { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) },
      };
    },
    createManagedJoints(inputs): Result<ManagedJointBinding, ManagedPhysicsFailure> {
      const valid = validateManagedJoints(inputs);
      if (!valid.ok) return valid;
      const handles: number[] = [];
      for (const [index, input] of inputs.entries()) {
        const bodyA = bodyOf(input.bodyA);
        const bodyB = bodyOf(input.bodyB);
        const data = jointData(rapier, input);
        if (bodyA === undefined || bodyB === undefined || typeof data === 'string') {
          for (const handle of handles) remove(handle);
          if (typeof data === 'string') return invalid(index, data);
          return err(
            new ManagedPhysicsError('managed-body-missing', {
              entity: bodyA === undefined ? input.bodyA : input.bodyB,
            }),
          );
        }
        const joint = world.createImpulseJoint(data, bodyA, bodyB, true);
        handles.push(joint.handle);
        joint.setContactsEnabled(input.contactsEnabled ?? false);
        if (input.kind === 'hinge' || input.kind === 'slider') {
          const unit = joint as UnitImpulseJoint;
          if (input.limits !== undefined) unit.setLimits(input.limits[0], input.limits[1]);
          if (input.drive !== undefined) applyJointDrive(unit, input.drive);
        }
      }
      let active = true;
      return ok({
        setDrive: (index, drive) => {
          const input = inputs[index];
          const joint =
            active && handles[index] !== undefined ? world.getImpulseJoint(handles[index]) : null;
          if (
            input === undefined ||
            joint == null ||
            (input.kind !== 'hinge' && input.kind !== 'slider') ||
            !validJointDrive(drive)
          )
            return invalid(index, 'a live hinge or slider and a valid drive are required');
          applyJointDrive(joint as UnitImpulseJoint, drive);
          bodyOf(input.bodyA)?.wakeUp();
          bodyOf(input.bodyB)?.wakeUp();
          return ok(undefined);
        },
        dispose: () => {
          if (!active) return;
          active = false;
          for (const handle of handles) remove(handle);
        },
      });
    },
  };
}
