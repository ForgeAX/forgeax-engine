// WaterZone sliding-window view bounds, hysteresis recentering, and power-of-two tile grid sizing
// in SI meters and ForgeaX right-handed Y-up (+X right, +Y up, -Z forward).

import type { Vec2, Vec3 } from './contracts.js';
import type { WaterZoneSnapshot } from './system.js';

/** Default local tessellation window extent [spanX, spanY, spanZ] in meters. */
export const WATER_LOCAL_TESSELLATION_EXTENT_M: Vec3 = Object.freeze([512.0, 100.0, 512.0]);

/** Default recentering hysteresis margin in meters inside the sliding tessellation window. */
export const WATER_LOCAL_TESSELLATION_UPDATE_MARGIN_M = 150.0;

/** Minimum hysteresis box half-extent in meters to prevent per-frame recentering oscillation. */
export const WATER_LOCAL_TESSELLATION_MIN_UPDATE_EXTENT_M = 0.01;

/** Default base LOD0 tile width in meters. */
export const WATER_DEFAULT_TILE_SIZE_M = 24.0;

/** Maximum half-extent tile count along either horizontal axis before coarsening effective tile size. */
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
  /** Active WaterInfo capture center in world XZ meters. */
  readonly centerXZ: Vec2;
  /** Active WaterInfo capture span in world XZ meters. */
  readonly extentXZ: Vec2;
  /** Full WaterZone world XZ span in meters. */
  readonly zoneExtentXZ: Vec2;
  /** Full WaterZone world XZ bounds around zone origin. */
  readonly zoneBoundsXZ: WaterZoneBoundsXZ;
  /** Active WaterInfo world XZ bounds around centerXZ. */
  readonly boundsXZ: WaterZoneBoundsXZ;
  /** Tile-grid origin in world XZ meters aligned to the snapped grid cell. */
  readonly quadTreeCenterXZ: Vec2;
  /** Authored world-space LOD0 tile size in meters. */
  readonly tileSizeM: number;
  /** Effective LOD0 tile size after maximum tile-dimension capping. */
  readonly effectiveTileSizeM: number;
  /** Half-extent in tiles [X, Z] for the hierarchical tile grid. */
  readonly extentInTilesXZ: readonly [number, number];
  /** World-aligned horizontal zone basis axes in XZ. */
  readonly rightAxisXZ: Vec2;
  readonly forwardAxisXZ: Vec2;
  /** Hysteresis containment box in world XZ meters when localTessellation is enabled. */
  readonly updateBoundsXZ: WaterZoneBoundsXZ | undefined;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

/** Snaps a scalar world coordinate to the nearest integer multiple of gridM. */
export function waterGridSnapM(locationM: number, gridM: number): number {
  if (!Number.isFinite(locationM) || !Number.isFinite(gridM) || gridM <= 0.0) {
    return normalizeZero(locationM);
  }
  return normalizeZero(Math.floor((locationM + gridM * 0.5) / gridM) * gridM);
}

/** Computes ceil(log2(max(1, trunc(arg)))) for unsigned 32-bit integers. */
export function waterCeilLogTwoU32(arg: number): number {
  const truncated = Number.isFinite(arg) && arg > 0.0 ? Math.trunc(arg) >>> 0 : 0;
  const safeArg = truncated === 0 ? 1 : truncated;
  return 32 - Math.clz32((safeArg - 1) >>> 0);
}

/** Rounds a non-negative integer value upward to the next power of two. */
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
 * Extracts world translation, column-norm axis scales, and world-aligned horizontal basis axes
 * from a column-major 4x4 transform matrix. Using column norms preserves scale under yaw rotation.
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

  // WaterZone capture, tile grid, and WaterInfo UV mapping remain world-axis-aligned in XZ.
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
 * Resolves power-of-two tile grid half-extents and coarsens effective tile size when required
 * to respect maxDimensionInTiles.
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
    Number.isFinite(rawTileSizeM) && rawTileSizeM > 0.0
      ? Math.max(rawTileSizeM, 1e-3)
      : WATER_DEFAULT_TILE_SIZE_M;
  const halfExtentX = Math.max(0.0, dynamicExtentXZ[0] * 0.5);
  const halfExtentZ = Math.max(0.0, dynamicExtentXZ[1] * 0.5);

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

/** Strict open-interval containment test in world XZ meters. */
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
    Math.max(0.0, localExtentX * transform.scaleX),
    Math.max(0.0, localExtentZ * transform.scaleZ),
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
  const slidingCenterXZ: Vec2 = Object.freeze([
    waterGridSnapM(targetXZ[0], grid.tileSizeM),
    waterGridSnapM(targetXZ[1], grid.tileSizeM),
  ]);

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
 * Resolves the active WaterInfo and tile-grid window for a WaterZone and observer view:
 * - In local-tessellation mode, reuses the previous window while the camera stays strictly inside
 *   its hysteresis update bounds and snaps the sliding center once to tileSizeM.
 * - In global mode, centers WaterInfo at the zone origin and aligns the tile grid to effectiveTileSizeM.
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
    Math.max(0.0, asset.extentM.spanXM * transform.scaleX),
    Math.max(0.0, asset.extentM.spanZM * transform.scaleZ),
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
