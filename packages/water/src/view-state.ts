// ForgeaX TypeScript implementation of WaterSystem::ComputeUnderwaterPostProcess,
// GetWaterBodyDepthUnderwater, WaterSystem::Tick underwater audio transition state, and
// Water view orchestrator::ShouldHaveWaterZoneViewData multi-view isolation
// (SI metric meters, ForgeaX RH Y-up basis).
//
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Public/WaterSubsystem.h:21,39-75,130-154,244
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterSubsystem.cpp:77-115,184,
//     264-273,475-488,769-1012
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterViewExtension.cpp:778-786
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyComponent.cpp:156-181,499-513
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyOceanComponent.cpp:41,66-69
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyLakeComponent.cpp:208-274
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyRiverComponent.cpp:510-581
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyCustomComponent.cpp:31-39

import {
  err,
  ok,
  type Result,
  WATER_BODY_DEFAULT_FIXED_WATER_DEPTH_M,
  WATER_UNDERWATER_POST_PROCESS_DEFAULTS,
} from '@forgeax/engine-types';
import {
  clampOceanHeightOffsetM,
  WATER_OCEAN_DEFAULT_COLLISION_HALF_EXTENTS_M,
} from './body-geometry.js';
import {
  type CompiledWaterSpline,
  compileWaterSpline,
  UE_KINDA_SMALL_NUMBER,
  UE_SMALL_NUMBER,
  WATER_PLANAR_SPLINE_POLYLINE_MAX_ERROR_M,
} from './body-spline.js';
import {
  requireWaterValue,
  type Vec2,
  type Vec3,
  type WaterBodyAsset,
  type WaterBodySnapshot,
  type WaterError,
  WaterQueryFlags,
  type WaterQueryInput,
  type WaterQueryResult,
} from './contracts.js';
import { type WaterDependencyMeshView, waterDependencyMeshView } from './dependency-mesh.js';
import {
  clampScalar,
  freezeVec2,
  freezeVec3,
  IDENTITY_MATRIX_M as IDENTITY_WORLD_MATRIX_M,
} from './internal-math.js';
import { inverseTransformPoint, transformPoint } from './mesh-transforms.js';
import { closestPointOnPolygonXZ } from './polygon.js';
import { queryWaterBodySnapshot } from './query.js';
import { projectWorldPointToWaterSpline } from './query-spline.js';
import { isWaterBodyWaveSupported } from './waves.js';

/** r.Water.UnderwaterCollisionTraceDistance = 100.f cm -> 1.0 m (WaterSubsystem.cpp:101-107). */
export const WATER_UNDERWATER_COLLISION_TRACE_DISTANCE_M = 1.0;

/** r.Water.UnderwaterCollisionPreciseTraceDistance = 10.f cm -> 0.10 m (WaterSubsystem.cpp:109-115). */
export const WATER_UNDERWATER_PRECISE_TRACE_DISTANCE_M = 0.1;

/** ViewTolerance = 1.0f cm -> 0.01 m in bIsViewLocationUnderImpactPoint (WaterSubsystem.cpp:903-907). */
export const WATER_UNDERWATER_IMPACT_VIEW_TOLERANCE_M = 0.01;

/** Fudge box horizontal half-extent = 10.0f cm -> 0.10 m (WaterSubsystem.cpp:787). */
export const WATER_UNDERWATER_FUDGE_HALF_EXTENT_XZ_M = 0.1;

/** Base vertical fudge = 10.0f cm -> 0.10 m multiplied by WaveInfo.AttenuationFactor (WaterSubsystem.cpp:786). */
export const WATER_UNDERWATER_FUDGE_BASE_HEIGHT_M = 0.1;

/** CachedDepthUnderwater dry sentinel = -1 (< 0 when not underwater for post-process, WaterSubsystem.cpp:811). */
export const WATER_UNDERWATER_DRY_SENTINEL_DEPTH_M = -1.0;

const VIEW_SPLINE_CACHE = new WeakMap<WaterBodyAsset['spline'], CompiledWaterSpline | null>();
const VIEW_RING_CACHE = new WeakMap<WaterBodyAsset['spline'], readonly Vec2[]>();

/**
 * Mapping of `EViewWaterIntersection` (`SceneView.h` / `WaterSubsystem.cpp:1000-1011`):
 *   - `'above-water'`           -> `EViewWaterIntersection::OutsideWater`
 *   - `'possibly-intersecting'` -> `EViewWaterIntersection::PossiblyIntersectingWater`
 *   - `'underwater'`            -> `EViewWaterIntersection::InsideWater`
 */
export type WaterIntersection = 'above-water' | 'possibly-intersecting' | 'underwater';

export type WaterViewKind =
  | 'primary'
  | 'scene-capture'
  | 'scene-capture-cube'
  | 'reflection-capture'
  | 'planar-reflection'
  | 'shadow'
  | 'virtual-texture'
  | 'hit-proxy';

export interface WaterViewInput {
  readonly viewId: string;
  readonly traceGeneration: number;
  readonly positionM: Vec3;
  readonly timeSeconds: number;
  /** ViewToNearPlaneCornerDistance in meters (WaterSubsystem.cpp:833-834). */
  readonly nearPlaneCornerDistanceM?: number | undefined;
  /** SceneView->Family->EngineShowFlags.PostProcessing != 0 (WaterSubsystem.cpp:806). */
  readonly postProcessEnabled?: boolean | undefined;
  /** r.Water.EnableUnderwaterPostProcess != 0 (WaterSubsystem.cpp:807). */
  readonly underwaterPostProcessEnabled?: boolean | undefined;
  /** SceneView->Family->EngineShowFlags.PathTracing != 0 (WaterSubsystem.cpp:808). */
  readonly pathTracingEnabled?: boolean | undefined;
  readonly viewKind?: WaterViewKind | undefined;
  readonly isOffscreen?: boolean | undefined;
  /** Optional previous frame post-process blend weight for smooth temporal weight blending. */
  readonly previousBlendWeight?: number | undefined;
  /** Optional temporal blend smoothing factor in (0, 1]; defaults to 1.0 (immediate volume weight). */
  readonly blendSmoothingAlpha?: number | undefined;
}

export interface WaterPostProcessSelection {
  readonly enabled: boolean;
  readonly materialGuid: string;
  readonly priority: number;
  readonly blendRadiusM: number;
  readonly blendWeight: number;
  readonly rawBlendWeight: number;
  readonly volumeSizeM3: number;
}

export interface WaterViewState {
  readonly viewId: string;
  readonly isPrimaryDisplayView: boolean;
  readonly positionM: Vec3;
  readonly traceGeneration: number;
  readonly sceneGeneration: number;
  readonly intersection: WaterIntersection;
  readonly selectedBody?: string;
  /**
   * 1:1 `WaterSystem::CachedDepthUnderwater` / `SceneView->UnderwaterDepth` (`WaterSubsystem.cpp:811, 987, 999`):
   * - `-1.0` when underwater post-process is inactive;
   * - Retains negative values in `[-max(MaxWaveHeight, Attenuation * 0.10 m), 0)` inside the meniscus Fudge box
   *   (NEVER clamped via `Math.max(..., 0)`!).
   */
  readonly depthUnderwaterM: number;
  /** Alias of `depthUnderwaterM` preserving negative meniscus Fudge immersion depth without zero-clamping. */
  readonly immersionM: number;
  readonly visualPpActive: boolean;
  /** True strictly when `depthUnderwaterM > 0.0` (`WaterSubsystem.cpp:264-273, 983`). */
  readonly audioUnderwater: boolean;
  readonly postProcess?: WaterPostProcessSelection;
  readonly overlappedBodies: readonly string[];
}

export type WaterViewErrorCode = WaterError['code'] | 'invalid-view';

export interface WaterViewError {
  readonly code: WaterViewErrorCode;
  readonly expected: string;
  readonly hint: string;
  readonly detail?: unknown;
}

export interface WaterViewSelectionInput {
  readonly view: WaterViewInput;
  readonly sceneGeneration: number;
  readonly bodies: readonly WaterBodySnapshot[];
  readonly isBodyRendered?: ((body: WaterBodySnapshot) => boolean) | undefined;
  readonly queryBody?:
    | ((bodyGuid: string, query: WaterQueryInput) => Result<WaterQueryResult, WaterError>)
    | undefined;
  readonly collisionTraceDistanceM?: number | undefined;
  readonly preciseTraceDistanceM?: number | undefined;
}

export type CameraUnderwaterStateChangedListener = (
  isUnderwater: boolean,
  depthUnderwaterM: number,
) => void;

interface CollisionSweepHit {
  readonly body: WaterBodySnapshot;
  readonly hasWaves: boolean;
  readonly impactPointM: Vec3;
  readonly distanceM: number;
}

interface WaterBodyPostProcessQuery {
  readonly body: WaterBodySnapshot;
  readonly queryResult: WaterQueryResult;
  readonly planeLocationM: Vec3;
  readonly surfaceLocationM: Vec3;
  readonly immersionDepthM: number;
  readonly maxWaveHeightM: number;
  readonly waveAttenuationFactor: number;
}

function vec3Dist(left: Vec3, right: Vec3): number {
  return Math.hypot(left[0] - right[0], left[1] - right[1], left[2] - right[2]);
}

/**
 * Implementation of `Water view orchestrator::ShouldHaveWaterZoneViewData` (`WaterViewExtension.cpp:778-786`):
 * returns `true` ONLY for primary display views and `false` for offscreen reflection, planar-reflection,
 * shadow, scene-capture, cube-capture, virtual-texture, or hit-proxy passes.
 */
export function shouldWaterViewUpdatePrimaryState(
  view: Pick<WaterViewInput, 'viewId' | 'viewKind' | 'isOffscreen'>,
): boolean {
  if (view.isOffscreen === true || view.viewId.trim().length === 0) {
    return false;
  }
  return (view.viewKind ?? 'primary') === 'primary';
}

function getCompiledViewSpline(asset: WaterBodyAsset): CompiledWaterSpline | undefined {
  if (asset.spline.points.length === 0) {
    return undefined;
  }
  const cached = VIEW_SPLINE_CACHE.get(asset.spline);
  if (cached !== undefined) {
    return cached ?? undefined;
  }
  const compiled = compileWaterSpline({
    points: asset.spline.points,
    closed: asset.spline.closed,
    ...(asset.spline.metadataDefaults !== undefined
      ? { metadataDefaults: asset.spline.metadataDefaults }
      : {}),
  });
  VIEW_SPLINE_CACHE.set(asset.spline, compiled);
  return compiled;
}

function getClosedSplineRingLocalXZ(
  asset: WaterBodyAsset,
  compiledSpline: CompiledWaterSpline | undefined,
): readonly Vec2[] {
  const cached = VIEW_RING_CACHE.get(asset.spline);
  if (cached !== undefined) {
    return cached;
  }
  if (compiledSpline === undefined || compiledSpline.getNumberOfSplinePoints() < 3) {
    const empty: readonly Vec2[] = Object.freeze([]);
    VIEW_RING_CACHE.set(asset.spline, empty);
    return empty;
  }
  const maxErrorM =
    asset.geometryCook?.splineToleranceM ?? WATER_PLANAR_SPLINE_POLYLINE_MAX_ERROR_M;
  const poly3D = compiledSpline.convertSplineToPolyLine(maxErrorM * maxErrorM);
  const count = poly3D.length > 1 ? poly3D.length - 1 : poly3D.length;
  const ring: Vec2[] = [];
  for (let idx = 0; idx < count; idx++) {
    const pt = requireWaterValue(poly3D[idx]);
    const prev = ring[ring.length - 1];
    if (!prev || Math.hypot(pt[0] - prev[0], pt[2] - prev[1]) > 1e-7) {
      ring.push(freezeVec2(pt[0], pt[2]));
    }
  }
  const frozen = Object.freeze(ring);
  VIEW_RING_CACHE.set(asset.spline, frozen);
  return frozen;
}

/**
 *  `WaterBody::HasWaves()` (`WaterBodyComponent.cpp:161-168`):
 * true iff body type supports waves (`Lake`, `Ocean`, `Transition/Custom`) and a valid WaveSet is assigned.
 */
function bodyHasActiveWaves(body: WaterBodySnapshot): boolean {
  if (!isWaterBodyWaveSupported(body.asset.type)) {
    return false;
  }
  const waveGuid = body.asset.waveSetGuid;
  if (!waveGuid || waveGuid.length === 0) {
    return false;
  }
  if (body.dependencies.length === 0) {
    return true;
  }
  const target = waveGuid.toLowerCase();
  for (const dep of body.dependencies) {
    if (dep.guid.toLowerCase() === target) {
      return dep.status === 'valid';
    }
  }
  return true;
}

function resolveLakeDefaultDepthM(
  asset: WaterBodyAsset,
  compiledSpline: CompiledWaterSpline | undefined,
): number {
  if (asset.collision.channelDepthM !== undefined) {
    return asset.collision.channelDepthM;
  }
  if (asset.channelDepthM !== undefined && asset.channelDepthM > 0.0) {
    return asset.channelDepthM;
  }
  const splineMaxDepthM =
    compiledSpline !== undefined ? compiledSpline.calcBounds().maxDepthM : 0.0;
  if (splineMaxDepthM > 0.0) {
    return splineMaxDepthM;
  }
  return asset.fixedWaterDepthM ?? WATER_BODY_DEFAULT_FIXED_WATER_DEPTH_M;
}

function resolvePrismVerticalBoundsLocalY(
  asset: WaterBodyAsset,
  compiledSpline: CompiledWaterSpline | undefined,
): readonly [minLocalYM: number, maxLocalYM: number] {
  const descriptor = asset.geometrySnapshot?.collisionDescriptor;
  const heightOffsetM = asset.collision.collisionHeightOffsetM ?? 0.0;

  if (asset.type === 'ocean') {
    const oceanLiftM = clampOceanHeightOffsetM(asset.heightOffsetM);
    const surfaceYM = asset.baseHeightM + oceanLiftM;
    if (descriptor?.box !== undefined) {
      const boxMinY = descriptor.box.centerM[1] - descriptor.box.halfExtentsM[1] + oceanLiftM;
      const boxMaxY = Math.max(
        surfaceYM,
        descriptor.box.centerM[1] + descriptor.box.halfExtentsM[1] + oceanLiftM,
      );
      return [Math.min(boxMinY, boxMaxY - UE_KINDA_SMALL_NUMBER), boxMaxY];
    }
    const halfHeightM = Math.max(
      UE_KINDA_SMALL_NUMBER,
      asset.collision.collisionHalfHeightM ?? WATER_OCEAN_DEFAULT_COLLISION_HALF_EXTENTS_M[1],
    );
    return [
      surfaceYM - 2.0 * halfHeightM + Math.min(0.0, heightOffsetM),
      surfaceYM + Math.max(0.0, heightOffsetM),
    ];
  }

  if (descriptor !== undefined && descriptor !== null) {
    return [
      Math.min(descriptor.minimumYM, descriptor.maximumYM),
      Math.max(descriptor.minimumYM, descriptor.maximumYM),
    ];
  }

  const lakeDepthM = Math.max(
    UE_KINDA_SMALL_NUMBER,
    resolveLakeDefaultDepthM(asset, compiledSpline),
  );
  return [
    asset.baseHeightM - lakeDepthM + Math.min(0.0, heightOffsetM),
    asset.baseHeightM + Math.max(0.0, heightOffsetM),
  ];
}

function collectOceanCollisionHolesLocalXZ(
  asset: WaterBodyAsset,
  compiledSpline: CompiledWaterSpline | undefined,
): readonly (readonly Vec2[])[] {
  const snapshotHoles =
    asset.geometrySnapshot?.collisionDescriptor?.footprint.holes ??
    asset.geometrySnapshot?.queryFootprint.holes;
  if (snapshotHoles !== undefined && snapshotHoles.length > 0) {
    return snapshotHoles.filter((hole) => hole.length >= 3);
  }
  const derivedIsland = getClosedSplineRingLocalXZ(asset, compiledSpline);
  const holes: (readonly Vec2[])[] = [];
  if (derivedIsland.length >= 3) {
    holes.push(derivedIsland);
  }
  for (const hole of asset.holes ?? []) {
    if (hole.length >= 3) {
      holes.push(hole);
    }
  }
  return holes;
}

function resolveOceanBoxCenterAndHalfExtentsXZ(
  asset: WaterBodyAsset,
): Readonly<{ centerXZ: Vec2; halfExtentsXZ: Vec2 }> {
  const box = asset.geometrySnapshot?.collisionDescriptor?.box;
  const centerXZ: Vec2 =
    box !== undefined ? [box.centerM[0], box.centerM[2]] : (asset.oceanCenterM ?? [0.0, 0.0]);
  if (asset.collision.collisionHalfExtentsM !== undefined) {
    return { centerXZ, halfExtentsXZ: asset.collision.collisionHalfExtentsM };
  }
  if (box !== undefined) {
    return { centerXZ, halfExtentsXZ: [box.halfExtentsM[0], box.halfExtentsM[2]] };
  }
  return {
    centerXZ,
    halfExtentsXZ: [
      WATER_OCEAN_DEFAULT_COLLISION_HALF_EXTENTS_M[0],
      WATER_OCEAN_DEFAULT_COLLISION_HALF_EXTENTS_M[2],
    ],
  };
}

function closestPointOnOceanCollisionWorld(
  body: WaterBodySnapshot,
  compiledSpline: CompiledWaterSpline | undefined,
  worldPointM: Vec3,
  worldMatrixM: readonly number[],
): Vec3 | undefined {
  const localPos = inverseTransformPoint(worldMatrixM, worldPointM);
  if (localPos === undefined) {
    return undefined;
  }
  const { asset } = body;
  const [minLocalYM, maxLocalYM] = resolvePrismVerticalBoundsLocalY(asset, compiledSpline);
  const clampedLocalY = clampScalar(localPos[1], minLocalYM, maxLocalYM);
  const { centerXZ, halfExtentsXZ } = resolveOceanBoxCenterAndHalfExtentsXZ(asset);
  const halfX = Math.max(0.0, halfExtentsXZ[0]);
  const halfZ = Math.max(0.0, halfExtentsXZ[1]);

  let clampedX = clampScalar(localPos[0], centerXZ[0] - halfX, centerXZ[0] + halfX);
  let clampedZ = clampScalar(localPos[2], centerXZ[1] - halfZ, centerXZ[1] + halfZ);

  for (const hole of collectOceanCollisionHolesLocalXZ(asset, compiledSpline)) {
    const holeNearest = closestPointOnPolygonXZ(hole, [clampedX, clampedZ]);
    if (holeNearest.inside && holeNearest.distanceM > UE_SMALL_NUMBER) {
      clampedX = holeNearest.pointXZ[0];
      clampedZ = holeNearest.pointXZ[1];
      break;
    }
  }

  const worldPt = transformPoint(worldMatrixM, [clampedX, clampedLocalY, clampedZ]);
  return freezeVec3(worldPt[0], worldPt[1], worldPt[2]);
}

function resolveLakeCollisionOuterRing(
  asset: WaterBodyAsset,
  compiledSpline: CompiledWaterSpline | undefined,
): readonly Vec2[] {
  if (asset.collision.points !== undefined && asset.collision.points.length >= 3) {
    return asset.collision.points;
  }
  const colOuter = asset.geometrySnapshot?.collisionDescriptor?.footprint.outer;
  if (colOuter !== undefined && colOuter.length >= 3) {
    return colOuter;
  }
  const queryOuter = asset.geometrySnapshot?.queryFootprint.outer;
  if (queryOuter !== undefined && queryOuter.length >= 3) {
    return queryOuter;
  }
  const splineRing = getClosedSplineRingLocalXZ(asset, compiledSpline);
  return splineRing.length >= 3 ? splineRing : asset.queryFootprint;
}

function closestPointOnLakeCollisionWorld(
  body: WaterBodySnapshot,
  compiledSpline: CompiledWaterSpline | undefined,
  worldPointM: Vec3,
  worldMatrixM: readonly number[],
): Vec3 | undefined {
  const localPos = inverseTransformPoint(worldMatrixM, worldPointM);
  if (localPos === undefined) {
    return undefined;
  }
  const { asset } = body;
  const outer = resolveLakeCollisionOuterRing(asset, compiledSpline);
  if (outer.length < 3) {
    return undefined;
  }
  const holes =
    asset.geometrySnapshot?.collisionDescriptor?.footprint.holes ??
    asset.geometrySnapshot?.queryFootprint.holes ??
    asset.holes ??
    [];
  const polyNearest = closestPointOnPolygonXZ(outer, [localPos[0], localPos[2]], holes);
  const nearestXZ: Vec2 = polyNearest.inside ? [localPos[0], localPos[2]] : polyNearest.pointXZ;

  const [minLocalYM, maxLocalYM] = resolvePrismVerticalBoundsLocalY(asset, compiledSpline);
  const clampedLocalY = clampScalar(localPos[1], minLocalYM, maxLocalYM);
  const worldPt = transformPoint(worldMatrixM, [nearestXZ[0], clampedLocalY, nearestXZ[1]]);
  return freezeVec3(worldPt[0], worldPt[1], worldPt[2]);
}

function resolveRiverCollisionDepthM(body: WaterBodySnapshot, splineDepthM: number): number {
  const authoredDepthM =
    splineDepthM > 0.0
      ? splineDepthM
      : Math.max(body.asset.collision.channelDepthM ?? 0.0, body.asset.channelDepthM ?? 0.0);
  return Math.max(UE_KINDA_SMALL_NUMBER, authoredDepthM);
}

function closestPointOnRiverCollisionWorld(
  body: WaterBodySnapshot,
  compiledSpline: CompiledWaterSpline | undefined,
  worldPointM: Vec3,
  worldMatrixM: readonly number[],
): Vec3 | undefined {
  if (compiledSpline === undefined || compiledSpline.getNumberOfSplinePoints() < 2) {
    return undefined;
  }
  const proj = projectWorldPointToWaterSpline(compiledSpline, worldPointM, worldMatrixM);
  const halfWidthM = Math.max(UE_KINDA_SMALL_NUMBER * 0.5, proj.widthM * 0.5);
  const depthM = resolveRiverCollisionDepthM(body, proj.depthM);
  const heightOffsetM = body.asset.collision.collisionHeightOffsetM ?? 0.0;
  const maxNormM = Math.max(0.0, heightOffsetM);
  const minNormM = -depthM + Math.min(0.0, heightOffsetM);

  const clampedLateralM = clampScalar(proj.lateralOffsetM, -halfWidthM, halfWidthM);
  const clampedNormalM = clampScalar(proj.normalOffsetM, minNormM, maxNormM);

  return freezeVec3(
    proj.positionM[0] + proj.right[0] * clampedLateralM + proj.up[0] * clampedNormalM,
    proj.positionM[1] + proj.right[1] * clampedLateralM + proj.up[1] * clampedNormalM,
    proj.positionM[2] + proj.right[2] * clampedLateralM + proj.up[2] * clampedNormalM,
  );
}

/** Voronoi-region closest point on 3D triangle ABC to point P (Ericson RTCD Section 5.1.5). */
function closestPointOnTriangle3D(pointP: Vec3, vertA: Vec3, vertB: Vec3, vertC: Vec3): Vec3 {
  const edgeABX = vertB[0] - vertA[0];
  const edgeABY = vertB[1] - vertA[1];
  const edgeABZ = vertB[2] - vertA[2];
  const edgeACX = vertC[0] - vertA[0];
  const edgeACY = vertC[1] - vertA[1];
  const edgeACZ = vertC[2] - vertA[2];
  const relAPX = pointP[0] - vertA[0];
  const relAPY = pointP[1] - vertA[1];
  const relAPZ = pointP[2] - vertA[2];

  const dot1 = edgeABX * relAPX + edgeABY * relAPY + edgeABZ * relAPZ;
  const dot2 = edgeACX * relAPX + edgeACY * relAPY + edgeACZ * relAPZ;
  if (dot1 <= 0.0 && dot2 <= 0.0) {
    return vertA;
  }

  const relBPX = pointP[0] - vertB[0];
  const relBPY = pointP[1] - vertB[1];
  const relBPZ = pointP[2] - vertB[2];
  const dot3 = edgeABX * relBPX + edgeABY * relBPY + edgeABZ * relBPZ;
  const dot4 = edgeACX * relBPX + edgeACY * relBPY + edgeACZ * relBPZ;
  if (dot3 >= 0.0 && dot4 <= dot3) {
    return vertB;
  }

  const crossVC = dot1 * dot4 - dot3 * dot2;
  if (crossVC <= 0.0 && dot1 >= 0.0 && dot3 <= 0.0) {
    const alpha = dot1 / (dot1 - dot3);
    return freezeVec3(
      vertA[0] + alpha * edgeABX,
      vertA[1] + alpha * edgeABY,
      vertA[2] + alpha * edgeABZ,
    );
  }

  const relCPX = pointP[0] - vertC[0];
  const relCPY = pointP[1] - vertC[1];
  const relCPZ = pointP[2] - vertC[2];
  const dot5 = edgeABX * relCPX + edgeABY * relCPY + edgeABZ * relCPZ;
  const dot6 = edgeACX * relCPX + edgeACY * relCPY + edgeACZ * relCPZ;
  if (dot6 >= 0.0 && dot5 <= dot6) {
    return vertC;
  }

  const crossVB = dot5 * dot2 - dot1 * dot6;
  if (crossVB <= 0.0 && dot2 >= 0.0 && dot6 <= 0.0) {
    const beta = dot2 / (dot2 - dot6);
    return freezeVec3(
      vertA[0] + beta * edgeACX,
      vertA[1] + beta * edgeACY,
      vertA[2] + beta * edgeACZ,
    );
  }

  const crossVA = dot3 * dot6 - dot5 * dot4;
  if (crossVA <= 0.0 && dot4 - dot3 >= 0.0 && dot5 - dot6 >= 0.0) {
    const gamma = (dot4 - dot3) / (dot4 - dot3 + (dot5 - dot6));
    return freezeVec3(
      vertB[0] + gamma * (vertC[0] - vertB[0]),
      vertB[1] + gamma * (vertC[1] - vertB[1]),
      vertB[2] + gamma * (vertC[2] - vertB[2]),
    );
  }

  const invDenom = 1.0 / (crossVA + crossVB + crossVC);
  const baryV = crossVB * invDenom;
  const baryW = crossVC * invDenom;
  return freezeVec3(
    vertA[0] + edgeABX * baryV + edgeACX * baryW,
    vertA[1] + edgeABY * baryV + edgeACY * baryW,
    vertA[2] + edgeABZ * baryV + edgeACZ * baryW,
  );
}

function rayUpCrossesTriangleWorld(pointP: Vec3, vert0: Vec3, vert1: Vec3, vert2: Vec3): boolean {
  const edge1X = vert1[0] - vert0[0];
  const edge1Y = vert1[1] - vert0[1];
  const edge1Z = vert1[2] - vert0[2];
  const edge2X = vert2[0] - vert0[0];
  const edge2Y = vert2[1] - vert0[1];
  const edge2Z = vert2[2] - vert0[2];
  const det = edge1X * edge2Z - edge1Z * edge2X;
  if (Math.abs(det) <= 1e-12) {
    return false;
  }
  const invDet = 1.0 / det;
  const relX = pointP[0] + 1.37e-7 - vert0[0];
  const relZ = pointP[2] + 2.91e-7 - vert0[2];
  const baryU = (relX * edge2Z - relZ * edge2X) * invDet;
  const baryV = (edge1X * relZ - edge1Z * relX) * invDet;
  if (baryU < 0.0 || baryV < 0.0 || baryU + baryV > 1.0) {
    return false;
  }
  const hitY = vert0[1] + baryU * edge1Y + baryV * edge2Y;
  return hitY > pointP[1];
}

function resolveDependencyCustomMesh(body: WaterBodySnapshot): WaterDependencyMeshView | undefined {
  const targetGuid = (
    body.asset.collision.meshGuid ??
    body.asset.customMeshOverrideGuid ??
    body.asset.collisionMeshGuid
  )?.toLowerCase();
  if (!targetGuid) {
    return undefined;
  }
  for (const dep of body.dependencies) {
    if (dep.status === 'valid' && dep.guid.toLowerCase() === targetGuid) {
      const view = waterDependencyMeshView(dep.payload);
      if (view !== undefined) {
        return view;
      }
    }
  }
  return undefined;
}

interface MeshTriangleSweepState {
  bestPt: Vec3 | undefined;
  bestDistSq: number;
  upwardCrossings: number;
}

function testTriangleAgainstPoint3D(
  state: MeshTriangleSweepState,
  worldPointM: Vec3,
  vert0: Vec3,
  vert1: Vec3,
  vert2: Vec3,
): void {
  if (rayUpCrossesTriangleWorld(worldPointM, vert0, vert1, vert2)) {
    state.upwardCrossings += 1;
  }
  const cand = closestPointOnTriangle3D(worldPointM, vert0, vert1, vert2);
  const diffX = worldPointM[0] - cand[0];
  const diffY = worldPointM[1] - cand[1];
  const diffZ = worldPointM[2] - cand[2];
  const distSq = diffX * diffX + diffY * diffY + diffZ * diffZ;
  if (distSq < state.bestDistSq) {
    state.bestDistSq = distSq;
    state.bestPt = cand;
  }
}

function closestPointOnRawCustomMeshWorld(
  vertices: readonly number[],
  indices: readonly number[],
  worldPointM: Vec3,
  worldMatrixM: readonly number[],
): Vec3 | undefined {
  const state: MeshTriangleSweepState = {
    bestPt: undefined,
    bestDistSq: Number.POSITIVE_INFINITY,
    upwardCrossings: 0,
  };
  const readVertex = (vertIdx: number): Vec3 => {
    const base = vertIdx * 3;
    const worldPt = transformPoint(worldMatrixM, [
      Number(vertices[base + 0] ?? 0.0),
      Number(vertices[base + 1] ?? 0.0),
      Number(vertices[base + 2] ?? 0.0),
    ]);
    return freezeVec3(worldPt[0], worldPt[1], worldPt[2]);
  };
  for (let idx = 0; idx + 2 < indices.length; idx += 3) {
    testTriangleAgainstPoint3D(
      state,
      worldPointM,
      readVertex(requireWaterValue(indices[idx + 0])),
      readVertex(requireWaterValue(indices[idx + 1])),
      readVertex(requireWaterValue(indices[idx + 2])),
    );
  }
  return state.upwardCrossings % 2 === 1 ? worldPointM : state.bestPt;
}

function closestPointOnDepCustomMeshWorld(
  depMesh: WaterDependencyMeshView,
  worldPointM: Vec3,
  worldMatrixM: readonly number[],
): Vec3 | undefined {
  const state: MeshTriangleSweepState = {
    bestPt: undefined,
    bestDistSq: Number.POSITIVE_INFINITY,
    upwardCrossings: 0,
  };
  const pos = depMesh.position;
  const readVertex = (vertIdx: number): Vec3 => {
    const base = pos.offset + vertIdx * pos.stride;
    const worldPt = transformPoint(worldMatrixM, [
      Number(pos.data[base + 0] ?? 0.0),
      Number(pos.data[base + 1] ?? 0.0),
      Number(pos.data[base + 2] ?? 0.0),
    ]);
    return freezeVec3(worldPt[0], worldPt[1], worldPt[2]);
  };
  for (const sub of depMesh.submeshes) {
    if (sub.topology !== 'triangle-list') {
      continue;
    }
    const end = sub.indexOffset + sub.indexCount;
    for (let idx = sub.indexOffset; idx + 2 < end; idx += 3) {
      testTriangleAgainstPoint3D(
        state,
        worldPointM,
        readVertex(requireWaterValue(depMesh.indices[idx + 0])),
        readVertex(requireWaterValue(depMesh.indices[idx + 1])),
        readVertex(requireWaterValue(depMesh.indices[idx + 2])),
      );
    }
  }
  return state.upwardCrossings % 2 === 1 ? worldPointM : state.bestPt;
}

function closestPointOnCustomCollisionWorld(
  body: WaterBodySnapshot,
  compiledSpline: CompiledWaterSpline | undefined,
  worldPointM: Vec3,
  worldMatrixM: readonly number[],
): Vec3 | undefined {
  const rawMesh = body.asset.geometrySnapshot?.collisionDescriptor?.customMesh;
  if (rawMesh !== undefined && rawMesh.indices.length >= 3) {
    return closestPointOnRawCustomMeshWorld(
      rawMesh.vertices,
      rawMesh.indices,
      worldPointM,
      worldMatrixM,
    );
  }
  const depMesh = resolveDependencyCustomMesh(body);
  if (depMesh !== undefined) {
    return closestPointOnDepCustomMeshWorld(depMesh, worldPointM, worldMatrixM);
  }
  return closestPointOnLakeCollisionWorld(body, compiledSpline, worldPointM, worldMatrixM);
}

function closestPointOnBodyCollisionVolume3D(
  body: WaterBodySnapshot,
  worldPointM: Vec3,
): Vec3 | undefined {
  if (!body.asset.collision.enabled || body.asset.collision.type === 'none') {
    return undefined;
  }
  const worldMatrixM =
    body.worldMatrixM.length === 16 ? body.worldMatrixM : IDENTITY_WORLD_MATRIX_M;
  const compiledSpline = getCompiledViewSpline(body.asset);

  if (body.asset.type === 'ocean') {
    return closestPointOnOceanCollisionWorld(body, compiledSpline, worldPointM, worldMatrixM);
  }
  if (body.asset.type === 'lake') {
    return closestPointOnLakeCollisionWorld(body, compiledSpline, worldPointM, worldMatrixM);
  }
  if (body.asset.type === 'river') {
    return closestPointOnRiverCollisionWorld(body, compiledSpline, worldPointM, worldMatrixM);
  }
  return closestPointOnCustomCollisionWorld(body, compiledSpline, worldPointM, worldMatrixM);
}

/**
 * 1:1 3D sphere sweep `SweepMultiByChannel(ViewLocation, ViewLocation + (0, +sweepUpM, 0), MakeSphere(radiusM))`
 * (`WaterSubsystem.cpp:850, 912`).
 */
function sweepBodyCollisionSphere3D(
  body: WaterBodySnapshot,
  viewPositionM: Vec3,
  sweepUpM: number,
  radiusM: number,
): CollisionSweepHit | undefined {
  const closestAtStart = closestPointOnBodyCollisionVolume3D(body, viewPositionM);
  if (closestAtStart === undefined) {
    return undefined;
  }

  let bestImpactM = closestAtStart;
  let bestDistM = vec3Dist(viewPositionM, closestAtStart);

  if (sweepUpM > 0.0 && bestDistM > 0.0) {
    for (const fraction of [0.5, 1.0]) {
      const samplePosM: Vec3 = [
        viewPositionM[0],
        viewPositionM[1] + sweepUpM * fraction,
        viewPositionM[2],
      ];
      const cand = closestPointOnBodyCollisionVolume3D(body, samplePosM);
      if (cand !== undefined) {
        const candDistM = vec3Dist(samplePosM, cand);
        if (candDistM < bestDistM) {
          bestDistM = candDistM;
          bestImpactM = cand;
        }
      }
    }
  }

  if (bestDistM > radiusM) {
    return undefined;
  }

  return {
    body,
    hasWaves: bodyHasActiveWaves(body),
    impactPointM: bestImpactM,
    distanceM: bestDistM,
  };
}

/**
 * 1:1 `Hits.Sort` priority ordering (`WaterSubsystem.cpp:860-876`):
 * - Prefer bodies with active waves over waveless bodies;
 * - When `hasWaves` matches, higher `overlapPriority` wins (`APriority > BPriority`);
 * - Deterministic `guid` tie-breaker.
 */
function compareCollisionSweepHits(left: CollisionSweepHit, right: CollisionSweepHit): number {
  if (left.hasWaves === right.hasWaves) {
    const priorityDiff = right.body.asset.overlapPriority - left.body.asset.overlapPriority;
    return priorityDiff !== 0 ? priorityDiff : left.body.guid.localeCompare(right.body.guid);
  }
  return left.hasWaves ? -1 : 1;
}

function estimateBodyVolumeSizeM3(body: WaterBodySnapshot): number {
  const worldMatrixM =
    body.worldMatrixM.length === 16 ? body.worldMatrixM : IDENTITY_WORLD_MATRIX_M;
  const scaleX = Math.hypot(
    requireWaterValue(worldMatrixM[0]),
    requireWaterValue(worldMatrixM[1]),
    requireWaterValue(worldMatrixM[2]),
  );
  const scaleY = Math.hypot(
    requireWaterValue(worldMatrixM[4]),
    requireWaterValue(worldMatrixM[5]),
    requireWaterValue(worldMatrixM[6]),
  );
  const scaleZ = Math.hypot(
    requireWaterValue(worldMatrixM[8]),
    requireWaterValue(worldMatrixM[9]),
    requireWaterValue(worldMatrixM[10]),
  );
  const scaleVol =
    (scaleX > 0 ? scaleX : 1) * (scaleY > 0 ? scaleY : 1) * (scaleZ > 0 ? scaleZ : 1);

  const qv = body.asset.geometrySnapshot?.queryVolume;
  const qf = body.asset.geometrySnapshot?.queryFootprint;
  if (qv === undefined || qf === undefined || qf.outer.length < 3) {
    return 0.0;
  }
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (const pt of qf.outer) {
    minX = Math.min(minX, pt[0]);
    maxX = Math.max(maxX, pt[0]);
    minZ = Math.min(minZ, pt[1]);
    maxZ = Math.max(maxZ, pt[1]);
  }
  const spanY = Math.max(0.0, qv.maximumYM - qv.minimumYM);
  return Math.max(0.0, (maxX - minX) * spanY * (maxZ - minZ) * scaleVol);
}

/**
 * 1:1 `WaterBody::GetPostProcessProperties` (`WaterBodyComponent.cpp:499-513`)
 * + optional temporal weight smoothing.
 */
function buildPostProcessSelection(
  body: WaterBodySnapshot,
  view: WaterViewInput,
): WaterPostProcessSelection {
  const settings = body.asset.underwaterSettings;
  const enabled = settings?.enabled ?? WATER_UNDERWATER_POST_PROCESS_DEFAULTS.enabled;
  const priority = settings?.priority ?? WATER_UNDERWATER_POST_PROCESS_DEFAULTS.priority;
  const blendRadiusM = Math.max(
    0.0,
    settings?.blendRadiusM ?? WATER_UNDERWATER_POST_PROCESS_DEFAULTS.blendRadiusM,
  );
  const rawBlendWeight = clampScalar(
    settings?.blendWeight ?? WATER_UNDERWATER_POST_PROCESS_DEFAULTS.blendWeight,
    0.0,
    1.0,
  );

  let blendWeight = enabled ? rawBlendWeight : 0.0;
  const canSmooth =
    view.previousBlendWeight !== undefined &&
    Number.isFinite(view.previousBlendWeight) &&
    view.blendSmoothingAlpha !== undefined &&
    Number.isFinite(view.blendSmoothingAlpha);
  if (canSmooth) {
    const alpha = clampScalar(requireWaterValue(view.blendSmoothingAlpha), 0.0, 1.0);
    const prev = clampScalar(requireWaterValue(view.previousBlendWeight), 0.0, 1.0);
    blendWeight = clampScalar(prev + (blendWeight - prev) * alpha, 0.0, 1.0);
  }

  return Object.freeze({
    enabled,
    materialGuid: body.asset.underwaterPostProcessMaterialGuid ?? '',
    priority,
    blendRadiusM,
    blendWeight,
    rawBlendWeight,
    volumeSizeM3: estimateBodyVolumeSizeM3(body),
  });
}

/**
 * 1:1 `GetWaterBodyDepthUnderwater` (`WaterSubsystem.cpp:782-799`):
 *   `ZFudgeFactor = Max(WaveInfo.MaxHeight, WaveInfo.AttenuationFactor * 0.10 m)`
 *   `BoxToCheckAgainst = BuildAABB(WorldLocation, (0.10 m, ZFudgeFactor, 0.10 m))`
 *   If `ImmersionDepth >= 0` or `BoxToCheckAgainst.IsInsideOrOn(WaterSurfaceLocation)`,
 *   returns `{ active: true, depthUnderwaterM: ImmersionDepth }` (preserving negative `[-0.10 m, 0)` values!).
 */
function evaluateWaterBodyDepthUnderwater(
  query: WaterBodyPostProcessQuery,
  viewLocationM: Vec3,
): Readonly<{ underwaterForPostProcess: boolean; localDepthUnderwaterM: number }> {
  const yFudgeFactorM = Math.max(
    query.maxWaveHeightM,
    query.waveAttenuationFactor * WATER_UNDERWATER_FUDGE_BASE_HEIGHT_M,
  );
  const surfaceM = query.surfaceLocationM;
  const insideOrOnFudgeBox =
    Math.abs(surfaceM[0] - viewLocationM[0]) <= WATER_UNDERWATER_FUDGE_HALF_EXTENT_XZ_M &&
    Math.abs(surfaceM[1] - viewLocationM[1]) <= yFudgeFactorM &&
    Math.abs(surfaceM[2] - viewLocationM[2]) <= WATER_UNDERWATER_FUDGE_HALF_EXTENT_XZ_M;

  if (query.immersionDepthM >= 0.0 || insideOrOnFudgeBox) {
    return {
      underwaterForPostProcess: true,
      localDepthUnderwaterM: query.immersionDepthM,
    };
  }
  return {
    underwaterForPostProcess: false,
    localDepthUnderwaterM: 0.0,
  };
}

function makeDryViewState(
  view: WaterViewInput,
  sceneGeneration: number,
  isPrimaryDisplayView: boolean,
): WaterViewState {
  return Object.freeze({
    viewId: view.viewId,
    isPrimaryDisplayView,
    positionM: freezeVec3(view.positionM[0], view.positionM[1], view.positionM[2]),
    traceGeneration: view.traceGeneration,
    sceneGeneration,
    intersection: 'above-water',
    depthUnderwaterM: WATER_UNDERWATER_DRY_SENTINEL_DEPTH_M,
    immersionM: WATER_UNDERWATER_DRY_SENTINEL_DEPTH_M,
    visualPpActive: false,
    audioUnderwater: false,
    overlappedBodies: Object.freeze([]),
  });
}

function resolvePositiveDistanceOption(
  value: number | undefined,
  defaultDistanceM: number,
): number {
  return value !== undefined && Number.isFinite(value) && value > 0.0 ? value : defaultDistanceM;
}

function resolveNonNegativeDistanceOption(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value >= 0.0 ? value : 0.0;
}

function collectRefinedWaterCollisionHits(
  bodies: readonly WaterBodySnapshot[],
  viewPositionM: Vec3,
  traceDistanceM: number,
  preciseTraceDistanceM: number,
): readonly CollisionSweepHit[] {
  const primaryHits: CollisionSweepHit[] = [];
  for (const body of bodies) {
    const hit = sweepBodyCollisionSphere3D(body, viewPositionM, traceDistanceM, traceDistanceM);
    if (hit !== undefined) {
      primaryHits.push(hit);
    }
  }
  if (primaryHits.length === 0) {
    return primaryHits;
  }
  if (primaryHits.length > 1) {
    primaryHits.sort(compareCollisionSweepHits);
  }

  const viewYM = viewPositionM[1];
  const underImpact = primaryHits.some(
    (hit) => hit.impactPointM[1] + WATER_UNDERWATER_IMPACT_VIEW_TOLERANCE_M > viewYM,
  );
  if (!underImpact) {
    return primaryHits;
  }

  const preciseHits: CollisionSweepHit[] = [];
  for (const hit of primaryHits) {
    const precise = sweepBodyCollisionSphere3D(hit.body, viewPositionM, 0.0, preciseTraceDistanceM);
    if (precise !== undefined) {
      preciseHits.push(precise);
    }
  }
  return preciseHits;
}

function isBodyEligibleForUnderwaterPostProcess(
  body: WaterBodySnapshot,
  isBodyRendered: ((body: WaterBodySnapshot) => boolean) | undefined,
): boolean {
  const shouldRender =
    isBodyRendered !== undefined
      ? isBodyRendered(body)
      : body.asset.renderOptions?.visible !== false;
  const ppGuid = body.asset.underwaterPostProcessMaterialGuid;
  return shouldRender && typeof ppGuid === 'string' && ppGuid.length > 0;
}

function collectMonotonicPostProcessQueries(
  refinedHits: readonly CollisionSweepHit[],
  input: WaterViewSelectionInput,
): readonly WaterBodyPostProcessQuery[] {
  const queryFlags =
    WaterQueryFlags.ComputeImmersionDepth |
    WaterQueryFlags.ComputeLocation |
    WaterQueryFlags.IncludeWaves;
  const viewYM = input.view.positionM[1];
  const queriesToProcess: WaterBodyPostProcessQuery[] = [];
  let maxWaterLevelYM = Number.NEGATIVE_INFINITY;

  for (const hit of refinedHits) {
    const { body } = hit;
    if (!isBodyEligibleForUnderwaterPostProcess(body, input.isBodyRendered)) {
      continue;
    }
    const queryInput: WaterQueryInput = {
      positionM: input.view.positionM,
      flags: queryFlags,
      timeSeconds: input.view.timeSeconds,
    };
    const queryRes =
      input.queryBody !== undefined
        ? input.queryBody(body.guid, queryInput)
        : queryWaterBodySnapshot(body, queryInput);
    if (!queryRes.ok || queryRes.value.excluded) {
      continue;
    }

    const qVal = queryRes.value;
    const planeLocM = qVal.locationM ?? input.view.positionM;
    const surfaceLocM = qVal.surfaceM ?? planeLocM;
    const immersionDepthM = qVal.immersionM ?? surfaceLocM[1] - viewYM;
    const maxWaveHeightM = qVal.waveInfo?.maxHeightM ?? 0.0;
    const waveAttenuationFactor = qVal.waveInfo?.attenuation ?? 1.0;

    const waterSurfaceMaxYM = planeLocM[1] + maxWaveHeightM;
    if (waterSurfaceMaxYM > maxWaterLevelYM) {
      maxWaterLevelYM = waterSurfaceMaxYM;
      queriesToProcess.push({
        body,
        queryResult: qVal,
        planeLocationM: planeLocM,
        surfaceLocationM: surfaceLocM,
        immersionDepthM,
        maxWaveHeightM,
        waveAttenuationFactor,
      });
    }
  }
  return queriesToProcess;
}

function evaluateQueriesForPostProcessSelection(
  queriesToProcess: readonly WaterBodyPostProcessQuery[],
  view: WaterViewInput,
  nearPlaneCornerDistanceM: number,
): Readonly<{
  intersection: WaterIntersection;
  cachedDepthUnderwaterM: number;
  selectedBodyGuid: string | undefined;
  selectedPostProcess: WaterPostProcessSelection | undefined;
}> {
  const viewYM = view.positionM[1];
  let anyDefinitelyUnderwater = false;
  let anyPossiblyUnderwater = false;
  let cachedDepthUnderwaterM = WATER_UNDERWATER_DRY_SENTINEL_DEPTH_M;
  let selectedBodyGuid: string | undefined;
  let selectedPostProcess: WaterPostProcessSelection | undefined;

  for (const queryEntry of queriesToProcess) {
    const immersionWithoutWavesM = queryEntry.planeLocationM[1] - viewYM;
    if (immersionWithoutWavesM - nearPlaneCornerDistanceM > queryEntry.maxWaveHeightM) {
      anyDefinitelyUnderwater = true;
    }
    if (Math.abs(immersionWithoutWavesM) - nearPlaneCornerDistanceM <= queryEntry.maxWaveHeightM) {
      anyPossiblyUnderwater = true;
    }

    const depthCheck = evaluateWaterBodyDepthUnderwater(queryEntry, view.positionM);
    if (depthCheck.underwaterForPostProcess) {
      cachedDepthUnderwaterM = Math.max(depthCheck.localDepthUnderwaterM, cachedDepthUnderwaterM);
      selectedBodyGuid = queryEntry.body.guid;
      selectedPostProcess = buildPostProcessSelection(queryEntry.body, view);
      break;
    }
  }

  const intersection: WaterIntersection = anyPossiblyUnderwater
    ? 'possibly-intersecting'
    : anyDefinitelyUnderwater
      ? 'underwater'
      : 'above-water';

  return {
    intersection,
    cachedDepthUnderwaterM,
    selectedBodyGuid,
    selectedPostProcess,
  };
}

/**
 * Implementation of `WaterSystem::ComputeUnderwaterPostProcess` (`WaterSubsystem.cpp:801-1012`).
 */
export function selectWaterView(
  input: WaterViewSelectionInput,
): Result<WaterViewState, WaterViewError> {
  const { view, sceneGeneration, bodies } = input;
  const finiteInputs =
    Number.isFinite(view.positionM[0] + view.positionM[1] + view.positionM[2]) &&
    Number.isFinite(view.timeSeconds + view.traceGeneration + sceneGeneration);
  if (!finiteInputs) {
    return err({
      code: 'invalid-view',
      expected: 'finite camera positionM, timeSeconds, traceGeneration, and sceneGeneration',
      hint: 'Pass finite SI meter view coordinates and frame generation counters',
    });
  }

  const isPrimaryDisplayView = shouldWaterViewUpdatePrimaryState(view);
  const earlyOut =
    !isPrimaryDisplayView ||
    view.postProcessEnabled === false ||
    view.underwaterPostProcessEnabled === false ||
    view.pathTracingEnabled === true ||
    bodies.length === 0;
  if (earlyOut) {
    return ok(makeDryViewState(view, sceneGeneration, isPrimaryDisplayView));
  }

  const nearPlaneCornerDistanceM = resolveNonNegativeDistanceOption(view.nearPlaneCornerDistanceM);
  const traceDistanceM = resolvePositiveDistanceOption(
    input.collisionTraceDistanceM,
    WATER_UNDERWATER_COLLISION_TRACE_DISTANCE_M,
  );
  const preciseTraceDistanceM = resolvePositiveDistanceOption(
    input.preciseTraceDistanceM,
    WATER_UNDERWATER_PRECISE_TRACE_DISTANCE_M,
  );

  const refinedHits = collectRefinedWaterCollisionHits(
    bodies,
    view.positionM,
    traceDistanceM,
    preciseTraceDistanceM,
  );
  if (refinedHits.length === 0) {
    return ok(makeDryViewState(view, sceneGeneration, true));
  }

  const overlappedBodies = Object.freeze(refinedHits.map((hit) => hit.body.guid));
  const queriesToProcess = collectMonotonicPostProcessQueries(refinedHits, input);
  const evaluated = evaluateQueriesForPostProcessSelection(
    queriesToProcess,
    view,
    nearPlaneCornerDistanceM,
  );

  const visualPpActive = Boolean(
    evaluated.selectedBodyGuid !== undefined &&
      evaluated.selectedPostProcess?.enabled &&
      evaluated.selectedPostProcess.blendWeight > 0.0,
  );
  const audioUnderwater = evaluated.cachedDepthUnderwaterM > 0.0;

  return ok(
    Object.freeze({
      viewId: view.viewId,
      isPrimaryDisplayView: true,
      positionM: freezeVec3(view.positionM[0], view.positionM[1], view.positionM[2]),
      traceGeneration: view.traceGeneration,
      sceneGeneration,
      intersection: evaluated.intersection,
      ...(evaluated.selectedBodyGuid !== undefined
        ? { selectedBody: evaluated.selectedBodyGuid }
        : {}),
      depthUnderwaterM: evaluated.cachedDepthUnderwaterM,
      immersionM: evaluated.cachedDepthUnderwaterM,
      visualPpActive,
      audioUnderwater,
      ...(evaluated.selectedPostProcess !== undefined
        ? { postProcess: evaluated.selectedPostProcess }
        : {}),
      overlappedBodies,
    }),
  );
}

/**
 * Multi-view `WaterSystem` underwater state tracker (`WaterSubsystem.cpp:184, 264-273, 801-1012`):
 * - Isolates primary display view states from offscreen reflection / shadow / scene-capture passes so
 *   offscreen views NEVER overwrite or clear primary viewport underwater post-process or audio state;
 * - Smooths post-process blend weights per primary view when `blendSmoothingAlpha` is configured;
 * - Fires `OnCameraUnderwaterStateChanged(bIsUnderWater, DepthUnderwater)` transitions strictly on
 *   `CachedDepthUnderwater > 0` crossings during `tickAudioState()`.
 */
export class WaterViewStateManager {
  private readonly primaryViews = new Map<string, WaterViewState>();
  private cachedDepthUnderwaterM = WATER_UNDERWATER_DRY_SENTINEL_DEPTH_M;
  private underwaterForAudio = false;
  private readonly listeners = new Set<CameraUnderwaterStateChangedListener>();

  get cameraUnderwaterDepthM(): number {
    return this.cachedDepthUnderwaterM;
  }

  get isUnderwaterForAudio(): boolean {
    return this.underwaterForAudio;
  }

  getPrimaryViewState(viewId: string): WaterViewState | undefined {
    return this.primaryViews.get(viewId);
  }

  primaryViewStates(): readonly WaterViewState[] {
    return Object.freeze(Array.from(this.primaryViews.values()));
  }

  onCameraUnderwaterStateChanged(listener: CameraUnderwaterStateChangedListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Evaluates `selectWaterView` for `input`. Offscreen views return a read-only dry result without
   * mutating `primaryViews`, `cachedDepthUnderwaterM`, or `underwaterForAudio`.
   */
  updateView(input: WaterViewSelectionInput): Result<WaterViewState, WaterViewError> {
    if (!shouldWaterViewUpdatePrimaryState(input.view)) {
      return selectWaterView(input);
    }

    const previous = this.primaryViews.get(input.view.viewId);
    const prevBlendWeight =
      input.view.previousBlendWeight ??
      (previous?.visualPpActive ? previous.postProcess?.blendWeight : 0.0);
    const enrichedInput: WaterViewSelectionInput =
      prevBlendWeight !== undefined && input.view.previousBlendWeight === undefined
        ? {
            ...input,
            view: {
              ...input.view,
              previousBlendWeight: prevBlendWeight,
            },
          }
        : input;

    const evaluated = selectWaterView(enrichedInput);
    if (!evaluated.ok) {
      return evaluated;
    }

    const state = evaluated.value;
    this.primaryViews.set(state.viewId, state);
    this.cachedDepthUnderwaterM = state.depthUnderwaterM;
    return evaluated;
  }

  /**
   * 1:1 `WaterSystem::Tick` underwater audio transition broadcast (`WaterSubsystem.cpp:264-273`).
   */
  tickAudioState(): boolean {
    if (!this.underwaterForAudio && this.cachedDepthUnderwaterM > 0.0) {
      this.underwaterForAudio = true;
      for (const listener of this.listeners) {
        listener(true, this.cachedDepthUnderwaterM);
      }
      return true;
    }
    if (this.underwaterForAudio && this.cachedDepthUnderwaterM <= 0.0) {
      this.underwaterForAudio = false;
      for (const listener of this.listeners) {
        listener(false, this.cachedDepthUnderwaterM);
      }
      return true;
    }
    return false;
  }

  removeView(viewId: string): boolean {
    const deleted = this.primaryViews.delete(viewId);
    if (this.primaryViews.size === 0) {
      this.cachedDepthUnderwaterM = WATER_UNDERWATER_DRY_SENTINEL_DEPTH_M;
    }
    return deleted;
  }

  clear(): void {
    this.primaryViews.clear();
    this.cachedDepthUnderwaterM = WATER_UNDERWATER_DRY_SENTINEL_DEPTH_M;
    this.underwaterForAudio = false;
  }
}
