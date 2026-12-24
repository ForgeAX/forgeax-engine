// SI-metric & ForgeaX RH Y-up implementation of WaterInfo scene synchronization:
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterZoneActor.cpp:641-862
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterInfoRendering.cpp:310-648
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyComponent.cpp:252-256, 417-452
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyLakeComponent.cpp:165-176
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyRiverComponent.cpp:328-343
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyOceanComponent.cpp:54-57, 512-521
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterTerrainComponent.cpp:12-43
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterSubsystem.cpp:632-706

import { runtimeAssetReference, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { Component, EntityHandle, World } from '@forgeax/engine-ecs';
import { MeshFilter, type VisibilitySnapshot } from '@forgeax/engine-render';
import type { KernelError, Result } from '@forgeax/engine-render-kernel';
import { ChildOf } from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import {
  type MeshAsset,
  type TerrainAsset,
  WATER_BODY_DEFAULT_SHAPE_DILATION_M,
} from '@forgeax/engine-types';
import { clampOceanHeightOffsetM, WATER_OCEAN_DEFAULT_EXTENT_M } from '../body-geometry.js';
import type { WaterBodyAsset, WaterBodySnapshot } from '../contracts.js';
import { type WaterDependencyMeshView, waterDependencyMeshView } from '../dependency-mesh.js';
import { WaterTerrainProvider } from '../scene/components.js';
import {
  readAssetHandleGuid,
  readAssetHandleVersion,
  readAttachedComponentRecord as readAttachedRecord,
  readEntityWorldMatrix as readEntityMatrix,
} from '../scene/ecs-helpers.js';
import type { WaterSystem, WaterZoneSnapshot } from '../system.js';
import type { WaterZoneViewWindow } from '../zone-view-window.js';
import * as WI from './water-info-kernel-feature.js';
import {
  type CollectedWaterBodyRecord,
  projectLocalBoundsToWorld,
  type WaterRenderFrameSnapshot,
  WaterRenderWorldCollector,
} from './water-render-world-collector.js';

export type WaterInfoSyncHostAdapter = {
  readonly supportsCompute: boolean;
  readonly supportsStorageTexture?: boolean | undefined;
  readonly rgba32floatRenderable?: boolean | undefined;
  readonly rgba16floatRenderable?: boolean | undefined;
  enableWaterInfo(
    opts?: WI.WaterInfoKernelFeatureOptions,
  ): Result<WI.WaterInfoKernelFeatureHandle, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
};

export type WaterInfoSyncIssue =
  | { readonly kind: 'feature-failed'; readonly error: KernelError }
  | { readonly kind: 'invalid-zone-transform'; readonly zoneGuid: string }
  | {
      readonly kind: 'source-retry';
      readonly zoneGuid: string;
      readonly bodyGuid?: string;
      readonly reason: string;
    };

export interface WaterInfoSyncStatus {
  readonly active: boolean;
  readonly mode: WI.WaterInfoExecutionMode;
  readonly frameNumber: number;
  readonly activeZones: number;
  readonly scheduledZones: number;
  readonly issues: readonly WaterInfoSyncIssue[];
  readonly feature: WI.WaterInfoKernelFeatureInspection | undefined;
}

type BoundsXZ = Readonly<{ minX: number; minZ: number; maxX: number; maxZ: number }>;
type WorldAabb3D = BoundsXZ & Readonly<{ minY: number; maxY: number }>;
type PreparedZoneRecord = Readonly<{
  snapshot: WaterZoneSnapshot;
  boundsXZ: BoundsXZ;
  priority: number;
}>;
type PreparedBodyRecord = Readonly<{
  guid: string;
  sourceKey: string;
  bodyType: WaterBodyAsset['type'];
  overlapPriority: number;
  worldMatrixM: readonly number[];
  worldBounds: WorldAabb3D;
  surfaceMinYM: number;
  dilatedBoundsXZ: BoundsXZ;
  waterMeshView: WaterDependencyMeshView;
  dilatedMeshView: WaterDependencyMeshView | undefined;
}>;
type GroundCandidate = Readonly<{
  dedupKey: string;
  worldMatrixM: readonly number[];
  worldBounds: WorldAabb3D;
  waterZoneOverride: string | undefined;
  terrain?: TerrainAsset | undefined;
  meshView?: WaterDependencyMeshView | undefined;
}>;
const EMPTY_ISSUES: readonly WaterInfoSyncIssue[] = Object.freeze([]);

const overlapsXZ = (left: BoundsXZ, right: BoundsXZ): boolean =>
  left.minX <= right.maxX &&
  left.maxX >= right.minX &&
  left.minZ <= right.maxZ &&
  left.maxZ >= right.minZ;

function projectBoxToWorld(
  mat: readonly number[],
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): WorldAabb3D | undefined {
  if (mat.length !== 16 || !mat.every(Number.isFinite) || maxX < minX || maxY < minY || maxZ < minZ)
    return undefined;
  const b = projectLocalBoundsToWorld(mat, [minX, minY, minZ], [maxX, maxY, maxZ]);
  return Number.isFinite(b.minM[0] + b.minM[1] + b.minM[2] + b.maxM[0] + b.maxM[1] + b.maxM[2])
    ? {
        minX: b.minM[0],
        minY: b.minM[1],
        minZ: b.minM[2],
        maxX: b.maxM[0],
        maxY: b.maxM[1],
        maxZ: b.maxM[2],
      }
    : undefined;
}

function computeMeshLocalAabb(view: WaterDependencyMeshView): WorldAabb3D | undefined {
  const { position } = view;
  if (position.count <= 0) return undefined;
  let [minX, minY, minZ, maxX, maxY, maxZ] = [
    Infinity,
    Infinity,
    Infinity,
    -Infinity,
    -Infinity,
    -Infinity,
  ];
  for (let idx = 0; idx < position.count; idx++) {
    const base = position.offset + idx * position.stride;
    const [px, py, pz] = [
      Number(position.data[base] ?? 0),
      Number(position.data[base + 1] ?? 0),
      Number(position.data[base + 2] ?? 0),
    ];
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (pz < minZ) minZ = pz;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
    if (pz > maxZ) maxZ = pz;
  }
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

function resolveTerrainHeightRange(terrain: TerrainAsset): readonly [number, number] {
  if (terrain.heightRange?.length === 2) {
    const [lo, hi] = [Number(terrain.heightRange[0] ?? 0), Number(terrain.heightRange[1] ?? 0)];
    if (Number.isFinite(lo + hi)) return [Math.min(lo, hi), Math.max(lo, hi)];
  }
  let [minH, maxH] = [Infinity, -Infinity];
  for (let idx = 0; idx < terrain.heights.length; idx++) {
    const sample = Number(terrain.heights[idx] ?? 0);
    if (Number.isFinite(sample)) {
      if (sample < minH) minH = sample;
      if (sample > maxH) maxH = sample;
    }
  }
  return Number.isFinite(minH) ? [minH, maxH] : [0, 0];
}

function writeVertex48B(
  out: Float32Array,
  dst: number,
  px: number,
  py: number,
  pz: number,
  tx: number,
  ty: number,
  tz: number,
  tw: number,
): void {
  out[dst] = px;
  out[dst + 1] = py;
  out[dst + 2] = pz;
  out[dst + 4] = 1.0;
  out[dst + 8] = tx;
  out[dst + 9] = ty;
  out[dst + 10] = tz;
  out[dst + 11] = tw;
}

function countTriangleListIndices(submeshes: WaterDependencyMeshView['submeshes']): number {
  let totalIdx = 0;
  for (const sub of submeshes) {
    if (sub.topology === 'triangle-list' && sub.indexCount >= 3) {
      totalIdx += sub.indexCount - (sub.indexCount % 3);
    }
  }
  return totalIdx;
}

function packDependencyMeshVertices(
  position: WaterDependencyMeshView['position'],
  flow: NonNullable<WaterDependencyMeshView['color']> | undefined,
): Float32Array {
  const vertices = new Float32Array(position.count * 12);
  for (let idx = 0; idx < position.count; idx++) {
    const pBase = position.offset + idx * position.stride;
    const px = Number(position.data[pBase] ?? 0);
    const py = Number(position.data[pBase + 1] ?? 0);
    const pz = Number(position.data[pBase + 2] ?? 0);
    if (flow !== undefined) {
      const cBase = flow.offset + idx * flow.stride;
      const alpha = Math.max(
        0,
        Math.min(1, flow.components >= 4 ? Number(flow.data[cBase + 3] ?? 1) : 1),
      );
      const cz = flow.components >= 3 ? Number(flow.data[cBase + 2] ?? 0) : 0;
      writeVertex48B(
        vertices,
        idx * 12,
        px,
        py,
        pz,
        Number(flow.data[cBase] ?? 0),
        Number(flow.data[cBase + 1] ?? 0),
        cz,
        3 + alpha,
      );
    } else {
      writeVertex48B(vertices, idx * 12, px, py, pz, 1, 0, 0, 1);
    }
  }
  return vertices;
}

function packTriangleListIndices(
  indices: WaterDependencyMeshView['indices'],
  submeshes: WaterDependencyMeshView['submeshes'],
  totalIdx: number,
): Uint32Array {
  const indexData = new Uint32Array(totalIdx);
  let cursor = 0;
  for (const sub of submeshes) {
    if (sub.topology !== 'triangle-list' || sub.indexCount < 3) continue;
    const end = sub.indexOffset + sub.indexCount - (sub.indexCount % 3);
    for (let idx = sub.indexOffset; idx < end; idx++) {
      indexData[cursor++] = Number(indices[idx] ?? 0) >>> 0;
    }
  }
  return indexData;
}

/** ABI-6: Packs MeshView into 48B standard vertex layout (COLOR_0 in tangent.xyz, tangent.w = 3 + a). */
export function packWaterInfoDependencyMesh(
  view: WaterDependencyMeshView,
  encodeFlow: boolean,
): WI.WaterInfoPackedMeshPayload | undefined {
  const { position, color, indices, submeshes } = view;
  if (position.count <= 0) return undefined;
  const totalIdx = countTriangleListIndices(submeshes);
  if (totalIdx < 3) return undefined;

  const flow = encodeFlow && color !== undefined && color.components >= 2 ? color : undefined;
  const vertices = packDependencyMeshVertices(position, flow);
  const indexData = packTriangleListIndices(indices, submeshes, totalIdx);
  return { vertices, indices: indexData };
}

function sampleAxisIndices(limit: number, step: number): number[] {
  const safeStep = Math.max(1, Math.floor(step));
  const out: number[] = [];
  for (let cur = 0; cur < limit - 1; cur += safeStep) out.push(cur);
  out.push(limit - 1);
  return out;
}

export function packWaterInfoTerrainHeightfield(
  terrain: TerrainAsset,
  lodStep: number,
): WI.WaterInfoPackedMeshPayload | undefined {
  const { columns, rows, spacing, heights } = terrain;
  if (columns < 2 || rows < 2 || !(spacing > 0) || heights.length < columns * rows)
    return undefined;
  const [cols, rws] = [sampleAxisIndices(columns, lodStep), sampleAxisIndices(rows, lodStep)];
  const [gCols, gRows] = [cols.length, rws.length];
  if (gCols < 2 || gRows < 2) return undefined;

  const vertices = new Float32Array(gCols * gRows * 12);
  for (let rIdx = 0; rIdx < gRows; rIdx++) {
    const srcRow = rws[rIdx] ?? 0;
    for (let cIdx = 0; cIdx < gCols; cIdx++) {
      const srcCol = cols[cIdx] ?? 0;
      const rawY = Number(heights[srcRow * columns + srcCol] ?? 0);
      writeVertex48B(
        vertices,
        (rIdx * gCols + cIdx) * 12,
        srcCol * spacing,
        Number.isFinite(rawY) ? rawY : 0,
        srcRow * spacing,
        1,
        0,
        0,
        1,
      );
    }
  }

  const indices = new Uint32Array((gCols - 1) * (gRows - 1) * 6);
  let cur = 0;
  for (let rIdx = 0; rIdx < gRows - 1; rIdx++) {
    const [r0, r1] = [rIdx * gCols, (rIdx + 1) * gCols];
    for (let cIdx = 0; cIdx < gCols - 1; cIdx++) {
      const [v00, v10, v01, v11] = [r0 + cIdx, r0 + cIdx + 1, r1 + cIdx, r1 + cIdx + 1];
      indices[cur++] = v00;
      indices[cur++] = v01;
      indices[cur++] = v10;
      indices[cur++] = v10;
      indices[cur++] = v01;
      indices[cur++] = v11;
    }
  }
  return { vertices, indices };
}

/**  WaterInfoRendering.cpp:488-529 (GatherLandscapeLODOverrides). */
export function computeLandscapeOptimalLodStep(
  zoneExtentXZ: readonly [number, number],
  rtSizePx: readonly [number, number],
  terrainSpacingM: number,
  mat: readonly number[],
): number {
  const unitsPerPx =
    Math.max(zoneExtentXZ[0], zoneExtentXZ[1]) / Math.max(1, Math.min(rtSizePx[0], rtSizePx[1]));
  const col0 = Math.hypot(mat[0] ?? 1, mat[1] ?? 0, mat[2] ?? 0);
  const col2 = Math.hypot(mat[8] ?? 0, mat[9] ?? 0, mat[10] ?? 1);
  const unitsPerQuad = 2.0 * terrainSpacingM * Math.max(col0, col2, 1.0e-6);
  return !(unitsPerQuad > 0) || unitsPerPx <= unitsPerQuad
    ? 1
    : 2 ** Math.min(Math.max(0, Math.floor(Math.log2(unitsPerPx / unitsPerQuad))), 12);
}

const fmtNum = (val: number): string => (Number.isFinite(val) ? val.toFixed(5) : '0');

function buildZoneCaptureDigest(
  ctx: WI.WaterInfoContext,
  groundDraws: readonly WI.WaterInfoMeshDraw[],
  waterDraws: readonly WI.WaterInfoMeshDraw[],
  dilationDraws: readonly WI.WaterInfoMeshDraw[],
): string {
  const parts = [
    `${ctx.widthPx}x${ctx.heightPx}:${ctx.format}:b${ctx.velocityBlurRadius}`,
    `c=${fmtNum(ctx.centerXZ[0])},${fmtNum(ctx.centerXZ[1])}|e=${fmtNum(ctx.extentXZ[0])},${fmtNum(ctx.extentXZ[1])}`,
    `y=${fmtNum(ctx.waterYMinM)},${fmtNum(ctx.waterYMaxM)},${fmtNum(ctx.groundYMinM)},${fmtNum(ctx.captureYM)}`,
  ];
  for (const [tag, list] of [
    ['G', groundDraws],
    ['W', waterDraws],
    ['D', dilationDraws],
  ] as const) {
    parts.push(`${tag}[${list.length}]`);
    for (const draw of list) parts.push(draw.meshKey, draw.worldMatrixM.map(fmtNum).join(','));
  }
  return parts.join('|');
}

function computeBodyWorldBounds(
  asset: WaterBodyAsset,
  worldMatrixM: readonly number[],
  waterMeshView: WaterDependencyMeshView,
): { readonly worldBounds: WorldAabb3D; readonly surfaceMinYM: number } | undefined {
  // B7-02: Strict ForgeaX CalcBounds (Lake:165-173, River:328-343, Ocean:512-521); zero -1.28 m expansion.
  const waveOffM = Number.isFinite(asset.maxWaveHeightOffsetM)
    ? (asset.maxWaveHeightOffsetM ?? 0)
    : 0;
  const chanDepthM = Math.max(
    0,
    Number.isFinite(asset.channelDepthM) ? (asset.channelDepthM ?? 0) : 0,
  );
  const box = computeMeshLocalAabb(waterMeshView);
  if (asset.type === 'ocean') {
    const [extX, extZ] = asset.oceanExtentM ?? WATER_OCEAN_DEFAULT_EXTENT_M;
    const [cx, cz] = asset.oceanCenterM ?? [0, 0];
    const surfY = asset.baseHeightM + clampOceanHeightOffsetM(asset.heightOffsetM);
    const [loX, hiX] = [
      Math.min(box?.minX ?? Infinity, cx - extX * 0.5),
      Math.max(box?.maxX ?? -Infinity, cx + extX * 0.5),
    ];
    const [loZ, hiZ] = [
      Math.min(box?.minZ ?? Infinity, cz - extZ * 0.5),
      Math.max(box?.maxZ ?? -Infinity, cz + extZ * 0.5),
    ];
    const worldBounds = projectBoxToWorld(
      worldMatrixM,
      loX,
      surfY - chanDepthM,
      loZ,
      hiX,
      surfY + Math.max(chanDepthM, waveOffM),
      hiZ,
    );
    const surfBounds = projectBoxToWorld(worldMatrixM, loX, surfY, loZ, hiX, surfY, hiZ);
    return worldBounds
      ? { worldBounds, surfaceMinYM: surfBounds?.minY ?? worldBounds.minY }
      : undefined;
  }
  if (!box) return undefined;
  const worldBounds = projectBoxToWorld(
    worldMatrixM,
    box.minX,
    box.minY - chanDepthM,
    box.minZ,
    box.maxX,
    box.maxY + waveOffM,
    box.maxZ,
  );
  const surfBounds = projectBoxToWorld(
    worldMatrixM,
    box.minX,
    box.minY,
    box.minZ,
    box.maxX,
    box.maxY,
    box.maxZ,
  );
  return worldBounds
    ? { worldBounds, surfaceMinYM: surfBounds?.minY ?? worldBounds.minY }
    : undefined;
}

function selectOwningZoneGuid(
  explicitZoneGuid: string | undefined,
  bodyBoundsXZ: BoundsXZ,
  zones: ReadonlyMap<string, PreparedZoneRecord>,
): string | undefined {
  if (explicitZoneGuid && explicitZoneGuid.length > 0)
    return zones.has(explicitZoneGuid) ? explicitZoneGuid : undefined;
  //  WaterSystem::FindWaterZone (WaterSubsystem.cpp:632-706): highest OverlapPriority wins.
  let [bestGuid, bestPri] = [undefined as string | undefined, Number.NEGATIVE_INFINITY];
  for (const [guid, zone] of zones) {
    if (
      overlapsXZ(bodyBoundsXZ, zone.boundsXZ) &&
      (bestGuid === undefined || zone.priority > bestPri)
    ) {
      [bestGuid, bestPri] = [guid, zone.priority];
    }
  }
  return bestGuid;
}

function buildZoneCapture(
  zoneGuid: string,
  zoneRecord: PreparedZoneRecord,
  zoneBodies: readonly PreparedBodyRecord[],
  groundCandidates: readonly GroundCandidate[],
  window: WaterZoneViewWindow,
): WI.WaterInfoCapture | undefined {
  let [waterYMinM, waterYMaxM, surfaceYMinM] = [Infinity, -Infinity, Infinity];
  for (const body of zoneBodies) {
    waterYMinM = Math.min(waterYMinM, body.worldBounds.minY);
    waterYMaxM = Math.max(waterYMaxM, body.worldBounds.maxY);
    surfaceYMinM = Math.min(surfaceYMinM, body.surfaceMinYM);
  }
  if (!Number.isFinite(waterYMinM + waterYMaxM)) return undefined;
  // Guarantee waterYMinM stays strictly below the lowest water surface so explicit channelDepthM = 0
  // never encodes normalized_water_z == 0.0 and collides with DecodeWaterInfoZHeight's empty sentinel.
  if (waterYMinM >= surfaceYMinM - 1e-3) {
    waterYMinM = surfaceYMinM - WI.DEFAULT_WATER_INFO_FALLBACK_DEPTH_M;
  }

  const { waterInfo } = zoneRecord.snapshot.asset;
  const [widthPx, heightPx] = [waterInfo.resolution.widthPx, waterInfo.resolution.heightPx];
  const velocityBlurRadius = Math.max(
    0,
    Math.min(WI.MAX_WATER_INFO_VELOCITY_BLUR_RADIUS, Math.round(waterInfo.blurRadius)),
  );
  const capBounds: BoundsXZ = {
    minX: window.centerXZ[0] - window.extentXZ[0] * 0.5,
    minZ: window.centerXZ[1] - window.extentXZ[1] * 0.5,
    maxX: window.centerXZ[0] + window.extentXZ[0] * 0.5,
    maxZ: window.centerXZ[1] + window.extentXZ[1] * 0.5,
  };

  //  WaterZoneActor.cpp:718-775: Accumulate GroundZMin/Max from overlapping ground primitives.
  let [groundYMinM, groundYMaxM, groundCount] = [Infinity, -Infinity, 0];
  const groundDraws: WI.WaterInfoMeshDraw[] = [];
  for (const cand of groundCandidates) {
    if (cand.waterZoneOverride !== undefined && cand.waterZoneOverride !== zoneGuid) continue;
    if (!overlapsXZ(cand.worldBounds, zoneRecord.boundsXZ)) continue;
    groundCount += 1;
    groundYMinM = Math.min(groundYMinM, cand.worldBounds.minY);
    groundYMaxM = Math.max(groundYMaxM, cand.worldBounds.maxY);
    if (!overlapsXZ(cand.worldBounds, capBounds)) continue;
    if (cand.terrain !== undefined) {
      const terrainAsset = cand.terrain;
      const lod = computeLandscapeOptimalLodStep(
        window.extentXZ,
        [widthPx, heightPx],
        terrainAsset.spacing,
        cand.worldMatrixM,
      );
      const packMesh = () => packWaterInfoTerrainHeightfield(terrainAsset, lod);
      groundDraws.push({
        meshKey: `${cand.dedupKey}:lod${lod}`,
        worldMatrixM: cand.worldMatrixM,
        packMesh,
      });
    } else if (cand.meshView !== undefined) {
      const meshView = cand.meshView;
      groundDraws.push({
        meshKey: cand.dedupKey,
        worldMatrixM: cand.worldMatrixM,
        packMesh: () => packWaterInfoDependencyMesh(meshView, false),
      });
    }
  }
  if (groundCount === 0) {
    //  WaterZoneActor.cpp:771-775: FallbackDepth = 3000.0f cm (30.0 m).
    [groundYMaxM, groundYMinM] = [waterYMaxM, waterYMinM - WI.DEFAULT_WATER_INFO_FALLBACK_DEPTH_M];
  }

  //  WaterZoneActor.cpp:850: CaptureZ = Max(WaterZMax, GroundZMax) + CaptureZOffset (0.64 m).
  const captureYM = Math.max(waterYMaxM, groundYMaxM) + WI.DEFAULT_WATER_INFO_CAPTURE_Z_OFFSET_M;
  const orderedZoneBodies = [...zoneBodies].sort((a, b) => {
    const rankA = a.bodyType === 'river' ? 1 : 0;
    const rankB = b.bodyType === 'river' ? 1 : 0;
    if (rankA !== rankB) return rankA - rankB;
    if (a.overlapPriority !== b.overlapPriority) return a.overlapPriority - b.overlapPriority;
    return a.guid.localeCompare(b.guid);
  });
  const [waterDraws, dilationDraws]: [WI.WaterInfoMeshDraw[], WI.WaterInfoMeshDraw[]] = [[], []];
  for (const body of orderedZoneBodies) {
    if (overlapsXZ(body.worldBounds, capBounds)) {
      const packMesh = () => packWaterInfoDependencyMesh(body.waterMeshView, true);
      waterDraws.push({
        meshKey: `water:${body.sourceKey}`,
        worldMatrixM: body.worldMatrixM,
        packMesh,
      });
    }
    const dilView = body.dilatedMeshView;
    if (dilView !== undefined && overlapsXZ(body.dilatedBoundsXZ, capBounds)) {
      dilationDraws.push({
        meshKey: `dilated:${body.sourceKey}`,
        worldMatrixM: body.worldMatrixM,
        packMesh: () => packWaterInfoDependencyMesh(dilView, false),
      });
    }
  }

  const context: WI.WaterInfoContext = {
    widthPx,
    heightPx,
    format: waterInfo.format,
    centerXZ: window.centerXZ,
    extentXZ: window.extentXZ,
    waterYMinM,
    waterYMaxM,
    groundYMinM,
    captureYM,
    velocityBlurRadius,
    undergroundDilationDepthOffsetM: WI.DEFAULT_WATER_INFO_UNDERGROUND_DILATION_DEPTH_OFFSET_M,
    dilationOverwriteMinimumDistanceM: WI.DEFAULT_WATER_INFO_DILATION_OVERWRITE_MIN_DISTANCE_M,
  };
  const digest = buildZoneCaptureDigest(context, groundDraws, waterDraws, dilationDraws);
  return { key: zoneGuid, digest, context, groundDraws, waterDraws, dilationDraws };
}

function collectSupportedWaterInfoZones(
  snapshot: WaterRenderFrameSnapshot,
  issues: WaterInfoSyncIssue[],
): Map<string, PreparedZoneRecord & { readonly window: WaterZoneViewWindow }> {
  const zones = new Map<string, PreparedZoneRecord & { readonly window: WaterZoneViewWindow }>();
  for (const zone of snapshot.sortedZones) {
    if (!zone.waterInfoTransformSupported) {
      issues.push({ kind: 'invalid-zone-transform', zoneGuid: zone.guid });
      continue;
    }
    zones.set(zone.guid, {
      snapshot: zone.snapshot,
      boundsXZ: {
        minX: zone.boundsXZ.minM[0],
        minZ: zone.boundsXZ.minM[1],
        maxX: zone.boundsXZ.maxM[0],
        maxZ: zone.boundsXZ.maxM[1],
      },
      priority: zone.priority,
      window: zone.window,
    });
  }
  return zones;
}

function computeDilatedBodyBoundsXZ(
  asset: WaterBodyAsset,
  worldMatrixM: readonly number[],
  worldBounds: WorldAabb3D,
  dilatedView: WaterDependencyMeshView | undefined,
): BoundsXZ {
  const padM = Math.max(0, asset.shapeDilationM ?? WATER_BODY_DEFAULT_SHAPE_DILATION_M);
  const dilBox = dilatedView ? computeMeshLocalAabb(dilatedView) : undefined;
  const projected = dilBox
    ? projectBoxToWorld(
        worldMatrixM,
        dilBox.minX,
        dilBox.minY,
        dilBox.minZ,
        dilBox.maxX,
        dilBox.maxY,
        dilBox.maxZ,
      )
    : undefined;
  return (
    projected ?? {
      minX: worldBounds.minX - padM,
      minZ: worldBounds.minZ - padM,
      maxX: worldBounds.maxX + padM,
      maxZ: worldBounds.maxZ + padM,
    }
  );
}

export class EcsWaterInfoSync {
  private handle: WI.WaterInfoKernelFeatureHandle | undefined;
  private boundAdapter: WaterInfoSyncHostAdapter | undefined;
  private featureEnabled = false;
  private lastFrameNumber = 0;
  private lastSubmittedFrame = -1;
  private currentIssues: readonly WaterInfoSyncIssue[] = EMPTY_ISSUES;
  private readonly fallbackCollector = new WaterRenderWorldCollector();

  sync(
    world: World,
    adapter: WaterInfoSyncHostAdapter,
    frameNumber: number,
    displayView: string,
    cameraPosition: ArrayLike<number>,
    frameSnapshot?: WaterRenderFrameSnapshot,
  ): void {
    this.lastFrameNumber = frameNumber;
    if (this.boundAdapter !== undefined && this.boundAdapter !== adapter) {
      this.disableAndClearHandle();
      this.handle = undefined;
      this.boundAdapter = undefined;
    }
    if (this.handle?.disposed) [this.handle, this.featureEnabled] = [undefined, false];

    const snapshot =
      frameSnapshot ??
      this.fallbackCollector.collect(world, {
        viewId: displayView,
        cameraPosition,
        readOnlyWindows: false,
      });

    const issues: WaterInfoSyncIssue[] = [];
    const zones = collectSupportedWaterInfoZones(snapshot, issues);

    if (zones.size === 0) {
      this.currentIssues = issues.length > 0 ? Object.freeze(issues) : EMPTY_ISSUES;
      this.disableAndClearHandle(adapter);
      return;
    }

    const bodiesByZone = this.prepareAffectingBodiesByZone(world, snapshot, zones, issues);
    if (bodiesByZone.size === 0) {
      this.currentIssues = issues.length > 0 ? Object.freeze(issues) : EMPTY_ISSUES;
      this.disableAndClearHandle(adapter);
      return;
    }

    const groundCandidates = this.collectGroundPrimitives(
      world,
      snapshot.waterSystem,
      snapshot.visibility,
    );
    const captures: WI.WaterInfoCapture[] = [];

    for (const [zoneGuid, zoneRecord] of zones) {
      const zoneBodies = bodiesByZone.get(zoneGuid);
      //  WaterZoneActor.cpp:679 (V6-NEW-02): Early exit when 0 AffectsWaterInfo bodies exist.
      if (!zoneBodies || zoneBodies.length === 0) continue;
      const capture = buildZoneCapture(
        zoneGuid,
        zoneRecord,
        zoneBodies,
        groundCandidates,
        zoneRecord.window,
      );
      if (capture) captures.push(capture);
    }

    if (captures.length === 0) {
      this.currentIssues = issues.length > 0 ? Object.freeze(issues) : EMPTY_ISSUES;
      this.disableAndClearHandle(adapter);
      return;
    }

    if (this.handle === undefined) {
      const enabled = adapter.enableWaterInfo({
        supportsCompute: adapter.supportsCompute,
        supportsStorageTexture: adapter.supportsStorageTexture,
        rgba32floatRenderable: adapter.rgba32floatRenderable,
        rgba16floatRenderable: adapter.rgba16floatRenderable,
      });
      if (!enabled.ok) {
        this.currentIssues = Object.freeze([
          ...issues,
          { kind: 'feature-failed', error: enabled.error },
        ]);
        return;
      }
      [this.handle, this.boundAdapter, this.featureEnabled] = [enabled.value, adapter, false];
    }

    const scheduleRes = this.handle.setCaptures(captures);
    if (!scheduleRes.ok) {
      this.setAdapterFeatureEnabled(adapter, false);
      this.currentIssues = Object.freeze([
        ...issues,
        { kind: 'feature-failed', error: scheduleRes.error },
      ]);
      return;
    }
    // V6-NEW-02: Disable feature on steady-state 0-dirty frames so RenderGraph skips all slot passes.
    this.setAdapterFeatureEnabled(adapter, scheduleRes.value > 0);
    this.currentIssues = issues.length > 0 ? Object.freeze(issues) : EMPTY_ISSUES;
  }

  published(zoneGuid: string): WI.WaterInfoPublished | undefined {
    return this.handle?.published(zoneGuid);
  }

  submitted(frameNumber: number): void {
    this.lastSubmittedFrame = frameNumber;
  }

  status(): WaterInfoSyncStatus {
    const feature = this.handle?.inspect();
    const mode =
      this.handle?.mode ??
      WI.resolveWaterInfoExecutionMode({
        supportsCompute: this.boundAdapter?.supportsCompute,
        supportsStorageTexture: this.boundAdapter?.supportsStorageTexture,
      });
    const [activeZones, scheduledZones] = [feature?.activeZones ?? 0, feature?.scheduledZones ?? 0];
    return {
      active: activeZones > 0,
      mode,
      frameNumber: Math.max(this.lastFrameNumber, this.lastSubmittedFrame),
      activeZones,
      scheduledZones,
      issues: this.currentIssues,
      feature,
    };
  }

  clear(): void {
    this.fallbackCollector.clear();
    this.currentIssues = EMPTY_ISSUES;
    this.disableAndClearHandle();
  }

  /** Retains registered Feature shell while freeing dynamic RTs/meshes (V8-201). */
  dispose(): void {
    this.clear();
  }

  private setAdapterFeatureEnabled(adapter: WaterInfoSyncHostAdapter, enabled: boolean): void {
    const featureName = this.handle?.feature.name ?? WI.WATER_INFO_KERNEL_FEATURE;
    if (this.featureEnabled !== enabled) {
      adapter.setFeatureEnabled(featureName, enabled);
      this.featureEnabled = enabled;
    }
  }

  private disableAndClearHandle(adapter = this.boundAdapter): void {
    if (this.handle !== undefined && !this.handle.disposed) this.handle.clear();
    if (adapter !== undefined) this.setAdapterFeatureEnabled(adapter, false);
    else this.featureEnabled = false;
  }

  private resolveBodyMeshes(
    world: World,
    body: CollectedWaterBodyRecord,
  ):
    | {
        readonly kind: 'ready';
        readonly waterView: WaterDependencyMeshView;
        readonly dilatedView: WaterDependencyMeshView | undefined;
      }
    | { readonly kind: 'pending'; readonly reason: string } {
    const { asset, bodyRevision } = body;
    const snapshot: WaterBodySnapshot | undefined = body.fromWaterSystem
      ? body.snapshot
      : undefined;
    const readByGuid = (
      guid: string | undefined,
    ): WaterDependencyMeshView | 'missing' | undefined => {
      if (!guid) return undefined;
      const dep = snapshot?.dependencies.find(
        (e) =>
          e.kind === 'mesh' && e.status === 'valid' && e.guid.toLowerCase() === guid.toLowerCase(),
      );
      const depView = dep?.payload ? waterDependencyMeshView(dep.payload) : undefined;
      if (depView) return depView;
      const registry = world.assets;
      const handle = registry ? runtimeAssetReference(registry, guid) : undefined;
      if (registry && handle !== undefined && handle > 0) {
        const res = runtimeAssets(registry).resolveStoredAsset<MeshAsset>(handle);
        const view =
          res.ok && res.value.kind === 'mesh' ? waterDependencyMeshView(res.value) : undefined;
        if (view) return view;
      }
      return 'missing';
    };

    if (bodyRevision <= 1 && asset.waterInfoMeshGuid) {
      const waterView = readByGuid(asset.waterInfoMeshGuid);
      if (waterView === 'missing' || waterView === undefined)
        return { kind: 'pending', reason: `missing-water-info-mesh:${asset.waterInfoMeshGuid}` };
      const dilatedView = readByGuid(asset.dilatedWaterInfoMeshGuid);
      return dilatedView === 'missing'
        ? { kind: 'pending', reason: `missing-dilated-mesh:${asset.dilatedWaterInfoMeshGuid}` }
        : { kind: 'ready', waterView, dilatedView };
    }

    const runtimeViews = body.getRuntimeWaterInfoViews();
    return runtimeViews !== undefined
      ? { kind: 'ready', waterView: runtimeViews.waterView, dilatedView: runtimeViews.dilatedView }
      : { kind: 'pending', reason: 'uncooked-geometry-unavailable' };
  }

  private prepareAffectingBodiesByZone(
    world: World,
    frameSnapshot: WaterRenderFrameSnapshot,
    zones: ReadonlyMap<string, PreparedZoneRecord>,
    issues: WaterInfoSyncIssue[],
  ): Map<string, PreparedBodyRecord[]> {
    const byZone = new Map<string, PreparedBodyRecord[]>();
    for (const body of frameSnapshot.visibleBodies) {
      if (body.fromWaterSystem && body.snapshot.binding.kind === 'zone-unbound') continue;
      const { asset, worldMatrixM } = body;
      //  WaterZoneActor.cpp:657-660 & WaterBodyCustomComponent.h:25: skip !AffectsWaterInfo().
      if (
        asset.type === 'custom' ||
        !asset.flags.affectsWaterInfo ||
        !asset.flags.affectsWaterMesh
      ) {
        continue;
      }
      const meshes = this.resolveBodyMeshes(world, body);
      if (meshes.kind === 'pending') {
        const retryZone = body.boundZoneGuid ?? asset.zoneGuid ?? zones.keys().next().value;
        if (retryZone)
          issues.push({
            kind: 'source-retry',
            zoneGuid: retryZone,
            bodyGuid: body.guid,
            reason: meshes.reason,
          });
        continue;
      }
      const computedBounds = computeBodyWorldBounds(asset, worldMatrixM, meshes.waterView);
      const worldBounds = computedBounds?.worldBounds;
      const zoneGuid = worldBounds
        ? selectOwningZoneGuid(body.boundZoneGuid ?? asset.zoneGuid, worldBounds, zones)
        : undefined;
      if (!computedBounds || !worldBounds || !zoneGuid) continue;

      const dilatedBoundsXZ = computeDilatedBodyBoundsXZ(
        asset,
        worldMatrixM,
        worldBounds,
        meshes.dilatedView,
      );
      const list = byZone.get(zoneGuid) ?? [];
      list.push({
        guid: body.guid,
        sourceKey: body.sourceKey,
        bodyType: asset.type,
        overlapPriority: asset.overlapPriority,
        worldMatrixM,
        worldBounds,
        surfaceMinYM: computedBounds.surfaceMinYM,
        dilatedBoundsXZ,
        waterMeshView: meshes.waterView,
        dilatedMeshView: meshes.dilatedView,
      });
      byZone.set(zoneGuid, list);
    }
    return byZone;
  }

  private collectGroundPrimitives(
    world: World,
    waterSystem: WaterSystem | undefined,
    visibility: VisibilitySnapshot,
  ): GroundCandidate[] {
    const candidates: GroundCandidate[] = [];
    const seenKeys = new Set<string>();
    const registry = world.assets;
    const records = registry ? runtimeAssets(registry) : undefined;

    const addTerrain = (
      dedupKey: string,
      terrain: TerrainAsset,
      mat: readonly number[],
      waterZoneOverride: string | undefined,
    ) => {
      if (
        seenKeys.has(dedupKey) ||
        terrain.columns < 2 ||
        terrain.rows < 2 ||
        !(terrain.spacing > 0)
      )
        return;
      const [minY, maxY] = resolveTerrainHeightRange(terrain);
      const worldBounds = projectBoxToWorld(
        mat,
        0,
        minY,
        0,
        (terrain.columns - 1) * terrain.spacing,
        maxY,
        (terrain.rows - 1) * terrain.spacing,
      );
      if (worldBounds) {
        seenKeys.add(dedupKey);
        candidates.push({ dedupKey, worldMatrixM: mat, worldBounds, waterZoneOverride, terrain });
      }
    };

    const addMesh = (
      dedupKey: string,
      meshView: WaterDependencyMeshView,
      mat: readonly number[],
      waterZoneOverride: string | undefined,
    ) => {
      if (seenKeys.has(dedupKey)) return;
      const box = computeMeshLocalAabb(meshView);
      const worldBounds = box
        ? projectBoxToWorld(mat, box.minX, box.minY, box.minZ, box.maxX, box.maxY, box.maxZ)
        : undefined;
      if (worldBounds) {
        seenKeys.add(dedupKey);
        candidates.push({ dedupKey, worldMatrixM: mat, worldBounds, waterZoneOverride, meshView });
      }
    };

    const addHandle = (
      kind: 'terrain' | 'mesh',
      eNum: number,
      handle: number,
      mat: readonly number[],
      zoneOvr: string | undefined,
    ) => {
      if (!registry || !records || handle <= 0) return;
      const key = `${kind}:e${eNum}:${readAssetHandleGuid(registry, handle) ?? handle}@${readAssetHandleVersion(records, handle)}`;
      if (kind === 'terrain') {
        const res = records.resolveStoredAsset<TerrainAsset>(handle);
        if (res.ok && res.value.kind === 'terrain') addTerrain(key, res.value, mat, zoneOvr);
      } else {
        const res = records.resolveStoredAsset<MeshAsset>(handle);
        const view =
          res.ok && res.value.kind === 'mesh' ? waterDependencyMeshView(res.value) : undefined;
        if (view) addMesh(key, view, mat, zoneOvr);
      }
    };

    const providerMap = new Map<
      number,
      { readonly terrainHandle: number; readonly zoneOverride: string | undefined }
    >();
    const providerQuery = world.query({ read: [WaterTerrainProvider] });
    if (providerQuery.ok) {
      providerQuery.value.forEach((row) => {
        const val = row.get(WaterTerrainProvider) as {
          readonly terrain?: unknown;
          readonly waterZoneOverride?: string;
        };
        const rawOvr = val.waterZoneOverride?.trim() ?? '';
        const info = {
          terrainHandle: Number(val.terrain ?? 0),
          zoneOverride: rawOvr.length > 0 ? rawOvr : undefined,
        };
        providerMap.set(Number(row.entity), info);
        if (info.terrainHandle > 0 && visibility.effective(row.entity) !== 'hidden') {
          addHandle(
            'terrain',
            Number(row.entity),
            info.terrainHandle,
            readEntityMatrix(world, row.entity),
            info.zoneOverride,
          );
        }
      });
    }

    const providerCache = new Map<
      number,
      { readonly terrainHandle: number; readonly zoneOverride: string | undefined } | null
    >();
    const findProvider = (
      entity: EntityHandle,
    ):
      | { readonly terrainHandle: number; readonly zoneOverride: string | undefined }
      | undefined => {
      const rootNum = Number(entity);
      const cached = providerCache.get(rootNum);
      if (cached !== undefined) return cached ?? undefined;
      const trail: number[] = [];
      let cur: EntityHandle | null = entity;
      let resolved: {
        readonly terrainHandle: number;
        readonly zoneOverride: string | undefined;
      } | null = null;
      for (let depth = 0; depth < 32 && cur !== null; depth++) {
        const currentEntity: EntityHandle = cur;
        const curNum = Number(currentEntity);
        const memo = providerCache.get(curNum);
        if (memo !== undefined) {
          resolved = memo;
          break;
        }
        const hit = providerMap.get(curNum);
        if (hit !== undefined) {
          resolved = hit;
          break;
        }
        trail.push(curNum);
        if (!world.hasComponent(currentEntity, ChildOf)) break;
        const link = world.get(currentEntity, ChildOf);
        cur = link.ok ? link.value.parent : null;
      }
      for (let i = 0; i < trail.length; i++) {
        providerCache.set(trail[i] as number, resolved);
      }
      return resolved ?? undefined;
    };

    if (providerMap.size > 0) {
      const meshQuery = world.query({
        read: [(world.components.resolve('MeshFilter') as Component | undefined) ?? MeshFilter],
      });
      if (meshQuery.ok) {
        meshQuery.value.forEach((row) => {
          if (visibility.effective(row.entity) === 'hidden') return;
          const anc = findProvider(row.entity);
          const rec = anc ? readAttachedRecord(world, row.entity, MeshFilter) : undefined;
          if (anc && rec)
            addHandle(
              'mesh',
              Number(row.entity),
              Number(rec.assetHandle ?? 0),
              readEntityMatrix(world, row.entity),
              anc.zoneOverride,
            );
        });
      }
    }

    // WaterZone::bAutoIncludeLandscapesAsTerrain = true (WaterZoneActor.h:214, WaterZoneActor.cpp:724-750).
    const terrainQuery = world.query({
      read: [(world.components.resolve('Terrain') as typeof Terrain | undefined) ?? Terrain],
    });
    if (terrainQuery.ok) {
      terrainQuery.value.forEach((row) => {
        if (visibility.effective(row.entity) === 'hidden') return;
        const rec = readAttachedRecord(world, row.entity, Terrain);
        if (rec)
          addHandle(
            'terrain',
            Number(row.entity),
            Number(rec.asset ?? 0),
            readEntityMatrix(world, row.entity),
            findProvider(row.entity)?.zoneOverride,
          );
      });
    }

    if (waterSystem !== undefined) {
      for (const zone of waterSystem.zoneSnapshots()) {
        for (const prov of waterSystem.zoneGroundSnapshot(zone.guid)?.providers ?? []) {
          const suffix = `e${prov.entity}:${prov.terrainGuid}@${prov.terrainVersion}`;
          const maybeMesh = (prov as { readonly terrainMesh?: WaterDependencyMeshView })
            .terrainMesh;
          if (prov.terrainAsset)
            addTerrain(`terrain:${suffix}`, prov.terrainAsset, prov.worldMatrixM, zone.guid);
          else if (maybeMesh) addMesh(`mesh:${suffix}`, maybeMesh, prov.worldMatrixM, zone.guid);
        }
      }
    }

    candidates.sort((left, right) => left.dedupKey.localeCompare(right.dedupKey));
    return candidates;
  }
}
