import { type Component, Disabled, type EntityHandle, type World } from '@forgeax/engine-ecs';
import {
  createArchetypeReader,
  createStateProjection,
  readRenderArrayView,
  type StateProjection,
  type StateProjectionBatch,
} from '@forgeax/engine-ecs/projection';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { mat4, quat, vec3 } from '@forgeax/engine-math';
import {
  CharacterController,
  type CharacterSynchronization,
  Collider,
  type ColliderData,
  ColliderShapeValue,
  type ColliderSnapshot,
  colliderShapeFromF32,
  type MoveAndSlideOptions,
  PhysicsError,
  RigidBody,
  RigidBodyTypeValue,
  rigidBodyTypeFromF32,
  snapshotCollider,
} from '@forgeax/engine-physics';
import {
  type CharacterUpVector,
  DEFAULT_CHARACTER_UP,
  PHYSICS_DT_MAX,
  type PhysicsRigidBodyConfig,
  rapierBodyTypeToString,
  STATIC_RIGID_BODY_DEFAULTS,
} from '@forgeax/engine-physics/rapier';
import { ChildOf } from '@forgeax/engine-scene';
import { type RigidBodyType, unpackSlot } from '@forgeax/engine-types';
import type { ColliderDesc } from '../pkg/rapier.mjs';
import type { DerivedBodyRecord } from './derived-candidate-records.js';
import {
  isFiniteVec3,
  isMeshColliderShape,
  type RapierRigidBody,
} from './physics-entity-records.js';
import type { Rapier3DModule } from './wasm-loader.js';

export { PHYSICS_DT_MAX };

export interface PhysicsTransform3D {
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
  readonly rotation: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly w: number;
  };
  readonly scale: { readonly x: number; readonly y: number; readonly z: number };
}

export interface PhysicsSyncQueryRow {
  readonly entity: EntityHandle;
  has(component: Component): boolean;
  get(component: Component): Record<string, unknown> | undefined;
}

export interface PhysicsSyncQuery extends Iterable<PhysicsSyncQueryRow> {
  at(entity: EntityHandle): PhysicsSyncQueryRow | undefined;
}

export interface PhysicsSyncArchetypeFlags {
  readonly hasRigidBody: boolean;
  readonly hasCollider: boolean;
  readonly hasCharacterController: boolean;
  readonly hasDisabled: boolean;
  readonly hasChildOf: boolean;
  readonly hasTransform: boolean;
}

export interface PhysicsSyncState {
  readonly world: World;
  readonly transformComponent: Component;
  readonly globalTransformComponent: Component;
  readonly queries: readonly PhysicsSyncQuery[];
  readonly projection: StateProjection;
  readonly readArchetype: (entity: EntityHandle) => PhysicsSyncArchetypeFlags | undefined;
  readonly accepted: Map<number, PhysicsSyncDescriptor>;
  readonly matrixScratch: Float32Array;
}

export function findSyncQueryRow(
  state: PhysicsSyncState | undefined,
  entity: EntityHandle,
): PhysicsSyncQueryRow | undefined {
  if (state === undefined) return undefined;
  const queries = state.queries;
  for (let i = 0; i < queries.length; i++) {
    const row = (queries[i] as PhysicsSyncQuery).at(entity);
    if (row !== undefined) return row;
  }
  return undefined;
}

export interface PhysicsSyncDescriptor {
  readonly entity: EntityHandle;
  readonly transform: PhysicsTransform3D;
  readonly rigidBody: PhysicsRigidBodyConfig;
  readonly collider: ColliderSnapshot | undefined;
  readonly hasCharacterController: boolean;
  readonly characterControllerOffset: number | undefined;
}

type PhysicsDescriptorReader = Pick<
  PhysicsSyncState,
  'world' | 'transformComponent' | 'globalTransformComponent'
> & {
  readonly projection: Pick<StateProjection, 'changed'>;
  readonly matrixScratch?: Float32Array;
};

export function samePhysicsVec3(
  left: { readonly x: number; readonly y: number; readonly z: number } | undefined,
  right: { readonly x: number; readonly y: number; readonly z: number } | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return Object.is(left.x, right.x) && Object.is(left.y, right.y) && Object.is(left.z, right.z);
}

export function samePhysicsQuat(
  left:
    | { readonly x: number; readonly y: number; readonly z: number; readonly w: number }
    | undefined,
  right:
    | { readonly x: number; readonly y: number; readonly z: number; readonly w: number }
    | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return (
    Object.is(left.x, right.x) &&
    Object.is(left.y, right.y) &&
    Object.is(left.z, right.z) &&
    Object.is(left.w, right.w)
  );
}

export function samePhysicsTransform(
  left: PhysicsTransform3D | undefined,
  right: PhysicsTransform3D | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return (
    samePhysicsVec3(left.position, right.position) &&
    samePhysicsQuat(left.rotation, right.rotation) &&
    samePhysicsVec3(left.scale, right.scale)
  );
}

export function sameRigidBodyConfig(
  left: PhysicsRigidBodyConfig | undefined,
  right: PhysicsRigidBodyConfig | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return (
    Object.is(left.type, right.type) &&
    Object.is(left.mass, right.mass) &&
    Object.is(left.linearDamping, right.linearDamping) &&
    Object.is(left.angularDamping, right.angularDamping) &&
    Object.is(left.gravityScale, right.gravityScale) &&
    Object.is(left.ccdEnabled, right.ccdEnabled) &&
    Object.is(left.canSleep, right.canSleep) &&
    Object.is(left.lockRotation, right.lockRotation) &&
    Object.is(left.translationAxes, right.translationAxes) &&
    Object.is(left.rotationAxes, right.rotationAxes) &&
    Object.is(left.additionalSolverIterations, right.additionalSolverIterations)
  );
}

export function sameColliderSnapshot(
  left: ColliderSnapshot | undefined,
  right: ColliderSnapshot | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  const lh = left.halfExtents;
  const rh = right.halfExtents;
  return (
    Object.is(left.shape, right.shape) &&
    Object.is(left.mesh, right.mesh) &&
    Object.is(lh[0], rh[0]) &&
    Object.is(lh[1], rh[1]) &&
    Object.is(lh[2], rh[2]) &&
    Object.is(left.radius, right.radius) &&
    Object.is(left.halfHeight, right.halfHeight) &&
    Object.is(left.friction, right.friction) &&
    Object.is(left.restitution, right.restitution) &&
    Object.is(left.density, right.density) &&
    Object.is(left.isSensor, right.isSensor) &&
    Object.is(left.collisionGroups, right.collisionGroups) &&
    Object.is(left.solverGroups, right.solverGroups)
  );
}

export function samePhysicsValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (
    left === undefined ||
    right === undefined ||
    left === null ||
    right === null ||
    typeof left !== 'object' ||
    typeof right !== 'object'
  )
    return false;
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
      if (!samePhysicsValue(left[i], right[i])) return false;
    }
    return true;
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  let countA = 0;
  for (const key in a) {
    if (!Object.hasOwn(a, key)) continue;
    if (!Object.hasOwn(b, key) || !samePhysicsValue(a[key], b[key])) return false;
    countA += 1;
  }
  let countB = 0;
  for (const key in b) {
    if (Object.hasOwn(b, key)) countB += 1;
  }
  return countA === countB;
}

export function hasZeroColliderScale(scale: PhysicsTransform3D['scale']): boolean {
  return scale.x === 0 || scale.y === 0 || scale.z === 0;
}

/** Four Float32 epsilons enclose matrix decomposition noise, relative to committed geometry. */
export function sameColliderScale(
  left: PhysicsTransform3D['scale'] | undefined,
  right: PhysicsTransform3D['scale'],
): boolean {
  if (left === undefined) return false;
  const ax = Math.abs(left.x);
  const bx = Math.abs(right.x);
  if (Math.abs(ax - bx) > Math.max(ax, bx) * 2 ** -21) return false;
  const ay = Math.abs(left.y);
  const by = Math.abs(right.y);
  if (Math.abs(ay - by) > Math.max(ay, by) * 2 ** -21) return false;
  const az = Math.abs(left.z);
  const bz = Math.abs(right.z);
  return Math.abs(az - bz) <= Math.max(az, bz) * 2 ** -21;
}

function hasReadableWorldPose(world: ArrayLike<number> | undefined): world is ArrayLike<number> {
  return world !== undefined && world.length >= 16;
}

const poseScratchPosition = vec3.create();
const poseScratchRotation = quat.create();
const poseScratchScale = vec3.create();

export function physicsRowIsStatic(row: PhysicsSyncQueryRow): boolean {
  if (!row.has(RigidBody)) return true;
  const rigidBody = row.get(RigidBody) as { readonly type: number } | undefined;
  return rigidBody !== undefined && rigidBodyTypeFromF32(rigidBody.type) === 'static';
}

function buildPhysicsTransform(
  px: number,
  py: number,
  pz: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  sx: number,
  sy: number,
  sz: number,
  previous: PhysicsTransform3D | undefined,
): PhysicsTransform3D {
  const prevPos = previous?.position;
  const samePos =
    prevPos !== undefined &&
    Object.is(prevPos.x, px) &&
    Object.is(prevPos.y, py) &&
    Object.is(prevPos.z, pz);
  const prevRot = previous?.rotation;
  const sameRot =
    prevRot !== undefined &&
    Object.is(prevRot.x, qx) &&
    Object.is(prevRot.y, qy) &&
    Object.is(prevRot.z, qz) &&
    Object.is(prevRot.w, qw);
  const prevScale = previous?.scale;
  const sameScale =
    prevScale !== undefined &&
    Object.is(prevScale.x, sx) &&
    Object.is(prevScale.y, sy) &&
    Object.is(prevScale.z, sz);
  if (previous !== undefined && samePos && sameRot && sameScale) return previous;
  return {
    position: samePos ? prevPos : { x: px, y: py, z: pz },
    rotation: sameRot ? prevRot : { x: qx, y: qy, z: qz, w: qw },
    scale: sameScale ? prevScale : { x: sx, y: sy, z: sz },
  };
}

function isIdentityLinear3x3(m: ArrayLike<number>): boolean {
  return (
    m[0] === 1 &&
    m[1] === 0 &&
    m[2] === 0 &&
    m[4] === 0 &&
    m[5] === 1 &&
    m[6] === 0 &&
    m[8] === 0 &&
    m[9] === 0 &&
    m[10] === 1
  );
}

function isPositiveDiagonalLinear3x3(m: ArrayLike<number>): boolean {
  return (
    m[1] === 0 &&
    m[2] === 0 &&
    m[4] === 0 &&
    m[6] === 0 &&
    m[8] === 0 &&
    m[9] === 0 &&
    (m[0] as number) > 0 &&
    (m[5] as number) > 0 &&
    (m[10] as number) > 0
  );
}

function decomposeAffineWorldPose(
  worldPose: ArrayLike<number>,
  px: number,
  py: number,
  pz: number,
  previous: PhysicsTransform3D | undefined,
): PhysicsTransform3D {
  const m0 = worldPose[0] as number;
  const m1 = worldPose[1] as number;
  const m2 = worldPose[2] as number;
  const m4 = worldPose[4] as number;
  const m5 = worldPose[5] as number;
  const m6 = worldPose[6] as number;
  const m8 = worldPose[8] as number;
  const m9 = worldPose[9] as number;
  const m10 = worldPose[10] as number;
  const maxAbs = Math.max(
    Math.abs(m0),
    Math.abs(m1),
    Math.abs(m2),
    Math.abs(m4),
    Math.abs(m5),
    Math.abs(m6),
    Math.abs(m8),
    Math.abs(m9),
    Math.abs(m10),
  );
  if (!Number.isFinite(maxAbs) || maxAbs > 1e150 || (maxAbs > 0 && maxAbs < 1e-150)) {
    mat4.decompose(poseScratchPosition, poseScratchRotation, poseScratchScale, worldPose);
    return buildPhysicsTransform(
      px,
      py,
      pz,
      poseScratchRotation[0] as number,
      poseScratchRotation[1] as number,
      poseScratchRotation[2] as number,
      poseScratchRotation[3] as number,
      poseScratchScale[0] as number,
      poseScratchScale[1] as number,
      poseScratchScale[2] as number,
      previous,
    );
  }
  // Avoid Math.hypot's V8 heap-number allocations on ordinary game-scale matrices
  // while matching mat4.decompose's Float32 output convention.
  const sx = Math.sqrt(m0 * m0 + m1 * m1 + m2 * m2);
  const sy = Math.sqrt(m4 * m4 + m5 * m5 + m6 * m6);
  const sz = Math.sqrt(m8 * m8 + m9 * m9 + m10 * m10);
  const det = m0 * (m5 * m10 - m6 * m9) - m1 * (m4 * m10 - m6 * m8) + m2 * (m4 * m9 - m5 * m8);
  const sxFinal = det < 0 ? -sx : sx;
  const invSx = sxFinal === 0 ? 0 : 1 / sxFinal;
  const invSy = sy === 0 ? 0 : 1 / sy;
  const invSz = sz === 0 ? 0 : 1 / sz;
  const r00 = m0 * invSx;
  const r01 = m1 * invSx;
  const r02 = m2 * invSx;
  const r10 = m4 * invSy;
  const r11 = m5 * invSy;
  const r12 = m6 * invSy;
  const r20 = m8 * invSz;
  const r21 = m9 * invSz;
  const r22 = m10 * invSz;
  const trace = r00 + r11 + r22;
  let qx: number;
  let qy: number;
  let qz: number;
  let qw: number;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    qx = (r12 - r21) * s;
    qy = (r20 - r02) * s;
    qz = (r01 - r10) * s;
    qw = 0.25 / s;
  } else if (r00 > r11 && r00 > r22) {
    const s = 2 * Math.sqrt(1 + r00 - r11 - r22);
    qx = 0.25 * s;
    qy = (r10 + r01) / s;
    qz = (r20 + r02) / s;
    qw = (r12 - r21) / s;
  } else if (r11 > r22) {
    const s = 2 * Math.sqrt(1 + r11 - r00 - r22);
    qx = (r10 + r01) / s;
    qy = 0.25 * s;
    qz = (r21 + r12) / s;
    qw = (r20 - r02) / s;
  } else {
    const s = 2 * Math.sqrt(1 + r22 - r00 - r11);
    qx = (r20 + r02) / s;
    qy = (r21 + r12) / s;
    qz = 0.25 * s;
    qw = (r01 - r10) / s;
  }
  return buildPhysicsTransform(
    px,
    py,
    pz,
    Math.fround(qx),
    Math.fround(qy),
    Math.fround(qz),
    Math.fround(qw),
    Math.fround(sxFinal),
    Math.fround(sy),
    Math.fround(sz),
    previous,
  );
}

function readParentedWorldTransform(
  row: PhysicsSyncQueryRow,
  state: PhysicsDescriptorReader,
  previous: PhysicsTransform3D | undefined,
  reusePreviousPosition: boolean,
): PhysicsTransform3D | undefined {
  const reader = state.world[worldRead];
  let worldPose: ArrayLike<number> | undefined;
  if (reader !== undefined && state.matrixScratch !== undefined) {
    if (
      reader.copyArray(row.entity, state.globalTransformComponent, 'world', state.matrixScratch) ===
      16
    ) {
      worldPose = state.matrixScratch;
    }
  } else {
    worldPose = readRenderArrayView(
      state.world,
      row.entity,
      state.globalTransformComponent,
      'world',
    );
  }
  if (!hasReadableWorldPose(worldPose)) return undefined;
  const prevPos = reusePreviousPosition ? previous?.position : undefined;
  if (isIdentityLinear3x3(worldPose)) {
    return buildPhysicsTransform(
      prevPos !== undefined ? prevPos.x : (worldPose[12] as number),
      prevPos !== undefined ? prevPos.y : (worldPose[13] as number),
      prevPos !== undefined ? prevPos.z : (worldPose[14] as number),
      0,
      0,
      0,
      1,
      1,
      1,
      1,
      previous,
    );
  }
  let px: number;
  let py: number;
  let pz: number;
  if (prevPos !== undefined) {
    px = prevPos.x;
    py = prevPos.y;
    pz = prevPos.z;
  } else {
    px = Math.fround(worldPose[12] as number);
    py = Math.fround(worldPose[13] as number);
    pz = Math.fround(worldPose[14] as number);
  }
  if (isPositiveDiagonalLinear3x3(worldPose)) {
    return buildPhysicsTransform(
      px,
      py,
      pz,
      0,
      0,
      0,
      1,
      Math.fround((worldPose[0] as number) + 0),
      Math.fround((worldPose[5] as number) + 0),
      Math.fround((worldPose[10] as number) + 0),
      previous,
    );
  }
  return decomposeAffineWorldPose(worldPose, px, py, pz, previous);
}

function readScalarRootTransform(
  entity: EntityHandle,
  comp: Component,
  reader: NonNullable<World[typeof worldRead]>,
  previous: PhysicsTransform3D | undefined,
  reusePreviousPosition: boolean,
): PhysicsTransform3D | undefined {
  const qx = reader.getArrayElement(entity, comp, 'quat', 0);
  const sx = reader.getArrayElement(entity, comp, 'scale', 0);
  if (qx === undefined || sx === undefined) return undefined;
  const prevPos = reusePreviousPosition ? previous?.position : undefined;
  let px: number;
  let py: number;
  let pz: number;
  if (prevPos !== undefined) {
    px = prevPos.x;
    py = prevPos.y;
    pz = prevPos.z;
  } else {
    const readPx = reader.getArrayElement(entity, comp, 'pos', 0);
    if (readPx === undefined) return undefined;
    px = readPx;
    py = reader.getArrayElement(entity, comp, 'pos', 1) ?? 0;
    pz = reader.getArrayElement(entity, comp, 'pos', 2) ?? 0;
  }
  return buildPhysicsTransform(
    px,
    py,
    pz,
    qx,
    reader.getArrayElement(entity, comp, 'quat', 1) ?? 0,
    reader.getArrayElement(entity, comp, 'quat', 2) ?? 0,
    reader.getArrayElement(entity, comp, 'quat', 3) ?? 1,
    sx,
    reader.getArrayElement(entity, comp, 'scale', 1) ?? 1,
    reader.getArrayElement(entity, comp, 'scale', 2) ?? 1,
    previous,
  );
}

function readViewRootTransform(
  row: PhysicsSyncQueryRow,
  state: PhysicsDescriptorReader,
  previous: PhysicsTransform3D | undefined,
  reusePreviousPosition: boolean,
): PhysicsTransform3D | undefined {
  const rotation = readRenderArrayView(state.world, row.entity, state.transformComponent, 'quat');
  const scale = readRenderArrayView(state.world, row.entity, state.transformComponent, 'scale');
  if (rotation === undefined || scale === undefined) return undefined;
  const prevPos = reusePreviousPosition ? previous?.position : undefined;
  let px: number;
  let py: number;
  let pz: number;
  if (prevPos !== undefined) {
    px = prevPos.x;
    py = prevPos.y;
    pz = prevPos.z;
  } else {
    const position = readRenderArrayView(state.world, row.entity, state.transformComponent, 'pos');
    if (position === undefined) return undefined;
    px = position[0] ?? 0;
    py = position[1] ?? 0;
    pz = position[2] ?? 0;
  }
  return buildPhysicsTransform(
    px,
    py,
    pz,
    rotation[0] ?? 0,
    rotation[1] ?? 0,
    rotation[2] ?? 0,
    rotation[3] ?? 1,
    scale[0] ?? 1,
    scale[1] ?? 1,
    scale[2] ?? 1,
    previous,
  );
}

function readPhysicsTransform(
  row: PhysicsSyncQueryRow,
  state: PhysicsDescriptorReader,
  previous: PhysicsTransform3D | undefined,
  reusePreviousPosition: boolean,
): PhysicsTransform3D | undefined {
  // Root TRS is already world-space; a parented row consumes Scene's matrix.
  if (row.has(ChildOf)) {
    const parented = readParentedWorldTransform(row, state, previous, reusePreviousPosition);
    if (parented !== undefined) return parented;
  }
  const reader = state.world[worldRead];
  if (reader !== undefined) {
    return readScalarRootTransform(
      row.entity,
      state.transformComponent,
      reader,
      previous,
      reusePreviousPosition,
    );
  }
  return readViewRootTransform(row, state, previous, reusePreviousPosition);
}

function readRigidBodyConfig(
  row: PhysicsSyncQueryRow,
  unchanged: boolean,
  previous: PhysicsSyncDescriptor | undefined,
): PhysicsSyncDescriptor['rigidBody'] {
  // Membership is separate from surviving-value evidence: removals are structural.
  if (!row.has(RigidBody)) return STATIC_RIGID_BODY_DEFAULTS;
  if (unchanged && previous !== undefined) return previous.rigidBody;
  const data = row.get(RigidBody) as
    | (Omit<PhysicsRigidBodyConfig, 'ccdEnabled'> & { readonly ccdEnabled: number | boolean })
    | undefined;
  return data === undefined
    ? STATIC_RIGID_BODY_DEFAULTS
    : {
        type: data.type,
        mass: data.mass,
        linearDamping: data.linearDamping,
        angularDamping: data.angularDamping,
        gravityScale: data.gravityScale,
        ccdEnabled: Number(data.ccdEnabled),
        canSleep: data.canSleep === undefined ? true : Boolean(data.canSleep),
        lockRotation: Boolean(data.lockRotation),
        translationAxes: data.translationAxes ?? 7,
        rotationAxes: data.rotationAxes ?? 7,
        additionalSolverIterations: data.additionalSolverIterations ?? 0,
      };
}

function readColliderSnapshot(
  row: PhysicsSyncQueryRow,
  state: PhysicsDescriptorReader,
  previous: PhysicsSyncDescriptor | undefined,
): ColliderSnapshot | undefined {
  if (!row.has(Collider)) return undefined;
  if (
    previous !== undefined &&
    previous.collider !== undefined &&
    !state.projection.changed(row.entity, Collider)
  ) {
    return previous.collider;
  }
  const data = row.get(Collider) as ColliderData | undefined;
  return data === undefined ? undefined : snapshotCollider(data);
}

function readCharacterControllerOffset(
  row: PhysicsSyncQueryRow,
  state: PhysicsDescriptorReader,
  hasCharacterController: boolean,
  previous: PhysicsSyncDescriptor | undefined,
): number | undefined {
  if (!hasCharacterController) return undefined;
  if (
    previous?.hasCharacterController &&
    !state.projection.changed(row.entity, CharacterController)
  ) {
    return previous.characterControllerOffset;
  }
  return (row.get(CharacterController) as { readonly offset: number } | undefined)?.offset;
}

export function readPhysicsSyncDescriptor(
  row: PhysicsSyncQueryRow,
  state: PhysicsDescriptorReader,
  previous: PhysicsSyncDescriptor | undefined,
  reuseCharacterPosition = false,
): PhysicsSyncDescriptor | undefined {
  if (!row.has(Collider) && !row.has(RigidBody)) return undefined;
  const hasCharacterController = row.has(CharacterController);
  const keepPrevPos =
    reuseCharacterPosition &&
    previous !== undefined &&
    hasCharacterController &&
    previous.hasCharacterController &&
    row.has(RigidBody) &&
    previous.rigidBody.type === RigidBodyTypeValue.kinematic &&
    !anyConfigComponentChanged(state.projection, row.entity);
  const transform = readPhysicsTransform(row, state, previous?.transform, keepPrevPos);
  if (transform === undefined) return undefined;
  const collider = readColliderSnapshot(row, state, previous);
  const characterControllerOffset = readCharacterControllerOffset(
    row,
    state,
    hasCharacterController,
    previous,
  );
  const rigidBody = readRigidBodyConfig(
    row,
    previous !== undefined && !state.projection.changed(row.entity, RigidBody),
    previous,
  );
  if (
    previous !== undefined &&
    previous.entity === row.entity &&
    previous.transform === transform &&
    previous.rigidBody === rigidBody &&
    previous.collider === collider &&
    previous.hasCharacterController === hasCharacterController &&
    previous.characterControllerOffset === characterControllerOffset
  ) {
    return previous;
  }
  return {
    entity: row.entity,
    transform,
    rigidBody,
    collider,
    hasCharacterController,
    characterControllerOffset,
  };
}

/** Explicit owned descriptor for a resident member, including Disabled rows. */
export function readResidentPhysicsDescriptor(
  world: World,
  entity: EntityHandle,
): PhysicsSyncDescriptor | undefined {
  const transformComponent = world.components.resolve('Transform');
  const globalTransformComponent = world.components.resolve('GlobalTransform');
  if (transformComponent === undefined || globalTransformComponent === undefined) return;
  if (!world.hasComponent(entity, transformComponent)) return;
  return readPhysicsSyncDescriptor(
    {
      entity,
      has: (component) => world.hasComponent(entity, component),
      get: (component) => {
        const result = world.get(entity, component);
        return result.ok ? (result.value as Record<string, unknown>) : undefined;
      },
    },
    { world, transformComponent, globalTransformComponent, projection: { changed: () => true } },
    undefined,
  );
}

/** Ordinary ECS readers and their accepted projection share one native sync owner. */
export function createPhysicsSyncState(
  world: World,
  transformComponent: Component,
  globalTransformComponent: Component,
): PhysicsSyncState | undefined {
  const queryResult = world.query({
    read: [Collider],
    optional: [
      transformComponent,
      globalTransformComponent,
      RigidBody,
      CharacterController,
      ChildOf,
    ],
  });
  if (!queryResult.ok) return undefined;
  const bodyQuery = world.query({
    read: [RigidBody],
    without: [Collider],
    optional: [transformComponent, globalTransformComponent, CharacterController, ChildOf],
  });
  if (!bodyQuery.ok) throw bodyQuery.error;
  return {
    world,
    transformComponent,
    globalTransformComponent,
    queries: [queryResult.value, bodyQuery.value] as unknown as readonly PhysicsSyncQuery[],
    projection: createStateProjection(
      world,
      [
        transformComponent,
        globalTransformComponent,
        Collider,
        RigidBody,
        CharacterController,
        ChildOf,
        Disabled,
      ],
      [Collider, RigidBody],
    ),
    readArchetype: createArchetypeReader(world, (has) => ({
      hasRigidBody: has(RigidBody),
      hasCollider: has(Collider),
      hasCharacterController: has(CharacterController),
      hasDisabled: has(Disabled),
      hasChildOf: has(ChildOf),
      hasTransform: has(transformComponent),
    })),
    accepted: new Map(),
    matrixScratch: new Float32Array(16),
  };
}

/** True when any non-Transform component changed or membership mutated in this batch. */
export function hasNonTransformProjectionChange(
  batch: StateProjectionBatch,
  transformComponent: Component,
  globalTransformComponent: Component,
): boolean {
  if (batch.membershipChanged) return true;
  const changed = batch.changedComponents;
  for (let i = 0; i < changed.length; i++) {
    const component = changed[i];
    if (component !== transformComponent && component !== globalTransformComponent) return true;
  }
  return false;
}

function anyConfigComponentChanged(
  projection: Pick<StateProjection, 'changed'>,
  entity: EntityHandle,
): boolean {
  return (
    projection.changed(entity, RigidBody) ||
    projection.changed(entity, Collider) ||
    projection.changed(entity, CharacterController) ||
    projection.changed(entity, ChildOf) ||
    projection.changed(entity, Disabled)
  );
}

/**
 * True when a root, non-disabled dynamic body kept its archetype, physics
 * config, and authored scale so Transform-only writes need no full reconcile.
 */
export function matchesUnchangedRootDynamic(
  state: PhysicsSyncState,
  entity: EntityHandle,
  previous: PhysicsSyncDescriptor,
  configChanged: boolean,
): boolean {
  if (configChanged && anyConfigComponentChanged(state.projection, entity)) return false;
  const layout = state.readArchetype(entity);
  if (layout === undefined || !layout.hasRigidBody || !layout.hasTransform) return false;
  if (layout.hasDisabled || layout.hasChildOf) return false;
  if ((previous.collider !== undefined) !== layout.hasCollider) return false;
  if (previous.hasCharacterController !== layout.hasCharacterController) return false;
  const scale = readRenderArrayView(state.world, entity, state.transformComponent, 'scale');
  if (scale === undefined) return false;
  return (
    scale[0] === previous.transform.scale.x &&
    scale[1] === previous.transform.scale.y &&
    scale[2] === previous.transform.scale.z
  );
}

/** Exact authored pose key used to reject stale asynchronous solver output. */
export function physicsSourcePoseKey(state: PhysicsSyncState | undefined, entity: number): string {
  if (!state) return '';
  const read = state.world.get(entity as EntityHandle, state.transformComponent);
  if (!read.ok) return '';
  const value = read.value as unknown as {
    pos: ArrayLike<number>;
    quat: ArrayLike<number>;
    scale: ArrayLike<number>;
  };
  return JSON.stringify([Array.from(value.pos), Array.from(value.quat), Array.from(value.scale)]);
}

export function authoredColliderChanged(
  previous: PhysicsSyncDescriptor | undefined,
  descriptor: PhysicsSyncDescriptor,
  derivedBodies: Map<number, DerivedBodyRecord>,
): boolean {
  const collider = descriptor.collider;
  if (!sameColliderSnapshot(previous?.collider, collider)) return true;
  if (previous === undefined || collider === undefined) return false;
  const previousScale = previous.transform.scale;
  const scale = descriptor.transform.scale;
  // Scale changes mesh geometry even when Rapier owns a dynamic body's pose.
  if (isMeshColliderShape(collider.shape)) return !sameColliderScale(previousScale, scale);
  // Entering or leaving zero scale changes a static primitive's presence.
  if (hasZeroColliderScale(previousScale) === hasZeroColliderScale(scale)) return false;
  const bodyType =
    derivedBodies.get(descriptor.entity)?.bodyType ??
    rigidBodyTypeFromF32(descriptor.rigidBody.type);
  return bodyType === 'static';
}

const positiveDimension = (value: number): boolean => Number.isFinite(value) && value > 0;

/** Pure preflight shared by ordinary creation and static residency, before native allocation. */
export function validAuthoredColliderDimensions(
  transform: PhysicsTransform3D,
  collider: ColliderSnapshot,
  allowCollapsedScale = false,
): boolean {
  const scale = transform.scale;
  if (!Number.isFinite(scale.x) || !Number.isFinite(scale.y) || !Number.isFinite(scale.z))
    return false;
  if (!allowCollapsedScale && hasZeroColliderScale(scale)) return false;
  switch (collider.shape) {
    case ColliderShapeValue.cuboid:
      return collider.halfExtents.every(positiveDimension);
    case ColliderShapeValue.sphere:
      return positiveDimension(collider.radius);
    default:
      return collider.shape <= ColliderShapeValue.cone
        ? positiveDimension(collider.radius) && positiveDimension(collider.halfHeight)
        : true;
  }
}

/** Prepare shape data before changing an existing body. Native ownership stays with the caller. */
export function authoredColliderDescription(
  rapier: Rapier3DModule,
  transform: PhysicsTransform3D,
  collider: ColliderSnapshot,
  bodyType: RigidBodyType,
  meshGeometry: (collider: ColliderSnapshot) => number,
  failure: (reason: string) => never,
): ColliderDesc | undefined {
  const x = Math.abs(transform.scale.x),
    y = Math.abs(transform.scale.y),
    z = Math.abs(transform.scale.z);
  if (!validAuthoredColliderDimensions(transform, collider, bodyType === 'static'))
    return failure('collider dimensions and world scale must be finite and positive');
  // Collapsed static bodies retain their native body for later scale restoration.
  if (hasZeroColliderScale(transform.scale)) return undefined;
  const shapeKind = colliderShapeFromF32(collider.shape);
  let desc: ColliderDesc;
  switch (shapeKind) {
    case 'cuboid':
      desc = rapier.ColliderDesc.cuboid(
        collider.halfExtents[0] * x,
        collider.halfExtents[1] * y,
        collider.halfExtents[2] * z,
      );
      break;
    case 'sphere':
      desc = rapier.ColliderDesc.ball(collider.radius * Math.max(x, y, z));
      break;
    case 'capsule':
    case 'cylinder':
    case 'cone':
      desc = rapier.ColliderDesc[shapeKind](
        collider.halfHeight * y,
        collider.radius * Math.max(x, z),
      );
      break;
    case 'convexHull':
    case 'trimesh':
      if (collider.shape === ColliderShapeValue.trimesh && bodyType === 'dynamic')
        return failure(
          'concave trimesh is static/kinematic only; use convexHull for dynamic bodies',
        );
      desc = new rapier.ColliderDesc({
        type: 'shared',
        geometry: meshGeometry(collider),
        scale: { x, y, z },
      });
      break;
  }
  return desc
    .setFriction(collider.friction)
    .setRestitution(collider.restitution)
    .setDensity(collider.density)
    .setCollisionGroups(collider.collisionGroups)
    .setSolverGroups(collider.solverGroups)
    .setSensor(Boolean(collider.isSensor))
    .setActiveEvents(rapier.ActiveEvents.COLLISION_EVENTS)
    .setActiveCollisionTypes(rapier.ActiveCollisionTypes.ALL);
}

function invalidOption(field: string, value: unknown, expected: string, hint?: string): never {
  throw PhysicsError.fromDetail(expected, { code: 'invalid-body-config', field, value }, hint);
}

/** Borrow the existing per-entity sync receipt without accepting the global cursor. */
export function characterSynchronizationSource(
  entity: number,
  character: CharacterSynchronization,
  body: RapierRigidBody | undefined,
  state: PhysicsSyncState | undefined,
  rapier: Rapier3DModule,
) {
  if (!body)
    throw PhysicsError.fromDetail('a registered character body', {
      code: 'body-not-found',
      entity,
    });
  if (!isFiniteVec3(character.position) || typeof character.grounded !== 'boolean')
    invalidOption('character', character, 'a finite character center and boolean grounded state');
  const handle = entity as EntityHandle;
  const row = findSyncQueryRow(state, handle);
  if (!state || !row?.has(state.transformComponent) || !row.has(CharacterController))
    invalidOption(
      'CharacterController',
      entity,
      'a live CharacterController registered with physics systems',
    );
  if (!row.has(Collider))
    throw PhysicsError.fromDetail('an authored character Collider', {
      code: 'collider-not-found',
      entity,
    });
  const index = unpackSlot(entity),
    accepted = state.accepted.get(index),
    previous = accepted?.entity === handle ? accepted : undefined;
  const current = readPhysicsSyncDescriptor(row, state, previous);
  if (
    body.bodyType() !== rapier.RigidBodyType.KinematicPositionBased ||
    current?.rigidBody.type !== RigidBodyTypeValue.kinematic
  )
    throw PhysicsError.fromDetail('an authored kinematic character', {
      code: 'controller-requires-kinematic',
      entity,
      bodyType: rapierBodyTypeToString(rapier, body.bodyType()),
    });
  return { state, handle, index, previous };
}

/** Validate call policy before any native preparation or character mutation. */
export function characterMovementDeltaTime(
  options: MoveAndSlideOptions | undefined,
): number | undefined {
  const mode = options?.bodyMotion,
    impulses = options?.applyImpulsesToDynamicBodies,
    deltaTime = options?.deltaTime;
  if (mode !== undefined && mode !== 'live' && mode !== 'frozen')
    invalidOption(
      'bodyMotion',
      mode,
      "bodyMotion is 'live', 'frozen', or omitted",
      'Select the live or frozen character movement policy.',
    );
  if (mode === 'frozen' && impulses === true)
    invalidOption(
      'applyImpulsesToDynamicBodies',
      true,
      'frozen character movement does not apply dynamic-body impulses',
      'Omit applyImpulsesToDynamicBodies or set it to false for frozen movement.',
    );
  if (
    deltaTime !== undefined &&
    (mode === 'frozen' || !Number.isFinite(deltaTime) || deltaTime <= 0)
  )
    invalidOption(
      'deltaTime',
      deltaTime,
      'a positive finite live movement interval, or no interval for frozen movement',
      'Supply producer deltaTime in seconds for live movement; omit it for frozen movement.',
    );
  return mode === 'frozen' ? 0 : deltaTime;
}

/** Validate and normalize optional per-call local up direction before any mutation. */
export function characterMovementUp(options: MoveAndSlideOptions | undefined): CharacterUpVector {
  const up = options?.up;
  if (up === undefined) return DEFAULT_CHARACTER_UP;
  if (
    (!Array.isArray(up) && !(ArrayBuffer.isView(up) && !(up instanceof DataView))) ||
    up.length !== 3
  )
    invalidOption(
      'up',
      up,
      'a nonzero finite 3D up direction vector',
      'Supply a nonzero finite 3D vector for options.up, or omit it for Y-up [0, 1, 0].',
    );
  const x = up[0];
  const y = up[1];
  const z = up[2];
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof z !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(z)
  )
    invalidOption(
      'up',
      [x, y, z],
      'a nonzero finite 3D up direction vector',
      'Supply a nonzero finite 3D vector for options.up, or omit it for Y-up [0, 1, 0].',
    );
  const length = Math.hypot(x, y, z);
  if (!Number.isFinite(length) || length <= 1e-6)
    invalidOption(
      'up',
      [x, y, z],
      'a nonzero finite 3D up direction vector',
      'Supply a nonzero finite 3D vector for options.up, or omit it for Y-up [0, 1, 0].',
    );
  const nx = x / length;
  const ny = y / length;
  const nz = z / length;
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz))
    invalidOption(
      'up',
      [x, y, z],
      'a nonzero finite 3D up direction vector',
      'Supply a nonzero finite 3D vector for options.up, or omit it for Y-up [0, 1, 0].',
    );
  return { x: nx, y: ny, z: nz };
}

const DEFAULT_CHARACTER_MOVE_OPTIONS = Object.freeze({
  deltaTime: undefined,
  up: DEFAULT_CHARACTER_UP,
});

/** Validate all per-call 3D character movement options before native preparation or mutation. */
export function characterMovementOptions(options: MoveAndSlideOptions | undefined): {
  readonly deltaTime: number | undefined;
  readonly up: CharacterUpVector;
} {
  if (options === undefined) return DEFAULT_CHARACTER_MOVE_OPTIONS;
  return {
    deltaTime: characterMovementDeltaTime(options),
    up: characterMovementUp(options),
  };
}
