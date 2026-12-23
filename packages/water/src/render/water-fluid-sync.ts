// SI-metric (m, m/s, s) & ForgeaX RH Y-up ECS synchronizer for WaterAdvanced:
// - Engine/Plugins/Experimental/WaterAdvanced/Source/WaterAdvanced/Private/ShallowWaterSubsystem.cpp
//   (UpdateGridMovement, UpdateActivePawns, RegisterImpact, FlushPendingImpacts, SetSimParametersForWaterZone)
// - Engine/Plugins/Experimental/WaterAdvanced/Source/WaterAdvanced/Private/ShallowWaterRiverActor.cpp
//   (Rebuild, QueryWaterAtSplinePoint, Bake)

import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { type PhysicsWorld, PhysicsWorldResource } from '@forgeax/engine-physics';
import { resolveVisibility } from '@forgeax/engine-render';
import type { KernelError, Result } from '@forgeax/engine-render-kernel';
import { type CompiledWaterSpline, compileWaterSpline } from '../body-spline.js';
import {
  WATER_BUOYANCY_RESOURCE,
  WATER_SHALLOW_WATER_SETTINGS_RESOURCE,
  WATER_SYSTEM_RESOURCE,
  type WaterBodyAsset,
  type WaterBuoyancyState,
  type WaterSimulationRecipeAsset,
} from '../contracts.js';
import {
  computeShallowWaterRiverGridResolution,
  SHALLOW_WATER_BODY_SIM_DEFAULTS,
  SHALLOW_WATER_DEFAULT_IMPACT_TRACKER_ACTIVE_FOR_SECONDS,
  SHALLOW_WATER_DEFAULT_MAX_ACTIVE_PAWN_NUM,
  SHALLOW_WATER_DEFAULT_MAX_IMPULSE_FORCE_NUM,
  SHALLOW_WATER_DEFAULT_REMAIN_ACTIVE_FOR_SECONDS,
  SHALLOW_WATER_IMPACT_TRACE_HALF_HEIGHT_M,
  SHALLOW_WATER_RIVER_DEFAULTS,
  type ShallowWaterSettings,
} from '../fluid-simulation.js';
import { projectWorldPointToWaterSpline } from '../query-spline.js';
import {
  resolveEntityAttachedCollider,
  WaterFluidImpulseStream,
  WaterFluidSimulation,
  WaterShallowCollider,
  WaterShallowWaterSettingsState,
} from '../scene/components.js';
import {
  isEntityVisibleAndEnabled,
  isFiniteArray,
  isValidRawEntityNumber,
  readEntityWorldMatrix as readEntityWorldMatrixM,
} from '../scene/ecs-helpers.js';
import {
  freshImpulses,
  type ShallowWaterStreamImpact,
  worldPublishesBuoyancyImpulses,
} from '../scene/water-fluid-impulse-stream.js';
import type { WaterSystem } from '../system.js';
import {
  WATER_FLUID_KERNEL_FEATURE,
  type WaterFluidBakedRiverOutput,
  type WaterFluidColliderInput,
  type WaterFluidField,
  type WaterFluidFrameInput,
  type WaterFluidImpactInput,
  type WaterFluidKernelFeatureHandle,
  type WaterFluidKernelFeatureInspection,
  type WaterFluidKernelFeatureOptions,
  type WaterFluidRiverEndpointInput,
} from './fluid-kernel-feature.js';
import type { WaterInfoPublished } from './water-info-kernel-feature.js';
import {
  type CollectedWaterBodyRecord as ResolvedBodyRecord,
  type WaterRenderFrameSnapshot,
  WaterRenderWorldCollector,
} from './water-render-world-collector.js';

export { WATER_SHALLOW_WATER_SETTINGS_RESOURCE };

export interface WaterFluidSyncCapabilities {
  readonly supportsCompute: boolean;
  readonly supportsStorageTexture?: boolean | undefined;
  readonly rgba32floatRenderable?: boolean | undefined;
  readonly rgba16floatRenderable?: boolean | undefined;
}

export interface WaterFluidSyncHostAdapter {
  readonly fluidCapabilities: WaterFluidSyncCapabilities;
  enableWaterFluid(
    opts?: WaterFluidKernelFeatureOptions,
  ): Result<WaterFluidKernelFeatureHandle, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  waterFluidInfo(bodyGuid: string): WaterInfoPublished | undefined;
}

export interface WaterFluidSyncStatus {
  readonly active: boolean;
  readonly supported: boolean;
  readonly frameNumber: number;
  readonly instanceCount: number;
  readonly colliderCount: number;
  readonly activeImpactCount: number;
  readonly error?: KernelError | undefined;
  readonly feature?: WaterFluidKernelFeatureInspection | undefined;
}

export interface ResolvedWaterShallowCollider {
  readonly entity: number;
  readonly shape: 0 | 1 | 2;
  readonly positionM: readonly [number, number, number];
  readonly rotationQuat: readonly [number, number, number, number];
  readonly velocityMps: readonly [number, number, number];
  readonly radiusM: number;
  readonly halfHeightM: number;
  readonly halfExtentsM: readonly [number, number, number];
  readonly boundingRadiusXZ: number;
  readonly verticalHalfExtentM: number;
}

interface ColliderMotionHistory {
  positionM: readonly [number, number, number];
  elapsedSeconds: number;
  velocityMps: readonly [number, number, number];
}

interface ActiveTimedImpact {
  readonly positionM: readonly [number, number, number];
  readonly velocityMps: readonly [number, number, number];
  readonly radiusM: number;
  readonly startTimeSeconds: number;
  readonly endTimeSeconds: number;
  readonly foamBoost: number;
  dispatchedToNdc: boolean;
}

interface SimulationRuntimeHistory {
  resetRevision: number;
  appliedImpulseSequence: number | undefined;
  readonly activeImpacts: ActiveTimedImpact[];
  readonly activeColliderEntities: Set<number>;
  lastOverlapTimeSeconds: number;
}

function orthonormalBasisToQuaternion(
  r00: number,
  r01: number,
  r02: number,
  r10: number,
  r11: number,
  r12: number,
  r20: number,
  r21: number,
  r22: number,
): readonly [number, number, number, number] {
  // Column-major orthonormal basis -> unit quaternion (qx, qy, qz, qw)
  const trace = r00 + r11 + r22;
  let qx = 0;
  let qy = 0;
  let qz = 0;
  let qw = 1;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    qw = 0.25 / s;
    qx = (r12 - r21) * s;
    qy = (r20 - r02) * s;
    qz = (r01 - r10) * s;
  } else if (r00 > r11 && r00 > r22) {
    const s = 2.0 * Math.sqrt(1.0 + r00 - r11 - r22);
    qw = (r12 - r21) / s;
    qx = 0.25 * s;
    qy = (r10 + r01) / s;
    qz = (r20 + r02) / s;
  } else if (r11 > r22) {
    const s = 2.0 * Math.sqrt(1.0 + r11 - r00 - r22);
    qw = (r20 - r02) / s;
    qx = (r10 + r01) / s;
    qy = 0.25 * s;
    qz = (r21 + r12) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + r22 - r00 - r11);
    qw = (r01 - r10) / s;
    qx = (r20 + r02) / s;
    qy = (r21 + r12) / s;
    qz = 0.25 * s;
  }
  const qLen = Math.hypot(qx, qy, qz, qw);
  const invLen = qLen > 1e-8 ? 1.0 / qLen : 1.0;
  return [qx * invLen, qy * invLen, qz * invLen, qw * invLen];
}

function decomposeWorldMatrix(matrix: readonly number[]): {
  readonly positionM: readonly [number, number, number];
  readonly scale: readonly [number, number, number];
  readonly rotationQuat: readonly [number, number, number, number];
  readonly rotAbsRowY: readonly [number, number, number];
} {
  const px = Number(matrix[12] ?? 0);
  const py = Number(matrix[13] ?? 0);
  const pz = Number(matrix[14] ?? 0);

  const m00 = Number(matrix[0] ?? 1);
  const m01 = Number(matrix[1] ?? 0);
  const m02 = Number(matrix[2] ?? 0);
  const m10 = Number(matrix[4] ?? 0);
  const m11 = Number(matrix[5] ?? 1);
  const m12 = Number(matrix[6] ?? 0);
  const m20 = Number(matrix[8] ?? 0);
  const m21 = Number(matrix[9] ?? 0);
  const m22 = Number(matrix[10] ?? 1);

  const sx = Math.hypot(m00, m01, m02);
  const sy = Math.hypot(m10, m11, m12);
  const sz = Math.hypot(m20, m21, m22);

  if (!(sx > 1e-8 && sy > 1e-8 && sz > 1e-8)) {
    return {
      positionM: [px, py, pz],
      scale: [1, 1, 1],
      rotationQuat: [0, 0, 0, 1],
      rotAbsRowY: [0, 1, 0],
    };
  }

  const r00 = m00 / sx;
  const r01 = m01 / sx;
  const r02 = m02 / sx;
  const r10 = m10 / sy;
  const r11 = m11 / sy;
  const r12 = m12 / sy;
  const r20 = m20 / sz;
  const r21 = m21 / sz;
  const r22 = m22 / sz;

  return {
    positionM: [px, py, pz],
    scale: [sx, sy, sz],
    rotationQuat: orthonormalBasisToQuaternion(r00, r01, r02, r10, r11, r12, r20, r21, r22),
    rotAbsRowY: [Math.abs(r01), Math.abs(r11), Math.abs(r21)],
  };
}

function computeFluidColliderVerticalHalfExtentM(
  shapeCode: 0 | 1 | 2,
  radiusM: number,
  halfHeightM: number,
  halfExtentsM: readonly [number, number, number],
  rotAbsRowY: readonly [number, number, number],
): number {
  if (shapeCode === 0) return radiusM;
  if (shapeCode === 1) return halfHeightM + radiusM;
  return (
    rotAbsRowY[0] * halfExtentsM[0] +
    rotAbsRowY[1] * halfExtentsM[1] +
    rotAbsRowY[2] * halfExtentsM[2]
  );
}

function clampVelocityMps(
  vel: readonly [number, number, number],
  maxSpeedMps: number,
): readonly [number, number, number] {
  const vx = Number.isFinite(vel[0]) ? vel[0] : 0;
  const vy = Number.isFinite(vel[1]) ? vel[1] : 0;
  const vz = Number.isFinite(vel[2]) ? vel[2] : 0;
  const speed = Math.hypot(vx, vy, vz);
  if (!(speed > 0)) return [0, 0, 0];
  if (speed <= maxSpeedMps) return [vx, vy, vz];
  const scale = maxSpeedMps / speed;
  return [vx * scale, vy * scale, vz * scale];
}

function resolveShallowColliderRawShape(
  world: World,
  entity: EntityHandle,
  sc: {
    readonly hasCollider: boolean;
    readonly shape: number;
    readonly radius: number;
    readonly halfHeight: number;
    readonly halfExtents: ArrayLike<number>;
  },
):
  | {
      readonly shapeCode: 0 | 1 | 2;
      readonly rawRadius: number;
      readonly rawHalfHeight: number;
      readonly rawExtX: number;
      readonly rawExtY: number;
      readonly rawExtZ: number;
    }
  | undefined {
  const attached = !sc.hasCollider ? resolveEntityAttachedCollider(world, entity) : undefined;
  if (!sc.hasCollider && attached === undefined) return undefined;

  if (attached !== undefined) {
    // Physics ColliderShapeValue: cuboid=0, sphere=1, capsule=2 -> GPU SDF shapeCode: 0=Sphere, 1=Capsule, 2=Box
    const shapeCode: 0 | 1 | 2 = attached.shape === 1 ? 0 : attached.shape === 2 ? 1 : 2;
    return {
      shapeCode,
      rawRadius: attached.radius,
      rawHalfHeight: attached.halfHeight,
      rawExtX: attached.halfExtentX,
      rawExtY: attached.halfExtentY,
      rawExtZ: attached.halfExtentZ,
    };
  }

  const rawShape = Number(sc.shape) >>> 0;
  const shapeCode: 0 | 1 | 2 = rawShape === 1 ? 0 : rawShape === 2 ? 1 : 2;
  return {
    shapeCode,
    rawRadius: Number(sc.radius),
    rawHalfHeight: Number(sc.halfHeight),
    rawExtX: Number(sc.halfExtents[0] ?? 0.5),
    rawExtY: Number(sc.halfExtents[1] ?? 0.5),
    rawExtZ: Number(sc.halfExtents[2] ?? 0.5),
  };
}

function resolveShallowColliderVelocity(
  entityNum: number,
  positionM: readonly [number, number, number],
  physics: PhysicsWorld | undefined,
  motionHistory: Map<number, ColliderMotionHistory> | undefined,
  elapsedSeconds: number,
  fallbackDt: number,
  maxSpeedMps: number,
  maxTeleportDistM: number,
): readonly [number, number, number] {
  let velocityMps: readonly [number, number, number] | undefined;
  const dynRes = physics?.getCommittedBodyDynamics?.(entityNum);
  if (dynRes?.ok && isFiniteArray(dynRes.value.linearVelocityMps, 3)) {
    const lv = dynRes.value.linearVelocityMps;
    velocityMps = clampVelocityMps([lv[0], lv[1], lv[2]], maxSpeedMps);
  }

  if (motionHistory !== undefined) {
    const prev = motionHistory.get(entityNum);
    if (velocityMps === undefined && prev !== undefined) {
      const dt =
        elapsedSeconds > prev.elapsedSeconds ? elapsedSeconds - prev.elapsedSeconds : fallbackDt;
      const dx = positionM[0] - prev.positionM[0];
      const dy = positionM[1] - prev.positionM[1];
      const dz = positionM[2] - prev.positionM[2];
      const movedDist = Math.hypot(dx, dy, dz);
      if (dt > 1e-5 && movedDist <= maxTeleportDistM) {
        velocityMps = clampVelocityMps([dx / dt, dy / dt, dz / dt], maxSpeedMps);
      } else if (dt <= 1e-5) {
        velocityMps = prev.velocityMps;
      }
    }
    const resolvedVel = velocityMps ?? [0, 0, 0];
    motionHistory.set(entityNum, {
      positionM,
      elapsedSeconds,
      velocityMps: resolvedVel,
    });
    return resolvedVel;
  }

  return velocityMps ?? [0, 0, 0];
}

/**
 * Extracts active WaterShallowCollider primitives in ForgeaX RH Y-up SI meters,
 * reading physics body velocity when PhysicsWorldResource is present and computing
 * finite-difference transform velocity across Split-Worker replica frames.
 */
export function waterShallowColliders(
  world: World,
  options?: {
    readonly elapsedSeconds?: number | undefined;
    readonly deltaSeconds?: number | undefined;
    readonly maxSpeedMps?: number | undefined;
    readonly maxTeleportDistanceM?: number | undefined;
    readonly motionHistory?: Map<number, ColliderMotionHistory> | undefined;
  },
): readonly ResolvedWaterShallowCollider[] {
  const query = world.query({ read: [WaterShallowCollider] });
  if (!query.ok) return [];

  const visibility = resolveVisibility(world);
  const physics = world.hasResource(PhysicsWorldResource)
    ? world.getResource<PhysicsWorld>(PhysicsWorldResource)
    : undefined;
  const maxSpeedMps = options?.maxSpeedMps ?? SHALLOW_WATER_BODY_SIM_DEFAULTS.maxVelocityMps;
  const maxTeleportDistM =
    options?.maxTeleportDistanceM ?? SHALLOW_WATER_BODY_SIM_DEFAULTS.worldGridSizeM;
  const elapsedSeconds = Number.isFinite(options?.elapsedSeconds)
    ? Number(options?.elapsedSeconds)
    : 0;
  const fallbackDt = Number.isFinite(options?.deltaSeconds) ? Number(options?.deltaSeconds) : 0;
  const motionHistory = options?.motionHistory;
  const liveColliderIds = new Set<number>();
  const resolved: ResolvedWaterShallowCollider[] = [];

  query.value.forEach((row) => {
    const entity = row.entity;
    if (!isEntityVisibleAndEnabled(world, entity, visibility)) return;
    const sc = row.get(WaterShallowCollider);
    if (!sc.enabled) return;

    const rawShape = resolveShallowColliderRawShape(world, entity, sc);
    if (rawShape === undefined) return;

    const entityNum = Number(entity);
    const { shapeCode, rawRadius, rawHalfHeight, rawExtX, rawExtY, rawExtZ } = rawShape;
    const worldMatrix = readEntityWorldMatrixM(world, entity);
    const decomposed = decomposeWorldMatrix(worldMatrix);
    const maxHorizScale = Math.max(decomposed.scale[0], decomposed.scale[2], 1e-4);
    const vertScale = Math.max(decomposed.scale[1], 1e-4);

    const radiusM = Math.max(1e-3, rawRadius * maxHorizScale);
    const halfHeightM = Math.max(0.0, rawHalfHeight * vertScale);
    const halfExtentsM: readonly [number, number, number] = [
      Math.max(1e-3, rawExtX * Math.max(decomposed.scale[0], 1e-4)),
      Math.max(1e-3, rawExtY * vertScale),
      Math.max(1e-3, rawExtZ * Math.max(decomposed.scale[2], 1e-4)),
    ];
    const boundingRadiusXZ =
      shapeCode === 2
        ? Math.hypot(halfExtentsM[0], halfExtentsM[1], halfExtentsM[2])
        : radiusM + (shapeCode === 1 ? halfHeightM : 0.0);
    const verticalHalfExtentM = computeFluidColliderVerticalHalfExtentM(
      shapeCode,
      radiusM,
      halfHeightM,
      halfExtentsM,
      decomposed.rotAbsRowY,
    );

    liveColliderIds.add(entityNum);
    const velocityMps = resolveShallowColliderVelocity(
      entityNum,
      decomposed.positionM,
      physics,
      motionHistory,
      elapsedSeconds,
      fallbackDt,
      maxSpeedMps,
      maxTeleportDistM,
    );

    resolved.push({
      entity: entityNum,
      shape: shapeCode,
      positionM: decomposed.positionM,
      rotationQuat: decomposed.rotationQuat,
      velocityMps,
      radiusM,
      halfHeightM,
      halfExtentsM,
      boundingRadiusXZ,
      verticalHalfExtentM,
    });
  });

  if (motionHistory !== undefined) {
    for (const staleId of [...motionHistory.keys()]) {
      if (!liveColliderIds.has(staleId)) {
        motionHistory.delete(staleId);
      }
    }
  }

  return resolved;
}

function buildRiverEndpointsFromBodyAsset(
  body: ResolvedBodyRecord,
  sourceLengthM: number,
  simSpeed: number,
): readonly WaterFluidRiverEndpointInput[] {
  const points = body.asset?.type === 'river' ? body.asset.spline?.points : undefined;
  if (!points || points.length < 2) return [];

  const transformLocalPoint = (pt: readonly [number, number, number]): [number, number, number] => {
    const m = body.worldMatrixM;
    return [
      Number(m[0] ?? 1) * pt[0] +
        Number(m[4] ?? 0) * pt[1] +
        Number(m[8] ?? 0) * pt[2] +
        Number(m[12] ?? 0),
      Number(m[1] ?? 0) * pt[0] +
        Number(m[5] ?? 1) * pt[1] +
        Number(m[9] ?? 0) * pt[2] +
        Number(m[13] ?? 0),
      Number(m[2] ?? 0) * pt[0] +
        Number(m[6] ?? 0) * pt[1] +
        Number(m[10] ?? 1) * pt[2] +
        Number(m[14] ?? 0),
    ];
  };
  const transformLocalVectorXZ = (vec: readonly [number, number, number]): [number, number] => {
    const m = body.worldMatrixM;
    const wx = Number(m[0] ?? 1) * vec[0] + Number(m[4] ?? 0) * vec[1] + Number(m[8] ?? 0) * vec[2];
    const wz =
      Number(m[2] ?? 0) * vec[0] + Number(m[6] ?? 0) * vec[1] + Number(m[10] ?? 1) * vec[2];
    const len = Math.hypot(wx, wz);
    return len > 1e-6 ? [wx / len, wz / len] : [0, -1];
  };

  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) return [];

  const endpoints: WaterFluidRiverEndpointInput[] = [];
  const srcPos = transformLocalPoint(first.positionM);
  const srcDirXZ = transformLocalVectorXZ(first.leaveTangentM);
  const srcHalfLenM = 0.5 * Math.max(0.5, sourceLengthM);
  const srcCenterXZ: readonly [number, number] = [
    srcPos[0] + srcDirXZ[0] * srcHalfLenM,
    srcPos[2] + srcDirXZ[1] * srcHalfLenM,
  ];
  const srcYaw = Math.atan2(srcDirXZ[0], srcDirXZ[1]);
  const srcSpeed = Math.max(0.0, first.velocityMPerSec || simSpeed * 0.1);
  endpoints.push({
    kind: 'source',
    centerXZ: srcCenterXZ,
    halfWidthM: Math.max(0.25, 0.5 * first.widthM),
    halfLengthM: srcHalfLenM,
    yawRadians: srcYaw,
    depthOrDrainKeep: Math.max(0.05, first.depthM),
    velocityXZ: [srcDirXZ[0] * srcSpeed, srcDirXZ[1] * srcSpeed],
    velocityMode: 'set',
  });

  const sinkPos = transformLocalPoint(last.positionM);
  //  ShallowWaterRiverActor.cpp:1173 (QueryWaterAtSplinePoint uses GetLeaveTangentAtSplinePoint)
  const sinkTangent =
    Math.hypot(last.leaveTangentM[0], last.leaveTangentM[2]) > 1e-6
      ? last.leaveTangentM
      : last.arriveTangentM;
  const sinkDirXZ = transformLocalVectorXZ(sinkTangent);
  const sinkYaw = Math.atan2(sinkDirXZ[0], sinkDirXZ[1]);
  endpoints.push({
    kind: 'sink',
    centerXZ: [sinkPos[0], sinkPos[2]],
    halfWidthM: Math.max(0.25, 0.5 * last.widthM),
    halfLengthM: srcHalfLenM,
    yawRadians: sinkYaw,
    depthOrDrainKeep: 0.0,
    velocityMode: 'none',
  });

  return endpoints;
}

interface ResolvedShallowWaterSettingsSnapshot {
  readonly worldGridSizeM: number;
  readonly resolutionMaxAxis: number;
  readonly maxActivePawnNum: number;
  readonly maxImpulseForceNum: number;
  readonly outputVelocity: boolean;
  readonly useDefaultShallowWaterSubsystem: boolean;
}

function resolveShallowWaterSettingsAndClock(
  world: World,
  elapsedSeconds: number,
): {
  readonly resolvedSettings: ResolvedShallowWaterSettingsSnapshot | undefined;
  readonly nowSeconds: number;
} {
  let resolvedSettings: ResolvedShallowWaterSettingsSnapshot | undefined;
  if (world.hasResource(WATER_SHALLOW_WATER_SETTINGS_RESOURCE)) {
    const res = world.getResource<ShallowWaterSettings>(WATER_SHALLOW_WATER_SETTINGS_RESOURCE);
    resolvedSettings = {
      worldGridSizeM:
        res.shallowWaterSimParameters?.worldGridSizeM ??
        SHALLOW_WATER_BODY_SIM_DEFAULTS.worldGridSizeM,
      resolutionMaxAxis:
        res.shallowWaterSimParameters?.resolutionMaxAxis ??
        SHALLOW_WATER_BODY_SIM_DEFAULTS.resolutionMaxAxis,
      maxActivePawnNum: res.maxActivePawnNum,
      maxImpulseForceNum: res.maxImpulseForceNum,
      outputVelocity: res.outputVelocity,
      useDefaultShallowWaterSubsystem: res.useDefaultShallowWaterSubsystem,
    };
  } else {
    const settingsQuery = world.query({ read: [WaterShallowWaterSettingsState] });
    if (settingsQuery.ok) {
      settingsQuery.value.forEach((row) => {
        if (resolvedSettings !== undefined) return;
        const mirrored = row.get(WaterShallowWaterSettingsState);
        resolvedSettings = {
          worldGridSizeM: mirrored.worldGridSizeM,
          resolutionMaxAxis: mirrored.resolutionMaxAxis,
          maxActivePawnNum: mirrored.maxActivePawnNum,
          maxImpulseForceNum: mirrored.maxImpulseForceNum,
          outputVelocity: mirrored.outputVelocity,
          useDefaultShallowWaterSubsystem: mirrored.useDefaultShallowWaterSubsystem,
        };
      });
    }
  }
  const waterSystem = world.hasResource(WATER_SYSTEM_RESOURCE)
    ? world.getResource<WaterSystem>(WATER_SYSTEM_RESOURCE)
    : undefined;
  const fallbackElapsed = Number.isFinite(elapsedSeconds) ? elapsedSeconds : 0;
  const sysClock = waterSystem?.getWaterTimeSeconds() ?? 0;
  const useSysClock =
    waterSystem !== undefined &&
    (waterSystem.getOverrideWavesTimeSeconds() >= 0 ||
      sysClock > 0 ||
      waterSystem.isWavesFrozen() ||
      waterSystem.isWaveTimePaused());
  return {
    resolvedSettings,
    nowSeconds: useSysClock ? sysClock : fallbackElapsed,
  };
}

const FLUID_RIVER_SPLINE_CACHE = new WeakMap<WaterBodyAsset['spline'], CompiledWaterSpline>();

function getCompiledFluidRiverSpline(spline: WaterBodyAsset['spline']): CompiledWaterSpline {
  let compiled = FLUID_RIVER_SPLINE_CACHE.get(spline);
  if (compiled === undefined) {
    compiled = compileWaterSpline(spline);
    FLUID_RIVER_SPLINE_CACHE.set(spline, compiled);
  }
  return compiled;
}

function sampleFluidRiverGridBoundsM(
  compiledSpline: CompiledWaterSpline,
  worldMatrixM: readonly number[],
  centerXZ: readonly [number, number],
  simPosYM: number,
  halfSpanX: number,
  halfSpanZ: number,
  flatRestDepthM: number,
  fallbackReferenceYM: number,
): readonly [number, number, number] {
  const centerProj = projectWorldPointToWaterSpline(
    compiledSpline,
    [centerXZ[0], simPosYM, centerXZ[1]],
    worldMatrixM,
  );
  const refYM = Number.isFinite(centerProj.positionM[1])
    ? centerProj.positionM[1]
    : fallbackReferenceYM;
  const centerDepthM = Math.max(Math.abs(centerProj.depthM), flatRestDepthM, 0.1);
  let minBottomYM = refYM - centerDepthM;
  let maxSurfaceYM = refYM;
  const cornersXZ: readonly (readonly [number, number])[] = [
    [centerXZ[0] - halfSpanX, centerXZ[1] - halfSpanZ],
    [centerXZ[0] + halfSpanX, centerXZ[1] - halfSpanZ],
    [centerXZ[0] - halfSpanX, centerXZ[1] + halfSpanZ],
    [centerXZ[0] + halfSpanX, centerXZ[1] + halfSpanZ],
  ];
  for (const [cx, cz] of cornersXZ) {
    const cornerProj = projectWorldPointToWaterSpline(
      compiledSpline,
      [cx, refYM, cz],
      worldMatrixM,
    );
    const surfY = cornerProj.positionM[1];
    if (!Number.isFinite(surfY)) continue;
    const cornerDepthM = Math.max(Math.abs(cornerProj.depthM), flatRestDepthM, 0.1);
    minBottomYM = Math.min(minBottomYM, surfY - cornerDepthM);
    maxSurfaceYM = Math.max(maxSurfaceYM, surfY);
  }
  return [refYM, minBottomYM, maxSurfaceYM];
}

function resolveFluidSurfaceAndVerticalBoundsM(
  targetBody: ResolvedBodyRecord,
  centerXZ: readonly [number, number],
  simPosYM: number,
  halfSpanX: number,
  halfSpanZ: number,
  flatRestDepthM: number,
  fallbackReferenceYM: number,
  maxWaveAllowanceM: number,
  bakeRiver: boolean,
): readonly [number, number, number] {
  const surfBounds = targetBody.getSurfaceGeometry().waveExpandedBoundsM;
  const effectiveDepthM = Math.max(flatRestDepthM, targetBody.constantDepthM, 0.1);
  const asset = targetBody.asset;
  if (asset?.type === 'river' && asset.spline.points.length >= 2) {
    //  ShallowWaterSubsystem.cpp:576-585, 606 & 852-868:
    // Sample local river spline surface height at grid center + 4 grid corners (0 cross-body WaterInfo pollution).
    const compiledSpline = getCompiledFluidRiverSpline(asset.spline);
    const [localRefYM, minCornerBottomYM, maxCornerSurfYM] = sampleFluidRiverGridBoundsM(
      compiledSpline,
      targetBody.worldMatrixM,
      centerXZ,
      simPosYM,
      halfSpanX,
      halfSpanZ,
      flatRestDepthM,
      fallbackReferenceYM,
    );
    if (bakeRiver) {
      const bakeBottomYM = Math.min(surfBounds.minM[1] - effectiveDepthM, minCornerBottomYM);
      const bakeTopYM = Math.max(surfBounds.maxM[1], maxCornerSurfYM) + maxWaveAllowanceM;
      return [localRefYM, bakeBottomYM, bakeTopYM];
    }
    const clampedTopSurfYM = Math.min(maxCornerSurfYM, surfBounds.maxM[1]);
    const localTopYM = Math.max(localRefYM, clampedTopSurfYM) + maxWaveAllowanceM;
    return [localRefYM, minCornerBottomYM, localTopYM];
  }
  const bottomYM = Math.min(fallbackReferenceYM - effectiveDepthM, surfBounds.minM[1]);
  const topYM = fallbackReferenceYM + maxWaveAllowanceM;
  return [fallbackReferenceYM, bottomYM, topYM];
}

function isFluidColliderOverlappingWaterVolume(
  col: ResolvedWaterShallowCollider,
  centerXZ: readonly [number, number],
  halfSpanX: number,
  halfSpanZ: number,
  referenceWaterYM: number,
  waterBottomYM: number,
  waterTopYM: number,
): boolean {
  const dx = col.positionM[0] - centerXZ[0];
  const dy = col.positionM[1] - referenceWaterYM;
  const dz = col.positionM[2] - centerXZ[1];
  if (Math.abs(dx) > halfSpanX + col.boundingRadiusXZ) return false;
  if (Math.abs(dz) > halfSpanZ + col.boundingRadiusXZ) return false;
  //  ShallowWaterSubsystem.cpp:947, 1228, 1276: 3D range sphere around observing surface center
  const maxRangeM =
    Math.max(halfSpanX, halfSpanZ) + Math.max(col.boundingRadiusXZ, col.verticalHalfExtentM);
  if (dx * dx + dy * dy + dz * dz > maxRangeM * maxRangeM) return false;
  //  ShallowWaterSubsystem.cpp:852-868: 3D water-body volume vertical overlap gate
  return (
    col.positionM[1] - col.verticalHalfExtentM <= waterTopYM &&
    col.positionM[1] + col.verticalHalfExtentM >= waterBottomYM
  );
}

function selectStickyActiveFluidColliders(
  allColliders: readonly ResolvedWaterShallowCollider[],
  centerXZ: readonly [number, number],
  halfSpanX: number,
  halfSpanZ: number,
  referenceWaterYM: number,
  waterBottomYM: number,
  waterTopYM: number,
  maxActiveColliders: number,
  activeColliderEntities: Set<number>,
): ResolvedWaterShallowCollider[] {
  const inRangeByEntity = new Map<number, ResolvedWaterShallowCollider>();
  for (const col of allColliders) {
    if (
      isFluidColliderOverlappingWaterVolume(
        col,
        centerXZ,
        halfSpanX,
        halfSpanZ,
        referenceWaterYM,
        waterBottomYM,
        waterTopYM,
      )
    ) {
      inRangeByEntity.set(col.entity, col);
    }
  }
  const selectedColliders: ResolvedWaterShallowCollider[] = [];
  for (const prevEntity of [...activeColliderEntities]) {
    const kept = inRangeByEntity.get(prevEntity);
    if (kept !== undefined && selectedColliders.length < maxActiveColliders) {
      selectedColliders.push(kept);
    } else {
      activeColliderEntities.delete(prevEntity);
    }
  }
  const slotsLeft = maxActiveColliders - selectedColliders.length;
  if (slotsLeft <= 0) return selectedColliders;

  const candidates: ResolvedWaterShallowCollider[] = [];
  for (const col of inRangeByEntity.values()) {
    if (!activeColliderEntities.has(col.entity)) candidates.push(col);
  }
  candidates.sort((a, b) => {
    const da =
      (a.positionM[0] - centerXZ[0]) ** 2 +
      (a.positionM[1] - referenceWaterYM) ** 2 +
      (a.positionM[2] - centerXZ[1]) ** 2;
    const db =
      (b.positionM[0] - centerXZ[0]) ** 2 +
      (b.positionM[1] - referenceWaterYM) ** 2 +
      (b.positionM[2] - centerXZ[1]) ** 2;
    return da - db;
  });
  const addCount = Math.min(slotsLeft, candidates.length);
  for (let idx = 0; idx < addCount; idx++) {
    const added = candidates[idx];
    if (added !== undefined) {
      selectedColliders.push(added);
      activeColliderEntities.add(added.entity);
    }
  }
  return selectedColliders;
}

interface ResolvedFluidGridConfig {
  readonly extentXZ: readonly [number, number];
  readonly resolution: readonly [number, number];
  readonly maxActiveColliders: number;
  readonly maxImpulseForces: number;
  readonly outputVelocity: boolean;
  readonly flatRestDepthM: number;
  readonly bakeRiver: boolean;
  readonly riverEndpoints: readonly WaterFluidRiverEndpointInput[] | undefined;
}

function resolveFluidGridConfig(
  targetBody: ResolvedBodyRecord,
  recipe: WaterSimulationRecipeAsset | undefined,
  resolvedSettings: ResolvedShallowWaterSettingsSnapshot | undefined,
): ResolvedFluidGridConfig {
  const D = SHALLOW_WATER_BODY_SIM_DEFAULTS;
  const defaultGridSizeM = resolvedSettings?.worldGridSizeM ?? D.worldGridSizeM;
  const defaultResMax = resolvedSettings?.resolutionMaxAxis ?? D.resolutionMaxAxis;
  const maxActiveColliders = Math.max(
    0,
    Math.trunc(resolvedSettings?.maxActivePawnNum ?? SHALLOW_WATER_DEFAULT_MAX_ACTIVE_PAWN_NUM),
  );
  const maxImpulseForces = Math.max(
    0,
    Math.trunc(resolvedSettings?.maxImpulseForceNum ?? SHALLOW_WATER_DEFAULT_MAX_IMPULSE_FORCE_NUM),
  );
  const outputVelocity = resolvedSettings?.outputVelocity === true;
  const flatRestDepthM = targetBody.asset?.channelDepthM ?? D.defaultFlatRestDepthM;

  if (
    recipe?.system === 'water-advanced' &&
    recipe.enabledFeatures.includes('riverBake') &&
    recipe.riverBakeConfig !== undefined
  ) {
    const extentXZ: readonly [number, number] = [
      recipe.riverBakeConfig.bakeExtentM[0],
      recipe.riverBakeConfig.bakeExtentM[1],
    ];
    const riverRes = computeShallowWaterRiverGridResolution(
      { x: extentXZ[0], y: extentXZ[1] },
      defaultResMax,
    );
    return {
      extentXZ,
      resolution: [riverRes.x, riverRes.y],
      maxActiveColliders,
      maxImpulseForces,
      outputVelocity,
      flatRestDepthM,
      bakeRiver: true,
      riverEndpoints: buildRiverEndpointsFromBodyAsset(
        targetBody,
        SHALLOW_WATER_RIVER_DEFAULTS.sourceSizeM,
        SHALLOW_WATER_RIVER_DEFAULTS.simSpeed,
      ),
    };
  }

  return {
    extentXZ: [defaultGridSizeM, defaultGridSizeM],
    resolution: [defaultResMax, defaultResMax],
    maxActiveColliders,
    maxImpulseForces,
    outputVelocity,
    flatRestDepthM,
    bakeRiver: false,
    riverEndpoints: undefined,
  };
}

function evaluateFluidActivityTiming(
  history: SimulationRuntimeHistory,
  nowSeconds: number,
  frameColliderCount: number,
  frameImpactCount: number,
  bakeRiver: boolean,
): { readonly paused: boolean; readonly secondsUntilDestroyed: number } {
  const hasActiveImpactTracker = history.activeImpacts.some(
    (imp) => nowSeconds >= imp.startTimeSeconds && nowSeconds <= imp.endTimeSeconds,
  );
  if (frameColliderCount > 0 || frameImpactCount > 0 || hasActiveImpactTracker || bakeRiver) {
    history.lastOverlapTimeSeconds = nowSeconds;
  }
  const secondsSinceOverlap = Number.isFinite(history.lastOverlapTimeSeconds)
    ? Math.max(0.0, nowSeconds - history.lastOverlapTimeSeconds)
    : Number.POSITIVE_INFINITY;
  const paused =
    !bakeRiver && secondsSinceOverlap > SHALLOW_WATER_DEFAULT_REMAIN_ACTIVE_FOR_SECONDS;
  const secondsUntilDestroyed = Number.isFinite(secondsSinceOverlap)
    ? Math.max(0.0, SHALLOW_WATER_DEFAULT_REMAIN_ACTIVE_FOR_SECONDS - secondsSinceOverlap)
    : 0.0;
  return { paused, secondsUntilDestroyed };
}

export class EcsWaterFluidSync {
  private featureHandle: WaterFluidKernelFeatureHandle | undefined;
  private lastAdapter: WaterFluidSyncHostAdapter | undefined;
  private lastSyncedWorld: World | undefined;
  private lastSyncedFrameNumber = -1;
  private lastStatus: WaterFluidSyncStatus = Object.freeze({
    active: false,
    supported: true,
    frameNumber: 0,
    instanceCount: 0,
    colliderCount: 0,
    activeImpactCount: 0,
  });

  private readonly fallbackCollector = new WaterRenderWorldCollector();
  private readonly colliderMotionHistory = new Map<number, ColliderMotionHistory>();
  private readonly simHistoryByEntity = new Map<number, SimulationRuntimeHistory>();
  private lastConsumedBuoyancySplashRef: readonly unknown[] | undefined;

  private shouldIngestDirectBuoyancyImpacts(world: World, simEntity: EntityHandle): boolean {
    return (
      !world.hasComponent(simEntity, WaterFluidImpulseStream) ||
      !worldPublishesBuoyancyImpulses(world)
    );
  }

  private getOrResetSimHistory(
    simEntityNum: number,
    resetRevision: number,
  ): SimulationRuntimeHistory {
    let history = this.simHistoryByEntity.get(simEntityNum);
    if (history === undefined || history.resetRevision !== resetRevision) {
      history = {
        resetRevision,
        appliedImpulseSequence: undefined,
        activeImpacts: [],
        activeColliderEntities: new Set<number>(),
        lastOverlapTimeSeconds: Number.NEGATIVE_INFINITY,
      };
      this.simHistoryByEntity.set(simEntityNum, history);
    }
    return history;
  }

  private buildFluidFrameForSimEntity(
    world: World,
    adapter: WaterFluidSyncHostAdapter,
    simEntity: EntityHandle,
    nowSeconds: number,
    deltaSeconds: number,
    resolvedSettings: ResolvedShallowWaterSettingsSnapshot | undefined,
    bodiesByEntity: ReadonlyMap<number, ResolvedBodyRecord>,
    allColliders: readonly ResolvedWaterShallowCollider[],
    buoyancyImpactsByBody: ReadonlyMap<string, readonly ActiveTimedImpact[]>,
  ):
    | {
        readonly frame: WaterFluidFrameInput;
        readonly colliderCount: number;
        readonly impactCount: number;
      }
    | undefined {
    const simEntityNum = Number(simEntity);
    const simRead = world.get(simEntity, WaterFluidSimulation);
    if (!simRead.ok || !simRead.value.enabled) return undefined;
    const simComp = simRead.value;

    const simDecomposed = decomposeWorldMatrix(readEntityWorldMatrixM(world, simEntity));
    const centerXZ: readonly [number, number] = [
      simDecomposed.positionM[0],
      simDecomposed.positionM[2],
    ];

    const recipe = this.resolveSimulationRecipe(world, Number(simComp.recipe));
    const explicitBodyEntityNum =
      simComp.body !== null && isValidRawEntityNumber(Number(simComp.body))
        ? Number(simComp.body)
        : undefined;
    const targetBody = this.resolveTargetWaterBody(
      explicitBodyEntityNum,
      simEntityNum,
      centerXZ,
      bodiesByEntity,
      recipe,
    );
    if (targetBody === undefined) return undefined;

    const grid = resolveFluidGridConfig(targetBody, recipe, resolvedSettings);
    const useWaterInfoTexture = true;
    const waterInfo = adapter.waterFluidInfo(targetBody.guid);
    const baseReferenceWaterYM = Number.isFinite(targetBody.constantSurfaceYM)
      ? targetBody.constantSurfaceYM
      : waterInfo !== undefined
        ? 0.5 * (waterInfo.context.waterYMinM + waterInfo.context.waterYMaxM)
        : targetBody.positionM[1];

    const resetRevision = Number(simComp.resetRevision) >>> 0;
    const history = this.getOrResetSimHistory(simEntityNum, resetRevision);

    this.ingestImpulseStreamForEntity(world, simEntity, nowSeconds, history);
    if (this.shouldIngestDirectBuoyancyImpacts(world, simEntity)) {
      const bodyBuoyancyImpacts = buoyancyImpactsByBody.get(targetBody.guid);
      if (bodyBuoyancyImpacts !== undefined) {
        for (const imp of bodyBuoyancyImpacts) {
          history.activeImpacts.push(imp);
        }
      }
    }

    const halfSpanX = 0.5 * grid.extentXZ[0];
    const halfSpanZ = 0.5 * grid.extentXZ[1];
    const maxWaveAllowance = Math.max(
      0.0,
      targetBody.maxWaveHeightM,
      targetBody.asset?.maxWaveHeightOffsetM ?? 0.0,
    );
    const [referenceWaterYM, waterBottomYM, waterTopYM] = resolveFluidSurfaceAndVerticalBoundsM(
      targetBody,
      centerXZ,
      simDecomposed.positionM[1],
      halfSpanX,
      halfSpanZ,
      grid.flatRestDepthM,
      baseReferenceWaterYM,
      maxWaveAllowance,
      grid.bakeRiver,
    );

    //  ShallowWaterSubsystem.cpp:852-868, 925-1013 (UpdateActivePawns):
    // Retain previously active colliders still overlapping 3D water volume & range first (sticky slots),
    // then fill remaining slots sorted by 3D squared distance to grid surface center.
    const selectedColliders = selectStickyActiveFluidColliders(
      allColliders,
      centerXZ,
      halfSpanX,
      halfSpanZ,
      referenceWaterYM,
      waterBottomYM,
      waterTopYM,
      grid.maxActiveColliders,
      history.activeColliderEntities,
    );
    const frameColliders: WaterFluidColliderInput[] = selectedColliders.map((col) => ({
      shape: col.shape,
      positionM: col.positionM,
      rotationQuat: col.rotationQuat,
      velocityMps: col.velocityMps,
      radiusM: col.radiusM,
      halfHeightM: col.halfHeightM,
      halfExtentsM: col.halfExtentsM,
      weight: 1.0,
    }));
    const rawImpacts = this.evaluateActiveImpactsForFrame(
      history,
      nowSeconds,
      centerXZ,
      halfSpanX,
      halfSpanZ,
      referenceWaterYM,
      maxWaveAllowance,
    );
    const frameImpacts =
      rawImpacts.length > grid.maxImpulseForces
        ? rawImpacts.slice(0, grid.maxImpulseForces)
        : rawImpacts;
    const { paused, secondsUntilDestroyed } = evaluateFluidActivityTiming(
      history,
      nowSeconds,
      frameColliders.length,
      frameImpacts.length,
      grid.bakeRiver,
    );

    return {
      colliderCount: frameColliders.length,
      impactCount: frameImpacts.length,
      frame: {
        key: `fluid-entity:${simEntityNum}`,
        bodyGuid: targetBody.guid,
        centerXZ,
        extentXZ: grid.extentXZ,
        resolution: grid.resolution,
        deltaSeconds,
        referenceWaterYM,
        flatRestDepthM: grid.flatRestDepthM,
        useWaterInfoTexture,
        outputVelocity: grid.outputVelocity,
        bakeRiver: grid.bakeRiver,
        resetRevision,
        paused,
        secondsUntilDestroyed,
        gravityMps2: SHALLOW_WATER_BODY_SIM_DEFAULTS.gravityMps2,
        colliders: frameColliders,
        impacts: frameImpacts,
        ...(grid.riverEndpoints !== undefined && grid.riverEndpoints.length > 0
          ? { riverEndpoints: grid.riverEndpoints }
          : {}),
      },
    };
  }

  private commitFluidFrames(
    adapter: WaterFluidSyncHostAdapter,
    caps: WaterFluidSyncCapabilities,
    frameNumber: number,
    frames: readonly WaterFluidFrameInput[],
    totalColliderBindings: number,
    totalImpactBindings: number,
  ): void {
    if (frames.length === 0) {
      this.deactivateAndReleaseDynamicVram(adapter);
      this.lastStatus = Object.freeze({
        active: false,
        supported: true,
        frameNumber,
        instanceCount: 0,
        colliderCount: 0,
        activeImpactCount: 0,
        ...(this.featureHandle !== undefined ? { feature: this.featureHandle.inspect() } : {}),
      });
      return;
    }

    if (this.featureHandle === undefined || this.featureHandle.disposed) {
      const enabledRes = adapter.enableWaterFluid({
        name: WATER_FLUID_KERNEL_FEATURE,
        supportsCompute: caps.supportsCompute,
        supportsStorageTexture: caps.supportsStorageTexture,
        rgba32floatRenderable: caps.rgba32floatRenderable,
        rgba16floatRenderable: caps.rgba16floatRenderable,
      });
      if (!enabledRes.ok) {
        adapter.setFeatureEnabled(WATER_FLUID_KERNEL_FEATURE, false);
        this.lastStatus = Object.freeze({
          active: false,
          supported: false,
          frameNumber,
          instanceCount: 0,
          colliderCount: 0,
          activeImpactCount: 0,
          error: enabledRes.error,
        });
        return;
      }
      this.featureHandle = enabledRes.value;
    }

    const setRes = this.featureHandle.setFrames(frames, (bodyGuid) =>
      adapter.waterFluidInfo(bodyGuid),
    );
    if (!setRes.ok) {
      adapter.setFeatureEnabled(WATER_FLUID_KERNEL_FEATURE, false);
      this.lastStatus = Object.freeze({
        active: false,
        supported: this.featureHandle.supported,
        frameNumber,
        instanceCount: 0,
        colliderCount: 0,
        activeImpactCount: 0,
        error: setRes.error,
        feature: this.featureHandle.inspect(),
      });
      return;
    }

    const hasScheduled = this.featureHandle.hasScheduledSteps();
    adapter.setFeatureEnabled(WATER_FLUID_KERNEL_FEATURE, hasScheduled);

    this.lastStatus = Object.freeze({
      active: setRes.value > 0,
      supported: this.featureHandle.supported,
      frameNumber,
      instanceCount: setRes.value,
      colliderCount: totalColliderBindings,
      activeImpactCount: totalImpactBindings,
      feature: this.featureHandle.inspect(),
    });
  }

  public sync(
    world: World,
    adapter: WaterFluidSyncHostAdapter,
    frameNumber: number,
    elapsedSeconds: number,
    deltaSeconds: number,
    frameSnapshot?: WaterRenderFrameSnapshot,
  ): void {
    this.lastAdapter = adapter;

    // Same-frame idempotency guard: prevent double-stepping within a single primary render frame.
    if (this.lastSyncedWorld === world && this.lastSyncedFrameNumber === frameNumber) {
      return;
    }
    this.lastSyncedWorld = world;
    this.lastSyncedFrameNumber = frameNumber;

    const caps = adapter.fluidCapabilities;
    if (caps.rgba16floatRenderable === false) {
      this.deactivateAndReleaseDynamicVram(adapter);
      this.lastStatus = Object.freeze({
        active: false,
        supported: false,
        frameNumber,
        instanceCount: 0,
        colliderCount: 0,
        activeImpactCount: 0,
      });
      return;
    }

    const simQuery = world.query({ read: [WaterFluidSimulation] });
    if (!simQuery.ok) {
      this.deactivateAndReleaseDynamicVram(adapter);
      this.lastStatus = Object.freeze({
        active: false,
        supported: true,
        frameNumber,
        instanceCount: 0,
        colliderCount: 0,
        activeImpactCount: 0,
      });
      return;
    }

    const visibility = frameSnapshot?.visibility ?? resolveVisibility(world);
    const activeSimEntities: EntityHandle[] = [];
    simQuery.value.forEach((row) => {
      if (!isEntityVisibleAndEnabled(world, row.entity, visibility)) return;
      if (row.get(WaterFluidSimulation).enabled) {
        activeSimEntities.push(row.entity);
      }
    });

    if (activeSimEntities.length === 0) {
      // V8-202: Release 100% of dynamic solver RTs & disable RenderGraph pass when 0 instances remain
      this.simHistoryByEntity.clear();
      this.colliderMotionHistory.clear();
      this.deactivateAndReleaseDynamicVram(adapter);
      this.lastStatus = Object.freeze({
        active: false,
        supported: true,
        frameNumber,
        instanceCount: 0,
        colliderCount: 0,
        activeImpactCount: 0,
        ...(this.featureHandle !== undefined ? { feature: this.featureHandle.inspect() } : {}),
      });
      return;
    }

    const { resolvedSettings, nowSeconds } = resolveShallowWaterSettingsAndClock(
      world,
      elapsedSeconds,
    );

    const snapshot =
      frameSnapshot ??
      this.fallbackCollector.collect(world, {
        viewId: 'fluid',
        cameraPosition: [0, 0, 0],
        readOnlyWindows: true,
      });
    const bodiesByEntity = snapshot.bodiesByEntityNum;
    const allColliders = waterShallowColliders(world, {
      elapsedSeconds: nowSeconds,
      deltaSeconds,
      motionHistory: this.colliderMotionHistory,
    });
    const buoyancyImpactsByBody = this.collectNewBuoyancySplashImpacts(world, nowSeconds);

    const liveSimEntityNums = new Set<number>();
    const frames: WaterFluidFrameInput[] = [];
    let totalColliderBindings = 0;
    let totalImpactBindings = 0;

    for (const simEntity of activeSimEntities) {
      liveSimEntityNums.add(Number(simEntity));
      const built = this.buildFluidFrameForSimEntity(
        world,
        adapter,
        simEntity,
        nowSeconds,
        deltaSeconds,
        resolvedSettings,
        bodiesByEntity,
        allColliders,
        buoyancyImpactsByBody,
      );
      if (built === undefined) continue;
      totalColliderBindings += built.colliderCount;
      totalImpactBindings += built.impactCount;
      frames.push(built.frame);
    }

    for (const staleEntityNum of [...this.simHistoryByEntity.keys()]) {
      if (!liveSimEntityNums.has(staleEntityNum)) {
        this.simHistoryByEntity.delete(staleEntityNum);
      }
    }

    this.commitFluidFrames(
      adapter,
      caps,
      frameNumber,
      frames,
      totalColliderBindings,
      totalImpactBindings,
    );
  }

  public submitted(): void {
    if (
      this.lastAdapter !== undefined &&
      (this.featureHandle === undefined || !this.featureHandle.hasScheduledSteps())
    ) {
      this.lastAdapter.setFeatureEnabled(WATER_FLUID_KERNEL_FEATURE, false);
    }
  }

  public field(bodyGuid: string): WaterFluidField | undefined {
    return this.featureHandle?.field(bodyGuid);
  }

  public bakedRiver(bodyGuid: string): WaterFluidBakedRiverOutput | undefined {
    return this.featureHandle?.bakedRiver(bodyGuid);
  }

  public status(): WaterFluidSyncStatus {
    return this.lastStatus;
  }

  public clear(): void {
    this.fallbackCollector.clear();
    this.colliderMotionHistory.clear();
    this.simHistoryByEntity.clear();
    this.lastConsumedBuoyancySplashRef = undefined;
    this.lastSyncedWorld = undefined;
    this.lastSyncedFrameNumber = -1;
    if (this.lastAdapter !== undefined) {
      this.deactivateAndReleaseDynamicVram(this.lastAdapter);
    } else if (this.featureHandle !== undefined && !this.featureHandle.disposed) {
      this.featureHandle.setFrames([], () => undefined);
    }
    this.lastStatus = Object.freeze({
      active: false,
      supported: this.featureHandle?.supported ?? true,
      frameNumber: 0,
      instanceCount: 0,
      colliderCount: 0,
      activeImpactCount: 0,
    });
  }

  public dispose(): void {
    this.clear();
    if (this.featureHandle !== undefined && !this.featureHandle.disposed) {
      this.featureHandle.dispose();
    }
  }

  private deactivateAndReleaseDynamicVram(adapter: WaterFluidSyncHostAdapter): void {
    if (this.featureHandle !== undefined && !this.featureHandle.disposed) {
      this.featureHandle.setFrames([], () => undefined);
    }
    adapter.setFeatureEnabled(WATER_FLUID_KERNEL_FEATURE, false);
  }

  private resolveSimulationRecipe(
    world: World,
    recipeHandle: number,
  ): WaterSimulationRecipeAsset | undefined {
    if (!world.assets || !(recipeHandle > 0)) return undefined;
    const resolved = runtimeAssets(world.assets).resolveStoredAsset<WaterSimulationRecipeAsset>(
      recipeHandle,
    );
    if (!resolved.ok || resolved.value.kind !== 'water-simulation-recipe') {
      return undefined;
    }
    return resolved.value;
  }

  private resolveTargetWaterBody(
    targetBodyEntityNum: number | undefined,
    simEntityNum: number,
    centerXZ: readonly [number, number],
    bodiesByEntity: ReadonlyMap<number, ResolvedBodyRecord>,
    recipe: WaterSimulationRecipeAsset | undefined,
  ): ResolvedBodyRecord | undefined {
    if (targetBodyEntityNum !== undefined) {
      const explicit = bodiesByEntity.get(targetBodyEntityNum);
      if (explicit !== undefined) return explicit;
    }

    const sameEntity = bodiesByEntity.get(simEntityNum);
    if (sameEntity !== undefined) return sameEntity;

    if (
      recipe?.system === 'water-advanced' &&
      recipe.riverBakeConfig?.sourceBodyGuid !== undefined
    ) {
      const wantedGuid = recipe.riverBakeConfig.sourceBodyGuid;
      for (const body of bodiesByEntity.values()) {
        if (body.guid === wantedGuid) return body;
      }
    }

    let nearest: ResolvedBodyRecord | undefined;
    let bestDistSq = Number.POSITIVE_INFINITY;
    for (const body of bodiesByEntity.values()) {
      const dx = body.positionM[0] - centerXZ[0];
      const dz = body.positionM[2] - centerXZ[1];
      const distSq = dx * dx + dz * dz;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        nearest = body;
      }
    }
    return nearest;
  }

  private ingestImpulseStreamForEntity(
    world: World,
    simEntity: EntityHandle,
    nowSeconds: number,
    history: SimulationRuntimeHistory,
  ): void {
    if (!world.hasComponent(simEntity, WaterFluidImpulseStream)) return;
    const streamRead = world.get(simEntity, WaterFluidImpulseStream);
    if (!streamRead.ok) return;

    const sequence = Number(streamRead.value.sequence) >>> 0;
    const rows = streamRead.value.rows;
    const fresh: readonly ShallowWaterStreamImpact[] = freshImpulses(
      sequence,
      rows,
      history.appliedImpulseSequence,
    );
    history.appliedImpulseSequence = sequence;

    //  ShallowWaterSubsystem.cpp:50-55, 669-728:
    // lifetimeSeconds (default GSWImpactTrackerActiveForSeconds = 5.0 s) strictly keeps the
    // FShallowWaterCollisionTracker_Direct active so ripples finish propagating before teardown,
    // while WriteImpactToNDC dispatches the transient { Position, Velocity, Radius } sphere ONCE
    // on the trigger frame into NDC_ShallowWater.
    for (const item of fresh) {
      if (!(item.radiusM > 0)) continue;
      const startOffset = item.kind === 'splash' ? Math.max(0.0, item.startOffsetSeconds) : 0.0;
      const trackerLifetime = Number.isFinite(item.lifetimeSeconds)
        ? Math.max(0.0, item.lifetimeSeconds)
        : SHALLOW_WATER_DEFAULT_IMPACT_TRACKER_ACTIVE_FOR_SECONDS;
      const startTimeSeconds = nowSeconds + startOffset;
      const speed = Math.hypot(item.velocityMps.x, item.velocityMps.y, item.velocityMps.z);
      history.activeImpacts.push({
        positionM: [item.positionM.x, item.positionM.y, item.positionM.z],
        velocityMps: [item.velocityMps.x, item.velocityMps.y, item.velocityMps.z],
        radiusM: item.radiusM,
        startTimeSeconds,
        endTimeSeconds: startTimeSeconds + trackerLifetime,
        foamBoost: item.kind === 'splash' ? Math.min(1.0, 0.2 + speed * 0.08) : 0.05,
        dispatchedToNdc: false,
      });
    }
  }

  private collectNewBuoyancySplashImpacts(
    world: World,
    nowSeconds: number,
  ): Map<string, ActiveTimedImpact[]> {
    const out = new Map<string, ActiveTimedImpact[]>();
    if (!world.hasResource(WATER_BUOYANCY_RESOURCE)) return out;
    const buoyancy = world.getResource<WaterBuoyancyState>(WATER_BUOYANCY_RESOURCE);
    const events = buoyancy.splashWakeEvents;
    if (!events || events.length === 0 || events === this.lastConsumedBuoyancySplashRef) {
      return out;
    }
    this.lastConsumedBuoyancySplashRef = events;

    for (const evt of events) {
      if (!evt.waterBodyGuid || evt.contact.kind !== 'water-plane-intersection') continue;
      const contact = evt.contact;
      const relSpeed = Math.hypot(
        contact.relativeVelocityMps[0],
        contact.relativeVelocityMps[1],
        contact.relativeVelocityMps[2],
      );
      if (relSpeed < 0.15) continue;

      let bucket = out.get(evt.waterBodyGuid);
      if (!bucket) {
        bucket = [];
        out.set(evt.waterBodyGuid, bucket);
      }
      bucket.push({
        positionM: [contact.positionM[0], contact.positionM[1], contact.positionM[2]],
        velocityMps: [
          contact.relativeVelocityMps[0],
          contact.relativeVelocityMps[1],
          contact.relativeVelocityMps[2],
        ],
        radiusM: Math.max(0.15, contact.radiusM),
        startTimeSeconds: nowSeconds,
        endTimeSeconds: nowSeconds + SHALLOW_WATER_DEFAULT_IMPACT_TRACKER_ACTIVE_FOR_SECONDS,
        foamBoost: Math.min(1.0, 0.15 + relSpeed * 0.06),
        dispatchedToNdc: false,
      });
    }
    return out;
  }

  private evaluateActiveImpactsForFrame(
    history: SimulationRuntimeHistory,
    nowSeconds: number,
    centerXZ: readonly [number, number],
    halfSpanX: number,
    halfSpanZ: number,
    referenceWaterYM: number,
    maxWaveAllowance: number,
  ): readonly WaterFluidImpactInput[] {
    const active: WaterFluidImpactInput[] = [];
    for (let i = history.activeImpacts.length - 1; i >= 0; i--) {
      const imp = history.activeImpacts[i];
      if (!imp) {
        history.activeImpacts.splice(i, 1);
        continue;
      }
      if (imp.dispatchedToNdc && nowSeconds > imp.endTimeSeconds) {
        history.activeImpacts.splice(i, 1);
        continue;
      }
      if (nowSeconds < imp.startTimeSeconds) {
        continue;
      }
      if (!imp.dispatchedToNdc) {
        //  ShallowWaterSubsystem.cpp:676-683 (RegisterImpact):
        // Reject impacts outside horizontal grid or vertical +-10cm (+ radius + wave) water surface trace
        // without creating a phantom direct collision tracker that would wake the GPU solver.
        const withinXZ =
          Math.abs(imp.positionM[0] - centerXZ[0]) <= halfSpanX + imp.radiusM &&
          Math.abs(imp.positionM[2] - centerXZ[1]) <= halfSpanZ + imp.radiusM;
        const withinVerticalWaterTrace =
          Math.abs(imp.positionM[1] - referenceWaterYM) <=
          imp.radiusM + SHALLOW_WATER_IMPACT_TRACE_HALF_HEIGHT_M + maxWaveAllowance;
        if (!withinXZ || !withinVerticalWaterTrace) {
          history.activeImpacts.splice(i, 1);
          continue;
        }
        imp.dispatchedToNdc = true;
        active.push({
          positionM: imp.positionM,
          velocityMps: imp.velocityMps,
          radiusM: imp.radiusM,
          foamBoost: imp.foamBoost,
        });
        if (nowSeconds > imp.endTimeSeconds) {
          history.activeImpacts.splice(i, 1);
        }
      }
    }
    return active;
  }
}
