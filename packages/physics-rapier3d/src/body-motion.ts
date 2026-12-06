import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { mat4, type Vec3, vec3 } from '@forgeax/engine-math';
import {
  type BodyMotion,
  ManagedPhysicsError,
  type ManagedPhysicsFailure,
  PhysicsError,
} from '@forgeax/engine-physics';
import { ChildOf, GlobalTransform } from '@forgeax/engine-scene';
import { err, ok, type Result } from '@forgeax/engine-types';
import type { RigidBody } from '../pkg/rapier.mjs';
import {
  type RapierRigidBody,
  type RapierWorld,
  toRapierQuat,
  toRapierVec3,
} from './physics-entity-records.js';

export function validateBodyAxes(value: number, field: 'translationAxes' | 'rotationAxes'): number {
  if (!Number.isInteger(value) || value < 0 || value > 7)
    throw PhysicsError.fromDetail(
      `${field} is an integer bitmask in [0,7] (x=1, y=2, z=4)`,
      { code: 'invalid-body-config', field, value },
      'repair the authored RigidBody before synchronization',
    );
  return value;
}

export function allowedBodyVelocity(value: { x: number; y: number; z: number }, axes: number) {
  return maskedVelocity(value.x, value.y, value.z, axes);
}

export function readNativeBodyMotion(body: RigidBody): BodyMotion {
  const p = body.translation(),
    q = body.rotation(),
    v = body.linvel(),
    a = body.angvel();
  return {
    position: [p.x, p.y, p.z],
    rotation: [q.x, q.y, q.z, q.w],
    linearVelocity: [v.x, v.y, v.z],
    angularVelocity: [a.x, a.y, a.z],
    sleeping: body.isSleeping(),
  };
}

function maskedVelocity(x: number, y: number, z: number, axes: number) {
  return { x: axes & 1 ? x : 0, y: axes & 2 ? y : 0, z: axes & 4 ? z : 0 };
}

export function writeBodyVelocities(
  body: RigidBody,
  motion: Pick<BodyMotion, 'linearVelocity' | 'angularVelocity'>,
  translationAxes: number,
  rotationAxes: number,
): void {
  const [lx, ly, lz] = motion.linearVelocity;
  const [ax, ay, az] = motion.angularVelocity;
  body.setLinvel(maskedVelocity(lx, ly, lz, translationAxes), true);
  body.setAngvel(maskedVelocity(ax, ay, az, rotationAxes), true);
}

/** Write a validated pose and velocities while preserving authored rotation locking. */
export function writeNativeBodyMotion(
  body: RigidBody,
  motion: Omit<BodyMotion, 'sleeping'>,
  lockRotation: boolean | undefined,
  translationAxes = 7,
  rotationAxes = 7,
): void {
  body.setTranslation(toRapierVec3(motion.position), true);
  body.setRotation(toRapierQuat(motion.rotation), true);
  writeBodyVelocities(body, motion, translationAxes, lockRotation ? 0 : rotationAxes);
}

/** Convert a physics world position to the entity's authored local Transform. */
export function localPositionForWorld3D(
  world: World,
  entity: EntityHandle,
  target: { readonly x: number; readonly y: number; readonly z: number },
): Vec3 {
  const local = vec3.create(target.x, target.y, target.z);
  if (!world.hasComponent(entity, ChildOf)) return local;
  const child = world.get(entity, ChildOf).unwrap();
  const parent = world.get(child.parent as EntityHandle, GlobalTransform).unwrap().world;
  const inverse = mat4.create();
  mat4.invert(inverse, parent);
  mat4.transformPoint(local, inverse, local);
  return local;
}

/** Keep attached collider query poses aligned with an immediate body translation. */
export function translateAttachedColliders3D(
  body: RigidBody,
  delta: { readonly x: number; readonly y: number; readonly z: number },
): void {
  for (let index = 0; index < body.numColliders(); index++) {
    const attached = body.collider(index);
    const position = attached.translation();
    attached.setTranslation({
      x: position.x + delta.x,
      y: position.y + delta.y,
      z: position.z + delta.z,
    });
  }
}

export interface BodyMotionWriteback {
  entity: number;
  pos: { x: number; y: number; z: number };
  rotation: { x: number; y: number; z: number; w: number };
}

/** Motion projection owns its current/previous native frontier.
 * Explicit writes retain one following observation. */
export class BodyMotionReadback {
  private pending = new Set<number>();
  private active = new Set<number>();

  enroll(entity: number, followingStep = false): void {
    this.pending.add(entity);
    if (followingStep) this.active.add(entity);
  }

  read(
    entity: number,
    body: RapierRigidBody | undefined,
  ): Result<BodyMotion, ManagedPhysicsFailure> {
    if (body === undefined) return err(new ManagedPhysicsError('managed-body-missing', { entity }));
    return ok(readNativeBodyMotion(body));
  }

  writeback(
    raw: RapierWorld,
    entities: ReadonlyMap<number, { bodyHandle: number }>,
    types: { Dynamic: number; KinematicPositionBased: number },
  ): BodyMotionWriteback[] {
    const results: BodyMotionWriteback[] = [],
      pending = this.pending,
      active = this.active;
    raw.forEachActiveRigidBody(
      (body: { userData: unknown; handle: number; bodyType(): number }) => {
        const entity = body.userData as number;
        if (entities.get(entity)?.bodyHandle !== body.handle) return;
        active.add(entity);
        pending.add(entity);
      },
    );
    for (const entity of pending) {
      const record = entities.get(entity);
      if (record === undefined) continue;
      const body = raw.bodies.get(record.bodyHandle) as RapierRigidBody | null;
      if (!body) continue;
      if (body.bodyType() !== types.Dynamic || body.isSoftFrame?.() === true) continue;
      const translation = body.translation(),
        rotation = body.rotation();
      results.push({
        entity,
        pos: { x: translation.x, y: translation.y, z: translation.z },
        rotation: { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w },
      });
    }
    pending.clear();
    this.pending = active;
    this.active = pending;
    return results;
  }

  clear(): void {
    this.pending.clear();
    this.active.clear();
  }
}
