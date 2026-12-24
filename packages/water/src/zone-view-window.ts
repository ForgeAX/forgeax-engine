import type { WaterZoneSnapshot } from './system.js';

export const WATER_LOCAL_TESSELLATION_EXTENT_M = Object.freeze([512, 100, 512] as const);
export const WATER_LOCAL_TESSELLATION_UPDATE_MARGIN_M = 150;

export type WaterZoneViewWindow = Readonly<{
  zoneGuid: string;
  zoneGeneration: number;
  viewId: string;
  sourceGeneration: number;
  centerM: readonly [number, number, number];
  centerXZ: readonly [number, number];
  extentXZ: readonly [number, number];
  meshOriginXZ: readonly [number, number];
  meshExtentXZ: readonly [number, number];
  resolution: readonly [number, number];
  updateHalfExtentXZ: readonly [number, number];
}>;

const computePowerOfTwoTileSide = (extentM: number, tileSizeM: number): number =>
  2 * 2 ** Math.ceil(Math.log2(Math.max(1, Math.floor(extentM / 2 / tileSizeM))));

/**
 * Resolve the active Zone view window aligned to UE 5.8 `FWaterViewExtension::UpdateViewInfo`:
 * tile-grid-snapped sliding window with 150m hysteresis margin (`updateHalfExtentXZ`).
 */
export function createWaterZoneViewWindow(
  zone: WaterZoneSnapshot,
  viewId: string,
  positionM: ArrayLike<number>,
  sourceGeneration: number,
  previous?: WaterZoneViewWindow,
): WaterZoneViewWindow {
  const matrix = zone.worldMatrixM;
  const observerX = positionM[0];
  const observerY = positionM[1];
  const observerZ = positionM[2];
  const scaleX = matrix[0];
  const scaleZ = matrix[10];
  const zoneOriginX = matrix[12];
  const zoneOriginY = matrix[13];
  const zoneOriginZ = matrix[14];
  if (
    observerX === undefined ||
    observerY === undefined ||
    observerZ === undefined ||
    scaleX === undefined ||
    scaleZ === undefined ||
    zoneOriginX === undefined ||
    zoneOriginY === undefined ||
    zoneOriginZ === undefined
  ) {
    throw new Error('Validated Water Zone matrix or observer position is incomplete');
  }

  const localTessellation = zone.asset.waterInfo.localTessellation;
  if (
    previous?.zoneGuid === zone.guid &&
    previous.viewId === viewId &&
    previous.zoneGeneration === zone.generation &&
    previous.sourceGeneration === sourceGeneration &&
    (!localTessellation ||
      (Math.abs(observerX - previous.centerXZ[0]) < previous.updateHalfExtentXZ[0] &&
        Math.abs(observerZ - previous.centerXZ[1]) < previous.updateHalfExtentXZ[1]))
  ) {
    return previous;
  }

  const localExtentM = zone.asset.waterInfo.localExtentM ?? WATER_LOCAL_TESSELLATION_EXTENT_M;
  const rawSpanXM = localTessellation ? localExtentM[0] : zone.asset.extentM.spanXM;
  const rawSpanZM = localTessellation ? localExtentM[2] : zone.asset.extentM.spanZM;
  const extentXZ = [rawSpanXM * Math.abs(scaleX), rawSpanZM * Math.abs(scaleZ)] as const;
  const tileSizeM = zone.asset.tileSizeM;
  const snap = (coordM: number) => Math.round(coordM / tileSizeM) * tileSizeM;
  const centerM = localTessellation
    ? ([snap(observerX), snap(observerY), snap(observerZ)] as const)
    : ([zoneOriginX, zoneOriginY, zoneOriginZ] as const);

  const resolution = [
    computePowerOfTwoTileSide(extentXZ[0], tileSizeM),
    computePowerOfTwoTileSide(extentXZ[1], tileSizeM),
  ] as const;
  const meshExtentXZ = [resolution[0] * tileSizeM, resolution[1] * tileSizeM] as const;
  const updateHalfExtent = (spanM: number) =>
    zone.asset.farMeshBoundary === 'view-window'
      ? Math.min(tileSizeM, spanM / 2)
      : Math.max(0.01, spanM / 2 - WATER_LOCAL_TESSELLATION_UPDATE_MARGIN_M);

  return Object.freeze({
    zoneGuid: zone.guid,
    zoneGeneration: zone.generation,
    viewId,
    sourceGeneration,
    centerM: Object.freeze(centerM),
    centerXZ: Object.freeze([centerM[0], centerM[2]] as const),
    extentXZ: Object.freeze(extentXZ),
    meshOriginXZ: Object.freeze([
      snap(centerM[0]) - meshExtentXZ[0] / 2,
      snap(centerM[2]) - meshExtentXZ[1] / 2,
    ] as const),
    meshExtentXZ: Object.freeze(meshExtentXZ),
    resolution: Object.freeze(resolution),
    updateHalfExtentXZ: Object.freeze([
      updateHalfExtent(extentXZ[0]),
      updateHalfExtent(extentXZ[1]),
    ] as const),
  });
}

export function resolveWaterZoneViewWindow(
  zone: WaterZoneSnapshot,
  viewId: string,
  positionM: ArrayLike<number>,
  previous?: WaterZoneViewWindow,
): WaterZoneViewWindow {
  return createWaterZoneViewWindow(zone, viewId, positionM, zone.generation, previous);
}
