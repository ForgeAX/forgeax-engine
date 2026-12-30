// First-principles rigid-body buoyancy and hydrodynamics solver in SI units:
//   - Archimedes displaced spherical-cap lift: F_b = c_b * V_sub(R, h)
//   - Minimum-variance Lagrange-multiplier support-weight distribution in meters
//   - Linear & quadratic horizontal hydrodynamic drag and angular velocity damping
//   - River channel current advection, bank centering, and downstream alignment torque
//
// Coordinate & unit conventions:
//   - SI units: meters (m), kg, s, m/s, m/s^2, N, N*m, kg*m^2, rad/s
//   - ForgeaX right-handed Y-up basis: +X right, +Y up, -Z forward

import { err, ok, type Result, type WaterQuat } from '@forgeax/engine-types';
import { WATER_EPSILON } from './body-spline.js';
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

/** Default spherical pontoon radius in meters. */
export const WATER_DEFAULT_PONTOON_RADIUS_M = 1.0;

/** Downward vertical query probe offset below pontoon bottom in meters. */
export const WATER_BUOYANCY_QUERY_PROBE_OFFSET_M = 1.0;

/** Sentinel surface elevation in meters returned when no water body covers a pontoon. */
export const WATER_BUOYANCY_DEFAULT_DRY_HEIGHT_M = -1000.0;

/** Initial dry elevation sentinel in meters for disabled pontoons. */
const INITIAL_PONTOON_WATER_HEIGHT_M = -100.0;

/** Dimensionless Gram-matrix singularity threshold for normalized support-weight systems. */
const SUPPORT_GRAM_SINGULARITY_TOLERANCE = 1e-10;

/** Planar collinearity threshold (1 mm) for detecting axis-aligned pontoon layouts. */
const SUPPORT_ALIGNMENT_TOLERANCE_M = 1e-3;

const MPS_TO_KMH = 3.6;
/** Unit conversion from (km/h)-parameterized linear drag coefficient to SI s^-1. */
const LINEAR_DRAG_TO_SI_INV_SEC = 0.036;
/** Unit conversion from (km/h)-parameterized quadratic drag coefficient to SI m^-1. */
const QUADRATIC_DRAG_TO_SI_INV_M = 0.1296;
const RAD_TO_DEG = 180.0 / Math.PI;
const UP_VEC3: Vec3 = Object.freeze([0.0, 1.0, 0.0]);
const RIGHT_VEC3: Vec3 = Object.freeze([1.0, 0.0, 0.0]);
const FORWARD_VEC3: Vec3 = Object.freeze([0.0, 0.0, -1.0]);
const ZERO_VEC3: Vec3 = Object.freeze([0.0, 0.0, 0.0]);
const IDENTITY_QUAT: WaterQuat = Object.freeze([0.0, 0.0, 0.0, 1.0]);

/**
 * SI-metric buoyancy configuration defaults matching `WaterPontoonSet` component fields.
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

/** Spherical buoyancy probe attached to a dynamic rigid body either locally or via a socket. */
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
  if (!(sq > WATER_EPSILON)) return ZERO_VEC3;
  const inv = 1.0 / Math.sqrt(sq);
  return [v[0] * inv, v[1] * inv, v[2] * inv];
}

function vec3SafeNormalXZ(v: Vec3): Vec3 {
  const sq = v[0] * v[0] + v[2] * v[2];
  if (!(sq > WATER_EPSILON)) return ZERO_VEC3;
  const inv = 1.0 / Math.sqrt(sq);
  return [v[0] * inv, 0.0, v[2] * inv];
}

/** Caps a 3D vector's Euclidean magnitude to at most maxMagnitude. */
function clampVectorMagnitude(v: Vec3, maxMagnitude: number): Vec3 {
  const limit = Math.max(0.0, Math.abs(maxMagnitude));
  if (limit <= 0.0) return ZERO_VEC3;
  const len = Math.hypot(v[0], v[1], v[2]);
  if (!(len > limit) || !(len > WATER_EPSILON)) return v;
  const scale = limit / len;
  return [v[0] * scale, v[1] * scale, v[2] * scale];
}

function normalizeQuat(q: WaterQuat): WaterQuat {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!(len > WATER_EPSILON)) return IDENTITY_QUAT;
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

/** Rotates a 3D vector by an (x, y, z, w) unit quaternion. */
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

/** Constructs an immutable spherical pontoon probe with SI meter defaults. */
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
 * Exact Archimedes displaced spherical-cap volume:
 *   V(R, h) = (pi / 3) * h^2 * (3R - h),  h = clamp(immersionDepthM, 0, 2R).
 */
export function sphericalCapVolumeM3(radiusM: number, immersionDepthM: number): number {
  if (!(radiusM > 0.0) || !(immersionDepthM > 0.0)) {
    return 0.0;
  }
  const h = clampScalar(immersionDepthM, 0.0, 2.0 * radiusM);
  return (Math.PI / 3.0) * h * h * (3.0 * radiusM - h);
}

/**
 * Maps world-space angular acceleration (rad/s^2) through the oriented world inertia tensor
 * I_world = R * diag(Ix, Iy, Iz) * R^T to obtain SI torque (N*m).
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

/** Computes the circular water-plane intersection contact and point-relative velocity for splash/wake FX. */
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
  const discSq = input.radiusM * input.radiusM - dy * dy;
  const effectiveRadiusM =
    discSq > WATER_EPSILON ? Math.max(Math.sqrt(discSq), 0.25 * input.radiusM) : input.radiusM;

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

/** Solves the 2x2 normal system for collinear 1D support equilibrium. */
function solveSingleAxisMultipliers(
  sumSq: number,
  sumCoord: number,
  count: number,
  rhs0: number,
  rhs1: number,
): readonly [number, number] | undefined {
  const det = sumSq * count - sumCoord * sumCoord;
  if (Math.abs(det) <= SUPPORT_GRAM_SINGULARITY_TOLERANCE) {
    return undefined;
  }
  const invDet = 1.0 / det;
  return [(count * rhs0 - sumCoord * rhs1) * invDet, (-sumCoord * rhs0 + sumSq * rhs1) * invDet];
}

interface SupportWeightSolveResult {
  readonly ok: boolean;
  readonly weights: readonly number[];
  readonly diagnostic?: WaterPontoonCoefficientDiagnostic;
}

function solveTwoPointSupportWeightsXZ(
  p0: readonly [number, number],
  p1: readonly [number, number],
  totalWeight: number,
): SupportWeightSolveResult {
  const dx = p1[0] - p0[0];
  const dz = p1[1] - p0[1];
  const span = Math.hypot(dx, dz);
  if (span <= WATER_EPSILON) {
    return { ok: true, weights: [totalWeight * 0.5, totalWeight * 0.5] };
  }
  const invSpan = 1.0 / span;
  const proj0 = (dx * p0[0] + dz * p0[1]) * invSpan;
  const w0 = -totalWeight * proj0 * invSpan;
  const w1 = totalWeight - w0;
  if (w0 >= 0.0 && w1 >= 0.0) {
    return { ok: true, weights: [w0, w1] };
  }
  return {
    ok: false,
    weights: [w0, w1],
    diagnostic: {
      reason: 'center-of-mass-outside-support',
      message: 'Center of mass must lie between the two active pontoons.',
    },
  };
}

function solvePlanarSupportMultipliers(
  alignedX: boolean,
  alignedZ: boolean,
  count: number,
  sumU: number,
  sumV: number,
  uDotU: number,
  vDotV: number,
  uDotV: number,
  rhsU: number,
  rhsV: number,
  rhsC: number,
):
  | Readonly<{ ok: true; lamU: number; lamV: number; lamC: number }>
  | Readonly<{ ok: false; diagnostic: WaterPontoonCoefficientDiagnostic }> {
  if (alignedZ) {
    const sol = solveSingleAxisMultipliers(uDotU, sumU, count, rhsU, rhsC);
    if (sol === undefined) {
      return {
        ok: false,
        diagnostic: {
          reason: 'singular-axis-determinant',
          message: 'Active pontoons along the X axis are degenerate or coincident.',
        },
      };
    }
    return { ok: true, lamU: sol[0], lamV: 0.0, lamC: sol[1] };
  }
  if (alignedX) {
    const sol = solveSingleAxisMultipliers(vDotV, sumV, count, rhsV, rhsC);
    if (sol === undefined) {
      return {
        ok: false,
        diagnostic: {
          reason: 'singular-axis-determinant',
          message: 'Active pontoons along the Z axis are degenerate or coincident.',
        },
      };
    }
    return { ok: true, lamU: 0.0, lamV: sol[0], lamC: sol[1] };
  }
  // Symmetric 3x3 Gram matrix [[uDotU, uDotV, sumU], [uDotV, vDotV, sumV], [sumU, sumV, count]]
  const det =
    uDotU * vDotV * count +
    2.0 * uDotV * sumU * sumV -
    vDotV * sumU * sumU -
    uDotU * sumV * sumV -
    uDotV * uDotV * count;
  if (Math.abs(det) <= SUPPORT_GRAM_SINGULARITY_TOLERANCE) {
    return {
      ok: false,
      diagnostic: {
        reason: 'singular-planar-determinant',
        message: 'Active pontoons are collinear or coincident in the horizontal XZ plane.',
      },
    };
  }
  const invDet = 1.0 / det;
  const inv00 = (count * vDotV - sumV * sumV) * invDet;
  const inv01 = (sumU * sumV - count * uDotV) * invDet;
  const inv02 = (sumV * uDotV - sumU * vDotV) * invDet;
  const inv11 = (count * uDotU - sumU * sumU) * invDet;
  const inv12 = (sumU * uDotV - sumV * uDotU) * invDet;
  const inv22 = (uDotU * vDotV - uDotV * uDotV) * invDet;
  return {
    ok: true,
    lamU: inv00 * rhsU + inv01 * rhsV + inv02 * rhsC,
    lamV: inv01 * rhsU + inv11 * rhsV + inv12 * rhsC,
    lamC: inv02 * rhsU + inv12 * rhsV + inv22 * rhsC,
  };
}

/**
 * Solves for non-negative minimum-variance static support weights w_i >= 0 directly in SI meters
 * satisfying vertical force and horizontal pitching/rolling moment balance around the COM origin:
 *   minimize sum_i (w_i - M/N)^2   subject to   sum_i w_i = M,  sum_i w_i x_i = 0,  sum_i w_i z_i = 0.
 *
 * Coordinates are normalized by their characteristic span before forming the Gram matrix so
 * conditioning is scale-invariant in SI meters without unit conversions.
 */
function solveMinimumVarianceSupportWeightsXZ(
  supportOffsetsM: readonly (readonly [number, number])[],
  totalWeight: number,
): SupportWeightSolveResult {
  const count = supportOffsetsM.length;
  if (count === 0) {
    return {
      ok: false,
      weights: [],
      diagnostic: {
        reason: 'no-enabled-pontoons',
        message: 'At least one enabled pontoon is required to compute support weights.',
      },
    };
  }
  if (!(totalWeight > WATER_EPSILON)) {
    return {
      ok: false,
      weights: new Array<number>(count).fill(0.0),
      diagnostic: {
        reason: 'non-positive-total-mass',
        message: 'Total support weight must be positive.',
      },
    };
  }
  if (count === 1) {
    return { ok: true, weights: [totalWeight] };
  }
  if (count === 2) {
    return solveTwoPointSupportWeightsXZ(
      requireWaterValue(supportOffsetsM[0]),
      requireWaterValue(supportOffsetsM[1]),
      totalWeight,
    );
  }

  // Detect collinear layouts along X or Z in physical meters and compute scale normalization.
  const first = requireWaterValue(supportOffsetsM[0]);
  let alignedX = true;
  let alignedZ = true;
  let maxCoordM = 0.0;
  for (let i = 0; i < count; i++) {
    const pt = requireWaterValue(supportOffsetsM[i]);
    alignedX = alignedX && Math.abs(pt[0] - first[0]) <= SUPPORT_ALIGNMENT_TOLERANCE_M;
    alignedZ = alignedZ && Math.abs(pt[1] - first[1]) <= SUPPORT_ALIGNMENT_TOLERANCE_M;
    maxCoordM = Math.max(maxCoordM, Math.abs(pt[0]), Math.abs(pt[1]));
  }
  const invScale = 1.0 / (maxCoordM > WATER_EPSILON ? maxCoordM : 1.0);

  let sumU = 0.0;
  let sumV = 0.0;
  let uDotU = 0.0;
  let vDotV = 0.0;
  let uDotV = 0.0;
  for (let i = 0; i < count; i++) {
    const pt = requireWaterValue(supportOffsetsM[i]);
    const u = pt[0] * invScale;
    const v = pt[1] * invScale;
    sumU += u;
    sumV += v;
    uDotU += u * u;
    vDotV += v * v;
    uDotV += u * v;
  }

  const avgWeight = totalWeight / count;
  const multipliers = solvePlanarSupportMultipliers(
    alignedX,
    alignedZ,
    count,
    sumU,
    sumV,
    uDotU,
    vDotV,
    uDotV,
    2.0 * avgWeight * sumU,
    2.0 * avgWeight * sumV,
    2.0 * avgWeight * count - 2.0 * totalWeight,
  );
  if (!multipliers.ok) {
    return {
      ok: false,
      weights: new Array<number>(count).fill(0.0),
      diagnostic: multipliers.diagnostic,
    };
  }

  const weights = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    const pt = requireWaterValue(supportOffsetsM[i]);
    const w =
      avgWeight -
      0.5 *
        (pt[0] * invScale * multipliers.lamU +
          pt[1] * invScale * multipliers.lamV +
          multipliers.lamC);
    weights[i] = w;
    if (!(w >= 0.0)) {
      return {
        ok: false,
        weights,
        diagnostic: {
          reason: 'center-of-mass-outside-support',
          message: 'Center of mass lies outside the convex horizontal hull of the active pontoons.',
        },
      };
    }
  }

  return { ok: true, weights };
}

/**
 * Computes static equilibrium load-distribution fractions across enabled pontoons in the XZ plane.
 * When the support geometry is degenerate or does not enclose the COM, returns valid=false with a
 * structured diagnostic while retaining each pontoon's fallback coefficient (default 1.0).
 */
export function computeWaterPontoonCoefficients(
  points: readonly WaterPontoonCoefficientPoint[],
  localCenterOfMassM: Vec3,
  centerPontoonsOnCOM = true,
): WaterPontoonCoefficients {
  let configurationMask = 0;
  const enabledIndices: number[] = [];
  const supportOffsetsXZ: [number, number][] = [];

  for (let i = 0; i < points.length; i++) {
    const pt = requireWaterValue(points[i]);
    if (!pt.enabled) continue;
    configurationMask = (configurationMask | (i < 31 ? 1 << i : 0x80000000)) >>> 0;
    enabledIndices.push(i);

    const anchorX =
      pt.useCenterSocket || !centerPontoonsOnCOM
        ? pt.localLocationM[0]
        : pt.localLocationM[0] - localCenterOfMassM[0];
    const anchorZ =
      pt.useCenterSocket || !centerPontoonsOnCOM
        ? pt.localLocationM[2]
        : pt.localLocationM[2] - localCenterOfMassM[2];
    supportOffsetsXZ.push([anchorX - localCenterOfMassM[0], anchorZ - localCenterOfMassM[2]]);
  }

  const coefficients = points.map((pt) => pt.fallbackCoefficient ?? 1.0);
  const solved = solveMinimumVarianceSupportWeightsXZ(supportOffsetsXZ, 1.0);

  if (solved.ok) {
    for (let k = 0; k < enabledIndices.length; k++) {
      coefficients[requireWaterValue(enabledIndices[k])] = requireWaterValue(solved.weights[k]);
    }
  }

  return Object.freeze({
    configurationMask: configurationMask >>> 0,
    valid: solved.ok,
    coefficients: Object.freeze(coefficients),
    ...(solved.diagnostic !== undefined ? { diagnostic: solved.diagnostic } : {}),
  });
}

/** Bounded memoization cache for pontoon equilibrium coefficients keyed by geometry and active mask. */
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
 * Evaluates vertical buoyant lift (N) on a single spherical pontoon in SI units:
 *   F_y = w * clamp(V_sub * c_b(v_fwd) - max(d_1 * v_y + sgn(v_y) * d_2 * v_y^2, 0), 0, F_max).
 */
function computePontoonBuoyantForceY(
  settings: WaterBuoyancySettings,
  centerLocationM: Vec3,
  radiusM: number,
  waterHeightM: number,
  pontoonCoefficient: number,
  forwardSpeedMps: number,
  verticalVelocityYMps: number,
): Readonly<{ forceY: number; submergedVolumeM3: number }> {
  const bottomY = centerLocationM[1] - radiusM;
  const subVolumeM3 = sphericalCapVolumeM3(radiusM, waterHeightM - bottomY);

  const speedSpanMps = settings.rampMaxSpeedMps - settings.rampMinSpeedMps;
  const rampT =
    Math.abs(speedSpanMps) <= WATER_EPSILON
      ? forwardSpeedMps > settings.rampMinSpeedMps
        ? 1.0
        : 0.0
      : clampScalar((forwardSpeedMps - settings.rampMinSpeedMps) / speedSpanMps, 0.0, 1.0);
  const effectiveCoeffNPerM3 =
    settings.buoyancyCoefficientNPerM3 * (1.0 + rampT * (settings.rampMax - 1.0));

  const verticalDragN =
    settings.dampingNPerMps * verticalVelocityYMps +
    Math.sign(verticalVelocityYMps) *
      settings.dampingNPerMpsSquared *
      verticalVelocityYMps *
      verticalVelocityYMps;
  const upwardDampingN = -Math.max(verticalDragN, 0.0);

  const clampedForceN = clampScalar(
    subVolumeM3 * effectiveCoeffNPerM3 + upwardDampingN,
    0.0,
    Math.max(0.0, settings.maxBuoyantForceN),
  );
  return {
    forceY: clampedForceN * pontoonCoefficient,
    submergedVolumeM3: subVolumeM3,
  };
}

/**
 * Extracts the shortest-arc rotation axis and signed angle (degrees) aligning unitFrom onto unitTo.
 */
function shortestArcAxisAndAngleDeg(
  unitFrom: Vec3,
  unitTo: Vec3,
): Readonly<{ axis: Vec3; angleDeg: number }> {
  const dot = clampScalar(vec3Dot(unitFrom, unitTo), -1.0, 1.0);
  const angleRad = Math.acos(dot);
  const cross = vec3Cross(unitFrom, unitTo);
  const crossLen = Math.hypot(cross[0], cross[1], cross[2]);

  if (crossLen > WATER_EPSILON) {
    return {
      axis: [cross[0] / crossLen, cross[1] / crossLen, cross[2] / crossLen],
      angleDeg: angleRad * RAD_TO_DEG,
    };
  }
  if (dot < 0.0) {
    // 180-degree antiparallel case: choose any stable unit vector orthogonal to unitFrom.
    const ref: Vec3 =
      Math.abs(unitFrom[0]) > Math.abs(unitFrom[1]) && Math.abs(unitFrom[0]) > Math.abs(unitFrom[2])
        ? [0.0, 1.0, 0.0]
        : [-1.0, 0.0, 0.0];
    const orth = vec3SafeNormal(vec3Cross(unitFrom, ref));
    return { axis: orth, angleDeg: 180.0 };
  }
  return { axis: [1.0, 0.0, 0.0], angleDeg: 0.0 };
}

/** Computes PD spring-damper torque aligning the vessel's configured local axis with river flow. */
function computeDownstreamAngularTorqueNm(
  body: WaterBuoyancyRigidBodyState,
  settings: WaterBuoyancySettings,
  riverPontoon: WaterPontoonTrace,
): Vec3 {
  const axisLocal = vec3SafeNormal(settings.downstreamAxisOfRotation);
  const flowDir = vec3SafeNormal(riverPontoon.waterVelocityMps);
  if (
    Math.hypot(axisLocal[0], axisLocal[1], axisLocal[2]) <= WATER_EPSILON ||
    Math.hypot(flowDir[0], flowDir[1], flowDir[2]) <= WATER_EPSILON
  ) {
    return ZERO_VEC3;
  }

  const worldAlignmentAxis = rotateWaterVector(body.rotation, axisLocal);
  const { axis, angleDeg } = shortestArcAxisAndAngleDeg(worldAlignmentAxis, flowDir);

  const maxAccel = Math.max(0.0, Math.abs(settings.downstreamMaxAcceleration));
  const rawAccel =
    (angleDeg * settings.downstreamRotationStiffness -
      vec3Dot(body.angularVelocityRadps, axis) * settings.downstreamRotationAngularDamping) *
    settings.downstreamRotationStrength;
  const clampedAccel = clampScalar(rawAccel, -maxAccel, maxAccel);

  return waterWorldInertiaTorque(
    vec3Scale(axis, clampedAccel),
    body.principalInertiaKgM2,
    body.rotation,
    body.principalInertiaLocalRotation,
  );
}

/** Computes river current advection and lateral channel-centering force in SI Newtons. */
function computeRiverWaterForceN(
  body: WaterBuoyancyRigidBodyState,
  settings: WaterBuoyancySettings,
  riverPontoon: WaterPontoonTrace,
  riverCandidate: SolverSafeWaterBodyCandidate,
  deltaSeconds: number,
): Vec3 {
  if (
    !(deltaSeconds > WATER_EPSILON) ||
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
  const centerlinePosM = splineEval.positionM;

  let lateralDir: Vec3 = ZERO_VEC3;
  let lateralScale = 1.0;

  if (settings.riverShoreFactor >= 0.0) {
    lateralDir = vec3SafeNormalXZ(vec3Sub(riverPontoon.centerLocationM, centerlinePosM));
  } else {
    const toCenterXZ: Vec3 = [
      centerlinePosM[0] - riverPontoon.centerLocationM[0],
      0.0,
      centerlinePosM[2] - riverPontoon.centerLocationM[2],
    ];
    lateralDir = vec3SafeNormalXZ(toCenterXZ);
    const radialDistM = Math.hypot(toCenterXZ[0], toCenterXZ[2]);
    const pathWidthM = Math.max(WATER_EPSILON, settings.riverTraversalPathWidthM);
    const excessDistM = radialDistM - pathWidthM;

    if (excessDistM > 0.0) {
      lateralScale = excessDistM / pathWidthM;
    } else {
      const lateralSpeed = vec3Dot(body.linearVelocityMps, vec3SafeNormal(lateralDir));
      const maxAccel = Math.max(WATER_EPSILON, Math.abs(settings.maxRiverAccelerationMps2));
      lateralScale = -(lateralSpeed / maxAccel) * ((2.0 * radialDistM) / pathWidthM);
    }
  }

  const scaledFlowVelMps = vec3Scale(
    splineEval.velocityVectorMPerSec,
    settings.riverVelocityStrength,
  );
  const riverSpeedMps = splineEval.velocityScalarMPerSec;
  const bodySpeedAlongFlow = vec3Dot(body.linearVelocityMps, vec3SafeNormal(scaledFlowVelMps));
  const effectiveBodySpeed = settings.allowFastUpstream
    ? bodySpeedAlongFlow
    : Math.abs(bodySpeedAlongFlow);
  const applyCurrent = effectiveBodySpeed < riverSpeedMps;

  let totalAccelMps2: Vec3 = ZERO_VEC3;
  if (applyCurrent || settings.alwaysAllowLateralPush) {
    const lateralTargetVelMps = vec3Scale(
      lateralDir,
      lateralScale * Math.abs(settings.riverShoreFactor),
    );
    const lateralAccelMps2 = clampVectorMagnitude(
      vec3Scale(lateralTargetVelMps, 1.0 / deltaSeconds),
      settings.maxLateralAccelerationMps2,
    );
    totalAccelMps2 = vec3Add(totalAccelMps2, lateralAccelMps2);
  }

  if (applyCurrent) {
    const flowAccelMps2 = clampVectorMagnitude(
      vec3Scale(scaledFlowVelMps, 1.0 / deltaSeconds),
      settings.maxRiverAccelerationMps2,
    );
    totalAccelMps2 = vec3Add(totalAccelMps2, flowAccelMps2);
  }

  return freezeVec3(
    totalAccelMps2[0] * body.massKg,
    totalAccelMps2[1] * body.massKg,
    totalAccelMps2[2] * body.massKg,
  );
}

/**
 * Evaluates horizontal linear + quadratic hydrodynamic drag force directly in SI Newtons.
 */
function computeLinearDragForceN(
  body: WaterBuoyancyRigidBodyState,
  settings: WaterBuoyancySettings,
  inWaterBody: boolean,
): Vec3 {
  if (!settings.applyDrag || !inWaterBody) return ZERO_VEC3;

  const vx = body.linearVelocityMps[0];
  const vz = body.linearVelocityMps[2];
  const horizSpeedMps = Math.hypot(vx, vz);
  if (!(horizSpeedMps > WATER_EPSILON)) return ZERO_VEC3;

  const clampedSpeedMps = clampScalar(horizSpeedMps, 0.0, Math.abs(settings.maxDragSpeedMps));
  const decelMps2 =
    clampedSpeedMps * settings.linearDragCoefficient * LINEAR_DRAG_TO_SI_INV_SEC +
    clampedSpeedMps *
      clampedSpeedMps *
      settings.quadraticDragCoefficient *
      QUADRATIC_DRAG_TO_SI_INV_M;

  const invSpeed = 1.0 / horizSpeedMps;
  return freezeVec3(
    -decelMps2 * vx * invSpeed * body.massKg,
    0.0,
    -decelMps2 * vz * invSpeed * body.massKg,
  );
}

/** Evaluates linear rotational damping torque in SI N*m when the body is wet. */
function computeAngularDragTorqueNm(
  body: WaterBuoyancyRigidBodyState,
  settings: WaterBuoyancySettings,
  inWaterBody: boolean,
): Vec3 {
  if (!settings.applyDrag || !inWaterBody) return ZERO_VEC3;
  const alphaRadps2: Vec3 = [
    -body.angularVelocityRadps[0] * settings.angularDragPerSecond,
    -body.angularVelocityRadps[1] * settings.angularDragPerSecond,
    -body.angularVelocityRadps[2] * settings.angularDragPerSecond,
  ];
  return waterWorldInertiaTorque(
    alphaRadps2,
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

function precomputeRiverSplineKeysForPontoon(
  pontoon: WaterPontoon,
  centerLocationM: Vec3,
  sortedCandidates: readonly SolverSafeWaterBodyCandidate[],
): Map<string, number> {
  const keys = new Map<string, number>();
  for (const candidate of sortedCandidates) {
    if (candidate.bodyType !== 'river' || candidate.compiledSpline === undefined) {
      continue;
    }
    const cache = pontoon.splineSegmentCache ?? new Map<string, number>();
    keys.set(
      candidate.bodyGuid,
      getWaterSplineKeyFast(
        centerLocationM,
        candidate.compiledSpline,
        cache,
        candidate.bodyGuid,
        candidate.snapshot.worldMatrixM,
      ),
    );
  }
  return keys;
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
  let deepestImmersionM = -1.0;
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

    if (isInWater && queryImmersion > deepestImmersionM) {
      deepestImmersionM = queryImmersion;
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
  readonly forwardSpeedMps: number;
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
    ctx.forwardSpeedMps,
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

/** Pure synchronous rigid-body buoyancy step returning SI forces, torques, and splash/wake contacts. */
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
    forwardSpeedMps,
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
