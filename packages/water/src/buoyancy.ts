// ForgeaX TypeScript implementation of Buoyancy physics simulation:
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Public/BuoyancyTypes.h:16-371
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Public/BuoyancyComponentSimulation.h:11-611
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/BuoyancyComponent.cpp:136-787
//   - Engine/Source/Runtime/Engine/Private/PhysicsEngine/SimpleSuspension.cpp:8-12,47-359
//
// Coordinate & Unit System:
//   - SI metric units: meters (m), m/s, m/s^2, Newtons (N), N*m, kg, kg*m^2, rad/s (cm * 0.01).
//   - ForgeaX right-handed Y-up basis: +X right, +Y up, -Z forward.

import { err, ok, type Result, type WaterQuat } from '@forgeax/engine-types';
import { UE_SMALL_NUMBER } from './body-spline.js';
import { requireWaterValue, type Vec3, type WaterBodyType, WaterQueryFlags } from './contracts.js';
import {
  clampScalar,
  freezeVec3,
  vec3Add,
  vec3Cross,
  vec3Dot,
  vec3Scale,
  vec3Sub,
} from './internal-math.js';
import {
  querySolverSafeWaterBody,
  type SolverSafeWaterBodyCandidate,
  sortWaterCandidatesByOverlapPriority,
} from './physics-candidate.js';
import { evaluateWaterSplineWorldAtKey, getWaterSplineKeyFast } from './query-spline.js';

/**  FSphericalPontoon::Radius = 100.f cm -> 1.0 m (BuoyancyTypes.h:96). */
export const WATER_DEFAULT_PONTOON_RADIUS_M = 1.0;

/**  BuoyancyComponentSimulation.h:399 & BuoyancyComponent.cpp:460 — PontoonBottom - Up * 100 cm -> 1.0 m. */
export const WATER_BUOYANCY_QUERY_PROBE_OFFSET_M = 1.0;

/**  BuoyancyComponentSimulation.h:397 — DefaultHeight = -100000.f cm -> -1000.0 m. */
export const WATER_BUOYANCY_DEFAULT_DRY_HEIGHT_M = -1000.0;

/**  FSphericalPontoon::WaterHeight = -10000.f cm -> -100.0 m (BuoyancyTypes.h:102). */
const INITIAL_PONTOON_WATER_HEIGHT_M = -100.0;

/**  SimpleSuspension.cpp:8 — SUSPENSION_SMALL_NUMBER = 1.e-10 (in cm^2 / cm^4 mass-frame units). */
const SUSPENSION_SMALL_NUMBER = 1e-10;

/**  SimpleSuspension.cpp:11 — SUSPENSION_ALIGNMENT_TOLERANCE = 0.1 (in cm units -> 0.001 m). */
const SUSPENSION_ALIGNMENT_TOLERANCE_CM = 0.1;

const M_TO_CM = 100.0;
const CM_TO_M = 0.01;
const MPS_TO_KMH = 3.6;
const RAD_TO_DEG = 180.0 / Math.PI;
const UP_VEC3: Vec3 = Object.freeze([0.0, 1.0, 0.0]);
const RIGHT_VEC3: Vec3 = Object.freeze([1.0, 0.0, 0.0]);
/** ForgeaX RH Y-up canonical forward axis is -Z (packages/math/src/quat.ts:55-56, 719-734). */
const FORWARD_VEC3: Vec3 = Object.freeze([0.0, 0.0, -1.0]);
const ZERO_VEC3: Vec3 = Object.freeze([0.0, 0.0, 0.0]);
const IDENTITY_QUAT: WaterQuat = Object.freeze([0.0, 0.0, 0.0, 1.0]);

/**
 * SI metric defaults for `FBuoyancyData` (`BuoyancyTypes.h:178-312`), matching every
 * field name of `WaterPontoonSet` (`packages/water/src/scene/components.ts:160-190`).
 *
 * Key dimensional conversions from C++:
 *   - `BuoyancyCoefficient = 0.1f` (Chaos force / cm^3) -> `0.1 * 1e6 * 0.01 = 1000 N/m^3`
 *   - `BuoyancyDamp = 1000.f` (Chaos force / (cm/s)) -> `1000 * 100 * 0.01 = 1000 N/(m/s)`
 *   - `BuoyancyDamp2 = 1.f` (Chaos force / (cm/s)^2) -> `1.0 * 1e4 * 0.01 = 100 N/(m/s)^2`
 *   - `BuoyancyRampMinVelocity = 20.f` km/h -> `20 / 3.6 m/s`
 *   - `BuoyancyRampMaxVelocity = 50.f` km/h -> `50 / 3.6 m/s`
 *   - `MaxBuoyantForce = 5000000.f` (kg*cm/s^2) -> `50000 N`
 *   - `WaterShorePushFactor = 0.3f` (cm/s) -> `0.003 m/s` (`riverShoreFactor = 0.003`)
 *   - `RiverTraversalPathWidth = 300.0f` cm -> `3.0 m`
 *   - `MaxShorePushForce = 300.0f` (cm/s^2) -> `3.0 m/s^2`
 *   - `MaxWaterForce = 10000.f` (cm/s^2) -> `100.0 m/s^2`
 *   - `MaxDragSpeed = 15.f` km/h -> `15 / 3.6 m/s`
 */
export const WATER_BUOYANCY_DEFAULTS = Object.freeze({
  buoyancyCoefficientNPerM3: 1000.0,
  dampingNPerMps: 1000.0,
  dampingNPerMpsSquared: 100.0,
  rampMinSpeedMps: 20.0 / MPS_TO_KMH,
  rampMaxSpeedMps: 50.0 / MPS_TO_KMH,
  rampMax: 1.0,
  maxBuoyantForceN: 50000.0,
  centerPontoonsOnCOM: true,
  riverVelocityStrength: 0.01,
  riverShoreFactor: 0.003,
  maxRiverAccelerationMps2: 100.0,
  riverTraversalPathWidthM: 3.0,
  maxLateralAccelerationMps2: 3.0,
  allowFastUpstream: false,
  alwaysAllowLateralPush: false,
  velocityPontoonIndex: 0,
  applyRiverForces: true,
  applyDownstreamAngularRotation: false,
  downstreamAxisOfRotation: ZERO_VEC3,
  downstreamRotationStrength: 0.05,
  downstreamRotationStiffness: 20.0,
  downstreamRotationAngularDamping: 5.0,
  downstreamMaxAcceleration: 10.0,
  applyDrag: false,
  linearDragCoefficient: 20.0,
  quadraticDragCoefficient: 0.01,
  maxDragSpeedMps: 15.0 / MPS_TO_KMH,
  angularDragPerSecond: 1.0,
});

export interface WaterBuoyancySettings {
  readonly buoyancyCoefficientNPerM3: number;
  readonly dampingNPerMps: number;
  readonly dampingNPerMpsSquared: number;
  readonly rampMinSpeedMps: number;
  readonly rampMaxSpeedMps: number;
  readonly rampMax: number;
  readonly maxBuoyantForceN: number;
  readonly centerPontoonsOnCOM: boolean;
  readonly riverVelocityStrength: number;
  readonly riverShoreFactor: number;
  readonly maxRiverAccelerationMps2: number;
  readonly riverTraversalPathWidthM: number;
  readonly maxLateralAccelerationMps2: number;
  readonly allowFastUpstream: boolean;
  readonly alwaysAllowLateralPush: boolean;
  readonly velocityPontoonIndex: number;
  readonly applyRiverForces: boolean;
  readonly applyDownstreamAngularRotation: boolean;
  readonly downstreamAxisOfRotation: Vec3;
  readonly downstreamRotationStrength: number;
  readonly downstreamRotationStiffness: number;
  readonly downstreamRotationAngularDamping: number;
  readonly downstreamMaxAcceleration: number;
  readonly applyDrag: boolean;
  readonly linearDragCoefficient: number;
  readonly quadraticDragCoefficient: number;
  readonly maxDragSpeedMps: number;
  readonly angularDragPerSecond: number;
}

/**
 * Implementation of `FSphericalPontoon` (`BuoyancyTypes.h:17-118`).
 * Each pontoon independently tracks `useCenterSocket` (`bUseCenterSocket`), `relativeLocationM`,
 * `socketLocalLocationM` / `socketWorldLocationM`, `offsetM`, `radiusM`, `fxEnabled`,
 * `pontoonCoefficient`, and per-river cached spline segments.
 */
export interface WaterPontoon {
  readonly id: string;
  readonly index: number;
  readonly centerSocket?: string | undefined;
  readonly socketEntity?: number | undefined;
  readonly useCenterSocket: boolean;
  readonly relativeLocationM: Vec3;
  readonly socketLocalLocationM?: Vec3 | undefined;
  readonly socketLocalRotation?: WaterQuat | undefined;
  readonly socketWorldLocationM?: Vec3 | undefined;
  readonly socketWorldRotation?: WaterQuat | undefined;
  readonly offsetM: Vec3;
  readonly radiusM: number;
  readonly enabled: boolean;
  readonly fxEnabled: boolean;
  readonly coefficient?: number | undefined;
  readonly previouslyInWater?: boolean | undefined;
  readonly splineSegmentCache?: Map<string, number> | undefined;
}

export interface CreateSphericalPontoonInput {
  readonly id?: string | undefined;
  readonly index?: number | undefined;
  readonly centerSocket?: string | undefined;
  readonly socketEntity?: number | undefined;
  readonly useCenterSocket?: boolean | undefined;
  readonly relativeLocationM?: Vec3 | undefined;
  readonly socketLocalLocationM?: Vec3 | undefined;
  readonly socketLocalRotation?: WaterQuat | undefined;
  readonly socketWorldLocationM?: Vec3 | undefined;
  readonly socketWorldRotation?: WaterQuat | undefined;
  readonly offsetM?: Vec3 | undefined;
  readonly radiusM?: number | undefined;
  readonly enabled?: boolean | undefined;
  readonly fxEnabled?: boolean | undefined;
  readonly coefficient?: number | undefined;
  readonly previouslyInWater?: boolean | undefined;
  readonly splineSegmentCache?: Map<string, number> | undefined;
}

export interface WaterPontoonCoefficientPoint {
  readonly index: number;
  readonly enabled: boolean;
  readonly useCenterSocket: boolean;
  readonly localLocationM: Vec3;
  readonly fallbackCoefficient?: number | undefined;
}

export interface WaterPontoonCoefficientDiagnostic {
  readonly reason:
    | 'no-enabled-pontoons'
    | 'non-positive-total-mass'
    | 'singular-axis-determinant'
    | 'singular-planar-determinant'
    | 'center-of-mass-outside-support';
  readonly message: string;
}

export interface WaterPontoonCoefficients {
  readonly configurationMask: number;
  readonly valid: boolean;
  readonly coefficients: readonly number[];
  readonly diagnostic?: WaterPontoonCoefficientDiagnostic | undefined;
}

export interface WaterBuoyancyCandidateTrace {
  readonly bodyGuid: string;
  readonly bodyType: WaterBodyType;
  readonly waterBodyIndex: number;
  readonly overlapMaterialPriority: number;
  readonly splineInputKey?: number | undefined;
  readonly excluded: boolean;
  readonly inWater: boolean;
  readonly queryImmersionDepthM: number;
  readonly waterHeightM: number;
}

export type WaterPontoonContact =
  | Readonly<{ kind: 'none' }>
  | Readonly<{
      kind: 'water-plane-intersection';
      positionM: Vec3;
      normalYUp: Vec3;
      radiusM: number;
      immersionDepthM: number;
      relativeVelocityMps: Vec3;
    }>;

export interface WaterPontoonTrace {
  readonly id: string;
  readonly index: number;
  readonly enabled: boolean;
  readonly useCenterSocket: boolean;
  readonly radiusM: number;
  readonly coefficient: number;
  readonly centerLocationM: Vec3;
  readonly socketRotation: WaterQuat;
  readonly waterHeightM: number;
  readonly waterDepthM: number;
  readonly immersionDepthM: number;
  readonly submergedVolumeM3: number;
  readonly inWater: boolean;
  readonly enteredWater: boolean;
  readonly exitedWater: boolean;
  readonly localForceN: Vec3;
  readonly waterPlaneLocationM: Vec3;
  readonly waterPlaneNormalYUp: Vec3;
  readonly waterSurfacePositionM: Vec3;
  readonly waterVelocityMps: Vec3;
  readonly waterBodyIndex: number;
  readonly waterBodyGuid?: string | undefined;
  readonly waterBodyType?: WaterBodyType | undefined;
  readonly splineInputKey?: number | undefined;
  readonly contact: WaterPontoonContact;
  readonly candidates: readonly WaterBuoyancyCandidateTrace[];
}

export type WaterBuoyancyForceKind = 'pontoon-buoyancy' | 'linear-drag' | 'river-force';

export interface WaterBuoyancyForceEvent {
  readonly rootEntity: number;
  readonly physicsStep: number;
  readonly kind: WaterBuoyancyForceKind;
  readonly forceN: Vec3;
  readonly pointM: Vec3;
  readonly pontoonId?: string | undefined;
  readonly pontoonIndex?: number | undefined;
  readonly waterBodyGuid?: string | undefined;
}

export interface WaterSplashWakeEvent {
  readonly rootEntity: number;
  readonly pontoonId: string;
  readonly pontoonIndex: number;
  readonly phase: 'entered' | 'exited';
  readonly sourcePhysicsStep: number;
  readonly waterBodyGuid?: string | undefined;
  readonly waterBodyIndex: number;
  readonly waterHeightM: number;
  readonly immersionDepthM: number;
  readonly contact: WaterPontoonContact;
}

export type WaterBuoyancyErrorCode =
  | 'buoyancy-physics-unsupported'
  | 'buoyancy-invalid-input'
  | 'buoyancy-body-missing'
  | 'buoyancy-candidate-rejected'
  | 'buoyancy-force-rejected';

export interface WaterBuoyancyErrorDetail {
  readonly entity?: number | undefined;
  readonly field?: string | undefined;
  readonly reason?: string | undefined;
  readonly actual?: unknown;
}

export interface WaterBuoyancyError {
  readonly code: WaterBuoyancyErrorCode;
  readonly expected: string;
  readonly hint: string;
  readonly detail?: WaterBuoyancyErrorDetail | undefined;
}

export type WaterBuoyancyFailure = WaterBuoyancyError;

export interface WaterBuoyancyStep {
  readonly rootEntity: number;
  readonly physicsStep: number;
  readonly deltaSeconds: number;
  readonly waveReferenceTimeSeconds: number;
  readonly inWaterBody: boolean;
  readonly numPontoonsInWater: number;
  readonly riverPontoonIndex: number;
  readonly forwardDir: Vec3;
  readonly rightDir: Vec3;
  readonly upDir: Vec3;
  readonly forwardSpeedMps: number;
  readonly forwardSpeedKmh: number;
  readonly rightSpeedMps: number;
  readonly linearDragForceN: Vec3;
  readonly angularDragTorqueNm: Vec3;
  readonly riverForceN: Vec3;
  readonly downstreamTorqueNm: Vec3;
  readonly totalTorqueNm: Vec3;
  readonly sleeping: boolean;
  readonly coefficients: WaterPontoonCoefficients;
  readonly pontoons: readonly WaterPontoonTrace[];
  readonly forceEvents: readonly WaterBuoyancyForceEvent[];
  readonly splashWakeEvents: readonly WaterSplashWakeEvent[];
}

export interface WaterBuoyancyRigidBodyState {
  readonly rootEntity: number;
  readonly physicsStep: number;
  readonly massKg: number;
  readonly positionM: Vec3;
  readonly rotation: WaterQuat;
  readonly scale?: Vec3 | undefined;
  readonly worldCenterOfMassM: Vec3;
  readonly localCenterOfMassM: Vec3;
  readonly linearVelocityMps: Vec3;
  readonly angularVelocityRadps: Vec3;
  readonly principalInertiaKgM2: Vec3;
  readonly principalInertiaLocalRotation?: WaterQuat | undefined;
  readonly sleeping?: boolean | undefined;
}

export interface WaterBuoyancyStepInput {
  readonly deltaSeconds: number;
  readonly waveReferenceTimeSeconds: number;
  readonly body: WaterBuoyancyRigidBodyState;
  readonly settings?: Partial<WaterBuoyancySettings> | undefined;
  readonly pontoons: readonly WaterPontoon[];
  readonly candidates: readonly SolverSafeWaterBodyCandidate[];
  readonly includeWaves?: boolean | undefined;
  readonly coefficientCache?: WaterBuoyancyCoefficientCache | undefined;
}

function isFiniteVec3(vec: Vec3): boolean {
  return Number.isFinite(vec[0]) && Number.isFinite(vec[1]) && Number.isFinite(vec[2]);
}

function isFiniteQuat(q: WaterQuat): boolean {
  return (
    Number.isFinite(q[0]) && Number.isFinite(q[1]) && Number.isFinite(q[2]) && Number.isFinite(q[3])
  );
}

function vec3SafeNormal(v: Vec3): Vec3 {
  const sq = v[0] * v[0] + v[1] * v[1] + v[2] * v[2];
  if (!(sq > UE_SMALL_NUMBER)) return ZERO_VEC3;
  const inv = 1.0 / Math.sqrt(sq);
  return [v[0] * inv, v[1] * inv, v[2] * inv];
}

function vec3SafeNormalXZ(v: Vec3): Vec3 {
  const sq = v[0] * v[0] + v[2] * v[2];
  if (!(sq > UE_SMALL_NUMBER)) return ZERO_VEC3;
  const inv = 1.0 / Math.sqrt(sq);
  return [v[0] * inv, 0.0, v[2] * inv];
}

/**
 * 1:1 `FVector::GetClampedToSize(Min, Max)`: for `Max >= 0`, clamps vector length to `<= Max`.
 */
function clampVectorMagnitude(v: Vec3, maxMagnitude: number): Vec3 {
  const limit = Math.max(0.0, Math.abs(maxMagnitude));
  if (limit <= 0.0) return ZERO_VEC3;
  const len = Math.hypot(v[0], v[1], v[2]);
  if (!(len > limit) || !(len > UE_SMALL_NUMBER)) return v;
  const scale = limit / len;
  return [v[0] * scale, v[1] * scale, v[2] * scale];
}

function normalizeQuat(q: WaterQuat): WaterQuat {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!(len > UE_SMALL_NUMBER)) return IDENTITY_QUAT;
  const inv = 1.0 / len;
  return [q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv];
}

function multiplyQuat(left: WaterQuat, right: WaterQuat): WaterQuat {
  const [ax, ay, az, aw] = left;
  const [bx, by, bz, bw] = right;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

function conjugateQuat(q: WaterQuat): WaterQuat {
  return [-q[0], -q[1], -q[2], q[3]];
}

/**
 * Rotates a 3D vector by an `(x, y, z, w)` quaternion.
 */
export function rotateWaterVector(rotationQuat: WaterQuat, vector: Vec3): Vec3 {
  const [qx, qy, qz, qw] = normalizeQuat(rotationQuat);
  const uvX = qy * vector[2] - qz * vector[1];
  const uvY = qz * vector[0] - qx * vector[2];
  const uvZ = qx * vector[1] - qy * vector[0];

  const uuvX = qy * uvZ - qz * uvY;
  const uuvY = qz * uvX - qx * uvZ;
  const uuvZ = qx * uvY - qy * uvX;

  return freezeVec3(
    vector[0] + 2.0 * (qw * uvX + uuvX),
    vector[1] + 2.0 * (qw * uvY + uuvY),
    vector[2] + 2.0 * (qw * uvZ + uuvZ),
  );
}

/**
 * Semantic constructor for `FSphericalPontoon` (`BuoyancyTypes.h:94-117`).
 * Default radius is `100.f cm -> 1.0 m`; `bUseCenterSocket` is resolved independently per pontoon.
 */
function resolvePontoonOptionalSocketFields(
  input: CreateSphericalPontoonInput,
): Partial<
  Pick<
    WaterPontoon,
    | 'centerSocket'
    | 'socketEntity'
    | 'socketLocalLocationM'
    | 'socketLocalRotation'
    | 'socketWorldLocationM'
    | 'socketWorldRotation'
  >
> {
  return {
    ...(input.centerSocket !== undefined ? { centerSocket: input.centerSocket } : {}),
    ...(input.socketEntity !== undefined ? { socketEntity: input.socketEntity } : {}),
    ...(input.socketLocalLocationM !== undefined
      ? {
          socketLocalLocationM: freezeVec3(
            input.socketLocalLocationM[0],
            input.socketLocalLocationM[1],
            input.socketLocalLocationM[2],
          ),
        }
      : {}),
    ...(input.socketLocalRotation !== undefined
      ? { socketLocalRotation: normalizeQuat(input.socketLocalRotation) }
      : {}),
    ...(input.socketWorldLocationM !== undefined
      ? {
          socketWorldLocationM: freezeVec3(
            input.socketWorldLocationM[0],
            input.socketWorldLocationM[1],
            input.socketWorldLocationM[2],
          ),
        }
      : {}),
    ...(input.socketWorldRotation !== undefined
      ? { socketWorldRotation: normalizeQuat(input.socketWorldRotation) }
      : {}),
  };
}

function resolvePontoonOptionalStateFields(
  input: CreateSphericalPontoonInput,
): Partial<Pick<WaterPontoon, 'coefficient' | 'previouslyInWater' | 'splineSegmentCache'>> {
  return {
    ...(input.coefficient !== undefined ? { coefficient: input.coefficient } : {}),
    ...(input.previouslyInWater !== undefined
      ? { previouslyInWater: input.previouslyInWater }
      : {}),
    ...(input.splineSegmentCache !== undefined
      ? { splineSegmentCache: input.splineSegmentCache }
      : {}),
  };
}

export function createSphericalPontoon(input: CreateSphericalPontoonInput = {}): WaterPontoon {
  const index = Math.max(0, Math.trunc(input.index ?? 0));
  const id = input.id ?? input.centerSocket ?? `pontoon-${index}`;
  const hasNamedSocket =
    Boolean(input.centerSocket && input.centerSocket.length > 0) ||
    Boolean(input.socketEntity !== undefined && input.socketEntity > 0);
  const relativeLocationM = input.relativeLocationM
    ? freezeVec3(input.relativeLocationM[0], input.relativeLocationM[1], input.relativeLocationM[2])
    : ZERO_VEC3;
  const offsetM = input.offsetM
    ? freezeVec3(input.offsetM[0], input.offsetM[1], input.offsetM[2])
    : ZERO_VEC3;

  return Object.freeze({
    id,
    index,
    useCenterSocket: input.useCenterSocket ?? hasNamedSocket,
    relativeLocationM,
    offsetM,
    radiusM: Math.max(0.0, input.radiusM ?? WATER_DEFAULT_PONTOON_RADIUS_M),
    enabled: input.enabled ?? true,
    fxEnabled: input.fxEnabled ?? true,
    ...resolvePontoonOptionalSocketFields(input),
    ...resolvePontoonOptionalStateFields(input),
  });
}

/**
 * 1:1 spherical cap submerged volume `(pi / 3) * h^2 * (3R - h)` for `h = Clamp(immersion, 0, 2R)`
 * (`BuoyancyComponent.cpp:340-347`, `BuoyancyComponentSimulation.h:310-318`).
 */
export function sphericalCapVolumeM3(radiusM: number, immersionDepthM: number): number {
  if (!(radiusM > 0.0) || !(immersionDepthM > 0.0)) {
    return 0.0;
  }
  const subDiff = clampScalar(immersionDepthM, 0.0, 2.0 * radiusM);
  return (Math.PI / 3.0) * subDiff * subDiff * (3.0 * radiusM - subDiff);
}

/**
 * 1:1 `TParticleUtilities::GetWorldInertia(Body) * TorqueRadians`
 * (`BuoyancyComponentSimulation.h:559-565`): maps world-space angular acceleration (`rad/s^2`)
 * through the oriented principal inertia tensor `R * diag(Ix, Iy, Iz) * R^T` into SI torque (`N*m`).
 */
export function waterWorldInertiaTorque(
  angularAccelerationRadps2: Vec3,
  principalInertiaKgM2: Vec3,
  bodyRotationQuat: WaterQuat,
  principalInertiaLocalRotationQuat: WaterQuat = IDENTITY_QUAT,
): Vec3 {
  const inertiaFrameWorld = normalizeQuat(
    multiplyQuat(normalizeQuat(bodyRotationQuat), normalizeQuat(principalInertiaLocalRotationQuat)),
  );
  const localAlpha = rotateWaterVector(conjugateQuat(inertiaFrameWorld), angularAccelerationRadps2);
  const localTorque: Vec3 = [
    localAlpha[0] * Math.max(0.0, principalInertiaKgM2[0]),
    localAlpha[1] * Math.max(0.0, principalInertiaKgM2[1]),
    localAlpha[2] * Math.max(0.0, principalInertiaKgM2[2]),
  ];
  return rotateWaterVector(inertiaFrameWorld, localTorque);
}

/**
 * Computes the water-plane intersection contact for splash / shallow-water impact forwarding.
 */
export function waterPontoonContact(input: {
  readonly centerLocationM: Vec3;
  readonly radiusM: number;
  readonly inWater: boolean;
  readonly waterHeightM: number;
  readonly immersionDepthM: number;
  readonly waterPlaneNormalYUp: Vec3;
  readonly waterVelocityMps: Vec3;
  readonly bodyWorldCenterOfMassM: Vec3;
  readonly bodyLinearVelocityMps: Vec3;
  readonly bodyAngularVelocityRadps: Vec3;
}): WaterPontoonContact {
  if (!input.inWater || !(input.radiusM > 0.0) || !Number.isFinite(input.waterHeightM)) {
    return Object.freeze({ kind: 'none' });
  }

  const contactPos = freezeVec3(
    input.centerLocationM[0],
    input.waterHeightM,
    input.centerLocationM[2],
  );
  const dy = input.waterHeightM - input.centerLocationM[1];
  const crossSectionSq = input.radiusM * input.radiusM - dy * dy;
  const effectiveRadiusM =
    crossSectionSq > UE_SMALL_NUMBER
      ? Math.max(Math.sqrt(crossSectionSq), 0.25 * input.radiusM)
      : input.radiusM;

  const leverArm = vec3Sub(contactPos, input.bodyWorldCenterOfMassM);
  const pointVelocity = vec3Add(
    input.bodyLinearVelocityMps,
    vec3Cross(input.bodyAngularVelocityRadps, leverArm),
  );
  const relativeVelocity = vec3Sub(pointVelocity, input.waterVelocityMps);

  return Object.freeze({
    kind: 'water-plane-intersection',
    positionM: contactPos,
    normalYUp: freezeVec3(
      input.waterPlaneNormalYUp[0],
      input.waterPlaneNormalYUp[1],
      input.waterPlaneNormalYUp[2],
    ),
    radiusM: effectiveRadiusM,
    immersionDepthM: input.immersionDepthM,
    relativeVelocityMps: freezeVec3(relativeVelocity[0], relativeVelocity[1], relativeVelocity[2]),
  });
}

/**
 * 1:1 `FSimpleSuspensionHelpers::ComputeSingleAxisLambda` (`SimpleSuspension.cpp:47-74`).
 * Returns `false` directly when `abs(DetLL) <= SUSPENSION_SMALL_NUMBER` — zero fabricated slope!
 */
function computeSingleAxisLambda(
  axisDot: number,
  sumAxis: number,
  count: number,
  lambdas: [number, number],
): boolean {
  const detLL = axisDot * count - sumAxis * sumAxis;
  if (Math.abs(detLL) <= SUSPENSION_SMALL_NUMBER) {
    return false;
  }
  const lambdaB0 = lambdas[0];
  const lambdaB1 = lambdas[1];
  const detLLInv = 1.0 / detLL;
  lambdas[0] = count * detLLInv * lambdaB0 - sumAxis * detLLInv * lambdaB1;
  lambdas[1] = -sumAxis * detLLInv * lambdaB0 + axisDot * detLLInv * lambdaB1;
  return true;
}

/**
 * 1:1 `FSimpleSuspensionHelpers::ComputeSprungMasses` (`SimpleSuspension.cpp:76-359`) adapted to
 * ForgeaX RH Y-up (gravity along `-Y`, horizontal support plane `(X, Z)`).
 * Positions are scaled to `cm` internally so all determinant and alignment tolerances
 * (`0.1 cm`, `1e-10`, `1e-8`) remain 100% scale-exact while mass fractions are dimensionless.
 */
function computeSprungMassesXZ(
  massSpringPositionsM: readonly (readonly [number, number])[],
  totalMass: number,
): Readonly<{
  ok: boolean;
  masses: readonly number[];
  diagnostic?: WaterPontoonCoefficientDiagnostic;
}> {
  const count = massSpringPositionsM.length;
  if (count === 0) {
    return {
      ok: false,
      masses: [],
      diagnostic: {
        reason: 'no-enabled-pontoons',
        message: 'Must have at least one spring to compute sprung masses.',
      },
    };
  }
  if (!(totalMass > UE_SMALL_NUMBER)) {
    return {
      ok: false,
      masses: new Array<number>(count).fill(0.0),
      diagnostic: {
        reason: 'non-positive-total-mass',
        message: 'Total mass must be greater than zero to compute sprung masses.',
      },
    };
  }

  if (count === 1) {
    return { ok: true, masses: [totalMass] };
  }

  if (count === 2) {
    const p0 = requireWaterValue(massSpringPositionsM[0]);
    const p1 = requireWaterValue(massSpringPositionsM[1]);
    const ax = p0[0] * M_TO_CM;
    const az = p0[1] * M_TO_CM;
    const diffX = p1[0] * M_TO_CM - ax;
    const diffZ = p1[1] * M_TO_CM - az;
    const dist = Math.hypot(diffX, diffZ);
    if (dist <= UE_SMALL_NUMBER) {
      return { ok: true, masses: [totalMass * 0.5, totalMass * 0.5] };
    }
    const distInv = 1.0 / dist;
    const dirX = diffX * distInv;
    const dirZ = diffZ * distInv;
    const dirDotA = dirX * ax + dirZ * az;
    const m0 = -totalMass * dirDotA * distInv;
    const m1 = totalMass - m0;
    if (m0 >= 0.0 && m1 >= 0.0) {
      return { ok: true, masses: [m0, m1] };
    }
    return {
      ok: false,
      masses: [m0, m1],
      diagnostic: {
        reason: 'center-of-mass-outside-support',
        message:
          'Spring configuration is invalid! Please make sure the center of mass is located between the springs.',
      },
    };
  }

  const averageMass = totalMass / count;
  let sumX = 0.0;
  let sumZ = 0.0;
  let xDotX = 0.0;
  let zDotZ = 0.0;
  let xDotZ = 0.0;
  let alignedX = true;
  let alignedZ = true;
  const firstX = requireWaterValue(massSpringPositionsM[0])[0] * M_TO_CM;
  const firstZ = requireWaterValue(massSpringPositionsM[0])[1] * M_TO_CM;

  for (let i = 0; i < count; i++) {
    const pos = requireWaterValue(massSpringPositionsM[i]);
    const x = pos[0] * M_TO_CM;
    const z = pos[1] * M_TO_CM;
    sumX += x;
    sumZ += z;
    xDotX += x * x;
    zDotZ += z * z;
    xDotZ += x * z;
    if (Math.abs(x - firstX) > SUSPENSION_ALIGNMENT_TOLERANCE_CM) alignedX = false;
    if (Math.abs(z - firstZ) > SUSPENSION_ALIGNMENT_TOLERANCE_CM) alignedZ = false;
  }

  let lambda0 = 0.0;
  let lambda1 = 0.0;
  let lambda2 = 0.0;
  const lambdaB0 = 2.0 * averageMass * sumX;
  const lambdaB1 = 2.0 * averageMass * sumZ;
  const lambdaB2 = 2.0 * averageMass * count - 2.0 * totalMass;

  if (alignedZ) {
    const lambdas: [number, number] = [lambdaB0, lambdaB2];
    if (!computeSingleAxisLambda(xDotX, sumX, count, lambdas)) {
      return {
        ok: false,
        masses: new Array<number>(count).fill(0.0),
        diagnostic: {
          reason: 'singular-axis-determinant',
          message:
            'Spring configuration is invalid! Please make sure no two springs are at the same location.',
        },
      };
    }
    lambda0 = lambdas[0];
    lambda2 = lambdas[1];
  } else if (alignedX) {
    const lambdas: [number, number] = [lambdaB1, lambdaB2];
    if (!computeSingleAxisLambda(zDotZ, sumZ, count, lambdas)) {
      return {
        ok: false,
        masses: new Array<number>(count).fill(0.0),
        diagnostic: {
          reason: 'singular-axis-determinant',
          message:
            'Spring configuration is invalid! Please make sure no two springs are at the same location.',
        },
      };
    }
    lambda1 = lambdas[0];
    lambda2 = lambdas[1];
  } else {
    const detLL =
      xDotX * zDotZ * count +
      2.0 * xDotZ * sumX * sumZ -
      zDotZ * sumX * sumX -
      xDotX * sumZ * sumZ -
      xDotZ * xDotZ * count;
    if (Math.abs(detLL) <= SUSPENSION_SMALL_NUMBER) {
      return {
        ok: false,
        masses: new Array<number>(count).fill(0.0),
        diagnostic: {
          reason: 'singular-planar-determinant',
          message:
            'Spring configuration is invalid! Please make sure no two springs are at the same location.',
        },
      };
    }
    const detLLInv = 1.0 / detLL;
    const inv00 = (count * zDotZ - sumZ * sumZ) * detLLInv;
    const inv01 = (sumX * sumZ - count * xDotZ) * detLLInv;
    const inv02 = (sumZ * xDotZ - sumX * zDotZ) * detLLInv;
    const inv11 = (count * xDotX - sumX * sumX) * detLLInv;
    const inv12 = (sumX * xDotZ - sumZ * xDotX) * detLLInv;
    const inv22 = (xDotX * zDotZ - xDotZ * xDotZ) * detLLInv;

    lambda0 = inv00 * lambdaB0 + inv01 * lambdaB1 + inv02 * lambdaB2;
    lambda1 = inv01 * lambdaB0 + inv11 * lambdaB1 + inv12 * lambdaB2;
    lambda2 = inv02 * lambdaB0 + inv12 * lambdaB1 + inv22 * lambdaB2;
  }

  const masses: number[] = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    const pos = requireWaterValue(massSpringPositionsM[i]);
    const x = pos[0] * M_TO_CM;
    const z = pos[1] * M_TO_CM;
    const lLambda = x * lambda0 + z * lambda1 + lambda2;
    const m = averageMass - 0.5 * lLambda;
    masses[i] = m;
    if (!(m >= 0.0)) {
      return {
        ok: false,
        masses,
        diagnostic: {
          reason: 'center-of-mass-outside-support',
          message:
            'Spring configuration is invalid! Please make sure the center of mass is located inside the area covered by the springs.',
        },
      };
    }
  }

  return { ok: true, masses };
}

/**
 * 1:1 `UBuoyancyComponent::UpdatePontoonCoefficients` + `ComputePontoonCoefficients`
 * (`BuoyancyComponent.cpp:377-431, 700-722`).
 *
 * When `ComputeSprungMasses` returns `false` (e.g. COM falls outside the pontoon support hull
 * or pontoons are collinear-degenerate), records `valid: false` with `diagnostic` and preserves
 * each pontoon's fallback coefficient (`1.0` by default, `BuoyancyTypes.h:101`) so simulation
 * NEVER aborts or sinks the vessel!
 */
export function computeWaterPontoonCoefficients(
  points: readonly WaterPontoonCoefficientPoint[],
  localCenterOfMassM: Vec3,
  centerPontoonsOnCOM = true,
): WaterPontoonCoefficients {
  let configurationMask = 0;
  const enabledIndices: number[] = [];
  const massSpringXZ: [number, number][] = [];

  for (let i = 0; i < points.length; i++) {
    const pt = requireWaterValue(points[i]);
    if (pt.enabled) {
      if (i < 31) {
        configurationMask |= (1 << i) >>> 0;
      } else {
        configurationMask = (configurationMask | 0x80000000) >>> 0;
      }
      enabledIndices.push(i);
      // BuoyancyComponent.cpp:397-411 + SimpleSuspension.cpp:354:
      // Socket pontoons pass parent-local socket location; relative pontoons shift by -LocalCOM
      // when bCenterPontoonsOnCOM is true, and ComputeSprungMasses shifts by -LocalCOM again.
      const localX = pt.useCenterSocket
        ? pt.localLocationM[0]
        : centerPontoonsOnCOM
          ? pt.localLocationM[0] - localCenterOfMassM[0]
          : pt.localLocationM[0];
      const localZ = pt.useCenterSocket
        ? pt.localLocationM[2]
        : centerPontoonsOnCOM
          ? pt.localLocationM[2] - localCenterOfMassM[2]
          : pt.localLocationM[2];
      massSpringXZ.push([localX - localCenterOfMassM[0], localZ - localCenterOfMassM[2]]);
    }
  }

  const coefficients = points.map((pt) => pt.fallbackCoefficient ?? 1.0);
  const solved = computeSprungMassesXZ(massSpringXZ, 1.0);

  if (solved.ok) {
    for (let k = 0; k < enabledIndices.length; k++) {
      const targetIdx = requireWaterValue(enabledIndices[k]);
      coefficients[targetIdx] = requireWaterValue(solved.masses[k]);
    }
  }

  return Object.freeze({
    configurationMask: configurationMask >>> 0,
    valid: solved.ok,
    coefficients: Object.freeze(coefficients),
    ...(solved.diagnostic !== undefined ? { diagnostic: solved.diagnostic } : {}),
  });
}

/**
 * 1:1 cache of `UBuoyancyComponent::ConfiguredPontoonCoefficients` (`TMap<uint32, TArray<float>>`,
 * `BuoyancyComponent.h:145`, `BuoyancyComponent.cpp:379`).
 */
export class WaterBuoyancyCoefficientCache {
  private readonly entries = new Map<string, WaterPontoonCoefficients>();

  resolve(
    points: readonly WaterPontoonCoefficientPoint[],
    localCenterOfMassM: Vec3,
    centerPontoonsOnCOM: boolean,
    configurationVersion = 1,
  ): WaterPontoonCoefficients {
    const keyParts: string[] = [
      String(configurationVersion),
      centerPontoonsOnCOM ? '1' : '0',
      localCenterOfMassM[0].toFixed(6),
      localCenterOfMassM[1].toFixed(6),
      localCenterOfMassM[2].toFixed(6),
    ];
    for (const pt of points) {
      keyParts.push(
        `${pt.enabled ? 1 : 0}:${pt.useCenterSocket ? 1 : 0}:${pt.localLocationM[0].toFixed(6)},${pt.localLocationM[2].toFixed(6)}:${(pt.fallbackCoefficient ?? 1).toFixed(6)}`,
      );
    }
    const cacheKey = keyParts.join('|');
    const cached = this.entries.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    if (this.entries.size >= 64) {
      this.entries.clear();
    }
    const computed = computeWaterPontoonCoefficients(
      points,
      localCenterOfMassM,
      centerPontoonsOnCOM,
    );
    this.entries.set(cacheKey, computed);
    return computed;
  }

  clear(): void {
    this.entries.clear();
  }
}

function mergeBuoyancySettings(
  overrides: Partial<WaterBuoyancySettings> | undefined,
): WaterBuoyancySettings {
  if (!overrides) return WATER_BUOYANCY_DEFAULTS;
  const merged: Record<string, unknown> = { ...WATER_BUOYANCY_DEFAULTS };
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  return merged as unknown as WaterBuoyancySettings;
}

function resolvePontoonWorldPose(
  pontoon: WaterPontoon,
  body: WaterBuoyancyRigidBodyState,
): Readonly<{ centerLocationM: Vec3; socketRotation: WaterQuat }> {
  const scale = body.scale ?? [1.0, 1.0, 1.0];
  if (pontoon.useCenterSocket) {
    if (pontoon.socketWorldLocationM !== undefined) {
      return {
        centerLocationM: freezeVec3(
          pontoon.socketWorldLocationM[0] + pontoon.offsetM[0],
          pontoon.socketWorldLocationM[1] + pontoon.offsetM[1],
          pontoon.socketWorldLocationM[2] + pontoon.offsetM[2],
        ),
        socketRotation: pontoon.socketWorldRotation ?? body.rotation,
      };
    }
    const localSock = pontoon.socketLocalLocationM ?? ZERO_VEC3;
    const scaledSock: Vec3 = [
      localSock[0] * scale[0],
      localSock[1] * scale[1],
      localSock[2] * scale[2],
    ];
    const worldSock = vec3Add(body.positionM, rotateWaterVector(body.rotation, scaledSock));
    const worldRot = pontoon.socketLocalRotation
      ? normalizeQuat(multiplyQuat(body.rotation, pontoon.socketLocalRotation))
      : body.rotation;
    return {
      centerLocationM: freezeVec3(
        worldSock[0] + pontoon.offsetM[0],
        worldSock[1] + pontoon.offsetM[1],
        worldSock[2] + pontoon.offsetM[2],
      ),
      socketRotation: worldRot,
    };
  }

  const scaledRel: Vec3 = [
    pontoon.relativeLocationM[0] * scale[0],
    pontoon.relativeLocationM[1] * scale[1],
    pontoon.relativeLocationM[2] * scale[2],
  ];
  const worldPos = vec3Add(body.positionM, rotateWaterVector(body.rotation, scaledRel));
  return {
    centerLocationM: freezeVec3(worldPos[0], worldPos[1], worldPos[2]),
    socketRotation: IDENTITY_QUAT,
  };
}

/**
 * 1:1 `FBuoyancyComponentSim::ComputeBuoyancy` (`BuoyancyComponentSimulation.h:306-342`) and
 * `UBuoyancyComponent::ComputeBuoyancy` (`BuoyancyComponent.cpp:333-375`).
 */
function computePontoonBuoyantForceY(
  settings: WaterBuoyancySettings,
  centerLocationM: Vec3,
  radiusM: number,
  waterHeightM: number,
  pontoonCoefficient: number,
  forwardSpeedKmh: number,
  verticalVelocityYMps: number,
): Readonly<{ forceY: number; submergedVolumeM3: number }> {
  const bottomY = centerLocationM[1] - radiusM;
  const subDiffM = clampScalar(waterHeightM - bottomY, 0.0, 2.0 * radiusM);
  const subVolumeM3 =
    radiusM > 0.0 && subDiffM > 0.0
      ? (Math.PI / 3.0) * subDiffM * subDiffM * (3.0 * radiusM - subDiffM)
      : 0.0;

  const minVelocityKmh = settings.rampMinSpeedMps * MPS_TO_KMH;
  const maxVelocityKmh = settings.rampMaxSpeedMps * MPS_TO_KMH;
  const velocitySpanKmh = maxVelocityKmh - minVelocityKmh;
  const rampFactor =
    Math.abs(velocitySpanKmh) <= UE_SMALL_NUMBER
      ? forwardSpeedKmh > minVelocityKmh
        ? 1.0
        : 0.0
      : clampScalar((forwardSpeedKmh - minVelocityKmh) / velocitySpanKmh, 0.0, 1.0);
  const buoyancyRamp = rampFactor * (settings.rampMax - 1.0);
  const buoyancyCoefficientWithRamp = settings.buoyancyCoefficientNPerM3 * (1.0 + buoyancyRamp);

  const firstOrderDragN = settings.dampingNPerMps * verticalVelocityYMps;
  const secondOrderDragN =
    Math.sign(verticalVelocityYMps) *
    settings.dampingNPerMpsSquared *
    verticalVelocityYMps *
    verticalVelocityYMps;
  const dampingFactorN = -Math.max(firstOrderDragN + secondOrderDragN, 0.0);

  const maxForceN = Math.max(0.0, settings.maxBuoyantForceN);
  const rawBuoyantForceN = subVolumeM3 * buoyancyCoefficientWithRamp + dampingFactorN;
  const buoyantForceN = clampScalar(rawBuoyantForceN, 0.0, maxForceN);
  return {
    forceY: buoyantForceN * pontoonCoefficient,
    submergedVolumeM3: subVolumeM3,
  };
}

/**
 * 1:1 `TQuat<double>::FindBetweenNormals(A, B)` (`spline math`) where `NormAB = 1.0`.
 * Extracts rotation axis and unwound angle in degrees (`BuoyancyComponentSimulation.h:175-180`).
 */
function findBetweenNormalsAxisAndAngleDeg(
  normalA: Vec3,
  vectorBCms: Vec3,
): Readonly<{ axis: Vec3; angleDeg: number }> {
  const normAB = 1.0;
  let qw = normAB + vec3Dot(normalA, vectorBCms);
  let qx: number;
  let qy: number;
  let qz: number;

  if (qw >= 1e-6 * normAB) {
    qx = normalA[1] * vectorBCms[2] - normalA[2] * vectorBCms[1];
    qy = normalA[2] * vectorBCms[0] - normalA[0] * vectorBCms[2];
    qz = normalA[0] * vectorBCms[1] - normalA[1] * vectorBCms[0];
  } else {
    qw = 0.0;
    const absX = Math.abs(normalA[0]);
    const absY = Math.abs(normalA[1]);
    const absZ = Math.abs(normalA[2]);
    // ForgeaX RH Y-up orthogonal basis fallback matching FindBetween_Helper
    const basis: Vec3 = absX > absY && absX > absZ ? [0.0, 1.0, 0.0] : [-1.0, 0.0, 0.0];
    qx = normalA[1] * basis[2] - normalA[2] * basis[1];
    qy = normalA[2] * basis[0] - normalA[0] * basis[2];
    qz = normalA[0] * basis[1] - normalA[1] * basis[0];
  }

  const qNorm = normalizeQuat([qx, qy, qz, qw]);
  const clampedW = clampScalar(qNorm[3], -1.0, 1.0);
  let angleRad = 2.0 * Math.acos(clampedW);
  // FMath::UnwindRadians into [-PI, PI]
  while (angleRad > Math.PI) angleRad -= 2.0 * Math.PI;
  while (angleRad < -Math.PI) angleRad += 2.0 * Math.PI;

  const sinSq = Math.max(0.0, 1.0 - clampedW * clampedW);
  const sinHalf = Math.sqrt(sinSq);
  const axis: Vec3 =
    sinHalf >= 1e-4
      ? [qNorm[0] / sinHalf, qNorm[1] / sinHalf, qNorm[2] / sinHalf]
      : [1.0, 0.0, 0.0];

  return {
    axis,
    angleDeg: angleRad * RAD_TO_DEG,
  };
}

/**
 * 1:1 `FBuoyancyComponentSim::ApplyTorqueForDownstreamAngularRotation`
 * (`BuoyancyComponentSimulation.h:160-189`).
 */
function computeDownstreamAngularTorqueNm(
  body: WaterBuoyancyRigidBodyState,
  settings: WaterBuoyancySettings,
  riverPontoon: WaterPontoonTrace,
): Vec3 {
  const axisLocal = settings.downstreamAxisOfRotation;
  if (Math.hypot(axisLocal[0], axisLocal[1], axisLocal[2]) <= UE_SMALL_NUMBER) {
    return ZERO_VEC3;
  }

  const axisOfAlignment = rotateWaterVector(body.rotation, axisLocal);
  // Scale SI m/s water velocity to cm/s so FindBetweenNormals(NormAB=1) matches identically.
  const downstreamVelocityCms = vec3Scale(riverPontoon.waterVelocityMps, M_TO_CM);
  const { axis, angleDeg } = findBetweenNormalsAxisAndAngleDeg(
    axisOfAlignment,
    downstreamVelocityCms,
  );

  const maxAccel = Math.max(0.0, Math.abs(settings.downstreamMaxAcceleration));
  let strength =
    angleDeg * settings.downstreamRotationStiffness -
    vec3Dot(body.angularVelocityRadps, axis) * settings.downstreamRotationAngularDamping;
  strength *= settings.downstreamRotationStrength;
  strength = clampScalar(strength, -maxAccel, maxAccel);

  const angularAccelRadps2 = vec3Scale(axis, strength);
  return waterWorldInertiaTorque(
    angularAccelRadps2,
    body.principalInertiaKgM2,
    body.rotation,
    body.principalInertiaLocalRotation,
  );
}

/**
 * 1:1 `FBuoyancyComponentSim::ComputeWaterForce` (`BuoyancyComponentSimulation.h:239-304`).
 * Returns SI force in Newtons (`FinalAcceleration * Body->M()`, `BuoyancyComponentSimulation.h:542, 577`).
 */
function computeRiverWaterForceN(
  body: WaterBuoyancyRigidBodyState,
  settings: WaterBuoyancySettings,
  riverPontoon: WaterPontoonTrace,
  riverCandidate: SolverSafeWaterBodyCandidate,
  deltaSeconds: number,
): Vec3 {
  if (
    !(deltaSeconds > UE_SMALL_NUMBER) ||
    riverCandidate.bodyType !== 'river' ||
    riverCandidate.compiledSpline === undefined ||
    riverPontoon.splineInputKey === undefined
  ) {
    return ZERO_VEC3;
  }

  const splineEval = evaluateWaterSplineWorldAtKey(
    riverCandidate.compiledSpline,
    riverPontoon.splineInputKey,
    riverCandidate.snapshot.worldMatrixM,
  );
  const splinePointLocationM = splineEval.positionM;

  let lateralPushDirection: Vec3 = ZERO_VEC3;
  let lateralDistanceScale = 1.0;

  if (settings.riverShoreFactor >= 0.0) {
    // BuoyancyComponentSimulation.h:252-256: nudge outward toward shore
    lateralPushDirection = vec3SafeNormalXZ(
      vec3Sub(riverPontoon.centerLocationM, splinePointLocationM),
    );
  } else {
    // BuoyancyComponentSimulation.h:257-280: negative factor pushes inward toward river center path
    const toCenterXZ: Vec3 = [
      splinePointLocationM[0] - riverPontoon.centerLocationM[0],
      0.0,
      splinePointLocationM[2] - riverPontoon.centerLocationM[2],
    ];
    lateralPushDirection = vec3SafeNormalXZ(toCenterXZ);
    const distanceFromCenterM = Math.hypot(toCenterXZ[0], toCenterXZ[2]);
    const pathWidthM = Math.max(UE_SMALL_NUMBER, settings.riverTraversalPathWidthM);
    const distanceFromPathM = distanceFromCenterM - pathWidthM;

    if (distanceFromPathM > 0.0) {
      lateralDistanceScale = distanceFromPathM / pathWidthM;
    } else {
      const bodySpeedInLateralDir = vec3Dot(
        body.linearVelocityMps,
        vec3SafeNormal(lateralPushDirection),
      );
      const maxRiverAccel = Math.max(UE_SMALL_NUMBER, Math.abs(settings.maxRiverAccelerationMps2));
      const bodySpeedLateralDrag = -(bodySpeedInLateralDir / maxRiverAccel);
      const centralProximityDragMultiplier = (2.0 * distanceFromCenterM) / pathWidthM;
      lateralDistanceScale = bodySpeedLateralDrag * centralProximityDragMultiplier;
    }
  }

  const scaledWaterVelocityMps = vec3Scale(
    splineEval.velocityVectorMPerSec,
    settings.riverVelocityStrength,
  );
  const riverWaterSpeedMps = splineEval.velocityScalarMPerSec;
  const bodySpeedInWater = vec3Dot(body.linearVelocityMps, vec3SafeNormal(scaledWaterVelocityMps));
  const bodySpeedInWaterDir = settings.allowFastUpstream
    ? bodySpeedInWater
    : Math.abs(bodySpeedInWater);
  const shouldApplyRiverCurrent = bodySpeedInWaterDir < riverWaterSpeedMps;

  let finalAccelMps2: Vec3 = ZERO_VEC3;
  if (shouldApplyRiverCurrent || settings.alwaysAllowLateralPush) {
    const lateralVelocityMps = vec3Scale(
      lateralPushDirection,
      lateralDistanceScale * Math.abs(settings.riverShoreFactor),
    );
    const lateralAccelMps2 = clampVectorMagnitude(
      vec3Scale(lateralVelocityMps, 1.0 / deltaSeconds),
      settings.maxLateralAccelerationMps2,
    );
    finalAccelMps2 = vec3Add(finalAccelMps2, lateralAccelMps2);
  }

  if (shouldApplyRiverCurrent) {
    const waterAccelMps2 = clampVectorMagnitude(
      vec3Scale(scaledWaterVelocityMps, 1.0 / deltaSeconds),
      settings.maxRiverAccelerationMps2,
    );
    finalAccelMps2 = vec3Add(finalAccelMps2, waterAccelMps2);
  }

  return freezeVec3(
    finalAccelMps2[0] * body.massKg,
    finalAccelMps2[1] * body.massKg,
    finalAccelMps2[2] * body.massKg,
  );
}

/**
 * 1:1 `FBuoyancyComponentSim::ApplyLinearDrag` (`BuoyancyComponentSimulation.h:581-600`).
 * Horizontal plane velocity in ForgeaX is XZ (`Y = 0`). Speed is clamped in `km/h`, resistance
 * acceleration is converted from `cm/s^2` to `m/s^2` (`* 0.01`) and multiplied by `massKg`.
 */
function computeLinearDragForceN(
  body: WaterBuoyancyRigidBodyState,
  settings: WaterBuoyancySettings,
  inWaterBody: boolean,
): Vec3 {
  if (!settings.applyDrag || !inWaterBody) return ZERO_VEC3;

  const planeVel: Vec3 = [body.linearVelocityMps[0], 0.0, body.linearVelocityMps[2]];
  const planeSpeedMps = Math.hypot(planeVel[0], planeVel[2]);
  if (!(planeSpeedMps > UE_SMALL_NUMBER)) return ZERO_VEC3;

  const velocityDir: Vec3 = [planeVel[0] / planeSpeedMps, 0.0, planeVel[2] / planeSpeedMps];
  const speedKmh = planeSpeedMps * MPS_TO_KMH;
  const maxDragKmh = Math.abs(settings.maxDragSpeedMps) * MPS_TO_KMH;
  const clampedSpeedKmh = clampScalar(speedKmh, -maxDragKmh, maxDragKmh);

  const resistanceCms2 = clampedSpeedKmh * settings.linearDragCoefficient;
  const resistance2Cms2 =
    clampedSpeedKmh * clampedSpeedKmh * settings.quadraticDragCoefficient * Math.sign(speedKmh);
  const totalDecelMps2 = (resistanceCms2 + resistance2Cms2) * CM_TO_M;

  return freezeVec3(
    -totalDecelMps2 * velocityDir[0] * body.massKg,
    0.0,
    -totalDecelMps2 * velocityDir[2] * body.massKg,
  );
}

/**
 * 1:1 `FBuoyancyComponentSim::ApplyAngularDrag` (`BuoyancyComponentSimulation.h:603-610`).
 */
function computeAngularDragTorqueNm(
  body: WaterBuoyancyRigidBodyState,
  settings: WaterBuoyancySettings,
  inWaterBody: boolean,
): Vec3 {
  if (!settings.applyDrag || !inWaterBody) return ZERO_VEC3;
  const dragAlphaRadps2: Vec3 = [
    -body.angularVelocityRadps[0] * settings.angularDragPerSecond,
    -body.angularVelocityRadps[1] * settings.angularDragPerSecond,
    -body.angularVelocityRadps[2] * settings.angularDragPerSecond,
  ];
  return waterWorldInertiaTorque(
    dragAlphaRadps2,
    body.principalInertiaKgM2,
    body.rotation,
    body.principalInertiaLocalRotation,
  );
}

interface PontoonWaterSelection {
  readonly waterHeightM: number;
  readonly waterDepthM: number;
  readonly waterPlaneLocationM: Vec3;
  readonly waterPlaneNormalYUp: Vec3;
  readonly waterSurfacePositionM: Vec3;
  readonly waterVelocityMps: Vec3;
  readonly waterBodyIndex: number;
  readonly winningCandidate?: SolverSafeWaterBodyCandidate | undefined;
  readonly winningSplineInputKey?: number | undefined;
  readonly candidateTraces: readonly WaterBuoyancyCandidateTrace[];
}

/**
 * 1:1 `FBuoyancyComponentSim::GetWaterHeight` (`BuoyancyComponentSimulation.h:191-237`) +
 * `UBuoyancyComponent::GetWaterSplineKeyFast` (`BuoyancyComponent.cpp:526-607`).
 *
 * Precomputes spline keys ONLY for `River` candidates (never planar `Lake` / `Ocean`) using
 * 3-neighbor segment tracking, queries at `PontoonBottom - [0, 1.0 m, 0]` with `blendLwcTiles: false`,
 * and picks the deepest immersion candidate with `OverlapMaterialPriority` tie-breaking.
 */
function precomputeRiverSplineKeysForPontoon(
  pontoon: WaterPontoon,
  centerLocationM: Vec3,
  sortedCandidates: readonly SolverSafeWaterBodyCandidate[],
): Map<string, number> {
  const riverSplineKeys = new Map<string, number>();
  for (const candidate of sortedCandidates) {
    if (candidate.bodyType !== 'river' || candidate.compiledSpline === undefined) {
      continue;
    }
    const segmentCache = pontoon.splineSegmentCache ?? new Map<string, number>();
    const splineKey = getWaterSplineKeyFast(
      centerLocationM,
      candidate.compiledSpline,
      segmentCache,
      candidate.bodyGuid,
      candidate.snapshot.worldMatrixM,
    );
    riverSplineKeys.set(candidate.bodyGuid, splineKey);
  }
  return riverSplineKeys;
}

function buildCandidateTraceEntry(
  candidate: SolverSafeWaterBodyCandidate,
  splineInputKey: number | undefined,
  excluded: boolean,
  inWater: boolean,
  queryImmersionDepthM: number,
  waterHeightM: number,
): WaterBuoyancyCandidateTrace {
  return Object.freeze({
    bodyGuid: candidate.bodyGuid,
    bodyType: candidate.bodyType,
    waterBodyIndex: candidate.waterBodyIndex,
    overlapMaterialPriority: candidate.overlapMaterialPriority,
    ...(splineInputKey !== undefined ? { splineInputKey } : {}),
    excluded,
    inWater,
    queryImmersionDepthM,
    waterHeightM,
  });
}

function evaluatePontoonWaterHeight(
  pontoon: WaterPontoon,
  centerLocationM: Vec3,
  sortedCandidates: readonly SolverSafeWaterBodyCandidate[],
  defaultWaveTimeSeconds: number,
  includeWaves: boolean,
): PontoonWaterSelection {
  const riverSplineKeys = precomputeRiverSplineKeysForPontoon(
    pontoon,
    centerLocationM,
    sortedCandidates,
  );
  const pontoonBottomY = centerLocationM[1] - pontoon.radiusM;
  const queryPositionM: Vec3 = [
    centerLocationM[0],
    pontoonBottomY - WATER_BUOYANCY_QUERY_PROBE_OFFSET_M,
    centerLocationM[2],
  ];
  const baseFlags =
    WaterQueryFlags.ComputeLocation |
    WaterQueryFlags.ComputeNormal |
    WaterQueryFlags.ComputeImmersionDepth |
    WaterQueryFlags.ComputeVelocity;
  const queryFlags = includeWaves ? baseFlags | WaterQueryFlags.IncludeWaves : baseFlags;

  let selection: Omit<PontoonWaterSelection, 'candidateTraces'> = {
    waterHeightM: WATER_BUOYANCY_DEFAULT_DRY_HEIGHT_M,
    waterDepthM: 0.0,
    waterPlaneLocationM: ZERO_VEC3,
    waterPlaneNormalYUp: UP_VEC3,
    waterSurfacePositionM: ZERO_VEC3,
    waterVelocityMps: ZERO_VEC3,
    waterBodyIndex: 0,
  };
  let maxImmersionDepthM = -1.0;
  const candidateTraces: WaterBuoyancyCandidateTrace[] = [];

  for (const candidate of sortedCandidates) {
    const precomputedKey = riverSplineKeys.get(candidate.bodyGuid);
    const queryRes = querySolverSafeWaterBody(
      candidate,
      {
        positionM: queryPositionM,
        flags: queryFlags,
        timeSeconds: candidate.waveReferenceTimeSeconds ?? defaultWaveTimeSeconds,
        ...(precomputedKey !== undefined ? { splineKey: precomputedKey } : {}),
      },
      pontoon.splineSegmentCache,
    );
    if (!queryRes.ok) continue;

    const queried = queryRes.value;
    const queryImmersion = queried.immersionM ?? 0.0;
    const isInWater = !queried.isInExclusionVolume && queryImmersion > 0.0;
    const surfaceHeight = isInWater
      ? queryPositionM[1] + queryImmersion
      : WATER_BUOYANCY_DEFAULT_DRY_HEIGHT_M;
    const resolvedKey = precomputedKey ?? queried.splineKey;

    candidateTraces.push(
      buildCandidateTraceEntry(
        candidate,
        resolvedKey,
        queried.isInExclusionVolume,
        isInWater,
        queryImmersion,
        surfaceHeight,
      ),
    );

    if (isInWater && queryImmersion > maxImmersionDepthM) {
      maxImmersionDepthM = queryImmersion;
      selection = extractWinningSelection(candidate, queried, surfaceHeight, resolvedKey);
    }
  }

  return {
    ...selection,
    candidateTraces: Object.freeze(candidateTraces),
  };
}

function extractWinningSelection(
  candidate: SolverSafeWaterBodyCandidate,
  queried: import('./query.js').WaterBodyDetailedQueryResult,
  waterHeightM: number,
  winningSplineInputKey: number | undefined,
): Omit<PontoonWaterSelection, 'candidateTraces'> {
  const hasDepth = (queried.adjustedFlags & WaterQueryFlags.ComputeDepth) !== 0;
  return {
    waterHeightM,
    waterDepthM: hasDepth ? (queried.surfaceDepthM ?? queried.depthM ?? 0.0) : 0.0,
    waterPlaneLocationM: queried.locationM ?? ZERO_VEC3,
    waterPlaneNormalYUp: queried.planeNormalYUp ?? queried.normalYUp ?? UP_VEC3,
    waterSurfacePositionM: queried.surfaceM ?? queried.locationM ?? ZERO_VEC3,
    waterVelocityMps: queried.velocityMPerSec ?? ZERO_VEC3,
    waterBodyIndex: candidate.waterBodyIndex,
    winningCandidate: candidate,
    winningSplineInputKey,
  };
}

function validateStepInput(input: WaterBuoyancyStepInput): WaterBuoyancyError | undefined {
  const { body, deltaSeconds, waveReferenceTimeSeconds } = input;
  if (!Number.isFinite(deltaSeconds) || deltaSeconds < 0.0) {
    return {
      code: 'buoyancy-invalid-input',
      expected: 'finite non-negative deltaSeconds',
      hint: 'pass a valid FixedUpdate timestep in seconds',
      detail: { entity: body.rootEntity, field: 'deltaSeconds', actual: deltaSeconds },
    };
  }
  if (!Number.isFinite(waveReferenceTimeSeconds)) {
    return {
      code: 'buoyancy-invalid-input',
      expected: 'finite waveReferenceTimeSeconds',
      hint: 'pass a finite wave clock timestamp',
      detail: {
        entity: body.rootEntity,
        field: 'waveReferenceTimeSeconds',
        actual: waveReferenceTimeSeconds,
      },
    };
  }
  if (
    !Number.isFinite(body.massKg) ||
    !(body.massKg > 0.0) ||
    !isFiniteVec3(body.positionM) ||
    !isFiniteQuat(body.rotation) ||
    !isFiniteVec3(body.worldCenterOfMassM) ||
    !isFiniteVec3(body.localCenterOfMassM) ||
    !isFiniteVec3(body.linearVelocityMps) ||
    !isFiniteVec3(body.angularVelocityRadps) ||
    !isFiniteVec3(body.principalInertiaKgM2)
  ) {
    return {
      code: 'buoyancy-invalid-input',
      expected: 'finite dynamic rigid-body pose, mass, COM, velocity, and inertia',
      hint: 'ensure the simulating body is a dynamic RigidBody with positive mass',
      detail: { entity: body.rootEntity, field: 'body' },
    };
  }
  return undefined;
}

function selectRiverPontoonIndex(
  settings: WaterBuoyancySettings,
  pontoons: readonly WaterPontoonTrace[],
  candidatesByGuid: ReadonlyMap<string, SolverSafeWaterBodyCandidate>,
): number {
  const preferred = Math.trunc(settings.velocityPontoonIndex);
  if (preferred >= 0 && preferred < pontoons.length) {
    const p = requireWaterValue(pontoons[preferred]);
    const cand = p.waterBodyGuid ? candidatesByGuid.get(p.waterBodyGuid) : undefined;
    if (p.enabled && cand?.bodyType === 'river') {
      return preferred;
    }
  }
  for (let i = 0; i < pontoons.length; i++) {
    const p = requireWaterValue(pontoons[i]);
    const cand = p.waterBodyGuid ? candidatesByGuid.get(p.waterBodyGuid) : undefined;
    if (p.enabled && cand?.bodyType === 'river') {
      return i;
    }
  }
  return -1;
}

/**
 * Pure simulation step of `FBuoyancyComponentSim::Update`
 * (`BuoyancyComponentSimulation.h:103-156`).
 */
function createDisabledPontoonTrace(
  pontoon: WaterPontoon,
  index: number,
  coefficient: number,
  pose: Readonly<{ centerLocationM: Vec3; socketRotation: WaterQuat }>,
): WaterPontoonTrace {
  return Object.freeze({
    id: pontoon.id,
    index,
    enabled: false,
    useCenterSocket: pontoon.useCenterSocket,
    radiusM: pontoon.radiusM,
    coefficient,
    centerLocationM: pose.centerLocationM,
    socketRotation: pose.socketRotation,
    waterHeightM: INITIAL_PONTOON_WATER_HEIGHT_M,
    waterDepthM: 0.0,
    immersionDepthM: 0.0,
    submergedVolumeM3: 0.0,
    inWater: false,
    enteredWater: false,
    exitedWater: false,
    localForceN: ZERO_VEC3,
    waterPlaneLocationM: ZERO_VEC3,
    waterPlaneNormalYUp: UP_VEC3,
    waterSurfacePositionM: ZERO_VEC3,
    waterVelocityMps: ZERO_VEC3,
    waterBodyIndex: 0,
    contact: Object.freeze({ kind: 'none' as const }),
    candidates: Object.freeze([]),
  });
}

interface EnabledPontoonStepContext {
  readonly body: WaterBuoyancyRigidBodyState;
  readonly settings: WaterBuoyancySettings;
  readonly sortedCandidates: readonly SolverSafeWaterBodyCandidate[];
  readonly waveReferenceTimeSeconds: number;
  readonly includeWaves: boolean;
  readonly forwardSpeedKmh: number;
  readonly forceEvents: WaterBuoyancyForceEvent[];
  readonly splashWakeEvents: WaterSplashWakeEvent[];
}

function stepSingleEnabledPontoon(
  pontoon: WaterPontoon,
  index: number,
  pontoonCoefficient: number,
  pose: Readonly<{ centerLocationM: Vec3; socketRotation: WaterQuat }>,
  ctx: EnabledPontoonStepContext,
): WaterPontoonTrace {
  const selection = evaluatePontoonWaterHeight(
    pontoon,
    pose.centerLocationM,
    ctx.sortedCandidates,
    ctx.waveReferenceTimeSeconds,
    ctx.includeWaves,
  );

  const pontoonBottomY = pose.centerLocationM[1] - pontoon.radiusM;
  const rawImmersionM = selection.waterHeightM - pontoonBottomY;
  const prevInWater = pontoon.previouslyInWater ?? false;
  const inWater = rawImmersionM >= 0.0;
  const immersionDepthM = inWater ? rawImmersionM : 0.0;

  const { forceY, submergedVolumeM3 } = computePontoonBuoyantForceY(
    ctx.settings,
    pose.centerLocationM,
    pontoon.radiusM,
    selection.waterHeightM,
    pontoonCoefficient,
    ctx.forwardSpeedKmh,
    ctx.body.linearVelocityMps[1],
  );
  const localForceN = freezeVec3(0.0, forceY, 0.0);

  const enteredWater = inWater && !prevInWater;
  const exitedWater = !inWater && prevInWater;
  if ((enteredWater || exitedWater) && pontoon.splineSegmentCache !== undefined) {
    pontoon.splineSegmentCache.clear();
  }

  const contact = waterPontoonContact({
    centerLocationM: pose.centerLocationM,
    radiusM: pontoon.radiusM,
    inWater: inWater || exitedWater,
    waterHeightM: exitedWater ? pontoonBottomY : selection.waterHeightM,
    immersionDepthM,
    waterPlaneNormalYUp: selection.waterPlaneNormalYUp,
    waterVelocityMps: selection.waterVelocityMps,
    bodyWorldCenterOfMassM: ctx.body.worldCenterOfMassM,
    bodyLinearVelocityMps: ctx.body.linearVelocityMps,
    bodyAngularVelocityRadps: ctx.body.angularVelocityRadps,
  });

  recordPontoonForceAndSplashEvents(
    pontoon,
    index,
    pose.centerLocationM,
    localForceN,
    forceY,
    enteredWater,
    exitedWater,
    immersionDepthM,
    contact,
    selection,
    ctx,
  );

  return buildEnabledPontoonTrace(
    pontoon,
    index,
    pontoonCoefficient,
    pose,
    selection,
    immersionDepthM,
    submergedVolumeM3,
    inWater,
    enteredWater,
    exitedWater,
    localForceN,
    contact,
  );
}

function recordPontoonForceAndSplashEvents(
  pontoon: WaterPontoon,
  index: number,
  centerLocationM: Vec3,
  localForceN: Vec3,
  forceY: number,
  enteredWater: boolean,
  exitedWater: boolean,
  immersionDepthM: number,
  contact: WaterPontoonContact,
  selection: PontoonWaterSelection,
  ctx: EnabledPontoonStepContext,
): void {
  if (forceY > 0.0) {
    ctx.forceEvents.push(
      Object.freeze({
        rootEntity: ctx.body.rootEntity,
        physicsStep: ctx.body.physicsStep,
        kind: 'pontoon-buoyancy',
        forceN: localForceN,
        pointM: centerLocationM,
        pontoonId: pontoon.id,
        pontoonIndex: index,
        ...(selection.winningCandidate !== undefined
          ? { waterBodyGuid: selection.winningCandidate.bodyGuid }
          : {}),
      }),
    );
  }

  if (pontoon.fxEnabled && (enteredWater || exitedWater)) {
    ctx.splashWakeEvents.push(
      Object.freeze({
        rootEntity: ctx.body.rootEntity,
        pontoonId: pontoon.id,
        pontoonIndex: index,
        phase: enteredWater ? 'entered' : 'exited',
        sourcePhysicsStep: ctx.body.physicsStep,
        ...(selection.winningCandidate !== undefined
          ? { waterBodyGuid: selection.winningCandidate.bodyGuid }
          : {}),
        waterBodyIndex: selection.waterBodyIndex,
        waterHeightM: selection.waterHeightM,
        immersionDepthM,
        contact,
      }),
    );
  }
}

function buildEnabledPontoonTrace(
  pontoon: WaterPontoon,
  index: number,
  pontoonCoefficient: number,
  pose: Readonly<{ centerLocationM: Vec3; socketRotation: WaterQuat }>,
  selection: PontoonWaterSelection,
  immersionDepthM: number,
  submergedVolumeM3: number,
  inWater: boolean,
  enteredWater: boolean,
  exitedWater: boolean,
  localForceN: Vec3,
  contact: WaterPontoonContact,
): WaterPontoonTrace {
  return Object.freeze({
    id: pontoon.id,
    index,
    enabled: true,
    useCenterSocket: pontoon.useCenterSocket,
    radiusM: pontoon.radiusM,
    coefficient: pontoonCoefficient,
    centerLocationM: pose.centerLocationM,
    socketRotation: pose.socketRotation,
    waterHeightM: selection.waterHeightM,
    waterDepthM: selection.waterDepthM,
    immersionDepthM,
    submergedVolumeM3,
    inWater,
    enteredWater,
    exitedWater,
    localForceN,
    waterPlaneLocationM: selection.waterPlaneLocationM,
    waterPlaneNormalYUp: selection.waterPlaneNormalYUp,
    waterSurfacePositionM: selection.waterSurfacePositionM,
    waterVelocityMps: selection.waterVelocityMps,
    waterBodyIndex: selection.waterBodyIndex,
    ...(selection.winningCandidate !== undefined
      ? {
          waterBodyGuid: selection.winningCandidate.bodyGuid,
          waterBodyType: selection.winningCandidate.bodyType,
        }
      : {}),
    ...(selection.winningSplineInputKey !== undefined
      ? { splineInputKey: selection.winningSplineInputKey }
      : {}),
    contact: inWater ? contact : Object.freeze({ kind: 'none' as const }),
    candidates: selection.candidateTraces,
  });
}

function evaluateStepRiverForces(
  body: WaterBuoyancyRigidBodyState,
  settings: WaterBuoyancySettings,
  pontoonTraces: readonly WaterPontoonTrace[],
  candidatesByGuid: ReadonlyMap<string, SolverSafeWaterBodyCandidate>,
  deltaSeconds: number,
  forceEvents: WaterBuoyancyForceEvent[],
): Readonly<{ riverPontoonIndex: number; riverForceN: Vec3; downstreamTorqueNm: Vec3 }> {
  if (!settings.applyRiverForces) {
    return { riverPontoonIndex: -1, riverForceN: ZERO_VEC3, downstreamTorqueNm: ZERO_VEC3 };
  }

  const riverPontoonIndex = selectRiverPontoonIndex(settings, pontoonTraces, candidatesByGuid);
  if (riverPontoonIndex === -1) {
    return { riverPontoonIndex: -1, riverForceN: ZERO_VEC3, downstreamTorqueNm: ZERO_VEC3 };
  }

  const riverPontoon = requireWaterValue(pontoonTraces[riverPontoonIndex]);
  const riverCand = riverPontoon.waterBodyGuid
    ? candidatesByGuid.get(riverPontoon.waterBodyGuid)
    : undefined;
  if (riverCand === undefined) {
    return { riverPontoonIndex, riverForceN: ZERO_VEC3, downstreamTorqueNm: ZERO_VEC3 };
  }

  const downstreamTorqueNm = settings.applyDownstreamAngularRotation
    ? computeDownstreamAngularTorqueNm(body, settings, riverPontoon)
    : ZERO_VEC3;
  const riverForceN = computeRiverWaterForceN(
    body,
    settings,
    riverPontoon,
    riverCand,
    deltaSeconds,
  );

  if (Math.hypot(riverForceN[0], riverForceN[1], riverForceN[2]) > 0.0) {
    forceEvents.push(
      Object.freeze({
        rootEntity: body.rootEntity,
        physicsStep: body.physicsStep,
        kind: 'river-force',
        forceN: riverForceN,
        pointM: body.worldCenterOfMassM,
        pontoonId: riverPontoon.id,
        pontoonIndex: riverPontoonIndex,
        waterBodyGuid: riverCand.bodyGuid,
      }),
    );
  }

  return { riverPontoonIndex, riverForceN, downstreamTorqueNm };
}

export function stepWaterBuoyancy(
  input: WaterBuoyancyStepInput,
): Result<WaterBuoyancyStep, WaterBuoyancyFailure> {
  const invalid = validateStepInput(input);
  if (invalid !== undefined) {
    return err(invalid);
  }

  const { body, deltaSeconds, waveReferenceTimeSeconds } = input;
  const settings = mergeBuoyancySettings(input.settings);
  const includeWaves = input.includeWaves ?? true;
  const sortedCandidates = sortWaterCandidatesByOverlapPriority(input.candidates);
  const candidatesByGuid = new Map<string, SolverSafeWaterBodyCandidate>();
  for (const cand of sortedCandidates) {
    candidatesByGuid.set(cand.bodyGuid, cand);
  }

  const forwardDir = rotateWaterVector(body.rotation, FORWARD_VEC3);
  const rightDir = rotateWaterVector(body.rotation, RIGHT_VEC3);
  const upDir = rotateWaterVector(body.rotation, UP_VEC3);
  const forwardSpeedMps = vec3Dot(forwardDir, body.linearVelocityMps);
  const forwardSpeedKmh = forwardSpeedMps * MPS_TO_KMH;
  const rightSpeedMps = vec3Dot(rightDir, body.linearVelocityMps);

  const coeffPoints: WaterPontoonCoefficientPoint[] = input.pontoons.map((pontoon, idx) => ({
    index: idx,
    enabled: pontoon.enabled,
    useCenterSocket: pontoon.useCenterSocket,
    localLocationM: pontoon.useCenterSocket
      ? (pontoon.socketLocalLocationM ?? ZERO_VEC3)
      : pontoon.relativeLocationM,
    ...(pontoon.coefficient !== undefined ? { fallbackCoefficient: pontoon.coefficient } : {}),
  }));

  const coefficients = input.coefficientCache
    ? input.coefficientCache.resolve(
        coeffPoints,
        body.localCenterOfMassM,
        settings.centerPontoonsOnCOM,
      )
    : computeWaterPontoonCoefficients(
        coeffPoints,
        body.localCenterOfMassM,
        settings.centerPontoonsOnCOM,
      );

  const pontoonTraces: WaterPontoonTrace[] = [];
  const forceEvents: WaterBuoyancyForceEvent[] = [];
  const splashWakeEvents: WaterSplashWakeEvent[] = [];
  const pontoonCtx: EnabledPontoonStepContext = {
    body,
    settings,
    sortedCandidates,
    waveReferenceTimeSeconds,
    includeWaves,
    forwardSpeedKmh,
    forceEvents,
    splashWakeEvents,
  };
  let numPontoonsInWater = 0;

  for (let idx = 0; idx < input.pontoons.length; idx++) {
    const pontoon = requireWaterValue(input.pontoons[idx]);
    const pontoonCoefficient = coefficients.coefficients[idx] ?? pontoon.coefficient ?? 1.0;
    const pose = resolvePontoonWorldPose(pontoon, body);

    if (!pontoon.enabled) {
      pontoonTraces.push(createDisabledPontoonTrace(pontoon, idx, pontoonCoefficient, pose));
      continue;
    }

    const trace = stepSingleEnabledPontoon(pontoon, idx, pontoonCoefficient, pose, pontoonCtx);
    if (trace.inWater) numPontoonsInWater++;
    pontoonTraces.push(trace);
  }

  const inWaterBody = numPontoonsInWater > 0;
  const linearDragForceN = computeLinearDragForceN(body, settings, inWaterBody);
  const angularDragTorqueNm = computeAngularDragTorqueNm(body, settings, inWaterBody);

  if (Math.hypot(linearDragForceN[0], linearDragForceN[1], linearDragForceN[2]) > 0.0) {
    forceEvents.push(
      Object.freeze({
        rootEntity: body.rootEntity,
        physicsStep: body.physicsStep,
        kind: 'linear-drag',
        forceN: linearDragForceN,
        pointM: body.worldCenterOfMassM,
      }),
    );
  }

  const { riverPontoonIndex, riverForceN, downstreamTorqueNm } = evaluateStepRiverForces(
    body,
    settings,
    pontoonTraces,
    candidatesByGuid,
    deltaSeconds,
    forceEvents,
  );

  const totalTorqueNm = freezeVec3(
    angularDragTorqueNm[0] + downstreamTorqueNm[0],
    angularDragTorqueNm[1] + downstreamTorqueNm[1],
    angularDragTorqueNm[2] + downstreamTorqueNm[2],
  );

  return ok(
    Object.freeze({
      rootEntity: body.rootEntity,
      physicsStep: body.physicsStep,
      deltaSeconds,
      waveReferenceTimeSeconds,
      inWaterBody,
      numPontoonsInWater,
      riverPontoonIndex,
      forwardDir,
      rightDir,
      upDir,
      forwardSpeedMps,
      forwardSpeedKmh,
      rightSpeedMps,
      linearDragForceN,
      angularDragTorqueNm,
      riverForceN,
      downstreamTorqueNm,
      totalTorqueNm,
      sleeping: Boolean(body.sleeping),
      coefficients,
      pontoons: Object.freeze(pontoonTraces),
      forceEvents: Object.freeze(forceEvents),
      splashWakeEvents: Object.freeze(splashWakeEvents),
    }),
  );
}
