import type { World } from '@forgeax/engine-ecs';
import { type Vec3, vec3 } from '@forgeax/engine-math';
import {
  ColliderShapeValue,
  type CollisionEventRecord,
  type PhysicsBodyDynamics,
  type PhysicsMassProperties,
  type PhysicsQuaternion,
  type PhysicsVector,
  type RaycastHit,
} from '@forgeax/engine-physics';
import { type Fxp1World, isFxp1World } from '@forgeax/engine-physics/rapier';
import type { Collider as RapierCollider } from '../pkg/rapier.mjs';
import type { Rapier3DModule } from './wasm-loader.js';

/**
 * Per-entity physics record — tracks the Rapier body handle for
 * each ECS entity.
 */
export interface PhysicsEntityRecord {
  readonly generation: number;
  motionDiscontinuity: number;
  bodyHandle: number;
  /** Defined for bodies created through the ECS owner. */
  canSleep?: boolean;
  lockRotation: boolean;
  translationAxes: number;
  rotationAxes: number;
  readonly worldIdentity: World | undefined;
  /** Authored additional mass used to restore automatic derived policy. */
  additionalMass: number;
  /** Additional mass currently applied to Rapier's automatic mass policy. */
  automaticAdditionalMass: number;
  /** Base collider density before an explicit derived mass override. */
  authoredDensity: number | undefined;
  /** Native geometry's accepted Scene scale, unavailable from primitive dimensions alone. */
  scale: PhysicsVector;
}

export interface Rapier3DKinematicControllerState {
  readonly entity: number;
  readonly offset: number;
}

export interface Rapier3DCollisionEvent extends CollisionEventRecord {
  readonly fixedStep?: number;
  readonly shapeA?: string;
  readonly shapeB?: string;
}

// biome-ignore lint/suspicious/noExplicitAny: Rapier types from dynamically loaded module
export type RapierWorld = any;
// biome-ignore lint/suspicious/noExplicitAny: Rapier types from dynamically loaded module
export type RapierEventQueue = any;
// biome-ignore lint/suspicious/noExplicitAny: Rapier types from dynamically loaded module
export type RapierRigidBody = any;

export function isolationKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

export const toRapierVec3 = (v: ArrayLike<number>) => ({
  x: v[0] ?? 0,
  y: v[1] ?? 0,
  z: v[2] ?? 0,
});

export const toRapierQuat = (q: ArrayLike<number>) => ({
  x: q[0] ?? 0,
  y: q[1] ?? 0,
  z: q[2] ?? 0,
  w: q[3] ?? 1,
});

export const fromRapierVec3 = (v: { x: number; y: number; z: number }): PhysicsVector =>
  Object.freeze([v.x, v.y, v.z]);

export const fromRapierQuat = (q: {
  x: number;
  y: number;
  z: number;
  w: number;
}): PhysicsQuaternion => Object.freeze([q.x, q.y, q.z, q.w]);

export const isFiniteVec3 = (v: readonly number[] | Float32Array): boolean =>
  v.length === 3 && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);

export const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

export const isMeshColliderShape = (shape: number | undefined): boolean =>
  shape === ColliderShapeValue.convexHull || shape === ColliderShapeValue.trimesh;

export const isValidU32Mask = (value: number): boolean =>
  Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

export const groupsMatchMask = (groups: number, filterMask: number): boolean =>
  ((groups >>> 16) & filterMask & 0xffff) !== 0 && ((filterMask >>> 16) & groups & 0xffff) !== 0;

export function rotateVecByQuat(
  out: [number, number, number],
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  x: number,
  y: number,
  z: number,
): void {
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  out[0] = x + qw * tx + qy * tz - qz * ty;
  out[1] = y + qw * ty + qz * tx - qx * tz;
  out[2] = z + qw * tz + qx * ty - qy * tx;
}

export function applyExplicitMass(
  body: RapierRigidBody,
  props: Extract<PhysicsMassProperties, { mode: 'explicit' }>,
): void {
  body.setAdditionalMassProperties(
    props.mass,
    toRapierVec3(props.centerOfMass),
    toRapierVec3(props.principalInertia),
    toRapierQuat(props.principalInertiaLocalFrame ?? [0, 0, 0, 1]),
    true,
  );
  // Rapier defers additional mass updates. Refresh immediately so COM queries stay exact.
  body.recomputeMassPropertiesFromColliders();
}

export function readBodyDynamics(
  body: RapierRigidBody,
  entity: number,
  generation: number,
  completedStep: number,
  nextFixedStep: number,
): PhysicsBodyDynamics {
  return Object.freeze({
    entity,
    generation,
    completedStep,
    nextFixedStep,
    massKg: body.mass(),
    positionM: fromRapierVec3(body.translation()),
    rotation: fromRapierQuat(body.rotation()),
    centerOfMassM: fromRapierVec3(body.worldCom()),
    localCenterOfMassM: fromRapierVec3(body.localCom()),
    linearVelocityMps: fromRapierVec3(body.linvel()),
    angularVelocityRadps: fromRapierVec3(body.angvel()),
    principalInertiaKgM2: fromRapierVec3(body.principalInertia()),
    principalInertiaLocalRotation: fromRapierQuat(body.principalInertiaLocalFrame()),
  });
}

const FXQR_FIRST_PAYLOAD_OFFSET = 24;

export function castFxp1RayHit(
  raw: Fxp1World,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  maxDist: number,
  filterMask: number | undefined,
  excludeUserData: number | undefined,
): RaycastHit | undefined {
  const entity = raw._queryRaycastRaw(
    ox,
    oy,
    oz,
    dx,
    dy,
    dz,
    maxDist,
    true,
    undefined,
    filterMask,
    excludeUserData,
  );
  if (entity === undefined) return undefined;
  const v = raw.queryReader.view;
  const p = FXQR_FIRST_PAYLOAD_OFFSET;
  const dirLen = Math.hypot(dx, dy, dz);
  const t = v.getFloat32(p + 12, true) * (1 / dirLen);
  return {
    entity,
    point: vec3.create(ox + dx * t, oy + dy * t, oz + dz * t),
    normal: vec3.create(
      v.getFloat32(p + 28, true),
      v.getFloat32(p + 32, true),
      v.getFloat32(p + 36, true),
    ),
    timeOfImpact: t,
  };
}

export function castNativeRay(
  rapierModule: Rapier3DModule,
  raw: RapierWorld,
  origin: Vec3 | PhysicsVector,
  direction: Vec3 | PhysicsVector,
  maxDist: number,
  filterMask?: number,
  predicate?: (collider: RapierCollider) => boolean,
): RaycastHit | undefined {
  const ox = origin[0] ?? 0;
  const oy = origin[1] ?? 0;
  const oz = origin[2] ?? 0;
  const dx = direction[0] ?? 0;
  const dy = direction[1] ?? 0;
  const dz = direction[2] ?? 0;
  if (isFxp1World(raw) && predicate === undefined) {
    return castFxp1RayHit(raw, ox, oy, oz, dx, dy, dz, maxDist, filterMask, undefined);
  }
  const ray =
    raw.isFxp1World === true
      ? { origin: { x: ox, y: oy, z: oz }, dir: { x: dx, y: dy, z: dz } }
      : new rapierModule.Ray({ x: ox, y: oy, z: oz }, { x: dx, y: dy, z: dz });
  const hit = raw.castRayAndGetNormal(
    ray,
    maxDist,
    true,
    undefined,
    filterMask,
    undefined,
    undefined,
    predicate,
  ) as {
    collider: { parent(): { userData: number } | null };
    timeOfImpact: number;
    normal: { x: number; y: number; z: number };
  } | null;
  if (hit === null) return undefined;
  const t = hit.timeOfImpact;
  return {
    entity: hit.collider.parent()?.userData ?? 0,
    point: vec3.create(ox + dx * t, oy + dy * t, oz + dz * t),
    normal: vec3.create(hit.normal.x, hit.normal.y, hit.normal.z),
    timeOfImpact: t,
  };
}
