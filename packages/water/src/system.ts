// SI-metric (m, m/s) & ForgeaX RH Y-up implementation of Water runtime core:
// - Engine/Plugins/Experimental/Water/Source/Runtime/Public/WaterSubsystem.h (lines 80-293)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterSubsystem.cpp (lines 52-115, 179-274, 417-456, 510-767)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Public/WaterBodyManager.h (lines 17-82)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyManager.cpp (lines 8-135)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Public/WaterZoneActor.h (lines 22-227)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterZoneActor.cpp (lines 94-451)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyComponent.cpp (lines 150-256, 352-560, 1998-2095)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyOceanComponent.cpp (lines 66-90, 512-521)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Public/WaterBodyExclusionVolume.h (lines 13-79)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyExclusionVolume.cpp (lines 33-141)

import { err, type MeshAsset, ok, type Result, type TerrainAsset } from '@forgeax/engine-types';
import {
  buildWaterBodyGeometry,
  clampOceanHeightOffsetM,
  WATER_OCEAN_DEFAULT_EXTENT_M,
  type WaterBodyBounds3D,
  type WaterBodyGeometry,
} from './body-geometry.js';
import { WaterContent } from './content.js';
import {
  snapshotWaterBakedQueryGrid,
  type Vec2,
  type Vec3,
  WATER_MISSING_MATERIAL_ABI,
  type WaterBakedQueryGrid,
  type WaterBakedQueryPublication,
  type WaterBodyAsset,
  type WaterBodySnapshot,
  type WaterDependencySnapshot,
  type WaterError,
  type WaterExclusionVolumeSnapshot,
  type WaterMaterialSlotName,
  type WaterMaterialSlotStatus,
  type WaterQueryInput,
  type WaterQueryResult,
  type WaterTerrainQuerySample,
  type WaterWaveSetAsset,
  type WaterZoneAsset,
  type WaterZoneBinding,
  type WaterZoneGroundQuerySnapshot,
  type WaterZoneGroundSnapshot,
  type WaterZoneTerrainProviderInput,
} from './contracts.js';
import {
  freezeVec3,
  IDENTITY_MATRIX_M as IDENTITY_WORLD_MATRIX_M,
  projectWorldBox8Corners,
} from './internal-math.js';
import { inverseTransformPoint, transformPoint } from './mesh-transforms.js';
import {
  buildWaterPhysicsCandidateInput,
  type WaterPhysicsCandidateResult,
} from './physics-candidate.js';
import {
  queryWaterBodySnapshot,
  type WaterBodyQueryExecutionOptions,
  type WaterExclusionModeInput,
  type WaterQueryBodySnapshot,
} from './query.js';
import {
  type CameraUnderwaterStateChangedListener,
  type WaterViewError,
  type WaterViewInput,
  type WaterViewState,
  WaterViewStateManager,
} from './view-state.js';
import {
  buildWaterQuadTreeForWindow,
  traverseWaterQuadTreeForView,
  WATER_DEFAULT_LOD_SCALE,
  WATER_DEFAULT_TESSELLATION_FACTOR,
  WATER_UNBOUNDED_FRUSTUM,
  type WaterFrustum,
  type WaterQuadTree,
  type WaterQuadTreeBuilderBody,
  type WaterViewTraversalResult,
} from './water-mesh.js';
import {
  type CookedGerstnerWaveSet,
  cookGerstnerWaveSet,
  isWaterBodyWaveSupported,
  waterBodyMaxWaveHeightM,
} from './waves.js';
import {
  createWaterZoneViewWindow,
  extractWaterZoneScaleAndAxes,
  type WaterZoneBoundsXZ,
  type WaterZoneViewWindow,
} from './zone-view-window.js';

/**
 * Implementation of `EWaterZoneRebuildFlags` (`WaterZoneActor.h:22-29`).
 */
export const WaterZoneRebuildFlags = Object.freeze({
  None: 0,
  UpdateWaterInfoTexture: 1 << 0,
  UpdateWaterMesh: 1 << 1,
  All: (1 << 0) | (1 << 1),
} as const);

export type WaterZoneRebuildFlagsValue = number;

export interface WaterZoneSnapshot {
  readonly guid: string;
  readonly entity?: number | undefined;
  readonly waterZoneIndex?: number | undefined;
  readonly generation: number;
  readonly meshGeneration?: number | undefined;
  readonly waterInfoGeneration?: number | undefined;
  readonly worldMatrixM: readonly number[];
  readonly boundsXZ?: WaterZoneBoundsXZ | undefined;
  readonly asset: WaterZoneAsset;
  readonly rebuildFlags?: WaterZoneRebuildFlagsValue | undefined;
  readonly needsWaterInfoRebuild?: boolean | undefined;
  readonly needsWaterMeshRebuild?: boolean | undefined;
}

export type WaterZoneResolver = (zoneGuid: string) => WaterZoneSnapshot | undefined;
export type WaterZoneEnumerator = () => readonly WaterZoneSnapshot[];

export type WaterDependencyResolver = (
  guid: string,
  expectedKind: string,
  field?: string,
) => WaterDependencySnapshot;

export type WaterMaterialResolution = WaterMaterialSlotStatus;
export type WaterMaterialReferenceResolver = (
  slot: WaterMaterialSlotName,
  guid: string,
) => WaterMaterialResolution;

export type WaterTerrainQueryResolver = (
  zoneGuid: string,
  worldXZ: Vec2,
) => WaterTerrainQuerySample | undefined;

export interface WaterZoneMeshPublication {
  readonly zoneGuid: string;
  readonly viewId: string;
  readonly zoneGeneration: number;
  readonly meshGeneration: number;
  readonly window: WaterZoneViewWindow;
  readonly quadTree: WaterQuadTree;
  readonly traversal: WaterViewTraversalResult;
}

export interface WaterExclusionVolumeRecord extends WaterExclusionVolumeSnapshot {
  readonly mode: WaterExclusionModeInput;
  readonly waterBodies: readonly (number | string)[];
}

export interface WaterZoneMountInput {
  readonly guid: string;
  readonly asset: WaterZoneAsset;
  readonly worldMatrixM?: readonly number[] | undefined;
  readonly entity?: number | undefined;
  readonly sourceVersion?: number | undefined;
}

export interface WaterBodyMountInput {
  readonly guid: string;
  readonly sourceAssetGuid?: string | undefined;
  readonly instanceEntity?: number | undefined;
  readonly worldMatrixM?: readonly number[] | undefined;
  readonly sourceVersion?: string | number | undefined;
  readonly sourcePublication?: WaterBodySnapshot['sourcePublication'] | undefined;
  readonly asset: WaterBodyAsset;
  readonly dependencies?: readonly WaterDependencySnapshot[] | undefined;
}

export interface WaterSystemOptions {
  readonly isGameWorld?: boolean | undefined;
  readonly dependencyResolver?: WaterDependencyResolver | undefined;
  readonly materialReferenceResolver?: WaterMaterialReferenceResolver | undefined;
  readonly terrainQueryResolver?: WaterTerrainQueryResolver | undefined;
  readonly maxTrackedPrimaryViews?: number | undefined;
}

export interface WaterZoneMeshQueryOptions {
  readonly frustum?: WaterFrustum | undefined;
  readonly lodMorphingEnabled?: boolean | undefined;
}

export interface WaterUpdateViewStateOptions {
  readonly isBodyRendered?: ((body: WaterBodySnapshot) => boolean) | undefined;
  readonly collisionTraceDistanceM?: number | undefined;
  readonly preciseTraceDistanceM?: number | undefined;
}

const DEFAULT_MAX_PRIMARY_VIEWS = 16;
const DEFAULT_CHANNEL_DEPTH_FLOOR_M = 5.12;
const OCEAN_COLLISION_DEFAULT_HALF_HEIGHT_M = 100.0;

/**
 * 1:1 `TSparseArray::EmplaceAtLowestFreeIndex` (`WaterBodyManager.cpp:26-27, 41-42`).
 * Allocates stable 0-based indices for registered WaterBodies and WaterZones across their lifetime.
 */
class PersistentSparseSlotTable {
  private readonly indexByKey = new Map<string, number>();
  private readonly keyByIndex: (string | undefined)[] = [];
  private readonly freeIndices: number[] = [];

  acquire(key: string): number {
    const existing = this.indexByKey.get(key);
    if (existing !== undefined) {
      return existing;
    }
    let allocated: number;
    if (this.freeIndices.length > 0) {
      this.freeIndices.sort((left, right) => left - right);
      allocated = this.freeIndices.shift() ?? this.keyByIndex.length;
    } else {
      allocated = this.keyByIndex.length;
    }
    this.keyByIndex[allocated] = key;
    this.indexByKey.set(key, allocated);
    return allocated;
  }

  release(key: string): number | undefined {
    const index = this.indexByKey.get(key);
    if (index === undefined) {
      return undefined;
    }
    this.indexByKey.delete(key);
    this.keyByIndex[index] = undefined;
    this.freeIndices.push(index);
    return index;
  }

  indexOf(key: string): number | undefined {
    return this.indexByKey.get(key);
  }

  get size(): number {
    return this.indexByKey.size;
  }

  orderedKeys(): readonly string[] {
    const out: string[] = [];
    for (let idx = 0; idx < this.keyByIndex.length; idx += 1) {
      const key = this.keyByIndex[idx];
      if (key !== undefined) {
        out.push(key);
      }
    }
    return out;
  }

  clear(): void {
    this.indexByKey.clear();
    this.keyByIndex.length = 0;
    this.freeIndices.length = 0;
  }
}

interface InternalZoneRecord {
  readonly guid: string;
  readonly waterZoneIndex: number;
  entity: number | undefined;
  sourceVersion: number;
  generation: number;
  meshGeneration: number;
  waterInfoGeneration: number;
  worldMatrixM: readonly number[];
  boundsXZ: WaterZoneBoundsXZ;
  asset: WaterZoneAsset;
  rebuildFlags: WaterZoneRebuildFlagsValue;
  needsWaterInfoRebuild: boolean;
  needsWaterMeshRebuild: boolean;
  readonly ownedBodyGuids: Set<string>;
  snapshot: WaterZoneSnapshot;
}

interface InternalGroundState {
  zoneGeneration: number;
  generation: number;
  providers: readonly WaterZoneTerrainProviderInput[];
  signature: string;
  dirty: boolean;
}

interface InternalBodyRecord {
  readonly guid: string;
  readonly waterBodyIndex: number;
  sourceAssetGuid: string;
  instanceEntity: number | undefined;
  worldMatrixM: readonly number[];
  sourceVersion: string;
  sourcePublication: WaterBodySnapshot['sourcePublication'] | undefined;
  authoredAsset: WaterBodyAsset;
  effectiveAsset: WaterBodyAsset;
  dependencies: readonly WaterDependencySnapshot[];
  waveSet: CookedGerstnerWaveSet | undefined;
  waveSetAsset: WaterWaveSetAsset | undefined;
  customOverrideMesh: MeshAsset | undefined;
  geometry: WaterBodyGeometry | undefined;
  worldBounds3D: WaterBodyBounds3D;
  exclusionVolumes: readonly WaterExclusionVolumeSnapshot[];
  exclusionSignature: string;
  binding: WaterZoneBinding;
  sceneGeneration: number;
  collisionGeneration: number;
  maxWaveHeightM: number;
  dirty: boolean;
  snapshot: WaterBodySnapshot;
}

interface CachedPhysicsCandidateEntry {
  readonly collisionGeneration: number;
  readonly result: Result<WaterPhysicsCandidateResult | undefined, WaterError>;
}

interface CachedZoneQuadTreeEntry {
  readonly signature: string;
  readonly quadTree: WaterQuadTree;
}

interface OrientedBox3D {
  readonly worldAabb: WaterBodyBounds3D;
  readonly centerWorldM: Vec3;
  readonly halfExtentsLocalM: Vec3;
  readonly worldMatrixM: readonly number[];
}

function freezeMatrix16(matrix: readonly number[] | undefined): readonly number[] {
  if (!matrix || matrix.length < 16) {
    return IDENTITY_WORLD_MATRIX_M;
  }
  let allFinite = true;
  const copy = new Array<number>(16);
  for (let idx = 0; idx < 16; idx += 1) {
    const val = Number(matrix[idx]);
    if (!Number.isFinite(val)) {
      allFinite = false;
      break;
    }
    copy[idx] = Object.is(val, -0) ? 0 : val;
  }
  return allFinite ? Object.freeze(copy) : IDENTITY_WORLD_MATRIX_M;
}

function matricesEqual16(left: readonly number[], right: readonly number[]): boolean {
  if (left === right) return true;
  if (left.length !== 16 || right.length !== 16) return false;
  for (let idx = 0; idx < 16; idx += 1) {
    if (left[idx] !== right[idx]) return false;
  }
  return true;
}

function computeZoneBoundsXZ(
  asset: WaterZoneAsset,
  worldMatrixM: readonly number[],
): WaterZoneBoundsXZ {
  const axes = extractWaterZoneScaleAndAxes(worldMatrixM);
  const halfX = Math.max(0, asset.extentM.spanXM * axes.scaleX * 0.5);
  const halfZ = Math.max(0, asset.extentM.spanZM * axes.scaleZ * 0.5);
  return Object.freeze({
    minM: Object.freeze<Vec2>([axes.originXZ[0] - halfX, axes.originXZ[1] - halfZ]),
    maxM: Object.freeze<Vec2>([axes.originXZ[0] + halfX, axes.originXZ[1] + halfZ]),
  });
}

/**
 * 1:1 `TBox2<T>::Intersect` (`Box2D.h:313-331`): inclusive edge overlap in world XZ meters.
 */
export function doWaterBoundsIntersectXZ(
  left: WaterZoneBoundsXZ,
  right: WaterZoneBoundsXZ,
): boolean {
  if (left.minM[0] > right.maxM[0] || right.minM[0] > left.maxM[0]) {
    return false;
  }
  if (left.minM[1] > right.maxM[1] || right.minM[1] > left.maxM[1]) {
    return false;
  }
  return true;
}

function doBounds3DIntersect(left: WaterBodyBounds3D, right: WaterBodyBounds3D): boolean {
  return (
    left.minM[0] <= right.maxM[0] &&
    left.maxM[0] >= right.minM[0] &&
    left.minM[1] <= right.maxM[1] &&
    left.maxM[1] >= right.minM[1] &&
    left.minM[2] <= right.maxM[2] &&
    left.maxM[2] >= right.minM[2]
  );
}

function projectLocalBoxToWorldAabb(
  worldMatrixM: readonly number[],
  minLocal: Vec3,
  maxLocal: Vec3,
): WaterBodyBounds3D {
  const p = projectWorldBox8Corners(
    worldMatrixM,
    minLocal[0],
    minLocal[1],
    minLocal[2],
    maxLocal[0],
    maxLocal[1],
    maxLocal[2],
  );
  return p
    ? Object.freeze({
        minM: freezeVec3(p.minX, p.minY, p.minZ),
        maxM: freezeVec3(p.maxX, p.maxY, p.maxZ),
      })
    : Object.freeze({ minM: minLocal, maxM: maxLocal });
}

function buildExclusionOrientedBox3D(volume: WaterExclusionVolumeSnapshot): OrientedBox3D {
  const hx = Math.max(0, Math.abs(volume.halfExtentsM[0]));
  const hy = Math.max(0, Math.abs(volume.halfExtentsM[1]));
  const hz = Math.max(0, Math.abs(volume.halfExtentsM[2]));
  const minLocal: Vec3 = [volume.centerM[0] - hx, volume.centerM[1] - hy, volume.centerM[2] - hz];
  const maxLocal: Vec3 = [volume.centerM[0] + hx, volume.centerM[1] + hy, volume.centerM[2] + hz];
  const worldAabb = projectLocalBoxToWorldAabb(volume.worldMatrixM, minLocal, maxLocal);
  const centerWorldM = transformPoint(volume.worldMatrixM, volume.centerM);
  return {
    worldAabb,
    centerWorldM,
    halfExtentsLocalM: [hx, hy, hz],
    worldMatrixM: volume.worldMatrixM,
  };
}

/**
 * 1:1 3D box overlap test for `WaterExclusionVolume::UpdateOverlappingWaterBodies`
 * (`WaterBodyExclusionVolume.cpp:43-44`): checks full 3D overlap (including vertical Y bounds
 * and oriented exclusion volume local-space projection) so airborne or subterranean volumes
 * never falsely bind to planar or river water bodies.
 */
function doesExclusionOverlapBody3D(
  obb: OrientedBox3D,
  bodyWorldBounds: WaterBodyBounds3D,
): boolean {
  if (!doBounds3DIntersect(obb.worldAabb, bodyWorldBounds)) {
    return false;
  }

  // Test the 8 corners of the body's 3D world AABB in the exclusion OBB's local space (SAT).
  let minLX = Number.POSITIVE_INFINITY;
  let minLY = Number.POSITIVE_INFINITY;
  let minLZ = Number.POSITIVE_INFINITY;
  let maxLX = Number.NEGATIVE_INFINITY;
  let maxLY = Number.NEGATIVE_INFINITY;
  let maxLZ = Number.NEGATIVE_INFINITY;

  for (let mask = 0; mask < 8; mask += 1) {
    const wx = (mask & 1) === 0 ? bodyWorldBounds.minM[0] : bodyWorldBounds.maxM[0];
    const wy = (mask & 2) === 0 ? bodyWorldBounds.minM[1] : bodyWorldBounds.maxM[1];
    const wz = (mask & 4) === 0 ? bodyWorldBounds.minM[2] : bodyWorldBounds.maxM[2];
    const inv = inverseTransformPoint(obb.worldMatrixM, [wx, wy, wz]);
    if (!inv) {
      return true;
    }
    if (inv[0] < minLX) minLX = inv[0];
    if (inv[1] < minLY) minLY = inv[1];
    if (inv[2] < minLZ) minLZ = inv[2];
    if (inv[0] > maxLX) maxLX = inv[0];
    if (inv[1] > maxLY) maxLY = inv[1];
    if (inv[2] > maxLZ) maxLZ = inv[2];
  }

  const localOrigin = inverseTransformPoint(obb.worldMatrixM, obb.centerWorldM);
  if (!localOrigin) {
    return true;
  }
  const [hx, hy, hz] = obb.halfExtentsLocalM;
  return (
    maxLX >= localOrigin[0] - hx &&
    minLX <= localOrigin[0] + hx &&
    maxLY >= localOrigin[1] - hy &&
    minLY <= localOrigin[1] + hy &&
    maxLZ >= localOrigin[2] - hz &&
    minLZ <= localOrigin[2] + hz
  );
}

/**
 * 1:1 `EWaterExclusionMode` dual-list filter (`WaterBodyExclusionVolume.cpp:67-71`):
 * - `RemoveWaterBodiesListFromExclusion` (`1` / `'removeListedBodiesFromExclusion'`):
 *   excludes every overlapping body EXCEPT those listed in `waterBodies`.
 * - `AddWaterBodiesListToExclusion` (`0` / `'addListedBodiesToExclusion'`):
 *   excludes ONLY overlapping bodies explicitly listed in `waterBodies`.
 */
function shouldExclusionVolumeAffectBody(
  record: WaterExclusionVolumeRecord,
  body: Pick<InternalBodyRecord, 'guid' | 'sourceAssetGuid' | 'instanceEntity'>,
): boolean {
  const isListed = record.waterBodies.some((target) => {
    if (typeof target === 'number') {
      return body.instanceEntity !== undefined && target === body.instanceEntity;
    }
    return target === body.guid || target === body.sourceAssetGuid;
  });

  const isAddMode = record.mode === 0 || record.mode === 'addListedBodiesToExclusion';
  return isAddMode ? isListed : !isListed;
}

function normalizeBodyAssetRules(asset: WaterBodyAsset): WaterBodyAsset {
  //  WaterBodyCustomComponent.h:24-25: Transition / Custom water bodies NEVER affect
  // WaterMesh QuadTree tiles or WaterInfoTexture rendering.
  if (asset.type === 'custom' && (asset.flags.affectsWaterMesh || asset.flags.affectsWaterInfo)) {
    return {
      ...asset,
      flags: {
        ...asset.flags,
        affectsWaterMesh: false,
        affectsWaterInfo: false,
      },
    };
  }

  if (asset.type === 'ocean') {
    const clampedOffset = clampOceanHeightOffsetM(asset.heightOffsetM);
    if (asset.heightOffsetM !== clampedOffset) {
      return {
        ...asset,
        heightOffsetM: clampedOffset,
      };
    }
  }

  return asset;
}

function extractDependencyWaveSet(
  asset: WaterBodyAsset,
  dependencies: readonly WaterDependencySnapshot[],
): {
  readonly waveSetAsset: WaterWaveSetAsset | undefined;
  readonly cookedWaveSet: CookedGerstnerWaveSet | undefined;
} {
  if (!isWaterBodyWaveSupported(asset.type) || !asset.waveSetGuid) {
    return { waveSetAsset: undefined, cookedWaveSet: undefined };
  }
  const targetGuid = asset.waveSetGuid.toLowerCase();
  const dep = dependencies.find(
    (entry) =>
      entry.status === 'valid' &&
      entry.kind === 'water-wave-set' &&
      entry.guid.toLowerCase() === targetGuid,
  );
  const payload = dep?.payload as WaterWaveSetAsset | undefined;
  if (!payload || payload.kind !== 'water-wave-set') {
    return { waveSetAsset: undefined, cookedWaveSet: undefined };
  }
  return {
    waveSetAsset: payload,
    cookedWaveSet: cookGerstnerWaveSet(payload),
  };
}

function extractDependencyCustomMesh(
  asset: WaterBodyAsset,
  dependencies: readonly WaterDependencySnapshot[],
): MeshAsset | undefined {
  const targetGuid = asset.customMeshOverrideGuid ?? asset.collision.meshGuid;
  if (!targetGuid) {
    return undefined;
  }
  const lower = targetGuid.toLowerCase();
  const dep = dependencies.find(
    (entry) =>
      entry.status === 'valid' && entry.kind === 'mesh' && entry.guid.toLowerCase() === lower,
  );
  const payload = dep?.payload as MeshAsset | undefined;
  return payload && payload.kind === 'mesh' ? payload : undefined;
}

/**
 * Computes full 3D world bounds in SI meters for a WaterBody, accounting for
 * `WaterBody (ocean)::CalcBounds` (`WaterBodyOceanComponent.cpp:512-521`),
 * `bCenterOnWaterZone`, `heightOffsetM`, collision vertical envelope, and `maxWaveHeightM`.
 */
function resolveOceanCenterWorldXZ(
  asset: WaterBodyAsset,
  worldMatrixM: readonly number[],
  boundZone: InternalZoneRecord | undefined,
): Vec2 {
  const centerOnZone = asset.centerOnWaterZone !== false;
  if (centerOnZone && boundZone !== undefined) {
    return extractWaterZoneScaleAndAxes(boundZone.worldMatrixM).originXZ;
  }
  if (centerOnZone && asset.savedZoneLocationWorldXZ !== undefined) {
    return [asset.savedZoneLocationWorldXZ[0], asset.savedZoneLocationWorldXZ[1]];
  }
  const actorOrigin = transformPoint(worldMatrixM, [0, 0, 0]);
  return [actorOrigin[0], actorOrigin[2]];
}

function computeOceanWorldBounds3D(
  asset: WaterBodyAsset,
  worldMatrixM: readonly number[],
  maxWaveHeightM: number,
  boundZone: InternalZoneRecord | undefined,
): WaterBodyBounds3D {
  const extentXZ = asset.oceanExtentM ?? WATER_OCEAN_DEFAULT_EXTENT_M;
  const collisionHalfXZ = asset.collision.collisionHalfExtentsM;
  const halfX = Math.max(
    Math.abs(extentXZ[0]) * 0.5,
    collisionHalfXZ ? Math.abs(collisionHalfXZ[0]) : 0,
  );
  const halfZ = Math.max(
    Math.abs(extentXZ[1]) * 0.5,
    collisionHalfXZ ? Math.abs(collisionHalfXZ[1]) : 0,
  );
  const centerWorldXZ = resolveOceanCenterWorldXZ(asset, worldMatrixM, boundZone);
  const heightOffsetM = clampOceanHeightOffsetM(asset.heightOffsetM);
  const surfaceYM = transformPoint(worldMatrixM, [0, asset.baseHeightM, 0])[1] + heightOffsetM;
  const depthExtentM = Math.max(
    asset.channelDepthM ?? DEFAULT_CHANNEL_DEPTH_FLOOR_M,
    (asset.collision.collisionHalfHeightM ?? OCEAN_COLLISION_DEFAULT_HALF_HEIGHT_M) * 2.0,
  );
  const collisionTopOffsetM = Math.max(0, asset.collision.collisionHeightOffsetM ?? 0);

  return Object.freeze({
    minM: Object.freeze<Vec3>([
      centerWorldXZ[0] - halfX,
      surfaceYM - depthExtentM - maxWaveHeightM,
      centerWorldXZ[1] - halfZ,
    ]),
    maxM: Object.freeze<Vec3>([
      centerWorldXZ[0] + halfX,
      surfaceYM + maxWaveHeightM + collisionTopOffsetM,
      centerWorldXZ[1] + halfZ,
    ]),
  });
}

function computeFootprintFallbackWorldBounds3D(
  asset: WaterBodyAsset,
  worldMatrixM: readonly number[],
  maxWaveHeightM: number,
): WaterBodyBounds3D {
  const snap = asset.geometrySnapshot;
  const ring = snap?.queryFootprint.outer ?? asset.queryFootprint;
  let minLX = -1.0;
  let maxLX = 1.0;
  let minLZ = -1.0;
  let maxLZ = 1.0;
  if (ring.length > 0) {
    minLX = Number.POSITIVE_INFINITY;
    maxLX = Number.NEGATIVE_INFINITY;
    minLZ = Number.POSITIVE_INFINITY;
    maxLZ = Number.NEGATIVE_INFINITY;
    for (const point of ring) {
      minLX = Math.min(minLX, point[0]);
      maxLX = Math.max(maxLX, point[0]);
      minLZ = Math.min(minLZ, point[1]);
      maxLZ = Math.max(maxLZ, point[1]);
    }
  }
  const depthM = Math.max(
    asset.channelDepthM ?? 0,
    asset.collision.channelDepthM ?? 0,
    asset.fixedWaterDepthM ?? DEFAULT_CHANNEL_DEPTH_FLOOR_M,
  );
  const minLY = (snap?.queryVolume.minimumYM ?? asset.baseHeightM - depthM) - maxWaveHeightM;
  const maxLY = (snap?.queryVolume.maximumYM ?? asset.baseHeightM) + maxWaveHeightM;
  return projectLocalBoxToWorldAabb(worldMatrixM, [minLX, minLY, minLZ], [maxLX, maxLY, maxLZ]);
}

function computeBodyWorldBounds3D(
  asset: WaterBodyAsset,
  worldMatrixM: readonly number[],
  geometry: WaterBodyGeometry | undefined,
  maxWaveHeightM: number,
  boundZone: InternalZoneRecord | undefined,
): WaterBodyBounds3D {
  if (asset.type === 'ocean') {
    return computeOceanWorldBounds3D(asset, worldMatrixM, maxWaveHeightM, boundZone);
  }
  if (geometry !== undefined) {
    const snapVol = asset.geometrySnapshot?.queryVolume;
    const colDesc = geometry.collisionDescriptor;
    const minRefYM = snapVol?.minimumYM ?? colDesc?.minimumYM ?? geometry.localBoundsM.minM[1];
    const maxRefYM = snapVol?.maximumYM ?? colDesc?.maximumYM ?? geometry.localBoundsM.maxM[1];
    const localMin: Vec3 = [
      geometry.localBoundsM.minM[0],
      Math.min(geometry.localBoundsM.minM[1], minRefYM) - maxWaveHeightM,
      geometry.localBoundsM.minM[2],
    ];
    const localMax: Vec3 = [
      geometry.localBoundsM.maxM[0],
      Math.max(geometry.localBoundsM.maxM[1], maxRefYM) + maxWaveHeightM,
      geometry.localBoundsM.maxM[2],
    ];
    return projectLocalBoxToWorldAabb(worldMatrixM, localMin, localMax);
  }
  return computeFootprintFallbackWorldBounds3D(asset, worldMatrixM, maxWaveHeightM);
}

function serializeExclusionVolumes(volumes: readonly WaterExclusionVolumeSnapshot[]): string {
  if (volumes.length === 0) return '';
  return volumes
    .map(
      (volume) =>
        `${volume.entity}:${volume.centerM.join(',')}:${volume.halfExtentsM.join(',')}:${volume.worldMatrixM.join(',')}`,
    )
    .join('|');
}

function serializeGroundProviders(providers: readonly WaterZoneTerrainProviderInput[]): string {
  if (providers.length === 0) return '';
  return providers
    .map(
      (provider) =>
        `${provider.entity}:${provider.terrainGuid}@${provider.terrainVersion}:${provider.boundsXZ.minM[0]},${provider.boundsXZ.minM[1]},${provider.boundsXZ.maxM[0]},${provider.boundsXZ.maxM[1]}:${provider.worldMatrixM.join(',')}`,
    )
    .join('|');
}

function serializeDependencies(deps: readonly WaterDependencySnapshot[]): string {
  if (deps.length === 0) return '';
  return deps
    .map(
      (dep) =>
        `${dep.field ?? ''}:${dep.kind}:${dep.guid}:${dep.status}:${dep.actualKind ?? ''}:${dep.failure?.code ?? ''}`,
    )
    .join('|');
}

function cookedWaveSetsEqual(
  left: CookedGerstnerWaveSet | undefined,
  right: CookedGerstnerWaveSet | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  if (left.maxWaveHeightM !== right.maxWaveHeightM || left.waves.length !== right.waves.length) {
    return false;
  }
  for (let i = 0; i < left.waves.length; i++) {
    const lw = left.waves[i];
    const rw = right.waves[i];
    if (
      lw === undefined ||
      rw === undefined ||
      lw.amplitudeM !== rw.amplitudeM ||
      lw.wavelengthM !== rw.wavelengthM ||
      lw.steepness !== rw.steepness ||
      lw.directionXZ[0] !== rw.directionXZ[0] ||
      lw.directionXZ[1] !== rw.directionXZ[1] ||
      lw.waveSpeedRadPerSec !== rw.waveSpeedRadPerSec ||
      lw.phaseOffsetRad !== rw.phaseOffsetRad
    ) {
      return false;
    }
  }
  return true;
}

function sampleHeightfieldAtWorldXZ(
  provider: WaterZoneTerrainProviderInput,
  zoneGeneration: number,
  groundGeneration: number,
  worldXZ: Vec2,
): WaterTerrainQuerySample | undefined {
  const terrain: TerrainAsset | undefined = provider.terrainAsset;
  if (!terrain || terrain.columns < 2 || terrain.rows < 2 || !(terrain.spacing > 0)) {
    return undefined;
  }
  if (
    worldXZ[0] < provider.boundsXZ.minM[0] ||
    worldXZ[0] > provider.boundsXZ.maxM[0] ||
    worldXZ[1] < provider.boundsXZ.minM[1] ||
    worldXZ[1] > provider.boundsXZ.maxM[1]
  ) {
    return undefined;
  }

  const localPoint = inverseTransformPoint(provider.worldMatrixM, [worldXZ[0], 0.0, worldXZ[1]]);
  if (!localPoint) {
    return undefined;
  }
  const gridX = localPoint[0] / terrain.spacing;
  const gridZ = localPoint[2] / terrain.spacing;
  const maxCol = terrain.columns - 1;
  const maxRow = terrain.rows - 1;
  if (gridX < 0.0 || gridX > maxCol || gridZ < 0.0 || gridZ > maxRow) {
    return undefined;
  }

  const x0 = Math.min(maxCol, Math.max(0, Math.floor(gridX)));
  const z0 = Math.min(maxRow, Math.max(0, Math.floor(gridZ)));
  const x1 = Math.min(maxCol, x0 + 1);
  const z1 = Math.min(maxRow, z0 + 1);
  const tx = gridX - x0;
  const tz = gridZ - z0;

  const h00 = Number(terrain.heights[z0 * terrain.columns + x0] ?? 0.0);
  const h10 = Number(terrain.heights[z0 * terrain.columns + x1] ?? 0.0);
  const h01 = Number(terrain.heights[z1 * terrain.columns + x0] ?? 0.0);
  const h11 = Number(terrain.heights[z1 * terrain.columns + x1] ?? 0.0);
  const h0 = h00 + (h10 - h00) * tx;
  const h1 = h01 + (h11 - h01) * tx;
  const localHeightM = h0 + (h1 - h0) * tz;
  const worldSample = transformPoint(provider.worldMatrixM, [
    localPoint[0],
    localHeightM,
    localPoint[2],
  ]);

  return Object.freeze({
    heightM: worldSample[1],
    providerGuid: provider.terrainGuid,
    providerVersion: provider.terrainVersion,
    zoneGeneration,
    groundGeneration,
  });
}

function createFrozenZoneSnapshot(record: InternalZoneRecord): WaterZoneSnapshot {
  return Object.freeze({
    guid: record.guid,
    ...(record.entity !== undefined ? { entity: record.entity } : {}),
    waterZoneIndex: record.waterZoneIndex,
    generation: record.generation,
    meshGeneration: record.meshGeneration,
    waterInfoGeneration: record.waterInfoGeneration,
    worldMatrixM: record.worldMatrixM,
    boundsXZ: record.boundsXZ,
    asset: record.asset,
    rebuildFlags: record.rebuildFlags,
    needsWaterInfoRebuild: record.needsWaterInfoRebuild,
    needsWaterMeshRebuild: record.needsWaterMeshRebuild,
  });
}

function createFrozenBodySnapshot(record: InternalBodyRecord): WaterBodySnapshot {
  return Object.freeze({
    guid: record.guid,
    sourceAssetGuid: record.sourceAssetGuid,
    ...(record.instanceEntity !== undefined ? { instanceEntity: record.instanceEntity } : {}),
    worldMatrixM: record.worldMatrixM,
    sourceVersion: record.sourceVersion,
    ...(record.sourcePublication !== undefined
      ? { sourcePublication: record.sourcePublication }
      : {}),
    sceneGeneration: record.sceneGeneration,
    collisionGeneration: record.collisionGeneration,
    exclusionVolumes: record.exclusionVolumes,
    asset: record.effectiveAsset,
    binding: record.binding,
    dependencies: record.dependencies,
    dirty: record.dirty,
  });
}

/**
 * TypeScript implementation of `WaterSystem` + `WaterBody registry`
 * (`WaterSubsystem.h:81-292`, `WaterBodyManager.h:17-82`).
 *
 * Single source of truth for:
 * - Wave clock state machine (`GetWaterTimeSeconds`, `GetSmoothedWorldTimeSeconds`, pause/freeze/override);
 * - Persistent `TSparseArray` `WaterBodyIndex` & `WaterZoneIndex` slots and `GlobalMaxWaveHeight`;
 * - `WaterZone` registry, `FindWaterZone` priority arbitration, bitmask `MarkForRebuild`, and view windows;
 * - `WaterBody` registry, Ocean flood height, baked shallow-water query grids, and 3D collision candidates;
 * - `WaterExclusionVolume` 3D overlap & dual-mode inclusion/exclusion filtering;
 * - Unified CPU water surface/wave/depth queries and multi-view underwater post-process & audio state.
 */
export class WaterSystem {
  private readonly isGameWorld: boolean;
  private readonly dependencyResolver: WaterDependencyResolver | undefined;
  private readonly materialReferenceResolver: WaterMaterialReferenceResolver | undefined;
  private readonly terrainQueryResolver: WaterTerrainQueryResolver | undefined;
  private readonly maxTrackedPrimaryViews: number;

  private readonly bodySlotTable = new PersistentSparseSlotTable();
  private readonly zoneSlotTable = new PersistentSparseSlotTable();
  private readonly zonesByGuid = new Map<string, InternalZoneRecord>();
  private readonly zoneGroundByGuid = new Map<string, InternalGroundState>();
  private readonly zoneWindows = new Map<string, WaterZoneViewWindow>();
  private readonly zoneQuadTrees = new Map<string, CachedZoneQuadTreeEntry>();

  private readonly bodiesByGuid = new Map<string, InternalBodyRecord>();
  private readonly bodyGuidByEntity = new Map<number, string>();
  private readonly bakedGridsByBodyGuid = new Map<
    string,
    { readonly publication: WaterBakedQueryPublication; readonly sceneGeneration: number }
  >();
  private readonly physicsCandidateCache = new Map<string, CachedPhysicsCandidateEntry>();
  private exclusionVolumeRecords: readonly WaterExclusionVolumeRecord[] = Object.freeze([]);

  private readonly viewStateManager = new WaterViewStateManager();

  private currentSceneGeneration = 1;
  private globalMaxWaveHeightValueM = 0.0;

  // WaterSystem wave clock fields (WaterSubsystem.h:262-270, WaterSubsystem.cpp:60-74, 181-186)
  private smoothedWorldTimeSeconds = 0.0;
  private nonSmoothedWorldTimeSeconds = 0.0;
  private prevWorldTimeSeconds = 0.0;
  private mpcPreviousTimeSeconds = 0.0;
  private overrideWavesTimeSeconds = -1.0;
  private fixedStepTimeSeconds = 0.0;
  private usingSmoothedTime = false;
  private pauseWaveTime = false;
  private freezeWaves = false;

  constructor(options?: WaterSystemOptions) {
    this.isGameWorld = options?.isGameWorld ?? true;
    this.dependencyResolver = options?.dependencyResolver;
    this.materialReferenceResolver = options?.materialReferenceResolver;
    this.terrainQueryResolver = options?.terrainQueryResolver;
    this.maxTrackedPrimaryViews = Math.max(
      1,
      Math.trunc(options?.maxTrackedPrimaryViews ?? DEFAULT_MAX_PRIMARY_VIEWS),
    );
  }

  get sceneGeneration(): number {
    return this.currentSceneGeneration;
  }

  get globalMaxWaveHeightM(): number {
    return this.globalMaxWaveHeightValueM;
  }

  get numWaterBodies(): number {
    return this.bodiesByGuid.size;
  }

  get numWaterZones(): number {
    return this.zonesByGuid.size;
  }

  get mpcPrevTimeSeconds(): number {
    return this.mpcPreviousTimeSeconds;
  }

  get cameraUnderwaterDepthM(): number {
    return this.viewStateManager.cameraUnderwaterDepthM;
  }

  get isUnderwaterForAudio(): boolean {
    return this.viewStateManager.isUnderwaterForAudio;
  }

  /**
   * 1:1 `WaterSystem::Tick(float DeltaTime)` (`WaterSubsystem.cpp:242-274`).
   */
  tick(deltaTimeSeconds: number): void {
    if (
      !this.freezeWaves &&
      !this.pauseWaveTime &&
      Number.isFinite(deltaTimeSeconds) &&
      deltaTimeSeconds > 0.0
    ) {
      this.nonSmoothedWorldTimeSeconds += deltaTimeSeconds;
    }

    const mpcTime = this.getWaterTimeSeconds();
    this.mpcPreviousTimeSeconds = this.prevWorldTimeSeconds;
    this.prevWorldTimeSeconds = mpcTime;

    this.updateZones();
    this.viewStateManager.tickAudioState();
  }

  /**
   * 1:1 `WaterSystem::GetWaterTimeSeconds()` (`WaterSubsystem.cpp:510-525`).
   */
  getWaterTimeSeconds(): number {
    if (this.overrideWavesTimeSeconds >= 0.0) {
      return this.overrideWavesTimeSeconds;
    }
    if (this.isGameWorld && this.usingSmoothedTime) {
      return this.getSmoothedWorldTimeSeconds();
    }
    return this.nonSmoothedWorldTimeSeconds;
  }

  /**
   * 1:1 `WaterSystem::GetSmoothedWorldTimeSeconds()` (`WaterSubsystem.cpp:527-530`).
   */
  getSmoothedWorldTimeSeconds(): number {
    return this.smoothedWorldTimeSeconds;
  }

  /**
   * 1:1 `WaterSystem::SetSmoothedWorldTimeSeconds(float InTime)` (`WaterSubsystem.cpp:544-551`).
   */
  setSmoothedWorldTimeSeconds(inTimeSeconds: number): void {
    if (!Number.isFinite(inTimeSeconds)) return;
    this.usingSmoothedTime = true;
    if (!this.freezeWaves) {
      this.smoothedWorldTimeSeconds = inTimeSeconds;
    }
  }

  isWaveTimePaused(): boolean {
    return this.pauseWaveTime;
  }

  isWavesFrozen(): boolean {
    return this.freezeWaves;
  }

  getOverrideWavesTimeSeconds(): number {
    return this.overrideWavesTimeSeconds;
  }

  setFixedStepTimeSeconds(inTimeSeconds: number): void {
    if (Number.isFinite(inTimeSeconds) && !this.freezeWaves && !this.pauseWaveTime) {
      this.fixedStepTimeSeconds = inTimeSeconds;
    }
  }

  /**
   * Resolves wave evaluation time for a specific body honoring `WaterWaveSetAsset.timeSource`
   * (`'fixed-step'` vs `'scene-clock'`) and `r.Water.OverrideWavesTime`.
   */
  resolveBodyWaveTimeSeconds(bodyGuid: string, fallbackTimeSeconds?: number): number {
    if (this.overrideWavesTimeSeconds >= 0.0) {
      return this.overrideWavesTimeSeconds;
    }
    const record = this.bodiesByGuid.get(bodyGuid);
    if (record?.waveSetAsset?.timeSource === 'fixed-step') {
      return this.fixedStepTimeSeconds;
    }
    const clock = this.getWaterTimeSeconds();
    if (clock === 0.0 && !this.usingSmoothedTime && fallbackTimeSeconds !== undefined) {
      return fallbackTimeSeconds;
    }
    return clock;
  }

  /**
   * 1:1 `WaterSystem::GetOceanFloodHeight` (`WaterSubsystem.cpp:569-572`),
   * resolved directly from the active Ocean body's `heightOffsetM` asset state.
   */
  getOceanFloodHeightM(): number {
    for (const candidate of this.bodiesByGuid.values()) {
      if (candidate.effectiveAsset.type === 'ocean') {
        return candidate.effectiveAsset.heightOffsetM ?? 0.0;
      }
    }
    return 0.0;
  }

  waterBodyIndex(bodyGuid: string): number | undefined {
    return this.bodySlotTable.indexOf(bodyGuid);
  }

  waterZoneIndex(zoneGuid: string): number | undefined {
    return this.zoneSlotTable.indexOf(zoneGuid);
  }

  /**
   * Registers or updates an `WaterZone` (`WaterZoneActor.cpp:277-307, 459-469`).
   */
  upsertZone(input: WaterZoneMountInput): WaterZoneSnapshot {
    const worldMatrixM = freezeMatrix16(input.worldMatrixM);
    const boundsXZ = computeZoneBoundsXZ(input.asset, worldMatrixM);
    const sourceVersion = input.sourceVersion ?? 1;
    const existing = this.zonesByGuid.get(input.guid);

    if (existing !== undefined) {
      const transformChanged = !matricesEqual16(existing.worldMatrixM, worldMatrixM);
      const versionChanged = existing.sourceVersion !== sourceVersion;
      const assetChanged = existing.asset !== input.asset;
      const entityChanged = existing.entity !== input.entity;

      if (!transformChanged && !versionChanged && !assetChanged && !entityChanged) {
        return existing.snapshot;
      }

      existing.entity = input.entity;
      existing.sourceVersion = sourceVersion;
      existing.worldMatrixM = worldMatrixM;
      existing.boundsXZ = boundsXZ;
      existing.asset = input.asset;

      if (transformChanged || versionChanged || assetChanged) {
        existing.generation += 1;
        existing.meshGeneration += 1;
        existing.waterInfoGeneration += 1;
        existing.rebuildFlags |= WaterZoneRebuildFlags.All;
        existing.needsWaterInfoRebuild = true;
        existing.needsWaterMeshRebuild = true;
        this.bumpSceneGeneration();
      }

      existing.snapshot = createFrozenZoneSnapshot(existing);
      const ground = this.zoneGroundByGuid.get(input.guid);
      if (ground !== undefined) {
        ground.zoneGeneration = existing.generation;
        if (transformChanged || versionChanged || assetChanged) {
          ground.dirty = true;
        }
      }
      if (transformChanged || versionChanged || assetChanged) {
        this.rebindAllBodiesToZones();
      }
      return existing.snapshot;
    }

    const waterZoneIndex = this.zoneSlotTable.acquire(input.guid);
    const record: InternalZoneRecord = {
      guid: input.guid,
      waterZoneIndex,
      entity: input.entity,
      sourceVersion,
      generation: 1,
      meshGeneration: 1,
      waterInfoGeneration: 1,
      worldMatrixM,
      boundsXZ,
      asset: input.asset,
      rebuildFlags: WaterZoneRebuildFlags.All,
      needsWaterInfoRebuild: true,
      needsWaterMeshRebuild: true,
      ownedBodyGuids: new Set(),
      snapshot: undefined as unknown as WaterZoneSnapshot,
    };
    record.snapshot = createFrozenZoneSnapshot(record);
    this.zonesByGuid.set(input.guid, record);

    if (!this.zoneGroundByGuid.has(input.guid)) {
      this.zoneGroundByGuid.set(input.guid, {
        zoneGeneration: record.generation,
        generation: 1,
        providers: Object.freeze([]),
        signature: '',
        dirty: true,
      });
    }

    this.bumpSceneGeneration();
    this.rebindAllBodiesToZones();
    return record.snapshot;
  }

  /**
   * Unregisters an `WaterZone` (`WaterZoneActor.cpp:309-339`).
   */
  removeZone(zoneGuid: string): boolean {
    const existing = this.zonesByGuid.get(zoneGuid);
    if (!existing) {
      return false;
    }
    this.zonesByGuid.delete(zoneGuid);
    this.zoneSlotTable.release(zoneGuid);
    this.zoneGroundByGuid.delete(zoneGuid);
    this.evictZoneCaches(zoneGuid);

    this.bumpSceneGeneration();
    this.rebindAllBodiesToZones();
    return true;
  }

  zoneSnapshot(zoneGuid: string): WaterZoneSnapshot | undefined {
    return this.zonesByGuid.get(zoneGuid)?.snapshot;
  }

  zoneSnapshots(): readonly WaterZoneSnapshot[] {
    const out: WaterZoneSnapshot[] = [];
    for (const key of this.zoneSlotTable.orderedKeys()) {
      const record = this.zonesByGuid.get(key);
      if (record !== undefined) {
        out.push(record.snapshot);
      }
    }
    return Object.freeze(out);
  }

  /**
   * 1:1 `WaterZone::MarkForRebuild` (`WaterZoneActor.cpp:349-374`):
   * separates `UpdateWaterInfoTexture` from `UpdateWaterMesh` and suppresses updates outside `ZoneBounds2D`.
   */
  markZoneForRebuild(
    zoneGuid: string,
    flags: WaterZoneRebuildFlagsValue,
    updateRegionXZ?: WaterZoneBoundsXZ | undefined,
  ): boolean {
    const record = this.zonesByGuid.get(zoneGuid);
    if (!record || flags === WaterZoneRebuildFlags.None) {
      return false;
    }
    if (
      updateRegionXZ !== undefined &&
      !doWaterBoundsIntersectXZ(updateRegionXZ, record.boundsXZ)
    ) {
      return false;
    }

    let changed = false;
    if ((flags & WaterZoneRebuildFlags.UpdateWaterMesh) !== 0) {
      record.meshGeneration += 1;
      record.rebuildFlags |= WaterZoneRebuildFlags.UpdateWaterMesh;
      record.needsWaterMeshRebuild = true;
      changed = true;
    }
    if ((flags & WaterZoneRebuildFlags.UpdateWaterInfoTexture) !== 0) {
      record.waterInfoGeneration += 1;
      record.rebuildFlags |= WaterZoneRebuildFlags.UpdateWaterInfoTexture;
      record.needsWaterInfoRebuild = true;
      const ground = this.zoneGroundByGuid.get(zoneGuid);
      if (ground !== undefined) {
        ground.dirty = true;
      }
      changed = true;
    }

    if (changed) {
      record.snapshot = createFrozenZoneSnapshot(record);
    }
    return changed;
  }

  acknowledgeZoneRebuild(
    zoneGuid: string,
    flags: WaterZoneRebuildFlagsValue = WaterZoneRebuildFlags.All,
  ): void {
    const record = this.zonesByGuid.get(zoneGuid);
    if (!record) return;
    let mutated = false;
    if (
      (flags & WaterZoneRebuildFlags.UpdateWaterInfoTexture) !== 0 &&
      record.needsWaterInfoRebuild
    ) {
      record.needsWaterInfoRebuild = false;
      record.rebuildFlags &= ~WaterZoneRebuildFlags.UpdateWaterInfoTexture;
      const ground = this.zoneGroundByGuid.get(zoneGuid);
      if (ground !== undefined) {
        ground.dirty = false;
      }
      mutated = true;
    }
    if ((flags & WaterZoneRebuildFlags.UpdateWaterMesh) !== 0 && record.needsWaterMeshRebuild) {
      record.needsWaterMeshRebuild = false;
      record.rebuildFlags &= ~WaterZoneRebuildFlags.UpdateWaterMesh;
      mutated = true;
    }
    if (mutated) {
      record.snapshot = createFrozenZoneSnapshot(record);
    }
  }

  /**
   * 1:1 `WaterZone::Update()` (`WaterZoneActor.cpp:435-451`).
   */
  updateZones(): void {
    for (const record of this.zonesByGuid.values()) {
      if (!record.needsWaterInfoRebuild && !record.needsWaterMeshRebuild) {
        continue;
      }
      record.snapshot = createFrozenZoneSnapshot(record);
    }
  }

  /**
   * 1:1 `Water view orchestrator::UpdateViewInfo` (`WaterViewExtension.cpp:403-450`).
   * Keyed strictly by `zone.generation` so terrain updates NEVER desynchronize `WaterInfo` and `WaterMesh`.
   */
  zoneViewWindow(
    zoneGuid: string,
    viewId: string,
    cameraPositionM?: ArrayLike<number> | undefined,
  ): WaterZoneViewWindow | undefined {
    const zone = this.zonesByGuid.get(zoneGuid);
    if (!zone) {
      return undefined;
    }
    const cacheKey = `${zoneGuid}::${viewId}`;
    const previous = this.zoneWindows.get(cacheKey);
    const nextWindow = createWaterZoneViewWindow(
      zone.snapshot,
      viewId,
      cameraPositionM,
      zone.generation,
      previous,
    );
    this.zoneWindows.set(cacheKey, nextWindow);
    return nextWindow;
  }

  /**
   * Evaluates and caches the `WaterQuadTree` for a zone view window and traverses visible tiles.
   */
  buildZoneMeshView(
    zoneGuid: string,
    viewId: string,
    observerPositionM: Vec3,
    options?: WaterZoneMeshQueryOptions | undefined,
  ): WaterZoneMeshPublication | undefined {
    const zone = this.zonesByGuid.get(zoneGuid);
    if (!zone) {
      return undefined;
    }
    const window = this.zoneViewWindow(zoneGuid, viewId, observerPositionM);
    if (!window) {
      return undefined;
    }

    const quadTree = this.getOrBuildCachedZoneQuadTree(zone, viewId, window);
    const traversal = traverseWaterQuadTreeForView({
      quadTree,
      observerPositionM,
      tessellationFactor: zone.asset.tessellationFactor ?? WATER_DEFAULT_TESSELLATION_FACTOR,
      lodScale: zone.asset.lodScale ?? WATER_DEFAULT_LOD_SCALE,
      frustum: options?.frustum ?? WATER_UNBOUNDED_FRUSTUM,
      waterInfoBoundsXZ: window.boundsXZ,
      lodMorphingEnabled: options?.lodMorphingEnabled ?? true,
    });

    return Object.freeze({
      zoneGuid,
      viewId,
      zoneGeneration: zone.generation,
      meshGeneration: zone.meshGeneration,
      window,
      quadTree,
      traversal,
    });
  }

  private buildQuadTreeBodyEntry(body: InternalBodyRecord): WaterQuadTreeBuilderBody {
    const { effectiveAsset: asset, worldMatrixM, geometry } = body;
    let polygonBatches: readonly (readonly Vec2[])[] | undefined;
    let riverBoxes: readonly WaterBodyBounds3D[] | undefined;

    if (asset.type === 'lake') {
      const localRing =
        geometry?.queryFootprint.outer ??
        asset.geometrySnapshot?.queryFootprint.outer ??
        asset.queryFootprint;
      if (localRing.length >= 3) {
        polygonBatches = Object.freeze([
          Object.freeze(
            localRing.map((point): Vec2 => {
              const worldPt = transformPoint(worldMatrixM, [point[0], asset.baseHeightM, point[1]]);
              return Object.freeze<Vec2>([worldPt[0], worldPt[2]]);
            }),
          ),
        ]);
      }
    } else if (asset.type === 'ocean') {
      //  WaterMeshComponent.cpp:497-535 & WaterQuadTree.cpp:664-670, 992-1051:
      // WaterQuadTree::AddOcean expects interior island coastline cutouts (carving dry land inside
      // and filling ocean outside), never the ocean's own outer bounding box.
      const localHoles =
        geometry?.queryFootprint.holes ?? asset.geometrySnapshot?.queryFootprint.holes ?? [];
      const projectedHoles: (readonly Vec2[])[] = [];
      for (const holeRing of localHoles) {
        if (holeRing.length >= 3) {
          projectedHoles.push(
            Object.freeze(
              holeRing.map((point): Vec2 => {
                const worldPt = transformPoint(worldMatrixM, [
                  point[0],
                  asset.baseHeightM,
                  point[1],
                ]);
                return Object.freeze<Vec2>([worldPt[0], worldPt[2]]);
              }),
            ),
          );
        }
      }
      if (projectedHoles.length > 0) {
        polygonBatches = Object.freeze(projectedHoles);
      }
    } else if (
      asset.type === 'river' &&
      geometry !== undefined &&
      geometry.riverSegments.length > 0
    ) {
      riverBoxes = Object.freeze(
        geometry.riverSegments.map((segment) =>
          projectLocalBoxToWorldAabb(worldMatrixM, segment.boundsM.minM, segment.boundsM.maxM),
        ),
      );
    }

    const oceanOffsetM = asset.type === 'ocean' ? clampOceanHeightOffsetM(asset.heightOffsetM) : 0;
    const constantSurfaceYM =
      transformPoint(worldMatrixM, [0, asset.baseHeightM, 0])[1] + oceanOffsetM;

    return {
      bodyType: asset.type,
      waterBodyIndex: body.waterBodyIndex,
      overlapMaterialPriority: asset.overlapPriority,
      surfaceBaseHeightM: constantSurfaceYM,
      maxWaveHeightM: body.maxWaveHeightM,
      boundsM: body.worldBounds3D,
      materialKey: asset.surfaceMaterialGuid,
      ...(asset.riverToLakeTransitionMaterialGuid !== undefined
        ? { riverToLakeMaterialKey: asset.riverToLakeTransitionMaterialGuid }
        : {}),
      ...(asset.riverToOceanTransitionMaterialGuid !== undefined
        ? { riverToOceanMaterialKey: asset.riverToOceanTransitionMaterialGuid }
        : {}),
      ...(polygonBatches !== undefined ? { polygonBatchesXZ: polygonBatches } : {}),
      ...(riverBoxes !== undefined ? { riverBoxesM: riverBoxes } : {}),
    };
  }

  private resolveZoneFarDistanceExtentM(zone: InternalZoneRecord): number {
    if (zone.asset.farExtentM !== undefined) {
      const axes = extractWaterZoneScaleAndAxes(zone.worldMatrixM);
      return Math.max(
        zone.asset.farExtentM.spanXM * axes.scaleX,
        zone.asset.farExtentM.spanZM * axes.scaleZ,
      );
    }
    return 0.0;
  }

  private getOrBuildCachedZoneQuadTree(
    zone: InternalZoneRecord,
    viewId: string,
    window: WaterZoneViewWindow,
  ): WaterQuadTree {
    const builderBodies: WaterQuadTreeBuilderBody[] = [];
    const sigParts: string[] = [
      `zg:${zone.generation}:mg:${zone.meshGeneration}`,
      `qt:${window.quadTreeCenterXZ[0]},${window.quadTreeCenterXZ[1]}:${window.extentInTilesXZ[0]}x${window.extentInTilesXZ[1]}@${window.effectiveTileSizeM}`,
    ];

    for (const bodyGuid of zone.ownedBodyGuids) {
      const body = this.bodiesByGuid.get(bodyGuid);
      if (!body || !this.shouldBodyGenerateQuadTreeTiles(body)) {
        continue;
      }
      builderBodies.push(this.buildQuadTreeBodyEntry(body));
      sigParts.push(`b:${body.guid}@${body.sceneGeneration}:${body.waterBodyIndex}`);
    }

    const cacheKey = `${zone.guid}::${viewId}`;
    const signature = sigParts.join('|');
    const cachedTree = this.zoneQuadTrees.get(cacheKey);
    if (cachedTree !== undefined && cachedTree.signature === signature) {
      return cachedTree.quadTree;
    }

    const farExtentM = this.resolveZoneFarDistanceExtentM(zone);
    let farOwnerBodyIndex: number | undefined;
    if (zone.asset.farOwnerBodyGuid !== undefined) {
      const directOwner = this.bodiesByGuid.get(zone.asset.farOwnerBodyGuid);
      if (directOwner !== undefined) {
        farOwnerBodyIndex = directOwner.waterBodyIndex;
      } else {
        for (const bodyGuid of zone.ownedBodyGuids) {
          const candidate = this.bodiesByGuid.get(bodyGuid);
          if (candidate?.sourceAssetGuid === zone.asset.farOwnerBodyGuid) {
            farOwnerBodyIndex = candidate.waterBodyIndex;
            break;
          }
        }
      }
    }
    const useFarMeshWithoutOcean =
      zone.asset.farExtentM !== undefined &&
      (zone.asset.farWaterLevelM !== undefined || zone.asset.farOwnerBodyGuid !== undefined);
    const farMaterialKey =
      farExtentM > 0.0
        ? (zone.asset.farMaterialGuid ?? WaterContent.materials['far-mesh'])
        : undefined;
    const quadTree = buildWaterQuadTreeForWindow(window, builderBodies, {
      ...(farMaterialKey !== undefined
        ? {
            farDistanceMaterialKey: farMaterialKey,
            farDistanceMeshExtentM: farExtentM,
          }
        : {}),
      ...(zone.asset.farWaterLevelM !== undefined
        ? {
            defaultFarDistanceMeshHeightM: transformPoint(zone.worldMatrixM, [
              0,
              zone.asset.farWaterLevelM,
              0,
            ])[1],
          }
        : {}),
      ...(useFarMeshWithoutOcean ? { useFarMeshWithoutOcean: true } : {}),
      ...(farOwnerBodyIndex !== undefined ? { farWaterBodyIndex: farOwnerBodyIndex } : {}),
    });
    this.zoneQuadTrees.set(cacheKey, { signature, quadTree });
    return quadTree;
  }

  /**
   * 1:1 `WaterSystem::OnWaterTerrainActorChanged` (`WaterSubsystem.cpp:429-456`,
   * `WaterTerrainComponent.cpp:46-88`): updates registered terrain providers for `zoneGuid`
   * and marks ONLY `UpdateWaterInfoTexture` without rebuilding `WaterQuadTree` or bumping `sceneGeneration`.
   */
  setZoneGroundProviders(
    zoneGuid: string,
    providers: readonly WaterZoneTerrainProviderInput[],
  ): WaterZoneGroundSnapshot | undefined {
    const zone = this.zonesByGuid.get(zoneGuid);
    if (!zone) {
      return undefined;
    }
    const frozenProviders = Object.freeze([...providers]);
    const nextSignature = serializeGroundProviders(frozenProviders);
    const existing = this.zoneGroundByGuid.get(zoneGuid);

    if (existing !== undefined && existing.signature === nextSignature) {
      return Object.freeze({
        zoneGuid,
        zoneGeneration: zone.generation,
        generation: existing.generation,
        providers: existing.providers,
        dirty: existing.dirty,
      });
    }

    const nextGeneration = (existing?.generation ?? 0) + 1;
    const nextState: InternalGroundState = {
      zoneGeneration: zone.generation,
      generation: nextGeneration,
      providers: frozenProviders,
      signature: nextSignature,
      dirty: true,
    };
    this.zoneGroundByGuid.set(zoneGuid, nextState);
    this.markZoneForRebuild(zoneGuid, WaterZoneRebuildFlags.UpdateWaterInfoTexture);

    return Object.freeze({
      zoneGuid,
      zoneGeneration: zone.generation,
      generation: nextState.generation,
      providers: nextState.providers,
      dirty: nextState.dirty,
    });
  }

  zoneGroundSnapshot(zoneGuid: string): WaterZoneGroundSnapshot | undefined {
    const zone = this.zonesByGuid.get(zoneGuid);
    const ground = this.zoneGroundByGuid.get(zoneGuid);
    if (!zone || !ground) {
      return undefined;
    }
    return Object.freeze({
      zoneGuid,
      zoneGeneration: zone.generation,
      generation: ground.generation,
      providers: ground.providers,
      dirty: ground.dirty,
    });
  }

  zoneGroundQuerySnapshot(zoneGuid: string): WaterZoneGroundQuerySnapshot | undefined {
    const snap = this.zoneGroundSnapshot(zoneGuid);
    if (!snap) {
      return undefined;
    }
    return Object.freeze({
      zoneGuid: snap.zoneGuid,
      zoneGeneration: snap.zoneGeneration,
      generation: snap.generation,
      pending: snap.providers.some((p) => p.sourceKind !== 'mesh' && p.terrainAsset === undefined),
      providers: Object.freeze(
        snap.providers.map((p) =>
          Object.freeze({
            entity: p.entity,
            terrainGuid: p.terrainGuid,
            terrainVersion: p.terrainVersion,
            worldMatrixM: p.worldMatrixM,
            boundsXZ: p.boundsXZ,
          }),
        ),
      ),
      dirty: snap.dirty,
    });
  }

  /**
   * Registers or updates a `WaterBody` (`WaterBodyManager.cpp:23-30`,
   * `WaterBodyComponent.cpp:417-490`, `WaterBodyOceanComponent.cpp:81-90`).
   */
  upsertBody(input: WaterBodyMountInput): WaterBodySnapshot {
    const prepared = this.prepareBodyMountPayload(input);
    const existing = this.bodiesByGuid.get(input.guid);
    if (existing !== undefined) {
      return this.updateExistingBodyRecord(existing, input, prepared);
    }
    return this.insertNewBodyRecord(input, prepared);
  }

  private buildBodyRuntimeGeometry(
    effectiveAsset: WaterBodyAsset,
    maxWaveHeightM: number,
    customOverrideMesh: MeshAsset | undefined,
  ): WaterBodyGeometry | undefined {
    const built = buildWaterBodyGeometry(effectiveAsset, {
      maxWaveHeightM,
      ...(effectiveAsset.oceanCenterM !== undefined
        ? { oceanCenterM: effectiveAsset.oceanCenterM }
        : {}),
      ...(customOverrideMesh !== undefined ? { customOverride: customOverrideMesh } : {}),
    });
    return built.ok ? built.value : undefined;
  }

  private prepareBodyMountPayload(input: WaterBodyMountInput) {
    const worldMatrixM = freezeMatrix16(input.worldMatrixM);
    const sourceAssetGuid = input.sourceAssetGuid ?? input.guid;
    const sourceVersion = String(input.sourceVersion ?? '1');
    const dependencies =
      input.dependencies !== undefined
        ? Object.freeze([...input.dependencies])
        : this.resolveDefaultDependencies(input.asset);

    const effectiveAsset = normalizeBodyAssetRules(input.asset);
    const { waveSetAsset, cookedWaveSet } = extractDependencyWaveSet(effectiveAsset, dependencies);
    const customOverrideMesh = extractDependencyCustomMesh(effectiveAsset, dependencies);
    const maxWaveHeightM = waterBodyMaxWaveHeightM(
      effectiveAsset.type,
      cookedWaveSet,
      effectiveAsset.maxWaveHeightOffsetM ?? 0.0,
    );

    return {
      worldMatrixM,
      sourceAssetGuid,
      sourceVersion,
      dependencies,
      effectiveAsset,
      waveSetAsset,
      cookedWaveSet,
      customOverrideMesh,
      maxWaveHeightM,
    };
  }

  private syncBodyEntityTracking(
    guid: string,
    previousEntity: number | undefined,
    nextEntity: number | undefined,
  ): void {
    if (previousEntity !== undefined && previousEntity !== nextEntity) {
      this.bodyGuidByEntity.delete(previousEntity);
    }
    if (nextEntity !== undefined) {
      this.bodyGuidByEntity.set(nextEntity, guid);
    }
  }

  private updateExistingBodyRecord(
    existing: InternalBodyRecord,
    input: WaterBodyMountInput,
    prepared: ReturnType<WaterSystem['prepareBodyMountPayload']>,
  ): WaterBodySnapshot {
    const transformChanged = !matricesEqual16(existing.worldMatrixM, prepared.worldMatrixM);
    const assetChanged =
      existing.sourceAssetGuid !== prepared.sourceAssetGuid ||
      existing.sourceVersion !== prepared.sourceVersion ||
      existing.authoredAsset !== input.asset ||
      existing.effectiveAsset.heightOffsetM !== prepared.effectiveAsset.heightOffsetM;
    const waveSetChanged =
      existing.maxWaveHeightM !== prepared.maxWaveHeightM ||
      !cookedWaveSetsEqual(existing.waveSet, prepared.cookedWaveSet);
    const depsChanged =
      waveSetChanged ||
      existing.dependencies.length !== prepared.dependencies.length ||
      serializeDependencies(existing.dependencies) !==
        serializeDependencies(prepared.dependencies) ||
      existing.dependencies.some((dep, idx) => dep.payload !== prepared.dependencies[idx]?.payload);
    const entityChanged = existing.instanceEntity !== input.instanceEntity;

    if (!transformChanged && !assetChanged && !depsChanged && !entityChanged) {
      return existing.snapshot;
    }

    this.syncBodyEntityTracking(existing.guid, existing.instanceEntity, input.instanceEntity);

    const geometry =
      assetChanged || depsChanged || existing.geometry === undefined
        ? this.buildBodyRuntimeGeometry(
            prepared.effectiveAsset,
            prepared.maxWaveHeightM,
            prepared.customOverrideMesh,
          )
        : existing.geometry;
    existing.sourceAssetGuid = prepared.sourceAssetGuid;
    existing.instanceEntity = input.instanceEntity;
    existing.worldMatrixM = prepared.worldMatrixM;
    existing.sourceVersion = prepared.sourceVersion;
    existing.sourcePublication = input.sourcePublication;
    existing.authoredAsset = input.asset;
    existing.effectiveAsset = prepared.effectiveAsset;
    existing.dependencies = prepared.dependencies;
    existing.waveSetAsset = prepared.waveSetAsset;
    existing.waveSet = prepared.cookedWaveSet;
    existing.customOverrideMesh = prepared.customOverrideMesh;
    existing.geometry = geometry;
    existing.maxWaveHeightM = prepared.maxWaveHeightM;

    const boundZone =
      existing.binding.kind === 'bound'
        ? this.zonesByGuid.get(existing.binding.zoneGuid)
        : undefined;
    existing.worldBounds3D = computeBodyWorldBounds3D(
      prepared.effectiveAsset,
      prepared.worldMatrixM,
      geometry,
      prepared.maxWaveHeightM,
      boundZone,
    );

    this.updateSingleBodyZoneBinding(existing);
    this.refreshExclusionsForBody(existing, false);

    if (transformChanged || assetChanged || depsChanged) {
      this.bumpSceneGeneration();
      existing.sceneGeneration = this.currentSceneGeneration;
      existing.collisionGeneration += 1;
      existing.dirty = true;
      this.physicsCandidateCache.delete(existing.guid);
      this.markBoundZoneForBody(existing);
      this.recomputeGlobalMaxWaveHeight();
    }

    existing.snapshot = createFrozenBodySnapshot(existing);
    return existing.snapshot;
  }

  private insertNewBodyRecord(
    input: WaterBodyMountInput,
    prepared: ReturnType<WaterSystem['prepareBodyMountPayload']>,
  ): WaterBodySnapshot {
    const waterBodyIndex = this.bodySlotTable.acquire(input.guid);
    const geometry = this.buildBodyRuntimeGeometry(
      prepared.effectiveAsset,
      prepared.maxWaveHeightM,
      prepared.customOverrideMesh,
    );

    this.bumpSceneGeneration();
    const prelimBounds = computeBodyWorldBounds3D(
      prepared.effectiveAsset,
      prepared.worldMatrixM,
      geometry,
      prepared.maxWaveHeightM,
      undefined,
    );

    const record: InternalBodyRecord = {
      guid: input.guid,
      waterBodyIndex,
      sourceAssetGuid: prepared.sourceAssetGuid,
      instanceEntity: input.instanceEntity,
      worldMatrixM: prepared.worldMatrixM,
      sourceVersion: prepared.sourceVersion,
      sourcePublication: input.sourcePublication,
      authoredAsset: input.asset,
      effectiveAsset: prepared.effectiveAsset,
      dependencies: prepared.dependencies,
      waveSet: prepared.cookedWaveSet,
      waveSetAsset: prepared.waveSetAsset,
      customOverrideMesh: prepared.customOverrideMesh,
      geometry,
      worldBounds3D: prelimBounds,
      exclusionVolumes: Object.freeze([]),
      exclusionSignature: '',
      binding: {
        kind: 'zone-unbound',
        ...(prepared.effectiveAsset.zoneGuid !== undefined
          ? { requestedGuid: prepared.effectiveAsset.zoneGuid }
          : {}),
        retryOnCatalogChange: true,
      },
      sceneGeneration: this.currentSceneGeneration,
      collisionGeneration: 1,
      maxWaveHeightM: prepared.maxWaveHeightM,
      dirty: true,
      snapshot: undefined as unknown as WaterBodySnapshot,
    };

    this.syncBodyEntityTracking(input.guid, undefined, input.instanceEntity);

    this.bodiesByGuid.set(input.guid, record);
    this.updateSingleBodyZoneBinding(record);
    this.refreshExclusionsForBody(record, false);
    record.snapshot = createFrozenBodySnapshot(record);

    this.markBoundZoneForBody(record);
    this.recomputeGlobalMaxWaveHeight();
    return record.snapshot;
  }

  /**
   * Unregisters a `WaterBody` (`WaterBodyManager.cpp:32-37`).
   */
  unmountBody(bodyGuid: string): boolean {
    const existing = this.bodiesByGuid.get(bodyGuid);
    if (!existing) {
      return false;
    }
    this.markBoundZoneForBody(existing);
    if (existing.binding.kind === 'bound') {
      this.zonesByGuid.get(existing.binding.zoneGuid)?.ownedBodyGuids.delete(bodyGuid);
    }
    if (existing.instanceEntity !== undefined) {
      this.bodyGuidByEntity.delete(existing.instanceEntity);
    }
    this.bodiesByGuid.delete(bodyGuid);
    this.bodySlotTable.release(bodyGuid);
    this.bakedGridsByBodyGuid.delete(bodyGuid);
    this.physicsCandidateCache.delete(bodyGuid);

    this.bumpSceneGeneration();
    this.recomputeGlobalMaxWaveHeight();
    return true;
  }

  snapshot(bodyGuid: string): WaterBodySnapshot | undefined {
    return this.bodiesByGuid.get(bodyGuid)?.snapshot;
  }

  snapshotByEntity(entity: number): WaterBodySnapshot | undefined {
    const guid = this.bodyGuidByEntity.get(entity);
    return guid !== undefined ? this.bodiesByGuid.get(guid)?.snapshot : undefined;
  }

  snapshots(): readonly WaterBodySnapshot[] {
    const out: WaterBodySnapshot[] = [];
    for (const key of this.bodySlotTable.orderedKeys()) {
      const record = this.bodiesByGuid.get(key);
      if (record !== undefined) {
        out.push(record.snapshot);
      }
    }
    return Object.freeze(out);
  }

  cookedWaveSet(bodyGuid: string): CookedGerstnerWaveSet | undefined {
    return this.bodiesByGuid.get(bodyGuid)?.waveSet;
  }

  acknowledgeBodyDirty(bodyGuid: string): void {
    const record = this.bodiesByGuid.get(bodyGuid);
    if (record?.dirty) {
      record.dirty = false;
      record.snapshot = createFrozenBodySnapshot(record);
    }
  }

  /**
   * Evaluates and caches the 3D Boolean-subtracted physics sensor candidate for `bodyGuid`
   * (`physics-candidate.ts:buildWaterPhysicsCandidateInput`).
   */
  physicsCandidate(bodyGuid: string): Result<WaterPhysicsCandidateResult | undefined, WaterError> {
    const record = this.bodiesByGuid.get(bodyGuid);
    if (!record) {
      return err({
        code: 'body-unregistered',
        expected: 'registered WaterBody',
        hint: `WaterBody ${bodyGuid} is not registered`,
      });
    }
    if (record.instanceEntity === undefined) {
      return ok(undefined);
    }
    const cached = this.physicsCandidateCache.get(bodyGuid);
    if (cached !== undefined && cached.collisionGeneration === record.collisionGeneration) {
      return cached.result;
    }

    const built = buildWaterPhysicsCandidateInput({
      entity: record.instanceEntity,
      sourceKey: `water-body:${record.guid}`,
      revision: record.collisionGeneration,
      body: record.effectiveAsset,
      bodyWorldMatrixM: record.worldMatrixM,
      exclusionVolumes: record.exclusionVolumes,
    });
    this.physicsCandidateCache.set(bodyGuid, {
      collisionGeneration: record.collisionGeneration,
      result: built,
    });
    return built;
  }

  materialSlotStatuses(bodyGuid: string): readonly WaterMaterialSlotStatus[] {
    const record = this.bodiesByGuid.get(bodyGuid);
    if (!record) {
      return Object.freeze([]);
    }
    const { effectiveAsset: asset } = record;
    const pairs: readonly [WaterMaterialSlotName, string | undefined][] = [
      ['surface', asset.surfaceMaterialGuid],
      ['river-to-lake-transition', asset.riverToLakeTransitionMaterialGuid],
      ['river-to-ocean-transition', asset.riverToOceanTransitionMaterialGuid],
      ['water-info', asset.waterInfoMaterialGuid],
      ['underwater-post-process', asset.underwaterPostProcessMaterialGuid],
    ];
    const out: WaterMaterialSlotStatus[] = [];
    for (const [slot, guid] of pairs) {
      if (!guid) continue;
      if (this.materialReferenceResolver !== undefined) {
        out.push(this.materialReferenceResolver(slot, guid));
      } else {
        const dep = record.dependencies.find(
          (d) => d.kind === 'material' && d.guid.toLowerCase() === guid.toLowerCase(),
        );
        const refStatus =
          dep?.status === 'valid'
            ? 'valid'
            : dep?.status === 'invalid-kind'
              ? 'invalid-kind'
              : 'unavailable';
        out.push(
          Object.freeze({
            slot,
            guid,
            reference: refStatus,
            waterAbi: refStatus === 'valid' ? 'supported' : 'unsupported',
            ...(refStatus === 'valid' ? {} : { missingAbi: WATER_MISSING_MATERIAL_ABI[slot] }),
          }),
        );
      }
    }
    return Object.freeze(out);
  }

  /**
   * 1:1 `UBakedShallowWaterSimulationComponent` publication (`WaterBodyComponent.h:447`).
   * Preserved across non-destructive entity updates so queries and buoyancy never lose baked grids.
   */
  publishBakedQueryGrid(
    bodyGuid: string,
    publication: WaterBakedQueryGrid | WaterBakedQueryPublication,
    sceneGeneration?: number,
  ): boolean {
    const record = this.bodiesByGuid.get(bodyGuid);
    if (!record) {
      return false;
    }
    const normalized: WaterBakedQueryPublication =
      'grid' in publication
        ? Object.freeze({
            kind: publication.kind,
            enabled: publication.enabled,
            componentValid: publication.componentValid,
            dataValid: publication.dataValid,
            grid: snapshotWaterBakedQueryGrid(publication.grid),
          })
        : Object.freeze({
            kind: 'live-capture',
            enabled: true,
            componentValid: true,
            dataValid: true,
            grid: snapshotWaterBakedQueryGrid(publication),
          });
    this.bakedGridsByBodyGuid.set(bodyGuid, {
      publication: normalized,
      sceneGeneration: sceneGeneration ?? record.sceneGeneration,
    });
    return true;
  }

  clearBakedQueryGrid(bodyGuid: string): boolean {
    return this.bakedGridsByBodyGuid.delete(bodyGuid);
  }

  hasBakedQueryGrid(bodyGuid: string, expectedSceneGeneration?: number): boolean {
    const entry = this.bakedGridsByBodyGuid.get(bodyGuid);
    if (!entry) {
      return false;
    }
    if (
      expectedSceneGeneration !== undefined &&
      !this.bodiesByGuid.has(bodyGuid) &&
      entry.sceneGeneration !== expectedSceneGeneration
    ) {
      return false;
    }
    return (
      entry.publication.enabled && entry.publication.componentValid && entry.publication.dataValid
    );
  }

  bakedQueryGrid(
    bodyGuid: string,
    expectedSceneGeneration?: number,
  ): WaterBakedQueryGrid | undefined {
    if (!this.hasBakedQueryGrid(bodyGuid, expectedSceneGeneration)) {
      return undefined;
    }
    return this.bakedGridsByBodyGuid.get(bodyGuid)?.publication.grid;
  }

  /**
   * 1:1 `WaterExclusionVolume::UpdateOverlappingWaterBodies` &
   * `UpdateAffectedWaterBodyCollisions` (`WaterBodyExclusionVolume.cpp:33-141`):
   * evaluates 3D OBB overlap + dual-mode list filtering and bumps `collisionGeneration`
   * strictly on affected water bodies.
   */
  setExclusionVolumes(volumes: readonly WaterExclusionVolumeRecord[]): void {
    const frozenList = Object.freeze(
      volumes.map((vol) =>
        Object.freeze({
          entity: vol.entity,
          centerM: Object.freeze<Vec3>([vol.centerM[0], vol.centerM[1], vol.centerM[2]]),
          halfExtentsM: Object.freeze<Vec3>([
            vol.halfExtentsM[0],
            vol.halfExtentsM[1],
            vol.halfExtentsM[2],
          ]),
          worldMatrixM: freezeMatrix16(vol.worldMatrixM),
          mode: vol.mode,
          waterBodies: Object.freeze([...vol.waterBodies]),
        }),
      ),
    );
    this.exclusionVolumeRecords = frozenList;

    for (const record of this.bodiesByGuid.values()) {
      this.refreshExclusionsForBody(record, true);
    }
  }

  exclusionVolumes(): readonly WaterExclusionVolumeRecord[] {
    return this.exclusionVolumeRecords;
  }

  /**
   * 1:1 `WaterBody::TryQueryWaterInfoClosestToWorldLocation` (`query.ts`).
   */
  queryBody(
    bodyGuid: string,
    input: WaterQueryInput,
    options?: WaterBodyQueryExecutionOptions | undefined,
  ): Result<WaterQueryResult, WaterError> {
    const record = this.bodiesByGuid.get(bodyGuid);
    if (!record) {
      return err({
        code: 'body-unregistered',
        expected: 'registered WaterBody',
        hint: `WaterBody ${bodyGuid} is not registered`,
      });
    }

    const boundZoneGuid = record.binding.kind === 'bound' ? record.binding.zoneGuid : undefined;
    const terrainResolver =
      boundZoneGuid !== undefined
        ? (worldXZ: Vec2): WaterTerrainQuerySample | undefined =>
            this.sampleZoneTerrainAtXZ(boundZoneGuid, worldXZ)
        : undefined;

    const queryBodySnapshot: WaterQueryBodySnapshot = {
      guid: record.guid,
      sceneGeneration: record.sceneGeneration,
      worldMatrixM: record.worldMatrixM,
      asset: record.effectiveAsset,
      registered: true,
      ...(record.instanceEntity !== undefined ? { instanceEntity: record.instanceEntity } : {}),
      exclusionVolumes: record.exclusionVolumes,
      dependencies: record.dependencies,
      ...(record.waveSet !== undefined ? { waveSet: record.waveSet } : {}),
      ...(record.customOverrideMesh !== undefined
        ? { customSurfaceMesh: record.customOverrideMesh }
        : {}),
      ...(terrainResolver !== undefined ? { terrainResolver } : {}),
    };

    const bakedEntry = this.bakedGridsByBodyGuid.get(bodyGuid);
    const effectiveTimeSeconds = Number.isFinite(input.timeSeconds)
      ? input.timeSeconds
      : this.resolveBodyWaveTimeSeconds(bodyGuid);
    const effectiveInput: WaterQueryInput =
      input.baked === undefined && bakedEntry !== undefined
        ? {
            ...input,
            timeSeconds: effectiveTimeSeconds,
            baked: {
              enabled: bakedEntry.publication.enabled,
              componentValid: bakedEntry.publication.componentValid,
              dataValid: bakedEntry.publication.dataValid,
              grid: bakedEntry.publication.grid,
            },
          }
        : effectiveTimeSeconds !== input.timeSeconds
          ? {
              ...input,
              timeSeconds: effectiveTimeSeconds,
            }
          : input;

    return queryWaterBodySnapshot(queryBodySnapshot, effectiveInput, options);
  }

  /**
   * 1:1 `WaterSystem::ComputeUnderwaterPostProcess` (`view-state.ts`).
   */
  updateViewState(
    view: WaterViewInput,
    options?: WaterUpdateViewStateOptions | undefined,
  ): Result<WaterViewState, WaterViewError> {
    const res = this.viewStateManager.updateView({
      view,
      sceneGeneration: this.currentSceneGeneration,
      bodies: this.snapshots(),
      queryBody: (guid, query) => this.queryBody(guid, query),
      ...(options?.isBodyRendered !== undefined ? { isBodyRendered: options.isBodyRendered } : {}),
      ...(options?.collisionTraceDistanceM !== undefined
        ? { collisionTraceDistanceM: options.collisionTraceDistanceM }
        : {}),
      ...(options?.preciseTraceDistanceM !== undefined
        ? { preciseTraceDistanceM: options.preciseTraceDistanceM }
        : {}),
    });

    const primaryList = this.viewStateManager.primaryViewStates();
    if (primaryList.length > this.maxTrackedPrimaryViews) {
      const oldest = primaryList[0];
      if (oldest !== undefined && oldest.viewId !== view.viewId) {
        this.viewStateManager.removeView(oldest.viewId);
      }
    }
    return res;
  }

  viewState(viewId: string): WaterViewState | undefined {
    return this.viewStateManager.getPrimaryViewState(viewId);
  }

  primaryViewStates(): readonly WaterViewState[] {
    return this.viewStateManager.primaryViewStates();
  }

  onCameraUnderwaterStateChanged(listener: CameraUnderwaterStateChangedListener): () => void {
    return this.viewStateManager.onCameraUnderwaterStateChanged(listener);
  }

  /**
   * Idempotent teardown of all runtime registries, caches, slots, and view states.
   */
  clear(): void {
    this.zonesByGuid.clear();
    this.zoneGroundByGuid.clear();
    this.zoneWindows.clear();
    this.zoneQuadTrees.clear();
    this.bodiesByGuid.clear();
    this.bodyGuidByEntity.clear();
    this.bakedGridsByBodyGuid.clear();
    this.physicsCandidateCache.clear();
    this.exclusionVolumeRecords = Object.freeze([]);
    this.bodySlotTable.clear();
    this.zoneSlotTable.clear();
    this.viewStateManager.clear();

    this.globalMaxWaveHeightValueM = 0.0;
    this.bumpSceneGeneration();
  }

  private bumpSceneGeneration(): void {
    this.currentSceneGeneration += 1;
  }

  private recomputeGlobalMaxWaveHeight(): void {
    let maxWaveM = 0.0;
    for (const record of this.bodiesByGuid.values()) {
      if (record.maxWaveHeightM > maxWaveM) {
        maxWaveM = record.maxWaveHeightM;
      }
    }
    this.globalMaxWaveHeightValueM = maxWaveM;
  }

  private findWaterZoneRecord(boundsXZ: WaterZoneBoundsXZ): InternalZoneRecord | undefined {
    let best: InternalZoneRecord | undefined;
    let bestPriority = Number.NEGATIVE_INFINITY;

    for (const key of this.zoneSlotTable.orderedKeys()) {
      const zone = this.zonesByGuid.get(key);
      if (!zone || !doWaterBoundsIntersectXZ(boundsXZ, zone.boundsXZ)) {
        continue;
      }
      const priority = zone.asset.priority ?? 0;
      if (best === undefined || priority > bestPriority) {
        best = zone;
        bestPriority = priority;
      }
    }
    return best;
  }

  private shouldBodyGenerateQuadTreeTiles(record: InternalBodyRecord): boolean {
    const asset = record.effectiveAsset;
    return (
      asset.type !== 'custom' &&
      asset.customMeshOverrideGuid === undefined &&
      asset.flags.affectsWaterMesh !== false &&
      asset.surfaceMaterialGuid.length > 0 &&
      asset.renderOptions?.visible !== false
    );
  }

  private bodyRebuildFlags(record: InternalBodyRecord): WaterZoneRebuildFlagsValue {
    const asset = record.effectiveAsset;
    if (asset.type === 'custom') {
      return WaterZoneRebuildFlags.None;
    }
    let flags = WaterZoneRebuildFlags.None;
    if (asset.flags.affectsWaterInfo && asset.flags.affectsWaterMesh) {
      flags |= WaterZoneRebuildFlags.UpdateWaterInfoTexture;
    }
    if (asset.flags.affectsWaterMesh) {
      flags |= WaterZoneRebuildFlags.UpdateWaterMesh;
    }
    return flags;
  }

  private markBoundZoneForBody(record: InternalBodyRecord): void {
    if (record.binding.kind !== 'bound') {
      return;
    }
    const flags = this.bodyRebuildFlags(record);
    if (flags === WaterZoneRebuildFlags.None) {
      return;
    }
    const bodyRegionXZ: WaterZoneBoundsXZ = {
      minM: [record.worldBounds3D.minM[0], record.worldBounds3D.minM[2]],
      maxM: [record.worldBounds3D.maxM[0], record.worldBounds3D.maxM[2]],
    };
    this.markZoneForRebuild(record.binding.zoneGuid, flags, bodyRegionXZ);
  }

  /**
   * 1:1 `WaterBody::UpdateWaterZones` (`WaterBodyComponent.cpp:417-458`).
   */
  private updateSingleBodyZoneBinding(record: InternalBodyRecord): boolean {
    const previousZoneGuid = record.binding.kind === 'bound' ? record.binding.zoneGuid : undefined;
    const requestedGuid = record.effectiveAsset.zoneGuid;

    let targetZone: InternalZoneRecord | undefined;
    if (requestedGuid !== undefined && requestedGuid.length > 0) {
      targetZone = this.zonesByGuid.get(requestedGuid);
    } else {
      const bodyBoundsXZ: WaterZoneBoundsXZ = {
        minM: [record.worldBounds3D.minM[0], record.worldBounds3D.minM[2]],
        maxM: [record.worldBounds3D.maxM[0], record.worldBounds3D.maxM[2]],
      };
      targetZone = this.findWaterZoneRecord(bodyBoundsXZ);
    }

    const nextBinding: WaterZoneBinding =
      targetZone !== undefined
        ? Object.freeze({
            kind: 'bound',
            zoneGuid: targetZone.guid,
            zoneGeneration: targetZone.generation,
            worldMatrixM: targetZone.worldMatrixM,
          })
        : Object.freeze({
            kind: 'zone-unbound',
            ...(requestedGuid !== undefined && requestedGuid.length > 0 ? { requestedGuid } : {}),
            retryOnCatalogChange: true,
          });

    const changed =
      record.binding.kind !== nextBinding.kind ||
      (record.binding.kind === 'bound' &&
        nextBinding.kind === 'bound' &&
        (record.binding.zoneGuid !== nextBinding.zoneGuid ||
          record.binding.zoneGeneration !== nextBinding.zoneGeneration));

    if (previousZoneGuid !== undefined && previousZoneGuid !== targetZone?.guid) {
      const oldZone = this.zonesByGuid.get(previousZoneGuid);
      if (oldZone !== undefined) {
        oldZone.ownedBodyGuids.delete(record.guid);
        const flags = this.bodyRebuildFlags(record);
        if (flags !== WaterZoneRebuildFlags.None) {
          this.markZoneForRebuild(previousZoneGuid, flags);
        }
      }
    }

    record.binding = nextBinding;
    record.worldBounds3D = computeBodyWorldBounds3D(
      record.effectiveAsset,
      record.worldMatrixM,
      record.geometry,
      record.maxWaveHeightM,
      targetZone,
    );

    if (targetZone !== undefined) {
      const newlyAdded = !targetZone.ownedBodyGuids.has(record.guid);
      targetZone.ownedBodyGuids.add(record.guid);
      if (newlyAdded) {
        this.markBoundZoneForBody(record);
      }
    }

    return changed;
  }

  private rebindAllBodiesToZones(): void {
    for (const record of this.bodiesByGuid.values()) {
      const changed = this.updateSingleBodyZoneBinding(record);
      if (changed) {
        record.dirty = true;
        record.snapshot = createFrozenBodySnapshot(record);
      }
    }
  }

  private refreshExclusionsForBody(record: InternalBodyRecord, emitSnapshotUpdate: boolean): void {
    const matched: WaterExclusionVolumeSnapshot[] = [];
    for (const vol of this.exclusionVolumeRecords) {
      if (!shouldExclusionVolumeAffectBody(vol, record)) {
        continue;
      }
      const obb = buildExclusionOrientedBox3D(vol);
      if (doesExclusionOverlapBody3D(obb, record.worldBounds3D)) {
        matched.push(
          Object.freeze({
            entity: vol.entity,
            centerM: vol.centerM,
            halfExtentsM: vol.halfExtentsM,
            worldMatrixM: vol.worldMatrixM,
          }),
        );
      }
    }

    const frozenMatched = Object.freeze(matched);
    const nextSig = serializeExclusionVolumes(frozenMatched);
    if (nextSig === record.exclusionSignature) {
      return;
    }

    record.exclusionVolumes = frozenMatched;
    record.exclusionSignature = nextSig;
    record.collisionGeneration += 1;
    this.physicsCandidateCache.delete(record.guid);

    if (emitSnapshotUpdate) {
      record.snapshot = createFrozenBodySnapshot(record);
    }
  }

  private sampleZoneTerrainAtXZ(
    zoneGuid: string,
    worldXZ: Vec2,
  ): WaterTerrainQuerySample | undefined {
    if (this.terrainQueryResolver !== undefined) {
      const externalSample = this.terrainQueryResolver(zoneGuid, worldXZ);
      if (externalSample !== undefined) {
        return externalSample;
      }
    }
    const ground = this.zoneGroundByGuid.get(zoneGuid);
    if (!ground || ground.providers.length === 0) {
      return undefined;
    }
    let highestSample: WaterTerrainQuerySample | undefined;
    for (const provider of ground.providers) {
      const sample = sampleHeightfieldAtWorldXZ(
        provider,
        ground.zoneGeneration,
        ground.generation,
        worldXZ,
      );
      if (
        sample !== undefined &&
        (highestSample === undefined || sample.heightM > highestSample.heightM)
      ) {
        highestSample = sample;
      }
    }
    return highestSample;
  }

  private resolveDefaultDependencies(asset: WaterBodyAsset): readonly WaterDependencySnapshot[] {
    if (this.dependencyResolver === undefined) {
      return Object.freeze([]);
    }
    const out: WaterDependencySnapshot[] = [];
    const check = (guid: string | undefined, kind: string, field: string) => {
      if (guid && guid.length > 0 && this.dependencyResolver !== undefined) {
        out.push(this.dependencyResolver(guid, kind, field));
      }
    };
    check(asset.surfaceMaterialGuid, 'material', 'surfaceMaterialGuid');
    check(asset.riverToLakeTransitionMaterialGuid, 'material', 'riverToLakeTransitionMaterialGuid');
    check(
      asset.riverToOceanTransitionMaterialGuid,
      'material',
      'riverToOceanTransitionMaterialGuid',
    );
    check(asset.waterInfoMaterialGuid, 'material', 'waterInfoMaterialGuid');
    check(asset.underwaterPostProcessMaterialGuid, 'material', 'underwaterPostProcessMaterialGuid');
    check(asset.waveSetGuid, 'water-wave-set', 'waveSetGuid');
    check(asset.customMeshOverrideGuid, 'mesh', 'customMeshOverrideGuid');
    check(asset.collision.meshGuid, 'mesh', 'collision.meshGuid');
    check(asset.visibleMeshGuid, 'mesh', 'visibleMeshGuid');
    check(asset.waterInfoMeshGuid, 'mesh', 'waterInfoMeshGuid');
    check(asset.dilatedWaterInfoMeshGuid, 'mesh', 'dilatedWaterInfoMeshGuid');
    check(asset.collisionMeshGuid, 'mesh', 'collisionMeshGuid');
    if (!asset.flags.affectsWaterMesh && asset.riverSegmentMeshGuids !== undefined) {
      asset.riverSegmentMeshGuids.forEach((segGuid, idx) => {
        check(segGuid, 'mesh', `riverSegmentMeshGuids[${idx}]`);
      });
    }
    return Object.freeze(out);
  }

  private evictZoneCaches(zoneGuid: string): void {
    const prefix = `${zoneGuid}::`;
    for (const key of [...this.zoneWindows.keys()]) {
      if (key.startsWith(prefix)) {
        this.zoneWindows.delete(key);
      }
    }
    for (const key of [...this.zoneQuadTrees.keys()]) {
      if (key.startsWith(prefix)) {
        this.zoneQuadTrees.delete(key);
      }
    }
  }
}
