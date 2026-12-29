import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { readRenderArrayView } from '@forgeax/engine-ecs/projection';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { mat4, vec3 } from '@forgeax/engine-math';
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

interface Fxp1ColliderPoseMutable {
  readonly parentBody: { readonly slot: number; readonly handle: number } | null;
  readonly desc: {
    readonly translation: { readonly x: number; readonly y: number; readonly z: number };
    readonly rotation: {
      readonly x: number;
      readonly y: number;
      readonly z: number;
      readonly w: number;
    };
  };
  readonly worldPos: { x: number; y: number; z: number };
  readonly worldRot: { x: number; y: number; z: number; w: number };
  isWorldPoseCurrent?(): boolean;
  ensureWorldPose(): void;
}

function isFxp1ColliderMutable(collider: unknown): collider is Fxp1ColliderPoseMutable {
  return (
    collider !== null &&
    typeof collider === 'object' &&
    'worldPos' in collider &&
    'worldRot' in collider &&
    'ensureWorldPose' in collider &&
    typeof (collider as { ensureWorldPose?: unknown }).ensureWorldPose === 'function'
  );
}

function isIdentityLinearMatrixAt(
  reader: NonNullable<World[typeof worldRead]>,
  entity: EntityHandle,
): boolean {
  return (
    reader.getArrayElement(entity, GlobalTransform, 'world', 0) === 1 &&
    reader.getArrayElement(entity, GlobalTransform, 'world', 1) === 0 &&
    reader.getArrayElement(entity, GlobalTransform, 'world', 2) === 0 &&
    reader.getArrayElement(entity, GlobalTransform, 'world', 3) === 0 &&
    reader.getArrayElement(entity, GlobalTransform, 'world', 4) === 0 &&
    reader.getArrayElement(entity, GlobalTransform, 'world', 5) === 1 &&
    reader.getArrayElement(entity, GlobalTransform, 'world', 6) === 0 &&
    reader.getArrayElement(entity, GlobalTransform, 'world', 7) === 0 &&
    reader.getArrayElement(entity, GlobalTransform, 'world', 8) === 0 &&
    reader.getArrayElement(entity, GlobalTransform, 'world', 9) === 0 &&
    reader.getArrayElement(entity, GlobalTransform, 'world', 10) === 1 &&
    reader.getArrayElement(entity, GlobalTransform, 'world', 11) === 0 &&
    reader.getArrayElement(entity, GlobalTransform, 'world', 15) === 1
  );
}

/** Convert a physics world position into an owned local Transform value. */
export function localPositionForWorld3D(
  world: World,
  entity: EntityHandle,
  tx: number,
  ty: number,
  tz: number,
): [number, number, number] {
  // Preserve both Float32 boundaries of vec3.create followed by transformPoint.
  if (!world.hasComponent(entity, ChildOf))
    return [Math.fround(tx), Math.fround(ty), Math.fround(tz)];
  const reader = world[worldRead];
  let parent: ArrayLike<number> | undefined;
  if (reader !== undefined) {
    const parentEntity = reader.getFieldValue(entity, ChildOf, 'parent') as
      | EntityHandle
      | undefined;
    if (parentEntity !== undefined) {
      if (isIdentityLinearMatrixAt(reader, parentEntity)) {
        return [
          Math.fround(
            Math.fround(tx) -
              (reader.getArrayElement(parentEntity, GlobalTransform, 'world', 12) as number),
          ),
          Math.fround(
            Math.fround(ty) -
              (reader.getArrayElement(parentEntity, GlobalTransform, 'world', 13) as number),
          ),
          Math.fround(
            Math.fround(tz) -
              (reader.getArrayElement(parentEntity, GlobalTransform, 'world', 14) as number),
          ),
        ];
      }
      parent = readRenderArrayView(world, parentEntity, GlobalTransform, 'world');
    }
  }
  if (parent === undefined || parent.length < 16) {
    const child = world.get(entity, ChildOf).unwrap();
    parent = world.get(child.parent as EntityHandle, GlobalTransform).unwrap().world;
  }
  if (
    parent[0] === 1 &&
    parent[1] === 0 &&
    parent[2] === 0 &&
    parent[3] === 0 &&
    parent[4] === 0 &&
    parent[5] === 1 &&
    parent[6] === 0 &&
    parent[7] === 0 &&
    parent[8] === 0 &&
    parent[9] === 0 &&
    parent[10] === 1 &&
    parent[11] === 0 &&
    parent[15] === 1
  ) {
    // Pure translation parent: subtract translation without allocating a matrix or duplicating invert math.
    return [
      Math.fround(Math.fround(tx) - (parent[12] as number)),
      Math.fround(Math.fround(ty) - (parent[13] as number)),
      Math.fround(Math.fround(tz) - (parent[14] as number)),
    ];
  }
  const inverse = mat4.create();
  mat4.invert(inverse, parent);
  const local = vec3.create(tx, ty, tz);
  mat4.transformPoint(local, inverse, local);
  return [local[0] as number, local[1] as number, local[2] as number];
}

/** Keep attached collider query poses aligned with an immediate body translation. */
export function translateAttachedColliders3DScalars(
  body: RigidBody,
  dx: number,
  dy: number,
  dz: number,
): void {
  const count = body.numColliders();
  for (let index = 0; index < count; index++) {
    const attached = body.collider(index);
    if (isFxp1ColliderMutable(attached) && attached.parentBody !== null) {
      if (attached.isWorldPoseCurrent !== undefined && !attached.isWorldPoseCurrent()) continue;
      attached.ensureWorldPose();
      attached.worldPos.x += dx;
      attached.worldPos.y += dy;
      attached.worldPos.z += dz;
      continue;
    }
    const position = attached.translation();
    attached.setTranslation({
      x: position.x + dx,
      y: position.y + dy,
      z: position.z + dz,
    });
  }
}

/** Keep attached collider query poses aligned with an immediate body translation. */
export function translateAttachedColliders3D(
  body: RigidBody,
  delta: { readonly x: number; readonly y: number; readonly z: number },
): void {
  translateAttachedColliders3DScalars(body, delta.x, delta.y, delta.z);
}

function hasNonZeroOffset(
  p: { readonly x: number; readonly y: number; readonly z: number } | null | undefined,
): p is { readonly x: number; readonly y: number; readonly z: number } {
  return p != null && (p.x !== 0 || p.y !== 0 || p.z !== 0);
}

function hasNonIdentityRotation(
  r:
    | { readonly x: number; readonly y: number; readonly z: number; readonly w: number }
    | null
    | undefined,
): r is { readonly x: number; readonly y: number; readonly z: number; readonly w: number } {
  return r != null && (r.x !== 0 || r.y !== 0 || r.z !== 0 || r.w !== 1);
}

function writeRotatedPosition(
  out: { x: number; y: number; z: number },
  lp: { readonly x: number; readonly y: number; readonly z: number },
  bpx: number,
  bpy: number,
  bpz: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
): void {
  const tx = 2 * (qy * lp.z - qz * lp.y);
  const ty = 2 * (qz * lp.x - qx * lp.z);
  const tz = 2 * (qx * lp.y - qy * lp.x);
  out.x = bpx + lp.x + qw * tx + qy * tz - qz * ty;
  out.y = bpy + lp.y + qw * ty + qz * tx - qx * tz;
  out.z = bpz + lp.z + qw * tz + qx * ty - qy * tx;
}

function writeComposedQuaternion(
  out: { x: number; y: number; z: number; w: number },
  lr: { readonly x: number; readonly y: number; readonly z: number; readonly w: number },
  qx: number,
  qy: number,
  qz: number,
  qw: number,
): void {
  out.x = qw * lr.x + qx * lr.w + qy * lr.z - qz * lr.y;
  out.y = qw * lr.y - qx * lr.z + qy * lr.w + qz * lr.x;
  out.z = qw * lr.z + qx * lr.y - qy * lr.x + qz * lr.w;
  out.w = qw * lr.w - qx * lr.x - qy * lr.y - qz * lr.z;
}

function updateFxp1ColliderRotation(
  attached: Fxp1ColliderPoseMutable,
  bpx: number,
  bpy: number,
  bpz: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
): void {
  attached.ensureWorldPose();
  const lp = attached.desc.translation;
  if (hasNonZeroOffset(lp))
    writeRotatedPosition(attached.worldPos, lp, bpx, bpy, bpz, qx, qy, qz, qw);
  const lr = attached.desc.rotation;
  if (hasNonIdentityRotation(lr)) {
    writeComposedQuaternion(attached.worldRot, lr, qx, qy, qz, qw);
  } else {
    attached.worldRot.x = qx;
    attached.worldRot.y = qy;
    attached.worldRot.z = qz;
    attached.worldRot.w = qw;
  }
}

function updateRapierColliderRotation(
  attached: ReturnType<RigidBody['collider']>,
  lp: { readonly x: number; readonly y: number; readonly z: number } | null | undefined,
  bpx: number,
  bpy: number,
  bpz: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
): void {
  if (hasNonZeroOffset(lp)) {
    const pos = { x: 0, y: 0, z: 0 };
    writeRotatedPosition(pos, lp, bpx, bpy, bpz, qx, qy, qz, qw);
    attached.setTranslation(pos);
  }
  const lr = attached.rotationWrtParent();
  if (hasNonIdentityRotation(lr)) {
    const rot = { x: 0, y: 0, z: 0, w: 1 };
    writeComposedQuaternion(rot, lr, qx, qy, qz, qw);
    attached.setRotation(rot);
  } else {
    attached.setRotation({ x: qx, y: qy, z: qz, w: qw });
  }
}

/** Keep attached collider query poses aligned with an immediate body rotation. */
export function rotateAttachedColliders3DScalars(
  body: RigidBody,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
): void {
  const count = body.numColliders();
  if (count === 0) return;
  let bpx = 0;
  let bpy = 0;
  let bpz = 0;
  let readBodyPos = false;
  for (let index = 0; index < count; index++) {
    const attached = body.collider(index);
    const isFxp1 = isFxp1ColliderMutable(attached) && attached.parentBody !== null;
    if (isFxp1 && attached.isWorldPoseCurrent !== undefined && !attached.isWorldPoseCurrent())
      continue;
    const lp = isFxp1 ? attached.desc.translation : attached.translationWrtParent();
    if (hasNonZeroOffset(lp) && !readBodyPos) {
      const bodyPos = body.translation();
      bpx = bodyPos.x;
      bpy = bodyPos.y;
      bpz = bodyPos.z;
      readBodyPos = true;
    }
    if (isFxp1) updateFxp1ColliderRotation(attached, bpx, bpy, bpz, qx, qy, qz, qw);
    else updateRapierColliderRotation(attached, lp, bpx, bpy, bpz, qx, qy, qz, qw);
  }
}

/** Keep attached collider query poses aligned with an immediate body rotation. */
export function rotateAttachedColliders3D(
  body: RigidBody,
  rotation: { readonly x: number; readonly y: number; readonly z: number; readonly w: number },
): void {
  rotateAttachedColliders3DScalars(body, rotation.x, rotation.y, rotation.z, rotation.w);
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
