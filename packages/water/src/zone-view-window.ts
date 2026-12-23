// SI-metric (m) & ForgeaX RH Y-up implementation of WaterZone view window & tile grid:
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterZoneActor.cpp (lines 94-101, 143-150, 430-433, 864-912)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterViewExtension.cpp (lines 24-29, 403-450, 584-605, 697-700)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterMeshComponent.cpp (lines 22-40, 205-211, 229-246, 589-608)
// - Engine/Source/Runtime/Core/Public/Math/Box2D.h (IsInside, lines 353-356)
// - Engine/Source/Runtime/Core/Public/Clang/ClangPlatformMath.h (CeilLogTwo / RoundUpToPowerOfTwo, lines 116-133)

import type { Vec2, Vec3 } from './contracts.js';
import type { WaterZoneSnapshot } from './system.js';

/**
 *  WaterZone::LocalTessellationExtent = FVector(51200., 51200., 10000.) cm -> [512, 100, 512] m
 * in ForgeaX RH Y-up (+X right, +Y vertical extent, +Z horizontal) (WaterZoneActor.cpp:101).
 */
export const WATER_LOCAL_TESSELLATION_EXTENT_M: Vec3 = Object.freeze([512.0, 100.0, 512.0]);

/**
 *  r.Water.WaterMesh.LocalTessellation.UpdateMargin = 15000.0 cm -> 150.0 m
 * (WaterViewExtension.cpp:24-29).
 */
export const WATER_LOCAL_TESSELLATION_UPDATE_MARGIN_M = 150.0;

/**
 *  minimum UpdateExtents floor FVector2D(1., 1.) cm -> 0.01 m to avoid rebuilding every frame
 * when UpdateMargin >= SlidingWindowHalfExtent (WaterViewExtension.cpp:436-437).
 */
export const WATER_LOCAL_TESSELLATION_MIN_UPDATE_EXTENT_M = 0.01;

/**
 *  WaterMesh::TileSize = 2400.0f cm -> 24.0 m (WaterMeshComponent.h:109)
 * and ClampMin = 100.0 cm -> 1.0 m (WaterMeshComponent.h:108).
 */
export const WATER_DEFAULT_TILE_SIZE_M = 24.0;

/**
 *  r.Water.WaterMesh.MaxDimensionInTiles = 256 (WaterMeshComponent.cpp:37-40).
 */
export const WATER_MESH_MAX_DIMENSION_IN_TILES = 256;

export interface WaterZoneBoundsXZ {
  readonly minM: Vec2;
  readonly maxM: Vec2;
}

export interface WaterZoneScaleAndAxes {
  readonly originXZ: Vec2;
  readonly originYM: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly scaleZ: number;
  readonly rightAxisXZ: Vec2;
  readonly forwardAxisXZ: Vec2;
}

export interface WaterZoneViewWindow {
  readonly zoneGuid: string;
  readonly viewId: string;
  readonly generation: number;
  readonly localTessellation: boolean;
  /** Dynamic WaterInfo capture center in world XZ meters (WaterViewExtension.cpp:427, 446). */
  readonly centerXZ: Vec2;
  /** Dynamic WaterInfo capture diameter in world XZ meters (WaterZoneActor.cpp:864-875). */
  readonly extentXZ: Vec2;
  /** Full WaterZone world XZ diameter (WaterZoneActor.cpp:430-433). */
  readonly zoneExtentXZ: Vec2;
  /** Full WaterZone world XZ bounds around Actor location (WaterZoneActor.cpp:143-150). */
  readonly zoneBoundsXZ: WaterZoneBoundsXZ;
  /** Dynamic WaterInfo world XZ bounds around centerXZ (WaterZoneActor.cpp:894-911). */
  readonly boundsXZ: WaterZoneBoundsXZ;
  /**
   * QuadTree grid origin in world XZ meters:
   * - Local tessellation: identical single-GridSnap center as WaterInfo (WaterViewExtension.cpp:427, 700);
   * - Global mode: GridSnap(ActorLocation, EffectiveTileSize) (WaterMeshComponent.cpp:205-211).
   */
  readonly quadTreeCenterXZ: Vec2;
  /** Authored world-space LOD0 tile size in meters (WaterMeshComponent.h:109). */
  readonly tileSizeM: number;
  /** Effective LOD0 tile size after MaxDimensionInTiles bias (WaterMeshComponent.cpp:591-608). */
  readonly effectiveTileSizeM: number;
  /** Half-extent in tiles [X, Z] passed to WaterQuadTree::InitTree (WaterMeshComponent.cpp:229-246, 608). */
  readonly extentInTilesXZ: readonly [number, number];
  /** Normalized horizontal Zone basis axes in world XZ (supports rotated WaterZones without 90-deg zero collapse). */
  readonly rightAxisXZ: Vec2;
  readonly forwardAxisXZ: Vec2;
  /** Hysteresis trigger box in world XZ meters when localTessellation is enabled (WaterViewExtension.cpp:437-438). */
  readonly updateBoundsXZ: WaterZoneBoundsXZ | undefined;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

/**
 * 1:1 FMath::GridSnap (cubic spline math):
 *   (Grid == 0) ? Location : Floor((Location + Grid / 2) / Grid) * Grid
 */
export function waterGridSnapM(locationM: number, gridM: number): number {
  if (!Number.isFinite(locationM) || !Number.isFinite(gridM) || gridM <= 0) {
    return normalizeZero(locationM);
  }
  return normalizeZero(Math.floor((locationM + gridM * 0.5) / gridM) * gridM);
}

/**
 * 1:1 FPlatformMath::CeilLogTwo(uint32 Arg) (ClangPlatformMath.h:116-121, GenericPlatformMath.h:776-781):
 *   Note: CeilLogTwo(0) == 0, CeilLogTwo(1) == 0.
 */
export function waterCeilLogTwoU32(arg: number): number {
  const truncated = Number.isFinite(arg) && arg > 0 ? Math.trunc(arg) >>> 0 : 0;
  const safeArg = truncated === 0 ? 1 : truncated;
  return 32 - Math.clz32((safeArg - 1) >>> 0);
}

/**
 * 1:1 FMath::RoundUpToPowerOfTwo(uint32 Arg) (ClangPlatformMath.h:130-133):
 *   Implicit C++ float/double -> uint32 truncation followed by (1u << CeilLogTwo(Arg)).
 */
export function waterRoundUpToPowerOfTwoU32(arg: number): number {
  const shift = waterCeilLogTwoU32(arg);
  return shift >= 31 ? 0x80000000 : (1 << shift) >>> 0;
}

function readMatrixElement(
  worldMatrixM: readonly number[],
  index: number,
  fallback: number,
): number {
  return Number(worldMatrixM[index] ?? fallback);
}

function normalizePositiveAxisScale(rawScale: number): number {
  return Number.isFinite(rawScale) && rawScale > 1e-8 ? rawScale : 1.0;
}

function normalizeFiniteCoordinate(value: number): number {
  return Number.isFinite(value) ? normalizeZero(value) : 0;
}

/**
 * Extracts world translation, 3D column-norm scales, and horizontal unit axes from a column-major 4x4 matrix.
 * Fixes V3-NEW-11: uses column vector norms hypot(m[0..2]) and hypot(m[8..10]) rather than diagonal m[0], m[10]
 * so a 90-degree Y-rotated WaterZone never collapses its world extent to [0, 0].
 */
export function extractWaterZoneScaleAndAxes(
  worldMatrixM: readonly number[],
): WaterZoneScaleAndAxes {
  const m0 = readMatrixElement(worldMatrixM, 0, 1);
  const m1 = readMatrixElement(worldMatrixM, 1, 0);
  const m2 = readMatrixElement(worldMatrixM, 2, 0);
  const m4 = readMatrixElement(worldMatrixM, 4, 0);
  const m5 = readMatrixElement(worldMatrixM, 5, 1);
  const m6 = readMatrixElement(worldMatrixM, 6, 0);
  const m8 = readMatrixElement(worldMatrixM, 8, 0);
  const m9 = readMatrixElement(worldMatrixM, 9, 0);
  const m10 = readMatrixElement(worldMatrixM, 10, 1);
  const tx = readMatrixElement(worldMatrixM, 12, 0);
  const ty = readMatrixElement(worldMatrixM, 13, 0);
  const tz = readMatrixElement(worldMatrixM, 14, 0);

  const scaleX = normalizePositiveAxisScale(Math.hypot(m0, m1, m2));
  const scaleY = normalizePositiveAxisScale(Math.hypot(m4, m5, m6));
  const scaleZ = normalizePositiveAxisScale(Math.hypot(m8, m9, m10));

  //  WaterZoneActor.cpp:143-151 (GetZoneBounds2D), WaterInfoRendering.cpp:324-334 & 562-574
  // (FLookAtMatrix(..., FVector(0.f, -1.f, 0.f))), WaterMeshComponent.cpp:205-211, and
  // WaterDataFunctions:32-38 (WaterZoneData): WaterZone bounds, WaterInfo capture, QuadTree,
  // and UV sampling are strictly world-axis-aligned regardless of WaterZone yaw rotation.
  const rightAxisXZ: Vec2 = Object.freeze([1, 0]);
  const forwardAxisXZ: Vec2 = Object.freeze([0, 1]);

  return {
    originXZ: Object.freeze([normalizeFiniteCoordinate(tx), normalizeFiniteCoordinate(tz)]),
    originYM: normalizeFiniteCoordinate(ty),
    scaleX,
    scaleY,
    scaleZ,
    rightAxisXZ,
    forwardAxisXZ,
  };
}

/**
 * 1:1 WaterMesh::GetExtentInTiles + WaterMesh::Update MaxDimensionInTiles bias
 * (WaterMeshComponent.cpp:229-246, 589-608).
 */
export function resolveWaterMeshTileGrid(
  dynamicExtentXZ: Vec2,
  rawTileSizeM: number,
  lodCountBias = 0,
  maxDimensionInTiles = WATER_MESH_MAX_DIMENSION_IN_TILES,
): {
  readonly tileSizeM: number;
  readonly effectiveTileSizeM: number;
  readonly extentInTilesXZ: readonly [number, number];
  readonly lodCountBiasFactor: number;
} {
  const tileSizeM =
    Number.isFinite(rawTileSizeM) && rawTileSizeM > 0
      ? Math.max(rawTileSizeM, 1e-3)
      : WATER_DEFAULT_TILE_SIZE_M;
  const halfExtentX = Math.max(0, dynamicExtentXZ[0] * 0.5);
  const halfExtentZ = Math.max(0, dynamicExtentXZ[1] * 0.5);

  const baseHalfTilesX = Math.max(1, waterRoundUpToPowerOfTwoU32(halfExtentX / tileSizeM));
  const baseHalfTilesZ = Math.max(1, waterRoundUpToPowerOfTwoU32(halfExtentZ / tileSizeM));
  const maxBaseHalfTiles = Math.max(baseHalfTilesX, baseHalfTilesZ);
  const cap = Math.max(1, Math.trunc(maxDimensionInTiles));

  let bias = 0;
  let lodCountBiasFactor = 1.0;
  do {
    lodCountBiasFactor = 2 ** (lodCountBias - bias);
  } while (maxBaseHalfTiles * lodCountBiasFactor > cap && ++bias < 100);

  const effectiveTileSizeM = tileSizeM / lodCountBiasFactor;
  const extentInTilesX = Math.max(1, Math.ceil(baseHalfTilesX * lodCountBiasFactor));
  const extentInTilesZ = Math.max(1, Math.ceil(baseHalfTilesZ * lodCountBiasFactor));

  return {
    tileSizeM,
    effectiveTileSizeM,
    extentInTilesXZ: Object.freeze([extentInTilesX, extentInTilesZ] as const),
    lodCountBiasFactor,
  };
}

/**
 * 1:1 TBox2<T>::IsInside (Box2D.h:353-356): strict inequality on all 4 edges.
 */
function isPointStrictlyInsideBoundsXZ(pointXZ: Vec2, bounds: WaterZoneBoundsXZ): boolean {
  return (
    pointXZ[0] > bounds.minM[0] &&
    pointXZ[0] < bounds.maxM[0] &&
    pointXZ[1] > bounds.minM[1] &&
    pointXZ[1] < bounds.maxM[1]
  );
}

function makeBoundsXZ(centerXZ: Vec2, extentXZ: Vec2): WaterZoneBoundsXZ {
  const hx = extentXZ[0] * 0.5;
  const hz = extentXZ[1] * 0.5;
  return Object.freeze({
    minM: Object.freeze([
      normalizeZero(centerXZ[0] - hx),
      normalizeZero(centerXZ[1] - hz),
    ] as const),
    maxM: Object.freeze([
      normalizeZero(centerXZ[0] + hx),
      normalizeZero(centerXZ[1] + hz),
    ] as const),
  });
}

function readCameraXZ(cameraPosition: ArrayLike<number> | undefined): Vec2 | undefined {
  if (cameraPosition === undefined || cameraPosition.length < 3) {
    return undefined;
  }
  const cx = Number(cameraPosition[0]);
  const cz = Number(cameraPosition[2]);
  if (!Number.isFinite(cx) || !Number.isFinite(cz)) {
    return undefined;
  }
  return [cx, cz];
}

function resolveDynamicViewExtentXZ(
  asset: WaterZoneSnapshot['asset'],
  transform: WaterZoneScaleAndAxes,
  zoneExtentXZ: Vec2,
  localTessellation: boolean,
): Vec2 {
  if (!localTessellation) {
    return zoneExtentXZ;
  }
  const localExtentX = asset.waterInfo.localExtentM?.[0] ?? WATER_LOCAL_TESSELLATION_EXTENT_M[0];
  const localExtentZ = asset.waterInfo.localExtentM?.[2] ?? WATER_LOCAL_TESSELLATION_EXTENT_M[2];
  return Object.freeze([
    Math.max(0, localExtentX * transform.scaleX),
    Math.max(0, localExtentZ * transform.scaleZ),
  ]);
}

function canReuseGlobalViewWindow(
  previousWindow: WaterZoneViewWindow | undefined,
  zoneGuid: string,
  displayView: string,
  generation: number,
  originXZ: Vec2,
  extentXZ: Vec2,
  effectiveTileSizeM: number,
): previousWindow is WaterZoneViewWindow {
  return (
    previousWindow !== undefined &&
    previousWindow.zoneGuid === zoneGuid &&
    previousWindow.viewId === displayView &&
    previousWindow.generation === generation &&
    previousWindow.localTessellation === false &&
    previousWindow.centerXZ[0] === originXZ[0] &&
    previousWindow.centerXZ[1] === originXZ[1] &&
    previousWindow.extentXZ[0] === extentXZ[0] &&
    previousWindow.extentXZ[1] === extentXZ[1] &&
    previousWindow.effectiveTileSizeM === effectiveTileSizeM
  );
}

function canReuseLocalViewWindow(
  previousWindow: WaterZoneViewWindow | undefined,
  zoneGuid: string,
  displayView: string,
  generation: number,
  extentXZ: Vec2,
  tileSizeM: number,
  cameraXZ: Vec2 | undefined,
): previousWindow is WaterZoneViewWindow {
  return (
    previousWindow !== undefined &&
    previousWindow.zoneGuid === zoneGuid &&
    previousWindow.viewId === displayView &&
    previousWindow.generation === generation &&
    previousWindow.localTessellation === true &&
    previousWindow.extentXZ[0] === extentXZ[0] &&
    previousWindow.extentXZ[1] === extentXZ[1] &&
    previousWindow.tileSizeM === tileSizeM &&
    previousWindow.updateBoundsXZ !== undefined &&
    (cameraXZ === undefined ||
      isPointStrictlyInsideBoundsXZ(cameraXZ, previousWindow.updateBoundsXZ))
  );
}

function buildGlobalWaterZoneViewWindow(
  zoneGuid: string,
  displayView: string,
  generation: number,
  transform: WaterZoneScaleAndAxes,
  extentXZ: Vec2,
  zoneExtentXZ: Vec2,
  zoneBoundsXZ: WaterZoneBoundsXZ,
  grid: ReturnType<typeof resolveWaterMeshTileGrid>,
  previousWindow: WaterZoneViewWindow | undefined,
): WaterZoneViewWindow {
  const quadTreeCenterXZ: Vec2 = Object.freeze([
    waterGridSnapM(transform.originXZ[0], grid.effectiveTileSizeM),
    waterGridSnapM(transform.originXZ[1], grid.effectiveTileSizeM),
  ]);
  if (
    canReuseGlobalViewWindow(
      previousWindow,
      zoneGuid,
      displayView,
      generation,
      transform.originXZ,
      extentXZ,
      grid.effectiveTileSizeM,
    )
  ) {
    return previousWindow;
  }

  return Object.freeze({
    zoneGuid,
    viewId: displayView,
    generation,
    localTessellation: false,
    centerXZ: transform.originXZ,
    extentXZ,
    zoneExtentXZ,
    zoneBoundsXZ,
    boundsXZ: zoneBoundsXZ,
    quadTreeCenterXZ,
    tileSizeM: grid.tileSizeM,
    effectiveTileSizeM: grid.effectiveTileSizeM,
    extentInTilesXZ: grid.extentInTilesXZ,
    rightAxisXZ: transform.rightAxisXZ,
    forwardAxisXZ: transform.forwardAxisXZ,
    updateBoundsXZ: undefined,
  });
}

function buildLocalWaterZoneViewWindow(
  zoneGuid: string,
  displayView: string,
  generation: number,
  transform: WaterZoneScaleAndAxes,
  extentXZ: Vec2,
  zoneExtentXZ: Vec2,
  zoneBoundsXZ: WaterZoneBoundsXZ,
  grid: ReturnType<typeof resolveWaterMeshTileGrid>,
  cameraPosition: ArrayLike<number> | undefined,
  previousWindow: WaterZoneViewWindow | undefined,
): WaterZoneViewWindow {
  const cameraXZ = readCameraXZ(cameraPosition);
  if (
    canReuseLocalViewWindow(
      previousWindow,
      zoneGuid,
      displayView,
      generation,
      extentXZ,
      grid.tileSizeM,
      cameraXZ,
    )
  ) {
    return previousWindow;
  }

  const targetXZ = cameraXZ ?? transform.originXZ;
  // WaterViewExtension.cpp:427: FVector SlidingWindowCenter = ViewLocation.GridSnap(TileSize);
  const slidingCenterXZ: Vec2 = Object.freeze([
    waterGridSnapM(targetXZ[0], grid.tileSizeM),
    waterGridSnapM(targetXZ[1], grid.tileSizeM),
  ]);

  // WaterViewExtension.cpp:436-438: UpdateExtents = Max((0.01, 0.01), SlidingWindowHalfExtent - UpdateMargin)
  const updateHalfX = Math.max(
    WATER_LOCAL_TESSELLATION_MIN_UPDATE_EXTENT_M,
    extentXZ[0] * 0.5 - WATER_LOCAL_TESSELLATION_UPDATE_MARGIN_M,
  );
  const updateHalfZ = Math.max(
    WATER_LOCAL_TESSELLATION_MIN_UPDATE_EXTENT_M,
    extentXZ[1] * 0.5 - WATER_LOCAL_TESSELLATION_UPDATE_MARGIN_M,
  );
  const updateBoundsXZ: WaterZoneBoundsXZ = Object.freeze({
    minM: Object.freeze([
      normalizeZero(slidingCenterXZ[0] - updateHalfX),
      normalizeZero(slidingCenterXZ[1] - updateHalfZ),
    ] as const),
    maxM: Object.freeze([
      normalizeZero(slidingCenterXZ[0] + updateHalfX),
      normalizeZero(slidingCenterXZ[1] + updateHalfZ),
    ] as const),
  });

  return Object.freeze({
    zoneGuid,
    viewId: displayView,
    generation,
    localTessellation: true,
    centerXZ: slidingCenterXZ,
    extentXZ,
    zoneExtentXZ,
    zoneBoundsXZ,
    boundsXZ: makeBoundsXZ(slidingCenterXZ, extentXZ),
    quadTreeCenterXZ: slidingCenterXZ,
    tileSizeM: grid.tileSizeM,
    effectiveTileSizeM: grid.effectiveTileSizeM,
    extentInTilesXZ: grid.extentInTilesXZ,
    rightAxisXZ: transform.rightAxisXZ,
    forwardAxisXZ: transform.forwardAxisXZ,
    updateBoundsXZ,
  });
}

/**
 * Implementation of Water view orchestrator::SetupView + UpdateViewInfo (WaterViewExtension.cpp:403-450, 584-605)
 * and WaterZone::GetDynamicWaterInfoExtent / GetDynamicWaterInfoBounds (WaterZoneActor.cpp:864-912):
 * - When `localTessellation === true`:
 *   - Reuses `previousWindow` without allocating when `generation` and `viewId` match and `cameraXZ` remains
 *     strictly inside `previousWindow.updateBoundsXZ` (`UpdateMargin = 150.0 m`, min extent `0.01 m`);
 *   - Snaps the sliding window center ONCE via `GridSnap(ViewLocation, TileSize)` (eliminates double GridSnap);
 *   - Shares the exact same `centerXZ` with `quadTreeCenterXZ` (`WaterViewExtension.cpp:427, 700`).
 * - When `localTessellation === false`:
 *   - Uses unsnapped `WaterZone->GetActorLocation()` for `centerXZ` (`WaterViewExtension.cpp:446`);
 *   - Uses `GridSnap(ActorLocation, EffectiveTileSize)` for `quadTreeCenterXZ` (`WaterMeshComponent.cpp:205-211`).
 */
export function createWaterZoneViewWindow(
  snapshot: WaterZoneSnapshot,
  displayView: string,
  cameraPosition: ArrayLike<number> | undefined,
  generation: number,
  previousWindow?: WaterZoneViewWindow | undefined,
): WaterZoneViewWindow {
  const { asset, worldMatrixM } = snapshot;
  const transform = extractWaterZoneScaleAndAxes(worldMatrixM);
  const zoneExtentXZ: Vec2 = Object.freeze([
    Math.max(0, asset.extentM.spanXM * transform.scaleX),
    Math.max(0, asset.extentM.spanZM * transform.scaleZ),
  ]);
  const zoneBoundsXZ = makeBoundsXZ(transform.originXZ, zoneExtentXZ);
  const localTessellation = asset.waterInfo.localTessellation === true;
  const extentXZ = resolveDynamicViewExtentXZ(asset, transform, zoneExtentXZ, localTessellation);
  const grid = resolveWaterMeshTileGrid(extentXZ, asset.tileSizeM);

  if (!localTessellation) {
    return buildGlobalWaterZoneViewWindow(
      snapshot.guid,
      displayView,
      generation,
      transform,
      extentXZ,
      zoneExtentXZ,
      zoneBoundsXZ,
      grid,
      previousWindow,
    );
  }

  return buildLocalWaterZoneViewWindow(
    snapshot.guid,
    displayView,
    generation,
    transform,
    extentXZ,
    zoneExtentXZ,
    zoneBoundsXZ,
    grid,
    cameraPosition,
    previousWindow,
  );
}
