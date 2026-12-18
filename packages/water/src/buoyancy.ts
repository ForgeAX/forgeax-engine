// Synchronous fixed-step spherical pontoon buoyancy solver aligned with UE 5.8 BuoyancyComponent & BuoyancySubsystem.
import type {
  PhysicsBodyDynamics,
  PhysicsFixedError,
  PhysicsSensorOverlap,
  PhysicsSensorOverlaps,
  PhysicsWorld,
} from '@forgeax/engine-physics';
import { err, ok, type Result, WATER_BUOYANCY_DEFAULTS } from '@forgeax/engine-types';
import {
  requireWaterValue,
  type Vec3,
  type WaterError,
  WaterQueryFlags,
  type WaterQueryResult,
} from './contracts.js';
import { vecAdd, vecCross, vecDot, vecNormalize, vecScale, vecSub } from './mesh-transforms.js';
import { type WaterQueryBodySnapshot, waterSplineSample } from './query.js';
import type { WaterSystem } from './system.js';
import { finiteVec, nonnegative, positive } from './validation-schema.js';

export { WATER_BUOYANCY_DEFAULTS } from '@forgeax/engine-types';

type BuoyancyDefaults = typeof WATER_BUOYANCY_DEFAULTS;
export type WaterBuoyancySettings = {
  readonly [K in keyof BuoyancyDefaults]: BuoyancyDefaults[K] extends boolean ? boolean : number;
};

export interface WaterPontoonPriorState {
  readonly inWater: boolean;
  readonly bodyGuid?: string;
  readonly bodyGeneration?: number;
  readonly waterYM?: number;
  readonly waterVelocityMps?: Vec3;
}

export interface WaterPontoon {
  readonly id: string;
  readonly radiusM: number;
  readonly enabled: boolean;
  readonly centerM: Vec3;
  readonly coefficientPositionM: Vec3;
  readonly anchor: 'relative' | 'socket';
  readonly previousWaterState?: WaterPontoonPriorState;
}

export interface WaterBuoyancyErrorDetail {
  readonly kind: string;
  readonly reason: string;
  readonly [key: string]: unknown;
}

export type WaterBuoyancyErrorCode =
  | 'buoyancy-config-invalid'
  | 'buoyancy-physics-unsupported'
  | 'buoyancy-candidate-rejected';

export interface WaterBuoyancyError {
  readonly code: WaterBuoyancyErrorCode;
  readonly expected: string;
  readonly hint: string;
  readonly detail: WaterBuoyancyErrorDetail;
  readonly coefficientSolve?: WaterPontoonCoefficients;
}

export type WaterBuoyancyFailure = WaterBuoyancyError | WaterError | PhysicsFixedError;

export interface WaterPontoonCoefficientDiagnostic {
  readonly code: 'sprung-axis-singular';
  readonly axis: 'x' | 'z';
  readonly determinantM2: number;
  readonly thresholdM2: 1e-14;
}

export interface WaterBuoyancyStepInput {
  readonly physics: Pick<PhysicsWorld, 'applyBodyForceAtPoint' | 'applyBodyTorque' | 'wakeBody'>;
  readonly water: Pick<WaterSystem, 'queryBody'>;
  readonly dynamics: PhysicsBodyDynamics;
  readonly overlaps: PhysicsSensorOverlaps;
  readonly pontoons: readonly WaterPontoon[];
  readonly settings: WaterBuoyancySettings;
  readonly fixedDeltaSeconds: number;
  readonly fixedTimeSeconds: number;
  readonly isSleeping?: boolean;
  readonly gravityMps2?: Vec3;
  readonly resolveBody: (
    overlap: PhysicsSensorOverlap,
  ) => Result<WaterQueryBodySnapshot, WaterBuoyancyFailure>;
  readonly coefficientCache: WaterBuoyancyCoefficientCache;
}

export type WaterPontoonCoefficientPoint = Readonly<{
  id: string;
  enabled: boolean;
  anchor: WaterPontoon['anchor'];
  coefficientSpace: 'root-local' | 'socket-parent-local';
  coefficientPositionM: Vec3;
  massFramePositionM: Vec3;
}>;

export type WaterPontoonCoefficients = Readonly<{
  sourceSuccess: boolean;
  sourceStatus: 'computed' | 'not-invoked';
  centerOfMassM: Vec3;
  centerPontoonsOnCOM: boolean;
  branch: CoefficientBranch;
  points: readonly WaterPontoonCoefficientPoint[];
  coefficients: readonly number[];
  diagnostics: readonly WaterPontoonCoefficientDiagnostic[];
}>;

export interface WaterBuoyancyCandidateTrace {
  readonly overlap: PhysicsSensorOverlap;
  readonly bodyGuid?: string;
  readonly bodyGeneration?: number;
  readonly splineSample?: SplineSample;
  readonly result: Result<WaterQueryResult, WaterBuoyancyFailure>;
  readonly isInWater: boolean;
}

export interface WaterBuoyancyForceEvent {
  readonly physicsStep: number;
  readonly rootEntity: number;
  readonly rootGeneration: number;
  readonly pontoonId: string;
  readonly bodyGuid: string;
  readonly bodyGeneration: number;
  readonly positionM: Vec3;
  readonly forceN: Vec3;
  readonly torqueNm: Vec3;
}

type CoefficientBranch =
  | 'unselected'
  | 'inactive'
  | 'single'
  | 'pair'
  | 'axis-x'
  | 'axis-z'
  | 'general';
type ContactNoneReason =
  | 'exited'
  | 'surface-unavailable'
  | 'tangent'
  | 'submerged'
  | 'above-surface';
type SplineSample = NonNullable<ReturnType<typeof waterSplineSample>>;
type BuoyancyVoidResult = Result<void, WaterBuoyancyFailure>;

const SETTINGS_KEYS = Object.keys(WATER_BUOYANCY_DEFAULTS) as (keyof WaterBuoyancySettings)[];
const ZERO_VEC3: Vec3 = Object.freeze([0, 0, 0]);
const DEFAULT_GRAVITY_MPS2: Vec3 = Object.freeze([0, -9.81, 0]);
const EMPTY_FROZEN_LIST: readonly never[] = Object.freeze([]);
const NOOP_OK: BuoyancyVoidResult = ok(undefined);
const FORCE_EPSILON_N = 1e-6;
const EQUILIBRIUM_RIVER_FORCE_N = 1e-4;
const EQUILIBRIUM_LINEAR_SLEEP_SPEED_MPS = 0.005;
const EQUILIBRIUM_ANGULAR_SLEEP_SPEED_RADPS = 0.01;
const WAKE_EVENT_SPEED_THRESHOLD = 0.05;
const SLEEP_WATER_HEIGHT_DEADBAND_M = 0.002;
const SLEEP_WATER_SPEED_DEADBAND_MPS = 0.02;
const WAKE_LINEAR_ACCEL_THRESHOLD_MPS2 = 0.05;
const WAKE_ANGULAR_ACCEL_THRESHOLD_RADPS2 = 0.05;
const MAX_BUOYANCY_STEP_SECONDS = 1;
// Float32-safe single-step momentum ceiling factor (prevents f32 invMass*dt rounding overshoot in Rapier WASM).
const SEMI_IMPLICIT_MAX_IMPULSE_FRACTION = 1 - 1e-5;
const BUOYANCY_QUERY_FLAGS =
  WaterQueryFlags.ComputeLocation |
  WaterQueryFlags.ComputeNormal |
  WaterQueryFlags.ComputeImmersionDepth |
  WaterQueryFlags.ComputeVelocity |
  WaterQueryFlags.IncludeWaves;

const freezeVec3 = (v: Vec3): Vec3 => Object.freeze([v[0], v[1], v[2]]);
const magnitudeVec3 = (v: Vec3): number => Math.hypot(v[0], v[1], v[2]);
const clampNumber = (v: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, v));
const sanitizeZero = (v: number): number => (v === 0 ? 0 : v);
const isFiniteQuat = (q: PhysicsBodyDynamics['rotation']): boolean =>
  finiteVec(q, 4) && Math.hypot(q[0], q[1], q[2], q[3]) > 1e-12;

function normalizeQuat(q: PhysicsBodyDynamics['rotation']): PhysicsBodyDynamics['rotation'] {
  const norm = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / norm, q[1] / norm, q[2] / norm, q[3] / norm];
}

function buoyancyFailure(
  kind: string,
  reason: string,
  extra?: Record<string, unknown>,
  code: WaterBuoyancyErrorCode = 'buoyancy-config-invalid',
): WaterBuoyancyError {
  return {
    code,
    expected: 'finite enabled pontoon geometry, source settings and completed Physics/Water input',
    hint: 'repair the named source; rejected pontoons never apply force',
    detail: { kind, reason, ...extra },
  };
}

export function sphericalCapVolumeM3(radiusM: number, immersionM: number): number {
  const h = clampNumber(immersionM, 0, 2 * radiusM);
  return (Math.PI / 3) * h * h * (3 * radiusM - h);
}

function findCoefficientInputIssue(
  pontoons: readonly WaterPontoon[],
  centerOfMassM: Vec3,
): WaterBuoyancyError | undefined {
  if (!finiteVec(centerOfMassM, 3)) {
    return buoyancyFailure('coefficient', 'non-finite-input', { field: 'center-of-mass' });
  }
  const pontoonIndex = pontoons.findIndex((p) => !finiteVec(p.coefficientPositionM, 3));
  return pontoonIndex < 0
    ? undefined
    : buoyancyFailure('coefficient', 'non-finite-input', {
        field: 'coefficient-position',
        pontoonIndex,
      });
}

function solveAxisAlignedCoefficients(
  points: readonly Vec3[],
  axisIndex: 0 | 2,
  diagnostics: WaterPontoonCoefficientDiagnostic[],
): { branch: CoefficientBranch; result: Result<number[], WaterBuoyancyError> } {
  const count = points.length;
  const uniformWeight = 1 / count;
  let axisSum = 0;
  let squaredSum = 0;
  for (const point of points) {
    const coord = point[axisIndex];
    axisSum += coord;
    squaredSum += coord * coord;
  }
  const determinant = count * squaredSum - axisSum * axisSum;
  const isSingular = Math.abs(determinant) <= 1e-14;
  const axis = axisIndex === 0 ? 'x' : 'z';
  if (isSingular) {
    diagnostics.push({
      code: 'sprung-axis-singular',
      axis,
      determinantM2: determinant,
      thresholdM2: 1e-14,
    });
  }
  const slope = isSingular ? -1e4 * uniformWeight * axisSum : -axisSum / determinant;
  const offset = isSingular ? 0 : (uniformWeight * axisSum * axisSum) / determinant;
  return {
    branch: axis === 'x' ? 'axis-x' : 'axis-z',
    result: ok(
      points.map((p) => sanitizeZero(Math.fround(uniformWeight + slope * p[axisIndex] + offset))),
    ),
  };
}

function solveGeneralPlanarCoefficients(
  points: readonly Vec3[],
): Result<number[], WaterBuoyancyError> {
  const count = points.length;
  const uniformWeight = 1 / count;
  let sumX = 0;
  let sumZ = 0;
  let sumXX = 0;
  let sumXZ = 0;
  let sumZZ = 0;
  for (const [px, , pz] of points) {
    sumX += px;
    sumZ += pz;
    sumXX += px * px;
    sumXZ += px * pz;
    sumZZ += pz * pz;
  }
  const cofactorXX = sumZZ * count - sumZ * sumZ;
  const cofactorXZ = sumX * sumZ - sumXZ * count;
  const cofactorXC = sumXZ * sumZ - sumZZ * sumX;
  const determinant = sumXX * cofactorXX + sumXZ * cofactorXZ + sumX * cofactorXC;
  if (Math.abs(determinant) <= 1e-18) {
    return err(
      buoyancyFailure('coefficient', 'singular-general', {
        determinantM4: determinant,
        thresholdM4: 1e-18,
      }),
    );
  }
  const rhsX = -uniformWeight * sumX;
  const rhsZ = -uniformWeight * sumZ;
  const slopeX = (cofactorXX * rhsX + cofactorXZ * rhsZ) / determinant;
  const slopeZ = (cofactorXZ * rhsX + (sumXX * count - sumX * sumX) * rhsZ) / determinant;
  const offset = (cofactorXC * rhsX + (sumXZ * sumX - sumXX * sumZ) * rhsZ) / determinant;
  return ok(
    points.map((p) =>
      sanitizeZero(Math.fround(uniformWeight + slopeX * p[0] + slopeZ * p[2] + offset)),
    ),
  );
}

function solveActivePontoonWeights(
  points: readonly Vec3[],
  diagnostics: WaterPontoonCoefficientDiagnostic[],
): { branch: CoefficientBranch; result: Result<number[], WaterBuoyancyError> } {
  const first = points[0];
  if (!first || points.length === 1) return { branch: 'single', result: ok([1]) };
  const second = points[1];
  if (points.length === 2 && second) {
    const dx = second[0] - first[0];
    const dz = second[2] - first[2];
    const firstWeight = sanitizeZero(
      Math.fround(
        Math.hypot(dx, dz) <= 1e-10 ? 0.5 : (-first[0] * dx - first[2] * dz) / (dx * dx + dz * dz),
      ),
    );
    return {
      branch: 'pair',
      result: ok([firstWeight, sanitizeZero(Math.fround(1 - firstWeight))]),
    };
  }
  if (points.every((p) => Math.abs(p[2] - first[2]) <= 0.001)) {
    return solveAxisAlignedCoefficients(points, 0, diagnostics);
  }
  if (points.every((p) => Math.abs(p[0] - first[0]) <= 0.001)) {
    return solveAxisAlignedCoefficients(points, 2, diagnostics);
  }
  return { branch: 'general', result: solveGeneralPlanarCoefficients(points) };
}

export function computeWaterPontoonCoefficients(
  pontoons: readonly WaterPontoon[],
  centerOfMassM: Vec3,
  centerPontoonsOnCOM = true,
  allowInactive = false,
): Result<WaterPontoonCoefficients, WaterBuoyancyError> {
  const activeIndices: number[] = [];
  const points: WaterPontoonCoefficientPoint[] = pontoons.map((pontoon, index) => {
    if (pontoon.enabled) activeIndices.push(index);
    const isRelative = pontoon.anchor === 'relative';
    const localPosition =
      isRelative && centerPontoonsOnCOM
        ? vecSub(pontoon.coefficientPositionM, centerOfMassM)
        : pontoon.coefficientPositionM;
    return {
      id: pontoon.id,
      enabled: pontoon.enabled,
      anchor: pontoon.anchor,
      coefficientSpace: isRelative ? 'root-local' : 'socket-parent-local',
      coefficientPositionM: [...pontoon.coefficientPositionM],
      massFramePositionM: vecSub(localPosition, centerOfMassM),
    };
  });

  const diagnostics: WaterPontoonCoefficientDiagnostic[] = [];
  let branch: CoefficientBranch = 'unselected';
  const buildOutcome = (
    sourceSuccess: boolean,
    weights: readonly number[],
    sourceStatus: 'computed' | 'not-invoked' = 'computed',
  ): WaterPontoonCoefficients => {
    const coefficients = new Array<number>(points.length).fill(0);
    for (let i = 0; i < activeIndices.length; i++) {
      coefficients[requireWaterValue(activeIndices[i])] = weights[i] ?? 0;
    }
    return {
      sourceSuccess,
      sourceStatus,
      centerOfMassM: [...centerOfMassM],
      centerPontoonsOnCOM,
      branch,
      points,
      coefficients,
      diagnostics,
    };
  };
  const failSolve = (
    baseError: WaterBuoyancyError,
    weights: readonly number[] = [],
    sourceStatus: 'computed' | 'not-invoked' = 'computed',
  ): Result<never, WaterBuoyancyError> =>
    err({ ...baseError, coefficientSolve: buildOutcome(false, weights, sourceStatus) });

  const inputIssue = findCoefficientInputIssue(pontoons, centerOfMassM);
  if (inputIssue) return failSolve(inputIssue, [], 'not-invoked');
  if (activeIndices.length === 0 && allowInactive) {
    branch = 'inactive';
    return ok(buildOutcome(false, [], 'not-invoked'));
  }
  if (activeIndices.length === 0 || activeIndices.length > 32) {
    return failSolve(
      buoyancyFailure('coefficient', 'active-count', { count: activeIndices.length }),
      [],
      'not-invoked',
    );
  }
  const activePositions = activeIndices.map(
    (slot) => requireWaterValue(points[slot]).massFramePositionM,
  );
  const solved = solveActivePontoonWeights(activePositions, diagnostics);
  branch = solved.branch;
  if (!solved.result.ok) return failSolve(solved.result.error);
  const weights = solved.result.value;
  if (weights.some((w) => !Number.isFinite(w) || w < 0)) {
    return failSolve(
      buoyancyFailure('coefficient', 'stored-fraction-invalid', { weights }),
      weights,
    );
  }
  return ok(buildOutcome(true, weights));
}

export class WaterBuoyancyCoefficientCache {
  private readonly cachedSolves = new Map<
    number,
    Result<WaterPontoonCoefficients, WaterBuoyancyError>
  >();

  resolve(pontoons: readonly WaterPontoon[], centerOfMassM: Vec3, centerPontoonsOnCOM: boolean) {
    const enabledMask = pontoons.reduce(
      (mask, pontoon, index) => (pontoon.enabled ? (mask | (1 << index)) >>> 0 : mask),
      0,
    );
    if (findCoefficientInputIssue(pontoons, centerOfMassM)) {
      return {
        enabledMask,
        hit: false,
        result: computeWaterPontoonCoefficients(pontoons, centerOfMassM, centerPontoonsOnCOM),
      } as const;
    }
    const existing = this.cachedSolves.get(enabledMask);
    if (existing !== undefined) {
      const cachedCount = (existing.ok ? existing.value : existing.error.coefficientSolve)?.points
        .length;
      if (cachedCount !== undefined && cachedCount !== pontoons.length) {
        return {
          enabledMask,
          hit: false,
          result: err(
            buoyancyFailure('coefficient', 'cache-layout-mismatch', {
              expectedCount: cachedCount,
              actualCount: pontoons.length,
            }),
          ),
        } as const;
      }
      return { enabledMask, hit: true, result: existing } as const;
    }
    const computed = computeWaterPontoonCoefficients(
      pontoons,
      centerOfMassM,
      centerPontoonsOnCOM,
      true,
    );
    this.cachedSolves.set(enabledMask, computed);
    return { enabledMask, hit: false, result: computed } as const;
  }
}

export function rotateWaterVector(quaternion: PhysicsBodyDynamics['rotation'], vector: Vec3): Vec3 {
  const imaginary: Vec3 = [quaternion[0], quaternion[1], quaternion[2]];
  const twiceCross = vecScale(vecCross(imaginary, vector), 2);
  return vecAdd(
    vector,
    vecAdd(vecScale(twiceCross, quaternion[3]), vecCross(imaginary, twiceCross)),
  );
}

const rotateInverseQuat = (q: PhysicsBodyDynamics['rotation'], v: Vec3): Vec3 =>
  rotateWaterVector([-q[0], -q[1], -q[2], q[3]], v);

export function transformAnchoredWaterPoint(
  worldMatrix: ArrayLike<number>,
  localOffsetM: Vec3,
  sceneInverseRotation: PhysicsBodyDynamics['rotation'],
  dynamics?: Pick<PhysicsBodyDynamics, 'positionM' | 'rotation'>,
): Vec3 {
  const [lx, ly, lz] = localOffsetM;
  const affineOffset: Vec3 = [
    requireWaterValue(worldMatrix[0]) * lx +
      requireWaterValue(worldMatrix[4]) * ly +
      requireWaterValue(worldMatrix[8]) * lz,
    requireWaterValue(worldMatrix[1]) * lx +
      requireWaterValue(worldMatrix[5]) * ly +
      requireWaterValue(worldMatrix[9]) * lz,
    requireWaterValue(worldMatrix[2]) * lx +
      requireWaterValue(worldMatrix[6]) * ly +
      requireWaterValue(worldMatrix[10]) * lz,
  ];
  if (!dynamics) {
    return [
      requireWaterValue(worldMatrix[12]) + affineOffset[0],
      requireWaterValue(worldMatrix[13]) + affineOffset[1],
      requireWaterValue(worldMatrix[14]) + affineOffset[2],
    ];
  }
  return vecAdd(
    dynamics.positionM,
    rotateWaterVector(dynamics.rotation, rotateWaterVector(sceneInverseRotation, affineOffset)),
  );
}

function transformWorldPrincipalInertia(
  dynamics: PhysicsBodyDynamics,
  worldVector: Vec3,
  invertInertia: boolean,
): Vec3 {
  const bodyRot = normalizeQuat(dynamics.rotation);
  const inertiaRot = normalizeQuat(dynamics.principalInertiaLocalRotation);
  const [lx, ly, lz] = rotateInverseQuat(inertiaRot, rotateInverseQuat(bodyRot, worldVector));
  const [ix, iy, iz] = dynamics.principalInertiaKgM2;
  const scaled: Vec3 = invertInertia
    ? [ix > 1e-12 ? lx / ix : 0, iy > 1e-12 ? ly / iy : 0, iz > 1e-12 ? lz / iz : 0]
    : [lx * ix, ly * iy, lz * iz];
  return rotateWaterVector(bodyRot, rotateWaterVector(inertiaRot, scaled));
}

export function waterWorldInertiaTorque(
  dynamics: PhysicsBodyDynamics,
  angularAccelerationRadps2: Vec3,
): Vec3 {
  return transformWorldPrincipalInertia(dynamics, angularAccelerationRadps2, false);
}

function selectDeepestWaterOverlap(
  input: WaterBuoyancyStepInput,
  pontoonCenterM: Vec3,
  queryPointM: Vec3,
) {
  const candidateRoster: WaterBuoyancyCandidateTrace[] = [];
  let selectedBody: WaterQueryBodySnapshot | undefined;
  let selectedSplineSample: SplineSample | undefined;
  let deepestImmersionM = -1;
  let selectedWaterVelocityMps: Vec3 = ZERO_VEC3;

  for (const overlap of input.overlaps.current) {
    const resolved = input.resolveBody(overlap);
    if (!resolved.ok) {
      candidateRoster.push({ overlap, result: resolved, isInWater: false });
      continue;
    }
    const body = resolved.value;
    const splineSample = waterSplineSample(body, pontoonCenterM);
    const result = input.water.queryBody(body.guid, {
      positionM: queryPointM,
      flags: BUOYANCY_QUERY_FLAGS,
      timeSeconds: input.fixedTimeSeconds,
      expectedBodyGeneration: body.sceneGeneration,
      ...(splineSample ? { splineKey: splineSample.key } : {}),
    });
    const hit = result.ok && !result.value.excluded ? result.value : undefined;
    const immersionM = hit?.valid.has('immersion') ? (hit.immersionM ?? -1) : -1;
    candidateRoster.push({
      overlap,
      bodyGuid: body.guid,
      bodyGeneration: body.sceneGeneration,
      ...(splineSample ? { splineSample } : {}),
      result,
      isInWater: immersionM > 0,
    });
    if (immersionM > 0 && immersionM > deepestImmersionM) {
      selectedBody = body;
      selectedSplineSample = splineSample;
      deepestImmersionM = immersionM;
      selectedWaterVelocityMps = hit?.velocityMPerSec ?? ZERO_VEC3;
    }
  }
  for (const overlap of input.overlaps.stale) {
    candidateRoster.push({
      overlap,
      result: err(
        buoyancyFailure('candidate', 'stale-collider', { overlap }, 'buoyancy-candidate-rejected'),
      ),
      isInWater: false,
    });
  }
  return {
    candidateRoster: candidateRoster as readonly WaterBuoyancyCandidateTrace[],
    selectedBody,
    selectedSplineSample,
    deepestImmersionM,
    selectedWaterVelocityMps,
  };
}

function evaluatePontoonSubmersion(
  input: WaterBuoyancyStepInput,
  solvedCoefficients: WaterPontoonCoefficients,
  rampCoefficientNPerM3: number,
  dampingN: number,
  index: number,
) {
  const { dynamics } = input;
  const pontoon = requireWaterValue(input.pontoons[index]);
  const queryPointM: Vec3 = [
    pontoon.centerM[0],
    pontoon.centerM[1] - pontoon.radiusM - 1,
    pontoon.centerM[2],
  ];
  const selection = pontoon.enabled
    ? selectDeepestWaterOverlap(input, pontoon.centerM, queryPointM)
    : undefined;
  const selectedBody = selection?.selectedBody;
  const deepestImmersionM = selection?.deepestImmersionM ?? -1;
  const waterYM = deepestImmersionM > 0 ? queryPointM[1] + deepestImmersionM : undefined;
  const immersionM = waterYM === undefined ? -1 : waterYM - (pontoon.centerM[1] - pontoon.radiusM);
  const isSubmerged = pontoon.enabled && waterYM !== undefined;
  const volumeM3 = isSubmerged ? sphericalCapVolumeM3(pontoon.radiusM, immersionM) : 0;
  const coefficient = solvedCoefficients.coefficients[index] ?? 0;
  const preCapForceN = volumeM3 * rampCoefficientNPerM3 + dampingN;
  const postCapForceN = clampNumber(preCapForceN, 0, input.settings.maxBuoyantForceN);
  const buoyancyForceN: Vec3 = [0, isSubmerged ? postCapForceN * coefficient : 0, 0];
  const { id: pontoonId, ...pointInfo } = requireWaterValue(solvedCoefficients.points[index]);

  return {
    isRiver: selectedBody?.asset.type === 'river',
    trace: {
      physicsStep: dynamics.nextFixedStep,
      completedOverlapStep: input.overlaps.completedStep,
      fixedDeltaSeconds: input.fixedDeltaSeconds,
      fixedTimeSeconds: input.fixedTimeSeconds,
      rootEntity: dynamics.entity,
      rootGeneration: dynamics.generation,
      pontoonId,
      ...pointInfo,
      centerM: pontoon.centerM,
      radiusM: pontoon.radiusM,
      queryPointM,
      candidateRoster:
        selection?.candidateRoster ?? (EMPTY_FROZEN_LIST as readonly WaterBuoyancyCandidateTrace[]),
      queryFlags: BUOYANCY_QUERY_FLAGS,
      ...(selection?.selectedSplineSample ? { splineSample: selection.selectedSplineSample } : {}),
      ...(waterYM !== undefined && selectedBody
        ? {
            selectedBodyGuid: selectedBody.guid,
            selectedBodyGeneration: selectedBody.sceneGeneration,
            waterYM,
            waterVelocityMps: selection?.selectedWaterVelocityMps ?? ZERO_VEC3,
          }
        : {}),
      immersionM,
      volumeM3,
      sprungMassKg: dynamics.massKg * coefficient,
      coefficient,
      rampCoefficientNPerM3,
      dampingN,
      preCapForceN,
      postCapForceN,
      buoyancyForceN,
      riverForceN: ZERO_VEC3,
      dragForceN: ZERO_VEC3,
      applicationPointM: pontoon.centerM,
      torqueNm: vecCross(vecSub(pontoon.centerM, dynamics.centerOfMassM), buoyancyForceN),
      inWater: isSubmerged && immersionM >= 0,
      result: NOOP_OK,
    },
  };
}

type MutablePontoonTrace = ReturnType<typeof evaluatePontoonSubmersion>['trace'];
export type WaterPontoonTrace = Readonly<MutablePontoonTrace>;

export function buildWaterPlaneIntersection(
  sphereCenterM: Vec3,
  sphereRadiusM: number,
  surfaceYM: number,
  waterVelocityMps: Vec3,
  dynamics?: Pick<
    PhysicsBodyDynamics,
    'centerOfMassM' | 'linearVelocityMps' | 'angularVelocityRadps'
  >,
) {
  const verticalOffsetM = surfaceYM - sphereCenterM[1];
  const positionM = freezeVec3([sphereCenterM[0], surfaceYM, sphereCenterM[2]]);
  const pointVelocity = dynamics
    ? vecAdd(
        dynamics.linearVelocityMps,
        vecCross(dynamics.angularVelocityRadps, vecSub(positionM, dynamics.centerOfMassM)),
      )
    : ZERO_VEC3;
  return Object.freeze({
    kind: 'water-plane-intersection' as const,
    positionM,
    radiusM: Math.sqrt(sphereRadiusM * sphereRadiusM - verticalOffsetM * verticalOffsetM),
    relativeVelocityMps: freezeVec3(vecSub(pointVelocity, waterVelocityMps)),
  });
}

export function waterPontoonContact(pontoon: WaterPontoonTrace, dynamics: PhysicsBodyDynamics) {
  const noContact = (reason: ContactNoneReason) => Object.freeze({ kind: 'none' as const, reason });
  if (!pontoon.inWater) return noContact('exited');
  if (pontoon.waterYM === undefined) return noContact('surface-unavailable');
  const verticalOffsetM = pontoon.waterYM - pontoon.centerM[1];
  if (Math.abs(verticalOffsetM) === pontoon.radiusM) return noContact('tangent');
  if (verticalOffsetM > pontoon.radiusM || verticalOffsetM < -pontoon.radiusM) {
    return noContact(verticalOffsetM > pontoon.radiusM ? 'submerged' : 'above-surface');
  }
  const candidateQuery = pontoon.candidateRoster.find(
    (c) =>
      c.bodyGuid === pontoon.selectedBodyGuid &&
      c.bodyGeneration === pontoon.selectedBodyGeneration &&
      c.result.ok,
  )?.result;
  const waterVelocity =
    pontoon.waterVelocityMps ??
    (candidateQuery?.ok ? (candidateQuery.value.velocityMPerSec ?? ZERO_VEC3) : ZERO_VEC3);
  return buildWaterPlaneIntersection(
    pontoon.centerM,
    pontoon.radiusM,
    pontoon.waterYM,
    waterVelocity,
    dynamics,
  );
}

function buildSplashWakeEvent(
  input: WaterBuoyancyStepInput,
  trace: WaterPontoonTrace,
  previousState: WaterPontoonPriorState | undefined,
  isBodyMoving: boolean,
) {
  const wasInWater = Boolean(previousState?.inWater);
  if (!trace.enabled || (!trace.inWater && !wasInWater)) return undefined;
  const phase = !trace.inWater
    ? ('exited' as const)
    : wasInWater
      ? ('wake' as const)
      : ('entered' as const);
  const contact = waterPontoonContact(trace, input.dynamics);
  const hasRelativeSurfaceMotion =
    contact.kind === 'water-plane-intersection' &&
    magnitudeVec3(contact.relativeVelocityMps) >= WAKE_EVENT_SPEED_THRESHOLD;
  if (phase === 'wake' && !isBodyMoving && !hasRelativeSurfaceMotion) return undefined;
  const bodyGuid = trace.inWater ? trace.selectedBodyGuid : previousState?.bodyGuid;
  const bodyGeneration = trace.inWater
    ? trace.selectedBodyGeneration
    : previousState?.bodyGeneration;
  return Object.freeze({
    sourcePhysicsStep: input.dynamics.nextFixedStep,
    queryTimeSeconds: input.fixedTimeSeconds,
    fixedDeltaSeconds: input.fixedDeltaSeconds,
    rootEntity: input.dynamics.entity,
    rootGeneration: input.dynamics.generation,
    pontoonId: trace.pontoonId,
    ...(bodyGuid !== undefined && bodyGeneration !== undefined ? { bodyGuid, bodyGeneration } : {}),
    phase,
    positionM: freezeVec3(trace.centerM),
    forceN: freezeVec3(trace.result.ok ? trace.buoyancyForceN : ZERO_VEC3),
    contact,
  });
}

export type WaterSplashWakeEvent = NonNullable<ReturnType<typeof buildSplashWakeEvent>>;

function computeRiverAcceleration(
  input: WaterBuoyancyStepInput,
  isRiver: boolean,
  velocityTrace: WaterPontoonTrace | undefined,
): Vec3 {
  const { settings, fixedDeltaSeconds, dynamics } = input;
  const splineSample = velocityTrace?.splineSample;
  if (!settings.applyRiverForces || !isRiver || !velocityTrace || !splineSample) {
    return ZERO_VEC3;
  }
  const shoreDirection = vecNormalize([
    velocityTrace.centerM[0] - splineSample.positionM[0],
    0,
    velocityTrace.centerM[2] - splineSample.positionM[2],
  ]);
  const downstreamWeight = settings.riverShoreFactor === 1 ? 0 : 1 - settings.riverShoreFactor;
  const flowDirection = vecAdd(
    vecScale(splineSample.tangent, downstreamWeight),
    vecScale(shoreDirection, settings.riverShoreFactor),
  );
  if (Math.abs(vecDot(dynamics.linearVelocityMps, flowDirection)) >= splineSample.speedMps) {
    return ZERO_VEC3;
  }
  const rawAcceleration = vecScale(
    flowDirection,
    (splineSample.speedMps / fixedDeltaSeconds) * settings.riverVelocityStrength,
  );
  return magnitudeVec3(rawAcceleration) > settings.maxRiverAccelerationMps2
    ? vecScale(vecNormalize(rawAcceleration), settings.maxRiverAccelerationMps2)
    : rawAcceleration;
}

function computeDragAccelerations(
  input: WaterBuoyancyStepInput,
  hasAnySubmergedPontoon: boolean,
): { dragAccelerationMps2: Vec3; angularAccelerationRadps2: Vec3 } {
  const { settings, fixedDeltaSeconds, dynamics } = input;
  if (!settings.applyDrag || !hasAnySubmergedPontoon) {
    return { dragAccelerationMps2: ZERO_VEC3, angularAccelerationRadps2: ZERO_VEC3 };
  }
  const horizontalVelocity: Vec3 = [
    dynamics.linearVelocityMps[0],
    0,
    dynamics.linearVelocityMps[2],
  ];
  const horizontalSpeed = magnitudeVec3(horizontalVelocity);
  const clampedSpeed = Math.min(horizontalSpeed, settings.maxDragSpeedMps);
  const dragDeceleration =
    0.036 * settings.linearDragCoefficient * clampedSpeed +
    0.1296 * settings.quadraticDragCoefficient * clampedSpeed * clampedSpeed;
  const maxLinearDeceleration =
    (SEMI_IMPLICIT_MAX_IMPULSE_FRACTION * horizontalSpeed) / fixedDeltaSeconds;
  const dragAccelerationMps2 =
    horizontalSpeed > 0
      ? vecScale(
          horizontalVelocity,
          -Math.min(dragDeceleration, maxLinearDeceleration) / horizontalSpeed,
        )
      : ZERO_VEC3;
  const angularAccelerationRadps2 = vecScale(
    dynamics.angularVelocityRadps,
    -Math.min(
      settings.angularDragPerSecond,
      SEMI_IMPLICIT_MAX_IMPULSE_FRACTION / fixedDeltaSeconds,
    ),
  );
  return { dragAccelerationMps2, angularAccelerationRadps2 };
}

function hasValidDynamicsKinematics(dynamics: PhysicsBodyDynamics): boolean {
  return (
    finiteVec(dynamics.positionM, 3) &&
    finiteVec(dynamics.centerOfMassM, 3) &&
    finiteVec(dynamics.linearVelocityMps, 3) &&
    finiteVec(dynamics.angularVelocityRadps, 3) &&
    dynamics.principalInertiaKgM2.length === 3 &&
    dynamics.principalInertiaKgM2.every(nonnegative) &&
    isFiniteQuat(dynamics.rotation) &&
    isFiniteQuat(dynamics.principalInertiaLocalRotation)
  );
}

function hasValidSettingsAndPontoons(
  settings: WaterBuoyancySettings,
  pontoons: readonly WaterPontoon[],
): boolean {
  if (
    settings.rampMaxSpeedMps <= settings.rampMinSpeedMps ||
    settings.riverShoreFactor > 1 ||
    pontoons.length < 1 ||
    pontoons.length > 32
  ) {
    return false;
  }
  return (
    SETTINGS_KEYS.every(
      (key) => typeof settings[key] === 'boolean' || nonnegative(settings[key]),
    ) &&
    pontoons.every(
      (p) =>
        Boolean(p.id) &&
        positive(p.radiusM) &&
        finiteVec(p.centerM, 3) &&
        finiteVec(p.coefficientPositionM, 3),
    )
  );
}

function validateStepInput(input: WaterBuoyancyStepInput): WaterBuoyancyError | undefined {
  const { physics, dynamics, overlaps, pontoons, settings, fixedDeltaSeconds, gravityMps2 } = input;
  if (!physics.applyBodyForceAtPoint || !physics.applyBodyTorque) {
    return buoyancyFailure(
      'physics',
      'force-capability',
      { entity: dynamics.entity },
      'buoyancy-physics-unsupported',
    );
  }
  if (!positive(dynamics.massKg)) {
    return buoyancyFailure('root', 'invalid-root-mass', {
      entity: dynamics.entity,
      massKg: dynamics.massKg,
    });
  }
  if (overlaps.completedStep !== dynamics.completedStep) {
    return buoyancyFailure('step', 'overlap-step-mismatch', {
      dynamicsCompletedStep: dynamics.completedStep,
      overlapCompletedStep: overlaps.completedStep,
    });
  }
  const velocityIndex = settings.velocityPontoonIndex;
  if (!Number.isInteger(velocityIndex) || velocityIndex < 0 || velocityIndex >= pontoons.length) {
    return buoyancyFailure('settings', 'velocity-pontoon-index', {
      velocityPontoonIndex: velocityIndex,
      configuredCount: pontoons.length,
    });
  }
  const validBounds =
    positive(fixedDeltaSeconds) &&
    fixedDeltaSeconds <= MAX_BUOYANCY_STEP_SECONDS &&
    Number.isFinite(input.fixedTimeSeconds) &&
    overlaps.rootEntity === dynamics.entity &&
    overlaps.rootGeneration === dynamics.generation &&
    (gravityMps2 === undefined || finiteVec(gravityMps2, 3)) &&
    hasValidDynamicsKinematics(dynamics) &&
    hasValidSettingsAndPontoons(settings, pontoons);
  return validBounds ? undefined : buoyancyFailure('input', 'time-settings-generation-geometry');
}

function hasWaterSurfaceExcitation(
  pontoons: readonly WaterPontoon[],
  traces: readonly MutablePontoonTrace[],
): { excited: boolean; missingSleepBaseline: boolean } {
  let missingSleepBaseline = false;
  for (let index = 0; index < traces.length; index++) {
    const trace = requireWaterValue(traces[index]);
    if (!trace.enabled || !trace.inWater) continue;
    const prior = requireWaterValue(pontoons[index]).previousWaterState;
    const waterVelocity = trace.waterVelocityMps ?? ZERO_VEC3;
    const flowDeltaMps = prior?.waterVelocityMps
      ? magnitudeVec3(vecSub(waterVelocity, prior.waterVelocityMps))
      : magnitudeVec3(waterVelocity);
    if (flowDeltaMps > SLEEP_WATER_SPEED_DEADBAND_MPS) {
      return { excited: true, missingSleepBaseline: false };
    }
    if (prior?.waterYM === undefined || trace.waterYM === undefined) {
      missingSleepBaseline = true;
    } else if (Math.abs(trace.waterYM - prior.waterYM) > SLEEP_WATER_HEIGHT_DEADBAND_M) {
      return { excited: true, missingSleepBaseline: false };
    }
  }
  return { excited: false, missingSleepBaseline };
}

function isAwaitingLiveWaterPublication(traces: readonly MutablePontoonTrace[]): boolean {
  return traces.some(
    (trace) =>
      trace.enabled &&
      !trace.inWater &&
      trace.candidateRoster.some(
        (c) =>
          !c.result.ok &&
          c.result.error.code === 'buoyancy-candidate-rejected' &&
          c.result.error.detail.reason === 'water-publication' &&
          c.result.error.detail.bodyGuid !== undefined,
      ),
  );
}

function isHydrostaticallyUnbalanced(
  input: WaterBuoyancyStepInput,
  traces: readonly MutablePontoonTrace[],
  riverForceN: Vec3,
  dragForceN: Vec3,
  angularDragTorqueNm: Vec3,
): boolean {
  let totalBuoyancyYN = 0;
  let netTorqueNm = angularDragTorqueNm;
  for (const trace of traces) {
    if (trace.enabled) {
      totalBuoyancyYN += trace.buoyancyForceN[1];
      netTorqueNm = vecAdd(netTorqueNm, trace.torqueNm);
    }
  }
  const gravityForceN = vecScale(input.gravityMps2 ?? DEFAULT_GRAVITY_MPS2, input.dynamics.massKg);
  const netForceN = vecAdd(
    [
      riverForceN[0] + dragForceN[0],
      totalBuoyancyYN + riverForceN[1] + dragForceN[1],
      riverForceN[2] + dragForceN[2],
    ],
    gravityForceN,
  );
  const netLinearAccel = magnitudeVec3(netForceN) / input.dynamics.massKg;
  const netAngularAccel = magnitudeVec3(
    transformWorldPrincipalInertia(input.dynamics, netTorqueNm, true),
  );
  return (
    netLinearAccel > WAKE_LINEAR_ACCEL_THRESHOLD_MPS2 ||
    netAngularAccel > WAKE_ANGULAR_ACCEL_THRESHOLD_RADPS2
  );
}

function evaluateSleepWakeGate(
  input: WaterBuoyancyStepInput,
  traces: readonly MutablePontoonTrace[],
  wetMembershipChanged: boolean,
  riverForceN: Vec3,
  dragForceN: Vec3,
  angularDragTorqueNm: Vec3,
  linearSpeedMps: number,
  angularSpeedRadps: number,
): { shouldWakeRigidBody: boolean; sleeping: boolean } {
  const hasRiverPush = Math.hypot(riverForceN[0], riverForceN[2]) > EQUILIBRIUM_RIVER_FORCE_N;
  const { excited, missingSleepBaseline } = hasWaterSurfaceExcitation(input.pontoons, traces);
  if (!input.isSleeping) {
    return {
      shouldWakeRigidBody:
        wetMembershipChanged ||
        hasRiverPush ||
        excited ||
        linearSpeedMps >= EQUILIBRIUM_LINEAR_SLEEP_SPEED_MPS ||
        angularSpeedRadps >= EQUILIBRIUM_ANGULAR_SLEEP_SPEED_RADPS,
      sleeping: false,
    };
  }
  if (wetMembershipChanged || hasRiverPush || excited) {
    const waitingForPublication =
      !hasRiverPush && !excited && isAwaitingLiveWaterPublication(traces);
    return { shouldWakeRigidBody: !waitingForPublication, sleeping: waitingForPublication };
  }
  if (!missingSleepBaseline) return { shouldWakeRigidBody: false, sleeping: true };
  const unbalanced = isHydrostaticallyUnbalanced(
    input,
    traces,
    riverForceN,
    dragForceN,
    angularDragTorqueNm,
  );
  return { shouldWakeRigidBody: unbalanced, sleeping: !unbalanced };
}

function applyBuoyancyForces(
  input: WaterBuoyancyStepInput,
  traces: MutablePontoonTrace[],
  netHorizontalAndDragForceN: Vec3,
  angularDragTorqueNm: Vec3,
  wakeUp: boolean,
  remainSleeping: boolean,
) {
  if (remainSleeping || !input.pontoons.some((p) => p.enabled)) {
    return {
      forceEvents: EMPTY_FROZEN_LIST as readonly WaterBuoyancyForceEvent[],
      bodyForceResult: NOOP_OK,
      bodyTorqueResult: NOOP_OK,
    };
  }
  const { physics, dynamics } = input;
  const applyForceAtPoint = (
    physics.applyBodyForceAtPoint as NonNullable<PhysicsWorld['applyBodyForceAtPoint']>
  ).bind(physics);
  const applyTorque = (
    physics.applyBodyTorque as NonNullable<PhysicsWorld['applyBodyTorque']>
  ).bind(physics);
  const targetHeader = {
    entity: dynamics.entity,
    generation: dynamics.generation,
    fixedStep: dynamics.nextFixedStep,
    wakeUp,
  };

  let appliedLoad = false;
  const forceEvents: WaterBuoyancyForceEvent[] = [];
  for (const trace of traces) {
    if (!trace.enabled || Math.abs(trace.buoyancyForceN[1]) <= FORCE_EPSILON_N) continue;
    trace.result = applyForceAtPoint({
      ...targetHeader,
      forceN: trace.buoyancyForceN,
      pointM: trace.centerM,
    });
    if (!trace.result.ok) continue;
    appliedLoad = true;
    if (trace.selectedBodyGuid !== undefined && trace.selectedBodyGeneration !== undefined) {
      forceEvents.push({
        physicsStep: dynamics.nextFixedStep,
        rootEntity: dynamics.entity,
        rootGeneration: dynamics.generation,
        pontoonId: trace.pontoonId,
        bodyGuid: trace.selectedBodyGuid,
        bodyGeneration: trace.selectedBodyGeneration,
        positionM: trace.centerM,
        forceN: trace.buoyancyForceN,
        torqueNm: trace.torqueNm,
      });
    }
  }

  let bodyForceResult = NOOP_OK;
  if (magnitudeVec3(netHorizontalAndDragForceN) > FORCE_EPSILON_N) {
    bodyForceResult = applyForceAtPoint({
      ...targetHeader,
      forceN: netHorizontalAndDragForceN,
      pointM: dynamics.centerOfMassM,
    });
    appliedLoad ||= bodyForceResult.ok;
  }
  let bodyTorqueResult = NOOP_OK;
  if (magnitudeVec3(angularDragTorqueNm) > FORCE_EPSILON_N) {
    bodyTorqueResult = applyTorque({ ...targetHeader, torqueNm: angularDragTorqueNm });
    appliedLoad ||= bodyTorqueResult.ok;
  }
  if (input.isSleeping && wakeUp && !appliedLoad) {
    physics.wakeBody?.(dynamics.entity);
  }
  return {
    forceEvents: forceEvents as readonly Readonly<WaterBuoyancyForceEvent>[],
    bodyForceResult,
    bodyTorqueResult,
  };
}

export function stepWaterBuoyancy(input: WaterBuoyancyStepInput) {
  const validationError = validateStepInput(input);
  if (validationError) return err(validationError);
  const { dynamics, overlaps, pontoons, settings } = input;
  const cachedCoefficients = input.coefficientCache.resolve(
    pontoons,
    dynamics.localCenterOfMassM,
    settings.centerPontoonsOnCOM,
  );
  if (!cachedCoefficients.result.ok) return cachedCoefficients.result;
  const solvedCoefficients = cachedCoefficients.result.value;

  const forwardSpeedMps = vecDot(
    dynamics.linearVelocityMps,
    rotateWaterVector(normalizeQuat(dynamics.rotation), [1, 0, 0]),
  );
  const rampRatio = clampNumber(
    (forwardSpeedMps - settings.rampMinSpeedMps) /
      (settings.rampMaxSpeedMps - settings.rampMinSpeedMps),
    0,
    1,
  );
  const rampCoefficientNPerM3 =
    settings.buoyancyCoefficientNPerM3 * (1 + rampRatio * (settings.rampMax - 1));
  const vy = dynamics.linearVelocityMps[1];
  const rawUpwardDampingN =
    vy > 0
      ? Math.max(0, settings.dampingNPerMps * vy + settings.dampingNPerMpsSquared * vy * vy)
      : 0;
  const dampingN =
    rawUpwardDampingN > 0
      ? -Math.min(
          rawUpwardDampingN,
          (SEMI_IMPLICIT_MAX_IMPULSE_FRACTION * dynamics.massKg * vy) / input.fixedDeltaSeconds,
        )
      : 0;

  const velocityIndex = settings.velocityPontoonIndex;
  const traces: MutablePontoonTrace[] = [];
  let velocityPontoonInRiver = false;
  let hasAnySubmergedPontoon = false;
  let wetMembershipChanged = false;
  for (let index = 0; index < pontoons.length; index++) {
    const evaluated = evaluatePontoonSubmersion(
      input,
      solvedCoefficients,
      rampCoefficientNPerM3,
      dampingN,
      index,
    );
    if (index === velocityIndex) velocityPontoonInRiver = evaluated.isRiver;
    traces.push(evaluated.trace);
    hasAnySubmergedPontoon ||= evaluated.trace.inWater;
    const pontoon = requireWaterValue(pontoons[index]);
    if (
      pontoon.enabled &&
      evaluated.trace.inWater !== Boolean(pontoon.previousWaterState?.inWater)
    ) {
      wetMembershipChanged = true;
    }
  }

  const velocityTrace = requireWaterValue(traces[velocityIndex]);
  const riverAccelerationMps2 = computeRiverAcceleration(
    input,
    velocityPontoonInRiver,
    velocityTrace,
  );
  const { dragAccelerationMps2, angularAccelerationRadps2 } = computeDragAccelerations(
    input,
    hasAnySubmergedPontoon,
  );
  const riverForceN = vecScale(riverAccelerationMps2, dynamics.massKg);
  const dragForceN = vecScale(dragAccelerationMps2, dynamics.massKg);
  const angularDragTorqueNm = waterWorldInertiaTorque(dynamics, angularAccelerationRadps2);
  velocityTrace.riverForceN = riverForceN;
  velocityTrace.dragForceN = dragForceN;

  const linearSpeedMps = magnitudeVec3(dynamics.linearVelocityMps);
  const angularSpeedRadps = magnitudeVec3(dynamics.angularVelocityRadps);
  const { shouldWakeRigidBody, sleeping } = evaluateSleepWakeGate(
    input,
    traces,
    wetMembershipChanged,
    riverForceN,
    dragForceN,
    angularDragTorqueNm,
    linearSpeedMps,
    angularSpeedRadps,
  );
  const applied = applyBuoyancyForces(
    input,
    traces,
    vecAdd(riverForceN, dragForceN),
    angularDragTorqueNm,
    shouldWakeRigidBody,
    sleeping,
  );
  const isMovingAboveWakeThreshold =
    !sleeping &&
    (linearSpeedMps >= WAKE_EVENT_SPEED_THRESHOLD ||
      angularSpeedRadps >= WAKE_EVENT_SPEED_THRESHOLD);
  const splashWakeEvents = sleeping
    ? (EMPTY_FROZEN_LIST as readonly WaterSplashWakeEvent[])
    : Object.freeze(
        traces.flatMap((trace, index) => {
          const event = buildSplashWakeEvent(
            input,
            trace,
            requireWaterValue(pontoons[index]).previousWaterState,
            isMovingAboveWakeThreshold,
          );
          return event ? [event] : [];
        }),
      );

  return ok({
    physicsStep: dynamics.nextFixedStep,
    rootEntity: dynamics.entity,
    rootGeneration: dynamics.generation,
    sleeping,
    dynamics,
    overlaps,
    coefficientSolve: solvedCoefficients,
    coefficientCache: {
      enabledMask: cachedCoefficients.enabledMask,
      hit: cachedCoefficients.hit,
    },
    pontoons: traces as readonly WaterPontoonTrace[],
    ...applied,
    splashWakeEvents,
    riverAccelerationMps2,
    dragAccelerationMps2,
    angularAccelerationRadps2,
    angularDragTorqueNm,
  });
}

export type WaterBuoyancyStep = Readonly<
  Extract<ReturnType<typeof stepWaterBuoyancy>, { ok: true }>['value']
>;
