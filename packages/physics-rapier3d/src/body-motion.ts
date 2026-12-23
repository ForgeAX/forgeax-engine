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
  rotateVecByQuat,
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

/** Keep attached collider query poses aligned with an immediate body rotation. */
export function rotateAttachedColliders3D(
  body: RigidBody,
  rotation: { readonly x: number; readonly y: number; readonly z: number; readonly w: number },
): void {
  const bodyPos = body.translation();
  const offset: [number, number, number] = [0, 0, 0];
  for (let index = 0; index < body.numColliders(); index++) {
    const attached = body.collider(index);
    const localPos = attached.translationWrtParent();
    const localRot = attached.rotationWrtParent();
    if (localPos && (localPos.x !== 0 || localPos.y !== 0 || localPos.z !== 0)) {
      rotateVecByQuat(
        offset,
        rotation.x,
        rotation.y,
        rotation.z,
        rotation.w,
        localPos.x,
        localPos.y,
        localPos.z,
      );
      attached.setTranslation({
        x: bodyPos.x + offset[0],
        y: bodyPos.y + offset[1],
        z: bodyPos.z + offset[2],
      });
    }
    if (
      localRot &&
      (localRot.x !== 0 || localRot.y !== 0 || localRot.z !== 0 || localRot.w !== 1)
    ) {
      attached.setRotation({
        x:
          rotation.w * localRot.x +
          rotation.x * localRot.w +
          rotation.y * localRot.z -
          rotation.z * localRot.y,
        y:
          rotation.w * localRot.y -
          rotation.x * localRot.z +
          rotation.y * localRot.w +
          rotation.z * localRot.x,
        z:
          rotation.w * localRot.z +
          rotation.x * localRot.y -
          rotation.y * localRot.x +
          rotation.z * localRot.w,
        w:
          rotation.w * localRot.w -
          rotation.x * localRot.x -
          rotation.y * localRot.y -
          rotation.z * localRot.z,
      });
    } else {
      attached.setRotation(rotation);
    }
  }
}

export interface BodyMotionWriteback {
  entity: number;
  pos: { x: number; y: number; z: number };
  rotation: { x: number; y: number; z: number; w: number };
}

/**
 * Zero-allocation packed pose buffer matching FXPR's Poses section wire layout:
 * 32 bytes (8 x 32-bit words) per active pose:
 *   word 0 (u32): entityKey
 *   word 1..3 (f32): px, py, pz
 *   word 4..7 (f32): qx, qy, qz, qw
 */
export interface PackedPoseBuffer {
  readonly count: number;
  readonly u32: Uint32Array;
  readonly f32: Float32Array;
  readonly baseWord: number;
}

export class PackedPoseScratch {
  private buf: ArrayBuffer;
  u32: Uint32Array;
  f32: Float32Array;
  count = 0;
  private readonly outView: {
    count: number;
    u32: Uint32Array;
    f32: Float32Array;
    baseWord: number;
  };

  constructor(initialCapacityPoses = 64) {
    const cap = Math.max(initialCapacityPoses, 8);
    this.buf = new ArrayBuffer(cap * 32);
    this.u32 = new Uint32Array(this.buf);
    this.f32 = new Float32Array(this.buf);
    this.outView = { count: 0, u32: this.u32, f32: this.f32, baseWord: 0 };
  }

  reset(): void {
    this.count = 0;
  }

  ensureCapacity(minPoses: number): void {
    const currentCap = this.buf.byteLength >>> 5;
    if (minPoses <= currentCap) return;
    let nextCap = currentCap * 2;
    while (nextCap < minPoses) nextCap *= 2;
    const nextBuf = new ArrayBuffer(nextCap * 32);
    const nextU32 = new Uint32Array(nextBuf);
    if (this.count > 0) nextU32.set(this.u32.subarray(0, this.count * 8));
    this.buf = nextBuf;
    this.u32 = nextU32;
    this.f32 = new Float32Array(nextBuf);
    this.outView.u32 = this.u32;
    this.outView.f32 = this.f32;
  }

  push(
    entity: number,
    px: number,
    py: number,
    pz: number,
    qx: number,
    qy: number,
    qz: number,
    qw: number,
  ): void {
    const idx = this.count;
    this.ensureCapacity(idx + 1);
    const base = idx * 8;
    this.u32[base] = entity >>> 0;
    this.f32[base + 1] = px;
    this.f32[base + 2] = py;
    this.f32[base + 3] = pz;
    this.f32[base + 4] = qx;
    this.f32[base + 5] = qy;
    this.f32[base + 6] = qz;
    this.f32[base + 7] = qw;
    this.count = idx + 1;
  }

  view(): PackedPoseBuffer {
    this.outView.count = this.count;
    return this.outView;
  }
}

/** Motion projection owns its current/previous native frontier.
 * Explicit writes retain one following observation. */
export class BodyMotionReadback {
  private pending = new Set<number>();
  private active = new Set<number>();
  private readonly packedScratch = new PackedPoseScratch();
  private readonly listeners = new Set<(entity: number) => void>();

  subscribe(listener: (entity: number) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  readonly notify = (entity: number): void => {
    if (!this.listeners.size) return;
    for (const listener of this.listeners) {
      try {
        listener(entity);
      } catch (cause) {
        console.error('Physics motion observer failed', cause);
      }
    }
  };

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
    const observing = this.listeners.size !== 0;
    raw.forEachActiveRigidBody(
      (body: { userData: unknown; handle: number; bodyType(): number }) => {
        const entity = body.userData as number;
        if (entities.get(entity)?.bodyHandle !== body.handle) return;
        // Preserve the original writeback route when no consumer subscribes.
        // Position kinematics with observers use explicit current/following writes;
        // Rapier may report them active indefinitely even while unchanged.
        if (observing && body.bodyType() === types.KinematicPositionBased) return;
        active.add(entity);
        pending.add(entity);
      },
    );
    for (const entity of pending) {
      const record = entities.get(entity);
      if (record === undefined) continue;
      const body = raw.bodies.get(record.bodyHandle) as RapierRigidBody | null;
      if (!body) continue;
      this.notify(entity);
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

  writebackPacked(
    raw: RapierWorld,
    entities: ReadonlyMap<number, { bodyHandle: number }>,
    types: { Dynamic: number; KinematicPositionBased: number },
  ): PackedPoseBuffer {
    const pending = this.pending;
    const active = this.active;
    const scratch = this.packedScratch;
    scratch.reset();
    const observing = this.listeners.size !== 0;
    if (typeof raw.writebackPackedPoses === 'function') {
      const packed = raw.writebackPackedPoses(
        pending,
        active,
        scratch,
        entities,
        types,
      ) as PackedPoseBuffer;
      // The native writer moves verified active handles out of pending.
      // Retain the last sample when a body sleeps or was explicitly moved.
      if (observing) {
        for (const entity of active) this.notify(entity);
        for (const entity of pending) {
          if (entities.has(entity) && !active.has(entity)) this.notify(entity);
        }
      }
      pending.clear();
      this.pending = active;
      this.active = pending;
      return packed;
    }
    raw.forEachActiveRigidBody(
      (body: { userData: unknown; handle: number; bodyType(): number }) => {
        const entity = body.userData as number;
        if (entities.get(entity)?.bodyHandle !== body.handle) return;
        if (observing && body.bodyType() === types.KinematicPositionBased) return;
        active.add(entity);
        pending.add(entity);
      },
    );
    for (const entity of pending) {
      const record = entities.get(entity);
      if (record === undefined) continue;
      const body = raw.bodies.get(record.bodyHandle) as RapierRigidBody | null;
      if (!body) continue;
      this.notify(entity);
      if (body.bodyType() !== types.Dynamic || body.isSoftFrame?.() === true) continue;
      const translation = body.translation();
      const rotation = body.rotation();
      scratch.push(
        entity,
        translation.x,
        translation.y,
        translation.z,
        rotation.x,
        rotation.y,
        rotation.z,
        rotation.w,
      );
    }
    pending.clear();
    this.pending = active;
    this.active = pending;
    return scratch.view();
  }

  clear(): void {
    this.listeners.clear();
    this.pending.clear();
    this.active.clear();
    this.packedScratch.reset();
  }
}
